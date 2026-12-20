// tests/jesus.test.mjs - Jesus passive resurrection and post-resurrection healing.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { ROLES, getRole } from '../src/engine/roles.js';
import { checkWin } from '../src/engine/wincheck.js';

const GUILD = '111111111111111111';
const FIXED_NOW = Date.parse('2026-12-15T03:00:00Z');

function createFakeIo() {
  const calls = { roles: [], channels: [], sends: [], edits: [], dms: [], deletes: [], grants: [], revokes: [], silences: [], admins: [], relays: [] };
  let n = 0;
  return {
    calls,
    async assignRole(userId, role) { calls.roles.push({ op: 'add', userId, role }); },
    async removeRole(userId, role) { calls.roles.push({ op: 'remove', userId, role }); },
    async createChannel({ name, allow = [] }) { calls.channels.push({ name, allow }); n += 1; return `chan-${name}`; },
    async deleteChannel(name) { calls.deletes.push(name); },
    async grantChannel(userId, name) { calls.grants.push({ userId, name }); },
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage(target, id, payload) { calls.edits.push({ target, id, payload }); },
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async setSilence(userId, on) { calls.silences.push({ userId, on }); return true; },
    async revokeChannel(userId, name) { calls.revokes.push({ userId, name }); },
    async adminsIn(ids) { return calls.admins.filter((id) => ids.includes(id)); },
    async displayNames(ids) { return Object.fromEntries(ids.map((id) => [id, `Player ${String(id).replace(/^u/, '')}`])); },
  };
}

function harness(store = openDb(':memory:'), io = createFakeIo()) {
  const clock = () => FIXED_NOW;
  const setTimeoutFn = () => ({ unref() {} });
  const manager = new GameManager({ store, io, clock, rng: () => 0.42, setTimeoutFn, log: { warn() {}, info() {}, error() {} } });
  manager.apiKey = null;
  return { store, io, manager };
}

async function startGame(manager, players, roles) {
  await manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: players[0], settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  const res = await manager.start({ guildId: GUILD, actorId: players[0], overrides: { roles } });
  assert.equal(res.ok, true, res.content);
}

function userWithRole(store, roleId) {
  return store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).split(':')[0] === roleId)?.userId ?? null;
}

function player(store, userId) {
  return store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === userId) ?? null;
}

describe('jesus role: registry', () => {
  it('is a village passive role that validates and loads', () => {
    const role = getRole('jesus');
    assert.ok(role, 'jesus is registered');
    assert.equal(role.name, 'Jesus');
    assert.equal(role.team, 'village');
    assert.equal(role.alignment, 'village');
    assert.equal(role.wolfTeam, false);
    assert.equal(role.denAccess, false);
    assert.equal(role.killPower, false);
    assert.equal(role.detectsAsWolf, false);
    assert.ok(ROLES.jesus);
  });
});

describe('jesus role: resurrection timing and persistence', () => {
  it('dies, stays dead through three nights, rises at the due dawn across a restart, and can heal', async () => {
    const { store, io, manager } = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'];
    await startGame(manager, players, ['wolf', 'jesus', 'seer', 'doctor', 'villager', 'villager', 'villager']);
    const wolf = userWithRole(store, 'wolf');
    const jesus = userWithRole(store, 'jesus');
    const target = userWithRole(store, 'seer');
    const spare = store.getPlayers(`guild:${GUILD}`).filter((p) => p.role === 'villager').map((p) => p.userId);
    assert.ok(wolf && jesus && target && spare.length === 3);

    // Night 1: the wolf mauls Jesus.
    const maul = await manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [jesus] });
    assert.equal(maul.ok, true, maul.content);
    const dawn1 = await manager.resolveDawn(GUILD);
    assert.equal(dawn1.ok, true, dawn1.content);
    assert.equal(player(store, jesus).alive, false, 'Jesus dies normally first');
    assert.equal(player(store, jesus).role, 'jesus', 'true role stays Jesus after death');
    const jesusReveals = io.calls.sends.map((s) => s.payload?.content ?? '').filter((c) => /Villager|Jesus/.test(c));
    assert.ok(jesusReveals.some((c) => /Villager/.test(c)), 'public death reveal shows Jesus as Villager');
    assert.equal(store.getGame(`guild:${GUILD}`).settings.flags.jesusPending[jesus], 4, 'due at the dawn after night 4');
    assert.equal(store.getGame(`guild:${GUILD}`).settings.flags.jesusResurrected?.[jesus], undefined);
    assert.ok(io.calls.grants.some((g) => g.userId === jesus && g.name === 'graveyard'), 'dead Jesus gets graveyard');
    assert.ok(io.calls.roles.some((r) => r.op === 'add' && r.userId === jesus && r.role === 'Dead'));
    assert.ok(io.calls.dms.some((d) => d.userId === jesus && /dawn after Night 4/.test(d.payload.content)));
    assert.deepEqual(manager.abilitiesFor(GUILD, jesus), [], 'no actions while dead');
    const deadRole = await manager.myrole({ guildId: GUILD, userId: jesus });
    assert.ok(!deadRole.panel || !/act:heal/.test(JSON.stringify(deadRole.panel)), 'no heal panel while dead');

    // Simulate a bot restart: a fresh manager reads the persisted schedule.
    const { manager: restarted } = harness(store, io);

    // Day 1 -> Night 2 -> dawn: still dead, no heal yet.
    assert.equal((await restarted.resolveDay(GUILD)).ok, true);
    assert.equal(store.getGame(`guild:${GUILD}`).settings.run.night, 2);
    await restarted.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [spare[0]] });
    await restarted.resolveDawn(GUILD);
    assert.equal(player(store, jesus).alive, false, 'still dead after night 2');
    assert.deepEqual(restarted.abilitiesFor(GUILD, jesus), []);

    // Night 3 -> dawn: still dead.
    assert.equal((await restarted.resolveDay(GUILD)).ok, true);
    await restarted.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [spare[1]] });
    await restarted.resolveDawn(GUILD);
    assert.equal(player(store, jesus).alive, false, 'still dead after night 3');

    // Night 4 -> dawn: the third night after death, Jesus rises.
    assert.equal((await restarted.resolveDay(GUILD)).ok, true);
    assert.equal(store.getGame(`guild:${GUILD}`).settings.run.night, 4);
    await restarted.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [spare[2]] });
    const dawn4 = await restarted.resolveDawn(GUILD);
    assert.equal(dawn4.ok, true, dawn4.content);
    assert.equal(player(store, jesus).alive, true, 'Jesus rises at the dawn after night 4');
    assert.equal(player(store, jesus).role, 'jesus', 'role stays Jesus');
    const game = store.getGame(`guild:${GUILD}`);
    assert.equal(game.settings.flags.jesusResurrected[jesus], 4);
    assert.equal(game.settings.flags.jesusPending?.[jesus], undefined);
    assert.ok(io.calls.roles.some((r) => r.op === 'add' && r.userId === jesus && r.role === 'Alive'));
    assert.ok(io.calls.roles.some((r) => r.op === 'remove' && r.userId === jesus && r.role === 'Dead'));
    assert.ok(io.calls.revokes.some((r) => r.userId === jesus && r.name === 'graveyard'), 'resurrection revokes graveyard');
    assert.ok(io.calls.sends.some((s) => /rises from the grave after three nights/.test(s.payload?.content ?? '')));
    assert.ok(io.calls.dms.some((d) => d.userId === jesus && /risen again after three nights/.test(d.payload.content)));

    // After rising: heal is offered by /act at night and protects a maul target.
    assert.equal((await restarted.resolveDay(GUILD)).ok, true); // Night 5
    const available = restarted.abilitiesFor(GUILD, jesus).map((a) => a.name);
    assert.ok(available.includes('heal'), 'heal unlocked');
    const risenRole = await restarted.myrole({ guildId: GUILD, userId: jesus });
    assert.equal(risenRole.ok, true);
    assert.equal(risenRole.panel?.select?.customId, 'act:heal', 'action panel offers heal');

    const heal = await restarted.submit({ guildId: GUILD, actorId: jesus, ability: 'heal', targets: [target] });
    assert.equal(heal.ok, true, heal.content);
    await restarted.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [target] });
    const dawn5 = await restarted.resolveDawn(GUILD);
    assert.equal(dawn5.ok, true, dawn5.content);
    assert.equal(player(store, target).alive, true, 'healed target survives the maul');

    // The Doctor repeat-heal rule still applies to Jesus.
    assert.equal((await restarted.resolveDay(GUILD)).ok, true); // Night 6
    await restarted.submit({ guildId: GUILD, actorId: jesus, ability: 'heal', targets: [target] });
    await restarted.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [target] });
    await restarted.resolveDawn(GUILD);
    assert.equal(player(store, target).alive, false, 'same-target repeat heal next night is blocked');
  });

  it('has no heal before rising even while alive, and a hanging also schedules the return', async () => {
    const { store, manager } = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'];
    await startGame(manager, players, ['wolf', 'jesus', 'seer', 'doctor', 'villager', 'villager', 'villager']);
    const wolf = userWithRole(store, 'wolf');
    const jesus = userWithRole(store, 'jesus');
    const villager = userWithRole(store, 'villager');

    // Alive and unrisen Jesus is passive.
    assert.deepEqual(manager.abilitiesFor(GUILD, jesus), []);
    const early = await manager.submit({ guildId: GUILD, actorId: jesus, ability: 'heal', targets: [villager] });
    assert.equal(early.ok, false);
    assert.match(early.content, /not risen yet/i);
    const card = await manager.myrole({ guildId: GUILD, userId: jesus });
    assert.ok(/not risen yet/i.test(card.panel?.content ?? ''), 'panel explains the passive state');

    // Force day and hang Jesus.
    store.markPhase(`guild:${GUILD}`, 'day');
    const alive = store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive && p.userId !== jesus && p.userId !== wolf).map((p) => p.userId);
    for (const v of alive) await manager.vote({ guildId: GUILD, voterId: v, targetId: jesus });
    const day = await manager.resolveDay(GUILD);
    assert.equal(day.ok, true, day.content);
    assert.equal(player(store, jesus).alive, false, 'hanging kills Jesus');
    const game = store.getGame(`guild:${GUILD}`);
    assert.ok(game, 'game continues');
    assert.equal(game.settings.flags.jesusPending[jesus], 4, 'hanging on day/night 1 still due at dawn 4');
    assert.equal(game.settings.run.night, 2, 'next night is night 2');
  });

  it('dead Jesus does not count toward village parity', async () => {
    const withRisen = checkWin([
      { id: 'w', role: 'wolf', alive: true },
      { id: 'j', role: 'jesus', alive: true },
      { id: 'v', role: 'villager', alive: true },
    ], { night: 4, deaths: [] });
    assert.ok(!withRisen?.over, 'living Jesus counts as a villager');
    const withDead = checkWin([
      { id: 'w', role: 'wolf', alive: true },
      { id: 'j', role: 'jesus', alive: false },
      { id: 'v', role: 'villager', alive: true },
    ], { night: 4, deaths: [] });
    assert.equal(withDead?.over, true, 'dead Jesus does not block wolf parity');

    // A pending resurrection must not keep a game alive once parity is reached.
    const { store, manager } = harness();
    await startGame(manager, ['u1', 'u2', 'u3', 'u4'], ['wolf', 'jesus', 'villager', 'villager']);
    const wolf = userWithRole(store, 'wolf');
    const jesus = userWithRole(store, 'jesus');
    const [v1] = store.getPlayers(`guild:${GUILD}`).filter((p) => p.role === 'villager').map((p) => p.userId);
    await manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [jesus] });
    await manager.resolveDawn(GUILD);
    assert.ok(store.getGame(`guild:${GUILD}`), 'game survives while the village still has a living player');
    assert.equal((await manager.resolveDay(GUILD)).ok, true);
    await manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [v1] });
    await manager.resolveDawn(GUILD);
    assert.equal(store.getGame(`guild:${GUILD}`), null, 'pending Jesus does not keep the game going at parity');
  });
});
