// src/runtime/router.js — the interaction layer GameManager never had.
//
// Translation only: pull ids and options out of the Discord objects, call one
// GameManager method, answer ephemerally (§1.3). No game rules live here.

import {
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import { randomBytes } from 'node:crypto';
import { ROLE_CHECK_BUTTON_ID } from '../discord/interactions.js';
import { autocompleteRole } from './commands.js';
import { buildMenuPayload, parseConfigButton, parseConfigSelect, parseForceButton, MENU_SELECT_ID, TABS } from './menu.js';
import { COMMAND_ACCESS } from './access.js';
import { ABILITIES } from './game.js';
import { sanitizeEcho } from '../social/safetext.js';
import { isPackKiller, hasDenAccess } from '../engine/roles.js';
import { buildActionPanel, parseActionComponent, abilityForRole, allowsSelfTarget } from './actionPanel.js';
import { KILL_NO_ONE_ID } from '../discord/polls.js';
import { nextPhaseTimes, when } from '../time/discordTime.js';

// --- failure surface ------------------------------------------------------
// Any handler throw lands in the `handle` catch below. Known failure classes
// get text a player or admin can act on; everything else keeps a generic
// line, logs the stack, and carries a short correlation id the user can quote.

// Interactions the router has already answered (reply/editReply/followUp or
// sendMenu). Tracked so the error path never produces a second ephemeral
// message when a handler throws after it already replied.
const ANSWERED = new WeakMap();
// Component interactions acknowledged with deferUpdate() must keep editing the
// original message on success, but error/refusal text has to be a fresh
// ephemeral follow-up (editReply would overwrite the panel/menu itself).
const UPDATE_DEFERRED = new WeakSet();

function markAnswered(interaction) {
  if (interaction && typeof interaction === 'object') ANSWERED.set(interaction, true);
}

function wasAnswered(interaction) {
  return Boolean(ANSWERED.get(interaction)) || interaction?.replied === true;
}

function errorBlob(err) {
  const parts = [];
  for (const e of [err, err?.rawError, err?.cause]) {
    if (!e) continue;
    if (typeof e === 'string') { parts.push(e); continue; }
    parts.push(e.message, e.code != null ? String(e.code) : null, e.status != null ? String(e.status) : null);
  }
  return parts.filter(Boolean).join(' ');
}

const CHANNEL_GONE_RE = /channel not found|thread not found|unknown channel|unknown thread|\b10003\b/i;
const PERMISSION_RE = /missing permissions?|missing access|\b50013\b|\b50001\b/i;
const NO_GAME_RE = /\bno game\b|there is no game|not in a game/i;
const WRONG_PHASE_RE = /wrong phase|\bphase\b|not night|not day|game is over|has not started|has already ended|lobby is closed|not started/i;

function permissionName(err, blob) {
  if ((err?.rawError?.code ?? err?.code) === 50001 || /\bmissing access\b/i.test(blob)) return 'View Channel';
  const named = /(?:missing permissions?|missing access|requires?)\s*[:\-]\s*([A-Za-z][A-Za-z _]{1,40})/i.exec(blob);
  if (named) return named[1].trim().replace(/\s+/g, ' ');
  return 'Send Messages';
}

/** Which known failure class an error belongs to (pure; exported for tests). */
export function classifyRouterError(err) {
  const blob = errorBlob(err);
  if (CHANNEL_GONE_RE.test(blob)) return { kind: 'channel-gone' };
  if (PERMISSION_RE.test(blob)) return { kind: 'missing-permission', permission: permissionName(err, blob) };
  if (NO_GAME_RE.test(blob)) return { kind: 'no-game' };
  if (WRONG_PHASE_RE.test(blob)) {
    const detail = sanitizeEcho(String(err?.message ?? err ?? '').split('\n')[0], 140);
    return { kind: 'wrong-phase', detail };
  }
  return { kind: 'unknown' };
}

/** Actionable user-facing text for an error, with its correlation id. */
export function describeRouterError(err, { ref = null } = {}) {
  const tag = ref ? ` (ref: ${ref})` : '';
  const c = classifyRouterError(err);
  if (c.kind === 'channel-gone') {
    return `The village has been swept away — its channels are gone. Run \`/game cancel\` and start again.${tag}`;
  }
  if (c.kind === 'missing-permission') {
    return `The bot is missing the **${c.permission}** permission. Grant it to the bot's role in **Server Settings → Roles** (or **Channel Settings → Permissions** for this channel), then try again.${tag}`;
  }
  if (c.kind === 'no-game') {
    return `No game is running in this server — run \`/game create\` first.${tag}`;
  }
  if (c.kind === 'wrong-phase') {
    const phaseHint = /night/i.test(String(c.detail ?? '')) ? 'nightfall'
      : /day/i.test(String(c.detail ?? '')) ? 'daylight' : 'the next phase';
    return `That can't be done in the current phase — wait for ${phaseHint}, or check \`/game menu\`.${tag}`;
  }
  return `Something went wrong on my side. Try again; if it keeps happening, give an admin this reference: \`${ref ?? 'unknown'}\`.`;
}

const TARGET_COMMANDS = new Set([
  'maul', 'infect', 'frame', 'sniff', 'haunt', 'silence', 'forge', 'betray',
  'inspect', 'heal', 'witch', 'revive', 'assassinate', 'douse', 'predict',
]);

/**
 * Collect a command's targets from BOTH forms: the user pickers and the typed
 * `player` (single) / `players` (comma-separated) options. Discord offers no
 * member picker in some contexts, so the typed form has to be first-class.
 */
function collectTargets(opts) {
  const ids = [];
  for (const key of ['target', 'first', 'second', 'third', 'target2', 'target3']) {
    const user = opts.getUser?.(key);
    if (user?.id) ids.push(user.id);
  }
  const typed = [opts.getString?.('player'), opts.getString?.('players')]
    .filter(Boolean)
    .join(',')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return { ids, names: typed };
}

/** §3 setup panel -> an ephemeral Discord payload (embed + select + toggles). */
function toInteractionPayload(payload) {
  const components = [];
  if (payload.select) {
    components.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(payload.select.customId)
          .setPlaceholder(payload.select.placeholder ?? 'Choose')
          .addOptions(
            payload.select.options.slice(0, 25).map((o) => ({
              label: String(o.label ?? o.value).slice(0, 100),
              value: String(o.value),
              default: Boolean(o.default),
            })),
          ),
      ),
    );
  }
  // One row per enum setting; they must precede the toggle rows so the 5-row
  // cap drops buttons (re-derivable from the embed lines) before settings.
  for (const s of payload.selects ?? []) {
    if (components.length >= 5) break;
    components.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(s.customId)
          .setPlaceholder(String(s.placeholder ?? 'Choose').slice(0, 150))
          .addOptions(
            (s.options ?? []).slice(0, 25).map((o) => ({
              label: String(o.label ?? o.value).slice(0, 100),
              value: String(o.value).slice(0, 100),
              default: Boolean(o.default),
            })),
          ),
      ),
    );
  }
  const buttons = (payload.buttons ?? []).slice(0, 25).map((b) =>
    new ButtonBuilder()
      .setCustomId(b.customId)
      .setLabel(String(b.label ?? '').slice(0, 80))
      .setStyle(b.style === 'Success' ? ButtonStyle.Success : b.style === 'Danger' ? ButtonStyle.Danger : ButtonStyle.Secondary),
  );
  for (let i = 0; i < buttons.length; i += 5) {
    if (components.length >= 5) break; // Discord caps a message at 5 rows
    components.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
  }
  const e = payload.embed;
  const embed = e
    ? new EmbedBuilder().setTitle(String(e.title ?? 'Werewolf').slice(0, 256)).setDescription(String(e.description ?? '').slice(0, 4000))
    : null;
  if (e?.footer && embed) embed.setFooter({ text: String(e.footer).slice(0, 2000) });
  return { embeds: embed ? [embed] : [], components };
}

async function sendMenu(interaction, payload, mode = 'reply') {
  const body = { ...toInteractionPayload(payload), flags: MessageFlags.Ephemeral };
  markAnswered(interaction);
  if (interaction.deferred && !interaction.replied && typeof interaction.editReply === 'function') {
    const { flags: _flags, ...editBody } = body;
    return interaction.editReply(editBody);
  }
  if (mode === 'update' && interaction.isFromMessage?.()) return interaction.update(body);
  if (interaction.deferred || interaction.replied) return interaction.followUp(body);
  return interaction.reply(body);
}

/** Acknowledge a slow button/select with the ephemeral "thinking" state. */
async function deferEphemeral(interaction) {
  if (!interaction || interaction.deferred || interaction.replied) return false;
  if (typeof interaction.deferReply !== 'function') return false;
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    return true;
  } catch {
    return false;
  }
}

/** Acknowledge a message-component update in place (editReply edits it). */
async function deferUpdateFor(interaction) {
  if (!interaction || interaction.deferred || interaction.replied) return false;
  if (typeof interaction.deferUpdate === 'function' && interaction.isFromMessage?.()) {
    try {
      await interaction.deferUpdate();
      if (typeof interaction === 'object') UPDATE_DEFERRED.add(interaction);
      return true;
    } catch {
      return false;
    }
  }
  return deferEphemeral(interaction);
}

function ephemeral(interaction, content) {
  const body = { content: String(content ?? '').slice(0, 2000), allowedMentions: { parse: [] } };
  markAnswered(interaction);
  // After a deferUpdate() the original message must not be rewritten with a
  // refusal: answer with an ephemeral follow-up instead.
  if (UPDATE_DEFERRED.has(interaction) && (interaction.deferred || interaction.replied)) {
    return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
  }
  // With the 3-second ack already taken, the answer must EDIT the deferred reply
  // (editReply rejects `flags`), not followUp — otherwise the user sees
  // "The application did not respond" while the game is actually live.
  if (interaction.deferred && !interaction.replied && typeof interaction.editReply === 'function') {
    return interaction.editReply(body);
  }
  if (interaction.deferred || interaction.replied) {
    return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
  }
  return interaction.reply({ ...body, flags: MessageFlags.Ephemeral });
}

function buttonRows(buttons = []) {
  const rows = [];
  let row = new ActionRowBuilder();
  for (const b of buttons.slice(0, 25)) {
    if (rows.length >= 5) break;
    if (b.newRow && row.components.length) {
      rows.push(row);
      row = new ActionRowBuilder();
      if (rows.length >= 5) break;
    }
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(String(b.customId).slice(0, 100))
        .setLabel(String(b.label ?? '').slice(0, 80))
        .setStyle(
          b.style === 'Success' ? ButtonStyle.Success
            : b.style === 'Danger' ? ButtonStyle.Danger
              : b.style === 'Primary' ? ButtonStyle.Primary
                : ButtonStyle.Secondary,
        ),
    );
    if (row.components.length === 5) {
      rows.push(row);
      row = new ActionRowBuilder();
    }
  }
  if (row.components.length && rows.length < 5) rows.push(row);
  return rows;
}

/** Action-panel payload -> Discord ActionRows (buttons first, then select). */
function panelComponents(panel) {
  const components = [];
  if (panel.buttons?.length) components.push(...buttonRows(panel.buttons));
  if (panel.select) {
    if (components.length >= 5) return components;
    const s = panel.select;
    const menu = new StringSelectMenuBuilder()
      .setCustomId(String(s.customId).slice(0, 100))
      .setPlaceholder(String(s.placeholder ?? 'Choose').slice(0, 150))
      .addOptions(
        (s.options ?? []).slice(0, 25).map((o) => ({
          label: String(o.label ?? o.value).slice(0, 100),
          value: String(o.value).slice(0, 100),
          default: Boolean(o.default),
        })),
      );
    if (s.minValues != null) menu.setMinValues(Number(s.minValues));
    if (s.maxValues != null) menu.setMaxValues(Number(s.maxValues));
    components.push(new ActionRowBuilder().addComponents(menu));
  }
  return components;
}

export function createRouter({ manager, io, log = console, isAdmin = null, onConfig = null, newRef = null, fallbackGuildId = null }) {
  const admin = isAdmin ?? ((member) => Boolean(member?.permissions?.has?.('ManageGuild') ?? false));
  // Slash commands can arrive in a DM where interaction.guildId is null. The
  // bot serves one configured game server, so fall back to that guild and let
  // the normal membership/role checks decide what the DM user may do.
  const resolveGuildId = (interaction) =>
    interaction.guildId ?? (typeof fallbackGuildId === 'function' ? fallbackGuildId() : fallbackGuildId) ?? null;
  const makeRef = typeof newRef === 'function' ? newRef : () => randomBytes(3).toString('hex');
  // Pending /rumor confirmations: token -> { guildId, userId, text, expiresAt }.
  // Memory-only; expired entries swept on each /rumor (5-minute TTL).
  const RUMOR_PENDING = new Map();
  const RUMOR_PENDING_TTL_MS = 5 * 60 * 1000;
  const RUMOR_PENDING_MAX = 200;
  function sweepRumorPending(now = Date.now()) {
    for (const [token, pending] of RUMOR_PENDING) {
      if (!pending || pending.expiresAt <= now) RUMOR_PENDING.delete(token);
    }
  }
  function storeRumorPending(token, pending) {
    sweepRumorPending();
    // A second /rumor from the same user replaces their previous draft.
    for (const [t, p] of RUMOR_PENDING) {
      if (p.guildId === pending.guildId && p.userId === pending.userId) RUMOR_PENDING.delete(t);
    }
    while (RUMOR_PENDING.size >= RUMOR_PENDING_MAX) {
      const oldest = RUMOR_PENDING.keys().next().value;
      if (oldest === undefined) break;
      RUMOR_PENDING.delete(oldest);
    }
    RUMOR_PENDING.set(token, pending);
  }
  // In-flight guards: double-clicking a lobby button must not run two
  // concurrent join/leave/start calls (start would deal roles twice).
  const IN_FLIGHT = new Set();

  // --- TASK U1: click-to-target action panel helpers ----------------------
  function ownsAbility(guildId, userId, ability) {
    const spec = ABILITIES[ability];
    if (!spec) return false;
    const me = manager._player?.(guildId, userId);
    const role = String(me?.role ?? '').split(':')[0];
    if (!role) return false;
    if (ability === 'maul') return isPackKiller(role) && (hasDenAccess(role) || role === 'collaborator');
    return Array.isArray(spec.roles) && spec.roles.includes(role);
  }

  function rawAbilityRefusal(guildId, userId, ability) {
    if (typeof manager.abilityRefusal === 'function') {
      return manager.abilityRefusal(guildId, userId, ability);
    }
    if (!ownsAbility(guildId, userId, ability)) return 'That action is not yours.';
    return null;
  }

  function panelRefusal(guildId, userId, ability) {
    const refusal = rawAbilityRefusal(guildId, userId, ability);
    if (!refusal) return null;
    if (typeof manager.abilityRefusal === 'function'
      && /belongs to another role|wolf pack's killers|no say in the pack/i.test(refusal)) {
      return 'That action is not yours.';
    }
    return refusal;
  }

  async function buildPanelFor(guildId, userId, { ability: overrideAbility = null, mode = null } = {}) {
    const me = manager._player?.(guildId, userId);
    const game = manager._game?.(guildId);
    if (!me?.role || !game || !me.alive || game.phase === 'lobby' || game.phase === 'ended') return null;
    const roleId = String(me.role).split(':')[0];
    const available = (manager.abilitiesFor?.(guildId, userId) ?? []).map((a) => a.name);
    let ability = overrideAbility ?? abilityForRole(roleId);
    if (!overrideAbility && ability && !available.includes(ability) && available.length) {
      ability = available[0];
    }
    if (!overrideAbility && !ability && available.length) ability = available[0];
    const alternates = available.filter((n) => n !== ability);
    const players = (manager._players?.(guildId) ?? [])
      .filter((p) => allowsSelfTarget(ability) || String(p.userId) !== String(userId));
    const names = typeof io?.displayNames === 'function'
      ? await io.displayNames(players.map((p) => p.userId))
      : {};
    const night = manager._run?.(game)?.night ?? 1;
    const pending = ability && manager.store?.getAction
      ? manager.store.getAction(manager.gameIdFor(guildId), night, ability, userId) ?? null
      : null;
    const spec = ability ? ABILITIES[ability] : null;
    const flags = game.settings?.flags ?? {};
    const chargesUsed = ability ? (flags.counts?.[`${ability}:${userId}`] ?? 0) : 0;
    const limit = spec
      ? (spec.oncePerGame ? 1 : spec.maxPerGame ?? (spec.configKey ? Number(game.settings?.config?.[spec.configKey] ?? 1) : null))
      : null;
    const maxTargets = ability === 'maul' && flags.cubBonusArmed ? 2 : 1;
    return buildActionPanel({
      roleId,
      ability,
      players,
      names,
      pending,
      phase: game.phase,
      chargesUsed,
      limit,
      mode,
      alternates,
      maxTargets,
    });
  }

  /**
   * `/act` with no submission options: open the tailored ephemeral control
   * panel for the caller's role (target select, confirm button, witch modes).
   * Returns the same guard messages submit() uses for missing game/dead/phase.
   */
  async function openActPanel(interaction, { guildId, userId }, requestedAbility = null, mode = null) {
    const game = manager._game?.(guildId);
    if (!game) return ephemeral(interaction, 'No game here yet — an admin must run /game create.');
    if (game.phase === 'lobby') return ephemeral(interaction, 'The game has not started yet — the village is still gathering in the lobby.');
    if (game.phase === 'ended') return ephemeral(interaction, 'This game is over — the story has already been told.');
    const me = manager._player?.(guildId, userId);
    if (!me) return ephemeral(interaction, "You are not in this game — only this round's players may act.");
    if (!me.alive) return ephemeral(interaction, 'You are dead — the dead may not act.');
    if (requestedAbility) {
      if (!ABILITIES[requestedAbility]) return ephemeral(interaction, `There is no such action as "${requestedAbility}" — check \`/act\` for what you can do.`);
      const refusal = rawAbilityRefusal(guildId, userId, requestedAbility);
      if (refusal) return ephemeral(interaction, refusal);
    } else {
      const available = (manager.abilitiesFor?.(guildId, userId) ?? []).map((a) => a.name);
      const primary = abilityForRole(me.role);
      if (primary && !available.includes(primary) && !available.length) {
        const refusal = rawAbilityRefusal(guildId, userId, primary);
        if (refusal) return ephemeral(interaction, refusal);
      }
    }
    const panel = await buildPanelFor(guildId, userId, requestedAbility ? { ability: requestedAbility, mode } : {});
    if (!panel) return ephemeral(interaction, "You are not in this game — only this round's players may act.");
    return sendPanel(interaction, panel, '');
  }

  /** Ephemeral reply/edit carrying the role card + action panel components. */
  async function sendPanel(interaction, panel, prefix = '') {
    const content = [prefix, panel?.content].filter(Boolean).join('\n\n').slice(0, 2000);
    markAnswered(interaction);
    const body = {
      content,
      components: panel ? panelComponents(panel) : [],
      allowedMentions: { parse: [] },
    };
    if (UPDATE_DEFERRED.has(interaction) && (interaction.deferred || interaction.replied)) {
      return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
    }
    if (interaction.deferred && !interaction.replied && typeof interaction.editReply === 'function') {
      return interaction.editReply(body);
    }
    if (interaction.deferred || interaction.replied) {
      return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({ ...body, flags: MessageFlags.Ephemeral });
  }

  /** Edit the ephemeral panel message in place (witch mode switch / Change it). */
  async function editPanel(interaction, panel) {
    markAnswered(interaction);
    const body = {
      content: String(panel?.content ?? '').slice(0, 2000),
      components: panel ? panelComponents(panel) : [],
      allowedMentions: { parse: [] },
    };
    if (interaction.deferred && !interaction.replied && typeof interaction.editReply === 'function') return interaction.editReply(body);
    if (typeof interaction.update === 'function' && interaction.isFromMessage?.()) return interaction.update(body);
    if (interaction.deferred || interaction.replied) return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
    return interaction.reply({ ...body, flags: MessageFlags.Ephemeral });
  }

  /** Edit the ephemeral message into the submit confirmation + "Change it". */
  async function editConfirmation(interaction, ability, content) {
    markAnswered(interaction);
    const body = {
      content: String(content ?? '').slice(0, 2000),
      components: buttonRows([{ customId: `act:${ability}`, label: 'Change it', style: 'Secondary' }]),
      allowedMentions: { parse: [] },
    };
    if (interaction.deferred && !interaction.replied && typeof interaction.editReply === 'function') return interaction.editReply(body);
    if (typeof interaction.update === 'function' && interaction.isFromMessage?.()) return interaction.update(body);
    if (interaction.deferred || interaction.replied) return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
    return interaction.reply({ ...body, flags: MessageFlags.Ephemeral });
  }

  /**
   * Shared ability dispatcher: used by the legacy per-ability branches (kept so
   * existing callers/tests still work) and by `/act`. Everything lands in
   * GameManager, which re-validates role, phase, targets and limits.
   */
  async function dispatchAbility(interaction, ability, opts, ctx) {
    const { guildId, userId } = ctx;
    const { ids, names } = collectTargets(opts);
    if (ability === 'eclipse') {
      const res = await manager.eclipse({ guildId, actorId: userId });
      return ephemeral(interaction, res.content);
    }
    if (ability === 'martyr') {
      const res = await manager.submit({ guildId, actorId: userId, ability: 'martyr', targets: [] });
      return ephemeral(interaction, res.content);
    }
    if (ability === 'trap') {
      const res = await manager.submit({ guildId, actorId: userId, ability: 'trap', targets: [] });
      return ephemeral(interaction, res.content);
    }
    if (ability === 'witch') {
      const res = await manager.submit({
        guildId, actorId: userId, ability: 'witch', mode: opts.getString('mode'), targets: ids, targetNames: names,
      });
      return ephemeral(interaction, res.content);
    }
    if (ability === 'assassinate') {
      let targetId = ids[0] ?? null;
      if (!targetId && names.length) {
        const resolved = await manager.resolveTargetNames(guildId, names);
        if (!resolved.ok) return ephemeral(interaction, resolved.content);
        targetId = resolved.targets[0] ?? null;
      }
      if (!targetId) return ephemeral(interaction, 'Pick a target or type `player:<name>`.');
      const res = await manager.assassinate({ guildId, actorId: userId, targetId });
      return ephemeral(interaction, res.content);
    }
    if (ability === 'forge') {
      let targets = ids;
      if (!targets.length && names.length) {
        const resolved = await manager.resolveTargetNames(guildId, names);
        if (!resolved.ok) return ephemeral(interaction, resolved.content);
        targets = resolved.targets.slice(0, 1);
      }
      if (!targets.length) return ephemeral(interaction, 'Pick a target or type `player:<name>`.');
      const res = await manager.submit({
        guildId, actorId: userId, ability: 'forge', targets, text: opts.getString('text'),
      });
      return ephemeral(interaction, res.content);
    }
    if (ability === 'investigate') {
      const res = await manager.submit({
        guildId, actorId: userId, ability: 'investigate', targets: ids, targetNames: names,
      });
      return ephemeral(interaction, res.content);
    }
    if (ability === 'maul') {
      // One submit, both victims. Submitting twice made the second call OVERWRITE
      // the first (§8.3 semantics), so the primary maul target was lost.
      const targets = [...ids];
      for (const key of ['second', 'target2']) {
        const u = opts.getUser?.(key);
        if (u?.id && !targets.includes(u.id)) targets.push(u.id);
      }
      const res = await manager.submit({
        guildId, actorId: userId, ability: 'maul', targets, targetNames: names,
      });
      return ephemeral(interaction, res.content);
    }
    const res = await manager.submit({
      guildId,
      actorId: userId,
      ability,
      targets: ids,
      targetNames: names,
      text: opts.getString?.('text') ?? null,
      mode: opts.getString?.('mode') ?? null,
    });
    return ephemeral(interaction, res.content);
  }

  async function handleCommand(interaction) {
    // §2.1/§8.3 reality: /game start provisions channels, roles and DMs and can
    // easily exceed Discord's 3-second acknowledgement window. Ack immediately.
    if (typeof interaction.deferReply === 'function') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    const guildId = resolveGuildId(interaction);
    const userId = interaction.user.id;
    if (!guildId) return ephemeral(interaction, 'Werewolf is not linked to a server yet — an admin must run /game create in the server first.');
    const name = interaction.commandName;
    const opts = interaction.options;

    // --- admin-only entry points ------------------------------------------
    const needsAdmin = name === 'config' || name === 'phase' || name === 'close' || (name === 'game' && ['create', 'cancel', 'menu', 'start'].includes(opts.getSubcommand()));
    if (needsAdmin && !admin(interaction.member)) {
      return ephemeral(interaction, 'You need the **Manage Server** permission for that.');
    }

    // --- lifecycle ---------------------------------------------------------
    if (name === 'game') {
      const sub = opts.getSubcommand();
      if (sub === 'create') {
        const settings = {};
        const morning = opts.getString('morning');
        const night = opts.getString('night');
        if (morning) settings.morningStartET = morning;
        if (night) settings.nightStartET = night;
        const res = await manager.createGame({ guildId, channelId: interaction.channelId, adminId: userId, settings });
        return ephemeral(interaction, res.ok ? 'Lobby created. Players can join by clicking **Join**.' : res.content);
      }
      if (sub === 'start') {
        const forced = (opts.getString('roles') ?? '').split(',').map((r) => r.trim()).filter(Boolean);
        const res = await manager.start({ guildId, actorId: userId, overrides: forced.length ? { roles: forced } : {} });
        return ephemeral(interaction, res.ok ? res.content : res.content);
      }
      if (sub === 'menu') {
        const game = manager._game?.(guildId);
        if (!game) return ephemeral(interaction, 'No game yet — run `/game create` first.');
        return sendMenu(interaction, buildMenuPayload({ ...game.settings, phase: game.phase }, TABS[0]));
      }
      if (sub === 'cancel') {
        const res = await manager.cancel({ guildId, channelId: interaction.channelId ?? null });
        return ephemeral(interaction, res.content);
      }
    }

    // --- player surface: must be in the game at all ------------------------
    // Discord-side visibility already hides these from non-players, but a
    // command can still be invoked (stale cache, admin, DM). Refuse here too.
    if (COMMAND_ACCESS[name] === 'player') {
      const p = manager._player?.(guildId, userId);
      if (!p) return ephemeral(interaction, 'You are not in this game — click **Join** in the lobby first.');
    }

    // --- social / info -----------------------------------------------------
    if (name === 'myrole') {
      const res = await manager.myrole({ guildId, userId });
      if (res?.panel) return sendPanel(interaction, res.panel, res.content);
      return ephemeral(interaction, res.content);
    }
    if (name === 'help') {
      const res = await manager.help({ roleId: opts.getString('role') ?? null });
      return ephemeral(interaction, res.content);
    }
    if (name === 'taunt') {
      const res = await manager.taunt({ guildId, actorId: userId, text: opts.getString('text') });
      return ephemeral(interaction, res.content);
    }
    if (name === 'predict') {
      return dispatchAbility(interaction, 'predict', opts, { guildId, userId });
    }
    if (name === 'rumor') {
      const text = opts.getString('text');
      sweepRumorPending();
      // Older/mock managers without rumorPreview keep the direct path so
      // existing DM-command tests keep working.
      if (typeof manager.rumorPreview !== 'function') {
        const res = await manager.rumor({ guildId, actorId: userId, text });
        return ephemeral(interaction, res.content);
      }
      const preview = await manager.rumorPreview({ guildId, actorId: userId, text });
      if (!preview?.ok) return ephemeral(interaction, preview?.content ?? 'The rumor mill will not carry that whisper right now.');
      const remaining = Number.isFinite(Number(preview.remaining)) ? Math.max(0, Math.floor(Number(preview.remaining))) : 0;
      const prompt = `are you sure you want to send this rumor? You have ${remaining} rumors remaining for today`;
      const token = randomBytes(16).toString('hex');
      storeRumorPending(token, {
        guildId,
        userId,
        text,
        expiresAt: Date.now() + RUMOR_PENDING_TTL_MS,
      });
      markAnswered(interaction);
      const body = {
        content: prompt,
        components: buttonRows([
          { customId: `rumorconfirm:${token}`, label: 'Send rumor', style: 'Success' },
          { customId: `rumorcancel:${token}`, label: 'Cancel', style: 'Secondary' },
        ]),
        allowedMentions: { parse: [] },
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.deferred && !interaction.replied && typeof interaction.editReply === 'function') {
        const { flags: _flags, ...editBody } = body;
        return interaction.editReply(editBody);
      }
      if (interaction.deferred || interaction.replied) {
        return interaction.followUp(body);
      }
      return interaction.reply(body);
    }
    if (name === 'lastwords') {
      try {
        const res = await manager.lastwords({ guildId, actorId: userId, text: opts.getString('text') });
        return ephemeral(interaction, res?.content ?? 'Last words could not be saved.');
      } catch (err) {
        log.error?.(`[router] lastwords: ${err?.stack ?? err}`);
        return ephemeral(interaction, sanitizeEcho(`Last words could not be saved: ${err?.message ?? err}`, 300));
      }
    }
    if (name === 'config') {
      const sub = opts.getSubcommand();
      if (sub === 'show') return ephemeral(interaction, await showConfig(guildId));
      if (sub === 'set') {
        const key = opts.getString('key');
        const value = opts.getString('value');
        if (key === 'geminiKey') {
          if (!onConfig) return ephemeral(interaction, 'Narrator key is managed by the deployment (GEMINI_API_KEY env).');
          await onConfig(value);
          return ephemeral(interaction, 'Narrator API key stored for this process and persisted to the data volume.');
        }
        const res = await manager.setSetting?.({ guildId, key, value });
        return ephemeral(interaction, res?.content ?? `\`${key}\` set to \`${value}\`.`);
      }
    }

    // --- forced phase transition (admin) -----------------------------------
    if (name === 'phase') {
      const res = await manager.forcePhase?.({ guildId, phase: opts.getSubcommand() });
      return ephemeral(interaction, res?.content ?? 'Forced phase change is unavailable.');
    }

    if (name === 'close') {
      const res = await manager.closeVillage?.({ guildId });
      return ephemeral(interaction, res?.content ?? 'Closing the village is unavailable.');
    }

    // --- abilities ---------------------------------------------------------
    // `/act` is the only registered ability command; the legacy per-ability
    // branches below stay wired to the same dispatcher so old callers/tests
    // keep working.
    if (name === 'act') {
      const ability = String(opts.getString('ability') ?? '').trim().toLowerCase();
      const hasTarget = Boolean(
        opts.getUser?.('target') || opts.getUser?.('target2') || opts.getUser?.('target3')
        || String(opts.getString?.('player') ?? '').trim(),
      );
      const mode = String(opts.getString?.('mode') ?? '').trim().toLowerCase();
      const text = String(opts.getString?.('text') ?? '').trim();
      const hasSelection = hasTarget || Boolean(text);
      const forgeHelp = 'Use `/act ability:forge target:<player> text:<role name>` — the menu only picks the target, so a forged role name must be typed.';
      if (!ability) {
        if (hasSelection) return ephemeral(interaction, 'Pick an ability, or run `/act` with no options to open your action panel.');
        return openActPanel(interaction, { guildId, userId }, null, mode);
      }
      if (!ABILITIES[ability]) return ephemeral(interaction, `There is no such action as "${ability}" — check \`/act\` for what you can do.`);
      if (ability === 'forge' && text && !hasTarget) return ephemeral(interaction, forgeHelp);
      if (!hasSelection) {
        const spec = ABILITIES[ability];
        // Confirm-only powers (trap, eclipse) have nothing to pick: naming them
        // acts immediately. Everything else opens its control panel.
        if (spec && (spec.target === 'none' || !spec.target)) {
          return dispatchAbility(interaction, ability, opts, { guildId, userId });
        }
        return openActPanel(interaction, { guildId, userId }, ability, mode);
      }
      return dispatchAbility(interaction, ability, opts, { guildId, userId });
    }
    if (name === 'trap') {
      return dispatchAbility(interaction, 'trap', opts, { guildId, userId });
    }
    if (name === 'eclipse') {
      return dispatchAbility(interaction, 'eclipse', opts, { guildId, userId });
    }
    if (name === 'investigate') {
      return dispatchAbility(interaction, 'investigate', opts, { guildId, userId });
    }
    if (name === 'witch') {
      return dispatchAbility(interaction, 'witch', opts, { guildId, userId });
    }
    if (name === 'assassinate') {
      return dispatchAbility(interaction, 'assassinate', opts, { guildId, userId });
    }
    if (name === 'forge') {
      return dispatchAbility(interaction, 'forge', opts, { guildId, userId });
    }
    if (TARGET_COMMANDS.has(name)) {
      return dispatchAbility(interaction, name, opts, { guildId, userId });
    }

    return ephemeral(interaction, `\`/${name}\` is not wired yet.`);
  }

  async function showConfig(guildId, nowMs = Date.now()) {
    const game = manager._game(guildId);
    if (!game) {
      const def = nextPhaseTimes(nowMs, '08:00', '20:00', 'America/New_York');
      const suffix = (ms) => (when(ms) ? ` - next ${when(ms)}` : '');
      return (
        'No game in this server. Defaults: ' +
        `Morning 08:00 ET${suffix(def.morningAt)}, ` +
        `Night 20:00 ET${suffix(def.nightAt)}, ` +
        'dawn lockout 30 min.'
      );
    }
    const s = game.settings;
    const nextTimes = nextPhaseTimes(nowMs, s.morningStartET ?? '08:00', s.nightStartET ?? '20:00', s.timezone ?? 'America/New_York');
    const nextSuffix = (ms) => (when(ms) ? ` - next ${when(ms)}` : '');
    return [
      `**Werewolf settings** (phase: ${game.phase})`,
      `Morning Start: \`${s.morningStartET}\` ET${nextSuffix(nextTimes.morningAt)}`,
      `Night Start: \`${s.nightStartET}\` ET${nextSuffix(nextTimes.nightAt)}`,
      `Dawn lockout: \`${s.dawnLockoutMin}\` min`,
      `Theme: \`${s.theme ?? 'Gothic Village'}\``,
      `Narrator key: \`${process.env.GEMINI_API_KEY ? 'set via env' : 'not set (static template tier)'}\``,
    ].join('\n');
  }

  async function handleButton(interaction) {
    const guildId = resolveGuildId(interaction);
    if (!guildId) return ephemeral(interaction, 'Werewolf is not linked to a server yet — an admin must run /game create in the server first.');
    const userId = interaction.user.id;
    const id = interaction.customId;

    if (id === ROLE_CHECK_BUTTON_ID) {
      await deferEphemeral(interaction);
      const res = await manager.myrole({ guildId, userId });
      if (res?.panel) return sendPanel(interaction, res.panel, res.content);
      return ephemeral(interaction, res.content);
    }
    if (id === 'lobby-ping') {
      await deferEphemeral(interaction);
      const res = await manager.togglePlayerRole?.({ guildId, userId });
      return ephemeral(interaction, res?.content ?? 'Role toggling is not available.');
    }
    if (id === 'lobby-join' || id === 'lobby-leave') {
      const key = `lobby:${guildId}:${userId}`;
      if (IN_FLIGHT.has(key)) return ephemeral(interaction, 'That action is already being processed — one moment.');
      IN_FLIGHT.add(key);
      try {
        await deferEphemeral(interaction);
        const res = id === 'lobby-join'
          ? await manager.join(guildId, userId)
          : await manager.leave(guildId, userId);
        return ephemeral(interaction, res.content);
      } finally {
        IN_FLIGHT.delete(key);
      }
    }
    if (id === 'game-start') {
      if (!admin(interaction.member)) return ephemeral(interaction, 'Only an admin can start the game.');
      const key = `start:${guildId}`;
      if (IN_FLIGHT.has(key)) return ephemeral(interaction, 'The game is **already starting** — hold on.');
      IN_FLIGHT.add(key);
      try {
        await deferEphemeral(interaction);
        const res = await manager.start({ guildId, actorId: userId });
        return ephemeral(interaction, res.content);
      } finally {
        IN_FLIGHT.delete(key);
      }
    }
    if (id === 'game-cancel') {
      if (!admin(interaction.member)) return ephemeral(interaction, 'Only an admin can cancel the game.');
      await deferEphemeral(interaction);
      const res = await manager.cancel({ guildId, channelId: interaction.channelId ?? null });
      return ephemeral(interaction, res.content);
    }
    if (id.startsWith('rumorconfirm:') || id.startsWith('rumorcancel:')) {
      const isConfirm = id.startsWith('rumorconfirm:');
      const token = id.slice(isConfirm ? 'rumorconfirm:'.length : 'rumorcancel:'.length);
      const pending = RUMOR_PENDING.get(token);
      // Validate before deferUpdateFor: refusals must stay ephemeral
      // follow-ups, not edits of the (possibly other user's) prompt.
      if (!pending || pending.expiresAt <= Date.now()) {
        if (pending) RUMOR_PENDING.delete(token);
        return ephemeral(interaction, 'This rumor confirmation is no longer valid. Run /rumor again.');
      }
      if (pending.guildId !== guildId) {
        return ephemeral(interaction, 'This rumor confirmation is no longer valid. Run /rumor again.');
      }
      if (pending.userId !== userId) {
        return ephemeral(interaction, 'This rumor confirmation is not yours.');
      }
      // Delete before sending so a double-click cannot double-post.
      RUMOR_PENDING.delete(token);
      if (!isConfirm) {
        await deferUpdateFor(interaction);
        markAnswered(interaction);
        const body = { content: 'Rumor cancelled.', components: [], allowedMentions: { parse: [] } };
        if (interaction.deferred && !interaction.replied && typeof interaction.editReply === 'function') {
          return interaction.editReply(body);
        }
        if (typeof interaction.update === 'function' && interaction.isFromMessage?.()) return interaction.update(body);
        if (interaction.deferred || interaction.replied) return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
        return interaction.reply({ ...body, flags: MessageFlags.Ephemeral });
      }
      await deferUpdateFor(interaction);
      const res = await manager.rumor({ guildId: pending.guildId, actorId: pending.userId, text: pending.text });
      markAnswered(interaction);
      const body = { content: String(res?.content ?? '').slice(0, 2000), components: [], allowedMentions: { parse: [] } };
      if (interaction.deferred && !interaction.replied && typeof interaction.editReply === 'function') {
        return interaction.editReply(body);
      }
      if (typeof interaction.update === 'function' && interaction.isFromMessage?.()) return interaction.update(body);
      if (interaction.deferred || interaction.replied) return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
      return interaction.reply({ ...body, flags: MessageFlags.Ephemeral });
    }
    if (id.startsWith('vote:')) {
      const res = await manager.vote({ guildId, voterId: userId, targetId: id.slice(5), messageId: interaction.message?.id ?? null });
      return ephemeral(interaction, res.content);
    }
    if (id.startsWith('packvote:')) {
      const res = await manager.submit({
        guildId, actorId: userId, ability: 'maul', targets: [id.slice('packvote:'.length)],
      });
      return ephemeral(interaction, res.content);
    }

    // TASK U1: action panel buttons (witch mode switch, confirm, Change it).
    const act = parseActionComponent(id);
    if (act) {
      const refusal = panelRefusal(guildId, userId, act.ability);
      if (refusal) return ephemeral(interaction, refusal);
      if (id.startsWith('actmode:')) {
        await deferUpdateFor(interaction);
        const panel = await buildPanelFor(guildId, userId, { ability: act.ability, mode: act.mode });
        if (!panel) return ephemeral(interaction, 'That action is not yours.');
        return editPanel(interaction, panel);
      }
      if (id.startsWith('actgo:')) {
        await deferUpdateFor(interaction);
        const res = act.ability === 'eclipse'
          ? await manager.eclipse({ guildId, actorId: userId })
          : await manager.submit({
            guildId, actorId: userId, ability: act.ability,
            targets: act.ability === 'maul' ? [KILL_NO_ONE_ID] : [],
          });
        return editConfirmation(interaction, act.ability, res.content);
      }
      // `act:<ability>` on a button is the "Change it" link back to the panel.
      await deferUpdateFor(interaction);
      const panel = await buildPanelFor(guildId, userId, { ability: act.ability });
      if (!panel) return ephemeral(interaction, 'That action is not yours.');
      return editPanel(interaction, panel);
    }

    // Schedule tab forced transition (`force:day` / `force:night`): resolve the
    // current phase now, then re-render the tab so the button label flips.
    const forced = parseForceButton(id);
    if (forced) {
      if (!admin(interaction.member)) return ephemeral(interaction, 'You need the **Manage Server** permission for that.');
      await deferUpdateFor(interaction);
      const res = await manager.forcePhase?.({ guildId, phase: forced.phase });
      const game = manager._game?.(guildId);
      const payload = buildMenuPayload({ ...(game?.settings ?? {}), phase: game?.phase }, 'Schedule');
      if (!res?.ok) {
        payload.embed.description = `**${res?.content ?? 'Forced phase change is unavailable.'}**\n\n${payload.embed.description ?? ''}`.slice(0, 4000);
      }
      return sendMenu(interaction, payload, 'update');
    }

    // §3 Admin Setup Menu toggles: apply, then re-render the same tab.
    const cfg = parseConfigButton(id);
    if (cfg) {
      if (!admin(interaction.member)) return ephemeral(interaction, 'You need the **Manage Server** permission for that.');
      const res = await manager.setSetting({ guildId, key: cfg.key, value: cfg.value });
      const game = manager._game?.(guildId);
      const payload = buildMenuPayload({ ...(game?.settings ?? {}), phase: game?.phase }, cfg.tab ?? TABS[0]);
      if (!res.ok) payload.embed.description = `❌ ${res.content}\n\n${payload.embed.description ?? ''}`.slice(0, 4000);
      return sendMenu(interaction, payload, 'update');
    }
    return ephemeral(interaction, 'That button is no longer active.');
  }

  async function handleSelect(interaction) {
    const id = interaction.customId;
    const guildId = resolveGuildId(interaction);
    if (!guildId) return ephemeral(interaction, 'Werewolf is not linked to a server yet — an admin must run /game create in the server first.');
    const value = interaction.values?.[0];

    if (id === MENU_SELECT_ID) {
      const game = manager._game?.(guildId);
      return sendMenu(interaction, buildMenuPayload({ ...(game?.settings ?? {}), phase: game?.phase }, value), 'update');
    }
    if (id === 'vote' && value) {
      const res = await manager.vote({ guildId, voterId: interaction.user.id, targetId: value });
      return ephemeral(interaction, res.content);
    }
    if (id === 'packvote' && value) {
      const res = await manager.submit({
        guildId, actorId: interaction.user.id, ability: 'maul', targets: [value],
      });
      return ephemeral(interaction, res.content);
    }
    // TASK U1: action panel target select -> manager.submit, then edit the
    // ephemeral message into the confirmation with a "Change it" button.
    const act = parseActionComponent(id);
    if (act && id.startsWith('act:')) {
      const userId = interaction.user.id;
      const refusal = panelRefusal(guildId, userId, act.ability);
      if (refusal) return ephemeral(interaction, refusal);
      if (act.ability === 'forge') {
        return ephemeral(interaction, 'Use `/act ability:forge target:<player> text:<role name>` — the menu only picks the target, so a forged role name must be typed.');
      }
      const values = interaction.values ?? [];
      if (!values.length) return ephemeral(interaction, 'Pick a target first.');
      await deferUpdateFor(interaction);
      let targets = values.map(String);
      let mode = act.mode;
      if (act.ability === 'witch') {
        const prefixed = /^(ward|curse):(.+)$/.exec(targets[0]);
        if (prefixed) {
          mode = prefixed[1];
          targets = [prefixed[2]];
        } else if (!mode) {
          mode = 'ward';
        }
      }
      const res = await manager.submit({ guildId, actorId: userId, ability: act.ability, targets, mode });
      return editConfirmation(interaction, act.ability, res.content);
    }
    // §3 enum settings: apply the chosen value, then re-render the same tab.
    const sel = parseConfigSelect(id);
    if (sel) {
      if (!admin(interaction.member)) return ephemeral(interaction, 'You need the **Manage Server** permission for that.');
      if (!value) return ephemeral(interaction, 'No value selected.');
      const res = await manager.setSetting({ guildId, key: sel.key, value });
      const game = manager._game?.(guildId);
      const payload = buildMenuPayload({ ...(game?.settings ?? {}), phase: game?.phase }, sel.tab);
      if (!res.ok) payload.embed.description = `**Error:** ${res.content}\n\n${payload.embed.description ?? ''}`.slice(0, 4000);
      return sendMenu(interaction, payload, 'update');
    }
    return ephemeral(interaction, 'That menu is no longer active.');
  }

  async function handleAutocomplete(interaction) {
    try {
      if (interaction.commandName === 'act') {
        const guildId = resolveGuildId(interaction);
        const userId = interaction.user?.id;
        const focused = String(interaction.options?.getFocused?.() ?? '').toLowerCase();
        const list = typeof manager.abilitiesFor === 'function'
          ? (manager.abilitiesFor(guildId, userId) ?? [])
          : [];
        const choices = list
          .filter((a) => String(a.name ?? '').toLowerCase().includes(focused)
            || String(a.description ?? '').toLowerCase().includes(focused))
          .slice(0, 25)
          .map((a) => ({ name: `${a.name} — ${a.description}`.slice(0, 100), value: a.name }));
        return interaction.respond(choices);
      }
      const focused = interaction.options.getFocused() ?? '';
      return interaction.respond(autocompleteRole(focused).map((r) => ({ name: `${r.name} (${r.id})`.slice(0, 100), value: r.id })));
    } catch {
      try { return await interaction.respond([]); } catch { return undefined; }
    }
  }

  return {
    /** One listener for every interaction type the bot accepts. */
    async handle(interaction) {
      try {
        if (interaction.isAutocomplete()) return await handleAutocomplete(interaction);
        if (interaction.isChatInputCommand()) return await handleCommand(interaction);
        if (interaction.isButton()) return await handleButton(interaction);
        if (interaction.isStringSelectMenu()) return await handleSelect(interaction);
        return undefined;
      } catch (err) {
        const ref = makeRef();
        const where = interaction.commandName
          ? `/${interaction.commandName}`
          : (interaction.customId ?? 'interaction');
        log.error?.(`[router#${ref}] ${where}: ${err?.stack ?? err}`);
        // Autocomplete interactions cannot take an ephemeral message.
        if (interaction.isAutocomplete?.()) {
          try { return await interaction.respond([]); } catch { return undefined; }
        }
        // Exactly one ephemeral answer per interaction: if a reply already went
        // out before the throw, log it and stop rather than send a second one.
        if (wasAnswered(interaction)) return undefined;
        const content = describeRouterError(err, { ref });
        try {
          return await ephemeral(interaction, content);
        } catch {
          return undefined;
        }
      }
    },
  };
}
