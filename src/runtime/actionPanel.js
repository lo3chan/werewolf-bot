// src/runtime/actionPanel.js — click-to-target action panel for every ability.
//
// Pure payload builder: no Discord objects, no state. The router translates the
// returned { content, select?, buttons? } into an ephemeral interaction reply,
// and `act:*` / `actgo:*` / `actmode:*` component ids back into manager.submit.
// The typed `player:<name>` commands remain first-class (DM fallback, overflow).

import { getRole, canAlphaInfectTarget } from '../engine/roles.js';
import { KILL_NO_ONE_ID, KILL_NO_ONE_LABEL } from '../discord/polls.js';

/** ability -> panel control kind. Must cover every key in game.js ABILITIES. */
export const ABILITY_PANEL = Object.freeze({
  maul: 'target',
  infect: 'target',
  frame: 'target',
  sniff: 'target',
  haunt: 'target',
  silence: 'target',
  forge: 'target',
  eclipse: 'confirm',
  betray: 'target',
  inspect: 'target',
  investigate: 'targets3',
  heal: 'target',
  witch: 'witch',
  trap: 'confirm',
  revive: 'target',
  assassinate: 'target',
  douse: 'target',
  predict: 'target',
  martyr: 'confirm',
});

export const PANEL_KINDS = Object.freeze(['target', 'targets3', 'witch', 'confirm', 'none']);

/**
 * Abilities whose caller may name themselves as a target: Trapper arms on
 * themselves; Detective may include themselves among the three names.
 */
export function allowsSelfTarget(ability) {
  return ability === 'trap' || ability === 'investigate';
}

/** The role's primary clickable ability (null for passive roles). */
const ROLE_ABILITY = Object.freeze({
  wolf: 'maul',
  'wolf-cub': 'maul',
  'alpha-wolf': 'infect',
  'wolf-shaman': 'frame',
  'wolf-seer': 'sniff',
  'nightmare-wolf': 'haunt',
  'silencer-wolf': 'silence',
  'forger-wolf': 'forge',
  'shadow-wolf': 'eclipse',
  'white-werewolf': 'betray',
  seer: 'inspect',
  detective: 'investigate',
  doctor: 'heal',
  jesus: 'heal',
  witch: 'witch',
  trapper: 'trap',
  shaman: 'revive',
  assassin: 'assassinate',
  arsonist: 'douse',
  'monster-hunter': 'predict',
  martyr: 'martyr',
});

export function abilityForRole(roleId) {
  const base = String(roleId ?? '').split(':')[0].trim().toLowerCase();
  return ROLE_ABILITY[base] ?? null;
}

/**
 * Parse a component customId. Returns { ability, mode } or null.
 *   act:<ability>              target select (or the "Change it" reopen button)
 *   actgo:<ability>            confirm button (trap, eclipse)
 *   actmode:<ability>:<ward|curse>  witch mode button
 */
export function parseActionComponent(customId) {
  const id = String(customId ?? '');
  let m = /^act:([a-z][a-z-]*)$/.exec(id);
  if (m) return { ability: m[1], mode: null };
  m = /^actgo:([a-z][a-z-]*)$/.exec(id);
  if (m) return { ability: m[1], mode: null };
  m = /^actmode:([a-z][a-z-]*):(ward|curse)$/.exec(id);
  if (m) return { ability: m[1], mode: m[2] };
  return null;
}

const ABILITY_VERB = Object.freeze({
  maul: 'Vote to maul one living player.',
  infect: 'Choose who the pack infects tonight.',
  frame: 'Choose who will read as a wolf tonight.',
  sniff: 'Choose who to sniff for wolf scent (answer arrives at dawn).',
  haunt: 'Choose who to haunt so their action fails tonight.',
  silence: 'Choose who cannot speak tomorrow.',
  forge: 'Choose whose role reveal you will rewrite if they die.',
  eclipse: 'Confirm to make the wolves\' votes count double today.',
  betray: 'Choose the wolf to strike (once per game, from Night 2).',
  inspect: 'Choose who to inspect (the answer arrives privately at dawn).',
  investigate: 'Pick exactly three living players to investigate.',
  heal: 'Choose who to guard tonight.',
  witch: 'Ward a player for free (move it any night) or spend your one charge on a curse, then pick the target.',
  trap: 'Arm your trap on yourself for tonight.',
  revive: 'Choose a dead player to bring back at the next morning.',
  assassinate: 'Choose your assassination target.',
  douse: 'Choose who to douse with fuel tonight.',
  predict: 'Predict who the pack will maul tonight.',
  martyr: 'Take the killing blow meant for someone else tonight (once per game).',
});

const CONFIRM_LABEL = Object.freeze({
  trap: 'Arm the trap',
  eclipse: 'Trigger the eclipse',
  martyr: 'Take the blow',
});

// Short labels for the "switch ability" buttons when a role owns more than one
// power at once (pack roles: maul + their special).
const ABILITY_SWITCH_LABEL = Object.freeze({
  maul: 'Maul with the pack',
  infect: 'Infect tonight\'s victim',
  frame: 'Frame a player',
  sniff: 'Sniff a player',
  haunt: 'Haunt a player',
  silence: 'Silence a player',
  forge: 'Forge a reveal',
  eclipse: 'Trigger the eclipse',
  betray: 'Betray a wolf',
  inspect: 'Inspect a player',
  investigate: 'Investigate three',
  heal: 'Heal a player',
  witch: 'Ward or curse',
  trap: 'Arm the trap',
  revive: 'Revive the dead',
  assassinate: 'Assassinate',
  douse: 'Douse a player',
  predict: 'Predict the maul target',
  martyr: 'Take the blow',
});

function candidateList(players, ability) {
  const list = (players ?? []).map((p) => {
    if (typeof p === 'string') return { userId: p, alive: true, role: null };
    return {
      userId: p?.userId ?? p?.id ?? null,
      alive: p?.alive !== false && p?.alive !== 0,
      role: p?.role ? String(p.role).split(':')[0] : null,
    };
  }).filter((p) => p.userId);
  // Dead players are never options — except /revive, whose target is a corpse.
  const usable = ability === 'revive' ? list.filter((p) => !p.alive) : list.filter((p) => p.alive);
  // The Alpha's infection turns a non-wolf or a Collaborator; other wolf-team
  // players are not valid targets. Role is only present when callers pass store
  // player rows; plain-id panel tests keep the full list and submit() remains
  // the authoritative guard.
  if (ability === 'infect') return usable.filter((p) => !p.role || canAlphaInfectTarget(p.role));
  return usable;
}

function pendingIds(pending) {
  if (!pending) return [];
  if (Array.isArray(pending)) {
    return pending.map((t) => (typeof t === 'string' ? t : t?.userId ?? t?.id)).filter(Boolean);
  }
  const payload = pending.payload ?? {};
  const ids = pending.targets ?? payload.targets ?? pending.targetIds;
  if (Array.isArray(ids) && ids.length) return ids.filter(Boolean);
  if (pending.targetId) return [pending.targetId];
  if (payload.targetId) return [payload.targetId];
  return [];
}

function pendingMode(pending) {
  if (!pending || Array.isArray(pending)) return null;
  return pending.mode ?? pending.payload?.mode ?? null;
}

function pendingSummary(pending, names) {
  const ids = pendingIds(pending);
  const mode = pendingMode(pending);
  if (!ids.length && !mode) return null;
  const who = ids.map((id) => (String(id) === KILL_NO_ONE_ID ? KILL_NO_ONE_LABEL : (names?.[id] ?? `<@${id}>`))).join(', ');
  if (mode && who) return `${mode}: ${who}`;
  return mode || who;
}

function optionLabel(id, names) {
  const name = names?.[id];
  return String(name || `Player ${String(id).slice(-4)}`).slice(0, 100);
}

/**
 * Build one role's action panel.
 *   players  array of { userId, alive } (or plain ids, assumed alive)
 *   names    { userId: displayName }
 *   pending  store action row ({ targetId, payload: { targets, mode } }) or null
 *   limit    per-game uses (1 for oncePerGame, configKey, maxPerGame); null = none
 */
export function buildActionPanel({
  roleId,
  ability,
  players = [],
  names = {},
  pending = null,
  phase = null,
  chargesUsed = 0,
  limit = null,
  mode = null,
  alternates = [],
  maxTargets = 1,
  disabledReason = null,
} = {}) {
  const baseRole = String(roleId ?? 'passive').split(':')[0];
  const roleName = getRole(baseRole)?.name ?? baseRole;
  const kind = ability ? (ABILITY_PANEL[ability] ?? 'none') : 'none';
  // Buttons that switch the same ephemeral panel to another power this role
  // can use right now (only ever names the caller's own abilities).
  const altButtons = (Array.isArray(alternates) ? alternates : [])
    .filter((a) => a && a !== ability && ABILITY_PANEL[a])
    .slice(0, 4)
    .map((a) => ({
      customId: `act:${a}`,
      label: ABILITY_SWITCH_LABEL[a] ?? 'Switch power',
      style: 'Secondary',
    }));
  const withAlts = (buttons = []) => [...buttons, ...altButtons].slice(0, 5);

  const lines = [];
  if (!ability || kind === 'none') {
    lines.push(`**Action panel — ${roleName}**`);
    lines.push('You have no special action to take (passive role). Your move: make your case in the daily ballot.');
    lines.push('Current choice: nothing chosen yet.');
    if (altButtons.length) return { content: lines.join('\n').slice(0, 2000), buttons: altButtons };
    return { content: lines.join('\n').slice(0, 2000) };
  }

  lines.push(`**Action panel — ${roleName}**`);
  lines.push(`Ability: **${ABILITY_SWITCH_LABEL[ability] ?? 'Your power'}** — ${ABILITY_VERB[ability] ?? 'Choose your target below.'}`);
  if (phase) lines.push(`Phase: **${phase}**`);
  lines.push(`Current choice: ${pendingSummary(pending, names) ?? 'nothing chosen yet'}.`);

  if (limit != null) {
    const used = Number(chargesUsed) || 0;
    const total = Number(limit);
    const remaining = Math.max(0, total - used);
    lines.push(`Charges: **${remaining} left** (${used}/${total} used).`);
  }
  if (disabledReason) {
    lines.push(`Not available right now: ${disabledReason}`);
    return { content: lines.join('\n').slice(0, 2000) };
  }
  if (ability === 'forge') {
    lines.push('Forged role name: the target menu does not submit — use `/act ability:forge target:<player> text:<role>` to send the forge.');
  }

  const candidates = candidateList(players, ability);
  const pendingSet = new Set(pendingIds(pending));
  const cap = 25;
  if (candidates.length > cap) {
    lines.push('More than 25 players are eligible — the menu shows the first 25; use `player:<name>` for anyone else.');
  }

  const selectOptions = (valFn) => candidates.slice(0, cap).map((p) => ({
    label: optionLabel(p.userId, names),
    value: valFn(p.userId),
    default: pendingSet.has(p.userId),
  }));

  if (kind === 'confirm') {
    return {
      content: lines.join('\n').slice(0, 2000),
      buttons: withAlts([
        { customId: `actgo:${ability}`, label: CONFIRM_LABEL[ability] ?? 'Confirm', style: 'Danger' },
      ]),
    };
  }

  if (kind === 'targets3') {
    if (candidates.length < 3) {
      lines.push('Not enough eligible players for a three-player reading yet — use `player:<name>` if needed.');
      const out = { content: lines.join('\n').slice(0, 2000) };
      if (altButtons.length) out.buttons = altButtons;
      return out;
    }
    const out = {
      content: lines.join('\n').slice(0, 2000),
      select: {
        customId: `act:${ability}`,
        placeholder: 'Pick exactly three living players',
        minValues: 3,
        maxValues: 3,
        options: selectOptions((id) => String(id)),
      },
    };
    if (altButtons.length) out.buttons = altButtons;
    return out;
  }

  if (kind === 'witch') {
    let activeMode = mode ?? pendingMode(pending) ?? 'ward';
    if (activeMode === 'save') activeMode = 'ward';
    if (activeMode === 'kill') activeMode = 'curse';
    if (activeMode !== 'ward' && activeMode !== 'curse') activeMode = 'ward';
    lines.push('One charge per game: placing or moving a ward is free; a triggered ward or a curse spends it. A curse cannot be blocked and hides the victim role publicly.');
    const buttons = withAlts([
      {
        customId: 'actmode:witch:ward',
        label: 'Place / move ward',
        style: activeMode === 'ward' ? 'Success' : 'Secondary',
      },
      {
        customId: 'actmode:witch:curse',
        label: 'Cast curse (spends charge)',
        style: activeMode === 'curse' ? 'Danger' : 'Secondary',
      },
    ]);
    if (!candidates.length) {
      lines.push('No eligible target yet — use `player:<name>` if needed.');
      return { content: lines.join('\n').slice(0, 2000), buttons };
    }
    return {
      content: lines.join('\n').slice(0, 2000),
      buttons,
      select: {
        customId: 'act:witch',
        placeholder: activeMode === 'curse' ? 'Target to curse' : 'Target to ward',
        minValues: 1,
        maxValues: 1,
        options: selectOptions((id) => `${activeMode}:${id}`),
      },
    };
  }

  if (kind === 'target') {
    if (!candidates.length) {
      lines.push('No eligible target right now — use `player:<name>` if needed.');
      const out = { content: lines.join('\n').slice(0, 2000) };
      if (altButtons.length) out.buttons = altButtons;
      return out;
    }
    const rawMax = Number(maxTargets);
    const requestedMax = Number.isFinite(rawMax) ? Math.trunc(rawMax) : 1;
    const maxT = Math.max(1, Math.min(requestedMax, candidates.length, 25));
    if (maxT > 1) lines.push(`Pick up to **${maxT} targets** (the menu allows ${maxT} selections).`);
    const out = {
      content: lines.join('\n').slice(0, 2000),
      select: {
        customId: `act:${ability}`,
        placeholder: ability === 'revive'
          ? 'Pick a dead player to revive'
          : (maxT > 1 ? `Pick a target (up to ${maxT})` : 'Pick a target'),
        minValues: 1,
        maxValues: maxT,
        options: selectOptions((id) => String(id)),
      },
    };
    const targetButtons = ability === 'maul'
      ? [...altButtons, { customId: 'actgo:maul', label: 'Kill no one', style: 'Success', newRow: true }]
      : altButtons;
    if (targetButtons.length) out.buttons = targetButtons;
    return out;
  }

  return { content: lines.join('\n').slice(0, 2000) };
}
