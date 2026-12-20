// End-to-end offline game simulation — Discord Werewolf Bot Spec v2.
// node:test, zero network, zero discord login, fake adapters only.
// Wires the REAL modules together via public APIs only:
//   src/engine/{roles,autobalance,resolver,wincheck}
//   src/scheduler/{phases,lifecycle} + src/store/db
//   src/discord/{polls,secrecy,permissions} (+interactions for §1.3)
//   src/ai/narrator + src/social/{rumor,lastwords,help}
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ROLES, isWolfTeamMember, detectsAsWolf } from '../src/engine/roles.js';
import { autoBalance, validateSetup } from '../src/engine/autobalance.js';
import { resolveNight } from '../src/engine/resolver.js';
import { checkWin } from '../src/engine/wincheck.js';
import {
  computeNextFire, dawnLockout, maulConsensus,
  isOverdue, resolveMissedTransitions, etWallToUtcMs, parseETTime,
} from '../src/scheduler/phases.js';
import {
  createLobby, joinLobby, validateStart, provisionPlan,
  cancelGamePlan, modKillPlan, zeroMaulCheck,
} from '../src/scheduler/lifecycle.js';
import { openDb, createMemoryStore } from '../src/store/db.js';
import { buildHangingPoll, applyEclipse, resolveHangingPoll, removeFromPoll } from '../src/discord/polls.js';
import { PUBLIC_ROLES, assertNoSecretRole, buildGameCategoryOverwrites, grantUser } from '../src/discord/secrecy.js';
import {
  applySilence, clearSilence, stripAlive_addDead,
  grantDenAccess, batchWithBackoff,
} from '../src/discord/permissions.js';
import { ephemeralReply, EPHEMERAL_FLAG } from '../src/discord/interactions.js';
import { generateSummary, STATIC_MODEL, renderStaticTemplate } from '../src/ai/narrator.js';
import { canSendRumor, stripPings, auditLog } from '../src/social/rumor.js';
import { setLastWords, getLastWords, resolveDeathMessage } from '../src/social/lastwords.js';
import { getHelp, autocompleteRoles, toHelpResponse, ALL_ROLES } from '../src/social/help.js';

// ---------- harness helpers (no discord, no network) ----------
const P = (id, role, alive = true) => ({ id, role, alive });
const mkAdapter = () => {
  const calls = [];
  return {
    calls,
    async setOverwrite(ch, user, perms) { calls.push({ op: 'set', ch, user, perms }); },
    async deleteOverwrite(ch, user) { calls.push({ op: 'del', ch, user }); },
    async assignRole(user, role) { calls.push({ op: 'assign', user, role }); },
    async removeRole(user, role) { calls.push({ op: 'remove', user, role }); },
  };
};
// lifecycle.js works on display names ("Wolf Shaman"); engine on ids ("wolf-shaman").
const DISPLAY = {
  'wolf-shaman': 'Wolf Shaman', wolf: 'Wolf', seer: 'Seer', detective: 'Detective',
  doctor: 'Doctor', witch: 'Witch', villager: 'Villager', tanner: 'Tanner',
  arsonist: 'Arsonist', assassin: 'Assassin', collaborator: 'Collaborator',
  'wolf-seer': 'Wolf Seer',
};
const auditSteps = (out) => new Set(out.audit.map((a) => a.step));

// =====================================================================
// 1. Seven-player full game: lobby -> night -> morning -> day -> win
// =====================================================================
describe('E2E-1 seven-player full game (§3.2 pre-start -> §5.2 night -> §7.1 morning -> §5.1 day -> §8.1 recheck)', () => {
  const ids = ['w', 's', 'd', 'v1', 'v2', 'v3', 'v4'];
  const roles7 = autoBalance(7); // §3.2 small bracket
  const byUser = Object.fromEntries(ids.map((id, i) => [id, roles7[i]]));

  it('validateStart + autoBalance(7) + validateSetup all green (§3.2 pre-start validation)', () => {
    assert.equal(roles7.length, 7);
    assert.equal(roles7.filter((r) => isWolfTeamMember(r)).length, 1); // 1 wolf-aligned
    assert.equal(roles7.filter((r) => r === 'seer' || r === 'detective').length, 1); // 1 info
    assert.ok(roles7.some((r) => r === 'doctor' || r === 'witch')); // 1 protective
    const v = validateSetup(ids.length, roles7);
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    const displayRoles = Object.fromEntries(ids.map((id) => [id, DISPLAY[byUser[id]]]));
    const s = validateStart({
      players: ids, roles: displayRoles,
      engineValidate: ({ players: plist }) => {
        const r = validateSetup(plist.length, plist.map((id) => byUser[id]));
        return r.ok ? [] : r.errors;
      },
    });
    assert.equal(s.ok, true, JSON.stringify(s.errors));
  });

  it('Night 1: maul kills, heal-on-other misses, frame (st3) poisons inspect (st8), audit covers 13 steps (§5.2)', () => {
    const state = {
      night: 1,
      players: [P('w', 'wolf-shaman'), P('s', 'seer'), P('d', 'doctor'), P('v1', 'villager'), P('v2', 'villager'), P('v3', 'villager'), P('v4', 'villager')],
      flags: {},
    };
    const out = resolveNight(state, {
      mauls: ['v1'], // pack kill
      heals: { actor: 'd', target: 'v2' }, // §5.2 st5 on a DIFFERENT target: no save
      frames: 'v3', // §5.2 st3
      inspects: { actor: 's', target: 'v3' }, // §5.2 st8: framed innocent...
    });
    assert.ok(out.deaths.some((x) => x.id === 'v1' && x.cause === 'maul'));
    assert.equal(out.results.seer.v3, 'Wolf'); // ...reads Wolf: st3 applies before st8
    assert.ok(!state.players.find((p) => p.id === 'v1').alive);
    for (let sN = 1; sN <= 13; sN++) assert.ok(auditSteps(out).has(sN), `missing audit step ${sN}`);
    assert.equal(out.win.over, false); // wolf + 5 alive: game continues
  });

  it('fork: doctor heal on the maul target blocks the kill (§5.2 st5 blocks st6)', () => {
    const state = {
      night: 1,
      players: [P('w', 'wolf-shaman'), P('s', 'seer'), P('d', 'doctor'), P('v1', 'villager'), P('v2', 'villager')],
      flags: {},
    };
    const out = resolveNight(state, { mauls: ['v1'], heals: { actor: 'd', target: 'v1' } });
    assert.ok(!out.deaths.some((x) => x.id === 'v1'));
    assert.ok(state.players.find((p) => p.id === 'v1').alive);
  });

  it('Morning: lastwords embedded in Tier-5 static summary with apiKey:null (§7.1 + §7.2 + §4.1 forge + §6)', async () => {
    setLastWords('e2e-v1', 'The shaman did it — avenge me!');
    assert.equal(getLastWords('e2e-v1'), 'The shaman did it — avenge me!');
    const dm = resolveDeathMessage({ id: 'e2e-v1', name: 'V1', role: 'villager' }, null);
    assert.match(dm.text, /shaman did it/);
    // §4.1 forged text wins over custom last words.
    const forged = resolveDeathMessage({ id: 'e2e-v1', name: 'V1', role: 'villager' }, { text: 'forged!', mode: 'mangle' });
    assert.equal(forged.forged, true);
    assert.equal(forged.roleShown, 'Mangled Beyond Recognition');
    const event = {
      deaths: [{ name: 'V1', revealedRole: 'villager', cause: 'maul', lastWords: getLastWords('e2e-v1') }],
      rumorCount: 1, thwartedAttack: false,
    };
    const out = await generateSummary(event, { apiKey: null }); // zero network: static path
    assert.equal(out.tier, 5);
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.reason, 'no-key');
    assert.match(out.text, /V1/);
    assert.match(out.text, /shaman did it/);
    assert.match(out.text, /maul/);
  });

  it('Rumor mill wiring on Day 1 (§6: gate + ping-strip + admin-only audit)', () => {
    assert.equal(canSendRumor({ isAlive: true, rumorsSentToday: 0 }, { phase: 'day' }).ok, true);
    assert.equal(canSendRumor({ isAlive: true, isSilenced: true }, { phase: 'day', silencerBlocks: true }).reason, 'silenced');
    assert.equal(canSendRumor({ isAlive: false }, { phase: 'day' }).ok, false);
    assert.ok(!stripPings('hi @everyone <@&123>').includes('@everyone'));
    const a = auditLog({ authorId: 'v2', message: 'wolves love v3' });
    assert.equal(a.adminOnly, true);
    assert.equal(a.channel, 'admin-audit');
  });

  it('Day 1: weighted hanging poll hangs the wolf, death rechecked to Village win (§5.1 + §8.1 rule 4)', async () => {
    const alive = ['w', 's', 'd', 'v2', 'v3', 'v4']; // v1 mauled Night 1
    const poll = buildHangingPoll(alive, { mayorId: 's' }); // seer is mayor: weight 2
    assert.equal(poll.weights.s, 2);
    assert.deepEqual(poll.options.sort(), [...alive, 'kill-no-one'].sort());
    const votes = { w: 's', s: 'w', d: 'w', v2: 'w', v3: 'w', v4: 'w' };
    const r = resolveHangingPoll(votes, poll.weights);
    assert.equal(r.reason, 'winner');
    assert.equal(r.hangedId, 'w'); // omniscient village finds the shaman
    const adapter = mkAdapter();
    await stripAlive_addDead(adapter, 'w'); // §8.2 death: -Alive +Dead
    assert.ok(adapter.calls.some((c) => c.op === 'remove' && c.role === 'Alive'));
    assert.ok(adapter.calls.some((c) => c.op === 'assign' && c.role === 'Dead'));
    const players = [
      P('w', 'wolf-shaman', false), P('s', 'seer'), P('d', 'doctor'),
      P('v1', 'villager', false), P('v2', 'villager'), P('v3', 'villager'), P('v4', 'villager'),
    ];
    const win = checkWin(players, { night: 1, deaths: [{ id: 'w', role: 'wolf-shaman' }] });
    assert.equal(win.over, true);
    assert.equal(win.winner, 'village');
    assert.match(win.reason, /§8\.1 rule 4/);
  });

  it('lobby/secrecy/permissions wiring: den, roles, silence, plans (§1.1 §1.2 §2.1 §8.3)', async () => {
    const { lobby } = createLobby('admin1');
    for (const id of ['w', 's', 'd', 'v1', 'v2', 'v3', 'v4']) joinLobby(lobby, id);
    assert.equal(lobby.players.length, 7);
    const displayRoles = { w: 'Wolf Shaman', s: 'Seer', d: 'Doctor', v1: 'Villager', v2: 'Villager', v3: 'Villager', v4: 'Villager' };
    const plan = provisionPlan(lobby.players, displayRoles);
    assert.deepEqual(plan.channels.find((c) => c.name === 'wolf-den').members, ['w']); // §4.1: no collaborator here
    assert.ok(!plan.channels.some((c) => c.name === 'mason-lodge')); // <2 masons: no lodge
    for (const a of plan.assignRoles) for (const r of a.add) assertNoSecretRole(r); // §1.1 guard on every grant
    assert.throws(() => assertNoSecretRole('Seer'), /§1\.1/);
    assert.deepEqual(PUBLIC_ROLES.slice().sort(), ['Alive', 'Dead', 'Werewolf Player']);
    const ow = buildGameCategoryOverwrites('guild1');
    assert.ok(ow[0].deny.includes('ViewChannel')); // §1.2 @everyone deny
    assert.deepEqual(grantUser('w').allow, ['ViewChannel', 'SendMessages']);
    const adapter = mkAdapter();
    await grantDenAccess(adapter, 'den', 'w');
    await applySilence(adapter, 'v2', 'square'); // §1.2 silence = SendMessages Deny only
    assert.ok(adapter.calls.some((c) => c.op === 'set' && (c.perms.Deny ?? []).includes('SendMessages')));
    await clearSilence(adapter, 'v2', 'square'); // delete-based clear, no residue
    assert.ok(adapter.calls.some((c) => c.op === 'del' && c.user === 'v2'));
    const cancel = cancelGamePlan('g1', lobby.players, displayRoles); // §2.1 step 4 abort
    assert.equal(cancel.reveal.find((r) => r.userId === 'w').role, 'Wolf Shaman');
    const mk = modKillPlan('v9', lobby.players, displayRoles); // §8.3 leave-server
    assert.equal(mk.recheckWin, true);
    assert.equal(mk.removeFromPoll, true);
    const inter = { reply: async (opts) => opts };
    const sent = await ephemeralReply(inter, 'You are the Seer.'); // §1.3 fresh ephemeral
    assert.ok((sent.flags & EPHEMERAL_FLAG) !== 0);
  });
});

// =====================================================================
// 2. Wolf-victory game + Collaborator rule (§8.1 rules 4 vs 5)
// =====================================================================
describe('E2E-2 wolf parity victory vs collaborator-alone village win (§8.1 rules 4/5)', () => {
  it('scripted night maul + day mislynch reaches parity -> wolves (§8.1 rule 5)', () => {
    // W wolf, C collaborator, S seer, V1 V2 V3 villagers.
    let state = { night: 1, players: [P('W', 'wolf'), P('C', 'collaborator'), P('S', 'seer'), P('V1', 'villager'), P('V2', 'villager'), P('V3', 'villager')], flags: {} };
    const n1 = resolveNight(state, { mauls: ['V1'] }); // Night 1: pack mauls V1
    assert.ok(n1.deaths.some((d) => d.id === 'V1' && d.cause === 'maul'));
    assert.equal(n1.win.over, false); // W+C=2 < 3 non-wolves: game continues
    const dayAlive = state.players.filter((p) => p.alive).map((p) => p.id); // W C S V2 V3
    const poll = buildHangingPoll(dayAlive);
    const day = resolveHangingPoll({ W: 'V2', C: 'V2', S: 'W', V2: 'S', V3: 'V2' }, poll.weights);
    assert.equal(day.hangedId, 'V2'); // village mislynches: 3 votes on V2 meets min-2
    state.players.find((p) => p.id === 'V2').alive = false;
    const win = checkWin(state.players, { night: 1, deaths: [{ id: 'V2', role: 'villager' }] });
    assert.equal(win.over, true); // W + C (counts §8.1r5) = 2 >= 1 non-wolf (S)
    assert.equal(win.winner, 'wolves');
    assert.match(win.reason, /§8\.1 rule 5/);
  });

  it('Collaborator alone does NOT block the Village win (§8.1 rule 4)', () => {
    const win = checkWin([P('C', 'collaborator'), P('V1', 'villager'), P('V2', 'villager')], { night: 2, deaths: [] });
    assert.equal(win.over, true);
    assert.equal(win.winner, 'village');
    assert.match(win.reason, /Collaborator alone/);
    // ...while a living Traitor Wolf wins alone instead (§8.1 rule 3; village win requires the Traitor dead).
    const blocked = checkWin([P('WW', 'white-werewolf'), P('V1', 'villager')], { night: 1, deaths: [] });
    assert.notEqual(blocked.winner, 'village');
  });
});

// =====================================================================
// 3. Insurance Fraudster rolled-night hang win beats everything (§8.1 rule 1)
describe('E2E-3 Insurance Fraudster rolled-night hang win (§8.1 rule 1)', () => {
  it('hanged on the rolled night wins instantly even at wolf parity (rule 1 first)', () => {
    const players = [P('T', 'tanner', false), P('W', 'wolf'), P('V', 'villager')];
    const r = checkWin(players, { night: 2, deaths: [{ id: 'T', role: 'tanner', cause: 'hanging' }], tannerRolls: { T: 2 }, flags: { tannerRolls: { T: 2 } } });
    assert.equal(r.over, true);
    assert.equal(r.winner, 'tanner');
    assert.match(r.reason, /§8\.1 rule 1/);
  });

  it('mauled on the rolled night does NOT win (control: night death never wins)', () => {
    const state = { night: 3, players: [P('T', 'tanner'), P('W', 'wolf'), P('V', 'villager')], flags: { tannerRolls: { T: 3 } } };
    const out = resolveNight(state, { mauls: ['T'] });
    assert.ok(out.deaths.some((d) => d.id === 'T' && d.role === 'tanner'));
    assert.notEqual(out.win.winner, 'tanner');
  });
});

// =====================================================================
// 4. Termination: omniscient village always ends the game
// =====================================================================
describe('E2E-4 termination: scripted village always finds wolves (§8.1 loop)', () => {
  it('night/day loop ends with a winner in bounded rounds (no infinite game)', () => {
    const ids9 = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
    const r9 = autoBalance(9);
    assert.equal(validateSetup(ids9.length, r9).ok, true);
    const state = { night: 0, players: ids9.map((id, i) => P(id, r9[i])), flags: {} };
    let rounds = 0;
    let win = { over: false, winner: null, reason: '' };
    while (!win.over && rounds < 10) {
      rounds += 1;
      state.night += 1;
      // Night: wolves maul the first living non-wolf (AFK-free pack).
      const victim = state.players.find((p) => p.alive && !isWolfTeamMember(p.role));
      const nz = zeroMaulCheck([{ type: 'maul', targetId: victim.id }]);
      assert.equal(nz.maulOccurs, true);
      const night = resolveNight(state, { mauls: [victim.id] });
      for (let sN = 1; sN <= 13; sN++) assert.ok(auditSteps(night).has(sN));
      win = night.win;
      if (win.over) break;
      // Day: omniscient village (engine roles visible to harness) hangs a wolf.
      const alive = state.players.filter((p) => p.alive).map((p) => p.id);
      const target = state.players.find((p) => p.alive && isWolfTeamMember(p.role)).id;
      const poll = buildHangingPoll(alive);
      const votes = Object.fromEntries(alive.map((id) => [id, target]));
      const day = resolveHangingPoll(votes, poll.weights);
      assert.equal(day.hangedId, target); // unanimous: threshold + no tie
      state.players.find((p) => p.id === target).alive = false;
      win = checkWin(state.players, { night: state.night, deaths: [{ id: target, role: 'unknown' }] });
    }
    assert.equal(win.over, true);
    assert.ok(win.winner);
    assert.ok(rounds <= 10, `took ${rounds} rounds`);
    assert.ok(rounds >= 1);
  });

  it('AFK wolves (0 maul votes) mean no maul (§8.3)', () => {
    assert.deepEqual(zeroMaulCheck([]), { maulOccurs: false, reason: 'afk-no-votes' });
    assert.deepEqual(maulConsensus([]), { consensus: false, victimId: null, reason: 'no-votes' });
  });
});

// =====================================================================
// 5. Mid-game restart: file-backed persistence + missed transitions (§2.2)
// =====================================================================
describe('E2E-5 mid-game restart: crash recovery from file-backed db (§2.2)', () => {
  it('persist game/players/pending-actions/timers, close, reopen intact (§2.2)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-wolf-'));
    const file = path.join(dir, 'game.db');
    try {
      const store = openDb(file);
      assert.equal(store.kind, 'sqlite'); // must be file-backed or reopen proves nothing
      store.createGame({ id: 'g-restart', phase: 'night', morningStartET: '09:00', nightStartET: '21:00' });
      store.addPlayer('g-restart', 'w', 'wolf-shaman');
      store.addPlayer('g-restart', 's', 'seer');
      store.addPlayer('g-restart', 'd', 'doctor');
      store.setAlive('g-restart', 'd', true);
      store.submitAction('g-restart', 1, 'maul', 'w', 's');
      store.submitAction('g-restart', 1, 'heal', 'd', 's');
      const lock = store.lockMaulAtDawn('g-restart', 1); // §5.3 dawn lockout freezes maul
      assert.equal(lock.locked, 1);
      const relock = store.submitAction('g-restart', 1, 'maul', 'w', 'd'); // §8.3 dup-after-lock
      assert.equal(relock.ok, false);
      assert.equal(relock.reason, 'locked');
      const fireAt = new Date(Date.now() + 3600e3).toISOString();
      store.setTimer('g-restart', 'day', fireAt);
      store.close();

      // "Restart": reopen the same file.
      const store2 = openDb(file);
      try {
        assert.equal(store2.getGame('g-restart').phase, 'night');
        const players = store2.getPlayers('g-restart');
        assert.deepEqual(players.map((p) => p.userId).sort(), ['d', 's', 'w']);
        assert.equal(players.find((p) => p.userId === 's').role, 'seer');
        const pending = store2.getPendingActions('g-restart', 1);
        assert.equal(pending.length, 2); // maul + heal survive the restart
        assert.ok(pending.find((a) => a.type === 'maul').locked); // lock bit survives too
        assert.equal(store2.getTimer('g-restart').nextFireAtUTC, fireAt);
        assert.equal(store2.listTimers().length, 1);
        // Overdue timers fire immediately on boot (§2.2 missed transitions).
        const past = [{ gameId: 'g-restart', nextPhase: 'day', nextFireAtUTC: new Date(Date.now() - 60000).toISOString() }];
        const rec = resolveMissedTransitions(Date.now(), past);
        assert.equal(rec.fireNow.length, 1);
        assert.equal(rec.pending.length, 0);
      } finally {
        store2.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('phase math: anchors, dawn lockout, overdue (§2.2 + §5.3)', () => {
    const nowMs = Date.now();
    const morning = parseETTime('09:00', nowMs);
    const before = morning - 60e3;
    const nx = computeNextFire(before, '09:00', '21:00');
    assert.equal(nx.phase, 'day');
    assert.equal(nx.fireAt, morning);
    assert.equal(dawnLockout(morning, 30), morning - 30 * 60e3); // §5.3 30-min lockout
    const mc = maulConsensus([{ type: 'maul', targetId: 'v1' }, { type: 'maul', targetId: 'v1' }]);
    assert.deepEqual(mc, { consensus: true, victimId: 'v1', reason: 'consensus' });
    assert.equal(maulConsensus([{ type: 'maul', targetId: 'a' }, { type: 'maul', targetId: 'b' }]).reason, 'split');
    assert.equal(isOverdue(nowMs, nowMs - 1), true);
    const wall = etWallToUtcMs({ year: 2026, month: 6, day: 15 }, '09:00');
    assert.ok(Number.isFinite(wall));
  });
});

// =====================================================================
// 6. Assassin mid-day kill + arsonist retaliation in a live game (§8.2)
// =====================================================================
describe('E2E-6 assassin + arsonist chain inside a live game (§8.2 + §4.2 + §4.3 + §5.2 st9)', () => {
  const mkGame = () => ({
    night: 1,
    players: [P('A', 'assassin'), P('R', 'arsonist'), P('D', 'villager'), P('W', 'wolf'), P('S', 'seer'), P('V', 'villager')],
    flags: {},
  });

  it('assassin kill mid-day removes victim from poll via clone contract (§8.2)', async () => {
    const state = mkGame();
    const alive = state.players.filter((p) => p.alive).map((p) => p.id);
    const poll = {
      options: [...alive],
      weights: Object.fromEntries(alive.map((id) => [id, 1])),
      votes: { A: 'V', R: 'V', D: 'A', W: 'V', S: 'D', V: 'W' }, // V has 3 votes
    };
    const snapshot = JSON.parse(JSON.stringify(poll));
    const after = removeFromPoll(poll, 'V'); // assassin /assassinate V mid-day
    assert.deepEqual(poll, snapshot); // clone contract: input untouched
    assert.notEqual(after, poll);
    assert.ok(!after.options.includes('V'));
    assert.ok(!('V' in after.weights));
    assert.ok(!('V' in after.votes)); // victim's own vote cancelled
    assert.ok(!Object.values(after.votes).includes('V')); // votes FOR victim dropped
    state.players.find((p) => p.id === 'V').alive = false;
    state.players.find((p) => p.id === 'A').role = 'villager'; // §4.2: assassin becomes Villager
    const help = getHelp('assassin'); // §6 compendium documents the chain
    assert.match(help.edgeNotes, /Arsonist/);
    const win = checkWin(state.players, { night: 1, deaths: [{ id: 'V', role: 'villager' }] });
    assert.equal(win.over, false); // W alive vs 4 non-wolves: game continues
    const adapter = mkAdapter();
    await stripAlive_addDead(adapter, 'V');
    assert.ok(adapter.calls.some((c) => c.op === 'assign' && c.user === 'V' && c.role === 'Dead'));
  });

  it('arsonist mauled at night takes the living doused target down (§5.2 st9 + §4.3)', () => {
    const state = mkGame();
    state.players.find((p) => p.id === 'V').alive = false; // assassinated mid-day (above)
    state.players.find((p) => p.id === 'A').role = 'villager';
    const out = resolveNight(state, {
      mauls: ['R'], // pack mauls the arsonist...
      douseUpdates: [{ actor: 'R', target: 'D' }], // ...who had doused D while alive
    });
    assert.ok(out.deaths.some((d) => d.id === 'R' && d.cause === 'maul'));
    assert.ok(out.deaths.some((d) => d.id === 'D' && d.cause === 'arsonist')); // ...retaliation fires
    for (let sN = 1; sN <= 13; sN++) assert.ok(auditSteps(out).has(sN));
  });

  it('arsonist with no living doused target: no retaliation (§8.2)', () => {
    const state = { night: 2, players: [P('R', 'arsonist'), P('W', 'wolf'), P('V', 'villager')], flags: {} };
    const out = resolveNight(state, { mauls: ['R'] });
    assert.ok(out.deaths.some((d) => d.id === 'R'));
    assert.ok(!out.deaths.some((d) => d.cause === 'arsonist'));
  });
});

// =====================================================================
// 7. Poll edges + help compendium + misc module wiring (§5.1 §4.1 §6)
// =====================================================================
describe('E2E-7 poll edges, eclipse, help compendium (§5.1 §4.1 §6)', () => {
  it('min-threshold and ties hang no one (§5.1)', () => {
    const thin = resolveHangingPoll({ a: 'x' }, { a: 1 });
    assert.equal(thin.hangedId, null);
    assert.equal(thin.reason, 'min-threshold');
    const tied = resolveHangingPoll({ a: 'x', b: 'x', c: 'y', d: 'y' }, {});
    assert.equal(tied.hangedId, null);
    assert.equal(tied.tie, true);
    assert.equal(tied.reason, 'tie-no-lynch');
  });

  it('mayor 2x + eclipse anonymous wolves-2x (§5.1 + §4.1)', () => {
    const poll = buildHangingPoll(['m', 'w', 'a', 'b'], { mayorId: 'm' });
    assert.equal(poll.weights.m, 2);
    assert.equal(poll.anonymous, false);
    const day = resolveHangingPoll({ m: 'x', a: 'x', w: 'y', b: 'y' }, poll.weights);
    assert.equal(day.hangedId, 'x'); // mayor weight breaks the 2-2 tie (3-2)
    assert.equal(resolveHangingPoll({ m: 'x', a: 'x', w: 'y', b: 'y' }, {}).reason, 'tie-no-lynch');
    const ec = applyEclipse({ weights: { w: 1, a: 1 }, options: ['w', 'a'] }, ['w']);
    assert.equal(ec.anonymous, true);
    assert.equal(ec.weights.w, 2); // §4.1 eclipse: living wolves 2x that day
  });

  it('help compendium: role cards, autocomplete cap, ephemeral payload (§6 + §1.3)', () => {
    const card = getHelp('seer');
    assert.equal(card.ephemeral, true);
    assert.equal(card.kind, 'role');
    assert.match(card.alignment, /Village/);
    // GUI-only guidance: open bare /act, choose Inspect in the panel menu.
    assert.match(card.syntax, /Open `\/act` each night, choose Inspect, and pick a player from the menu/);
    assert.doesNotMatch(card.syntax, /ability:/);
    assert.doesNotMatch(card.syntax, /\/act\s+(ability|player|mode|target):/);
    assert.equal(getHelp('predict', {}).kind, 'unknown-role', '/predict is deleted; Predict is panel-only');
    assert.equal(getHelp('forge', {}).kind, 'unknown-role', '/forge is deleted; Forge is panel-only');
    assert.equal(getHelp('act', {}).kind, 'command', 'bare /act help exists');
    const general = getHelp(null, {});
    assert.equal(general.kind, 'general');
    assert.match(general.edgeNotes, /Night Start/, 'general help explains the voting schedule');
    assert.match(general.edgeNotes, /`\/act` opens your action panel/);
    assert.doesNotMatch(general.edgeNotes, /ability:/);
    assert.doesNotMatch(general.edgeNotes, /\/predict\b/);
    assert.doesNotMatch(general.edgeNotes, /\/forge\b/);
    const unknown = getHelp('not-a-role');
    assert.equal(unknown.kind, 'unknown-role');
    const ac = autocompleteRoles('wolf');
    assert.ok(ac.data.choices.length <= 25);
    assert.ok(ac.data.choices.every((c) => c.value.includes('wolf') || c.name.toLowerCase().includes('wolf')));
    assert.ok(ALL_ROLES.length >= 20);
    const resp = toHelpResponse(card);
    assert.ok((resp.data.flags & EPHEMERAL_FLAG) !== 0); // §1.3 ephemeral-first
    // Static template never throws, even on garbage input (§7.1 Tier 5).
    assert.equal(typeof renderStaticTemplate(null), 'string');
  });

  it('role registry flags used by the harness stay consistent (§4)', () => {
    assert.equal(detectsAsWolf('collaborator'), false);
    assert.equal(isWolfTeamMember('collaborator'), true);
    assert.equal(ROLES['mayor'].apprenticeEligible, true);
    assert.equal(ROLES['assassin'].killPower, true);
    // batchWithBackoff retries 429s (§8.3 rate-limit safety for 20+ player games).
    return (async () => {
      let n = 0;
      const out = await batchWithBackoff([1, 2], async (x) => {
        n += 1;
        if (n <= 2) { const e = new Error('slow down'); e.status = 429; throw e; }
        return x * 2;
      }, { baseDelayMs: 1, sleep: async () => {} });
      assert.deepEqual(out, [2, 4]);
    })();
  });
});

// =====================================================================
// 6. Store close: both backends must really close (no silent zombie reads)
// =====================================================================
describe('store close: memory backend releases state and refuses reads like sqlite', () => {
  const seed = (store) => {
    store.createGame({ id: 'g-close', phase: 'night', morningStartET: '09:00', nightStartET: '21:00' });
    store.addPlayer('g-close', 'u1', 'seer');
    store.submitAction('g-close', 1, 'inspect', 'u1', 'u2');
    store.setTimer('g-close', 'day', new Date(Date.now() + 60000).toISOString());
  };

  // Every read and every write must fail the way a finalized sqlite statement
  // does: ERR_INVALID_STATE, not an empty result.
  const expectClosed = (store, label) => {
    assert.throws(
      () => store.getGame('g-close'),
      (err) => {
        assert.equal(err.code, 'ERR_INVALID_STATE', `${label}: getGame code`);
        assert.match(err.message, /not open|finalized/i, `${label}: getGame message`);
        return true;
      },
      `${label}: getGame after close must throw`,
    );
    assert.throws(() => store.getPlayers('g-close'), /not open|finalized/i, `${label}: getPlayers`);
    assert.throws(() => store.listTimers(), /not open|finalized/i, `${label}: listTimers`);
    assert.throws(
      () => store.createGame({ id: 'g-after-close', phase: 'lobby', morningStartET: '09:00', nightStartET: '21:00' }),
      /not open|finalized/i,
      `${label}: createGame`,
    );
  };

  it('sqlite store really closes (control)', () => {
    const store = openDb(':memory:');
    assert.equal(store.kind, 'sqlite');
    seed(store);
    assert.equal(store.getGame('g-close').phase, 'night');
    store.close();
    expectClosed(store, 'sqlite');
  });

  it('memory store really closes: maps released, reads and writes throw', () => {
    const store = createMemoryStore();
    assert.equal(store.kind, 'memory');
    seed(store);
    assert.equal(store.getGame('g-close').phase, 'night');
    assert.equal(store.getPlayers('g-close').length, 1);
    store.close();
    expectClosed(store, 'memory');
    assert.doesNotThrow(() => store.close(), 'close must be idempotent');
  });
});
