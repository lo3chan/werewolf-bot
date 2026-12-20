// Weighted auto-balance tests: deterministic invariants + RNG/weight checks.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { autoBalance, validateSetup, ROLE_WEIGHTS } from '../src/engine/autobalance.js';
import { isWolfTeamMember } from '../src/engine/roles.js';

function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const drawList = (n, count = 500, seedBase = 1) => {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(autoBalance(n, {}, seeded(seedBase + i)));
  return out;
};

const wolfCount = (roles) => roles.filter((r) => isWolfTeamMember(r.replace(/:.*$/, ''))).length;

describe('weighted autoBalance', () => {
  it('keeps every bracket invariant and validation green across 500 seeds', () => {
    for (const n of [4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 16, 20, 24, 46, 60]) {
      for (const roles of drawList(n, 500)) {
        assert.equal(roles.length, n, `N=${n}`);
        assert.equal(validateSetup(n, roles).ok, true, `N=${n} ${roles}`);
        const w = wolfCount(roles);
        if (n <= 7) {
          assert.equal(w, 1);
          assert.equal(roles.filter((r) => r === 'seer' || r === 'detective').length, 1);
          assert.ok(roles.some((r) => r === 'doctor' || r === 'witch'));
        } else if (n <= 10) {
          assert.equal(w, 2);
          assert.equal(roles.filter((r) => r === 'seer' || r === 'detective').length, 2);
          assert.ok(roles.filter((r) => r === 'tanner' || r === 'arsonist').length <= 1);
        } else if (n <= 13) {
          assert.equal(w, 3);
          assert.ok(roles.some((r) => ['alpha-wolf', 'nightmare-wolf', 'shadow-wolf'].includes(r)));
          assert.ok(roles.filter((r) => r === 'mason').length !== 1);
        } else {
          assert.ok(roles.includes('white-werewolf'));
          assert.ok(w / n >= 0.18 && w / n <= 0.3, `N=${n} share=${w / n}`);
          assert.ok(roles.filter((r) => r === 'mason').length !== 1);
        }
      }
    }
  });

  it('actually draws from multiple role options (more than one fixed roster)', () => {
    const small = drawList(7, 200);
    assert.ok(small.some((r) => r.includes('wolf-shaman')));
    assert.ok(small.some((r) => r.includes('wolf') && !r.includes('wolf-shaman')));
    assert.ok(small.some((r) => r.includes('seer')));
    assert.ok(small.some((r) => r.includes('detective')));
    assert.ok(small.some((r) => r.includes('doctor')));
    assert.ok(small.some((r) => r.includes('witch')));

    const midSpecialists = new Set(drawList(8, 500).map((roles) => roles.find((r) => ['wolf-cub', 'wolf-seer', 'silencer-wolf', 'forger-wolf', 'collaborator'].includes(r))));
    for (const r of ['wolf-cub', 'wolf-seer', 'silencer-wolf', 'forger-wolf', 'collaborator']) {
      assert.ok(midSpecialists.has(r), `specialist pool should reach ${r}`);
    }

    const large = drawList(13, 200);
    const utility = new Set();
    for (const roles of large) for (const r of roles) if (!['wolf', 'alpha-wolf', 'nightmare-wolf', 'shadow-wolf', 'seer', 'detective', 'doctor', 'witch', 'mason', 'villager'].includes(r)) utility.add(r);
    assert.ok(utility.size >= 3, `expected varied large utility roles, got ${[...utility].join(',')}`);
  });

  it('honors explicit weights and the injected RNG', () => {
    const forced = autoBalance(7, {
      weights: { wolf: 0, 'wolf-shaman': 1, seer: 1, detective: 0, doctor: 1, witch: 0 },
      rng: seeded(42),
    });
    assert.deepEqual(forced.slice(0, 3), ['wolf-shaman', 'seer', 'doctor']);
    assert.equal(forced.length, 7);
    assert.equal(validateSetup(7, forced).ok, true);
  });

  it('handles very large lobbies without hanging (N=46+) using weighted duplicate fill', () => {
    for (const n of [46, 60, 100]) {
      const roles = autoBalance(n, {}, seeded(n));
      assert.equal(roles.length, n);
      assert.equal(validateSetup(n, roles).ok, true);
      assert.ok(roles.includes('white-werewolf'));
    }
  });

  it('never produces a zero-Villager game and varies info/neutral/protective composition', () => {
    for (const n of [8, 9, 10, 11, 13, 14, 20]) {
      for (const roles of drawList(n, 300, 7000 + n)) {
        assert.ok(roles.includes('villager'), `N=${n} has no Villager: ${roles.join(',')}`);
      }
    }
    const midNeutrals = new Set(drawList(9, 600, 9000).map((roles) => {
      const neutral = ['tanner', 'arsonist'].find((r) => roles.includes(r));
      return neutral ?? 'villager';
    }));
    assert.ok(midNeutrals.has('tanner') && midNeutrals.has('arsonist') && midNeutrals.has('villager'),
      `neutral slot should vary, got ${[...midNeutrals].join(',')}`);

    const largeInfo = new Set(drawList(11, 600, 9100).map((roles) =>
      ['seer', 'detective', 'psychic', 'apprentice:seer'].filter((r) => roles.includes(r)).sort().join('+')));
    assert.ok(largeInfo.size >= 3, `11+ info should vary, got ${[...largeInfo].join(' | ')}`);

    const coDW = drawList(14, 600, 9200).filter((roles) => roles.includes('doctor') && roles.includes('witch')).length;
    assert.ok(coDW > 0 && coDW < 600, `Doctor+Witch should vary, co-occur ${coDW}/600`);

    const trios = drawList(14, 600, 9300).filter((roles) => roles.filter((r) => r === 'mason').length === 3).length;
    assert.ok(trios > 0 && trios < 600, `Mason trio roll should vary, got ${trios}/600`);
  });

  it('keeps Necromancer (Medium) common and weighted above Psychic', () => {
    assert.ok(ROLE_WEIGHTS.necromancer > ROLE_WEIGHTS.psychic);
    const draws = drawList(10, 2000, 5000);
    const necro = draws.filter((roles) => roles.includes('necromancer')).length;
    const psychic = draws.filter((roles) => roles.includes('psychic')).length;
    assert.ok(necro > 600, `Necromancer should show up often, got ${necro}/2000`);
    assert.ok(necro > psychic, `Necromancer (${necro}) should outdraw Psychic (${psychic})`);
  });

  it('matches declared small-bracket weights statistically', () => {
    const draws = drawList(7, 6000, 12345);
    let wolf = 0; let shaman = 0; let seer = 0; let detective = 0; let doctor = 0; let witch = 0;
    for (const roles of draws) {
      if (roles.includes('wolf-shaman')) shaman += 1; else if (roles.includes('wolf')) wolf += 1;
      if (roles.includes('seer')) seer += 1; else if (roles.includes('detective')) detective += 1;
      if (roles.includes('doctor')) doctor += 1; else if (roles.includes('witch')) witch += 1;
    }
    const total = draws.length;
    const near = (part, expected, tol, label) =>
      assert.ok(Math.abs(part / total - expected) <= tol, `${label}: ${part}/${total} vs ${expected}`);
    near(wolf, ROLE_WEIGHTS.wolf / (ROLE_WEIGHTS.wolf + ROLE_WEIGHTS['wolf-shaman']), 0.04, 'wolf');
    near(seer, ROLE_WEIGHTS.seer / (ROLE_WEIGHTS.seer + ROLE_WEIGHTS.detective), 0.04, 'seer');
    near(doctor, ROLE_WEIGHTS.doctor / (ROLE_WEIGHTS.doctor + ROLE_WEIGHTS.witch), 0.04, 'doctor');
    assert.ok(shaman > 0 && detective > 0 && witch > 0);
  });

  it('validates inputs and keeps includeWhite at exactly N', () => {
    for (const bad of [0, 3, 3.5, NaN, Infinity]) {
      assert.throws(() => autoBalance(bad), RangeError, `autoBalance(${bad})`);
    }
    assert.throws(() => autoBalance(7, { weights: { wolf: -1 } }), RangeError);
    assert.throws(() => autoBalance(7, { weights: { wolf: Infinity } }), RangeError);
    assert.throws(() => autoBalance(8, { weights: { 'wolf-cub': 0, 'wolf-seer': 0, 'silencer-wolf': 0, 'forger-wolf': 0, collaborator: 0 } }), RangeError);
    assert.equal(validateSetup(NaN, ['wolf', 'seer', 'doctor', 'villager']).ok, false);
    for (const n of [5, 7, 8, 11, 13]) {
      for (let i = 0; i < 100; i += 1) {
        const roles = autoBalance(n, { includeWhite: true }, seeded(2000 + n * 100 + i));
        assert.equal(roles.length, n, `includeWhite N=${n}: ${roles.join(',')}`);
        assert.ok(roles.includes('white-werewolf'));
        assert.equal(validateSetup(n, roles).ok, true, `includeWhite N=${n}: ${roles.join(',')}`);
      }
    }
  });
});
