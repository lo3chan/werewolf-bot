// src/runtime/actionPanel.js — click-to-target action panel for every ability.
//
// Pure payload builder: no Discord objects, no state. The router translates the
// returned { content, select?, buttons? } into an ephemeral interaction reply,
// and `act:*` / `actgo:*` / `actmode:*` / `actpage:*` component ids back into manager.submit.
// The panel is the only input path: selects are built from the candidate
// list (so they work in DMs too), long lists paginate with Previous/Next
// buttons, and the Forger's role name comes from a modal.

import { getRole, canAlphaInfectTarget, FRAME_CLEAR_ID } from '../engine/roles.js';
import { KILL_NO_ONE_ID, KILL_NO_ONE_LABEL } from '../discord/polls.js';
import { sanitizeEcho } from '../social/safetext.js';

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
 *   actpage:<ability>:<ward|curse|->:<n>  pagination button (page n)
 *   actclear:<ability>       "Remove frame" button (sticky frame clear)
 */
export function parseActionComponent(customId) {
  const id = String(customId ?? '');
  let m = /^act:([a-z][a-z-]*)$/.exec(id);
  if (m) return { ability: m[1], mode: null };
  m = /^actgo:([a-z][a-z-]*)$/.exec(id);
  if (m) return { ability: m[1], mode: null };
  m = /^actmode:([a-z][a-z-]*):(ward|curse)$/.exec(id);
  if (m) return { ability: m[1], mode: m[2] };
  m = /^actadd:([a-z][a-z-]*)$/.exec(id);
  if (m) return { ability: m[1], mode: null };
  m = /^actdone:([a-z][a-z-]*)$/.exec(id);
  if (m) return { ability: m[1], mode: null };
  m = /^actpage:([a-z][a-z-]*):(ward|curse|-):(\d+)$/.exec(id);
  if (m) return { ability: m[1], mode: m[2] === '-' ? null : m[2], page: Number(m[3]) };
  m = /^actclear:([a-z][a-z-]*)$/.exec(id);
  if (m) return { ability: m[1], mode: 'clear', clear: true };
  return null;
}

const ABILITY_VERB = Object.freeze({
  maul: 'Vote to maul one living player.',
  infect: 'Choose who the pack infects tonight.',
  frame: 'Choose who will read as a wolf to checks.',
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
  const who = ids.map((id) => {
    if (String(id) === KILL_NO_ONE_ID) return KILL_NO_ONE_LABEL;
    if (String(id) === FRAME_CLEAR_ID) return 'Remove frame (clears at next resolution)';
    const name = names?.[id];
    if (name != null) return sanitizeEcho(String(name).replace(/\s+/g, ' '), 80);
    return /^\d{15,25}$/.test(String(id)) ? `<@${id}>` : `Player ${sanitizeEcho(id, 8)}`;
  }).join(', ');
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
  page = 0,
  selectedIds = [],
  disabledReason = null,
  stickyFrameId = null,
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

  // Pagination: a select menu holds at most 25 options, so longer candidate
  // lists are walked page by page with Previous/Next buttons. Every eligible
  // player is on some page; switching pages re-renders this panel in place.
  const PAGE_SIZE = 25;
  const witchModeForPage = (() => {
    let m = mode ?? pendingMode(pending) ?? 'ward';
    if (m === 'save') m = 'ward';
    if (m === 'kill') m = 'curse';
    return m === 'ward' || m === 'curse' ? m : 'ward';
  })();
  const rowsFor = (buttons) => {
    let rows = 0;
    let inRow = 0;
    for (const b of buttons) {
      if (b.newRow && inRow > 0) { rows += 1; inRow = 0; }
      inRow += 1;
      if (inRow === 5) { rows += 1; inRow = 0; }
    }
    return rows + (inRow > 0 ? 1 : 0);
  };
  // Drop trailing buttons (the switch-power buttons go last) rather than
  // ever exceeding the row budget: Discord allows 5 rows per message and
  // the select menu itself occupies one of them when present.
  const fitButtons = (buttons, maxRows) => {
    const out = [];
    for (const b of buttons) {
      if (rowsFor([...out, b]) > maxRows) break;
      out.push(b);
    }
    return out;
  };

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
  if (ability === 'frame') {
    if (stickyFrameId) {
      const sid = String(stickyFrameId);
      const sName = names?.[sid] != null ? sanitizeEcho(String(names[sid]).replace(/\s+/g, ' '), 80) : `<@${sid}>`;
      lines.push(`Sticky frame: **${sName}** (active now; persists until you switch or remove it).`);
      if (pending != null) {
        lines.push('Pending choice above replaces the sticky frame at the next resolution.');
      }
    } else {
      lines.push('Sticky frame: none set.');
    }
  }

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
    lines.push('Pick the target below, then enter the role they will appear as in the form that opens.');
  }

  const candidates = candidateList(players, ability);
  const pendingSet = new Set(pendingIds(pending));
  const pageCount = Math.max(1, Math.ceil(candidates.length / PAGE_SIZE));
  const requestedPage = Number.isFinite(Number(page)) ? Math.trunc(Number(page)) : 0;
  const safePage = Math.min(Math.max(requestedPage, 0), pageCount - 1);
  const pageStart = safePage * PAGE_SIZE;
  const pageCandidates = candidates.slice(pageStart, pageStart + PAGE_SIZE);
  if (candidates.length > PAGE_SIZE) {
    lines.push(`Showing players ${pageStart + 1}-${pageStart + pageCandidates.length} of ${candidates.length} (page ${safePage + 1} of ${pageCount}). Use Previous and Next to browse everyone.`);
  }
  const pageButtons = [];
  if (kind === 'target' || kind === 'targets3' || kind === 'witch') {
    const modePart = ability === 'witch' ? witchModeForPage : '-';
    if (safePage > 0) pageButtons.push({ customId: `actpage:${ability}:${modePart}:${safePage - 1}`, label: 'Previous', style: 'Secondary' });
    if (safePage < pageCount - 1) pageButtons.push({ customId: `actpage:${ability}:${modePart}:${safePage + 1}`, label: 'Next', style: 'Secondary' });
  }

  const chosen = (Array.isArray(selectedIds) ? selectedIds : []).map(String).filter(Boolean);
  const chosenSet = new Set(chosen);
  const selectOptions = (valFn, pool = pageCandidates) => pool.map((p) => ({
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
      page: safePage,
      pageCount,
    };
  }

  if (kind === 'targets3') {
    if (candidates.length < 3) {
      lines.push('Not enough eligible players for a three-player reading yet.');
      const out = { content: lines.join('\n').slice(0, 2000), page: safePage, pageCount };
      if (altButtons.length) out.buttons = altButtons;
      return out;
    }
    if (pageCount > 1) {
      // Multi-page three-pick: choose one player per selection; the router
      // remembers picks across pages and submits on the third.
      const visible = pageCandidates.filter((p) => !chosenSet.has(String(p.userId)));
      if (chosen.length) lines.push(`Selected so far: ${chosen.map((id) => optionLabel(id, names)).join(', ')} (${chosen.length}/3).`);
      lines.push('Choose three players one at a time; Previous and Next keep your picks.');
      const out = { content: lines.join('\n').slice(0, 2000), page: safePage, pageCount };
      if (visible.length) {
        out.select = {
          customId: `actadd:${ability}`,
          placeholder: `Pick player ${Math.min(3, chosen.length + 1)} of 3`,
          minValues: 1,
          maxValues: 1,
          options: selectOptions((id) => String(id), visible),
        };
      }
      const buttons = fitButtons([...pageButtons, ...altButtons], 4);
      if (buttons.length) out.buttons = buttons;
      return out;
    }
    const out = {
      content: lines.join('\n').slice(0, 2000),
      page: safePage,
      pageCount,
      select: {
        customId: `act:${ability}`,
        placeholder: 'Pick exactly three living players',
        minValues: 3,
        maxValues: 3,
        options: selectOptions((id) => String(id)),
      },
    };
    const buttons = fitButtons([...pageButtons, ...altButtons], 4);
    if (buttons.length) out.buttons = buttons;
    return out;
  }

  if (kind === 'witch') {
    const activeMode = witchModeForPage;
    lines.push('One charge per game: placing or moving a ward is free; a triggered ward or a curse spends it. A curse cannot be blocked and hides the victim role publicly.');
    const buttons = fitButtons([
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
      ...pageButtons,
      ...altButtons,
    ], 4);
    if (!candidates.length) {
      lines.push('No eligible target yet.');
      return { content: lines.join('\n').slice(0, 2000), buttons, page: safePage, pageCount };
    }
    return {
      content: lines.join('\n').slice(0, 2000),
      buttons,
      page: safePage,
      pageCount,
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
    const clearButton = ability === 'frame' && stickyFrameId
      ? [{ customId: 'actclear:frame', label: 'Remove frame', style: 'Danger' }]
      : [];
    if (!candidates.length) {
      lines.push('No eligible target right now.');
      const out = { content: lines.join('\n').slice(0, 2000), page: safePage, pageCount };
      const frameButtons = fitButtons([...clearButton, ...altButtons], 5);
      if (frameButtons.length) out.buttons = frameButtons;
      return out;
    }
    const rawMax = Number(maxTargets);
    const requestedMax = Number.isFinite(rawMax) ? Math.trunc(rawMax) : 1;
    if (pageCount > 1 && requestedMax > 1) {
      // Multi-page two-target pick: choose one per selection and confirm, or
      // let the second pick auto-submit. Picks survive Previous/Next.
      const visible = pageCandidates.filter((p) => !chosenSet.has(String(p.userId)));
      if (chosen.length) lines.push(`Selected so far: ${chosen.map((id) => optionLabel(id, names)).join(', ')} (${chosen.length}/${requestedMax}).`);
      lines.push(`Pick up to ${requestedMax} targets one at a time; Previous and Next keep your picks.`);
      const out = { content: lines.join('\n').slice(0, 2000), page: safePage, pageCount };
      if (visible.length) {
        out.select = {
          customId: `actadd:${ability}`,
          placeholder: `Pick target ${Math.min(requestedMax, chosen.length + 1)} of up to ${requestedMax}`,
          minValues: 1,
          maxValues: 1,
          options: selectOptions((id) => String(id), visible),
        };
      }
      const done = chosen.length
        ? [{ customId: `actdone:${ability}`, label: 'Confirm picks', style: 'Success' }]
        : [];
      const critical = ability === 'maul' && !chosen.length
        ? [{ customId: 'actgo:maul', label: 'Kill no one', style: 'Success' }]
        : [];
      const buttons = fitButtons([...done, ...pageButtons, ...critical, ...clearButton, ...altButtons], 4);
      if (buttons.length) out.buttons = buttons;
      return out;
    }
    const maxT = Math.max(1, Math.min(requestedMax, candidates.length, pageCandidates.length));
    if (maxT > 1) lines.push(`Pick up to **${maxT} targets** (the menu allows ${maxT} selections).`);
    const out = {
      content: lines.join('\n').slice(0, 2000),
      page: safePage,
      pageCount,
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
    const critical = ability === 'maul'
      ? [{ customId: 'actgo:maul', label: 'Kill no one', style: 'Success', newRow: true }]
      : [];
    const buttons = fitButtons([...pageButtons, ...critical, ...clearButton, ...altButtons], 4);
    if (buttons.length) out.buttons = buttons;
    return out;
  }

  return { content: lines.join('\n').slice(0, 2000) };
}
