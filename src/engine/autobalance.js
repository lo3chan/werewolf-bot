// Auto-balance scaling engine — Spec v2 §3.2. PURE LOGIC, no discord.js.
//
// Brackets (§3.2 Auto-Scale Mode):
//   5–7:  1 Wolf + 1 Info + 1 Protective + rest Villagers.
//   8–10: 2 wolf-aligned (1 core killer + 1 specialist), 2 Info,
//          1–2 Protective/Utility, 0–1 Neutral. Apprentice slots unlocked.
//   11–13: 3 wolf-aligned (Alpha / Nightmare / Shadow pool), full Village
//          pool, Masons in pairs/trios — never solo.
//   14+:  ~22–25% wolf-aligned; White Werewolf replaces 1 Wolf slot.
//
// validateSetup() enforces §3.2 Pre-Start Validation:
//   players >= 4; >= 1 wolf-aligned killer; apprentice requires its mentor;
//   masons count is never exactly 1.

import { ROLES, hasDenAccess } from './roles.js';

const INFO = ['seer', 'detective'];
const PROT = ['doctor', 'witch'];
const WOLF_POOL = ['wolf', 'alpha-wolf', 'nightmare-wolf', 'shadow-wolf', 'wolf-cub', 'wolf-seer', 'silencer-wolf', 'forger-wolf', 'wolf-shaman'];
const SPECIALIST_POOL = ['wolf-cub', 'wolf-seer', 'silencer-wolf', 'forger-wolf', 'collaborator'];

function padVillagers(roles, N) {
  while (roles.length < N) roles.push('villager');
  return roles;
}

function bracketSmall(N) {
  // §3.2: 1 Wolf (Wolf or Wolf Shaman) + 1 Info + 1 Protective + Villagers.
  const wolf = N >= 7 ? 'wolf-shaman' : 'wolf';
  return padVillagers([wolf, 'seer', 'doctor'], N);
}

function bracketMid(N) {
  // §3.2: 2 wolf-aligned (core killer + specialist), 2 info, 1–2 prot, 0–1 neutral.
  const roles = ['wolf', SPECIALIST_POOL[(N - 8) % SPECIALIST_POOL.length], 'seer', 'detective', 'doctor'];
  if (N >= 9) roles.push('tanner'); // 0–1 neutral slot.
  if (N >= 10) roles.push('witch'); // 2nd protective/utility slot.
  return padVillagers(roles, N);
}

function bracketLarge(N) {
  // §3.2: 3 wolf-aligned incl. Alpha/Nightmare/Shadow pool; masons pair+.
  const roles = ['wolf', 'alpha-wolf', 'nightmare-wolf', 'seer', 'detective', 'doctor', 'witch', 'mason', 'mason'];
  if (N >= 12) roles.push('apprentice:seer'); // mentor (Seer) present in setup.
  if (N >= 13) roles.push('arsonist'); // village-aligned douse slot.
  return padVillagers(roles, N);
}

function bracketXLarge(N) {
  // §3.2: ~22–25% wolf-aligned; White Werewolf replaces 1 Wolf slot (§4.3).
  const wolfCount = Math.max(3, Math.round(N * 0.23));
  const pack = ['wolf', 'white-werewolf', 'alpha-wolf'];
  let i = 0;
  while (pack.length < wolfCount) {
    const cand = WOLF_POOL[i++ % WOLF_POOL.length];
    if (!pack.includes(cand)) pack.push(cand);
  }
  const roles = [...pack, 'seer', 'detective', 'doctor', 'witch', 'mason', 'mason', 'tanner', 'arsonist', 'apprentice:seer'];
  return padVillagers(roles, N);
}

/**
 * @param {number} N player count
 * @param {object} [overrides] Manual Override Mode (§3.2): { roles?, add?, remove?, includeWhite? }
 * @returns {string[]} role list (length N unless overrides.roles is given)
 */
export function autoBalance(N, overrides = {}) {
  if (Array.isArray(overrides.roles)) return [...overrides.roles];
  let base;
  if (N <= 7) base = bracketSmall(N);
  else if (N <= 10) base = bracketMid(N);
  else if (N <= 13) base = bracketLarge(N);
  else base = bracketXLarge(N);

  if (Array.isArray(overrides.remove)) {
    for (const r of overrides.remove) {
      const idx = base.indexOf(r);
      if (idx >= 0) base.splice(idx, 1);
    }
  }
  if (Array.isArray(overrides.add)) base.push(...overrides.add);
  // Force White Werewolf paranoia slot even below 14 players: replaces 1 Wolf slot.
  if (overrides.includeWhite && !base.includes('white-werewolf')) {
    const idx = base.indexOf('wolf');
    if (idx >= 0) base[idx] = 'white-werewolf';
    else base.push('white-werewolf');
  }
  return base;
}

/** Strip an apprentice wrapper to its mentor, e.g. 'apprentice:seer' -> 'seer'. */
export function apprenticeMentorOf(roleId) {
  if (roleId === 'apprentice') return null; // generic: any mentor qualifies
  const m = /^apprentice\s*[:\-–—\s]\s*(.+)$/i.exec(roleId);
  if (!m) return undefined; // not an apprentice role at all
  return m[1].trim().toLowerCase().replace(/[\s_]+/g, '-');
}

function baseRoleId(roleId) {
  return roleId.startsWith('apprentice') ? 'apprentice' : roleId;
}

/**
 * §3.2 Pre-Start Validation.
 * @param {number|Array} players count or player array
 * @param {string[]} roles role list
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateSetup(players, roles) {
  const errors = [];
  const count = Array.isArray(players) ? players.length : players;

  if (count < 4) errors.push('Pre-Start Validation (§3.2): total players < 4.');
  if (roles.length > count) errors.push(`Pre-Start Validation (§3.2): ${roles.length} roles for ${count} players.`);

  // 0 Wolf-aligned killers exist -> block. Den members all share the maul vote (§4.1).
  const killers = roles.filter((r) => isPackKiller(baseRoleId(r)));
  if (killers.length === 0) errors.push('Pre-Start Validation (§3.2): 0 Wolf-aligned killers.');

  // Apprentice requires its mentor role in the setup.
  const mentorPool = new Set(roles.map(baseRoleId));
  const playerMentors = Array.isArray(players)
    ? players.map((p) => (p && typeof p === 'object' ? p.mentor : undefined)).filter(Boolean)
    : [];
  for (const r of roles) {
    const mentor = apprenticeMentorOf(r);
    if (mentor === undefined) continue;
    if (mentor === null) {
      const anyMentor = [...mentorPool, ...playerMentors].some(
        (m) => ROLES[m]?.apprenticeEligible,
      );
      if (!anyMentor) errors.push('Pre-Start Validation (§3.2): Apprentice enabled with no mentor role in setup.');
    } else if (!mentorPool.has(mentor)) {
      errors.push(`Pre-Start Validation (§3.2): Apprentice (${mentor}) enabled without its mentor role.`);
    }
  }

  // Masons spawn in pairs/trios, never solo (§3.2, §4.2).
  const masons = roles.filter((r) => baseRoleId(r) === 'mason').length;
  if (masons === 1) errors.push('Pre-Start Validation (§3.2): Masons count is 1 — masons spawn in pairs/trios, never solo.');

  // Unknown role ids fail fast so typos never start a game.
  for (const r of roles) {
    if (!ROLES[baseRoleId(r)]) errors.push(`Unknown role id: ${r}.`);
  }

  return { ok: errors.length === 0, errors };
}

function isPackKiller(roleId) {
  return hasDenAccess(roleId);
}
