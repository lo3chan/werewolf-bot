// Role registry — Discord Werewolf Bot Spec v2.
// Covers §4.1 (Wolf Team), §4.2 (Village Team), §4.3 (Neutral / Chaos).
// PURE LOGIC: zero discord.js imports. Safe to unit-test with plain node.
//
// Two orthogonal wolf questions are encoded separately (blind-review critical):
//   - isWolfTeamMember(roleId): wins with / counts with the wolf team.
//     Collaborator (§4.1) IS a wolf-team member for win purposes.
//     White Werewolf (§4.3) shares #wolf-den and mauls with the pack.
//   - detectsAsWolf(roleId): what Seer (§4.2 `/inspect`) and Detective
//     (§4.2 `/investigate`) report. Collaborator is explicitly "Not a Wolf";
//     White Werewolf "Appears as a Wolf to Seer/Detective".
// Win-parity exclusions (§8.1 rules 4–5) live in wincheck.js via the helpers
// countsAsWolfForVillageWin() and countsForWolfParity() below.

export const TEAMS = Object.freeze({
  WOLF: 'wolf',
  VILLAGE: 'village',
  NEUTRAL: 'neutral',
});

// apprenticeEligible mirrors the §4.2 table column exactly:
// Seer, Detective, Doctor, Witch, Trapper, Shaman, Mayor, Necromancer = Yes;
// Masons, Psychic, Assassin, Drunk = No. Apprentice itself is the inheritor.
// killPower = role has a direct killing mechanic (maul / betray / potion /
// assassinate / arsonist retaliation). Used for setup validation + docs.
const def = (role) => Object.freeze({ ...role, defaultConfig: role.defaultConfig ?? {} });

export const ROLES = Object.freeze({
  // ---- §4.1 Wolf Team (Evil) ----
  'wolf': def({ id: 'wolf', name: 'Wolf', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: true, apprenticeEligible: false, detectsAsWolf: true }),
  'wolf-cub': def({ id: 'wolf-cub', name: 'Wolf Cub', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: true, apprenticeEligible: false, detectsAsWolf: true, notes: '§4.1: when killed, pack gets 2 maul targets next night only.' }),
  'collaborator': def({ id: 'collaborator', name: 'Collaborator', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: false, killPower: false, apprenticeEligible: false, detectsAsWolf: false, notes: '§4.1: knows wolves via /myrole, no #wolf-den by default, reads Not a Wolf.', defaultConfig: { denAccess: false } }),
  'wolf-shaman': def({ id: 'wolf-shaman', name: 'Wolf Shaman (Framer)', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: false, apprenticeEligible: false, detectsAsWolf: true }),
  'wolf-seer': def({ id: 'wolf-seer', name: 'Wolf Seer (Bloodhound)', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: false, apprenticeEligible: false, detectsAsWolf: true }),
  'nightmare-wolf': def({ id: 'nightmare-wolf', name: 'Nightmare Wolf', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: false, apprenticeEligible: false, detectsAsWolf: true, defaultConfig: { cooldownNights: 1 } }),
  'alpha-wolf': def({ id: 'alpha-wolf', name: 'Alpha Wolf', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: true, apprenticeEligible: false, detectsAsWolf: true, defaultConfig: { usesPerGame: 1, doubleAgentMason: false } }),
  'silencer-wolf': def({ id: 'silencer-wolf', name: 'Silencer Wolf', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: false, apprenticeEligible: false, detectsAsWolf: true, defaultConfig: { cooldownNights: 2 } }),
  'forger-wolf': def({ id: 'forger-wolf', name: 'Forger Wolf', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: false, apprenticeEligible: false, detectsAsWolf: true, defaultConfig: { chargesPerGame: 2, mode: 'replace' } }),
  'shadow-wolf': def({ id: 'shadow-wolf', name: 'Shadow Wolf', team: 'wolf', alignment: 'wolf', wolfTeam: true, denAccess: true, killPower: false, apprenticeEligible: false, detectsAsWolf: true, defaultConfig: { usesPerGame: 1 } }),

  // ---- §4.3 White Werewolf: Neutral team, solo win, but wolf-den + mauls ----
  'white-werewolf': def({ id: 'white-werewolf', name: 'White Werewolf', team: 'neutral', alignment: 'solo', wolfTeam: true, denAccess: true, killPower: true, apprenticeEligible: false, detectsAsWolf: true, notes: '§4.3/§8.1 r5: detects as Wolf, excluded from wolf-win parity while alive. Optional betray only on every third night (3, 6, 9...).' }),

  // ---- §4.2 Village Team (Good) ----
  'seer': def({ id: 'seer', name: 'Seer', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: true, detectsAsWolf: false }),
  'detective': def({ id: 'detective', name: 'Detective', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: true, detectsAsWolf: false }),
  'doctor': def({ id: 'doctor', name: 'Doctor', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: true, detectsAsWolf: false, defaultConfig: { repeatHealAllowed: false } }),
  'witch': def({ id: 'witch', name: 'Witch', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: true, apprenticeEligible: true, detectsAsWolf: false, defaultConfig: { potionsPerGame: 1 } }),
  'trapper': def({ id: 'trapper', name: 'Trapper', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: true, apprenticeEligible: true, detectsAsWolf: false, notes: '§5.2 st6: trap kills 1 random attacking wolf.', defaultConfig: { chargesPerGame: 1 } }),
  'shaman': def({ id: 'shaman', name: 'Shaman', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: true, detectsAsWolf: false, defaultConfig: { revivesPerGame: 1 } }),
  'mason': def({ id: 'mason', name: 'Mason', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: false, detectsAsWolf: false, notes: '§3.2/§4.2: spawn in pairs/trios, never solo.' }),
  'psychic': def({ id: 'psychic', name: 'Psychic', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: false, detectsAsWolf: false }),
  'mayor': def({ id: 'mayor', name: 'Mayor', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: true, detectsAsWolf: false }),
  'assassin': def({ id: 'assassin', name: 'Assassin', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: true, apprenticeEligible: false, detectsAsWolf: false, notes: '§4.2: instant kill, then becomes Villager.' }),
  'necromancer': def({ id: 'necromancer', name: 'Necromancer', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: true, detectsAsWolf: false }),
  'drunk': def({ id: 'drunk', name: 'Drunk', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: false, detectsAsWolf: false, defaultConfig: { awakenNight: 3 } }),
  'apprentice': def({ id: 'apprentice', name: 'Apprentice', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: false, detectsAsWolf: false, notes: '§4.2: inherits mentor role on permanent mentor death.' }),
  'villager': def({ id: 'villager', name: 'Villager', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: false, detectsAsWolf: false }),
  'arsonist': def({ id: 'arsonist', name: 'Arsonist', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: true, apprenticeEligible: false, detectsAsWolf: false }),
  'jesus': def({ id: 'jesus', name: 'Jesus', team: 'village', alignment: 'village', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: false, detectsAsWolf: false, notes: 'Passive: rises at the dawn three nights after death; then gains Doctor-style healing each night.' }),

  // ---- §4.3 Neutral / Chaos ----
  'tanner': def({ id: 'tanner', name: 'Tanner', team: 'neutral', alignment: 'solo', wolfTeam: false, denAccess: false, killPower: false, apprenticeEligible: false, detectsAsWolf: false, defaultConfig: { mode: 'instant' } }),
});

export function getRole(roleId) {
  return ROLES[roleId] ?? null;
}

/** §4.1 + White Werewolf den-sharing (§4.3): wins / plots with the wolf team. */
export function isWolfTeamMember(roleId) {
  return !!ROLES[roleId]?.wolfTeam;
}

/**
 * Alpha Wolf infection eligibility: a wolf-team member is already on the pack
 * side and cannot be turned again, EXCEPT the Collaborator — a human ally who
 * becomes a real Wolf when infected.
 */
export function canAlphaInfectTarget(roleId) {
  const base = String(roleId ?? '').split(':')[0];
  if (!base) return false;
  return base === 'collaborator' || !isWolfTeamMember(base);
}

/** §4.2 Seer/Detective semantics: Collaborator reads "Not a Wolf"; White reads Wolf. */
export function detectsAsWolf(roleId) {
  return !!ROLES[roleId]?.detectsAsWolf;
}

/**
 * Shared White Werewolf betray cadence: optional, and only on every third
 * night (Nights 3, 6, 9...). Single source of truth for the resolver, the
 * runtime action guards, and the §8.1 rule 3 solo-win check.
 */
export const BETRAY_NIGHT_EVERY = 3;
export function isBetrayNight(night) {
  const n = Number(night);
  return Number.isFinite(n) && n > 0 && n % BETRAY_NIGHT_EVERY === 0;
}

/**
 * §8.1 rule 4 (Village Win): "0 living Wolves (including White Werewolf).
 * Note: A living Collaborator alone does not keep the game going."
 */
export function countsAsWolfForVillageWin(roleId) {
  return isWolfTeamMember(roleId) && roleId !== 'collaborator';
}

/**
 * §8.1 rule 5 (Wolf parity): living wolf-team members, "excluding White
 * Werewolf if White Werewolf is still alive". Collaborator counts (wins
 * with the wolf team, §4.1).
 */
export function countsForWolfParity(roleId) {
  return isWolfTeamMember(roleId) && roleId !== 'white-werewolf';
}

/** §4.1: every wolf role except Collaborator shares #wolf-den + the maul vote. */
export function hasDenAccess(roleId) {
  return !!ROLES[roleId]?.denAccess;
}

/** §3.2 validation: at least one maul-capable (den) killer must exist. */
export function isPackKiller(roleId) {
  return hasDenAccess(roleId);
}

export function listRolesByTeam(team) {
  return Object.values(ROLES).filter((r) => r.team === team).map((r) => r.id);
}
