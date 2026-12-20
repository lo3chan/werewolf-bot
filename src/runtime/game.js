// src/runtime/game.js — the execution layer Spec v2 was missing.
//
// Every other module in this repo returns *plans* (plain data) or pure
// results; nothing turned them into Discord side effects. GameManager owns
// that: it is the only place that touches the store, the resolver and the
// `io` adapter together, so the spec rules live in exactly one state machine.
//
// `io` contract (implemented by runtime/discordAdapter.js, faked in tests):
//   assignRole(userId, roleName)          -> Promise<void>
//   removeRole(userId, roleName)          -> Promise<void>
//   createChannel({name, deny, allow, public}) -> Promise<channelId> (idempotent)
//   openVillage()                          -> Promise<true> (intermission: @everyone can talk)\n//   pinMessage(channel, messageId, pinned) -> Promise<boolean> (pins in #village-square)\n//   clearPins(channel)                     -> Promise<number> (unpin everything on a new game)\n//   toggleRole(userId, roleName)           -> Promise<boolean|null> (lobby role toggle)
//   deleteChannel(name)                   -> Promise<void>
//   grantChannel(userId, channelName)     -> Promise<void>
//   send(target, payload)                 -> Promise<messageId>   (name or id)
//   editMessage(target, messageId, payload)-> Promise<void>
//   dm(userId, payload)                   -> Promise<boolean>     (false = DMs closed)
//
// All persistence goes through src/store/db.js (sqlite/WAL, §2.2). Runtime
// bookkeeping that is not a first-class column (channel ids, message ids,
// night number, cooldowns) lives inside the game's `settings` blob under
// `run`, which `store.updateSettings` merges atomically.

import {
  createLobby,
  joinLobby,
  leaveLobby,
  validateStart,
  provisionPlan,
  cancelGamePlan,
  modKillPlan,
  MIN_PLAYERS,
} from '../scheduler/lifecycle.js';
import {
  computeNextFire,
  dawnLockout,
  maulConsensus,
  buildWitchPingPayload,
  DEFAULT_ZONE,
} from '../scheduler/phases.js';
import { resolveNight } from '../engine/resolver.js';
import { checkWin } from '../engine/wincheck.js';
import { autoBalance, validateSetup, apprenticeMentorOf } from '../engine/autobalance.js';
import { ROLES, getRole, isPackKiller, hasDenAccess, canAlphaInfectTarget } from '../engine/roles.js';
import { buildHangingPoll, resolveHangingPoll, applyEclipse, KILL_NO_ONE_ID, KILL_NO_ONE_LABEL } from '../discord/polls.js';
import { generateSummary, renderStaticTemplate, redactForAI, plainDisplayName, safeTheme } from '../ai/narrator.js';
import { ALIVE_ROLE, DEAD_ROLE, stripAlive_addDead } from '../discord/permissions.js';
import { buildRoleCheckButton, sanitizeWolfRelay, pickDelayMs } from '../discord/interactions.js';
import { getHelp } from '../social/help.js';
import { roleBrief, teamLabel } from '../social/briefs.js';
import { detailedRoleDescription } from '../social/roleDescriptions.js';
import { canSendRumor, stripPings, rumorRejectionText } from '../social/rumor.js';
import { setLastWords, getLastWords, clearLastWords, resolveDeathMessage, MAX_LAST_WORDS } from '../social/lastwords.js';
import { sanitizePlayerText, sanitizeEcho } from '../social/safetext.js';
import { validateSettings } from '../social/config.js';
import { abilityForRole, buildActionPanel, allowsSelfTarget } from './actionPanel.js';
import { rel, shortTime, when, nextPhaseTimes, nextMorningAndNight } from '../time/discordTime.js';

// TASK B: never post a broken narration. The AI layer has its own retry gate,
// but the runtime must not trust whatever comes back from it: prompt echoes,
// chain-of-thought drafts, runaway or empty output all get rejected here and
// replaced with the offline static template.
const NARRATE_ECHO_PATTERNS = [
  [/constraint\s*\d/i, 'prompt echo (constraint)'],
  [/spoiler rules/i, 'prompt echo (spoiler rules)'],
  [/input data/i, 'prompt echo (input data)'],
  [/\bdraft \d/i, 'prompt echo (draft)'],
  [/role:\s*narrator/i, 'prompt echo (role narrator)'],
  [/(```|~~~)/, 'fenced code block'],
  [/^\s*#{1,6}\s/m, 'markdown heading'],
  [/^\s*(?:[-*•]|\d+[.)])\s+(?!(?:role|theme|goal|constraint)\b)\S/im, 'markdown list'],
  [/\]\([^)]*\)/, 'markdown link'],
  [/\|\|/, 'spoiler markup'],
  [/^\s*(?:narration|outcome|roster|night)\s*:/im, 'label echo'],
  [/"(?:night|outcome|nights|roster|deceasedNames|revealedRoles)"\s*:/, 'payload JSON echo'],
  [/^\s*\*\*(?:epilogue|night \d+ begins|dawn breaks|the village hangs|final roles)\b/i, 'echoed post headline'],
  [/<[@#]|<t:|<a:|<:/, 'discord token fragment'],
  [/\b(?:night|nights|outcome|roster|deceasedNames|revealedRoles)\s*:\s*(?:\d|["\[{]|true|false|null)/, 'unquoted payload fragment'],
];

/** Hard ceiling for posted narration; longer output falls back to the template. */
export const NARRATION_MAX_CHARS = 1500;

/** Public role label for a curse death: the true role is hidden from everyone but the Witch. */
export const CURSE_HIDDEN_ROLE_LABEL = 'Unknown (hidden by a curse)';

export function sanitizeNarration(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  // 3+ blank lines collapse to a single blank line between paragraphs.
  return text.replace(/\n[ \t]*\n[ \t]*\n(?:[ \t]*\n)*/g, '\n\n');
}

// Factual line(s) first, exactly one blank line, then the trimmed narration.
// Never emits an empty paragraph or trailing blank lines.
function withNarration(headline, narration) {
  const prose = String(narration ?? '').replace(/\n+$/g, '').trim();
  return prose ? `${headline}\n\n${prose}` : headline;
}

function hasDuplicateSentence(text) {
  const sentences = String(text ?? '')
    .split(/[.!?]+/)
    .map((s) => s.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter((s) => s.length >= 10);
  const seen = new Set();
  for (const sentence of sentences) {
    if (seen.has(sentence)) return true;
    seen.add(sentence);
  }
  return false;
}

export function narrationRejectReason(text) {
  for (const [re, reason] of NARRATE_ECHO_PATTERNS) {
    if (re.test(text)) return reason;
  }
  if (hasDuplicateSentence(text)) return 'duplicate sentence';
  if (text.length < 20) return `too short (${text.length} chars)`;
  if (text.length > 1000) return `too long (${text.length} chars)`;
  return null;
}

function narrateTemplateContext(event) {
  const safeEvent = event && typeof event === 'object' ? event : {};
  return { ...redactForAI(safeEvent), kind: safeEvent.kind, players: safeEvent.players };
}

/**
 * The default primer every player receives with their role card (DM at Start,
 * and again from /myrole). Role-specific instructions come from getHelp(); this
 * block is the part that is identical for all roles, and it carries the actual
 * clock anchors so nobody has to ask when the night ends.
 */
export function howToPlay(settings = {}, nowMs = Date.now()) {
  const morning = settings.morningStartET ?? '08:00';
  const night = settings.nightStartET ?? '20:00';
  const zone = settings.timezone ?? DEFAULT_ZONE;
  const nextTimes = nextMorningAndNight(nowMs, morning, night, zone);
  const clockTag = (ms) => {
    const t = shortTime(ms);
    const r = rel(ms);
    return t && r ? ` (${t} · ${r})` : '';
  };
  return [
    '**How to play**',
    `- Two clocks drive the game: **Morning Start ${morning}**${clockTag(nextTimes.morningAt)} resolves the night, **Night Start ${night}**${clockTag(nextTimes.nightAt)} resolves the day (${zone}).`,
    '- **At night**, if you have a role command, run it with a target. Your choice locks at Morning Start, and picking again the same night replaces it.',
    '- **By day**, vote in the ballot posted in #village-square. The most-voted player is hanged when night falls; ties follow the admin tie-breaker (No Lynch by default).',
    '- **/myrole** re-sends this card privately. **/help role:<name>** explains any role; **/help** lists everything.',
    '- **Dead?** You keep #graveyard, and one **/lastwords** message. No votes or actions from beyond.',
  ].join('\n');
}

// Imported here (not only at the top) so the formatHelpCard helper is the one
// self-contained change to game.js: both /help paths share renderHelpCard.
import { renderHelpCard } from '../social/help.js';

/**
 * Render a getHelp() card (or a plain string) into Discord markdown.
 * Cards carry { title, alignment, win, syntax, edgeNotes, sections }; the shared
 * renderHelpCard handles both legacy card.alignment cards and new section cards.
 */
export function formatHelpCard(card) {
  return renderHelpCard(card);
}

// Ability -> who may cast it, and in which phase. `maul` has no fixed role
// list: any living wolf killer (isPackKiller) votes the pack kill (§4.1).
export const ABILITIES = Object.freeze({
  maul: { roles: null, phase: 'night', target: 'player' },
  infect: { roles: ['alpha-wolf'], phase: 'night', target: 'player', oncePerGame: true },
  frame: { roles: ['wolf-shaman'], phase: 'night', target: 'player' },
  sniff: { roles: ['wolf-seer'], phase: 'night', target: 'player' },
  haunt: { roles: ['nightmare-wolf'], phase: 'night', target: 'player', cooldownNights: 2 },
  silence: { roles: ['silencer-wolf'], phase: 'night', target: 'player', cooldownNights: 3 },
  forge: { roles: ['forger-wolf'], phase: 'night', target: 'player', maxPerGame: 2 },
  eclipse: { roles: ['shadow-wolf'], phase: 'day', target: 'none', oncePerGame: true },
  betray: { roles: ['white-werewolf'], phase: 'night', target: 'player', oncePerGame: true },
  inspect: { roles: ['seer'], phase: 'night', target: 'player' },
  investigate: { roles: ['detective'], phase: 'night', target: 'three' },
  heal: { roles: ['doctor', 'jesus'], phase: 'night', target: 'player' },
  witch: { roles: ['witch'], phase: 'night', target: 'player' },
  trap: { roles: ['trapper'], phase: 'night', target: 'none', configKey: 'trapperCharges' },
  revive: { roles: ['shaman'], phase: 'night', target: 'dead', oncePerGame: true },
  assassinate: { roles: ['assassin'], phase: 'any', target: 'player', oncePerGame: true },
  // §4.3: douse may be chosen at any time while alive (day or night).
  douse: { roles: ['arsonist'], phase: 'night', allowDay: true, target: 'player' },
  predict: { roles: ['monster-hunter'], phase: 'night', target: 'player' },
  martyr: { roles: ['martyr'], phase: 'night', target: 'none', oncePerGame: true },
});

/** Short human one-liner per ability, for the /act autocomplete (<= 60 chars). */
export const ABILITY_BLURB = Object.freeze({
  maul: 'Vote with the pack to kill tonight',
  infect: 'Infect tonight\'s victim instead of killing',
  frame: 'Make a player read as a Wolf tonight',
  sniff: 'Learn if a player detects as a Wolf',
  haunt: 'Roleblock a player tonight',
  silence: 'Mute a player in the village tomorrow',
  forge: 'Rewrite a dead player\'s revealed role',
  eclipse: 'Double wolf votes in today\'s hanging',
  betray: 'Kill a fellow Wolf once per game, from Night 2',
  inspect: 'Learn whether a player is a Wolf',
  investigate: 'Check three players for a Wolf',
  heal: 'Protect a player from tonight\'s kill',
  witch: 'Ward free, or curse once (unblockable)',
  trap: 'Arm your trap on yourself tonight',
  revive: 'Bring a dead player back at morning',
  assassinate: 'Kill a player instantly, any phase',
  douse: 'Douse a player to die with you',
  predict: 'Predict who the pack will maul tonight',
  martyr: 'Take the killing blow meant for someone else (1/game)',
});

/** Short player-facing names for abilities (never raw ids) in refusal copy. */
const ABILITY_REFUSAL_NAME = Object.freeze({
  maul: 'pack maul',
  infect: 'infection',
  frame: 'framing',
  sniff: 'sniff',
  haunt: 'haunting',
  silence: 'silencing',
  forge: 'forging',
  eclipse: 'eclipse',
  betray: 'betrayal',
  inspect: 'inspection',
  investigate: 'investigation',
  heal: 'healing',
  witch: 'witch power',
  trap: 'trapping',
  revive: 'revival',
  assassinate: 'assassination',
  douse: 'dousing',
  predict: 'prediction',
  martyr: 'sacrifice',
});

// Wrong-phase refusals in plain English with a little village flavour.
const NIGHT_ONLY_REFUSAL = Object.freeze({
  maul: 'The pack hunts at night — wait for nightfall to vote on a maul.',
  infect: 'The infection spreads only in darkness — wait for nightfall to choose a victim.',
  frame: 'Framing a player is night work — wait for nightfall.',
  sniff: 'The wolf-seer sniffs the air at night — wait for nightfall.',
  haunt: 'The nightmare only walks at night — wait for nightfall to haunt someone.',
  silence: 'The silencer steals voices at night — wait for nightfall to silence someone.',
  forge: 'Forging a reveal is night work — wait for nightfall.',
  betray: 'The Traitor Wolf strikes in the dark — wait for nightfall.',
  inspect: 'Your vision only clears at night — wait for nightfall to inspect someone.',
  investigate: 'Answers only come after dark — wait for nightfall to investigate three players.',
  heal: 'Your vigil is a night watch — wait for nightfall to guard someone.',
  witch: "The witch's ward and curse only work at night - wait for nightfall.",
  trap: 'The trap can only be armed at night — wait for nightfall.',
  revive: 'The dead return at night — wait for nightfall to revive someone.',
  predict: 'Predicting is night work — wait for nightfall to pick a name.',
  martyr: 'The sacrifice must be offered at night — wait for nightfall.',
});
const DAY_ONLY_REFUSAL = Object.freeze({
  eclipse: "The eclipse can only be called by daylight — wait for the day's vote.",
});

function phaseRefusalText(ability, spec) {
  if (spec.phase === 'day') {
    return DAY_ONLY_REFUSAL[ability] ?? 'That power only works by daylight — wait for the day and try again.';
  }
  return NIGHT_ONLY_REFUSAL[ability] ?? 'That power only works at night — wait for nightfall and try again.';
}

const ABILITY_NOUN = (ability) => ABILITY_REFUSAL_NAME[ability] ?? 'power';

const ROLE_LABEL = (roleId) => getRole(roleId)?.name ?? roleId;
const PIN_SLOT_KEYS = Object.freeze({
  poll: 'pinnedPollId',
  story: 'pinnedStoryId',
  roles: 'pinnedRolesId',
  pack: 'pinnedPackId',
});

/**
 * Buffered stand-in for `io` until the Discord client is ready. `io` cannot be
 * built before login (it needs the guild), so the manager is constructed first
 * and the adapter is attached on `clientReady`. A call made before then is
 * queued with its own promise and replayed, in order, against the real adapter,
 * so the original caller receives the real return value. Nothing at boot can
 * crash because a message went out a moment early.
 */
class BufferedIo {
  constructor() {
    this.pending = [];
    this.disposed = false;
  }

  /** Proxy stand-in: every method call becomes a queued, individually-settled promise. */
  createProxy() {
    return new Proxy({}, {
      get: (_target, prop) => {
        if (typeof prop === 'symbol') return undefined;
        const method = String(prop);
        return (...args) => this.enqueue(method, args);
      },
    });
  }

  enqueue(method, args) {
    return new Promise((resolve, reject) => {
      if (this.disposed) {
        reject(new Error(`GameManager: disposed before the io adapter was attached (io.${method} dropped)`));
        return;
      }
      this.pending.push({ method, args, resolve, reject });
    });
  }

  /** Replay queued calls serially against `io` so their original order holds. */
  async replay(io) {
    const queue = this.pending.splice(0, this.pending.length);
    for (const call of queue) {
      try {
        const fn = io?.[call.method];
        if (typeof fn !== 'function') {
          throw new Error(`GameManager: io adapter has no ${call.method}() (buffered io.${call.method} cannot be replayed)`);
        }
        call.resolve(await fn.apply(io, call.args));
      } catch (err) {
        call.reject(err);
      }
    }
    return queue.length;
  }

  /** Fail everything still queued; calls made from here on fail immediately. */
  dispose() {
    this.disposed = true;
    const queue = this.pending.splice(0, this.pending.length);
    for (const call of queue) {
      call.reject(new Error(`GameManager: disposed before the io adapter was attached (io.${call.method} dropped)`));
    }
    return queue.length;
  }
}

/** §3.1 Admin Setup Menu board -> the resolver's `config` object (§5.2/§3.1). */
export function engineConfigFromBoard(board) {
  const t = board.roleTweaks ?? {};
  return {
    drunkAwakenNight: t.drunkAwakenNight ?? 3,
    tannerMode: (t.tannerMode === 'Shared Win on Night 3 Death' || t.tannerMode === 'Shared Win on Rolled-Night Hang') ? 'shared' : 'instant',
    doctorRepeatHeal: Boolean(t.doctorRepeat),
    trapperCharges: t.trapperCharges ?? 1,
    // §3.1/§8.2 default is REVOKE the lodge; Double-Agent Mode is opt-in.
    alphaDoubleAgent: t.alphaMasonRevoke === false,
    collaboratorDenAccess: Boolean(t.collaboratorDenAccess),
    forgerMode: t.forgerMode ?? 'Replace Last Words',
  };
}

/** §3.1 schedule board -> the flat keys the scheduler consumes. */
export function scheduleFromBoard(board) {
  const s = board.schedule ?? {};
  return {
    morningStartET: s.morningStart ?? '08:00',
    nightStartET: s.nightStart ?? '20:00',
    dawnLockoutMin: s.dawnLockoutMinutes ?? 30,
    timezone: s.timezone ?? DEFAULT_ZONE,
    reminderPing: Boolean(s.phaseLockReminder),
  };
}

/**
 * §3.1 voting / rumor / narrator board -> the flags the runtime consults.
 * Everything the Admin Setup Menu can toggle has to land somewhere real,
 * otherwise the menu is decoration (see R2-7).
 */
export function runtimeFromBoard(board) {
  const v = board.voting ?? {};
  const r = board.rumor ?? {};
  const a = board.ai ?? {};
  return {
    voteMode: v.mode ?? 'public',
    tieMode: v.tie ?? 'No Lynch',
    rumorCfg: {
      rumorEnabled: r.enabled !== false,
      maxPerDay: r.maxPerDay ?? 1,
      allowedPhases: r.allowedPhases ?? 'Day Only',
      silencerBlocks: r.silencerBlocks !== false,
    },
    aiEnabled: a.enabled !== false,
  };
}

/** Deterministic-per-call shuffle with an injectable RNG (tests pin it). */
function shuffle(list, rng) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const raw = Number(rng());
    const safe = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1 - Number.EPSILON) : 0;
    const j = Math.min(i, Math.floor(safe * (i + 1)));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * §8 test mode: inert stand-in players, so one human can run a whole night
 * cycle alone. They hold real roles and can be voted on and killed, but they
 * have no Discord presence and take no actions.
 */
export const PHANTOM_PREFIX = 'phantom:';
export const isPhantomId = (id) => String(id).startsWith(PHANTOM_PREFIX);

/**
 * Wrap an io adapter so a phantom never touches Discord: no role grants, no
 * DMs, no channel overwrites, no admin lookups. Everything else passes through.
 */
export function guardPhantoms(io) {
  const USER_FIRST = new Set(['assignRole', 'removeRole', 'dm', 'grantChannel', 'revokeChannel', 'setSilence']);
  return new Proxy(io, {
    get(target, prop) {
      const original = target[prop];
      if (typeof original !== 'function') return original;
      const name = String(prop);
      if (USER_FIRST.has(name)) {
        return (userId, ...rest) => (isPhantomId(userId) ? Promise.resolve(true) : original.call(target, userId, ...rest));
      }
      if (name === 'assignRolesBulk') {
        return (pairs) => original.call(target, (pairs ?? []).filter(([id]) => !isPhantomId(id)));
      }
      if (name === 'grantChannelBulk' || name === 'setSilenceBulk') {
        return (ids, ...rest) => original.call(target, (ids ?? []).filter((id) => !isPhantomId(id)), ...rest);
      }
      if (name === 'adminsIn' || name === 'privilegedPlayers') {
        return (ids) => original.call(target, (ids ?? []).filter((id) => !isPhantomId(id)));
      }
      return original.bind(target);
    },
  });
}

/** Plain-English, lore-flavored reason a day ended without a hanging. */
export function noHangingReasonText(reason) {
  const key = String(reason ?? '');
  if (key === 'no-kill') return 'The village chose mercy — nobody hangs.';
  if (key === 'tie-no-lynch' || key === 'tie' || key === 'tie-random') return 'The vote split and nobody hangs.';
  if (key === 'min-threshold') return 'Not enough voices called for a hanging.';
  return 'The village lets the day pass without a hanging.';
}

export class GameManager {
  constructor({ store, io, clock = () => Date.now(), rng = Math.random, zone = DEFAULT_ZONE, log = console, setTimeoutFn = null, testMode = false } = {}) {
    if (!store) throw new Error('GameManager: store required');
    this.store = store;
    this.testMode = testMode === true;
    this._bufferedIo = new BufferedIo();
    this.io = io ? (this.testMode ? guardPhantoms(io) : io) : this._bufferedIo.createProxy();
    this.clock = clock;
    this.rng = rng;
    this.zone = zone;
    this.log = log;
    /** §1.3 psychic relay queue (delayed, sanitized den chatter). */
    this.pendingRelays = [];
    this.setTimeoutFn = setTimeoutFn ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); });
    this.onSchedule = null; // (gameId) => void, set by runtime/scheduler.js
  }

  /**
   * Attach the real adapter (built on `clientReady`) and replay every call the
   * bot buffered before it existed. `io` is swapped first, so nothing new is
   * queued while the replay runs. Resolves to the number of replayed calls.
   */
  async attachIo(io) {
    if (!io) throw new Error('GameManager: attachIo requires an io adapter');
    this.io = this.testMode ? guardPhantoms(io) : io;
    // Hydrate the state-role snowflakes even when attaching to an already
    // running game (stack restart mid-game): otherwise _ping('alive') is empty
    // because createGame() is the only other place these are resolved.
    if (typeof this.io?.stateRoleIds === 'function') {
      try {
        this._roleIds = await this.io.stateRoleIds();
        if (this._roleIds?.player) {
          this._playerRoleId = this._roleIds.player;
          this._playerRoleMention = `<@&${this._roleIds.player}>`;
        }
      } catch (err) {
        this.log.warn?.(`[runtime] state roles unresolved on attach: ${err?.message ?? err}`);
      }
    } else if (!this._playerRoleId && typeof this.io?.ensurePlayerRole === 'function') {
      try {
        this._playerRoleId = await this.io.ensurePlayerRole();
        this._playerRoleMention = `<@&${this._playerRoleId}>`;
      } catch (err) {
        this.log.warn?.(`[runtime] could not resolve @Werewolf Player on attach: ${err?.message ?? err}`);
      }
    }
    return this._bufferedIo.replay(this.io);
  }

  /** Shut down: buffered io calls must fail, never hang. Returns how many were dropped. */
  dispose() {
    return this._bufferedIo.dispose();
  }

  // ---------------------------------------------------------------- helpers

  gameIdFor(guildId) {
    return `guild:${guildId}`;
  }

  _game(guildId) {
    return this.store.getGame(this.gameIdFor(guildId));
  }

  _requireGame(guildId) {
    const game = this._game(guildId);
    if (!game) throw new Error('No game in this server. An admin must run /game create.');
    return game;
  }

  /**
   * Best-effort announcement: a send failure must never abort state mutation.
   * Adapter.send resolves null on a dropped message; mocks may return nothing,
   * which still counts as delivered. Returns true only when something posted.
   */
  async _safeSend(target, payload) {
    try {
      const res = await this.io.send(target, payload);
      return res !== null;
    } catch (err) {
      this.log?.warn?.(`[runtime] announcement to ${target} failed: ${err?.message ?? err}`);
      return false;
    }
  }

  /**
   * Pin `messageId` in #village-square as the holder of `slot` ('poll' = the
   * active ballot, 'story' = the latest day/night/dawn post), unpinning the one
   * that held the slot before. Failures are advisory: pins are a convenience,
   * never a state transition.
   */
  async _pinSlot(guildId, slot, messageId, channel = 'village-square') {
    if (!messageId || typeof this.io.pinMessage !== 'function') return;
    const game = this._game(guildId);
    if (!game) return;
    const key = PIN_SLOT_KEYS[slot] ?? 'pinnedStoryId';
    const prev = this._run(game)[key] ?? null;
    try {
      if (prev && String(prev) !== String(messageId)) {
        await this.io.pinMessage(channel, prev, false);
      }
      if (String(prev) !== String(messageId)) {
        const ok = await this.io.pinMessage(channel, messageId, true);
        if (ok !== false && this._game(guildId)) this._patchRun(guildId, { [key]: messageId });
      }
    } catch (err) {
      this.log?.warn?.(`[runtime] pin ${slot} failed: ${err?.message ?? err}`);
    }
  }

  /** Drop the pin held by `slot` (e.g. the ballot when the day closes). */
  async _unpinSlot(guildId, slot, channel = 'village-square') {
    if (typeof this.io.pinMessage !== 'function') return;
    const game = this._game(guildId);
    if (!game) return;
    const key = PIN_SLOT_KEYS[slot] ?? 'pinnedStoryId';
    const prev = this._run(game)[key] ?? null;
    if (!prev) return;
    this._patchRun(guildId, { [key]: null });
    try {
      await this.io.pinMessage(channel, prev, false);
    } catch (err) {
      this.log?.warn?.(`[runtime] unpin ${slot} failed: ${err?.message ?? err}`);
    }
  }

  /** Story post to #village-square: send, then keep it as the pinned story. */
  async _sendStory(guildId, payload) {
    try {
      const id = await this.io.send('village-square', payload);
      if (!id) return false;
      await this._pinSlot(guildId, 'story', id);
      return true;
    } catch (err) {
      this.log?.warn?.(`[runtime] announcement to village-square failed: ${err?.message ?? err}`);
      return false;
    }
  }

  /**
   * Public role-composition text (names, counts and role descriptions only,
   * never player mappings or Discord role ids). Sorted deterministically by
   * team, then display name. Fits Discord's 2000-char cap without slicing a
   * line: if a huge setup overflows, later descriptions are omitted whole.
   */
  _roleListPost(roles) {
    // The Discord adapter appends a 99-character action reminder (plus a
    // newline) to every send; reserve that room so the final line is never
    // sliced by Discord's 2000-character cap.
    const POST_CAP = 1900;
    const teamOrder = { wolf: 0, village: 1, neutral: 2 };
    const teamLabel = { wolf: 'Wolf team', village: 'Village team', neutral: 'Neutral' };
    const grouped = new Map();
    for (const raw of Array.isArray(roles) ? roles : []) {
      const roleId = String(raw ?? '').trim();
      if (!roleId) continue;
      const mentor = this._mentorOf(roleId);
      const base = mentor ? 'apprentice' : roleId.split(':')[0];
      const role = getRole(base);
      const name = role?.name ?? 'Unknown role';
      const label = mentor ? `${name} (${getRole(mentor)?.name ?? 'Unknown'})` : name;
      const desc = role
        ? detailedRoleDescription(base, { mentor })
        : 'Unknown role.';
      const entry = grouped.get(label) ?? { label, team: role?.team ?? 'neutral', count: 0, desc };
      entry.count += 1;
      grouped.set(label, entry);
    }
    const entries = [...grouped.values()].sort((a, b) => {
      const ta = teamOrder[a.team] ?? 3;
      const tb = teamOrder[b.team] ?? 3;
      if (ta !== tb) return ta - tb;
      return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
    });
    const render = (withDesc) => {
      const lines = ['**Roles in this game**'];
      let lastTeam = null;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        if (entry.team !== lastTeam) {
          lines.push(`**${teamLabel[entry.team] ?? 'Other'}**`);
          lastTeam = entry.team;
        }
        const suffix = entry.count > 1 ? ` x${entry.count}` : '';
        lines.push(withDesc[i]
          ? `- **${entry.label}**${suffix} - ${entry.desc}`
          : `- **${entry.label}**${suffix}`);
      }
      return lines.join('\n');
    };
    const withDesc = entries.map(() => true);
    let content = render(withDesc);
    for (let i = entries.length - 1; content.length > POST_CAP && i >= 0; i -= 1) {
      if (withDesc[i]) {
        withDesc[i] = false;
        content = render(withDesc);
      }
    }
    while (content.length > POST_CAP) {
      const lines = content.split('\n');
      if (lines.length <= 1) break;
      lines.pop();
      content = lines.join('\n');
    }
    return content.length > POST_CAP ? '**Roles in this game**' : content;
  }

  /** Best-effort public role list + its own pin slot; never aborts start. */
  async _postRoleList(guildId, roles) {
    try {
      const content = this._roleListPost(roles);
      const id = await this.io.send('village-square', {
        content,
        allowedMentions: { parse: [] },
      });
      if (id) await this._pinSlot(guildId, 'roles', id);
    } catch (err) {
      this.log?.warn?.(`[runtime] role list post failed: ${err?.message ?? err}`);
    }
  }

  _run(game) {
    return game.settings.run ?? {};
  }

  /** Channel id the plan created for `name` (e.g. 'wolf-den'), if any. */
  channelIdFor(guildId, name) {
    const game = this._game(guildId);
    return game ? this._run(game).channelIds?.[name] ?? null : null;
  }

  _patchRun(guildId, patch) {
    const game = this._requireGame(guildId);
    const run = { ...(game.settings.run ?? {}), ...patch };
    this.store.updateSettings(this.gameIdFor(guildId), { run });
    return run;
  }

  _patchFlags(guildId, patch) {
    const game = this._requireGame(guildId);
    const flags = { ...(game.settings.flags ?? {}), ...patch };
    this.store.updateSettings(this.gameIdFor(guildId), { flags });
    return flags;
  }

  _players(guildId) {
    return this.store.getPlayers(this.gameIdFor(guildId));
  }

  _alive(guildId) {
    return this._players(guildId).filter((p) => p.alive);
  }

  _player(guildId, userId) {
    return this._players(guildId).find((p) => p.userId === userId) ?? null;
  }

  _rolesByUserId(guildId) {
    const map = {};
    for (const p of this._players(guildId)) if (p.role) map[p.userId] = p.role;
    return map;
  }

  /** Display-name view of slug role ids — lifecycle.js's validators and the
   *  provisioning plan speak display names ("Wolf Cub"), the engine speaks
   *  slugs ("wolf-cub"). Translate at this boundary, once. */
  _displayNames(rolesByUserId) {
    const out = {};
    for (const [userId, roleId] of Object.entries(rolesByUserId)) {
      const base = String(roleId).split(':')[0];
      out[userId] = ROLE_LABEL(base);
    }
    return out;
  }

  /** A phantom has no Discord account, so `<@id>` would post as garbage text. */
  _mention(userId) {
    if (isPhantomId(userId)) return `**Phantom ${String(userId).slice(PHANTOM_PREFIX.length)}**`;
    return `<@${userId}>`;
  }

  _mentorOf(roleId) {
    const m = apprenticeMentorOf(roleId);
    return m ?? null;
  }

  // ------------------------------------------------------------------ lobby

  /** §2.1 step 1 — /game create. Returns the payload the router posts. */
  async createGame({ guildId, channelId, adminId, settings = {} }) {
    // §1.1 opt-in ping: the lobby must mention the role by SNOWFLAKE. These two
    // fields were read but never assigned, so the ping never fired.
    if (typeof this.io?.stateRoleIds === 'function') {
      try {
        this._roleIds = await this.io.stateRoleIds();
        this._playerRoleId = this._roleIds.player;
        this._playerRoleMention = `<@&${this._roleIds.player}>`;
      } catch (err) {
        this.log.warn?.(`[runtime] could not resolve the state roles: ${err?.message ?? err}`);
      }
    } else if (!this._playerRoleId && typeof this.io?.ensurePlayerRole === 'function') {
      try {
        this._playerRoleId = await this.io.ensurePlayerRole();
        this._playerRoleMention = `<@&${this._playerRoleId}>`;
      } catch (err) {
        this.log.warn?.(`[runtime] could not resolve @Werewolf Player: ${err?.message ?? err}`);
      }
    }
    const gameId = this.gameIdFor(guildId);
    if (this.store.getGame(gameId)) {
      return { ok: false, content: 'A game already exists in this server — use `/game cancel` first if you want a fresh one.' };
    }
    const { lobby } = createLobby(adminId, settings);
    // §3.1: the admin menu board is schema-validated once, here, and every
    // downstream consumer (scheduler, resolver, narrator) reads from it.
    let board;
    try {
      board = validateSettings({
        schedule: {
          morningStart: settings.morningStartET ?? lobby.settings.morningStartET,
          nightStart: settings.nightStartET ?? lobby.settings.nightStartET,
          dawnLockoutMinutes: settings.dawnLockoutMin ?? lobby.settings.dawnLockoutMin,
        },
      });
    } catch (err) {
      // A bad clock string must be refused at creation, not thrown at 09:00
      // (round-6 D3: /game create morning:25:00 crashed the first dawn).
      const first = err?.issues?.[0];
      const detail = first ? `${first.path?.join('.') ?? 'schedule'}: ${first.message}` : String(err?.message ?? err);
      return { ok: false, content: `**Could not create the game:** ${detail}` };
    }
    const sched = scheduleFromBoard(board);
    this.store.createGame({
      id: gameId,
      phase: 'lobby',
      morningStartET: sched.morningStartET,
      nightStartET: sched.nightStartET,
      dawnLockoutMin: sched.dawnLockoutMin,
      settings: {
        ...lobby.settings,
        ...sched,
        // Hosted-by line redraws on every join/leave: without this the embed
        // fell back to the literal text "the admin" (never a mention).
        hostId: lobby.adminId ?? adminId,
        board,
        config: engineConfigFromBoard(board),
        ...runtimeFromBoard(board),
        theme: board.ai.theme,
        flags: {},
        run: { lobbyChannelId: channelId, night: 0, pollVotes: {}, pinnedRolesId: null },
      },
    });
    this.store.addPlayer(gameId, adminId, null);

    const payload = {
      // Role mentions need the snowflake; `<@&Werewolf Player>` pings nobody.
      content: `${this._playerRoleMention ?? ''}\n**Werewolf — Lobby**\nHosted by <@${adminId}>. Click Join to play!`,
      embed: {
        title: 'Werewolf — Lobby',
        description: `Hosted by <@${adminId}>. Click **Join** to play!\nUse **Toggle Werewolf Player Role** to be pinged when future games start.`,
        fields: [{ name: 'Players', value: `<@${adminId}>`, inline: false }],
        footer: {
          text: (() => {
            const t = nextPhaseTimes(this.clock(), lobby.settings.morningStartET, lobby.settings.nightStartET, this._zoneOf(lobby));
            const fw = (ms) => {
              const st = shortTime(ms);
              const rl = rel(ms);
              return st && rl ? ` (${st} · ${rl})` : '';
            };
            return `Morning ${lobby.settings.morningStartET} ET${fw(t.morningAt)} · Night ${lobby.settings.nightStartET} ET${fw(t.nightAt)}`;
          })(),
        },
      },
      allowedMentions: { parse: [], users: [adminId], roles: this._playerRoleId ? [this._playerRoleId] : [] },
      buttons: [
        { customId: 'lobby-join', label: 'Join', style: 'Success' },
        { customId: 'lobby-leave', label: 'Leave', style: 'Danger' },
        { customId: 'game-start', label: 'Start Game', style: 'Primary' },
        { customId: 'game-cancel', label: 'Cancel', style: 'Secondary' },
        { customId: 'lobby-ping', label: 'Toggle Werewolf Player Role', style: 'Secondary' },
      ],
    };
    // A failed lobby post must not fail the create: the game row already exists
    // and the caller would otherwise report a generic error over a live game.
    let messageId = null;
    try {
      messageId = await this.io.send(channelId, payload);
    } catch (err) {
      this.log?.warn?.(`[runtime] lobby post failed in ${channelId}: ${err?.message ?? err}`);
    }
    this._patchRun(guildId, { lobbyMessageId: messageId ?? null });
    return { ok: true, ...payload };
  }

  /**
   * Lobby button: toggle @Werewolf Player on the clicking member, so they are
   * pinged when a future game is created (createGame mentions the role).
   */
  async togglePlayerRole({ userId }) {
    if (typeof this.io.toggleRole !== 'function') {
      return { ok: false, content: 'Role toggling is not available in this deployment.' };
    }
    let granted;
    try {
      granted = await this.io.toggleRole(userId, 'Werewolf Player');
    } catch (err) {
      return { ok: false, content: `Could not update your role: ${err?.message ?? err}` };
    }
    if (granted === null || granted === undefined) {
      return { ok: false, content: 'Could not find your server membership to update the role.' };
    }
    return {
      ok: true,
      granted,
      content: granted
        ? 'You now have the **@Werewolf Player** role — you will be pinged when a future game starts. Click again to remove it.'
        : 'Removed **@Werewolf Player** — you will not be pinged for future games.',
    };
  }

  async join(guildId, userId) {
    const game = this._requireGame(guildId);
    if (game.phase !== 'lobby') return { ok: false, content: 'The lobby is closed — a game is in progress.' };
    const joinId = this.gameIdFor(guildId);
    this.store.addPlayer(joinId, userId, null);
    const players = this._players(guildId).map((p) => p.userId);
    await this._refreshLobby(guildId, players);
    return { ok: true, content: `You joined the game. **${players.length}/${MIN_PLAYERS}+** players.` };
  }

  async leave(guildId, userId) {
    const game = this._requireGame(guildId);
    if (game.phase !== 'lobby') return { ok: false, content: "You can't leave mid-game — ask an admin if you have to go." };
    this.store.removePlayer(this.gameIdFor(guildId), userId);
    const players = this._players(guildId).map((p) => p.userId);
    await this._refreshLobby(guildId, players);
    return { ok: true, content: 'You left the lobby.' };
  }

  async _refreshLobby(guildId, playerIds) {
    const game = this._game(guildId);
    const run = this._run(game);
    if (!run.lobbyChannelId || !run.lobbyMessageId) return;
    const list = playerIds.length ? playerIds.map((id) => this._mention(id)).join(', ') : '_None yet_';
    const hostId = game.settings.hostId ?? null;
    await this.io.editMessage(run.lobbyChannelId, run.lobbyMessageId, {
      allowedMentions: { parse: [], users: hostId ? [hostId] : [], roles: this._playerRoleId ? [this._playerRoleId] : [] },
      embed: {
        title: 'Werewolf — Lobby',
        description: `Hosted by ${hostId ? `<@${hostId}>` : '(unknown host)'}. Click **Join** to play!\nUse **Toggle Werewolf Player Role** to be pinged when future games start.`,
        fields: [{ name: `Players (${playerIds.length})`, value: list, inline: false }],
      },
    });
  }

  // ------------------------------------------------------------------ start

  /** §2.1 step 2–3 + §3.2 validation: roles, channels, role cards, night 1. */
  async start(args) {
    return this._once(`start:${args.guildId}`, () => this._startLocked(args));
  }

  async _startLocked({ guildId, actorId, overrides = {} }) {
    const game = this._requireGame(guildId);
    const gameId = this.gameIdFor(guildId);
    if (game.phase !== 'lobby') return { ok: false, content: 'The game is already underway — you cannot start it again.' };

    // Preflight before touching Discord: a start that deals roles and then
    // fails on channel creation leaves a half-provisioned server and a game
    // nobody can finish. Fail clean instead.
    if (typeof this.io.preflight === 'function') {
      const pre = await this.io.preflight();
      if (!pre.ok) {
        return {
          ok: false,
          content: `**Cannot start — the bot is missing permissions in this server:**\n- ${pre.missing.join('\n- ')}\n\nGrant these to the bot's role, then run /game start again.`,
        };
      }
    }

    const playerIds = this._players(guildId).map((p) => p.userId);

    // Test mode: top the table up to the §3.2 minimum with inert stand-ins, so
    // a single human can play a real night cycle instead of an instant win.
    let phantomsAdded = [];
    if (this.testMode && playerIds.length < MIN_PLAYERS) {
      for (let i = playerIds.length; i < MIN_PLAYERS; i += 1) {
        const id = `${PHANTOM_PREFIX}${i}`;
        this.store.addPlayer(gameId, id, null);
        playerIds.push(id);
        phantomsAdded.push(id);
      }
      this._patchRun(guildId, { phantoms: playerIds.filter(isPhantomId) });
      await this._safeSend('village-square', { content: `_Test mode: ${playerIds.filter(isPhantomId).length} phantom players filled the table._` });
    }

    // The old §1.2 admin-bypass warning is gone: secret rooms are private
    // threads now, which an Administrator cannot see either (proven on
    // this server), so warning the lobby that admins can read them was false.
    const adminWarning = '';

    if (playerIds.length < MIN_PLAYERS && !Array.isArray(overrides?.roles)) {
      return { ok: false, content: '**Cannot start the game:**\n- Need at least 4 players to start (§3.2).' };
    }
    const roles = autoBalance(playerIds.length, overrides, this.rng);

    // §3.1 overrides (roleTweaks / config) must reach runtime state — before
    // this, `overrides.config` was silently dropped and trapperCharges etc.
    // stayed at the board default. Applied at commit time so a failed provision
    // leaves the lobby exactly as it was.
    const mergedConfig = overrides.config && typeof overrides.config === 'object'
      ? { ...(game.settings.config ?? {}), ...overrides.config }
      : null;
    const settingsForCards = mergedConfig ? { ...game.settings, config: mergedConfig } : game.settings;

    const errors = [];
    const engine = validateSetup(playerIds, roles);
    if (!engine.ok) errors.push(...engine.errors);
    const display = {};
    playerIds.forEach((id, i) => {
      const base = String(roles[i] ?? 'villager').split(':')[0];
      display[id] = ROLE_LABEL(base);
    });
    const lc = validateStart({ players: playerIds, roles: display, engineValidate: null });
    if (!lc.ok) errors.push(...lc.errors.filter((e) => !/at least 1 wolf-aligned killer/i.test(e) || engine.ok === false));
    if (errors.length) return { ok: false, content: `**Cannot start the game:**\n- ${errors.join('\n- ')}` };

    // Deal roles (shuffled so seat order never leaks the bracket template).
    // In test mode the shuffle is off: the host sits in seat 0, so the role list
    // is exactly the order they asked for and a solo player is never handed an
    // inert seat they cannot act from.
    const dealt = this.testMode ? roles : shuffle(roles, this.rng);
    // Local deal map: the store is not written until every fallible provisioning
    // step below succeeds, so a throw can never leave a half-dealt lobby.
    const rolesByUser = {};
    playerIds.forEach((userId, i) => {
      rolesByUser[userId] = dealt[i] ?? 'villager';
    });

    // Everything that can throw on Discord (channel/thread creation, role
    // grants, state roles) happens before any role/phase mutation is recorded.
    let channelIds;
    let createdNow = [];
    try {
      // Refresh the state-role snowflakes: createGame may have run before the
      // roles existed, and a stale/absent id makes every phase ping silent.
      if (typeof this.io?.stateRoleIds === 'function') {
        try {
          this._roleIds = await this.io.stateRoleIds();
          this._playerRoleId = this._roleIds.player;
          this._playerRoleMention = `<@&${this._roleIds.player}>`;
        } catch (err) {
          this.log.warn?.(`[runtime] state roles unresolved at start: ${err?.message ?? err}`);
        }
      }

      const plan = provisionPlan(playerIds, this._displayNames(rolesByUser), {
        collaboratorDenAccess: settingsForCards.config?.collaboratorDenAccess === true,
      });
      channelIds = { ...(this._run(this._game(guildId)).channelIds ?? {}) };
      createdNow = [];
      // The public room first: the secret rooms live inside it as private
      // threads, so it must exist before they are created.
      await this.io.createChannel({ name: 'village-square', deny: [], allow: [], public: true });
      createdNow.push('village-square');
      // A reused channel may still carry last game's pins (final roles, the
      // old ballot): start the new game with a clean pin board.
      if (typeof this.io.clearPins === 'function') {
        await this.io.clearPins('village-square').catch(() => {});
      }
      for (const ch of plan.channels) {
        const id = typeof this.io.createSecretThread === 'function'
          ? await this.io.createSecretThread({ parent: 'village-square', name: ch.name, allow: ch.members })
          : await this.io.createChannel({ name: ch.name, deny: ch.deny, allow: ch.members });
        channelIds[ch.name] = id;
        createdNow.push(ch.name);
      }

      // §4.2 Necromancer: a LIVING necromancer gets read/write #graveyard access,
      // which the death path alone never grants them.
      const necro = playerIds.filter((id) => String(rolesByUser[id]).split(':')[0] === 'necromancer');
      for (const id of necro) await this.io.grantChannel(id, 'graveyard');

      // §3.2: everyone alive + in play. §8.3: batched with backoff when the
      // adapter supports it, so a 20+ player start cannot trip the rate limiter.
      if (typeof this.io.assignRolesBulk === 'function') {
        await this.io.assignRolesBulk(playerIds.map((p) => [p, ALIVE_ROLE]));
      } else {
        for (const p of playerIds) await this.io.assignRole(p, ALIVE_ROLE);
      }
    } catch (err) {
      // Roll back BOTH sides: the store (roles were not committed yet, only
      // test-mode phantoms) and the rooms this start already created on
      // Discord, so a retry - or a lobby cancel - does not inherit orphans.
      for (const id of phantomsAdded) this.store.removePlayer(gameId, id);
      this._patchRun(guildId, { phantoms: [] });
      for (const name of createdNow.reverse()) {
        try {
          await this.io.deleteChannel(name);
        } catch (cleanupErr) {
          this.log?.warn?.('[runtime] start rollback could not delete ' + name + ': ' + (cleanupErr?.message ?? cleanupErr));
        }
      }
      return {
        ok: false,
        content: `**Cannot start the game:** ${err?.message ?? err}. No roles were dealt — fix the problem and run /game start again.`,
      };
    }

    // Commit the deal and phase together (synchronous local writes only).
    // §6: last words belong to one game. Clear on every start so a message
    // recorded in a previous game can never be read out for a fresh death.
    for (const id of playerIds) clearLastWords(id);
    this.store.updateSettings(gameId, { lastWordsBy: {} });
    const tannerRolls = {};
    for (const [uid, rid] of Object.entries(rolesByUser)) {
      if (String(rid).split(':')[0] === 'tanner') {
        const r = Number(this.rng());
        const clamped = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0;
        tannerRolls[String(uid)] = 1 + Math.floor(clamped * 4);
      }
    }
    this._patchFlags(guildId, { jesusPending: {}, jesusResurrected: {}, tannerRolls, witchUsed: {}, witchWards: {}, betrayUsed: {}, hunterStreak: {}, martyrUsed: {} });
    playerIds.forEach((userId) => {
      const roleId = rolesByUser[userId];
      this.store.setRole(gameId, userId, roleId);
      if (this._mentorOf(roleId)) {
        const mentors = this._game(guildId)?.settings.mentors ?? {};
        this.store.updateSettings(gameId, { mentors: { ...mentors, [userId]: this._mentorOf(roleId) } });
      }
    });
    if (mergedConfig) this.store.updateSettings(gameId, { config: mergedConfig });

    // §1.3 ephemeral-first role delivery: DM, fall back to a fresh ephemeral
    // on their next /myrole if DMs are closed.
    const dmFailures = [];
    for (const p of playerIds) {
      const roleId = rolesByUser[p];
      const delivered = await Promise.resolve(
        this.io.dm(p, { content: this._roleCard(roleId, rolesByUser, this._game(guildId)?.settings ?? game.settings, this.clock(), p) }),
      ).catch(() => false);
      if (!delivered) dmFailures.push(p);
    }
    await this._safeSend('village-square', buildRoleCheckButton());

    const next = computeNextFire(this.clock(), game.settings.morningStartET, game.settings.nightStartET, this._zoneOf(game));
    // The phase we are IN is the inverse of the one we transition INTO: starting
    // between morningStartET and nightStartET means "day" (poll open) then Night Start.
    // The old code marked 'night' unconditionally AND armed a 'night' timer, so
    // the first transition re-entered night and the day phase never happened.
    const startPhase = next.phase === 'night' ? 'day' : 'night';
    this.store.markPhase(gameId, startPhase);
    this._patchRun(guildId, {
      night: startPhase === 'night' ? 1 : 0,
      channelIds,
      phaseStartedAtUTC: new Date(this.clock()).toISOString(),
    });
    await this._setVillageReadOnly(startPhase === 'night');
    await this._postRoleList(guildId, playerIds.map((id) => rolesByUser[id]));
    // The kind IS the next phase: hardcoding 'day' here made an evening start arm
    // a 24-hour "day" and a zero-length night (review S8).
    this.store.setTimer(gameId, next.phase, new Date(next.fireAt).toISOString());
    this.onSchedule?.(guildId);

    const summary = await this._narrate(
      { kind: 'game-start', night: startPhase === 'night' ? 1 : 0, players: playerIds.length, deaths: [], phase: startPhase },
      guildId,
    );
    const wolfLore = startPhase === 'night'
      ? await this._narrate({ kind: 'wolf-den', night: 1 }, guildId).catch(() => '')
      : null;
    const startNextAt = when(next.fireAt);
    await this._sendStory(guildId, {
      content: startPhase === 'day'
        ? `**The village convenes.** ${playerIds.length} players. Ballots are open until Night Start.${startNextAt ? ` Night falls ${startNextAt}.` : ''}\n\n${summary}`
        : `**Night 1 falls over the village.** ${playerIds.length} players. Wolves, choose your prey before morning.${startNextAt ? ` Morning comes ${startNextAt}.` : ''}\n\n${summary}`,
      allowedMentions: { parse: [] },
    });
    if (startPhase === 'day') {
      await this._openVote(guildId).catch(() => {});
    } else {
      await this._postWolfDenNight(guildId, 1, wolfLore || summary);
      await this._refreshPackVote(guildId).catch(() => {});
    }

    const warn = dmFailures.length
      ? `\n\n_${dmFailures.length} player(s) could not be DM'd (DMs closed) — they must use /myrole to see their card._`
      : '';
    return {
      ok: true,
      content: `Game started with ${playerIds.length} players. ${startPhase === 'night' ? 'Night 1' : 'Day 1'} begins.${warn}${adminWarning ? `\n${adminWarning}` : ''}`,
    };
  }

  /** Public alias: the router resolves a typed target before /assassinate. */
  async resolveTargetNames(guildId, names) {
    return this._resolveTargetNames(guildId, names);
  }

  /**
   * Resolve typed targets to user ids. Accepts `<@id>`, a raw snowflake, a
   * player's exact Discord display name, or a unique case-insensitive part of
   * one. Ambiguity is refused with the candidate list rather than guessed.
   */
  async _resolveTargetNames(guildId, names) {
    const players = this._players(guildId);
    const ids = players.map((p) => p.userId);
    const displayNames = typeof this.io.displayNames === 'function'
      ? await this.io.displayNames(ids).catch(() => ({}))
      : {};
    const out = [];
    for (const raw of names) {
      const text = String(raw ?? '').trim();
      if (!text) continue;
      const mention = /^<@!?([^\s>]+)>$/.exec(text);
      if (mention) {
        out.push(mention[1]);
        continue;
      }
      // An exact id always wins, whatever its shape (phantoms and tests use
      // non-snowflake ids).
      if (ids.includes(text)) {
        out.push(text);
        continue;
      }
      const q = text.toLowerCase().replace(/^@/, '');
      const matches = ids.filter((id) => String(displayNames[id] ?? '').toLowerCase() === q);
      const loose = matches.length ? matches : ids.filter((id) => String(displayNames[id] ?? '').toLowerCase().includes(q));
      if (loose.length === 1) {
        out.push(loose[0]);
        continue;
      }
      if (loose.length > 1) {
        const list = loose
          .map((id) => sanitizeEcho(displayNames[id] ?? `<@${id}>`, 80))
          .join(', ');
        return { ok: false, content: `"${sanitizeEcho(text, 80)}" matches several players: ${list}. Be more specific.` };
      }
      return { ok: false, content: `Nobody in this game is called "${sanitizeEcho(text, 80)}" - try /myrole or check the spelling.` };
    }
    return { ok: true, targets: out };
  }

  _roleCard(roleId, rolesByUser, settings = {}, nowMs = null, userId = null) {
    const base = String(roleId).split(':')[0];
    const role = getRole(base);
    const brief = roleBrief(base);
    const team = teamLabel(role, brief);
    const mentor = this._mentorOf(roleId);
    const name = role?.name ?? base;

    // Player-facing only: what you are, what you do, the exact command. The
    // /help compendium card (alignment, win condition, resolver edge cases,
    // other roles' names) stays behind /help, which is opt-in and ephemeral.
    const lines = [`**Your role: ${name}**${team ? ` - ${team}` : ''}`, '', brief.blurb];
    if (mentor) {
      const mentorId = Object.entries(rolesByUser).find(([, r]) => String(r).split(':')[0] === mentor)?.[0];
      lines.push('', `Your mentor: ${mentorId ? `<@${mentorId}>` : 'unknown'}`);
    }
    lines.push('');
    lines.push(
      brief.command
        ? `**Your command:** \`${brief.command}\``
        : '**Your move:** no night action - make your case in the daily ballot.',
    );
    if (brief.command) lines.push('-# No member list to pick from? Type `player:<name>` instead of choosing.');
    if (base === 'tanner') {
      let uid = userId;
      if (uid == null) {
        const tanners = Object.entries(rolesByUser ?? {}).filter(([, r]) => String(r).split(':')[0] === 'tanner');
        if (tanners.length === 1) uid = tanners[0][0];
      }
      const roll = uid != null ? settings?.flags?.tannerRolls?.[String(uid)] : null;
      if (roll != null) lines.push('', `**Your night: ${roll}.** You win only if the village hangs you on the Day after Night ${roll}.`);
    }
    lines.push('', howToPlay(settings, nowMs ?? this.clock()));
    return lines.join('\n');
  }

  // ------------------------------------------------------------ night input

  /**
   * Central action-panel guard. Returns null when the caller can use the
   * ability right now, otherwise the submit()-style refusal string.
   */
  abilityRefusal(guildId, userId, ability) {
    const game = this._game(guildId);
    if (!game) return 'No game here yet — an admin must run /game create.';
    if (game.phase === 'lobby') return 'The game has not started yet — the village is still gathering in the lobby.';
    if (game.phase === 'ended') return 'This game is over — the story has already been told.';
    const me = this._player(guildId, userId);
    if (!me) return "You are not in this game — only this round's players may act.";
    if (!me.alive) return 'You are dead — the dead may not act.';
    const spec = ABILITIES[ability];
    if (!spec) return `There is no such action as "${ability}" — check \`/act\` for what you can do.`;
    const role = String(me.role ?? '').split(':')[0];
    if (ability === 'maul') {
      if (!(isPackKiller(role) && (hasDenAccess(role) || role === 'collaborator'))) {
        if (!isPackKiller(role)) return "Only the wolf pack's killers may vote to maul.";
        return "You have no say in the pack's kill.";
      }
    } else if (!Array.isArray(spec.roles) || !spec.roles.includes(role)) {
      return 'That power belongs to another role — it is not yours to use.';
    }
    const phaseOk = spec.phase === 'any'
      || spec.phase === game.phase
      || (spec.allowDay === true && game.phase === 'day');
    if (!phaseOk) {
      return phaseRefusalText(ability, spec);
    }
    if (ability === 'silence' && me.silencedUntil) return 'Your voice is still bound by the silencer.';
    const flags = game.settings.flags ?? {};
    if (ability === 'heal' && role === 'jesus' && !flags.jesusResurrected?.[String(userId)]) {
      return 'You have not risen yet — your healing gift awakens only after you rise from the grave.';
    }
    const counts = flags.counts ?? {};
    const gameId = this.gameIdFor(guildId);
    const runNight = this._run(game).night ?? 1;
    const night = spec.allowDay === true && game.phase === 'day' ? runNight + 1 : runNight;
    if (ability === 'betray') {
      if (night < 2) return 'The betrayal can only strike from Night 2 onward.';
      if (flags.betrayUsed?.[String(userId)]) return 'Your betrayal is already spent — the Traitor Wolf can betray only once per game.';
    }
    if (ability === 'witch' && flags.witchUsed?.[String(userId)]) return 'Your single Witch charge is already spent.';
    if (spec.cooldownNights) {
      const last = flags.lastUse?.[`${ability}:${userId}`];
      if (last && night !== last && night - last < spec.cooldownNights) {
        return `Your ${ABILITY_NOUN(ability)} is still spent — it can be used again once every ${spec.cooldownNights} nights.`;
      }
    }
    const limit = spec.oncePerGame
      ? 1
      : spec.maxPerGame ?? (spec.configKey ? Number(game.settings.config?.[spec.configKey] ?? 1) : null);
    const pending = this.store.getAction?.(gameId, night, ability, userId) ?? null;
    if (limit != null && !pending && (counts[`${ability}:${userId}`] ?? 0) >= limit) {
      return `Your ${ABILITY_NOUN(ability)} has no uses left this game (${limit} per game).`;
    }
    return null;
  }

  /**
   * Abilities the caller's current role owns and can use right now, for the
   * /act autocomplete. Sorted by name; empty when there is no live game, the
   * caller is dead/absent, or no ability fits the current phase.
   */
  abilitiesFor(guildId, userId) {
    const game = this._game(guildId);
    if (!game) return [];
    if (game.phase === 'lobby' || game.phase === 'ended') return [];
    const me = this._player(guildId, userId);
    if (!me || !me.alive) return [];
    const role = String(me.role ?? '').split(':')[0];
    if (!role) return [];
    const out = [];
    for (const [name, spec] of Object.entries(ABILITIES)) {
      if (name === 'maul') {
        if (!(isPackKiller(role) && (hasDenAccess(role) || role === 'collaborator'))) continue;
      } else if (!Array.isArray(spec.roles) || !spec.roles.includes(role)) {
        continue;
      }
      if (this.abilityRefusal(guildId, userId, name) !== null) continue;
      out.push({ name, description: ABILITY_BLURB[name] ?? name });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Any ability submission. Returns ephemeral content for the router. */
  async submit({ guildId, actorId, ability, targets = [], targetNames = [], text = null, mode = null }) {
    // Test-mode phantoms are inert by construction: nothing may act for them.
    if (isPhantomId(actorId)) return { ok: false, content: 'Phantoms are stand-ins and take no actions.' };
    const spec = ABILITIES[ability];
    if (!spec) return { ok: false, content: `There is no such action as "${ability}" — check \`/act\` for what you can do.` };
    const game = this._requireGame(guildId);
    const gameId = this.gameIdFor(guildId);

    if (game.phase === 'lobby') return { ok: false, content: 'The game has not started yet — the village is still gathering in the lobby.' };
    if (game.phase === 'ended') return { ok: false, content: 'This game is over — the story has already been told.' };

    const me = this._player(guildId, actorId);
    if (!me) return { ok: false, content: "You are not in this game — only this round's players may act." };
    if (!me.alive) return { ok: false, content: 'You are dead — the dead may not act.' };

    // Phase gate (§5.1 day-only abilities, §8.2 instant abilities).
    const phaseOk = spec.phase === 'any'
      || spec.phase === game.phase
      // §4.3: the Arsonist may douse at any time while alive. A day-time douse
      // arms the coming night, because this night's actions are already resolved
      // and get cleared when the day ends.
      || (spec.allowDay === true && game.phase === 'day');
    if (!phaseOk) {
      return { ok: false, content: phaseRefusalText(ability, spec) };
    }
    const flags = game.settings.flags ?? {};
    const counts = flags.counts ?? {};
    const runNight = this._run(game).night ?? 1;
    const actingRole = String(me.role ?? '').split(':')[0];
    if (ability === 'heal' && actingRole === 'jesus' && !flags.jesusResurrected?.[String(actorId)]) {
      return { ok: false, content: 'You have not risen yet — your healing gift awakens only after you rise from the grave.' };
    }
    // A day-time submit on a day-allowed ability belongs to the coming night.
    const night = spec.allowDay === true && game.phase === 'day' ? runNight + 1 : runNight;
    const limit = spec.oncePerGame
      ? 1
      : spec.maxPerGame ?? (spec.configKey ? Number(game.settings.config?.[spec.configKey] ?? 1) : null);
    // Role gate.
    const role = String(me.role ?? '').split(':')[0];
    if (ability === 'maul') {
      if (!isPackKiller(role)) return { ok: false, content: "Only the wolf pack's killers may vote to maul." };
      if (!hasDenAccess(role) && role !== 'collaborator') return { ok: false, content: "You have no say in the pack's kill." };
    } else if (!spec.roles.includes(role)) {
      // A spent one-shot can change the actor's role (§4.2 Assassin becomes a
      // Villager). Name the spent limit rather than "belongs to a different
      // role" so the refusal matches the role card's "(1/game)" promise.
      if (limit != null && (counts[`${ability}:${actorId}`] ?? 0) >= limit) {
        return { ok: false, content: `Your ${ABILITY_NOUN(ability)} has no uses left this game (${limit} per game).` };
      }
      return { ok: false, content: 'That power belongs to another role — it is not yours to use.' };
    }
    if (ability === 'silence' && me.silencedUntil) {
      return { ok: false, content: 'Your voice is still bound by the silencer.' };
    }
    let witchMode = null;
    if (ability === 'witch') {
      witchMode = String(mode ?? '').trim().toLowerCase();
      if (flags.witchUsed?.[String(actorId)]) return { ok: false, content: 'Your single Witch charge is already spent.' };
      if (witchMode !== 'ward' && witchMode !== 'curse') return { ok: false, content: 'Witch: choose mode:ward to place or move a free ward, or mode:curse to spend your one charge on an unblockable curse.' };
    }
    if (ability === 'betray') {
      if (night < 2) return { ok: false, content: 'The betrayal can only strike from Night 2 onward.' };
      if (flags.betrayUsed?.[String(actorId)]) return { ok: false, content: 'Your betrayal is already spent — the Traitor Wolf can betray only once per game.' };
    }
    if (ability === 'forge' && !String(text ?? '').trim()) {
      return {
        ok: false,
        content: 'Use `/act ability:forge target:<player> text:<role name>` — the menu only picks the target, so a forged role name must be typed.',
      };
    }

    // Cooldowns / per-game limits (§4.1–4.3, command-layer duty).
    if (spec.cooldownNights) {
      // Per actor: two holders of the same role must not share one cooldown clock.
      const cooldownKey = `${ability}:${actorId}`;
      const last = flags.lastUse?.[cooldownKey];
      // §8.3: a repeat in the SAME night replaces the pending choice; it is not
      // a cooldown violation. Without `night !== last` the second /haunt or
      // /silence was refused in 27% of fuzzed games (round-6 D2).
      if (last && night !== last && night - last < spec.cooldownNights) {
        return { ok: false, content: `Your ${ABILITY_NOUN(ability)} is still spent — it can be used again once every ${spec.cooldownNights} nights.` };
      }
    }
    // §8.3 "Duplicate Commands": a repeat the same night REPLACES the pending
    // choice, so it must not be refused by the per-game limit.
    const pending = this.store.getAction?.(gameId, night, ability, actorId) ?? null;
    if (limit != null && !pending && (counts[`${ability}:${actorId}`] ?? 0) >= limit) {
      return { ok: false, content: `Your ${ABILITY_NOUN(ability)} has no uses left this game (${limit} per game).` };
    }
    // Typed targets (`player:Bob`) are resolved here, not in the router: only
    // the runtime knows which players are in this game, and a DM has no member
    // picker to offer in the first place.
    if (ability === 'maul' && !targets.length && targetNames.length === 1
      && /^(kill no one|kill none|no one|nobody)$/i.test(String(targetNames[0] ?? '').trim())) {
      targets = [KILL_NO_ONE_ID];
    } else if (!targets.length && targetNames.length) {
      const resolved = await this._resolveTargetNames(guildId, targetNames);
      if (!resolved.ok) return resolved;
      targets = resolved.targets;
    }
    if (spec.target === 'player' || spec.target === 'dead' || spec.target === 'three') {
      const need = spec.target === 'three' ? 3 : 1;
      // §4.1 Wolf Cub: after the cub dies the pack mauls two targets next night.
      const twoAllowed = ability === 'maul' && Boolean(flags.cubBonusArmed);
      if (targets.length !== need && !(twoAllowed && targets.length === 2)) {
        return { ok: false, content: need === 3
        ? 'Pick exactly three living players for the investigation.'
        : 'That action takes exactly one target — pick just one player.' };
      }
      const noKillTarget = ability === 'maul' && targets.some((t) => String(t) === KILL_NO_ONE_ID);
      if (noKillTarget && targets.length !== 1) {
        return { ok: false, content: 'Choose **Kill No One** on its own — it cannot be combined with a target.' };
      }
      if (!noKillTarget) for (const t of targets) {
        const tp = this._player(guildId, t);
        if (!tp) return { ok: false, content: `<@${t}> is not in this game — pick someone who is playing.` };
        if (t === actorId && !allowsSelfTarget(ability)) return { ok: false, content: "You can't target yourself — pick someone else." };
        if ((spec.target === 'player' || spec.target === 'three') && !tp.alive) return { ok: false, content: `<@${t}> is dead — choose someone among the living.` };
        if (spec.target === 'dead' && tp.alive) return { ok: false, content: `<@${t}> is still alive — the revival rite only reaches the dead.` };
        if (ability === 'betray') {
          const tr = String(tp.role ?? '').split(':')[0];
          if (!hasDenAccess(tp.role) || tr === 'white-werewolf') {
            return { ok: false, content: `<@${t}> is not a fellow pack Wolf — the Traitor Wolf can only betray a fellow wolf.` };
          }
        }
        if (ability === 'infect' && !canAlphaInfectTarget(tp.role)) {
          const tr = String(tp.role ?? '').split(':')[0];
          return {
            ok: false,
            content: `<@${t}> is already a Wolf (${tr}) — the infection cannot turn wolves; a Collaborator can still be converted.`,
          };
        }
      }
      if (new Set(targets).size !== targets.length) return { ok: false, content: 'Pick different players — the same target cannot be chosen twice.' };
    }

    // The resolver ignores a consecutive heal on the same target unless
    // doctorRepeatHeal is on. Accepting it silently left the Doctor believing
    // the target was covered while nothing happened.
    if (ability === 'heal' && !game.settings.config?.doctorRepeatHeal) {
      const lh = flags.lastHeal;
      if (lh && String(lh.actor) === String(actorId) && targets[0] && String(lh.target) === String(targets[0])) {
        return {
          ok: false,
          content: 'You guarded that player last night — the same guard cannot be held two nights running. Pick someone else.',
        };
      }
    }

    // §4.1 Wolf Cub: the resolver reads payload.second for the bonus maul.
    const maulNoKill = ability === 'maul' && targets.length === 1 && String(targets[0]) === KILL_NO_ONE_ID;
    const payload = { mode: witchMode ?? mode, text, targets, second: maulNoKill ? null : (targets[1] ?? null) };
    const res = this.store.submitAction(gameId, night, ability, actorId, targets[0] ?? null, payload);
    if (!res.ok && res.reason === 'locked') {
      return { ok: false, content: 'Your action is locked in for dawn — the lockout window has closed.' };
    }

    // §8.3 "Duplicate Commands": a second call the same night OVERWRITES the
    // pending choice, so it must not consume a second charge.
    const ledger = res.overwritten
      ? { ...counts }
      : { ...counts, [`${ability}:${actorId}`]: (counts[`${ability}:${actorId}`] ?? 0) + 1 };
    const used = { ...(flags.lastUse ?? {}), [`${ability}:${actorId}`]: night };
    this._patchFlags(guildId, { counts: ledger, lastUse: used });

    // §5.3: consensus (or the dawn lockout) triggers the Witch ping.
    if (ability === 'maul' || ability === 'infect') {
      await this._refreshPackVote(guildId);
      await this._maybeWitchPing(guildId);
    }

    // One message per ability, in the player's language. "`/inspect` recorded
    // against @X" tells a Seer nothing: it does not say what happens next, or
    // that the answer arrives privately at dawn. Investigative abilities are
    // deliberately NOT answered here - a repeat submit replaces the pending
    // choice, so an instant answer would let one Seer read the whole village in
    // a single night.
    const t0 = targets[0] ? `<@${targets[0]}>` : 'yourself';
    const tAll = targets.length ? targets.map((t) => `<@${t}>`).join(', ') : 'yourself';
    const dawnRel = rel(this._phaseTimes(game).morningAt);
    const byDawn = dawnRel ? ` (${dawnRel})` : '';
    const confirm = {
      maul: maulNoKill
        ? `Your vote is for Kill No One - nobody dies if the pack settles on that. You may change it until dawn${byDawn}.`
        : `Your vote to maul ${tAll} is recorded. You may change it until dawn${byDawn}.`,
      infect: `You have infected ${t0}. They will turn at dawn.`,
      inspect: `Your reading on ${t0} is sealed. You will be told privately at dawn whether they are a wolf.`,
      sniff: `You sniffed ${t0}. The answer arrives privately at dawn.`,
      investigate: `Your three names (${tAll}) are sealed. At dawn you learn privately whether any of them is a wolf.`,
      heal: `You are guarding ${t0} tonight. If the wolves come for them, your heal blocks it.`,
      frame: `You framed ${t0}: anyone checking them tonight sees a wolf.`,
      haunt: `${t0} is haunted - whatever they tried tonight does nothing.`,
      silence: `${t0} is silenced and cannot speak tomorrow.`,
      forge: `${t0} will be revealed as the role you wrote, if they die.`,
      betray: `You have marked ${t0}. Your betrayal charge is spent — if they are protected tonight, the strike fails but the charge is gone.`,
      revive: `${t0} will return at the next morning.`,
      trap: 'Your trap is armed. Whoever attacks you tonight dies instead.',
      assassinate: `You have struck ${t0}. You are now a plain villager.`,
      douse: `${t0} is doused - they go down with you.`,
      witch: witchMode === 'curse'
        ? `Your curse is cast on ${t0} — no heal, ward or trap can stop it, and their role stays hidden. Your one charge is spent.`
        : `You have warded ${t0} — free to place or move on a later night. If the ward saves them, your charge is spent and you will learn their true role at dawn.`,
      predict: 'Your prediction is sealed. You will learn privately at dawn whether the pack took the bait.',
      martyr: "You will take the pack's maul tonight. Your one charge is spent.",
      eclipse: "The wolves' votes count double in this day's hanging.",
    }[ability] ?? `\`/act ability:${ability}\` recorded against ${tAll}.`;
    return { ok: true, content: `${confirm}${res.overwritten ? ' _(replaced your earlier choice)_' : ''}` };
  }

  /**
   * §4.1: the pack has to see its own vote. Every successful maul/infect submit
   * posts (then edits) one live tally in #wolf-den, so wolves can coordinate
   * without guessing who voted for whom. It never touches #village-square, and
   * it is the only pack-visible output of the night vote.
   */
  async _refreshPackVote(guildId) {
    const game = this._game(guildId);
    if (!game) return;
    const gameId = this.gameIdFor(guildId);
    const night = this._run(game).night ?? 1;
    const roleOf = (p) => String(p.role ?? '').split(':')[0];
    const pack = this._players(guildId).filter((p) => p.alive && hasDenAccess(roleOf(p)));
    const actions = (this.store.getPendingActions?.(gameId, night) ?? [])
      .filter((a) => a.type === 'maul' || a.type === 'infect');

    const ids = new Set(pack.map((p) => p.userId));
    for (const a of actions) {
      ids.add(a.actorId);
      for (const t of a.payload?.targets ?? []) if (String(t) !== KILL_NO_ONE_ID) ids.add(t);
    }
    // The wolf-chat menu mirrors the village ballot: every living player can be
    // picked, and Kill no one sits alone on its own green row.
    const aliveIds = this._alive(guildId).map((p) => p.userId).filter((id) => String(id) !== KILL_NO_ONE_ID);
    if (game.phase === 'night') for (const id of aliveIds) ids.add(id);
    const names = typeof this.io.displayNames === 'function'
      ? await this.io.displayNames([...ids]).catch(() => ({}))
      : {};
    const nameOf = (id) => (String(id) === KILL_NO_ONE_ID ? KILL_NO_ONE_LABEL : (names[id] ?? `<@${id}>`));

    const lines = [`🗡️ **Pack vote - Night ${night}**`];
    if (!actions.length) {
      lines.push('No vote yet. Use `/maul target:<player>` or the action panel.');
    } else {
      const sortedActions = [...actions].sort((x, y) => String(x.actorId).localeCompare(String(y.actorId)));
      for (const a of sortedActions.filter((x) => x.type === 'infect')) {
        const picked = (a.payload?.targets ?? []).map(nameOf).join(' + ') || 'nobody';
        lines.push(`**Infection — Alpha Wolf ability:** ${nameOf(a.actorId)} infects ${picked} - at dawn they turn, not die.`);
      }
      for (const a of sortedActions.filter((x) => x.type === 'maul')) {
        const picked = (a.payload?.targets ?? []).map(nameOf).join(' + ') || 'nobody';
        lines.push(`• ${nameOf(a.actorId)} -> ${picked}`);
      }
      const tally = new Map();
      for (const a of actions.filter((x) => x.type === 'maul')) {
        for (const t of a.payload?.targets ?? []) tally.set(t, (tally.get(t) ?? 0) + 1);
      }
      if (tally.size) {
        const sorted = [...tally.entries()].sort((x, y) => y[1] - x[1]);
        lines.push(`**Tally:** ${sorted.map(([t, n]) => `${nameOf(t)} ${n}`).join(' · ')}`);
      }
      const silent = pack.filter((p) => !actions.some((a) => String(a.actorId) === String(p.userId)));
      if (silent.length) lines.push(`Waiting on: ${silent.map((p) => nameOf(p.userId)).join(', ')}`);
    }
    if (game.phase === 'night') {
      const lockMin = game.settings.dawnLockoutMin ?? 30;
      const morningAt = this._phaseTimes(game).morningAt;
      const lockWhen = morningAt != null ? when(morningAt - lockMin * 60000) : '';
      lines.push(`-# ${lockWhen ? `Locks at ${lockWhen} (dawn lockout).` : 'Locks at the dawn lockout.'} Running \`/maul\` again replaces your vote.`);
    }

    const content = lines.join('\n').slice(0, 1900);
    let menu = { buttons: [] };
    if (game.phase === 'night' && aliveIds.length) {
      const labelOf = (id, i) => (names[id] ? String(names[id]).slice(0, 80) : `Candidate ${i + 1}`);
      const killNoOne = {
        customId: `packvote:${KILL_NO_ONE_ID}`, label: 'Kill no one', style: 'Success', newRow: true,
      };
      const useSelect = aliveIds.length > 8;
      menu = useSelect
        ? {
            select: {
              customId: 'packvote',
              placeholder: 'Vote to maul a player',
              options: aliveIds.slice(0, 25).map((id, i) => ({ label: labelOf(id, i), value: id })),
            },
            buttons: [killNoOne],
          }
        : {
            buttons: [
              ...aliveIds.map((id, i) => ({
                customId: `packvote:${id}`, label: labelOf(id, i), style: 'Secondary',
              })),
              killNoOne,
            ],
          };
    }
    const run = this._run(game);
    try {
      if (run.packMessageId) {
        await this.io.editMessage('wolf-den', run.packMessageId, { content, ...menu });
        if (game.phase === 'night' && String(run.pinnedPackId ?? '') !== String(run.packMessageId)) {
          await this._pinSlot(guildId, 'pack', run.packMessageId, 'wolf-den');
        }
      } else {
        const messageId = await this.io.send('wolf-den', { content, ...menu });
        this._patchRun(guildId, { packMessageId: messageId });
        if (game.phase === 'night' && messageId) {
          await this._pinSlot(guildId, 'pack', messageId, 'wolf-den');
        }
      }
    } catch (err) {
      this.log.warn?.(`[runtime] pack vote refresh failed: ${err?.message ?? err}`);
    }
  }

  /** §5.3 witch ping: fires once per night, at consensus or lockout. */
  async _maybeWitchPing(guildId, { atLockout = false } = {}) {
    // The dawn-lockout timer can fire after the game ended (win/cancel): the
    // scheduler must not see a throw for a game that is already gone (r5 A).
    const game = this._game(guildId);
    if (!game) return;
    const gameId = this.gameIdFor(guildId);
    const run = this._run(game);
    if (run.witchPingedNight === (run.night ?? 1)) return;
    const night = run.night ?? 1;
    // Infection replaces the pack maul and is a conversion, not a kill:
    // protections cannot stop it, so never ping the Witch on an infection night.
    const pendingActions = this.store.getPendingActions(gameId, night);
    if (pendingActions.some((a) => a.type === 'infect')) {
      if (atLockout) this.store.lockMaulAtDawn(gameId, night);
      return;
    }
    // Once maul consensus exists the Witch gets a DM naming the victim. If a
    // living Alpha can still choose to infect later tonight, that DM would
    // reveal a target the pack ends up converting instead of mauling. Hold the
    // ping until the lockout freezes the pack's choice; if infection is
    // submitted before then, the check above silences the ping for the night.
    const alphaCanStillInfect = !atLockout && this._players(guildId).some((p) =>
      p.alive
      && String(p.role ?? '').split(':')[0] === 'alpha-wolf'
      && this.abilityRefusal(guildId, p.userId, 'infect') === null);
    if (alphaCanStillInfect) return;
    const maulActions = pendingActions.filter((a) => a.type === 'maul');
    const votes = maulActions.map((a) => ({ type: 'maul', targetId: a.targetId }));
    const consensus = maulConsensus(votes);
    if (!consensus.consensus && !atLockout) return;

    const witch = this._players(guildId).find((p) => p.alive && String(p.role).split(':')[0] === 'witch');
    if (!witch) return;
    if (game.settings.flags?.witchUsed?.[String(witch.userId)]) return; // charge spent: no ping

    if (atLockout) this.store.lockMaulAtDawn(gameId, night);
    if (!consensus.victimId || String(consensus.victimId) === KILL_NO_ONE_ID) return;

    const timer = this.store.getTimer(gameId);
    const morningMs = timer ? Date.parse(timer.nextFireAtUTC) : this.clock();
    const payload = buildWitchPingPayload(consensus.victimId, dawnLockout(morningMs, game.settings.dawnLockoutMin), morningMs);
    await this.io.dm(witch.userId, { content: payload.message });
    this._patchRun(guildId, { witchPingedNight: night });
  }

  // ------------------------------------------------------------------- dawn

  /** Timer target: resolve the night, announce, and open the day. */
  /**
   * Serialise a transition per guild. Two concurrent calls used to both run:
   * `resolveDawn` twice posted two hanging polls and two dawn summaries (r3c S4).
   */
  _once(key, fn) {
    this._inFlight ??= new Map();
    if (this._inFlight.has(key)) return Promise.resolve({ ok: false, content: 'That is already being processed.' });
    this._inFlight.set(key, true);
    return Promise.resolve()
      .then(fn)
      .finally(() => this._inFlight.delete(key));
  }

  /**
   * Admin escape hatch for the wall clock. It resolves the CURRENT phase
   * immediately by delegating to the same resolveDawn / resolveDay the
   * scheduler fires, so the resolver, the ballot, the win check and the
   * next-timer arming all stay in one code path. The following transition is
   * then recomputed from the clock, exactly as after a natural one.
   */
  async forcePhase({ guildId, phase }) {
    const want = String(phase ?? '').toLowerCase();
    if (want !== 'day' && want !== 'night') {
      return { ok: false, content: 'Phase must be `day` or `night`.' };
    }
    const game = this._game(guildId);
    if (!game) return { ok: false, content: 'No game in this server.' };
    if (game.phase === 'lobby') return { ok: false, content: 'The game has not started yet — run `/game start` first.' };
    if (game.phase === 'ended') return { ok: false, content: 'The game has already ended.' };
    if (game.phase === want) return { ok: false, content: `Already **${want}** - nothing to force.` };

    const res = want === 'day' ? await this.resolveDawn(guildId) : await this.resolveDay(guildId);
    if (!res?.ok) return res ?? { ok: false, content: 'Phase change refused.' };

    const timer = this.store.getTimer(this.gameIdFor(guildId));
    const next = timer ? ` Next transition: **${timer.nextPhase}** at ${timer.nextFireAtUTC}.` : '';
    return { ok: true, content: `Forced **${want}** (admin). ${res.content}${next}` };
  }

  async resolveDawn(guildId) {
    return this._once(`dawn:${guildId}`, () => this._resolveDawn(guildId));
  }

  async _resolveDawn(guildId) {
    // A timer can outlive its game (win ends it). Refuse politely instead of
    // throwing "No game in this server" from the scheduler's catch (r4 #1).
    const existing = this._game(guildId);
    if (!existing) return { ok: false, content: 'No game in this server.' };
    const game = this._requireGame(guildId);
    const gameId = this.gameIdFor(guildId);
    if (game.phase !== 'night') return { ok: false, content: 'Not night — the village is not asleep, so there is no dawn to resolve.' };
    // Morning closes the pack ballot: unpin it before the day begins.
    await this._unpinSlot(guildId, 'pack', 'wolf-den');

    const night = this._run(game).night ?? 1;
    this.store.lockMaulAtDawn(gameId, night);
    const pending = this.store.getPendingActions(gameId, night);

    const actions = this._actionsForResolver(pending, this._game(guildId));
    const state = this._resolverState(guildId);
    const before = new Map(this._players(guildId).map((p) => [p.userId, { alive: p.alive, role: p.role }]));

    const out = resolveNight(state, actions);

    // Persist the resolver's mutations (it mutates state.players in place).
    for (const p of state.players) {
      const prev = before.get(p.id);
      if (!prev) continue;
      if (prev.role !== p.role) this.store.setRole(gameId, p.id, p.role);
      if (prev.alive !== p.alive) this.store.setAlive(gameId, p.id, p.alive);
    }
    if (state.flags) {
      const refundedCounts = { ...(game.settings.flags?.counts ?? {}) };
      for (const f of out.results?.infectionFailed ?? []) {
        if (f?.alphaId != null) delete refundedCounts[`infect:${f.alphaId}`];
      }
      this.store.updateSettings(gameId, { flags: { ...state.flags, counts: refundedCounts, lastUse: game.settings.flags?.lastUse ?? {} } });
    }

    await this._applyConversions(guildId, out.conversions ?? []);
    await this._applyDeaths(guildId, out.deaths, { cause: 'night', forged: out.forgedApplied ?? [] });
    if (out.audit?.length) {
      this.log.info?.(`[resolver] night ${night}: ${out.audit.map((a) => `#${a.step} ${a.action}`).join(' | ')}`.slice(0, 900));
    }

    // §5.2 steps 10-11: a Shaman revive undoes a death, an Apprentice inherits a
    // permanently dead mentor. Both were returned by the resolver and dropped.
    await this._applyRevives(guildId, out.revived ?? []);
    const risen = await this._applyJesusResurrections(guildId, night);
    await this._applyPromotions(guildId, out.promotions ?? []);

    const win = (out.win?.over && !risen.length) ? out.win : checkWin(
      this._players(guildId).map((p) => ({ id: p.userId, role: String(p.role).split(':')[0], alive: p.alive })),
      { night, deaths: out.deaths, tannerMode: state.config?.tannerMode ?? game.settings.config?.tannerMode ?? 'instant', tannerRolls: state.flags?.tannerRolls ?? game.settings.flags?.tannerRolls ?? {} },
    );

    const deathIds = out.deaths.map((d) => d.id);
    let displayNames = {};
    if (deathIds.length && typeof this.io?.displayNames === 'function') {
      try {
        displayNames = (await this.io.displayNames(deathIds)) ?? {};
      } catch {
        displayNames = {};
      }
    }
    const nameOf = (id) => displayNames[id] ?? this._mention(id);
    const saved = out.results?.saved ?? [];
    const summary = await this._narrate(
      {
        kind: 'dawn',
        night,
        // E1: same resolved reveal the public death post uses — never the true
        // role/last words when a Forger mangled or replaced them.
        deaths: out.deaths.map((d) => {
          const reveal = this._deathReveal(guildId, d, out.forgedApplied ?? []);
          return {
            name: nameOf(d.id),
            revealedRole: reveal.roleShown,
            cause: d.cause,
            mangled: reveal.mangled,
            lastWords: reveal.lastWords,
            forgedLastWords: reveal.forgedLastWords,
          };
        }),
        silenced: out.silenced,
        thwartedAttack: saved.length > 0,
      },
      guildId,
    );
    // A cancel/end may have removed the game while the narrator was pending.
    const afterNarration = this._game(guildId);
    if (!afterNarration || afterNarration.phase !== 'night') {
      return { ok: false, content: 'The game ended while the night was resolving.' };
    }
    // A single failed message must never abort a resolved night: the state
    // transition is authoritative, the prose is not.
    const dawnNextNight = when(this._phaseTimes(afterNarration).nightAt);
    await this._sendStory(guildId, {
      content: `${this._ping('alive')}**Dawn breaks — Night ${night} end.**${dawnNextNight ? ` Night falls ${dawnNextNight}.` : ''}\n${summary}${out.deaths.length ? '' : '\n_Nobody died._'}`,
      allowedMentions: this._pingAllowed('alive'),
    });

    // §4.2/§5.2 step 8: the resolver computes Seer/Detective/Wolf Seer answers
    // and, until now, nothing delivered them.
    await this._deliverResults(guildId, out);
    await this._deliverHunterMartyr(guildId, out);

    // The night's actions are consumed: leaving the rows behind kept stale
    // maul/infect locks alive into the day (round-6 probe A: pendingAfterDawn 12).
    this.store.clearNightActions(gameId, night);

    // Stall valve: §8.3 lets wolves split their maul (no kill) and §5.1 lets the
    // village abstain, which can repeat forever. Three deathless nights ends it.
    const staleNights = out.deaths.length === 0 ? (this._run(game).staleNights ?? 0) + 1 : 0;
    this._patchRun(guildId, { staleNights });
    if (staleNights >= 3) {
      return this._endGame(guildId, {
        winner: 'draw',
        reason: 'Three consecutive nights passed without a single death — nobody was willing to act.',
      });
    }

    if (win?.over) return this._endGame(guildId, win);

    // §1.2 Temporary Silence: a per-user SendMessages deny on #village-square,
    // applied at dawn and removed at Night Start. Without this the Silencer
    // only existed in the resolver's return value.
    await this._syncSilences(guildId, out.silenced ?? []);
    const stillNight = this._game(guildId);
    if (!stillNight || stillNight.phase !== 'night') {
      return { ok: false, content: 'The game ended while the night was resolving.' };
    }

    // Day phase: hanging poll (§5.1). ORDER MATTERS: arm the next transition
    // BEFORE the phase flips, so a failed poll send cannot leave a game stuck in
    // `day` with an already-overdue dawn timer that recover() keeps re-firing
    // into its own phase guard (review S4b).
    const next = computeNextFire(this.clock(), game.settings.morningStartET, game.settings.nightStartET, this._zoneOf(game));
    const nightFire = next.phase === 'night'
      ? next.fireAt
      : computeNextFire(next.fireAt + 1, game.settings.morningStartET, game.settings.nightStartET, this._zoneOf(game)).fireAt;
    this.store.setTimer(gameId, 'night', new Date(nightFire).toISOString());
    this.store.markPhase(gameId, 'day');
    await this._setVillageReadOnly(false);
    // §5.1: the eclipse lasts until Night Start — clearing it only in
    // resolveDay left a stale true that doubled wolf weight the next day.
    this._patchRun(guildId, { night, dawnResolvedFor: night, eclipseActive: false });
    try {
      const poll = await this._openVote(guildId);
      if (poll?.messageId) this._patchRun(guildId, { pollMessageId: poll.messageId, pollChannelId: poll.channelId });
    } catch (err) {
      this.log.error?.(`[runtime] ${guildId}: hanging poll failed to post: ${err?.message ?? err}`);
      await this.io.send('village-square', { content: '⚠️ The ballot failed to post. Retrying automatically — an admin can also wait for Night Start.' }).catch(() => {});
      // Keep trying in the background: a single Discord failure must not leave
      // the village without a ballot until the next deploy or Night Start.
      for (const delay of [30000, 120000, 300000, 900000]) {
        this.setTimeoutFn(() => {
          const g = this._game(guildId);
          if (!g || g.phase !== 'day' || this._run(g).pollMessageId) return;
          this.recoverDayPoll(guildId).catch((e) => this.log?.warn?.(`[runtime] ballot retry failed: ${e?.message ?? e}`));
        }, delay);
      }
    }
    this.onSchedule?.(guildId);
    return { ok: true, content: `Night ${night} resolved: ${out.deaths.length} death(s).` };
  }

  /** §5.2 step 10 — restore @Alive, drop @Dead, reopen #village-square. */
  async _applyRevives(guildId, revived) {
    const gameId = this.gameIdFor(guildId);
    for (const r of revived) {
      this.store.setAlive(gameId, r.id, true);
      try {
        await this.io.assignRole(r.id, ALIVE_ROLE);
        await this.io.removeRole(r.id, DEAD_ROLE);
        // The dead get #graveyard at death; a revived player must lose it again.
        await this.io.revokeChannel?.(r.id, 'graveyard');
        const revivedRole = String(r.role ?? this._player(guildId, r.id)?.role ?? '').split(':')[0];
        if (hasDenAccess(revivedRole)) await this.io.grantChannel(r.id, 'wolf-den');
        if (revivedRole === 'mason') await this.io.grantChannel(r.id, 'mason-lodge');
        await this.io.send('village-square', { content: `**${this._mention(r.id)} rises again.**` });
        await this.io.dm(r.id, { content: `You were revived as **${r.role ?? 'Villager'}**. Welcome back.` }).catch(() => {});
      } catch (err) {
        this.log.warn?.(`[runtime] revive bookkeeping failed for ${r.id}: ${err?.message ?? err}`);
      }
    }
  }

  /**
   * Jesus passive resurrection: at the dawn after the due night, restore the
   * player with #Alive, revoke #graveyard, and unlock Doctor-style healing.
   */
  async _applyJesusResurrections(guildId, night) {
    const game = this._game(guildId);
    if (!game) return [];
    const gameId = this.gameIdFor(guildId);
    const flags = game.settings.flags ?? {};
    const pending = flags.jesusPending ?? {};
    const remaining = { ...pending };
    const due = [];
    for (const [uid, dueNight] of Object.entries(pending)) {
      if (Number(night) < Number(dueNight)) continue;
      const p = this._player(guildId, uid);
      if (!p || String(p.role ?? '').split(':')[0] !== 'jesus' || p.alive) {
        delete remaining[uid];
        continue;
      }
      delete remaining[uid];
      due.push(uid);
    }
    if (!due.length) {
      if (Object.keys(remaining).length !== Object.keys(pending).length) {
        this._patchFlags(guildId, { jesusPending: remaining });
      }
      return [];
    }
    const resurrected = { ...(flags.jesusResurrected ?? {}) };
    for (const uid of due) resurrected[String(uid)] = night;
    this._patchFlags(guildId, { jesusPending: remaining, jesusResurrected: resurrected });
    for (const uid of due) {
      this.store.setAlive(gameId, uid, true);
      try {
        await this.io.assignRole(uid, ALIVE_ROLE);
        await this.io.removeRole(uid, DEAD_ROLE);
        await this.io.revokeChannel?.(uid, 'graveyard');
        await this.io.send('village-square', { content: `**${this._mention(uid)} rises from the grave after three nights.**` });
        await this.io.dm(uid, {
          content: 'You have risen again after three nights as **Jesus**. From this night on you may heal one other living player each night, like a Doctor. Use `/act` to choose tonight\'s target.',
        }).catch(() => {});
      } catch (err) {
        this.log.warn?.(`[runtime] jesus resurrection bookkeeping failed for ${uid}: ${err?.message ?? err}`);
      }
    }
    return due;
  }

  /** §5.2 step 11 — Apprentice inherits the mentor's role and is told so. */
  async _applyPromotions(guildId, promotions) {
    const gameId = this.gameIdFor(guildId);
    for (const p of promotions) {
      this.store.setRole(gameId, p.id, p.to);
      try {
        await this.io.dm(p.id, {
          content: `Your mentor is gone permanently. You are now the **${ROLE_LABEL(String(p.to).split(':')[0])}**.`,
        }).catch(() => {});
        if (hasDenAccess(String(p.to).split(':')[0])) await this.io.grantChannel(p.id, 'wolf-den');
        if (String(p.to).split(':')[0] === 'mason') await this.io.grantChannel(p.id, 'mason-lodge');
      } catch (err) {
        this.log.warn?.(`[runtime] promotion bookkeeping failed for ${p.id}: ${err?.message ?? err}`);
      }
    }
  }

  /**
   * §1.1 role ping. A mention only pings when the role is mentionable and the
   * message allows role mentions; both were false, so every ping was silent.
   */
  _ping(kind) {
    const id = this._roleIds?.[kind];
    return id ? `<@&${id}> ` : '';
  }

  /**
   * allowed_mentions for a phase ping: only the state role named by `kind` may
   * be parsed. A user mention in the same post (e.g. the hanged player) never
   * pings.
   */
  _pingAllowed(kind) {
    const id = this._roleIds?.[kind];
    // Discord rejects parse:['roles'] together with an explicit roles array
    // (MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE). Explicit IDs are the tight
    // allowlist; parse stays empty so the payload is valid.
    return id ? { parse: [], roles: [id], users: [] } : { parse: [] };
  }

  /**
   * E1: the one resolved reveal for a death. The public death post and the AI
   * narrator event both read this, so a Forger's mangle / replacement text
   * cannot be applied in one and leak the truth in the other.
   */
  _deathReveal(guildId, d, forged = []) {
    const dead = this._player(guildId, d.id);
    const baseRole = String(d.role ?? dead?.role ?? '').split(':')[0];
    const isCurse = d.cause === 'curse';
    const rawForge = forged.find((f) => String(f.target) === String(d.id)) ?? null;
    const forge = isCurse ? null : rawForge; // a curse ignores a forge: the role stays hidden
    const mangled = !isCurse && (forge?.mode === 'mangle' || forge?.mode === 'Mangle Role Reveal');
    const roleLabel = isCurse
      ? CURSE_HIDDEN_ROLE_LABEL
      : (baseRole === 'jesus' && !mangled ? ROLE_LABEL('villager') : ROLE_LABEL(baseRole));
    const customWords = this._game(guildId)?.settings?.lastWordsBy?.[String(d.id)] ?? getLastWords(d.id);
    const msg = resolveDeathMessage(
      {
        id: d.id,
        playerName: this._mention(d.id),
        role: roleLabel,
        lastWords: customWords,
        mangled,
      },
      forge ? forge.text : null,
    );
    const words = String(msg.text ?? '').trim();
    const shownWords =
      words && !/died without leaving any words/i.test(words) ? words.slice(0, 900) : null;
    return {
      id: d.id,
      mention: this._mention(d.id),
      roleShown: msg.roleShown,
      mangled: mangled || msg.mangled === true,
      forged: msg.forged,
      // Forged text wins; the original custom words never ride along when forged.
      lastWords: msg.forged ? null : shownWords,
      forgedLastWords: msg.forged ? shownWords : null,
      displayWords: shownWords,
    };
  }

  /**
   * §2.2/§8.2: a death is not just state — it posts Last Words (or the Forger
   * Wolf's replacement text, or a mangled reveal) and moves the roles.
   */
  async _applyDeaths(guildId, deaths, { cause = 'night', forged = [] } = {}) {
    const gameId = this.gameIdFor(guildId);
    for (const d of deaths) {
      this.store.setAlive(gameId, d.id, false);
      try {
        await stripAlive_addDead(this.io, d.id);
        // The dead keep only #graveyard -- not the mason lodge or wolf den.
        if (typeof this.io.revokeChannel === 'function') {
          await this.io.revokeChannel(d.id, 'wolf-den');
          await this.io.revokeChannel(d.id, 'mason-lodge');
        }
        await this.io.grantChannel(d.id, 'graveyard');
      } catch (err) {
        this.log.warn?.(`[runtime] death bookkeeping failed for ${d.id}: ${err?.message ?? err}`);
      }

      const reveal = this._deathReveal(guildId, d, forged);

      const killed = {
        night: 'was found dead this morning',
        hanging: 'was hanged by the village',
        assassinate: 'was struck down in broad daylight',
        modkill: 'left the village and was struck from the rolls',
      }[cause] ?? 'died';
      const lines = [
        `☠️ ${reveal.mention} ${killed}.`,
        `**Role:** ${reveal.roleShown}${reveal.forged ? ' _(forged)_' : ''}`,
      ];
      const words = reveal.displayWords;
      if (words) {
        lines.push('_Last words:_');
        lines.push(`> ${String(words).replace(/\n/g, '\n> ').slice(0, 900)}`);
      }
      await this.io
        .send('village-square', { content: lines.join('\n'), allowedMentions: { parse: [] } })
        .catch(() => {});
      this.store.setAlive(gameId, d.id, false);

      // Jesus passive: death schedules a return at the dawn three nights later.
      const deadRole = String(this._player(guildId, d.id)?.role ?? d.role ?? '').split(':')[0];
      if (deadRole === 'jesus') {
        const g = this._game(guildId);
        const flags = g?.settings?.flags ?? {};
        if (g && !flags.jesusResurrected?.[String(d.id)] && !flags.jesusPending?.[String(d.id)]) {
          const dueNight = (this._run(g).night ?? 1) + 3;
          this._patchFlags(guildId, { jesusPending: { ...(flags.jesusPending ?? {}), [String(d.id)]: dueNight } });
          await this.io.dm(d.id, {
            content: `You have fallen, but death will not hold you. You will rise again at the dawn after Night ${dueNight}.`,
          }).catch(() => {});
        }
      }
    }
  }

  /**
   * §4.1 Alpha Wolf / §4.2 Drunk / §5.2 step 10: role changes the resolver
   * decided and nothing applied. A conversion is silent to the village but not
   * to the player, and it moves channel access with the role.
   */
  async _applyConversions(guildId, conversions) {
    const gameId = this.gameIdFor(guildId);
    for (const c of conversions) {
      const from = String(c.from ?? '').split(':')[0];
      const to = String(c.to ?? '').split(':')[0];
      this.store.setRole(gameId, c.id, c.to);
      try {
        if (hasDenAccess(to)) await this.io.grantChannel(c.id, 'wolf-den');
        if (to === 'mason') await this.io.grantChannel(c.id, 'mason-lodge');
        // §8.2 "Infecting a Mason": revoke lodge access unless Double-Agent Mode.
        const doubleAgent = this._game(guildId)?.settings?.config?.alphaDoubleAgent === true;
        if (from === 'mason' && hasDenAccess(to) && !doubleAgent && typeof this.io.revokeChannel === 'function') {
          await this.io.revokeChannel(c.id, 'mason-lodge');
        }
        const why = c.kind === 'awaken'
          ? 'You wake with a clearer head.'
          : c.kind === 'revive-replaced-mentor'
            ? 'Your role has been replaced.'
            : 'You have been turned. Your allegiance is now the pack.';
        await this.io.dm(c.id, { content: `${why} You are now the **${ROLE_LABEL(to)}**.` }).catch(() => {});
      } catch (err) {
        this.log.warn?.(`[runtime] conversion bookkeeping failed for ${c.id}: ${err?.message ?? err}`);
      }
    }
  }

  _resolverState(guildId) {
    const game = this._requireGame(guildId);
    const settings = game.settings;
    return {
      players: this._players(guildId).map((p) => ({
        id: p.userId,
        role: String(p.role ?? 'villager').split(':')[0],
        alive: p.alive,
        mentor: this._mentorOf(p.role) ?? settings.mentors?.[p.userId] ?? null,
        resurrected: Boolean(settings.flags?.jesusResurrected?.[String(p.userId)]),
      })),
      night: this._run(game).night ?? 1,
      config: settings.config ?? {},
      flags: { ...(settings.flags ?? {}) },
      rng: this.rng,
    };
  }

  _actionsForResolver(pending, game) {
    const by = (type) => pending.filter((a) => a.type === type);
    const idList = (type) => by(type).map((a) => a.targetId).filter(Boolean);
    const pairs = (type) => by(type).map((a) => ({ actor: a.actorId, target: a.targetId }));
    const maulVotes = [
      ...by('maul').map((a) => ({ type: 'maul', targetId: a.targetId })),
    ];
    const consensus = maulConsensus(maulVotes);
    const mauls = consensus.consensus && String(consensus.victimId) !== KILL_NO_ONE_ID ? [consensus.victimId] : [];
    // §4.1 Wolf Cub double-kill when armed.
    const cubSecond = by('maul').map((a) => a.payload?.second).filter((t) => t && String(t) !== KILL_NO_ONE_ID);
    if (consensus.consensus && game.settings.flags?.cubBonusArmed && cubSecond[0]) mauls.push(cubSecond[0]);

    const infect = by('infect')[0];
    const witches = by('witch');
    const forge = by('forge')[0];
    return {
      mauls,
      infect: infect ? { alphaId: infect.actorId, target: infect.targetId } : null,
      haunts: idList('haunt'),
      frames: idList('frame'),
      sniffs: pairs('sniff'),
      inspects: pairs('inspect'),
      investigates: by('investigate').map((a) => ({ actor: a.actorId, targets: a.payload?.targets ?? [] })),
      heals: pairs('heal'),
      witch: witches.map((x) => {
        const rawMode = String(x.payload?.mode ?? '').trim().toLowerCase();
        return { actor: x.actorId, mode: rawMode === 'curse' ? 'curse' : 'ward', target: x.targetId ?? null };
      }),
      trapArmed: by('trap')[0]?.actorId ?? null,
      revives: pairs('revive'),
      betray: pairs('betray'),
      douseUpdates: pairs('douse'),
      forges: forge ? [{ actor: forge.actorId, target: forge.targetId, text: forge.payload?.text ?? '', mode: forge.payload?.mode }] : [],
      silences: by('silence').map((a) => ({ actor: a.actorId, target: a.targetId })),
      predictions: idList('predict').length || by('predict').length ? by('predict').map((a) => ({ actor: a.actorId, target: a.targetId })) : [],
      martyrs: by('martyr').map((a) => a.actorId),
    };
  }

  async _narrate(event, guildId = null) {
    const game = (guildId ? this._game(guildId) : null) ?? this._currentGameAnyPhase();
    // §3.1 AI narrator: theme AND tone reach the prompt; tone was previously
    // a menu field with no consumer. Both are sanitized before interpolation.
    const theme = safeTheme(
      [game?.settings?.theme ?? 'Gothic Village', game?.settings?.board?.ai?.tone]
        .filter(Boolean)
        .join(', '),
    );
    const SAFE_STORY = '[Village] The story continues quietly while the village waits.';
    // ONE guard pipeline for model output AND static fallback: sanitize ->
    // stripPings -> trim -> cap -> reject check. Returns null if it fails.
    const guarded = (raw, label = 'AI summary') => {
      if (typeof raw !== 'string') {
        this.log.warn?.(`[narrate] rejected ${label}: non-string output`);
        return null;
      }
      let text;
      try {
        text = sanitizeNarration(raw);
      } catch {
        this.log.warn?.(`[narrate] rejected ${label}: unreadable output`);
        return null;
      }
      text = stripPings(text).trim();
      if (!text || text.length > NARRATION_MAX_CHARS) {
        this.log.warn?.(
          `[narrate] rejected ${label}: ${!text ? 'unreadable output' : `too long (${text.length} chars)`}`,
        );
        return null;
      }
      const reason = narrationRejectReason(text);
      if (reason) {
        this.log.warn?.(`[narrate] rejected ${label}: ${reason}`);
        return null;
      }
      return text;
    };
    const fallback = () => {
      try {
        let ctx;
        try {
          ctx = narrateTemplateContext(event);
        } catch {
          ctx = { kind: event?.kind, players: event?.players };
        }
        return renderStaticTemplate(ctx, theme);
      } catch {
        return SAFE_STORY;
      }
    };
    const staticOrSafe = () => guarded(fallback(), 'static fallback') ?? SAFE_STORY;
    // §3.1: the narrator toggle is a real off switch, not a hint.
    if (game?.settings?.aiEnabled === false) {
      return staticOrSafe();
    }
    const generate =
      typeof this.generateSummary === 'function'
        ? this.generateSummary
        : typeof this.narrator?.generateSummary === 'function'
          ? this.narrator.generateSummary.bind(this.narrator)
          : generateSummary;
    const timeoutMs =
      Number.isFinite(this.narrationTimeoutMs) && this.narrationTimeoutMs > 0
        ? this.narrationTimeoutMs
        : 32000;
    let raw;
    let timer;
    try {
      const generateCall = Promise.resolve()
        .then(() => generate(event, {
        apiKey: this.apiKey ?? null,
        listModels: this.listModels ?? null,
        theme,
      }))
        .then(
          (value) => ({ kind: 'ok', value }),
          (error) => ({ kind: 'err', error }),
        );
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([generateCall, timeout]);
      if (result.kind === 'timeout') {
        this.log.warn?.(`[narrate] AI summary timed out after ${timeoutMs}ms`);
        return staticOrSafe();
      }
      if (result.kind === 'err') throw result.error;
      const supplied = result.value;
      if (supplied?.fallback && supplied?.reason && supplied.reason !== 'ok') {
        this.log.warn?.(
          `[narrate] Tier-5 static fallback (${supplied.model ?? 'static-template'}): ${String(supplied.reason).slice(0, 180)}`,
        );
      }
      raw = supplied?.text;
    } catch (err) {
      this.log.warn?.(`[narrate] rejected AI summary: ${err?.message ?? err}`);
      return staticOrSafe();
    } finally {
      if (timer) clearTimeout(timer);
    }
    return guarded(raw) ?? staticOrSafe();
  }

  /** Zone the schedule is evaluated in: the board's timezone when it is set. */
  _zoneOf(game) {
    return game?.settings?.timezone ?? this.zone;
  }

  /** Next Morning Start / Night Start instants for this game's schedule. */
  _phaseTimes(game) {
    const s = game?.settings ?? {};
    return nextPhaseTimes(
      this.clock(),
      s.morningStartET ?? '08:00',
      s.nightStartET ?? '20:00',
      this._zoneOf(game),
    );
  }

  /** Best-effort #village-square read-only lock during night (adapter opt-in). */
  async _setVillageReadOnly(readOnly) {
    if (typeof this.io?.setVillageReadOnly !== 'function') return false;
    try {
      await this.io.setVillageReadOnly(Boolean(readOnly));
      return true;
    } catch (err) {
      this.log?.warn?.(`[runtime] village-square read-only ${readOnly ? 'lock' : 'unlock'} failed: ${err?.message ?? err}`);
      return false;
    }
  }

  /**
   * Night-start ping + lore in #wolf-den. Pings the living wolf team only and
   * limits allowedMentions to those user ids (no @everyone or role pings).
   * `lore` is the private wolf-perspective prose (distinct from the public post).
   */
  async _postWolfDenNight(guildId, night, lore) {
    try {
      const game = this._game(guildId);
      if (!game) return false;
      const roleOf = (p) => String(p.role ?? '').split(':')[0];
      const pack = this._players(guildId).filter((p) => p.alive && (
        hasDenAccess(roleOf(p))
        || (roleOf(p) === 'collaborator' && game.settings?.collaboratorDenAccess === true)
      ));
      const ids = pack.map((p) => p.userId).filter((id) => !isPhantomId(id));
      if (!ids.length) return false;
      const prose = String(lore ?? '').trim();
      const mentions = ids.map((id) => `<@${id}>`).join(' ');
      const content = `${mentions}\n**Wolf den — Night ${night}.**${prose ? `\n\n${prose}` : ''}`;
      await this.io.send('wolf-den', {
        content: content.slice(0, 2000),
        allowedMentions: { parse: [], users: ids },
      });
      return true;
    } catch (err) {
      this.log?.warn?.(`[runtime] wolf-den night post failed: ${err?.message ?? err}`);
      return false;
    }
  }

  /**
   * Night-time moderation of #village-square: delete any message posted while
   * the village is asleep. A moderator who breaks the silence also gets a
   * public quip that deletes itself after ~5 seconds.
   */
  async handleVillageNightMessage({ guildId, authorId, messageId, isMod = false } = {}) {
    const game = this._game(guildId);
    if (!game || game.phase !== 'night') return { deleted: 0, quip: 0 };
    let deleted = 0;
    try {
      if (typeof this.io?.deleteMessage === 'function') {
        const ok = await this.io.deleteMessage('village-square', messageId);
        if (ok) deleted = 1;
      }
    } catch (err) {
      this.log?.warn?.(`[runtime] night message delete failed: ${err?.message ?? err}`);
    }
    let quip = 0;
    if (isMod) {
      try {
        const sent = await this.io.send('village-square', {
          content: `<@${authorId}> shhh, people are sleeping. quit using your mod powers for evil`,
          allowedMentions: { parse: [], users: [authorId] },
        });
        const quipId = typeof sent === 'string' ? sent : sent?.id;
        if (quipId) {
          quip = 1;
          const timer = this.setTimeoutFn(() => {
            try {
              Promise.resolve(this.io.deleteMessage?.('village-square', quipId)).catch(() => {});
            } catch { /* timer cleanup is best-effort */ }
          }, 5000);
          timer?.unref?.();
        }
      } catch (err) {
        this.log?.warn?.(`[runtime] night mod quip failed: ${err?.message ?? err}`);
      }
    }
    return { deleted, quip };
  }

  _currentGameAnyPhase() {
    // Single-game deployments key by guild; the scheduler passes guildId, and
    // narrator theming only needs any live game's settings.
    return this._lastGame ?? null;
  }

  // -------------------------------------------------------------------- day

  /** Content line for the day ballot: ping only on the initial post, never on edits. */
  _ballotContent(withPing = false, game = null) {
    const head = withPing ? this._ping('alive') : '';
    const closeWhen = game ? when(this._phaseTimes(game).nightAt) : '';
    return `${head}**Day \u2014 vote to hang.** Most votes wins: that player hangs, or nobody if **Kill No One** wins. Mayor's vote counts double.${closeWhen ? ` Voting closes ${closeWhen}.` : ''}`;
  }

  /**
   * Render the live weighted tally for the pinned day ballot.
   * Living candidates only, sorted by weighted votes desc (ties keep join
   * order); public mode names who voted for each candidate, anonymous mode
   * (admin voteMode anon or an active eclipse) shows counts only.
   */
  _hangingTally(guildId, game, { names = {}, run: runOverride = null } = {}) {
    const run = runOverride ?? this._run(game);
    const alive = this._alive(guildId).map((p) => p.userId);
    const aliveSet = new Set(alive);
    const votes = run.pollVotes ?? {};
    const weights = run.pollWeights ?? {};
    const effective = {};
    let stale = 0;
    for (const [voterId, targetId] of Object.entries(votes)) {
      if (!targetId) continue;
      if (!aliveSet.has(voterId) || (!aliveSet.has(targetId) && String(targetId) !== KILL_NO_ONE_ID)) {
        stale += 1;
        continue;
      }
      effective[voterId] = targetId;
    }
    const tally = resolveHangingPoll(effective, weights).tally ?? {};
    const votersByTarget = {};
    for (const [voterId, targetId] of Object.entries(effective)) {
      (votersByTarget[targetId] ??= []).push(voterId);
    }
    const anonymous = game.settings?.voteMode === 'anon' || Boolean(run.eclipseActive);
    const label = (id) => {
      const raw = names?.[id] ? String(names[id]).replace(/[@*_`~|]/g, '').trim().slice(0, 40) : '';
      return raw || this._mention(id);
    };
    const rows = [...alive, KILL_NO_ONE_ID].map((id) => ({ id, count: Number(tally[id] ?? 0) || 0 }));
    rows.sort((a, b) => b.count - a.count);
    const lines = rows.map(({ id, count }) => {
      const who = String(id) === KILL_NO_ONE_ID ? KILL_NO_ONE_LABEL : this._mention(id);
      let line = `${who} \u2014 **${count}** ${count === 1 ? 'vote' : 'votes'}`;
      if (!anonymous && count > 0) line += ` (${(votersByTarget[id] ?? []).map(label).join(', ')})`;
      return line;
    });
    if (!lines.length) lines.push('_No living candidates._');
    const cast = Object.keys(effective).length;
    const notes = [`Votes cast: ${cast} / ${alive.length} living voters.`];
    if (run.eclipseActive) notes.push('Eclipse active: wolf votes count double.');
    if (stale > 0) notes.push(`${stale} stale ${stale === 1 ? 'vote' : 'votes'} ignored.`);
    notes.push('Minimum 2 votes on the leader to hang; ties follow the board tie rule.');
    const description = `${lines.join('\n')}\n\n_${notes.join(' ')}_`;
    return {
      anonymous,
      description: description.slice(0, 4096),
      title: anonymous ? 'Hanging Vote \u2014 anonymous' : 'Hanging Vote',
    };
  }

  /**
   * Best-effort edit of the pinned day ballot. Failure is never allowed to
   * abort the state mutation that triggered it: this never throws, skips
   * quietly without a ballot or an editMessage adapter, and leaves the
   * ballot's buttons/select component untouched by omitting them.
   */
  async _refreshHangingTally(guildId) {
    try {
      if (!this._game(guildId) || typeof this.io?.editMessage !== 'function') return false;
      const run = this._run(this._game(guildId));
      if (!run.pollMessageId) return false;
      const wantId = String(run.pollMessageId);
      let names = {};
      const peek = this._game(guildId);
      const peekAnon = peek?.settings?.voteMode === 'anon' || Boolean(run.eclipseActive);
      if (!peekAnon && typeof this.io.displayNames === 'function') {
        try {
          names = (await this.io.displayNames(this._players(guildId).map((p) => p.userId))) ?? {};
        } catch {
          names = {};
        }
      }
      const game = this._game(guildId);
      if (!game) return false;
      const freshRun = this._run(game);
      if (!freshRun.pollMessageId || String(freshRun.pollMessageId) !== wantId) return false;
      const view = this._hangingTally(guildId, game, { names });
      await this.io.editMessage(freshRun.pollChannelId ?? 'village-square', freshRun.pollMessageId, {
        content: this._ballotContent(false, game),
        allowedMentions: { parse: [] },
        embed: { title: view.title, description: view.description, fields: [] },
      });
      return true;
    } catch (err) {
      this.log?.warn?.(`[runtime] ballot tally refresh failed: ${err?.message ?? err}`);
      return false;
    }
  }

  /**
   * Crash/failure recovery: if the game is in day but no ballot message was
   * recorded (e.g. the post failed), open the hanging vote now instead of
   * leaving the village with no way to vote until Night Start.
   */
  async recoverDayPoll(guildId) {
    const game = this._game(guildId);
    if (!game || game.phase !== 'day') return false;
    if (this._run(game).pollMessageId) return false;
    try {
      const poll = await this._openVote(guildId);
      return Boolean(poll?.messageId);
    } catch (err) {
      this.log?.error?.(`[runtime] ${guildId}: day ballot recovery failed: ${err?.message ?? err}`);
      return false;
    }
  }

  async _openVote(guildId) {
    const game = this._requireGame(guildId);
    const alive = this._alive(guildId).map((p) => p.userId);
    const flags = game.settings.flags ?? {};
    // A fresh ballot is a fresh day: the §3.1 rumor cap is per player per day.
    this._patchRun(guildId, { rumorsBy: {} });
    const poll = buildHangingPoll(alive, {
      anonymous: game.settings.voteMode === 'anon',
      eclipseActive: Boolean(this._run(game).eclipseActive),
      mayorId: this._players(guildId).find((p) => String(p.role).split(':')[0] === 'mayor')?.userId ?? null,
      wolvesSet: new Set(
        this._players(guildId)
          .filter((p) => isPackKiller(String(p.role).split(':')[0]) || String(p.role) === 'collaborator')
          .map((p) => p.userId),
      ),
    });
    void flags;
    // §5.1 "persistent interactive dropdown/button poll": small ballots use
    // buttons, larger ones a clean player dropdown; Kill No One always gets
    // its own prominent row below the picker.
    const playerOptions = poll.options.filter((id) => String(id) !== KILL_NO_ONE_ID);
    const useSelect = playerOptions.length > 8;
    // Real display names: a button labelled "…7291" tells a player nothing.
    const names = typeof this.io.displayNames === 'function'
      ? await this.io.displayNames(playerOptions).catch(() => ({}))
      : {};
    const labelOf = (id, i) => (names[id] ? String(names[id]).slice(0, 80) : `Candidate ${i + 1}`);
    const killNoOneButton = {
      customId: `vote:${KILL_NO_ONE_ID}`, label: KILL_NO_ONE_LABEL, style: 'Success', newRow: true,
    };
    const openingRun = { ...this._run(game), pollVotes: {}, pollWeights: poll.weights };
    const openingView = this._hangingTally(guildId, game, { run: openingRun });
    const selectPayload = {
      content: this._ballotContent(true, game),
      allowedMentions: this._pingAllowed('alive'),
      select: {
        customId: 'vote',
        placeholder: 'Vote to hang a player',
        options: playerOptions.map((id, i) => ({ label: labelOf(id, i), value: id })),
      },
      buttons: [killNoOneButton],
      embed: { title: 'Hanging Vote', description: openingView.description, fields: [] },
    };
    const buttonPayload = {
      content: this._ballotContent(true, game),
      allowedMentions: this._pingAllowed('alive'),
      buttons: [
        ...playerOptions.map((id, i) => ({ customId: `vote:${id}`, label: labelOf(id, i), style: 'Secondary' })),
        killNoOneButton,
      ],
      embed: { title: 'Hanging Vote', description: openingView.description, fields: [] },
    };
    const sendBallot = async (payload, delays = [500, 1500, 4000]) => {
      let lastErr = null;
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
          const id = await this.io.send('village-square', payload);
          if (id) return id;
          lastErr = new Error('Discord returned no message id for the hanging poll');
        } catch (err) {
          lastErr = err;
          this.log?.warn?.(`[runtime] ballot send attempt ${attempt + 1} failed: ${err?.message ?? err}`);
        }
        if (attempt < delays.length) await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
      throw lastErr ?? new Error('The hanging poll could not be posted.');
    };
    let messageId;
    try {
      // Try a select menu once; retrying an invalid component payload is futile.
      messageId = await sendBallot(useSelect ? selectPayload : buttonPayload, useSelect ? [] : undefined);
    } catch (err) {
      if (!useSelect) throw err;
      // A select menu can be rejected while plain buttons are accepted. With at
      // most 24 candidates + Kill No One the whole ballot fits in button rows.
      if (playerOptions.length + 1 <= 25) {
        this.log?.warn?.('[runtime] ballot select failed — retrying with buttons');
        messageId = await sendBallot(buttonPayload);
      } else {
        messageId = await sendBallot(selectPayload);
      }
    }
    this._patchRun(guildId, {
      pollVotes: {},
      pollChannelId: 'village-square',
      pollMessageId: messageId,
      pollWeights: poll.weights,
    });
    await this._pinSlot(guildId, 'poll', messageId);
    return { messageId, channelId: 'village-square' };
  }

  /** Button vote during the day. */
  async vote({ guildId, voterId, targetId, messageId = null }) {
    const game = this._requireGame(guildId);
    if (game.phase !== 'day') return { ok: false, content: 'There is no vote open right now — the hanging only happens by daylight.' };
    // A ballot belongs to one message: a leftover button from a previous game
    // or an earlier day (possible when a channel survived a failed delete) must
    // not be able to cast a vote in this one.
    const currentPoll = this._run(game).pollMessageId ?? null;
    if (messageId && currentPoll && String(messageId) !== String(currentPoll)) {
      return { ok: false, content: 'That ballot has closed — cast your vote on the current ballot in #village-square.' };
    }
    const voter = this._player(guildId, voterId);
    if (!voter?.alive) return { ok: false, content: 'Only the living may vote — the dead have already had their say.' };
    // A vote must not elect a corpse (§8.2), but voting for yourself is legal:
    // players self-vote deliberately (to survive a tie, or to make a point) and
    // nothing in the resolver breaks when they do.
    const noKill = String(targetId) === KILL_NO_ONE_ID;
    const target = noKill ? null : this._player(guildId, targetId);
    if (!noKill && !target) return { ok: false, content: 'That player is not in this game — pick someone who is playing.' };
    if (!noKill && !target.alive) return { ok: false, content: '<@' + targetId + '> is already dead — the vote cannot fall on them.' };
    const run = this._run(game);
    const current = run.pollVotes ?? {};
    const prior = current[voterId];
    const nightRel = rel(this._phaseTimes(game).nightAt);
    const byNight = nightRel ? ` (${nightRel})` : '';
    // Clicking your current vote target again withdraws the vote. Delete the
    // key rather than storing undefined so resolution and lifecycle cleanup
    // never see a ghost voter entry.
    if (prior !== undefined && prior !== null && String(prior) === String(targetId)) {
      const votes = { ...current };
      delete votes[voterId];
      this._patchRun(guildId, { pollVotes: votes });
      await this._refreshHangingTally(guildId);
      return { ok: true, content: `Vote withdrawn from ${noKill ? KILL_NO_ONE_LABEL : `<@${targetId}>`}. You may vote again until Night Start${byNight}.` };
    }
    const votes = { ...current, [voterId]: targetId };
    this._patchRun(guildId, { pollVotes: votes });
    await this._refreshHangingTally(guildId);
    return { ok: true, content: `Vote recorded for ${noKill ? KILL_NO_ONE_LABEL : `<@${targetId}>`}. You may change it until Night Start${byNight}.` };
  }

  /** Timer target: close the day poll, hang the plurality, open the night. */
  async resolveDay(guildId) {
    return this._once(`day:${guildId}`, () => this._resolveDay(guildId));
  }

  async _resolveDay(guildId) {
    const existing = this._game(guildId);
    if (!existing) return { ok: false, content: 'No game in this server.' };
    const game = this._requireGame(guildId);
    const gameId = this.gameIdFor(guildId);
    if (game.phase !== 'day') return { ok: false, content: 'Not day — the village is not voting, so there is no day to close.' };

    const run = this._run(game);
    const weights = run.pollWeights ?? {};
    const result = resolveHangingPoll(run.pollVotes ?? {}, weights);
    const night = run.night ?? 1;
    // §3.1 `voting.tie`: No Lynch (default) and Random are the two modes the
    // runtime can honour. A third "Revote" value used to relabel the
    // no-hanging line and then close the day without a second ballot, so it was
    // removed from the schema instead of being advertised (probe B).
    const tieMode = String(game.settings.voting?.tie ?? game.settings.board?.voting?.tie ?? 'No Lynch');
    if (result.tie && /random/i.test(tieMode) && (result.leaders ?? []).length > 1) {
      const pick = result.leaders[Math.floor(this.rng() * result.leaders.length) % result.leaders.length];
      result.hangedId = pick;
      result.reason = 'tie-random';
    }

    if (result.hangedId && !this._player(guildId, result.hangedId)?.alive) {
      result.hangedId = null; // a stale ballot must not elect a dead player
    }
    const nextNight = night + 1;
    let announced = true;
    let nightPending = null;
    let wolfPending = null;
    let noHangingFold = '';
    let win = null;
    const aliveSnapshot = () =>
      this._players(guildId).map((p) => ({ id: p.userId, role: String(p.role).split(':')[0], alive: p.alive }));
    const tannerMode = game.settings.config?.tannerMode ?? 'instant';
    // Day resolution is the nightfall transition itself: point at the present
    // instant, not the next schedule lookup (which would be tomorrow night).
    const dayNextNight = when(this.clock());
    const nightFallLine = dayNextNight ? ` Night falls ${dayNextNight}.` : '';

    if (result.hangedId) {
      const hanged = this._player(guildId, result.hangedId);
      const roleId = String(hanged?.role ?? '').split(':')[0];
      await this._applyDeaths(guildId, [{ id: result.hangedId, role: roleId }], { cause: 'hanging' });
      // A hanging IS a death: it must reset the deathless-night stall counter,
      // otherwise deathless → hang → two quiet nights still drew (r5 B).
      this._patchRun(guildId, { staleNights: 0 });

      // Winner is evaluated from the already-updated state, before any await:
      // night narration is only needed (and only started) if play goes on.
      win = checkWin(aliveSnapshot(), {
        night,
        deaths: [{ id: result.hangedId, role: roleId, cause: 'hanging' }],
        tannerMode,
        tannerRolls: game.settings.flags?.tannerRolls ?? {},
      });

      let names = {};
      if (typeof this.io?.displayNames === 'function') {
        try {
          names = (await this.io.displayNames([result.hangedId])) ?? {};
        } catch {
          names = {};
        }
      }
      // E1: one resolved reveal for both the headline and the AI payload.
      const reveal = this._deathReveal(guildId, { id: result.hangedId, role: roleId }, []);
      const shownRole = plainDisplayName(reveal?.roleShown ?? ROLE_LABEL(roleId));
      const plainName =
        names[result.hangedId] ??
        (isPhantomId(result.hangedId)
          ? `Phantom ${String(result.hangedId).slice(PHANTOM_PREFIX.length)}`
          : 'Unknown player');
      const hangingPending = this._narrate(
        {
          kind: 'hanging',
          deaths: [
            {
              name: plainName,
              revealedRole: reveal?.roleShown ?? shownRole,
              cause: 'hanging',
              lastWords: null,
            },
          ],
        },
        guildId,
      ).catch(() => '');
      if (!win?.over) {
        nightPending = this._narrate({ kind: 'night', night: nextNight }, guildId).catch(() => '');
        wolfPending = this._narrate({ kind: 'wolf-den', night: nextNight }, guildId).catch(() => '');
      }
      const hangingSummary = await hangingPending;
      // A concurrent cancel/end may have removed the game while we awaited.
      const fresh = this._game(guildId);
      if (!fresh || fresh.phase !== 'day') {
        return { ok: false, content: 'The game ended while the day was resolving.' };
      }
      // Last words were posted once by _applyDeaths above; this announcement
      // only names the hanging, so the same text can never appear twice.
      announced = await this._sendStory(guildId, {
        content: withNarration(
          `${this._ping('alive')}**The village hangs <@${result.hangedId}>.** They were **${shownRole}** (${getRole(roleId)?.team ?? 'unknown'} team).${nightFallLine}`,
          hangingSummary,
        ),
        allowedMentions: this._pingAllowed('alive'),
      }) && announced;
    } else {
      win = checkWin(aliveSnapshot(), { night, deaths: [], tannerMode, tannerRolls: game.settings.flags?.tannerRolls ?? {} });
      let noHangingPending = null;
      if (!win?.over) {
        nightPending = this._narrate({ kind: 'night', night: nextNight }, guildId).catch(() => '');
        noHangingPending = this._narrate({ kind: 'no-hanging', night: nextNight }, guildId).catch(() => '');
        wolfPending = this._narrate({ kind: 'wolf-den', night: nextNight }, guildId).catch(() => '');
      }
      const noHangingSummary = noHangingPending ? await noHangingPending : '';
      const freshDay = this._game(guildId);
      if (!freshDay || freshDay.phase !== 'day') {
        return { ok: false, content: 'The game ended while the day was resolving.' };
      }
      if (win?.over) {
        // No night follows a finished game, so the day result must post now.
        announced = await this._sendStory(guildId, {
          content: withNarration(
            `${this._ping('alive')}**No hanging today** — ${noHangingReasonText(result.reason)}${nightFallLine}`,
            noHangingSummary,
          ),
          allowedMentions: this._pingAllowed('alive'),
        }) && announced;
      } else {
        // Fold the no-hanging result into the Night N begins post below so the
        // village gets one story message per nightfall instead of two.
        noHangingFold = withNarration(
          `**No hanging today** — ${noHangingReasonText(result.reason)}`,
          noHangingSummary,
        );
      }
    }

    if (win?.over) {
      const stillHere = this._game(guildId);
      if (!stillHere || stillHere.phase !== 'day') {
        return { ok: false, content: 'The game ended while the day was resolving.' };
      }
      return this._endGame(guildId, win);
    }

    // Await the nightfall prose BEFORE mutating phase/timer, then re-check that
    // nobody cancelled or ended the game while we waited.
    const nightSummary = nightPending ? await nightPending : '';
    const wolfSummary = wolfPending ? await wolfPending : '';
    const fresh = this._game(guildId);
    if (!fresh || fresh.phase !== 'day') {
      return { ok: false, content: 'The game ended while the day was resolving.' };
    }

    // §1.2: silence overwrites clear at Night Start.
    await this._syncSilences(guildId, []);
    const afterSilence = this._game(guildId);
    if (!afterSilence || afterSilence.phase !== 'day') {
      return { ok: false, content: 'The game ended while the day was resolving.' };
    }

    this.store.clearNightActions(gameId, night);
    this.store.markPhase(gameId, 'night');
    await this._unpinSlot(guildId, 'poll');
    // A cancel during the unpin await must not let us patch/timer a deleted game.
    const afterUnpin = this._game(guildId);
    if (!afterUnpin || afterUnpin.phase !== 'night') {
      return { ok: false, content: 'The game ended while the day was resolving.' };
    }
    this._patchRun(guildId, { night: nextNight, pollVotes: {}, eclipseActive: false, pollMessageId: null, packMessageId: null });
    await this._setVillageReadOnly(true);
    const fire = computeNextFire(this.clock(), game.settings.morningStartET, game.settings.nightStartET, this._zoneOf(game));
    const morningFire = fire.phase === 'day' ? fire.fireAt : computeNextFire(fire.fireAt + 1, game.settings.morningStartET, game.settings.nightStartET, this._zoneOf(game)).fireAt;
    this.store.setTimer(gameId, 'day', new Date(morningFire).toISOString());
    this.onSchedule?.(guildId);
    const dawnWhen = when(morningFire);
    const nightHeadline = `${this._ping('alive')}**Night ${nextNight} begins.**${dawnWhen ? ` Dawn breaks ${dawnWhen}.` : ''}`;
    const nightProse = [noHangingFold, nightSummary].filter(Boolean).join('\n\n');
    const nightPosted = await this._sendStory(guildId, {
      content: withNarration(nightHeadline, nightProse),
      allowedMentions: this._pingAllowed('alive'),
    });
    await this._postWolfDenNight(guildId, nextNight, wolfSummary || nightSummary);
    await this._refreshPackVote(guildId).catch(() => {});
    const dropped = !announced || !nightPosted;
    return {
      ok: true,
      content: `Day resolved. Night ${nextNight} scheduled.${dropped ? ' (Some announcements could not be posted.)' : ''}`,
    };
  }

  /**
   * §5.2 step 8 — hand each investigator their own answer, privately.
   * `results` is keyed by TARGET, so the actor comes from the night's actions.
   */
  async _deliverResults(guildId, out) {
    const results = out?.results ?? {};
    const game = this._game(guildId);
    if (!game) return;
    const night = this._run(game).night ?? 1;
    const actions = this.store.getPendingActions?.(this.gameIdFor(guildId), night) ?? [];
    for (const a of actions) {
      const targets = a?.payload?.targets ?? (a?.targetId ? [a.targetId] : []);
      if (!targets.length) continue;
      try {
        if (a.type === 'inspect' && results.seer?.[targets[0]] !== undefined) {
          await this.io.dm(a.actorId, {
            content: `🔮 **Your reading on <@${targets[0]}>:** ${results.seer[targets[0]]}`,
          });
        } else if (a.type === 'sniff' && results.wolfSeer?.[targets[0]] !== undefined) {
          await this.io.dm(a.actorId, {
            content: `🩸 **<@${targets[0]}> is ${results.wolfSeer[targets[0]]}.**`,
          });
        } else if (a.type === 'investigate' && results.detective) {
          const atLeastOne = targets.some((t) => results.detective[t] === 'Yes');
          await this.io.dm(a.actorId, {
            content: `🔎 **Investigation:** ${atLeastOne ? 'at least one' : 'none'} of ` +
              `${targets.map((t) => `<@${t}>`).join(', ')} is a Wolf.`,
          });
        } else if (a.type === 'inspect' || a.type === 'sniff' || a.type === 'investigate') {
          // Blocked (haunted) or voided: silence reads as a lost message. Say it.
          await this.io.dm(a.actorId, {
            content: `🌫️ **No reading on ${targets.map((t) => `<@${t}>`).join(', ')}** - ` +
              'your action was blocked tonight.',
          });
        }
      } catch (err) {
        this.log.warn?.(`[runtime] result delivery failed for ${a.actorId}: ${err?.message ?? err}`);
      }
    }
    // Witch curse/ward outcomes: the Witch alone learns the true role (even
    // when it is hidden publicly by a curse, and even if the Witch died).
    for (const wr of out.results?.witch ?? []) {
      try {
        const label = ROLE_LABEL(String(wr.role ?? 'villager').split(':')[0]);
        await this.io.dm(wr.actorId, {
          content: wr.mode === 'curse'
            ? `☠️ **Your curse struck <@${wr.targetId}>.** Their role was **${label}**.`
            : `🛡️ **Your ward saved <@${wr.targetId}>.** Their role was **${label}**. Your charge is spent.`,
        });
      } catch (err) {
        this.log.warn?.(`[runtime] witch result delivery failed for ${wr.actorId}: ${err?.message ?? err}`);
      }
    }
  }

  /** §1.2 — reconcile the silence overwrites to exactly `silenced`. */
  async _syncSilences(guildId, silenced) {
    if (typeof this.io.setSilence !== 'function') return;
    const game = this._game(guildId);
    if (!game) return;
    const want = new Set(silenced);
    const run = this._run(game);
    const prev = new Set(run.silencedIds ?? []);
    const apply = async (id, on) => {
      try {
        await this.io.setSilence(id, on);
      } catch (err) {
        this.log.warn?.(`[runtime] silence overwrite ${on ? 'apply' : 'clear'} failed for ${id}: ${err?.message ?? err}`);
      }
    };
    const gameId = this.gameIdFor(guildId);
    const toClear = [...prev].filter((id) => !want.has(id));
    const toSet = [...want];
    // §8.3: go through the batched path when the adapter offers one.
    if (typeof this.io.setSilenceBulk === 'function' && toClear.length + toSet.length > 1) {
      await this.io.setSilenceBulk(toClear, false).catch(() => {});
      await this.io.setSilenceBulk(toSet, true).catch(() => {});
    } else {
      for (const id of toClear) await apply(id, false);
      for (const id of toSet) await apply(id, true);
    }
    for (const id of toClear) this.store.setSilencedUntil?.(gameId, id, null);
    // Store the EXPIRY (the coming Night Start), not "now" — the field is read
    // as a timestamp everywhere else.
    const g2 = this._game(guildId);
    if (!g2) return;
    const nf = computeNextFire(this.clock(), g2.settings.morningStartET, g2.settings.nightStartET, this._zoneOf(g2));
    const liftAt = new Date(nf.phase === 'night' ? nf.fireAt : computeNextFire(nf.fireAt + 1, g2.settings.morningStartET, g2.settings.nightStartET, this._zoneOf(g2)).fireAt).toISOString();
    for (const id of toSet) this.store.setSilencedUntil?.(gameId, id, liftAt);
    this._patchRun(guildId, { silencedIds: [...want] });
  }

  /**
   * §1.3 Psychic sanitization: relay #wolf-den chatter to a living Psychic with
   * author names, avatars, mentions, replies and custom emoji stripped, on a
   * random 15-45 minute delay so timestamp/online-status correlation fails.
   */
  async handleDenMessage({ guildId, authorId, content }) {
    const game = this._game(guildId);
    if (!game || game.phase !== 'night') return { relayed: 0 };
    const psychic = this._players(guildId).find(
      (p) => p.alive && String(p.role).split(':')[0] === 'psychic',
    );
    if (!psychic) return { relayed: 0 };
    if (String(authorId) === String(psychic.userId)) return { relayed: 0 };
    // sanitizeWolfRelay() returns {content, author, avatar, mentions, emojis,
    // replyRef} — the whole point is that only `content` survives.
    const { content: safe } = sanitizeWolfRelay({ content: stripPings(String(content ?? '')) });
    if (!safe || !safe.trim()) return { relayed: 0 };
    const delayMs = pickDelayMs();
    const text = `_A whisper reaches you from the dark…_\n>>> ${safe.slice(0, 900)}`;
    const timer = this.clock() + delayMs;
    this.pendingRelays.push({ guildId, userId: psychic.userId, text, at: timer });
    this.setTimeoutFn(() => {
      this.pendingRelays = this.pendingRelays.filter((r) => r.at !== timer);
      this.io.dm(psychic.userId, { content: text }).catch(() => {});
    }, delayMs);
    return { relayed: 1, delayMs };
  }

  // ------------------------------------------------------------------- misc

  /** §8.2 instant kill — works in either phase, resolves death immediately. */
  async assassinate({ guildId, actorId, targetId }) {
    return this._once(`assassinate:${guildId}`, () => this._assassinate({ guildId, actorId, targetId }));
  }

  async _assassinate({ guildId, actorId, targetId }) {
    // §4.2 "Assassin immediately becomes a standard Villager" and §4.1 caps the
    // instant kill at one per game — the table had neither.
    //
    // A haunt blocks "whatever they tried tonight", and the strike resolves
    // here (not at dawn), so the check has to happen here too. Without it a
    // haunted Assassin killed through the block.
    const pre = this._game(guildId);
    if (pre) {
      const night = this._run(pre).night ?? 0;
      const pending = this.store.getPendingActions?.(this.gameIdFor(guildId), night) ?? [];
      const hauntedBy = pending.find((a) => a.type === 'haunt'
        && String(a.targetId) === String(actorId)
        && this._player(guildId, a.actorId)?.alive);
      if (hauntedBy) {
        return { ok: false, content: 'A nightmare has you in its grip tonight — your strike does nothing, and your blade is not spent.' };
      }
    }
    const res = await this.submit({ guildId, actorId, ability: 'assassinate', targets: [targetId] });
    if (!res.ok) return res;

    const g = this._requireGame(guildId);
    const gameId = this.gameIdFor(guildId);
    const night = this._run(g).night ?? 0;
    const target = this._player(guildId, targetId);

    await this._applyDeaths(
      guildId,
      [{ id: targetId, role: String(target?.role ?? '').split(':')[0] }],
      { cause: 'assassinate' },
    );

    // §4.2: the Assassin spends their identity with the kill.
    this.store.setRole(gameId, actorId, 'villager');
    await this.io.dm(actorId, { content: 'Your blade is spent. You are now a **Villager**.' }).catch(() => {});

    // §8.2 "Assassin Instant Kill Mid-Phase": the corpse must not keep voting,
    // nobody may keep voting FOR the corpse, and their pending action is void.
    const votes = { ...(this._run(g).pollVotes ?? {}) };
    let changed = false;
    for (const [voter, target2] of Object.entries(votes)) {
      if (voter === targetId || String(target2) === String(targetId)) {
        delete votes[voter];
        changed = true;
      }
    }
    if (changed) this._patchRun(guildId, { pollVotes: votes });
    // The victim is a dead candidate now: refresh the live ballot either way.
    await this._refreshHangingTally(guildId);
    this.store.deleteActionsByActor?.(gameId, night, targetId);

    const win = checkWin(
      this._players(guildId).map((p) => ({ id: p.userId, role: String(p.role).split(':')[0], alive: p.alive })),
      { night, deaths: [{ id: targetId, role: String(target?.role ?? '').split(':')[0], cause: 'assassinate' }], tannerMode: g.settings.config?.tannerMode ?? 'instant', tannerRolls: g.settings.flags?.tannerRolls ?? {} },
    );
    if (win.over) await this._endGame(guildId, win);
    return { ok: true, content: `You assassinated <@${targetId}>. You are now a Villager.` };
  }

  /** §4.1 Shadow Wolf eclipse — day-only, once per game: wolves' votes double. */
  async eclipse({ guildId, actorId }) {
    const res = await this.submit({ guildId, actorId, ability: 'eclipse', targets: [] });
    if (!res.ok) return res;

    // §5.1: the switch must actually reach the live ballot — weights + anonymity.
    const alive = this._alive(guildId).map((p) => p.userId);
    const wolvesSet = new Set(
      this._players(guildId)
        .filter((p) => isPackKiller(String(p.role).split(':')[0]))
        .map((p) => p.userId),
    );
    const mayorId = this._players(guildId).find((p) => String(p.role).split(':')[0] === 'mayor')?.userId ?? null;
    const eclipsed = applyEclipse(
      buildHangingPoll(alive, { eclipseActive: true, mayorId, wolvesSet }),
    );
    this._patchRun(guildId, { eclipseActive: true, pollWeights: eclipsed.weights });
    // The ballot is now anonymous with doubled wolf votes: re-render it in place.
    await this._refreshHangingTally(guildId);
    return { ok: true, content: 'Eclipse invoked: the ballot is now anonymous and every living Wolf counts double.' };
  }

  /** Monster Hunter / Martyr dawn delivery: trail DMs + wolf-den posts + spare DMs. */
  async _deliverHunterMartyr(guildId, out) {
    const R = out?.results ?? {};
    const MAXC = 2000;
    const safeSend = async (content) => { try { await this.io.send('wolf-den', { content: String(content).slice(0, MAXC), allowedMentions: { parse: [] } }); } catch (e) { this.log?.warn?.(`[runtime] wolf-den post failed: ${e?.message ?? e}`); } };
    for (const e of R.maulFoughtOff ?? []) { await safeSend('Your target fought off the kill.'); }
    for (const f of R.infectionFailed ?? []) {
      if (f?.reason === 'hunter-resisted') {
        await safeSend('Your target fought off the infection \u2014 they cannot be turned.');
        await safeSend("The Alpha's infection charge is restored.");
      }
    }
    for (const ev of R.hunter ?? []) {
      const hunter = this._player(guildId, ev.hunterId);
      const aliveHunter = hunter && hunter.alive;
      if (ev.hound) {
        await safeSend('The Hunter has your trail. (2/2). The hounds are loose.');
        if (aliveHunter) { try { await this.io.dm(ev.hunterId, { content: 'You have their trail. (2/2). The hounds are loose.' }); } catch (e) { this.log?.warn?.(`[runtime] hunter DM failed: ${e?.message ?? e}`); } }
      } else if (ev.correct && ev.streak === 1) {
        await safeSend('The Hunter has your trail. (1/2).');
        if (aliveHunter) { try { await this.io.dm(ev.hunterId, { content: 'You have their trail. (1/2).' }); } catch (e) { this.log?.warn?.(`[runtime] hunter DM failed: ${e?.message ?? e}`); } }
      } else if (!ev.correct) {
        if (aliveHunter) { try { await this.io.dm(ev.hunterId, { content: 'The trail goes cold. (0/2).' }); } catch (e) { this.log?.warn?.(`[runtime] hunter DM failed: ${e?.message ?? e}`); } }
      }
    }
    for (const m of R.martyrSaved ?? []) {
      if (String(m.savedId) === String(m.martyrId)) continue;
      try { await this.io.dm(m.savedId, { content: 'You were spared last night \u2014 the Martyr took the killing blow meant for you.' }); } catch (e) { this.log?.warn?.(`[runtime] martyr spare DM failed: ${e?.message ?? e}`); }
    }
  }

  /** /taunt — living Monster Hunter only, day or night, unlimited, anonymous to the den. */
  async taunt({ guildId, actorId, text }) {
    const game = this._game(guildId);
    if (!game || game.phase === 'lobby' || game.phase === 'ended') return { ok: false, content: 'No active game here — the taunt has nowhere to go.' };
    const me = this._player(guildId, actorId);
    if (!me || String(me.role ?? '').split(':')[0] !== 'monster-hunter') return { ok: false, content: 'Only the Monster Hunter can taunt the wolves.' };
    if (!me.alive) return { ok: false, content: 'You are dead — the dead may not taunt.' };
    if (game.phase !== 'day' && game.phase !== 'night') return { ok: false, content: 'No active game here — the taunt has nowhere to go.' };
    let clean = String(text ?? '').replace(/<@[!&]?[0-9]+>/g, '').replace(/@everyone|@here/g, '').trim().slice(0, 2000);
    clean = stripPings(clean);
    if (!clean) return { ok: false, content: 'Your taunt cannot be empty.' };
    const content = `**The Hunter:** ${clean}`.slice(0, 2000);
    try {
      const res = await this.io.send('wolf-den', { content, allowedMentions: { parse: [] } });
      if (res === null) return { ok: false, content: 'Your taunt never reached the wolf den — the channel is unavailable.' };
    } catch (e) {
      this.log?.warn?.(`[runtime] taunt send failed: ${e?.message ?? e}`);
      return { ok: false, content: 'Your taunt never reached the wolf den — the channel is unavailable.' };
    }
    return { ok: true, content: 'Your taunt has been delivered to the wolf den.' };
  }

  /** Shared §6 rumor eligibility: player/game checks + §3.1 board limits. */
  _rumorEligibility(guildId, actorId) {
    const me = this._player(guildId, actorId);
    if (!me) return { ok: false, content: "You are not in this game — only this round's players may act." };
    // §3.1 rumor board + §6: the admin's limits are what the player is held to.
    const game = this._requireGame(guildId);
    const cfg = game.settings.rumorCfg ?? {};
    const sentToday = this._run(game).rumorsBy?.[actorId] ?? 0;
    const check = canSendRumor(
      {
        alive: me.alive,
        isSilenced: Boolean(me.silencedUntil),
        rumorsSentToday: sentToday,
      },
      { ...cfg, phase: game.phase },
    );
    if (!check.ok) return { ok: false, content: rumorRejectionText(check.reason) };
    const maxPerDay = cfg.maxPerDay ?? 1;
    return { ok: true, remaining: Math.max(0, Number(maxPerDay) - Number(sentToday)), maxPerDay };
  }

  /** §6 rumor preview — eligibility + remaining quota, without posting. */
  rumorPreview({ guildId, actorId, text } = {}) {
    const check = this._rumorEligibility(guildId, actorId);
    if (!check.ok) return { ok: false, content: check.content };
    return { ok: true, remaining: check.remaining, maxPerDay: check.maxPerDay };
  }

  /** §6 rumor — public post, pings stripped, author audited to admins only. */
  async rumor({ guildId, actorId, text }) {
    const eligibility = this._rumorEligibility(guildId, actorId);
    if (!eligibility.ok) return { ok: false, content: eligibility.content };
    const clean = sanitizePlayerText(text, 500);
    const posted = await this._safeSend('village-square', {
      content: `_A rumor spreads through the village…_\n>>> ${clean}`,
      allowedMentions: { parse: [] },
    });
    if (!posted) {
      // No post, no consumed quota: the player can try again once the channel
      // is readable. There is no admin-audit channel (never provisioned), so
      // no audit line is pretended either.
      return { ok: false, content: 'Your whisper never reached the square — the village channel is unavailable. Your daily rumor was not used.' };
    }
    // §3.1 rumor.maxPerDay: canSendRumor reads `rumorsSentToday`, so the day's
    // count has to be written here. Nothing used to increment it, which made
    // the advertised per-day cap a no-op (probe: three rumors in one day).
    const previous = this._run(this._game(guildId)).rumorsBy ?? {};
    this._patchRun(guildId, { rumorsBy: { ...previous, [actorId]: (previous[actorId] ?? 0) + 1 } });
    this.log?.info?.(`[rumor] guild=${guildId} author=${actorId}`);
    return { ok: true, content: 'Rumor posted anonymously.' };
  }

  /** §6 last words — dead players, once. */
  async lastwords({ guildId, actorId, text }) {
    const me = this._player(guildId, actorId);
    if (!me) return { ok: false, content: "You are not in this game — only this round's players may act." };
    // §6: "Players can set/edit their death message anytime while @Alive."
    // The old gate was inverted — it refused the living and accepted the dead,
    // so nothing was ever recorded by the time the announcement posted.
    if (!me.alive) return { ok: false, content: 'You are already dead — last words must be recorded while you are alive. You can still talk in #graveyard.' };
    const clean = String(text ?? '').trim();
    if (!clean) return { ok: false, content: 'Last words cannot be empty.' };
    try {
      setLastWords(actorId, clean);
      // Persist too: the in-memory map dies on restart/deploy, and a will
      // written before a restart must still be read at death.
      const prevWords = this._game(guildId)?.settings?.lastWordsBy ?? {};
      this.store.updateSettings(this.gameIdFor(guildId), {
        lastWordsBy: { ...prevWords, [String(actorId)]: clean },
      });
    } catch (err) {
      return { ok: false, content: sanitizeEcho(String(err?.message ?? err), 160) || 'Last words could not be saved.' };
    }
    return {
      ok: true,
      content: `Your last words are recorded (${clean.length}/${MAX_LAST_WORDS}). They will be read when you die, unless a Forger Wolf replaces them.`,
    };
  }

  /** §3.1 /config set — one validated board field at a time. */
  async setSetting({ guildId, key, value }) {
    const game = this._game(guildId);
    if (!game) return { ok: false, content: 'No game yet — run `/game create` first.' };
    const board = validateSettings(game.settings.board ?? {});
    const map = {
      theme: (b, v) => ({ ...b, ai: { ...b.ai, theme: v } }),
      tone: (b, v) => ({ ...b, ai: { ...b.ai, tone: String(v) } }),
      morningStartET: (b, v) => ({ ...b, schedule: { ...b.schedule, morningStart: v } }),
      nightStartET: (b, v) => ({ ...b, schedule: { ...b.schedule, nightStart: v } }),
      dawnLockoutMin: (b, v) => ({ ...b, schedule: { ...b.schedule, dawnLockoutMinutes: Number(v) } }),
      reminderPing: (b, v) => ({ ...b, schedule: { ...b.schedule, phaseLockReminder: truthy(v) } }),
      timezone: (b, v) => ({ ...b, schedule: { ...b.schedule, timezone: String(v) } }),
      voteMode: (b, v) => ({ ...b, voting: { ...b.voting, mode: String(v) === 'anon' ? 'anon' : 'public' } }),
      tieMode: (b, v) => ({ ...b, voting: { ...b.voting, tie: String(v) } }),
      rumorEnabled: (b, v) => ({ ...b, rumor: { ...b.rumor, enabled: truthy(v) } }),
      maxRumorsPerDay: (b, v) => ({ ...b, rumor: { ...b.rumor, maxPerDay: Number(v) } }),
      rumorPhases: (b, v) => ({ ...b, rumor: { ...b.rumor, allowedPhases: String(v) } }),
      silencerBlocksRumor: (b, v) => ({ ...b, rumor: { ...b.rumor, silencerBlocks: truthy(v) } }),
      aiEnabled: (b, v) => ({ ...b, ai: { ...b.ai, enabled: truthy(v) } }),
      drunkAwakenNight: (b, v) => ({ ...b, roleTweaks: { ...b.roleTweaks, drunkAwakenNight: Number(v) } }),
      tannerMode: (b, v) => ({ ...b, roleTweaks: { ...b.roleTweaks, tannerMode: String(v) } }),
      doctorRepeat: (b, v) => ({ ...b, roleTweaks: { ...b.roleTweaks, doctorRepeat: truthy(v) } }),
      trapperCharges: (b, v) => ({ ...b, roleTweaks: { ...b.roleTweaks, trapperCharges: Number(v) } }),
      collaboratorDenAccess: (b, v) => ({ ...b, roleTweaks: { ...b.roleTweaks, collaboratorDenAccess: truthy(v) } }),
      alphaMasonRevoke: (b, v) => ({ ...b, roleTweaks: { ...b.roleTweaks, alphaMasonRevoke: truthy(v) } }),
      forgerMode: (b, v) => ({ ...b, roleTweaks: { ...b.roleTweaks, forgerMode: String(v) } }),
    };
    const truthy = (v) => v === true || /^(true|on|yes|1)$/i.test(String(v));
    const apply = map[key];
    if (!apply) return { ok: false, content: `Unknown setting \`${key}\`. Try theme, tone, morningStartET, nightStartET, dawnLockoutMin or timezone.` };
    let next;
    try {
      next = validateSettings(apply(board, value));
    } catch (err) {
      return { ok: false, content: `That setting was rejected: ${String(err?.message ?? err).slice(0, 300)}` };
    }
    const sched = scheduleFromBoard(next);
    this.store.updateSettings(this.gameIdFor(guildId), {
      ...sched,
      board: next,
      theme: next.ai.theme,
      config: engineConfigFromBoard(next),
      ...runtimeFromBoard(next),
    });
    this.onSchedule?.(guildId); // re-arm if the schedule moved
    return { ok: true, content: `\`${key}\` set to \`${value}\`.` };
  }

  async myrole({ guildId, userId }) {
    const game = this._game(guildId);
    if (!game) return { ok: false, content: 'No game here yet — an admin must run /game create.' };
    const me = this._player(guildId, userId);
    if (!me?.role) return { ok: false, content: 'You have no role yet (the game has not started).' };
    const rolesByUser = this._rolesByUserId(guildId);
    const content = this._roleCard(me.role, rolesByUser, game.settings, this.clock(), userId) + (me.alive ? '' : '\n\n_You are dead._');

    // TASK U1: attach the click-to-target action panel for this role. The card
    // text is untouched; the panel rides alongside it as payload components.
    // Only living players in a day/night phase get a live (or disabled) panel.
    let panel = null;
    if (me.alive && (game.phase === 'day' || game.phase === 'night')) {
      const roleId = String(me.role).split(':')[0];
      const available = (this.abilitiesFor(guildId, userId) ?? []).map((a) => a.name);
      let ability = abilityForRole(roleId);
      if (ability && !available.includes(ability) && available.length) ability = available[0];
      if (!ability && available.length) ability = available[0];
      const disabledReason = (!available.length && ability)
        ? (this.abilityRefusal(guildId, userId, ability) ?? 'Not available right now.')
        : null;
      const alternates = available.filter((n) => n !== ability);
      const players = this._players(guildId).filter((p) => allowsSelfTarget(ability) || String(p.userId) !== String(userId));
      const names = typeof this.io?.displayNames === 'function'
        ? await this.io.displayNames(players.map((p) => p.userId))
        : {};
      const night = this._run(game).night ?? 1;
      const pending = ability
        ? this.store.getAction?.(this.gameIdFor(guildId), night, ability, userId) ?? null
        : null;
      const spec = ability ? ABILITIES[ability] : null;
      const flags = game.settings.flags ?? {};
      let chargesUsed = ability ? (flags.counts?.[`${ability}:${userId}`] ?? 0) : 0;
      let limit = spec
        ? (spec.oncePerGame ? 1 : spec.maxPerGame ?? (spec.configKey ? Number(game.settings.config?.[spec.configKey] ?? 1) : null))
        : null;
      if (ability === 'witch') { limit = 1; chargesUsed = flags.witchUsed?.[String(userId)] ? 1 : 0; }
      const maxTargets = ability === 'maul' && flags.cubBonusArmed ? 2 : 1;
      panel = buildActionPanel({
        roleId,
        ability,
        players,
        names,
        pending,
        phase: game.phase,
        chargesUsed,
        limit,
        alternates,
        maxTargets,
        disabledReason,
      });
    }

    return { ok: true, content, panel };
  }

  async help({ roleId = null }) {
    const card = getHelp(roleId ?? undefined, this._gameSettingsForHelp());
    // getHelp() returns a STRUCTURED card ({title, alignment, win, syntax,
    // edgeNotes}); reading `.content` meant /help always answered "No
    // compendium entry found." (round-6 D1).
    const text = typeof card === 'string' ? card : formatHelpCard(card);
    return { ok: true, content: text || 'No compendium entry found.' };
  }

  _gameSettingsForHelp() {
    const game = this._currentGameAnyPhase();
    return game?.settings?.board ?? {};
  }

  /** §8.3 member left the server → auto modkill + win re-check. */
  async memberLeft({ guildId, userId }) {
    const game = this._game(guildId);
    if (!game || game.phase === 'lobby' || game.phase === 'ended') return { ok: false };
    const me = this._player(guildId, userId);
    if (!me) return { ok: false };
    const gameId = this.gameIdFor(guildId);
    const plan = modKillPlan(userId, this._players(guildId).map((p) => p.userId), this._displayNames(this._rolesByUserId(guildId)));
    this.store.setAlive(gameId, userId, false);
    this.store.removePlayer(gameId, userId);
    this._patchRun(guildId, {
      pollVotes: Object.fromEntries(Object.entries(this._run(game).pollVotes ?? {}).filter(([v, t]) => v !== userId && t !== userId)),
    });
    await this._refreshHangingTally(guildId);
    await this._safeSend('village-square', {
      content: `**<@${userId}> left the village.** Their role was **${ROLE_LABEL(String(me.role).split(':')[0])}**.`,
    });
    void plan;
    const win = checkWin(
      this._players(guildId).map((p) => ({ id: p.userId, role: String(p.role).split(':')[0], alive: p.alive })),
      { night: this._run(game).night ?? 0, deaths: [], tannerMode: game.settings.config?.tannerMode ?? 'instant', tannerRolls: game.settings.flags?.tannerRolls ?? {} },
    );
    if (win.over) await this._endGame(guildId, win);
    return { ok: true };
  }

  /** §2.1 step 4 — /game cancel or game end: reveal, clean up, stop timers. */
  async _endGame(guildId, win, opts = {}) {
    this._inFlight ??= new Map();
    const key = `end:${guildId}`;
    if (this._inFlight.has(key)) return { ok: false, content: 'The game is already ending.' };
    this._inFlight.set(key, true);
    try {
      return await this._endGameBody(guildId, win, opts);
    } finally {
      this._inFlight.delete(key);
    }
  }

  async _endGameBody(guildId, win, { fallbackChannelId = null } = {}) {
    const game = this._game(guildId);
    if (!game) return { ok: false, content: 'No game in this server.' };
    const gameId = this.gameIdFor(guildId);
    const wasStarted = game.phase !== 'lobby';
    // Fence the transition BEFORE any awaited announce/narration so the
    // scheduler and resolvers refuse while posts are still in flight.
    this.store.clearTimer(gameId);
    this.store.markPhase(gameId, 'ended');
    // Every post here is an announcement, not a state change. A lobby cancel has
    // no village-square yet, so a failed send must never abort the cleanup that
    // follows it (that used to leave the game stuck in place).
    const announce = async (payload) => {
      const targets = ['village-square', ...(fallbackChannelId ? [fallbackChannelId] : [])];
      for (const target of targets) {
        try {
          const id = await this.io.send(target, payload);
          if (id) return id;
        } catch (err) {
          this.log?.warn?.(`[runtime] announcement to ${target} failed: ${err?.message ?? err}`);
        }
      }
      return null;
    };
    const players = this._players(guildId);
    const plan = cancelGamePlan(gameId, players.map((p) => p.userId), this._displayNames(this._rolesByUserId(guildId)));

    if (win) {
      const banner = {
        village: '**The Village wins.** All wolves are dead.',
        wolves: '**The Wolves win.** The village has fallen.',
        white: '**The Traitor Wolf wins alone.**',
        tanner: '**The Insurance Fraudster wins.** They got exactly what they wanted.',
        draw: '**The game ends in a draw.**',
      }[win.winner] ?? `**Game over** (${win.winner}).`;
      await announce({ content: `${banner}\n\n${win.reason ?? ''}` });
    }

    // A lobby has no roles to reveal: skip the "**Final roles** / Unknown"
    // post entirely (cancel in lobby must not claim roles were dealt).
    if (wasStarted) {
      const reveal = plan.reveal.map((r) => `${this._mention(r.userId)} — **${r.role}**`).join('\n');
      const revealId = await announce({ content: `**Final roles**\n${reveal}` });
      if (revealId) await this._pinSlot(guildId, 'story', revealId);
    }
    await this._unpinSlot(guildId, 'poll');
    await this._unpinSlot(guildId, 'roles');
    await this._unpinSlot(guildId, 'pack', 'wolf-den');

    // Closing epilogue for a game that actually ended by a win (never for
    // /game cancel or a lobby cancel). Silent post: it never pings and does not
    // take the pin, which stays on the Final roles reveal.
    const knownWinner =
      Boolean(win) && ['village', 'wolves', 'white', 'tanner', 'draw'].includes(win.winner);
    if (knownWinner && wasStarted) {
      const nights = this._run(game)?.night ?? 0;
      let names = {};
      if (typeof this.io?.displayNames === 'function') {
        try {
          names = (await this.io.displayNames(players.map((p) => p.userId))) ?? {};
        } catch {
          names = {};
        }
      }
      const aliveById = Object.fromEntries(players.map((p) => [p.userId, Boolean(p.alive)]));
      const roster = plan.reveal.map((r) => ({
        name:
          names[r.userId] ??
          (isPhantomId(r.userId)
            ? `Phantom ${String(r.userId).slice(PHANTOM_PREFIX.length)}`
            : 'Unknown player'),
        role: r.role,
        alive: Boolean(aliveById[r.userId]),
      }));
      const outcome = win.winner;
      const epilogue = await this._narrate(
        { kind: 'game-end', outcome, nights, roster },
        guildId,
      ).catch(() => '');
      await announce({
        content: withNarration('**Epilogue**', epilogue),
        allowedMentions: { parse: [] },
      });
    }

    // #village-square stays open after the game: the role reveal must stay
    // readable and the server gets post-game discussion ("intermission"). An
    // admin closes it with /close; the next start reuses it if it is still there.
    for (const ch of plan.deleteChannels.filter((c) => c !== 'village-square')) {
      await this.io.deleteChannel(ch).catch?.(() => {});
    }
    if (wasStarted) {
      try {
        await this.io.openVillage?.();
      } catch (err) {
        this.log?.warn?.(`[runtime] could not open #village-square for intermission: ${err?.message ?? err}`);
      }
      await announce({
        content: '\n\n**Intermission** — the game is over. #village-square is open to everyone for post-game discussion until an admin runs `/close`.',
      });
    }
    for (const s of plan.stripRoles) {
      for (const roleName of s.remove) await this.io.removeRole(s.userId, roleName).catch?.(() => {});
    }
    // Phase/timer were fenced at the top of _endGameBody.
    // §6: last words never outlive their game (also covers /game cancel).
    for (const p of players) clearLastWords(p.userId);
    this.store.deleteGame(gameId);
    this.onSchedule?.(guildId);
    return { ok: true, content: win ? `Game over: ${win.winner}.` : 'Game cancelled.' };
  }

  /**
   * /close — admin: remove the leftover #village-square after intermission.
   * Refused while a game is still running (cancel or finish it first).
   */
  async closeVillage({ guildId }) {
    if (this._game(guildId)) {
      return { ok: false, content: 'A game is still running — finish it or `/game cancel` before closing #village-square.' };
    }
    let gone = false;
    try {
      gone = await this.io.deleteChannel?.('village-square');
    } catch (err) {
      return { ok: false, content: `Could not close #village-square: ${err?.message ?? err}` };
    }
    if (gone !== true) {
      return { ok: false, content: 'Nothing to close: #village-square is not there (or Discord refused to delete it).' };
    }
    return { ok: true, content: 'Closed #village-square. The next `/game start` creates a fresh one.' };
  }

  async cancel(opts = {}) {
    return this._once('cancel:' + opts.guildId, () => this._cancel(opts));
  }

  async _cancel({ guildId, channelId = null }) {
    const game = this._game(guildId);
    if (!game) return { ok: false, content: 'There is no game to cancel.' };
    const phase = game.phase;
    const res = await this._endGame(guildId, null, { fallbackChannelId: channelId });
    if (!res?.ok) return res ?? { ok: false, content: 'The game is already ending.' };
    return {
      ok: true,
      content: phase === 'lobby'
        ? 'Lobby cancelled. No channels had been created yet.'
        : 'Game cancelled, channels cleaned up and roles revealed.',
    };
  }
}
