// Auto-balance scaling engine - Spec v2 §3.2. PURE LOGIC, no discord.js.
//
// Weighted auto-scale brackets (§3.2):
//   The bracket sets the hard team/quota contract; each slot is then filled by
//   a weighted random draw from its pool. Higher weight = more likely. Strong
//   or swingy roles carry lower weights; baseline roles and Villagers higher.
//   The roster is shuffled across seats after it is drawn (game.js).
//
//   4-7:   1 Wolf (Wolf/Wolf Shaman) + 1 Info + 1 Protective + Villagers.
//   8-10:  2 wolf-aligned (core killer + specialist), 2 Info (Seer+Detective),
//          1-2 Protective/Utility, 0-1 Neutral, weighted utility/villager fill.
//   11-13: 3 wolf-aligned (one Alpha/Nightmare/Shadow anchor), 2 info-flex,
//          core + expanded Protective, Masons pair, weighted utility/villager.
//   14+:   ~22-25% wolf-aligned with one Traitor Wolf slot, 2 info-flex,
//          core + expanded Protective, Masons pair (30% trio), neutral slot,
//          weighted utility/villager fill.
//
// validateSetup() enforces §3.2 Pre-Start Validation:
//   players >= 4; >= 1 wolf-aligned killer; apprentice requires its mentor;
//   masons count is never exactly 1.

import { ROLES, hasDenAccess } from './roles.js';

/**
 * Relative draw weights. Raise a role to make it more common; lower it to
 * make a swingy role rarer. Used by weightedPick; immutable by default.
 * Weights are per-pool draw weights: without-replacement later picks renormalize.
 */
export const ROLE_WEIGHTS = Object.freeze({
  // Wolf-aligned pool. Core Wolf is the baseline; specialist/utility wolves
  // become progressively rarer as their swing grows.
  wolf: 80,
  'wolf-shaman': 38,
  'wolf-seer': 30,
  'wolf-cub': 32,
  'alpha-wolf': 24,
  'nightmare-wolf': 38,
  'shadow-wolf': 38,
  'silencer-wolf': 26,
  'forger-wolf': 24,
  collaborator: 18,
  'white-werewolf': 100, // bracket-forced at 14+; kept for completeness

  // Village pool.
  seer: 65,
  detective: 55,
  doctor: 55,
  witch: 45,
  trapper: 22,
  shaman: 24,
  psychic: 12,
  mayor: 20,
  drunk: 10,
  jesus: 10,
  'monster-hunter': 12,
  martyr: 16,
  arsonist: 20,
  assassin: 10,
  necromancer: 75, // Medium/Necromancer is intentionally common (social fun)
  'apprentice:seer': 16,
  mason: 20, // fixed as a pair/trio by the brackets; listed for completeness
  tanner: 45,
  villager: 100,
  apprentice: 0, // generic apprentice is manual-only
});

const INFO_POOL = ['seer', 'detective'];
const PROT_POOL = ['doctor', 'witch'];
const EXPANDED_PROT_POOL = ['doctor', 'witch', 'trapper', 'shaman', 'martyr'];
const SMALL_WOLF_POOL = ['wolf', 'wolf-shaman'];
const MID_SPECIALIST_POOL = ['wolf-cub', 'wolf-seer', 'silencer-wolf', 'forger-wolf', 'collaborator'];
const LARGE_ANCHOR_POOL = ['alpha-wolf', 'nightmare-wolf', 'shadow-wolf'];
const WOLF_TEAM_POOL = [
  'wolf', 'wolf-shaman', 'alpha-wolf', 'nightmare-wolf', 'shadow-wolf',
  'wolf-cub', 'wolf-seer', 'silencer-wolf', 'forger-wolf', 'collaborator',
];
const NEUTRAL_POOL = ['tanner', 'arsonist', 'villager'];
const MID_UTILITY_SPECIALS = [
  'trapper', 'shaman', 'psychic', 'mayor', 'drunk', 'apprentice:seer',
  'jesus', 'monster-hunter', 'martyr', 'assassin', 'necromancer',
];
const LARGE_UTILITY_SPECIALS = [...MID_UTILITY_SPECIALS, 'arsonist'];

function safeRng(rng) {
  const value = Number(rng());
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1 - Number.EPSILON;
  return value;
}

function resolveWeights(overridesWeights) {
  const weights = { ...ROLE_WEIGHTS };
  if (overridesWeights === undefined || overridesWeights === null) return weights;
  if (typeof overridesWeights !== 'object' || Array.isArray(overridesWeights)) {
    throw new TypeError('autoBalance: weights must be an object of role -> non-negative number');
  }
  for (const [role, value] of Object.entries(overridesWeights)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`autoBalance: invalid weight for '${role}' (must be finite and >= 0)`);
    }
    weights[role] = value;
  }
  return weights;
}

function weightedPick(pool, used, weights, rng) {
  const candidates = pool.filter((role) => {
    if (role !== 'villager' && used.has(role)) return false;
    return (weights[role] ?? 0) > 0;
  });
  const total = candidates.reduce((sum, role) => sum + (weights[role] ?? 0), 0);
  if (!candidates.length || total <= 0) return null;
  let roll = safeRng(rng) * total;
  for (const role of candidates) {
    roll -= weights[role] ?? 0;
    if (roll < 0) return role;
  }
  return candidates[candidates.length - 1];
}

function makeDraw(rng, weights) {
  const used = new Set();
  return {
    used,
    rng,
    weights,
    pick(pool, count = 1) {
      const out = [];
      for (let i = 0; i < count; i += 1) {
        const role = weightedPick(pool, used, weights, rng);
        if (!role) break;
        if (role !== 'villager') used.add(role);
        out.push(role);
      }
      return out;
    },
    pickRequired(pool, count, label) {
      const out = this.pick(pool, count);
      if (out.length < count) {
        throw new RangeError(`autoBalance: not enough positive weights in ${label} pool (need ${count})`);
      }
      return out;
    },
    fill(roles, N, specialPool) {
      while (roles.length < N) {
        // Every game gets at least one plain Villager seat when it has fill slots.
        if (roles.length === N - 1 && !roles.includes('villager')) {
          roles.push('villager');
          continue;
        }
        // Apprentice (Seer) is only legal when Seer is actually in the setup.
        const pool = [...specialPool, 'villager'].filter(
          (role) => role !== 'apprentice:seer' || used.has('seer'),
        );
        const role = weightedPick(pool, used, weights, rng);
        if (!role) throw new RangeError('autoBalance: utility fill pool has no positive-weight roles');
        if (role !== 'villager') used.add(role);
        roles.push(role);
      }
      return roles;
    },
  };
}

function padVillagers(roles, N) {
  while (roles.length < N) roles.push('villager');
  return roles;
}

function drawInfo(N, draw) {
  if (N <= 7) return draw.pickRequired(INFO_POOL, 1, 'small info');
  if (N <= 10) return draw.pickRequired(INFO_POOL, 2, 'mid info');
  // 11+: one weighted info anchor, then a second info-flex slot. This breaks
  // the old guaranteed Seer+Detective pair while keeping two info seats.
  const first = draw.pickRequired(INFO_POOL, 1, 'info anchor');
  const flexPool = ['detective', 'psychic'];
  if (draw.used.has('seer')) flexPool.push('apprentice:seer');
  return [...first, ...draw.pickRequired(flexPool, 1, 'info flex')];
}

function bracketSmall(N, draw) {
  // §3.2: 1 Wolf (Wolf or Wolf Shaman) + 1 Info + 1 Protective + Villagers.
  const roles = [
    ...draw.pickRequired(SMALL_WOLF_POOL, 1, 'small wolf'),
    ...drawInfo(N, draw),
    ...draw.pickRequired(PROT_POOL, 1, 'small protective'),
  ];
  return padVillagers(roles, N);
}

function bracketMid(N, draw) {
  // §3.2: 2 wolf-aligned (core killer + specialist), 2 info, 1-2 prot, 0-1 neutral.
  const roles = [
    ...draw.pickRequired(SMALL_WOLF_POOL, 1, 'mid core wolf'),
    ...draw.pickRequired(MID_SPECIALIST_POOL, 1, 'mid specialist'),
    ...drawInfo(N, draw),
    ...draw.pickRequired(PROT_POOL, 1, 'mid core protective'),
  ];
  if (N >= 10) roles.push(...draw.pickRequired(EXPANDED_PROT_POOL, 1, 'mid expanded protective'));
  if (N >= 9) roles.push(...draw.pickRequired(NEUTRAL_POOL, 1, 'mid neutral'));
  draw.fill(roles, N, MID_UTILITY_SPECIALS);
  return roles;
}

function bracketLarge(N, draw) {
  // §3.2: 3 wolf-aligned incl. an Alpha/Nightmare/Shadow anchor; masons pair.
  const roles = [
    ...draw.pickRequired(LARGE_ANCHOR_POOL, 1, 'large anchor'),
    ...draw.pickRequired(WOLF_TEAM_POOL, 2, 'large pack'),
    ...drawInfo(N, draw),
    ...draw.pickRequired(PROT_POOL, 1, 'large core protective'),
    ...draw.pickRequired(EXPANDED_PROT_POOL, 1, 'large expanded protective'),
  ];
  roles.push('mason', 'mason');
  draw.used.add('mason');
  draw.fill(roles, N, LARGE_UTILITY_SPECIALS);
  return roles;
}

function bracketXLarge(N, draw) {
  // §3.2: ~22-25% wolf-aligned; Traitor Wolf replaces 1 Wolf slot (§4.3).
  const wolfCount = Math.max(3, Math.round(N * 0.23));
  const pack = ['white-werewolf'];
  draw.used.add('white-werewolf');
  pack.push(...draw.pick(WOLF_TEAM_POOL, wolfCount - 1));
  // Safety for very large lobbies: once every unique wolf is used, fill with
  // weighted duplicates instead of looping forever on an exhausted pool.
  while (pack.length < wolfCount) {
    const fill = weightedPick(WOLF_TEAM_POOL, new Set(), draw.weights, draw.rng);
    if (!fill) throw new RangeError('autoBalance: xlarge pack pool has no positive-weight wolves');
    pack.push(fill);
  }
  if (pack.length === 1) throw new RangeError('autoBalance: xlarge pack needs at least one positive-weight wolf');
  const roles = [...pack];
  roles.push(...drawInfo(N, draw));
  roles.push(...draw.pickRequired(PROT_POOL, 1, 'xlarge core protective'));
  roles.push(...draw.pickRequired(EXPANDED_PROT_POOL, 1, 'xlarge expanded protective'));
  roles.push('mason', 'mason');
  draw.used.add('mason');
  if (safeRng(draw.rng) < 0.30) roles.push('mason'); // legal trio roll
  roles.push(...draw.pickRequired(NEUTRAL_POOL, 1, 'xlarge neutral'));
  draw.fill(roles, N, LARGE_UTILITY_SPECIALS);
  return roles;
}

/**
 * @param {number} N player count (integer >= 4)
 * @param {object} [overrides] Manual Override Mode (§3.2): { roles?, add?, remove?, includeWhite?, weights?, rng? }
 * @param {() => number} [rng] injectable random source (defaults to overrides.rng or Math.random)
 * @returns {string[]} role list (length N unless overrides.roles is given)
 */
export function autoBalance(N, overrides = {}, rngArg) {
  const opts = overrides && typeof overrides === 'object' ? overrides : {};
  if (Array.isArray(opts.roles)) return [...opts.roles];
  if (!Number.isInteger(N) || N < 4) {
    throw new RangeError('autoBalance requires an integer player count of at least 4');
  }
  const rng = typeof rngArg === 'function'
    ? rngArg
    : (typeof opts.rng === 'function' ? opts.rng : Math.random);
  const weights = resolveWeights(opts.weights);
  const draw = makeDraw(rng, weights);
  let base;
  if (N <= 7) base = bracketSmall(N, draw);
  else if (N <= 10) base = bracketMid(N, draw);
  else if (N <= 13) base = bracketLarge(N, draw);
  else base = bracketXLarge(N, draw);

  if (Array.isArray(opts.remove)) {
    for (const r of opts.remove) {
      const idx = base.indexOf(r);
      if (idx >= 0) base.splice(idx, 1);
    }
  }
  if (Array.isArray(opts.add)) base.push(...opts.add);
  // Force Traitor Wolf paranoia slot even below 14 players: replaces 1 den slot.
  if (opts.includeWhite && !base.includes('white-werewolf')) {
    const idx = base.findIndex((r) => hasDenAccess(baseRoleId(r)));
    if (idx >= 0) base[idx] = 'white-werewolf';
    else if (base.length > 0) base[base.length - 1] = 'white-werewolf';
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

  if (!Number.isInteger(count) || count < 4) errors.push('Pre-Start Validation (§3.2): total players < 4.');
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
