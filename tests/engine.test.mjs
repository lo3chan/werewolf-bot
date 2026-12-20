// Engine test suite — Spec v2 §3.2, §4.x, §5.2, §8.1, §8.2. No dependencies.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, isWolfTeamMember, detectsAsWolf } from '../src/engine/roles.js';
import { autoBalance, validateSetup } from '../src/engine/autobalance.js';
import { resolveNight } from '../src/engine/resolver.js';
import { checkWin } from '../src/engine/wincheck.js';

const P = (id, role, alive = true) => ({ id, role, alive });
const aliveIds = (players) => players.filter((p) => p.alive).map((p) => p.id).sort();
const wolfAligned = (roles) => roles.filter((r) => isWolfTeamMember(r.replace(/:.*$/, '')) || isWolfTeamMember(r));
const infoCount = (roles) => roles.filter((r) => r === 'seer' || r === 'detective').length;
const protCount = (roles) => roles.filter((r) => r === 'doctor' || r === 'witch' || r === 'trapper').length;

// ---------- §4 roles registry ----------
describe('roles registry (§4.1/§4.2/§4.3)', () => {
  it('collaborator is wolf-team but NOT detected as wolf', () => {
    assert.equal(isWolfTeamMember('collaborator'), true);
    assert.equal(detectsAsWolf('collaborator'), false);
  });
  it('white werewolf detects as wolf but is neutral-team', () => {
    assert.equal(ROLES['white-werewolf'].name, 'Traitor Wolf', 'display name renamed (internal id stays white-werewolf)');
    assert.equal(detectsAsWolf('white-werewolf'), true);
    assert.equal(ROLES['white-werewolf'].team, 'neutral');
    assert.equal(isWolfTeamMember('white-werewolf'), true);
  });
  it('arsonist is a village-team role with douse/retaliation intact', () => {
    const a = ROLES.arsonist;
    assert.equal(a.team, 'village');
    assert.equal(a.alignment, 'village');
    assert.equal(a.wolfTeam, false);
    assert.equal(a.denAccess, false);
    assert.equal(a.killPower, true);
    assert.equal(a.detectsAsWolf, false);
    assert.equal(a.apprenticeEligible, false);
  });
  it('all core wolf roles detect as wolf', () => {
    for (const r of ['wolf', 'wolf-cub', 'wolf-shaman', 'wolf-seer', 'nightmare-wolf', 'alpha-wolf', 'silencer-wolf', 'forger-wolf', 'shadow-wolf']) {
      assert.equal(detectsAsWolf(r), true, r);
    }
  });
  it('village and neutral roles do not detect as wolf', () => {
    for (const r of ['seer', 'doctor', 'villager', 'mason', 'tanner', 'arsonist', 'drunk']) {
      assert.equal(detectsAsWolf(r), false, r);
    }
  });
  it('apprentice eligibility matches §4.2 table', () => {
    for (const r of ['seer', 'detective', 'doctor', 'witch', 'trapper', 'shaman', 'mayor', 'necromancer']) {
      assert.equal(ROLES[r].apprenticeEligible, true, r);
    }
    for (const r of ['mason', 'psychic', 'assassin', 'drunk']) {
      assert.equal(ROLES[r].apprenticeEligible, false, r);
    }
  });
});

// ---------- §3.2 auto-balance ----------
describe('autoBalance brackets (§3.2)', () => {
  it('5–7 players: 1 wolf-aligned, 1 info, 1 protective', () => {
    for (const n of [5, 6, 7]) {
      const roles = autoBalance(n);
      assert.equal(roles.length, n, `N=${n}`);
      assert.equal(wolfAligned(roles).length, 1, `N=${n} wolves`);
      assert.equal(infoCount(roles), 1, `N=${n} info`);
      assert.equal(protCount(roles) >= 1, true, `N=${n} prot`);
    }
  });
  it('8–10 players: 2 wolf-aligned, 2 info', () => {
    for (const n of [8, 9, 10]) {
      const roles = autoBalance(n);
      assert.equal(roles.length, n, `N=${n}`);
      assert.equal(wolfAligned(roles).length, 2, `N=${n} wolves`);
      assert.equal(infoCount(roles), 2, `N=${n} info`);
    }
  });
  it('9–10 players: at most 1 neutral', () => {
    for (const n of [9, 10]) {
      const neut = autoBalance(n).filter((r) => r === 'tanner' || r === 'arsonist');
      assert.ok(neut.length <= 1, `N=${n} neutrals=${neut}`);
    }
  });
  it('11–13 players: 3 wolf-aligned incl Alpha/Nightmare/Shadow pool', () => {
    for (const n of [11, 12, 13]) {
      const roles = autoBalance(n);
      assert.equal(roles.length, n, `N=${n}`);
      assert.equal(wolfAligned(roles).length, 3, `N=${n} wolves`);
      assert.ok(roles.some((r) => ['alpha-wolf', 'nightmare-wolf', 'shadow-wolf'].includes(r)), `N=${n} pool`);
    }
  });
  it('11–13 players: masons never solo', () => {
    for (const n of [11, 12, 13]) {
      const masons = autoBalance(n).filter((r) => r === 'mason').length;
      assert.ok(masons === 0 || masons >= 2, `N=${n} masons=${masons}`);
    }
  });
  it('14+ players: ~22–25% wolf-aligned with White replacing 1 slot', () => {
    for (const n of [14, 16, 20]) {
      const roles = autoBalance(n);
      assert.equal(roles.length, n, `N=${n}`);
      const w = wolfAligned(roles).length;
      assert.ok(w / n >= 0.2 && w / n <= 0.3, `N=${n} ratio=${w / n}`);
      assert.ok(roles.includes('white-werewolf'), `N=${n} has white`);
    }
  });
});

// ---------- §3.2 validation ----------
describe('validateSetup (§3.2 pre-start)', () => {
  it('rejects fewer than 4 players', () => {
    const r = validateSetup(3, ['wolf', 'seer', 'doctor']);
    assert.equal(r.ok, false);
    assert.ok(r.errors.length >= 1);
  });
  it('rejects 0 wolf-aligned killers', () => {
    const r = validateSetup(5, ['seer', 'doctor', 'villager', 'villager', 'villager']);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /killer/i.test(e)));
  });
  it('collaborator alone does not satisfy the killer rule', () => {
    const r = validateSetup(5, ['collaborator', 'seer', 'doctor', 'villager', 'villager']);
    assert.equal(r.ok, false);
  });
  it('rejects apprentice without mentor', () => {
    const r = validateSetup(6, ['wolf', 'apprentice:seer', 'doctor', 'villager', 'villager', 'villager']);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /mentor/i.test(e)));
  });
  it('accepts apprentice with mentor present', () => {
    const r = validateSetup(7, ['wolf', 'seer', 'apprentice:seer', 'doctor', 'villager', 'villager', 'villager']);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  });
  it('rejects exactly 1 mason', () => {
    const r = validateSetup(8, ['wolf', 'wolf-cub', 'seer', 'detective', 'doctor', 'mason', 'villager', 'villager']);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /mason/i.test(e)));
  });
  it('accepts a valid full setup', () => {
    const roles = autoBalance(11);
    const r = validateSetup(11, roles);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  });
});

// ---------- §5.2 resolution order ----------
describe('resolveNight 13-step order (§5.2)', () => {
  it('frame (st3) applies before inspect (st8)', () => {
    const state = { night: 1, players: [P('s', 'seer'), P('f', 'wolf-shaman'), P('v', 'villager'), P('w', 'wolf')], flags: {} };
    const out = resolveNight(state, { frames: 'v', inspects: { actor: 's', target: 'v' } });
    assert.equal(out.results.seer.v, 'Wolf');
  });
  it('unframed villager inspects clean; framed wolf still wolf (§8.2 no invert)', () => {
    const state = { night: 1, players: [P('s', 'seer'), P('f', 'wolf-shaman'), P('v', 'villager'), P('w', 'wolf')], flags: {} };
    const out = resolveNight(state, { frames: 'w', inspects: [{ actor: 's', target: 'v' }, { actor: 's', target: 'w' }] });
    assert.equal(out.results.seer.v, 'Not Wolf');
    assert.equal(out.results.seer.w, 'Wolf');
  });
  it('roleblock (st2) cancels doctor heal (st5)', () => {
    const state = { night: 1, players: [P('n', 'nightmare-wolf'), P('d', 'doctor'), P('v', 'villager'), P('w', 'wolf')], flags: {} };
    const out = resolveNight(state, { haunts: 'd', heals: { actor: 'd', target: 'v' }, mauls: ['v'] });
    assert.ok(out.deaths.some((x) => x.id === 'v' && x.cause === 'maul'));
  });
  it('doctor blocks maul and betray (betray charge still spent); infection bypasses heal and witch ward', () => {
    let st = { night: 2, players: [P('d', 'doctor'), P('w', 'wolf'), P('v', 'villager')], flags: {} };
    let out = resolveNight(st, { heals: { actor: 'd', target: 'v' }, mauls: ['v'] });
    assert.ok(!out.deaths.some((x) => x.id === 'v'));

    st = { night: 2, players: [P('d', 'doctor'), P('a', 'alpha-wolf'), P('v', 'villager')], flags: {} };
    out = resolveNight(st, { heals: { actor: 'd', target: 'v' }, infect: { alphaId: 'a', target: 'v' } });
    assert.ok(out.conversions.some((c) => c.id === 'v'), 'doctor heal must not stop infection');
    assert.equal(st.players.find((p) => p.id === 'v').role, 'wolf');
    assert.ok(!out.deaths.some((x) => x.id === 'v'));

    st = { night: 2, players: [P('wt', 'witch'), P('a', 'alpha-wolf'), P('v', 'villager')], flags: {} };
    out = resolveNight(st, { witch: { actor: 'wt', mode: 'ward', target: 'v' }, infect: { alphaId: 'a', target: 'v' } });
    assert.ok(out.conversions.some((c) => c.id === 'v'), 'witch ward must not stop infection');
    assert.equal(st.players.find((p) => p.id === 'v').role, 'wolf');
    assert.equal(st.flags.witchUsed.wt, undefined, 'ward vs infection does not spend the charge');
    assert.ok(out.audit.some((a) => /infect/i.test(a.detail)), 'audit explains the infection outcome');

    st = { night: 2, players: [P('d', 'doctor'), P('ww', 'white-werewolf'), P('w', 'wolf'), P('v', 'villager')], flags: {} };
    out = resolveNight(st, { heals: { actor: 'd', target: 'w' }, betray: { actor: 'ww', target: 'w' } });
    assert.ok(!out.deaths.some((x) => x.id === 'w' && x.cause === 'betray'), 'Doctor blocks the betray kill');
    assert.notEqual(st.flags.betrayUsed?.ww ?? st.flags.betrayed?.ww, undefined,
      'betray charge is still spent on a blocked valid attempt');
    st.night = 3;
    st.players.find((p) => p.id === 'w').alive = true;
    out = resolveNight(st, { betray: { actor: 'ww', target: 'w' } });
    assert.ok(!out.deaths.some((x) => x.id === 'w' && x.cause === 'betray'), 'blocked attempt still burns the once-per-game betray');
  });
  it('witch ward placed one night triggers on a later maul; curse kill is unblockable', () => {
    let st = { night: 1, players: [P('wt', 'witch'), P('w', 'wolf'), P('v', 'villager')], flags: {} };
    resolveNight(st, { witch: { actor: 'wt', mode: 'ward', target: 'v' } });
    assert.equal(st.flags.witchWards.wt, 'v', 'ward is stored for later nights');
    assert.equal(st.flags.witchUsed.wt, undefined, 'placing a ward is free');
    st.night = 2;
    let out = resolveNight(st, { mauls: ['v'] });
    assert.ok(!out.deaths.some((x) => x.id === 'v'), 'active ward saves its target from the maul');
    assert.equal(st.flags.witchUsed.wt, 'ward', 'triggered ward consumes the charge');
    assert.equal(st.flags.witchWards.wt, undefined, 'triggered ward is removed');
    const wardEntries = (Array.isArray(out.results.witch) ? out.results.witch : [out.results.witch]).filter(Boolean);
    assert.ok(wardEntries.some((e) => e.mode === 'ward' && e.targetId === 'v' && e.role === 'villager'), 'ward result carries the true role for the Witch DM');

    st = { night: 1, players: [P('wt', 'witch'), P('t', 'trapper'), P('x', 'villager')], flags: {} };
    out = resolveNight(st, { witch: { actor: 'wt', mode: 'curse', target: 't' }, trapArmed: 't' });
    assert.ok(out.deaths.some((x) => x.id === 't' && x.cause === 'curse'), 'curse kill cause is curse and trap cannot stop it');
    assert.equal(st.flags.witchUsed.wt, 'curse');

    st = { night: 1, players: [P('wt', 'witch'), P('d', 'doctor'), P('v', 'villager')], flags: {} };
    out = resolveNight(st, { heals: { actor: 'd', target: 'v' }, witch: { actor: 'wt', mode: 'curse', target: 'v' } });
    assert.ok(out.deaths.some((x) => x.id === 'v' && x.cause === 'curse'), 'Doctor heal cannot stop a curse');
  });
  it('cub bonus: 2 targets next night only, then consumed', () => {
    const mk = (bonus) => ({ night: 2, players: [P('w1', 'wolf'), P('w2', 'wolf'), P('a', 'villager'), P('b', 'villager')], flags: { cubBonusArmed: bonus } });
    let out = resolveNight(mk(true), { mauls: ['a', 'b'] });
    assert.ok(out.deaths.some((x) => x.id === 'a'));
    assert.ok(out.deaths.some((x) => x.id === 'b'));
    // consumed: second night with bonus flag unset kills only the first target
    out = resolveNight(mk(false), { mauls: ['a', 'b'] });
    assert.ok(out.deaths.some((x) => x.id === 'a'));
    assert.ok(!out.deaths.some((x) => x.id === 'b'));
  });
  it('cub death arms the 2-maul bonus for the next night', () => {
    // Night 1: pack mauls the cub (unusual but legal) -> bonus armed for next night.
    const st = { night: 1, players: [P('c', 'wolf-cub'), P('w', 'wolf'), P('a', 'villager'), P('b', 'villager')], flags: {} };
    const out = resolveNight(st, { mauls: ['c'] });
    assert.ok(out.deaths.some((d) => d.id === 'c'));
    assert.equal(st.flags.cubBonusArmed, true);
    // Night 2: bonus live — both maul targets die; flag consumed.
    st.night = 2;
    const out2 = resolveNight(st, { mauls: ['a', 'b'] });
    assert.ok(out2.deaths.some((d) => d.id === 'a'));
    assert.ok(out2.deaths.some((d) => d.id === 'b'));
    assert.equal(st.flags.cubBonusArmed, false);
  });
  it('trapper vs maul kills a random (deterministic first) living wolf; trapper survives', () => {
    const st = { night: 1, players: [P('t', 'trapper'), P('w1', 'wolf'), P('w2', 'wolf')], flags: {} };
    const out = resolveNight(st, { trapArmed: 't', mauls: ['t'] });
    assert.ok(aliveIds(st.players).includes('t'));
    assert.equal(out.deaths.filter((d) => d.cause === 'trapper').length, 1);
    assert.ok(out.deaths.some((d) => d.id === 'w1' && d.cause === 'trapper'));
  });
  it('infecting an armed trapper kills the alpha', () => {
    const st = { night: 1, players: [P('a', 'alpha-wolf'), P('t', 'trapper'), P('v', 'villager')], flags: {} };
    const out = resolveNight(st, { trapArmed: 't', infect: { alphaId: 'a', target: 't' } });
    assert.ok(out.deaths.some((d) => d.id === 'a' && d.cause === 'trapper'));
    assert.ok(aliveIds(st.players).includes('t'));
  });
  it('arsonist retaliation fires only with a living doused target; chains', () => {
    const st = {
      night: 1,
      players: [P('ar1', 'arsonist'), P('ar2', 'arsonist'), P('w', 'wolf'), P('c', 'villager')],
      flags: { dousedBy: { ar1: 'ar2', ar2: 'c' } },
    };
    const out = resolveNight(st, { mauls: ['ar1'] });
    assert.ok(out.deaths.some((d) => d.id === 'ar1'));
    assert.ok(out.deaths.some((d) => d.id === 'ar2' && d.cause === 'arsonist'));
    assert.ok(out.deaths.some((d) => d.id === 'c' && d.cause === 'arsonist'));
  });
  it('arsonist dies with no target: no retaliation', () => {
    const st = { night: 1, players: [P('ar', 'arsonist'), P('w', 'wolf'), P('v', 'villager')], flags: {} };
    const out = resolveNight(st, { mauls: ['ar'] });
    assert.ok(out.deaths.some((d) => d.id === 'ar'));
    assert.ok(!out.deaths.some((d) => d.cause === 'arsonist'));
  });
  it('apprentice promotes on permanent mentor death', () => {
    const st = { night: 1, players: [P('seer1', 'seer'), P('app', 'apprentice', true), P('w', 'wolf')], flags: {} };
    st.players.find((p) => p.id === 'app').mentor = 'seer';
    const out = resolveNight(st, { mauls: ['seer1'] });
    assert.ok(out.promotions.some((x) => x.id === 'app' && x.to === 'seer'));
    assert.equal(st.players.find((p) => p.id === 'app').role, 'seer');
  });
  it('infecting a mentored role causes no apprentice promotion', () => {
    const st = { night: 1, players: [P('seer1', 'seer'), P('app', 'apprentice', true), P('a', 'alpha-wolf')], flags: {} };
    st.players.find((p) => p.id === 'app').mentor = 'seer';
    const out = resolveNight(st, { infect: { alphaId: 'a', target: 'seer1' } });
    assert.ok(out.conversions.some((c) => c.id === 'seer1' && c.to === 'wolf'));
    assert.equal(out.promotions.length, 0);
  });
  it('shaman revive of a replaced mentor returns a Villager (§8.2)', () => {
    // Night 1: mentor dies -> apprentice promotes.
    const st = {
      night: 1,
      players: [P('seer1', 'seer'), P('app', 'apprentice', true), P('sh', 'shaman'), P('w', 'wolf')],
      flags: {},
    };
    st.players.find((p) => p.id === 'app').mentor = 'seer';
    resolveNight(st, { mauls: ['seer1'] });
    assert.equal(st.players.find((p) => p.id === 'app').role, 'seer');
    // Night 2: shaman revives the original seer -> Villager.
    st.night = 2;
    const out = resolveNight(st, { revives: { actor: 'sh', target: 'seer1' } });
    assert.ok(out.revived.some((r) => r.id === 'seer1' && r.role === 'villager'));
  });
  it('shaman cannot revive someone killed the same night', () => {
    const st = { night: 1, players: [P('sh', 'shaman'), P('w', 'wolf'), P('v', 'villager')], flags: {} };
    const out = resolveNight(st, { mauls: ['v'], revives: { actor: 'sh', target: 'v' } });
    assert.equal(out.revived.length, 0);
    assert.ok(!aliveIds(st.players).includes('v'));
  });
  it('infect mason keeps lodge by default; revoke is opt-in; tanner strips neutral, arsonist does not', () => {
    let st = { night: 1, players: [P('a', 'alpha-wolf'), P('m', 'mason')], flags: {} };
    let out = resolveNight(st, { infect: { alphaId: 'a', target: 'm' } });
    assert.equal(out.conversions[0].lodgeRevoked, false, 'default keeps the infected Mason in the lodge');

    st = { night: 1, players: [P('a', 'alpha-wolf'), P('m', 'mason')], flags: {}, config: { alphaDoubleAgent: false } };
    out = resolveNight(st, { infect: { alphaId: 'a', target: 'm' } });
    assert.equal(out.conversions[0].lodgeRevoked, true, 'explicit revoke still works');

    st = { night: 1, players: [P('a', 'alpha-wolf'), P('t', 'tanner')], flags: {} };
    out = resolveNight(st, { infect: { alphaId: 'a', target: 't' } });
    assert.equal(out.conversions[0].strippedNeutral, true);
    assert.equal(st.players.find((p) => p.id === 't').role, 'wolf');

    st = { night: 1, players: [P('a', 'alpha-wolf'), P('ar', 'arsonist')], flags: {} };
    out = resolveNight(st, { infect: { alphaId: 'a', target: 'ar' } });
    assert.equal(out.conversions[0].strippedNeutral, false);
    assert.equal(out.conversions[0].to, 'wolf');
    assert.equal(st.players.find((p) => p.id === 'ar').role, 'wolf');
    assert.ok(!out.audit.some((a) => a.event === 'infect' && /neutral win stripped/.test(a.detail ?? a.message ?? '')),
      'arsonist infect must not log a neutral-win strip');
  });
  it('drunk pool exhaustion awakens as Villager', () => {
    const players = [P('d', 'drunk'), P('w', 'wolf')];
    for (const r of ['seer', 'detective', 'doctor', 'witch', 'trapper', 'shaman', 'psychic', 'mayor', 'necromancer', 'mason', 'tanner', 'arsonist']) {
      players.push(P(`x-${r}`, r));
    }
    const st = { night: 3, players, flags: {} };
    const out = resolveNight(st, {});
    assert.equal(out.conversions[0].to, 'villager');
  });
  it('drunk awakens into first unallocated pool role', () => {
    const st = { night: 3, players: [P('d', 'drunk'), P('w', 'wolf'), P('v', 'villager')], flags: {} };
    const out = resolveNight(st, {});
    assert.equal(out.conversions[0].to, 'seer');
  });
  it('silencer applies next-day debuff; forger applies on mauled target', () => {
    const st = { night: 1, players: [P('s', 'silencer-wolf'), P('f', 'forger-wolf'), P('w', 'wolf'), P('v', 'villager')], flags: {} };
    const out = resolveNight(st, { mauls: ['v'], silences: 'v', forges: [{ actor: 'f', target: 'v', text: 'forged!' }] });
    // victim died so silence is moot but recorded; forge applied to maul death
    assert.ok(out.forgedApplied.some((x) => x.target === 'v' && x.text === 'forged!'));
  });
  it('Traitor Wolf betray: refused Night 1, any night from Night 2 onward, once per game total', () => {
    const mk = (night) => ({ night, players: [P('ww', 'white-werewolf'), P('w1', 'wolf'), P('w2', 'wolf'), P('v', 'villager')], flags: {} });
    // Night 1 is refused outright.
    let st = mk(1);
    let out = resolveNight(st, { betray: { actor: 'ww', target: 'w1' } });
    assert.ok(!out.deaths.some((d) => d.cause === 'betray'), 'no betray on Night 1');
    assert.ok(out.audit.some((a) => /from Night 2/.test(a.detail)), 'audit states the Night 2 start');
    // Any night >= 2 works (no every-third-night cadence).
    for (const n of [2, 3, 4, 5]) {
      const s2 = mk(n);
      const o2 = resolveNight(s2, { betray: { actor: 'ww', target: 'w1' } });
      assert.ok(o2.deaths.some((d) => d.id === 'w1' && d.cause === 'betray'), `Night ${n} betray lands`);
    }
    // Once per game total: a second betray on a later night is refused.
    st = mk(2);
    out = resolveNight(st, { betray: { actor: 'ww', target: 'w1' } });
    assert.ok(out.deaths.some((d) => d.id === 'w1' && d.cause === 'betray'));
    st.night = 3;
    out = resolveNight(st, { betray: { actor: 'ww', target: 'w2' } });
    assert.ok(!out.deaths.some((d) => d.id === 'w2' && d.cause === 'betray'), 'second betray night is refused (once per game)');
    // Target must be a living fellow wolf.
    st = mk(2);
    out = resolveNight(st, { betray: { actor: 'ww', target: 'v' } });
    assert.ok(!out.deaths.some((d) => d.id === 'v' && d.cause === 'betray'), 'betray cannot target a non-wolf');
  });
  it('Traitor Wolf betray is optional: skipping it from Night 2 still resolves the night', () => {
    const st = { night: 2, players: [P('ww', 'white-werewolf'), P('w', 'wolf'), P('v', 'villager')], flags: {} };
    const out = resolveNight(st, { mauls: ['v'] });
    assert.ok(out.deaths.some((d) => d.id === 'v' && d.cause === 'maul'), 'pack maul still resolves');
    assert.ok(!out.deaths.some((d) => d.cause === 'betray'), 'no betray happens unless the Traitor submits it');
    assert.ok(st.players.find((p) => p.id === 'w').alive, 'the pack wolf survives');
  });
  it('Traitor Wolf detection: reads Wolf before betray, Not Wolf after; framed still reads Wolf', () => {
    const players = () => [P('dt', 'detective'), P('s', 'seer'), P('ws', 'wolf-seer'), P('ww', 'white-werewolf'), P('w', 'wolf'), P('fr', 'wolf-shaman'), P('v', 'villager')];
    const reads = { attaches: null };
    let st = { night: 1, players: players(), flags: {} };
    let out = resolveNight(st, {
      investigates: { actor: 'dt', targets: ['ww', 'w', 'v'] },
      inspects: { actor: 's', target: 'ww' },
      sniffs: { actor: 'ws', target: 'ww' },
    });
    assert.equal(out.results.seer.ww, 'Wolf', 'before betrayal the Traitor reads Wolf to the Seer');
    assert.equal(out.results.detective.ww, 'Yes', 'before betrayal the Traitor reads Wolf to the Detective');
    assert.equal(out.results.wolfSeer.ww, 'white-werewolf', 'Wolf Seer always gets the exact internal role');
    // Betray on Night 2, then read again on Night 3: detection has flipped.
    st.night = 2;
    out = resolveNight(st, { betray: { actor: 'ww', target: 'w' } });
    assert.ok(out.deaths.some((d) => d.id === 'w' && d.cause === 'betray'));
    st.night = 3;
    out = resolveNight(st, {
      investigates: { actor: 'dt', targets: ['ww', 'v', 's'] },
      inspects: { actor: 's', target: 'ww' },
      sniffs: { actor: 'ws', target: 'ww' },
    });
    assert.equal(out.results.seer.ww, 'Not Wolf', 'after betrayal the Traitor reads Not Wolf to the Seer');
    assert.equal(out.results.detective.ww, 'No', 'after betrayal the Traitor reads Not Wolf to the Detective');
    assert.equal(out.results.wolfSeer.ww, 'white-werewolf', 'Wolf Seer exact role is unchanged after betrayal');
    // Framing forces a Wolf read even after betrayal.
    st.night = 4;
    out = resolveNight(st, {
      frames: 'ww',
      inspects: { actor: 's', target: 'ww' },
    });
    assert.equal(out.results.seer.ww, 'Wolf', 'a framed Traitor still reads Wolf after betrayal');
  });
  it('detective yes/no and wolf-seer exact role', () => {
    const st = { night: 1, players: [P('dt', 'detective'), P('ws', 'wolf-seer'), P('w', 'witch'), P('v', 'villager')], flags: {} };
    const out = resolveNight(st, {
      investigates: { actor: 'dt', targets: ['w', 'v', 'ws'] },
      sniffs: { actor: 'ws', target: 'w' },
    });
    assert.equal(out.results.detective.w, 'Yes');
    assert.equal(out.results.wolfSeer.w, 'witch');
  });
  it('every resolution returns a full audit trail covering all 13 steps', () => {
    const st = { night: 1, players: [P('w', 'wolf'), P('v1', 'villager'), P('v2', 'villager'), P('v3', 'villager')], flags: {} };
    const out = resolveNight(st, { mauls: ['v1'] });
    const steps = new Set(out.audit.map((a) => a.step));
    for (let s = 1; s <= 13; s++) assert.ok(steps.has(s), `missing audit step ${s}`);
  });
});

// ---------- §8.1 win priorities ----------
describe('checkWin priority order (§8.1)', () => {
  it('rule 1: Insurance Fraudster hanged on the rolled night wins instantly', () => {
    const players = [P('t', 'tanner', false), P('w', 'wolf'), P('v', 'villager')];
    const ctx = { night: 2, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], tannerRolls: { t: 2 }, flags: { tannerRolls: { t: 2 } } };
    const r = checkWin(players, ctx);
    assert.equal(r.over, true);
    assert.equal(r.winner, 'tanner');
    assert.match(r.reason, /§8\.1 rule 1/);
  });
  it('rule 1 does not fire on a night kill, a wrong-night hang, or when off', () => {
    const players = [P('t', 'tanner', false), P('w', 'wolf'), P('v', 'villager')];
    const rolls = { tannerRolls: { t: 2 }, flags: { tannerRolls: { t: 2 } } };
    const nightKill = checkWin(players, { night: 2, deaths: [{ id: 't', role: 'tanner', cause: 'maul' }], ...rolls });
    assert.notEqual(nightKill.winner, 'tanner', 'night death on the rolled night never wins');
    const wrongNight = checkWin(players, { night: 3, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], ...rolls });
    assert.notEqual(wrongNight.winner, 'tanner', 'hanging on the wrong night never wins');
    const off = checkWin(players, { night: 2, tannerMode: 'off', deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], ...rolls });
    assert.notEqual(off.winner, 'tanner', 'off disables the Insurance Fraudster win');
  });
  it('rule 1 shared modes (old and new labels) win on a rolled-night hang', () => {
    const players = [P('t', 'tanner', false), P('w', 'wolf'), P('v', 'villager')];
    const rolls = { tannerRolls: { t: 4 }, flags: { tannerRolls: { t: 4 } } };
    for (const mode of ['shared', 'Shared Win on Night 3 Death', 'Shared Win on Rolled-Night Hang']) {
      const r = checkWin(players, { night: 4, tannerMode: mode, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], ...rolls });
      assert.equal(r.winner, 'tanner', mode);
    }
  });
  it('rule 3: Traitor Wolf wins alone once no other living wolves remain (regardless of villagers)', () => {
    const players = [P('ww', 'white-werewolf'), P('v', 'villager'), P('v2', 'villager'), P('v3', 'villager')];
    const r = checkWin(players, { night: 1, deaths: [] });
    assert.equal(r.winner, 'white');
    assert.equal(r.over, true);
  });
  it('rule 2: 0 alive is a draw (beats wolf parity)', () => {
    const players = [P('w', 'wolf', false), P('v', 'villager', false)];
    const r = checkWin(players, { night: 1, deaths: [] });
    assert.equal(r.winner, 'draw');
    assert.equal(r.over, true);
  });
  it('rule 3: Traitor Wolf alone wins solo', () => {
    const players = [P('ww', 'white-werewolf'), P('w', 'wolf', false), P('v', 'villager', false)];
    const r = checkWin(players, { night: 3, deaths: [] });
    assert.equal(r.winner, 'white');
  });
  it('rule 4: village wins with 0 wolves; collaborator alone still village win', () => {
    let r = checkWin([P('c', 'collaborator'), P('v', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.winner, 'village');
    r = checkWin([P('v1', 'villager'), P('v2', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.winner, 'village');
  });
  it('rule 4 counts living white as a wolf (blocks village win)', () => {
    const r = checkWin([P('ww', 'white-werewolf'), P('v', 'villager'), P('v2', 'villager')], { night: 1, deaths: [] });
    assert.notEqual(r.winner, 'village');
  });
  it('arsonist alive is not a solo-neutral win condition', () => {
    let r = checkWin([P('ar', 'arsonist'), P('v', 'villager')], { night: 1, deaths: [] });
    assert.equal(r.winner, 'village');
    r = checkWin([P('ar', 'arsonist'), P('w', 'wolf')], { night: 2, deaths: [] });
    assert.equal(r.winner, 'wolves');
    assert.notEqual(r.winner, 'arsonist');
  });
  it('rule 5: wolf parity wins; white excluded while alive', () => {
    let r = checkWin([P('w', 'wolf'), P('v', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.winner, 'wolves');
    // Traitor alive + 1 pack wolf vs 2 villagers: no wolf parity win while the Traitor lives.
    r = checkWin([P('w', 'wolf'), P('ww', 'white-werewolf'), P('v1', 'villager'), P('v2', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.over, false, 'no wolf parity win while the Traitor Wolf is alive');
    r = checkWin([P('w', 'wolf'), P('ww', 'white-werewolf'), P('v', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.over, false, 'even 1 wolf vs 1 villager is not a parity win while the Traitor lives');
  });
  it('no win mid-game', () => {
    const r = checkWin([P('w', 'wolf'), P('v1', 'villager'), P('v2', 'villager'), P('v3', 'villager')], { night: 1, deaths: [] });
    assert.equal(r.over, false);
    assert.equal(r.winner, null);
  });
  it('resolver night kill of the Insurance Fraudster never triggers the hang win, even on the rolled night', () => {
    const st = { night: 3, players: [P('t', 'tanner'), P('w', 'wolf'), P('v', 'villager')], flags: { tannerRolls: { t: 3 } } };
    const out = resolveNight(st, { mauls: ['t'] });
    assert.ok(out.deaths.some((d) => d.id === 't' && d.cause === 'maul'));
    assert.notEqual(out.win.winner, 'tanner');
  });
});
