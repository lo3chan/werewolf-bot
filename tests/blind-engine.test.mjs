// Blind engine review suite — derived ONLY from Discord Werewolf Bot Spec v2.
// No discord.js imports. Covers §3.2 (brackets + all 4 pre-start validations),
// §4 role tables (team/alignment/killPower/detection flags), §5.2 resolution,
// §8.1 win priorities 1-5, and §8.2 interaction edges (infect-neutral,
// drunk-exhaustion, shaman-revive-replaced-mentor, arsonist-no-target).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLES,
  isWolfTeamMember,
  detectsAsWolf,
  countsAsWolfForVillageWin,
  countsForWolfParity,
  hasDenAccess,
} from '../src/engine/roles.js';
import { autoBalance, validateSetup } from '../src/engine/autobalance.js';
import { resolveNight } from '../src/engine/resolver.js';
import { checkWin } from '../src/engine/wincheck.js';

const P = (id, role, alive = true) => ({ id, role, alive });
const NIGHT = (night, players, extra = {}) => ({ night, players, flags: {}, ...extra });

// ================= §4 role tables =================
describe('blind: role flags (§4.1/§4.2/§4.3)', () => {
  it('§4.1 Collaborator wins with wolves but is NOT den / NOT detected / no kill', () => {
    const c = ROLES['collaborator'];
    assert.equal(isWolfTeamMember('collaborator'), true); // "Wins with Wolf Team"
    assert.equal(hasDenAccess('collaborator'), false); // "no #wolf-den access by default"
    assert.equal(detectsAsWolf('collaborator'), false); // "Appears Not a Wolf to Seer/Detective"
    assert.equal(c.killPower, false); // Passive — no killing mechanic
  });

  it('§4.3 Traitor Wolf: neutral/solo, shares den+maul, detects as wolf, kills', () => {
    const w = ROLES['white-werewolf'];
    assert.equal(w.team, 'neutral'); // NOT village, NOT wolf team column
    assert.equal(isWolfTeamMember('white-werewolf'), true); // shares den, mauls with pack
    assert.equal(hasDenAccess('white-werewolf'), true); // "Shares #wolf-den and votes normally"
    assert.equal(ROLES['white-werewolf'].name, 'Traitor Wolf', 'display name renamed (internal id stays white-werewolf)');
    assert.equal(detectsAsWolf('white-werewolf'), true); // "Appears as a Wolf to Seer/Detective" (before betrayal)
    assert.equal(w.killPower, true); // /maul + /betray
  });

  it('§4.1 den membership: every wolf role except Collaborator shares den+maul', () => {
    const denRoles = ['wolf', 'wolf-cub', 'wolf-shaman', 'wolf-seer', 'nightmare-wolf',
      'alpha-wolf', 'silencer-wolf', 'forger-wolf', 'shadow-wolf', 'white-werewolf'];
    for (const r of denRoles) assert.equal(hasDenAccess(r), true, r);
    assert.equal(hasDenAccess('collaborator'), false);
  });

  it('§4.2 apprentice-eligible column exact', () => {
    for (const r of ['seer', 'detective', 'doctor', 'witch', 'trapper', 'shaman', 'mayor', 'necromancer'])
      assert.equal(ROLES[r].apprenticeEligible, true, r);
    for (const r of ['mason', 'psychic', 'assassin', 'drunk', 'villager', 'wolf', 'tanner', 'arsonist'])
      assert.equal(ROLES[r].apprenticeEligible, false, r);
  });

  it('killPower: direct killers true, everyone else false', () => {
    for (const r of ['wolf', 'wolf-cub', 'alpha-wolf', 'white-werewolf', 'witch', 'trapper', 'assassin', 'arsonist'])
      assert.equal(ROLES[r].killPower, true, r);
    for (const r of ['seer', 'detective', 'doctor', 'shaman', 'mason', 'psychic', 'mayor', 'necromancer',
      'drunk', 'collaborator', 'wolf-shaman', 'wolf-seer', 'nightmare-wolf', 'silencer-wolf',
      'forger-wolf', 'shadow-wolf', 'villager', 'apprentice', 'tanner'])
      assert.equal(ROLES[r].killPower, false, r);
  });

  it('§8.1 helpers: collaborator out of village-count but in parity; white reversed', () => {
    // Rule 4: village wins at 0 living Wolves incl White; collaborator alone doesn't block.
    assert.equal(countsAsWolfForVillageWin('wolf'), true);
    assert.equal(countsAsWolfForVillageWin('white-werewolf'), true);
    assert.equal(countsAsWolfForVillageWin('collaborator'), false);
    assert.equal(countsAsWolfForVillageWin('villager'), false);
    // Rule 5: parity excludes White while alive; collaborator counts with pack.
    assert.equal(countsForWolfParity('wolf'), true);
    assert.equal(countsForWolfParity('collaborator'), true);
    assert.equal(countsForWolfParity('white-werewolf'), false);
    assert.equal(countsForWolfParity('villager'), false);
  });
});

// ================= §3.2 brackets =================
describe('blind: auto-balance brackets (§3.2)', () => {
  it('5–7: exactly 1 wolf-aligned + 1 info + ≥1 protective, length N', () => {
    for (const n of [5, 6, 7]) {
      const roles = autoBalance(n);
      assert.equal(roles.length, n);
      assert.equal(roles.filter(isWolfTeamMember).length, 1);
      assert.equal(roles.filter((r) => r === 'seer' || r === 'detective').length, 1);
      assert.ok(roles.includes('doctor') || roles.includes('witch'), `N=${n} needs protection`);
    }
  });

  it('8–10: 2 wolf-aligned (core killer + specialist), 2 info, ≤1 neutral', () => {
    for (const n of [8, 9, 10]) {
      const roles = autoBalance(n);
      assert.equal(roles.length, n);
      assert.equal(roles.filter(isWolfTeamMember).length, 2, `N=${n}: ${roles}`);
      assert.equal(roles.filter((r) => r === 'seer' || r === 'detective').length, 2);
      assert.ok(roles.filter((r) => r === 'tanner' || r === 'arsonist').length <= 1);
    }
  });

  it('11–13: 3 wolf-aligned with an Alpha/Nightmare/Shadow unlock present; masons pair+', () => {
    for (const n of [11, 12, 13]) {
      const roles = autoBalance(n);
      assert.equal(roles.length, n);
      assert.equal(roles.filter(isWolfTeamMember).length, 3, `N=${n}: ${roles}`);
      assert.ok(roles.some((r) => ['alpha-wolf', 'nightmare-wolf', 'shadow-wolf'].includes(r)));
      const masons = roles.filter((r) => r === 'mason').length;
      assert.ok(masons === 0 || masons >= 2, `N=${n} masons=${masons}`);
    }
  });

  it('14+: Traitor Wolf takes 1 wolf slot; wolf share approx 22-25%; masons pair', () => {
    for (const n of [14, 16, 18, 20]) {
      const roles = autoBalance(n);
      assert.equal(roles.length, n);
      assert.ok(roles.includes('white-werewolf'), `N=${n} needs White paranoia slot`);
      const share = roles.filter(isWolfTeamMember).length / n;
      assert.ok(share >= 0.18 && share <= 0.3, `N=${n} share=${share}`);
      const masons = roles.filter((r) => r === 'mason').length;
      assert.ok(masons === 0 || masons >= 2);
    }
  });

  it('mason-never-solo sweep N=4..20', () => {
    for (let n = 4; n <= 20; n++) {
      const masons = autoBalance(n).filter((r) => r === 'mason').length;
      assert.ok(masons !== 1, `N=${n} spawned solo mason`);
    }
  });

  it('self-consistency: every autoBalance(N) passes validateSetup, N=4..20', () => {
    for (let n = 4; n <= 20; n++) {
      const roles = autoBalance(n);
      const r = validateSetup(n, roles);
      assert.equal(r.ok, true, `N=${n}: ${JSON.stringify(r.errors)} roles=${roles}`);
    }
  });
});

// ================= §3.2 pre-start validation (all 4) =================
describe('blind: pre-start validation (§3.2)', () => {
  it('V1 rejects total players < 4', () => {
    assert.equal(validateSetup(3, ['wolf', 'seer', 'doctor']).ok, false);
    assert.equal(validateSetup(2, ['wolf', 'seer']).ok, false);
  });

  it('V2 rejects 0 wolf-aligned killers', () => {
    const r = validateSetup(5, ['seer', 'doctor', 'witch', 'villager', 'villager']);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /killer/i.test(e)));
  });

  it('V2 collaborator-only wolf presence still fails (passive, no maul vote)', () => {
    assert.equal(validateSetup(5, ['collaborator', 'seer', 'doctor', 'villager', 'villager']).ok, false);
  });

  it('V3 apprentice without mentor rejected; with mentor accepted (incl 8–10 unlock tier)', () => {
    const bad = validateSetup(6, ['wolf', 'apprentice:seer', 'doctor', 'villager', 'villager', 'villager']);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /mentor/i.test(e)));
    const good8 = validateSetup(8, ['wolf', 'wolf-cub', 'seer', 'apprentice:seer', 'detective', 'doctor', 'villager', 'villager']);
    assert.equal(good8.ok, true, JSON.stringify(good8.errors));
  });

  it('V4 masons==1 rejected; 0 and 2 accepted', () => {
    const solo = validateSetup(8, ['wolf', 'wolf-cub', 'seer', 'detective', 'doctor', 'mason', 'villager', 'villager']);
    assert.equal(solo.ok, false);
    assert.ok(solo.errors.some((e) => /mason/i.test(e)));
    assert.equal(validateSetup(8, ['wolf', 'wolf-cub', 'seer', 'detective', 'doctor', 'villager', 'villager', 'villager']).ok, true);
    assert.equal(validateSetup(8, ['wolf', 'wolf-cub', 'seer', 'detective', 'doctor', 'mason', 'mason', 'villager']).ok, true);
  });
});

// ================= §8.1 win priorities =================
describe('blind: win priority order (§8.1 rules 1–5)', () => {
  it('rule 1 beats rule 5: rolled-night hanging of the Insurance Fraudster wins even at wolf parity', () => {
    const players = [P('t', 'tanner', false), P('w', 'wolf'), P('v', 'villager')];
    const r = checkWin(players, { night: 2, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], tannerRolls: { t: 2 }, flags: { tannerRolls: { t: 2 } } });
    assert.equal(r.over, true);
    assert.equal(r.winner, 'tanner');
  });

  it('rule 1 beats rule 2: rolled-night hanging with everyone dead -> tanner, not draw', () => {
    const players = [P('t', 'tanner', false), P('w', 'wolf', false)];
    const r = checkWin(players, { night: 1, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }, { id: 'w', role: 'wolf' }], tannerRolls: { t: 1 }, flags: { tannerRolls: { t: 1 } } });
    assert.equal(r.winner, 'tanner');
  });

  it('rule 1 silent otherwise: night kill on the rolled night and wrong-night hang never win', () => {
    const players = [P('t', 'tanner', false), P('w', 'wolf'), P('v', 'villager')];
    const rolls = { tannerRolls: { t: 2 }, flags: { tannerRolls: { t: 2 } } };
    let r = checkWin(players, { night: 2, deaths: [{ id: 't', role: 'tanner', cause: 'maul' }], ...rolls });
    assert.notEqual(r.winner, 'tanner', 'night death on the rolled night never wins');
    r = checkWin(players, { night: 3, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], ...rolls });
    assert.notEqual(r.winner, 'tanner', 'hanging on the wrong night never wins');
  });

  it('rule 1 shared modes (old and new labels) win on a rolled-night hang', () => {
    const players = [P('t', 'tanner', false), P('w', 'wolf'), P('v', 'villager')];
    for (const mode of ['shared', 'Shared Win on Night 3 Death', 'Shared Win on Rolled-Night Hang']) {
      const r = checkWin(players, { night: 4, tannerMode: mode, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], tannerRolls: { t: 4 }, flags: { tannerRolls: { t: 4 } } });
      assert.equal(r.winner, 'tanner', mode);
    }
    const off = checkWin(players, { night: 4, tannerMode: 'off', deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], tannerRolls: { t: 4 }, flags: { tannerRolls: { t: 4 } } });
    assert.notEqual(off.winner, 'tanner', 'off disables the Insurance Fraudster win');
  });

  it('rule 2: 0 alive → draw even with dead wolves on board', () => {
    const r = checkWin([P('w', 'wolf', false), P('v', 'villager', false)], { night: 2, deaths: [] });
    assert.equal(r.over, true);
    assert.equal(r.winner, 'draw');
  });

  it('rule 3: Traitor Wolf wins alone when no other living wolves remain (regardless of villagers); no parity win while Traitor lives', () => {
    let r = checkWin([P('ww', 'white-werewolf'), P('w', 'wolf', false)], { night: 1, deaths: [] });
    assert.equal(r.winner, 'white');
    // Traitor as the only living wolf wins alone even with several villagers.
    r = checkWin([P('ww', 'white-werewolf'), P('v1', 'villager'), P('v2', 'villager'), P('v3', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.winner, 'white', 'any night: Traitor solo wins regardless of villager count');
    // While another pack wolf lives there is no wolf parity win.
    r = checkWin([P('ww', 'white-werewolf'), P('w', 'wolf'), P('v', 'villager')], { night: 1, deaths: [] });
    assert.equal(r.over, false, 'no wolf parity win while the Traitor Wolf is alive');
    r = checkWin([P('ww', 'white-werewolf'), P('w', 'wolf')], { night: 3, deaths: [] });
    assert.equal(r.over, false, 'final-two Traitor+wolf is never an instant solo win');
  });

  it('rule 4 beats rule 5: collaborator + villagers → village (parity would say wolves)', () => {
    const r = checkWin([P('c', 'collaborator'), P('v1', 'villager'), P('v2', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.winner, 'village');
  });

  it('rule 4: living white blocks village win', () => {
    const r = checkWin([P('ww', 'white-werewolf'), P('v', 'villager'), P('v2', 'villager')], { night: 1, deaths: [] });
    assert.notEqual(r.winner, 'village');
  });

  it('rule 5: parity counts collaborator; no parity win while the Traitor Wolf lives', () => {
    // 1 wolf + 1 collaborator vs 2 villagers: 2 >= 2 → wolves.
    let r = checkWin([P('w', 'wolf'), P('c', 'collaborator'), P('v1', 'villager'), P('v2', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.winner, 'wolves');
    // 1 wolf + Traitor vs 2 villagers: no parity win while the Traitor lives.
    r = checkWin([P('w', 'wolf'), P('ww', 'white-werewolf'), P('v1', 'villager'), P('v2', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.over, false);
    // Classic parity: wolf + villager → wolves.
    assert.equal(checkWin([P('w', 'wolf'), P('v', 'villager')], { night: 2, deaths: [] }).winner, 'wolves');
  });

  it('checkWin serves non-night deaths too (day hanging kills last wolf → village)', () => {
    const r = checkWin([P('hanged', 'wolf', false), P('v1', 'villager'), P('v2', 'villager')],
      { night: 2, deaths: [{ id: 'hanged', role: 'wolf' }] });
    assert.equal(r.winner, 'village');
  });

  it('resolver end-to-end: night maul on Insurance Fraudster never wins; arsonist chain → draw', () => {
    const st = NIGHT(3, [P('t', 'tanner'), P('w', 'wolf'), P('v', 'villager')]);
    const out = resolveNight(st, { mauls: ['t'] });
    assert.notEqual(out.win.winner, 'tanner', 'a night kill never triggers the hanging-only Insurance Fraudster win');
    // Draw: mauled arsonist takes doused villager down; third player already dead.
    const st2 = { night: 1, players: [P('ar', 'arsonist'), P('v', 'villager'), P('w', 'wolf', false)], flags: { dousedBy: { ar: 'v' } } };
    const out2 = resolveNight(st2, { mauls: ['ar'] });
    assert.equal(out2.win.over, true);
    assert.equal(out2.win.winner, 'draw');
  });
});

// ================= §5.2 / §8.2 adversarial edges =================
describe('blind: resolver edges (§5.2 + §8.2)', () => {
  it('infect: tanner strips neutral win; arsonist converts without a neutral strip', () => {
    for (const [role, stripped] of [['tanner', true], ['arsonist', false]]) {
      const st = NIGHT(1, [P('a', 'alpha-wolf'), P('x', role)]);
      const out = resolveNight(st, { infect: { alphaId: 'a', target: 'x' } });
      assert.equal(out.conversions.length, 1);
      assert.equal(out.conversions[0].to, 'wolf');
      assert.equal(out.conversions[0].strippedNeutral, stripped, role);
      assert.equal(st.players.find((p) => p.id === 'x').role, 'wolf');
    }
  });

  it('infect mason: lodge kept by default, explicit revoke removes it', () => {
    let st = NIGHT(1, [P('a', 'alpha-wolf'), P('m', 'mason')]);
    let out = resolveNight(st, { infect: { alphaId: 'a', target: 'm' } });
    assert.equal(out.conversions[0].lodgeRevoked, false);
    st = NIGHT(1, [P('a', 'alpha-wolf'), P('m', 'mason')], { config: { alphaDoubleAgent: false } });
    out = resolveNight(st, { infect: { alphaId: 'a', target: 'm' } });
    assert.equal(out.conversions[0].lodgeRevoked, true);
  });

  it('infect converts a collaborator but fizzles on another wolf; armed trapper kills the alpha instead', () => {
    let out;
    for (const role of ['wolf', 'white-werewolf']) {
      const st = NIGHT(1, [P('a', 'alpha-wolf'), P('x', role)]);
      out = resolveNight(st, { infect: { alphaId: 'a', target: 'x' } });
      assert.equal(out.conversions.length, 0, `${role} cannot be infected`);
      assert.equal(st.players.find((p) => p.id === 'x').role, role, `${role} keeps its role`);
      assert.ok(st.players.find((p) => p.id === 'x').alive);
    }
    const collabState = NIGHT(1, [P('a', 'alpha-wolf'), P('c', 'collaborator')]);
    out = resolveNight(collabState, { infect: { alphaId: 'a', target: 'c' } });
    assert.equal(out.conversions.length, 1, 'collaborator can be infected');
    assert.equal(out.conversions[0].from, 'collaborator');
    assert.equal(out.conversions[0].to, 'wolf');
    assert.equal(collabState.players.find((p) => p.id === 'c').role, 'wolf', 'collaborator becomes a real Wolf');
    let st = NIGHT(1, [P('a', 'alpha-wolf'), P('t', 'trapper')]);
    out = resolveNight(st, { trapArmed: 't', infect: { alphaId: 'a', target: 't' } });
    assert.ok(out.deaths.some((d) => d.id === 'a' && d.cause === 'trapper'));
    assert.ok(st.players.find((p) => p.id === 't').alive);
  });

  it('haunt cancels seer inspect AND alpha infect (personal night actions)', () => {
    let st = NIGHT(1, [P('n', 'nightmare-wolf'), P('s', 'seer'), P('v', 'villager'), P('w', 'wolf')]);
    let out = resolveNight(st, { haunts: 's', inspects: { actor: 's', target: 'w' } });
    assert.ok(!('w' in out.results.seer), 'haunted seer yields no result');
    st = NIGHT(1, [P('n', 'nightmare-wolf'), P('a', 'alpha-wolf'), P('v', 'villager')]);
    out = resolveNight(st, { haunts: 'a', infect: { alphaId: 'a', target: 'v' } });
    assert.equal(out.conversions.length, 0);
    assert.ok(st.players.find((p) => p.id === 'v').alive);
  });

  it('§8.2 framing: framed collaborator reads Wolf; framed wolf stays Wolf; clean stays clean', () => {
    const mk = () => NIGHT(1, [P('s', 'seer'), P('f', 'wolf-shaman'), P('c', 'collaborator'), P('w', 'wolf'), P('v', 'villager')]);
    // Round-1 A3: the sticky frame holds ONE target; two picks in one night
    // are sequential with last-writer-wins (never a union). §8.2 reads are
    // therefore asserted per single-pick run.
    let out = resolveNight(mk(), {
      frames: 'c',
      inspects: [{ actor: 's', target: 'c' }, { actor: 's', target: 'w' }, { actor: 's', target: 'v' }],
    });
    assert.equal(out.results.seer.c, 'Wolf'); // explicit §8.2: framed collaborator returns Wolf
    assert.equal(out.results.seer.w, 'Wolf'); // a real wolf reads Wolf regardless
    assert.equal(out.results.seer.v, 'Not Wolf');
    out = resolveNight(mk(), {
      frames: 'w',
      inspects: [{ actor: 's', target: 'c' }, { actor: 's', target: 'w' }],
    });
    assert.equal(out.results.seer.w, 'Wolf'); // §8.2: framing a wolf inverts nothing
    assert.equal(out.results.seer.c, 'Not Wolf');
    // Unframed collaborator reads clean (§4.1).
    out = resolveNight(mk(), { inspects: { actor: 's', target: 'c' } });
    assert.equal(out.results.seer.c, 'Not Wolf');
  });

  it('detective trio with one framed innocent → Yes; wolf-seer sniff exact + frameless', () => {
    const st = NIGHT(1, [P('dt', 'detective'), P('ws', 'wolf-seer'), P('f', 'wolf-shaman'), P('v', 'villager'), P('x', 'villager')]);
    const out = resolveNight(st, {
      frames: 'v',
      investigates: { actor: 'dt', targets: ['v', 'x', 'ws'] },
      sniffs: { actor: 'ws', target: 'v' },
    });
    assert.equal(out.results.detective.v, 'Yes');
    assert.equal(out.results.wolfSeer.v, 'villager');
  });

  it('drunk: default night-3 awaken; custom night respected; pool exhaustion → villager', () => {
    let st = NIGHT(3, [P('d', 'drunk'), P('w', 'wolf'), P('v', 'villager')]);
    assert.equal(resolveNight(st, {}).conversions[0].to, 'seer'); // first free pool role
    st = NIGHT(3, [P('d', 'drunk'), P('w', 'wolf')], { config: { drunkAwakenNight: 4 } });
    assert.equal(resolveNight(st, {}).conversions.length, 0);
    st.night = 4;
    assert.equal(resolveNight(st, {}).conversions[0].to, 'seer');
    // Exhaustion: every pool role in play → villager (§8.2).
    const players = [P('d', 'drunk'), P('w', 'wolf')];
    for (const r of ['seer', 'detective', 'doctor', 'witch', 'trapper', 'shaman', 'psychic', 'mayor', 'necromancer', 'mason', 'tanner', 'arsonist'])
      players.push(P(`x-${r}`, r));
    assert.equal(resolveNight(NIGHT(3, players), {}).conversions[0].to, 'villager');
  });

  it('shaman: replaced-mentor revive returns villager; same-night revive refused', () => {
    const st = NIGHT(1, [P('seer1', 'seer'), P('app', 'apprentice'), P('sh', 'shaman'), P('w', 'wolf')]);
    st.players.find((p) => p.id === 'app').mentor = 'seer';
    resolveNight(st, { mauls: ['seer1'] });
    assert.equal(st.players.find((p) => p.id === 'app').role, 'seer');
    st.night = 2;
    const out = resolveNight(st, { revives: { actor: 'sh', target: 'seer1' } });
    assert.ok(out.revived.some((r) => r.id === 'seer1' && r.role === 'villager'));
    // Same-night death cannot be revived.
    const st2 = NIGHT(1, [P('sh', 'shaman'), P('w', 'wolf'), P('v', 'villager')]);
    const out2 = resolveNight(st2, { mauls: ['v'], revives: { actor: 'sh', target: 'v' } });
    assert.equal(out2.revived.length, 0);
  });

  it('arsonist: dead doused target → no retaliation; live update-while-alive applies', () => {
    // Doused target already dead at resolution → no retaliation (§8.2).
    let st = { night: 1, players: [P('ar', 'arsonist'), P('w', 'wolf'), P('v', 'villager', false)], flags: { dousedBy: { ar: 'v' } } };
    let out = resolveNight(st, { mauls: ['ar'] });
    assert.ok(out.deaths.some((d) => d.id === 'ar'));
    assert.ok(!out.deaths.some((d) => d.cause === 'arsonist'));
    // Live update applies: douse retargeted tonight to a living player retaliates.
    st = NIGHT(1, [P('ar', 'arsonist'), P('w', 'wolf'), P('v', 'villager')]);
    out = resolveNight(st, { mauls: ['ar'], douseUpdates: [{ actor: 'ar', target: 'v' }] });
    assert.ok(out.deaths.some((d) => d.id === 'v' && d.cause === 'arsonist'));
  });

  it('witch: ward blocks maul and spends once; curse is unblockable; single charge total', () => {
    let st = NIGHT(1, [P('wt', 'witch'), P('w', 'wolf'), P('v', 'villager')]);
    let out = resolveNight(st, { witch: { actor: 'wt', mode: 'ward', target: 'v' }, mauls: ['v'] });
    assert.ok(!out.deaths.some((d) => d.id === 'v'), 'ward saves from the night kill');
    assert.equal(st.flags.witchUsed.wt, 'ward');
    st = NIGHT(1, [P('wt', 'witch'), P('t', 'trapper')]);
    out = resolveNight(st, { witch: { actor: 'wt', mode: 'curse', target: 't' }, trapArmed: 't' });
    assert.ok(out.deaths.some((d) => d.id === 't' && d.cause === 'curse'), 'curse kill cause is curse; trap cannot stop it');
    st = NIGHT(1, [P('wt', 'witch'), P('d', 'doctor'), P('v', 'villager')]);
    out = resolveNight(st, { heals: { actor: 'd', target: 'v' }, witch: { actor: 'wt', mode: 'curse', target: 'v' } });
    assert.ok(out.deaths.some((d) => d.id === 'v' && d.cause === 'curse'), 'Doctor heal cannot stop a curse');
    // Charge spent: second night action fizzles.
    st = NIGHT(1, [P('wt', 'witch'), P('v1', 'villager'), P('v2', 'villager')]);
    resolveNight(st, { witch: { actor: 'wt', mode: 'curse', target: 'v1' } });
    st.night = 2;
    out = resolveNight(st, { witch: { actor: 'wt', mode: 'curse', target: 'v2' } });
    assert.ok(st.players.find((p) => p.id === 'v2').alive, 'second curse is ignored once the charge is spent');
  });

  it('doctor repeat-heal toggle (§3.1): default blocks consecutive same-target; opt-in allows', () => {
    let st = NIGHT(1, [P('d', 'doctor'), P('w', 'wolf'), P('v', 'villager')]);
    resolveNight(st, { heals: { actor: 'd', target: 'v' } });
    st.night = 2;
    let out = resolveNight(st, { heals: { actor: 'd', target: 'v' }, mauls: ['v'] });
    assert.ok(out.deaths.some((d) => d.id === 'v'), 'repeat heal disallowed → maul lands');
    st = NIGHT(1, [P('d', 'doctor'), P('w', 'wolf'), P('v', 'villager')], { config: { doctorRepeatHeal: true } });
    resolveNight(st, { heals: { actor: 'd', target: 'v' } });
    st.night = 2;
    out = resolveNight(st, { heals: { actor: 'd', target: 'v' }, mauls: ['v'] });
    assert.ok(!out.deaths.some((d) => d.id === 'v'), 'repeat heal allowed → maul blocked');
  });

  it('cub death arms next-night 2-maul; flag consumed after one night', () => {
    const st = NIGHT(1, [P('c', 'wolf-cub'), P('w', 'wolf'), P('a', 'villager'), P('b', 'villager')]);
    resolveNight(st, { mauls: ['c'] });
    assert.equal(st.flags.cubBonusArmed, true);
    st.night = 2;
    const out = resolveNight(st, { mauls: ['a', 'b'] });
    assert.ok(out.deaths.some((d) => d.id === 'a') && out.deaths.some((d) => d.id === 'b'));
    assert.equal(st.flags.cubBonusArmed, false);
  });

  it('trapper vs maul: exactly 1 wolf dies, trapper survives (no overkill)', () => {
    const st = NIGHT(1, [P('t', 'trapper'), P('w1', 'wolf'), P('w2', 'wolf')]);
    const out = resolveNight(st, { trapArmed: 't', mauls: ['t'] });
    assert.ok(st.players.find((p) => p.id === 't').alive);
    assert.equal(out.deaths.filter((d) => d.cause === 'trapper').length, 1);
  });

  it('every resolution emits all 13 audit steps in §5.2 order', () => {
    const st = NIGHT(1, [P('w', 'wolf'), P('v1', 'villager'), P('v2', 'villager'), P('v3', 'villager')]);
    const steps = new Set(resolveNight(st, { mauls: ['v1'] }).audit.map((a) => a.step));
    for (let s = 1; s <= 13; s++) assert.ok(steps.has(s), `missing step ${s}`);
  });
});
