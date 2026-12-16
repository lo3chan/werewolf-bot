// WS-SCHEDULER + persistence tests — Spec v2 §2.1, §2.2, §5.3, §8.3.
// Pure functions + :memory: store. Run: node --test tests/scheduler.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import {
  parseETTime,
  parseClockString,
  tzOffsetMinutes,
  computeNextFire,
  dawnLockout,
  maulConsensus,
  buildWitchPingPayload,
  reminderAt,
  resolveMissedTransitions,
} from '../src/scheduler/phases.js';
import {
  createLobby,
  joinLobby,
  leaveLobby,
  validateStart,
  provisionPlan,
  cancelGamePlan,
  modKillPlan,
  zeroMaulCheck,
} from '../src/scheduler/lifecycle.js';

// Reference instants: mid-July 2026 (EDT, UTC-4) vs mid-January 2026 (EST, UTC-5)
const SUMMER_REF = Date.UTC(2026, 6, 15, 12, 0, 0); // 08:00 EDT Jul 15
const WINTER_REF = Date.UTC(2026, 0, 15, 12, 0, 0); // 07:00 EST Jan 15

describe('phases: ET parsing incl DST (§2.2)', () => {
  it('summer EDT offset is -240, winter EST offset is -300', () => {
    assert.equal(tzOffsetMinutes(SUMMER_REF), -240);
    assert.equal(tzOffsetMinutes(WINTER_REF), -300);
  });

  it('same wall time maps to different UTC under EDT vs EST', () => {
    const summerFire = parseETTime('09:00', SUMMER_REF); // 09:00 EDT = 13:00Z
    const winterFire = parseETTime('09:00', WINTER_REF); // 09:00 EST = 14:00Z
    assert.equal(summerFire, Date.UTC(2026, 6, 15, 13, 0, 0));
    assert.equal(winterFire, Date.UTC(2026, 0, 15, 14, 0, 0));
    // Implied zone offset = fire(UTC) − wall-as-UTC: +4h (EDT) vs +5h (EST).
    const summerOff = summerFire - Date.UTC(2026, 6, 15, 9, 0, 0);
    const winterOff = winterFire - Date.UTC(2026, 0, 15, 9, 0, 0);
    assert.equal(winterOff - summerOff, 3600000); // exactly 1h DST delta
  });

  it('night anchor converts correctly (21:00 EST = 02:00Z next day)', () => {
    assert.equal(parseETTime('21:00', WINTER_REF), Date.UTC(2026, 0, 16, 2, 0, 0));
  });

  it('rejects malformed clock strings', () => {
    assert.throws(() => parseClockString('9am'), /invalid time/);
    assert.throws(() => parseClockString('25:00'), /out of range/);
  });
});

describe('phases: next-fire calc (§2.2)', () => {
  it('before morning -> day phase at morning anchor', () => {
    const now = Date.UTC(2026, 0, 15, 12, 0, 0); // 07:00 EST
    const next = computeNextFire(now, '09:00', '21:00');
    assert.equal(next.phase, 'day');
    assert.equal(next.fireAt, Date.UTC(2026, 0, 15, 14, 0, 0));
  });

  it('between anchors -> night phase at night anchor', () => {
    const now = Date.UTC(2026, 0, 15, 16, 0, 0); // 11:00 EST
    const next = computeNextFire(now, '09:00', '21:00');
    assert.equal(next.phase, 'night');
    assert.equal(next.fireAt, Date.UTC(2026, 0, 16, 2, 0, 0));
  });

  it('past night anchor -> tomorrow morning day phase', () => {
    const now = Date.UTC(2026, 0, 16, 5, 0, 0); // 00:00 EST Jan 16
    const next = computeNextFire(now, '09:00', '21:00');
    assert.equal(next.phase, 'day');
    assert.equal(next.fireAt, Date.UTC(2026, 0, 16, 14, 0, 0));
  });
});

describe('phases: dawn lockout + witch ping (§5.3)', () => {
  const morning = Date.UTC(2026, 0, 15, 14, 0, 0);

  it('default 30min lockout math', () => {
    assert.equal(dawnLockout(morning), morning - 30 * 60000);
  });

  it('configurable lockout window', () => {
    assert.equal(dawnLockout(morning, 45), morning - 45 * 60000);
  });

  it('consensus triggers witch ping payload', () => {
    const votes = [
      { type: 'maul', actorId: 'w1', targetId: 'v9' },
      { type: 'maul', actorId: 'w2', targetId: 'v9' },
    ];
    const c = maulConsensus(votes);
    assert.equal(c.consensus, true);
    assert.equal(c.victimId, 'v9');
    const ping = buildWitchPingPayload(c.victimId, dawnLockout(morning), morning);
    assert.equal(ping.kind, 'witch-ping');
    assert.equal(ping.victimId, 'v9');
    assert.match(ping.message, /v9/);
  });

  it('split pack = no consensus; empty pack = AFK no-maul (§8.3)', () => {
    assert.equal(maulConsensus([{ type: 'maul', actorId: 'w1', targetId: 'a' }, { type: 'maul', actorId: 'w2', targetId: 'b' }]).consensus, false);
    const afk = maulConsensus([]);
    assert.equal(afk.consensus, false);
    assert.equal(afk.reason, 'no-votes');
  });

  it('1hr phase-lock reminder ping (§3.1)', () => {
    assert.equal(reminderAt(morning), morning - 3600000);
    assert.equal(reminderAt(morning, 15), morning - 15 * 60000);
  });
});

describe('phases: missed-transition recovery (§2.2 crash recovery)', () => {
  it('restart during night fires overdue morning immediately', () => {
    const morning = Date.UTC(2026, 0, 15, 14, 0, 0);
    const now = morning + 5 * 60000; // 5 min past morning start
    const { fireNow, pending } = resolveMissedTransitions(now, [
      { gameId: 'g1', nextPhase: 'day', nextFireAtUTC: new Date(morning).toISOString() },
    ]);
    assert.equal(fireNow.length, 1);
    assert.equal(fireNow[0].gameId, 'g1');
    assert.equal(fireNow[0].nextPhase, 'day');
    assert.ok(fireNow[0].missedByMs >= 0);
    assert.equal(pending.length, 0);
  });

  it('future timers stay queued; corrupt rows never crash boot', () => {
    const now = Date.UTC(2026, 0, 15, 12, 0, 0);
    const { fireNow, pending } = resolveMissedTransitions(now, [
      { gameId: 'g2', nextPhase: 'night', nextFireAtUTC: new Date(now + 3600000).toISOString() },
      { gameId: 'g3', nextPhase: 'day', nextFireAtUTC: 'not-a-date' },
    ]);
    assert.equal(fireNow.length, 0);
    assert.equal(pending.length, 2);
  });
});

describe('store: persistence (§2.2)', () => {
  it('createGame/getGame/markPhase round-trip, parameterized (no string SQL)', async () => {
    const store = openDb(':memory:');
    store.createGame({ id: 'g1', morningStartET: '09:00', nightStartET: '21:00', settings: { theme: 'Noir' } });
    const g = store.getGame('g1');
    assert.equal(g.phase, 'lobby');
    assert.equal(g.morningStartET, '09:00');
    assert.equal(g.settings.theme, 'Noir');
    // Injection-shaped id must be stored literally, not executed.
    store.createGame({ id: "g2'; DROP TABLE games;--", morningStartET: '09:00', nightStartET: '21:00' });
    assert.ok(store.getGame('g1'));
    store.markPhase('g1', 'night');
    assert.equal(store.getGame('g1').phase, 'night');
    store.close();
  });

  it('addPlayer/removePlayer/setRole', () => {
    const store = openDb(':memory:');
    store.createGame({ id: 'g1', morningStartET: '09:00', nightStartET: '21:00' });
    store.addPlayer('g1', 'u1');
    store.addPlayer('g1', 'u2');
    store.setRole('g1', 'u1', 'Seer');
    let ps = store.getPlayers('g1');
    assert.equal(ps.length, 2);
    assert.equal(ps.find((p) => p.userId === 'u1').role, 'Seer');
    assert.equal(ps.find((p) => p.userId === 'u1').alive, true);
    store.removePlayer('g1', 'u2');
    assert.equal(store.getPlayers('g1').length, 1);
    store.close();
  });

  it('duplicate action overwrites pending until lock (§8.3)', () => {
    const store = openDb(':memory:');
    store.createGame({ id: 'g1', morningStartET: '09:00', nightStartET: '21:00' });
    const first = store.submitAction('g1', 1, 'maul', 'w1', 'victim-a');
    assert.equal(first.ok, true);
    assert.equal(first.overwritten, false);
    const second = store.submitAction('g1', 1, 'maul', 'w1', 'victim-b', { note: 'changed mind' });
    assert.equal(second.ok, true);
    assert.equal(second.overwritten, true);
    assert.equal(second.action.targetId, 'victim-b');
    const pending = store.getPendingActions('g1', 1);
    assert.equal(pending.filter((a) => a.type === 'maul' && a.actorId === 'w1').length, 1);
    store.close();
  });

  it('dawn lock blocks overwrite for maul/infect but not other types (§5.3)', () => {
    const store = openDb(':memory:');
    store.createGame({ id: 'g1', morningStartET: '09:00', nightStartET: '21:00' });
    store.submitAction('g1', 1, 'maul', 'w1', 'victim-a');
    store.submitAction('g1', 1, 'infect', 'alpha', 'victim-b');
    store.submitAction('g1', 1, 'inspect', 'seer1', 'victim-c');
    const res = store.lockMaulAtDawn('g1', 1);
    assert.equal(res.locked, 2);
    const blocked = store.submitAction('g1', 1, 'maul', 'w1', 'victim-z');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'locked');
    assert.equal(blocked.action.targetId, 'victim-a'); // original stands
    const stillOpen = store.submitAction('g1', 1, 'inspect', 'seer1', 'victim-d');
    assert.equal(stillOpen.ok, true);
    assert.equal(stillOpen.action.targetId, 'victim-d');
    store.close();
  });

  it('timers persist for crash recovery', () => {
    const store = openDb(':memory:');
    store.createGame({ id: 'g1', morningStartET: '09:00', nightStartET: '21:00' });
    store.setTimer('g1', 'day', new Date(Date.UTC(2026, 0, 15, 14, 0, 0)).toISOString());
    const t = store.getTimer('g1');
    assert.equal(t.nextPhase, 'day');
    assert.equal(store.listTimers().length, 1);
    store.close();
  });
});

describe('lifecycle: lobby (§2.1)', () => {
  it('createLobby returns embed + join/leave buttons + setup menu', () => {
    const { lobby, embed, joinLeaveButtons, setupMenu } = createLobby('admin1');
    assert.equal(lobby.adminId, 'admin1');
    assert.match(embed.description, /admin1/);
    assert.equal(joinLeaveButtons.length, 2);
    assert.ok(joinLeaveButtons.some((b) => b.customId === 'lobby-join'));
    assert.ok(setupMenu.tabs.includes('Schedule'));
    assert.equal(setupMenu.startButton.customId, 'game-start');
  });

  it('join/leave handlers with duplicates', () => {
    const { lobby } = createLobby('admin1');
    assert.equal(joinLobby(lobby, 'u1').ok, true);
    assert.equal(joinLobby(lobby, 'u1').reason, 'already-joined');
    assert.equal(joinLobby(lobby, 'u2').ok, true);
    assert.equal(leaveLobby(lobby, 'u9').reason, 'not-in-lobby');
    assert.equal(leaveLobby(lobby, 'u1').ok, true);
    assert.deepEqual(lobby.players, ['u2']);
  });
});

describe('lifecycle: startGame validation (§3.2 + engine hook)', () => {
  const roles = (obj) => obj;

  it('blocks < 4 players', () => {
    const r = validateStart({ players: ['a', 'b', 'c'], roles: roles({ a: 'Wolf', b: 'Seer', c: 'Doctor' }) });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('at least 4')));
  });

  it('blocks 0 wolf-aligned killers (Collaborator alone is not a killer)', () => {
    const r = validateStart({
      players: ['a', 'b', 'c', 'd'],
      roles: roles({ a: 'Collaborator', b: 'Seer', c: 'Doctor', d: 'Villager' }),
    });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('killer')));
  });

  it('blocks Apprentice without mentor and solo Mason', () => {
    const r = validateStart({
      players: ['a', 'b', 'c', 'd', 'e'],
      roles: roles({ a: 'Wolf', b: 'Apprentice Seer', c: 'Doctor', d: 'Mason', e: 'Villager' }),
    });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('Apprentice')));
    assert.ok(r.errors.some((e) => e.includes('Mason')));
  });

  it('passes valid setup and merges engine validateSetup errors', () => {
    const good = validateStart({
      players: ['a', 'b', 'c', 'd', 'e', 'f'],
      roles: roles({ a: 'Wolf', b: 'Seer', c: 'Doctor', d: 'Mason', e: 'Mason', f: 'Villager' }),
    });
    assert.equal(good.ok, true);
    const hooked = validateStart({
      players: ['a', 'b', 'c', 'd'],
      roles: roles({ a: 'Wolf', b: 'Seer', c: 'Doctor', d: 'Villager' }),
      engineValidate: () => ['engine: theme pack missing'],
    });
    assert.equal(hooked.ok, false);
    assert.ok(hooked.errors.includes('engine: theme pack missing'));
  });
});

describe('lifecycle: provisioning + cancel + member-leave (§2.1, §1.2, §8.3)', () => {
  const players = ['w1', 'w2', 's1', 'm1', 'm2', 'c1', 'v1'];
  const roleMap = { w1: 'Wolf', w2: 'Alpha Wolf', s1: 'Seer', m1: 'Mason', m2: 'Mason', c1: 'Collaborator', v1: 'Villager' };

  it('provision plan: den without Collaborator, lodge for mason pair, square locked to Alive', () => {
    const plan = provisionPlan(players, roleMap);
    const den = plan.channels.find((c) => c.name === 'wolf-den');
    assert.ok(den.members.includes('w1'));
    assert.ok(!den.members.includes('c1')); // §4.1 Collaborator: /myrole only
    assert.ok(plan.channels.some((c) => c.name === 'mason-lodge' && c.members.length === 2));
    assert.deepEqual(plan.locks, [{ channel: 'village-square', writers: ['Alive'] }]);
    assert.ok(plan.assignRoles.every((a) => a.add.includes('Alive')));
  });

  it('provision plan: solo mason gets no lodge (§3.2 never solo)', () => {
    const plan = provisionPlan(['w1', 'm1'], { w1: 'Wolf', m1: 'Mason' });
    assert.equal(plan.channels.some((c) => c.name === 'mason-lodge'), false);
    assert.ok(plan.channels.some((c) => c.name === 'graveyard'));
  });

  it('cancel plan reveals roles, deletes channels, strips Alive/Dead (§2.1 step 4)', () => {
    const plan = cancelGamePlan('g1', players, roleMap);
    assert.equal(plan.reveal.find((r) => r.userId === 'w1').role, 'Wolf');
    assert.ok(plan.deleteChannels.includes('wolf-den'));
    assert.ok(plan.stripRoles.every((s) => s.remove.includes('Alive') && s.remove.includes('Dead')));
  });

  it('guildMemberRemove -> modkill plan with role reveal + win re-check (§8.3)', () => {
    // discord.js: client.on('guildMemberRemove', …) <= gateway GUILD_MEMBER_REMOVE
    const plan = modKillPlan('w1', players, roleMap);
    assert.equal(plan.modKill, true);
    assert.equal(plan.reveal.role, 'Wolf');
    assert.equal(plan.recheckWin, true);
    assert.ok(!plan.remainingPlayers.includes('w1'));
  });

  it('AFK wolves (zero maul votes) -> no maul (§8.3)', () => {
    assert.equal(zeroMaulCheck([]).maulOccurs, false);
    assert.equal(zeroMaulCheck([{ type: 'maul', actorId: 'w1', targetId: 'v1' }]).maulOccurs, true);
  });
});
