// tests/runtime.test.mjs — execution-layer proof.
//
// These tests are the reason to trust src/runtime/: they drive the FULL spec
// path (lobby -> roles -> night -> dawn -> day -> hanging -> win) through
// GameManager with a fake `io`, so a command that "exists" but never changes
// game state fails here rather than in production. No network, no login.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager, ABILITIES } from '../src/runtime/game.js';
import { buildCommands } from '../src/runtime/commands.js';
import { buildMenuPayload, parseConfigButton, TABS } from '../src/runtime/menu.js';
import { createScheduler } from '../src/runtime/scheduler.js';
import { COMMAND_NAMES } from '../src/index.js';
import { computeNextFire } from '../src/scheduler/phases.js';
import { provisionPlan } from '../src/scheduler/lifecycle.js';
import { resolveNight } from '../src/engine/resolver.js';
import { validateSettings } from '../src/social/config.js';
import { clearLastWords, getLastWords } from '../src/social/lastwords.js';

const GUILD = '111111111111111111';

/** Fake io: records everything GameManager believes it did to Discord. */
function createFakeIo() {
  const calls = { roles: [], channels: [], sends: [], edits: [], dms: [], deletes: [], grants: [], silences: [], admins: [], relays: [] };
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
    async revokeChannel(userId, name) { calls.revoke = calls.revoke ?? []; calls.revoke.push({ userId, name }); },
    async adminsIn(ids) { return calls.admins.filter((id) => ids.includes(id)); },
    // Display names: "Alice", "Bob", ... in deal order, so tests can target by name.
    async displayNames(ids) { return Object.fromEntries(ids.map((id, i) => [id, `Player ${String(id).replace(/^u/, '')}`])); },
  };
}

// 2026-12-15 18:00 UTC = 13:00 ET — before the 21:00 ET Night Start.
// 22:00 ET — inside the Night window, so a fresh game starts in phase `night`
// and the next transition is dawn. (13:00 ET starts now open a day ballot.)
const FIXED_NOW = Date.parse('2026-12-15T03:00:00Z');

function harness({ now = FIXED_NOW } = {}) {
  const store = openDb(':memory:');
  const io = createFakeIo();
  const clock = () => now;
  const timers = [];
  const setTimeoutFn = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; };
  const manager = new GameManager({ store, io, clock, rng: () => 0.42, setTimeoutFn, log: { warn() {}, info() {}, error() {} } });
  manager.apiKey = null; // narrator -> static template tier (no network)
  return { store, io, manager, clock, timers };
}

async function lobbyWith(manager, players) {
  await manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: players[0], settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
}

function roleOf(store, userId) {
  return store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === userId)?.role ?? null;
}

function userWithRole(store, roleId) {
  return store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).split(':')[0] === roleId)?.userId ?? null;
}

describe('runtime: boot safety (io is buffered, not thrown, before the client is ready)', () => {
  it('buffers io calls made before attach and resolves them with the real results, in call order', async () => {
    const store = openDb(':memory:');
    const manager = new GameManager({ store, log: { warn() {} } }); // no io yet: the boot path
    assert.ok(manager.store === store);
    const calls = [];
    const realIo = {
      async send(target, payload) {
        calls.push({ op: 'send', target, payload });
        await new Promise((resolve) => setTimeout(resolve, 1));
        return `msg-${calls.length}`;
      },
      async dm(userId, payload) {
        calls.push({ op: 'dm', userId, payload });
        return `dm-ok-${userId}`;
      },
    };

    // Two calls to the same method plus one to another: all three must land.
    const first = manager.io.send('village-square', { content: 'night falls' });
    const second = manager.io.send('village-square', { content: 'dawn breaks' });
    const third = manager.io.dm('u1', { content: 'you are the seer' });
    assert.equal(calls.length, 0, 'nothing may reach Discord before attach');

    assert.equal(await manager.attachIo(realIo), 3, 'all three buffered calls replay');
    assert.equal(await first, 'msg-1');
    assert.equal(await second, 'msg-2');
    assert.equal(await third, 'dm-ok-u1');
    assert.deepEqual(calls, [
      { op: 'send', target: 'village-square', payload: { content: 'night falls' } },
      { op: 'send', target: 'village-square', payload: { content: 'dawn breaks' } },
      { op: 'dm', userId: 'u1', payload: { content: 'you are the seer' } },
    ]);
    assert.equal(manager.io, realIo, 'the real adapter is installed for later calls');
    assert.equal(await manager.io.send('village-square', { content: 'later' }), 'msg-4', 'post-attach calls go straight through');
  });

  it('a command issued at boot completes after attach instead of throwing', async () => {
    const store = openDb(':memory:');
    const manager = new GameManager({ store, log: { warn() {} } });
    const io = createFakeIo();
    const pendingCreate = manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: 'u1' });
    assert.equal(io.calls.sends.length, 0, 'no send before attach');
    await manager.attachIo(io);
    const res = await pendingCreate;
    assert.equal(res.ok, true);
    assert.equal(store.getGame(`guild:${GUILD}`).phase, 'lobby');
    assert.equal(io.calls.sends.length, 1, 'the lobby announcement landed once');
  });

  it('fails pending buffered calls with a clear error if the manager is disposed first', async () => {
    const store = openDb(':memory:');
    const manager = new GameManager({ store, log: { warn() {} } });
    const pending = manager.io.send('village-square', { content: 'nobody is listening' });
    assert.equal(manager.dispose(), 1);
    await assert.rejects(() => pending, /disposed before the io adapter was attached.*io\.send/);
    // Calls after disposal must not queue forever either.
    await assert.rejects(() => manager.io.dm('u2', {}), /disposed before the io adapter was attached.*io\.dm/);
  });
});

describe('runtime: command surface', () => {
  it('buildCommands() matches the 11 command names exactly', () => {
    const built = buildCommands().map((c) => (typeof c.toJSON === 'function' ? c.toJSON().name : c.name));
    assert.equal(built.length, 11);
    assert.ok(built.includes('act'), '/act is the single ability entry point');
    assert.deepEqual([...built].sort(), [...COMMAND_NAMES].sort());
    for (const b of buildCommands()) {
      const json = b.toJSON();
      assert.ok(json.description && json.description.length > 0, `${json.name} has no description`);
      assert.ok(json.description.length <= 100, `${json.name} description exceeds Discord's 100-char limit`);
    }
  });
});

describe('runtime: lobby -> start', () => {
  it('refuses to start below 4 players', async () => {
    const { manager } = harness();
    await lobbyWith(manager, ['u1', 'u2', 'u3']);
    const res = await manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, false);
    assert.match(res.content, /at least 4/i);
  });

  it('refuses to start when the bot lacks channel/role permissions (no half-provisioning)', async () => {
    const { manager, store, io } = harness();
    io.preflight = async () => ({ ok: false, missing: ['ManageChannels', 'ManageRoles'] });
    await lobbyWith(manager, ['u1', 'u2', 'u3', 'u4', 'u5']);
    const res = await manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, false);
    assert.match(res.content, /ManageChannels/);
    assert.equal(store.getPlayers(`guild:${GUILD}`).every((p) => p.role === null), true, 'no roles may be dealt');
    assert.equal(io.calls.channels.length, 0, 'no channels may be created');
  });

  it('deals roles, provisions private channels and arms the first timer', async () => {
    const { manager, io, store } = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
    await lobbyWith(manager, players);
    const res = await manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, true, res.content);

    const dealt = store.getPlayers(`guild:${GUILD}`);
    assert.equal(dealt.length, 6);
    assert.ok(dealt.every((p) => p.role), 'every player must have a role');
    assert.ok(dealt.some((p) => p.alive));

    const created = io.calls.channels.map((c) => c.name);
    assert.ok(created.includes('wolf-den'), 'wolf-den must be provisioned');
    assert.ok(created.includes('graveyard'), 'graveyard must be provisioned');

    const den = io.calls.channels.find((c) => c.name === 'wolf-den');
    assert.ok(den.allow.length >= 1, 'wolf-den must grant per-user access, never a role');

    assert.ok(io.calls.roles.filter((r) => r.op === 'add' && r.role === 'Alive').length === 6);
    assert.equal(io.calls.dms.length, 6, '§1.3: role cards are delivered privately');

    const timer = store.getTimer(`guild:${GUILD}`);
    assert.ok(timer, 'a phase timer must be persisted');
    // Starting 22:00 ET: next transition is the 09:00 dawn, and the timer kind
    // must say so (the old code armed 'day' for every start, review S8).
    assert.equal(timer.nextPhase, 'day');
    assert.equal(store.getGame(`guild:${GUILD}`).phase, 'night');
  });
});

describe('runtime: night actions', () => {
  let h;
  beforeEach(async () => {
    h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    // Force a known table: 2 wolves, a witch, a seer, rest villagers.
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'wolf-cub', 'seer', 'doctor', 'witch', 'villager', 'villager', 'villager'] },
    });
  });

  it('rejects a maul from a non-wolf and accepts one from a wolf', async () => {
    const wolf = userWithRole(h.store, 'wolf');
    const seer = userWithRole(h.store, 'seer');
    const villager = userWithRole(h.store, 'villager');

    const bad = await h.manager.submit({ guildId: GUILD, actorId: villager, ability: 'maul', targets: [seer] });
    assert.equal(bad.ok, false);
    assert.match(bad.content, /wolf/i);

    const good = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });
    assert.equal(good.ok, true, good.content);
    const pending = h.store.getPendingActions(`guild:${GUILD}`, 1);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].targetId, seer);
  });

  it('§8.3 duplicate maul overwrites the pending choice until lock', async () => {
    const wolf = userWithRole(h.store, 'wolf');
    const seer = userWithRole(h.store, 'seer');
    const doctor = userWithRole(h.store, 'doctor');
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });
    const second = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [doctor] });
    assert.equal(second.ok, true);
    assert.match(second.content, /replaced/i);
    const pending = h.store.getPendingActions(`guild:${GUILD}`, 1);
    assert.equal(pending.length, 1, 'one row per (night, type, actor)');
    assert.equal(pending[0].targetId, doctor);
  });

  it('§5.3 pings the Witch once consensus exists', async () => {
    const wolf = userWithRole(h.store, 'wolf');
    const seer = userWithRole(h.store, 'seer');
    const witch = userWithRole(h.store, 'witch');
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });
    const ping = h.io.calls.dms.find((d) => d.userId === witch && /settled on/.test(d.payload.content));
    assert.ok(ping, 'witch must be pinged at consensus');
  });

  it('gates day-only abilities and role ownership', async () => {
    const wolf = userWithRole(h.store, 'wolf');
    const eclipseAsNight = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'eclipse', targets: [] });
    assert.equal(eclipseAsNight.ok, false, 'eclipse is day-only');

    const seer = userWithRole(h.store, 'seer');
    const wrongRole = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [wolf] });
    assert.equal(wrongRole.ok, true, 'seer may inspect at night');

    const villager = userWithRole(h.store, 'villager');
    const notTheirs = await h.manager.submit({ guildId: GUILD, actorId: villager, ability: 'inspect', targets: [wolf] });
    assert.equal(notTheirs.ok, false);
  });

  it('every ABILITIES entry has a phase and role/team gate', async () => {
    for (const [ability, spec] of Object.entries(ABILITIES)) {
      assert.ok(['night', 'day', 'any'].includes(spec.phase), `${ability} phase`);
      assert.ok(spec.roles === null || Array.isArray(spec.roles), `${ability} roles`);
    }
  });
});

describe('runtime: dawn resolution', () => {
  it('kills the mauled player, moves roles, opens the day poll', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'wolf', 'seer', 'doctor', 'witch', 'villager', 'villager', 'villager'] },
    });
    const wolf = userWithRole(h.store, 'wolf');
    const seer = userWithRole(h.store, 'seer');
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });

    const res = await h.manager.resolveDawn(GUILD);
    assert.equal(res.ok, true, res.content);

    assert.equal(h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === seer).alive, false, 'mauled player must die');
    assert.ok(h.io.calls.roles.some((r) => r.op === 'add' && r.userId === seer && r.role === 'Dead'));
    assert.ok(h.io.calls.roles.some((r) => r.op === 'remove' && r.userId === seer && r.role === 'Alive'));
    assert.ok(h.io.calls.grants.some((g) => g.userId === seer && g.name === 'graveyard'), 'the dead must reach #graveyard');

    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'day');
    const poll = h.io.calls.sends.filter((s) => s.target === 'village-square' && s.payload.buttons?.some((b) => b.customId.startsWith('vote:')));
    assert.equal(poll.length, 1, 'a hanging poll must open');
    assert.ok(poll[0].payload.buttons.every((b) => !b.customId.endsWith(seer)), 'the dead are not candidates');
    assert.equal(h.store.getTimer(`guild:${GUILD}`).nextPhase, 'night');
  });

  it('a split wolf vote produces no maul (§8.3 AFK / split)', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'wolf', 'seer', 'doctor', 'witch', 'villager', 'villager', 'villager'] } });
    const wolves = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.role === 'wolf').map((p) => p.userId);
    const others = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.role !== 'wolf').map((p) => p.userId);
    await h.manager.submit({ guildId: GUILD, actorId: wolves[0], ability: 'maul', targets: [others[0]] });
    await h.manager.submit({ guildId: GUILD, actorId: wolves[1], ability: 'maul', targets: [others[1]] });

    await h.manager.resolveDawn(GUILD);
    const dead = h.store.getPlayers(`guild:${GUILD}`).filter((p) => !p.alive);
    assert.equal(dead.length, 0, 'split vote kills nobody');
  });
});

describe('runtime: day -> night -> win', () => {
  it('hangs the plurality and ends the game when the last wolf dies', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
    const wolf = userWithRole(h.store, 'wolf');
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId);

    // Force the day phase (night 1 has no death of interest here).
    h.store.markPhase(`guild:${GUILD}`, 'day');
    for (const voter of alive.filter((id) => id !== wolf)) await h.manager.vote({ guildId: GUILD, voterId: voter, targetId: wolf });

    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);
    // The game row AND its player rows are deleted on a win, so assert the
    // hanging from the announcement rather than from a row that no longer exists.
    const hanged = h.io.calls.sends.map((s) => s.payload.content ?? '').find((c) => /hangs/.test(c));
    assert.ok(hanged && hanged.includes(wolf), 'the wolf must be the one hanged');
    assert.equal(h.store.getGame(`guild:${GUILD}`), null, 'finished game is cleaned up');
    assert.equal(h.store.getPlayers(`guild:${GUILD}`).length, 0, 'player rows are cascaded away');
    // The new closing epilogue may also name the winning side; the banner is
    // the post that carries the win wording without the Epilogue headline.
    const banners = h.io.calls.sends.filter(
      (s) => /Village wins/i.test(s.payload.content ?? '') && !String(s.payload.content).startsWith('**Epilogue**'),
    );
    assert.equal(banners.length, 1, 'the village win banner must be posted');
    assert.ok(h.io.calls.deletes.includes('wolf-den'), 'private channels are deleted on game end');
  });

  it('keeps playing when the hanging does not end the game', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'wolf', 'seer', 'doctor', 'witch', 'villager', 'villager', 'villager'] } });
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const wolf = userWithRole(h.store, 'wolf');
    const voters = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive && p.userId !== wolf).map((p) => p.userId);
    for (const v of voters) await h.manager.vote({ guildId: GUILD, voterId: v, targetId: wolf });

    await h.manager.resolveDay(GUILD);
    const game = h.store.getGame(`guild:${GUILD}`);
    assert.ok(game, 'game must still exist');
    assert.equal(game.phase, 'night');
    assert.equal(game.settings.run.night, 2, 'night counter advances');
    assert.equal(h.store.getTimer(`guild:${GUILD}`).nextPhase, 'day');
  });

  it('§8.2 assassinate kills instantly in either phase', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'wolf', 'assassin', 'doctor', 'witch', 'villager', 'villager', 'seer'] } });
    const assassin = userWithRole(h.store, 'assassin');
    const wolf = userWithRole(h.store, 'wolf');
    const res = await h.manager.assassinate({ guildId: GUILD, actorId: assassin, targetId: wolf });
    assert.equal(res.ok, true, res.content);
    assert.equal(h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === wolf).alive, false);
  });
});

describe('runtime: membership + persistence', () => {
  it('§8.3 mod-kills a member who leaves mid-game', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    const victim = h.store.getPlayers(`guild:${GUILD}`)[0].userId;
    const res = await h.manager.memberLeft({ guildId: GUILD, userId: victim });
    assert.equal(res.ok, true);
    assert.equal(h.store.getPlayers(`guild:${GUILD}`).length, 5);
    assert.ok(h.io.calls.sends.some((s) => /left the village/i.test(s.payload.content ?? '')));
  });

  it('settings survive a store reopen (flags + run state are persisted)', async () => {
    const { manager, store } = harness();
    await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: { morningStartET: '08:30' } });
    manager._patchRun(GUILD, { night: 4 });
    manager._patchFlags(GUILD, { counts: { 'maul:u1': 2 } });
    const game = store.getGame(`guild:${GUILD}`);
    assert.equal(game.settings.morningStartET, '08:30');
    assert.equal(game.settings.run.night, 4);
    assert.equal(game.settings.flags.counts['maul:u1'], 2);
  });

  it('scheduler fires an overdue transition on boot recovery', async () => {
    const h = harness({ now: FIXED_NOW });
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    const timer = h.store.getTimer(`guild:${GUILD}`);
    assert.ok(timer);

    // Reopen a scheduler with the clock pushed past the stored transition.
    const later = Date.parse(timer.nextFireAtUTC) + 60_000;
    const scheduler = createScheduler({ manager: h.manager, store: h.store, clock: () => later, log: { warn() {}, info() {}, error() {} } });
    const rec = await scheduler.recover();
    assert.equal(rec.firedNow, 1, 'the overdue transition must fire immediately');
    // Started 22:00 ET, so the overdue transition is the 09:00 dawn; the game
    // then sits in `day` with a Night Start armed next.
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'day');
    assert.equal(h.store.getTimer(`guild:${GUILD}`).nextPhase, 'night');
    scheduler.stopAll();
  });
});

describe('spec conformance: secrecy + config wiring', () => {
  it('§1.2 silences apply a SendMessages deny at dawn and clear it at Night Start', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });

    await h.manager._syncSilences(GUILD, ['u2', 'u3']);
    assert.deepEqual(
      h.io.calls.silences.filter((s) => s.on).map((s) => s.userId).sort(),
      ['u2', 'u3'],
      'each silenced player needs a real per-user overwrite',
    );

    await h.manager._syncSilences(GUILD, []);
    assert.deepEqual(
      h.io.calls.silences.filter((s) => s.on === false).map((s) => s.userId).sort(),
      ['u2', 'u3'],
      'Night Start must remove the overwrite',
    );
  });

  it('no Admin-bypass warning: the secret rooms are private threads now', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5']);
    h.io.calls.admins = ['u3'];
    const res = await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, true, res.content);
    assert.doesNotMatch(res.content, /Admin-bypass/);
  });

  it('§1.3 relays den chatter sanitized, on a 15-45 minute delay', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'psychic', 'seer', 'doctor', 'villager', 'villager'] },
    });
    assert.equal(h.manager._game(GUILD).phase, 'night', 'relay only exists at night');
    const psychic = userWithRole(h.store, 'psychic');
    const wolf = userWithRole(h.store, 'wolf');

    const out = await h.manager.handleDenMessage({
      guildId: GUILD,
      authorId: wolf,
      content: 'kill <@' + psychic + '> tonight @here :custom_emote:',
    });
    assert.equal(out.relayed, 1);
    const relay = h.manager.pendingRelays[0];
    assert.equal(relay.userId, psychic);
    assert.doesNotMatch(relay.text, /<@/, 'mentions must be stripped');
    assert.doesNotMatch(relay.text, /@here/, 'pings must be stripped');
    const wait = h.timers.at(-1).ms;
    assert.ok(wait >= 15 * 60000 && wait <= 45 * 60000, `delay ${wait} outside the 15-45 min window`);
  });

  it('§3.1 every admin-menu toggle reaches runtime state (menu is not decoration)', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5']);
    const set = (key, value) => h.manager.setSetting({ guildId: GUILD, key, value });
    for (const [key, value, expect] of [
      ['voteMode', 'anon', 'anon'],
      ['reminderPing', 'true', true],
      ['aiEnabled', 'false', false],
      ['maxRumorsPerDay', '0', 0],
      ['silencerBlocksRumor', 'false', false],
      ['doctorRepeat', 'true', true],
      ['forgerMode', 'Mangle Role Reveal', 'Mangle Role Reveal'],
    ]) {
      const res = await set(key, value);
      assert.equal(res.ok, true, `${key}: ${res.content}`);
    }
    const s = h.manager._game(GUILD).settings;
    assert.equal(s.voteMode, 'anon');
    assert.equal(s.reminderPing, true);
    assert.equal(s.aiEnabled, false);
    assert.equal(s.rumorCfg.maxPerDay, 0);
    assert.equal(s.rumorCfg.silencerBlocks, false);
    assert.equal(s.config.doctorRepeatHeal, true);
    assert.equal(s.config.forgerMode, 'Mangle Role Reveal');
  });
});

describe('runtime: §3 setup menu + §5.1 large ballot', () => {
  it('§3 renders a select-menu tab switcher with toggle buttons per tab', () => {
    const p = buildMenuPayload({ board: {}, phase: 'lobby' }, 'Roles');
    assert.equal(p.select.customId, 'cfgmenu:tab');
    assert.deepEqual(p.select.options.map((o) => o.value), TABS);
    assert.ok(p.buttons.length > 0, 'each tab must expose toggles');
    assert.ok(p.buttons.every((b) => b.customId.startsWith('cfg:Roles:')), 'toggle ids carry their tab');
    assert.match(p.embed.description, /Trapper charges/);
  });

  it('§3 locks the panel once Start has been pressed', () => {
    const p = buildMenuPayload({ board: {}, phase: 'day' }, 'Voting');
    assert.equal(p.buttons.length, 0);
    assert.match(p.embed.description, /locked/);
  });

  it('§3 toggle ids parse back to a setSetting key/value', () => {
    assert.deepEqual(parseConfigButton('cfg:Rumor:rumorEnabled:off'), { tab: 'Rumor', key: 'rumorEnabled', value: 'false' });
    assert.deepEqual(parseConfigButton('cfg:Voting:publicBallot:on'), { tab: 'Voting', key: 'voteMode', value: 'public' });
    assert.equal(parseConfigButton('vote:123'), null);
  });

  it('§5.1 switches to a dropdown ballot above 8 living players (Kill No One keeps its own row)', async () => {
    const h = harness();
    const many = Array.from({ length: 26 }, (_, i) => `p${i + 1}`);
    await lobbyWith(h.manager, many);
    const roles = ['wolf', 'wolf', 'wolf', 'wolf', 'wolf', 'seer', 'doctor', 'witch', 'trapper', 'mayor',
      ...Array.from({ length: 16 }, () => 'villager')];
    const started = await h.manager.start({ guildId: GUILD, actorId: 'p1', overrides: { roles } });
    assert.equal(started.ok, true, started.content);

    await h.manager._openVote(GUILD);
    const poll = h.io.calls.sends.filter((s) => s.target === 'village-square' && s.payload.embed?.title === 'Hanging Vote').at(-1);
    assert.ok(poll, 'a hanging ballot must post');
    assert.equal(poll.payload.select?.customId, 'vote');
    assert.equal(poll.payload.select.options.length, 26, 'every living player is in the dropdown');
    assert.equal(poll.payload.buttons.length, 1, 'only Kill No One uses the reserved button row');
    assert.equal(poll.payload.buttons[0].customId, 'vote:kill-no-one');
    assert.equal(poll.payload.buttons[0].style, 'Success');
    assert.equal(poll.payload.buttons[0].newRow, true);
  });
});

describe('spec conformance: §8.2 / §8.3 edge cases', () => {
  it('§8.2 an instant kill cancels the victim\u2019s vote and pending night action', async () => {
    const h = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
    await lobbyWith(h.manager, players);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'assassin', 'seer', 'doctor', 'villager', 'villager'] },
    });
    const doctor = userWithRole(h.store, 'doctor');
    const assassin = userWithRole(h.store, 'assassin');
    const wolf = userWithRole(h.store, 'wolf');

    await h.manager.submit({ guildId: GUILD, actorId: doctor, ability: 'heal', targets: [wolf] });
    await h.manager._openVote(GUILD);
    await h.manager.vote({ guildId: GUILD, voterId: doctor, targetId: wolf });

    const deleted = [];
    const realDelete = h.store.deleteActionsByActor.bind(h.store);
    h.store.deleteActionsByActor = (g, n, id) => { deleted.push(id); return realDelete(g, n, id); };

    const res = await h.manager.assassinate({ guildId: GUILD, actorId: assassin, targetId: doctor });
    assert.equal(res.ok, true, res.content);
    assert.deepEqual(deleted, [doctor], 'the victim\u2019s pending action must be cancelled');
    const votes = h.manager._run(h.manager._game(GUILD)).pollVotes ?? {};
    assert.equal(votes[doctor], undefined, 'a corpse must not keep a vote in the poll');
  });

  it('§8.3 starting a large game batches role writes with backoff', async () => {
    const h = harness();
    const calls = [];
    h.io.assignRolesBulk = async (pairs) => { calls.push(pairs.length); return []; };
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.deepEqual(calls, [6], 'bulk path must be used exactly once for the Alive grant');
    assert.equal(h.io.calls.roles.filter((r) => r.role === 'Alive').length, 0, 'no unbatched Alive writes');
  });
});

describe('spec conformance: §5.2 steps 10-11 (revive, promotion)', () => {
  it('§5.2 a Shaman revive restores @Alive and drops @Dead', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager', 'villager'] },
    });
    const seer = userWithRole(h.store, 'seer');
    h.store.setAlive(`guild:${GUILD}`, seer, false);

    await h.manager._applyRevives(GUILD, [{ id: seer, role: 'seer' }]);

    assert.equal(h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === seer).alive, true);
    assert.ok(h.io.calls.roles.some((r) => r.op === 'add' && r.userId === seer && r.role === 'Alive'));
    assert.ok(h.io.calls.roles.some((r) => r.op === 'remove' && r.userId === seer && r.role === 'Dead'));
  });

  it('§5.2 an Apprentice promotion rewrites the role and notifies the player', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'apprentice:seer', 'doctor', 'villager', 'villager'] },
    });
    const apprentice = h.store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).startsWith('apprentice'))?.userId;

    await h.manager._applyPromotions(GUILD, [{ id: apprentice, from: 'apprentice:seer', to: 'seer' }]);

    assert.equal(roleOf(h.store, apprentice), 'seer');
    assert.ok(h.io.calls.dms.some((d) => d.userId === apprentice && /now the \*\*Seer\*\*/i.test(d.payload.content)));
  });
});

describe('spec conformance: §4.2 necromancer', () => {
  it('a living Necromancer is granted #graveyard at start (not only on death)', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'necromancer', 'seer', 'doctor', 'villager', 'villager'] },
    });
    const necro = userWithRole(h.store, 'necromancer');
    assert.ok(
      h.io.calls.grants.some((g) => g.userId === necro && g.name === 'graveyard'),
      'living necromancer must reach #graveyard',
    );
  });
});

describe('runtime: command access control', () => {
  it('every registered command has an access level (no unclassified surface)', async () => {
    const { COMMAND_ACCESS } = await import('../src/runtime/access.js');
    const names = buildCommands().map((c) => c.toJSON().name);
    const missing = names.filter((n) => !COMMAND_ACCESS[n]);
    assert.deepEqual(missing, [], `unclassified commands: ${missing.join(', ')}`);
    assert.equal(names.length, COMMAND_NAMES.length);
  });

  it('admin commands are hidden behind Manage Server; player commands are not global-permission gated', () => {
    const built = buildCommands();
    const byName = new Map(built.map((c) => [c.toJSON().name, c.toJSON()]));
    for (const admin of ['game', 'config']) {
      assert.ok(byName.get(admin).default_member_permissions, `/${admin} must require Manage Server`);
    }
    for (const player of ['act', 'myrole', 'rumor', 'lastwords', 'taunt', 'predict']) {
      assert.equal(byName.get(player).default_member_permissions, undefined,
        `/${player} is role-scoped in-guild, not permission-bit scoped`);
    }
    assert.equal(byName.get('help').default_member_permissions, undefined, '/help stays public');
  });

  it('the player-role overwrite set covers the /act entry point and the social commands', async () => {
    const { playerCommandNames, adminCommandNames } = await import('../src/runtime/access.js');
    const players = new Set(playerCommandNames());
    for (const n of ['act', 'myrole', 'lastwords', 'rumor', 'taunt', 'predict']) {
      assert.ok(players.has(n), `${n} must be player-scoped`);
    }
    // No per-ability command is left in the surface or the overwrite set,
    // except /predict: the one approved ability that is also a command.
    for (const n of ['maul', 'inspect', 'heal', 'witch', 'eclipse', 'assassinate']) {
      assert.ok(!players.has(n), `${n} must not be a slash command any more`);
    }
    assert.deepEqual(adminCommandNames().sort(), ['close', 'config', 'game', 'phase']);
    assert.ok(!players.has('help'), '/help must stay public');
  });

  it('server-side: an ability from a non-participant is refused even if the command is visible', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    const res = await h.manager.submit({ guildId: GUILD, actorId: 'stranger', ability: 'maul', targets: ['u2'] });
    assert.equal(res.ok, false);
    assert.match(res.content, /not in this game/i);
  });
});

describe('spec conformance: night outcomes reach Discord', () => {
  it('§2.2 a night death posts role + last words, not just a body count', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager', 'villager'] },
    });
    const wolf = userWithRole(h.store, 'wolf');
    const seer = userWithRole(h.store, 'seer');
    await h.manager.lastwords({ guildId: GUILD, actorId: seer, text: 'Avenge me, the Doctor sleeps.' });
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });

    await h.manager.resolveDawn(GUILD);

    const announcements = h.io.calls.sends
      .filter((s) => s.target === 'village-square')
      .map((s) => s.payload.content ?? '');
    const death = announcements.find((c) => c.includes(`<@${seer}>`) && c.includes('found dead'));
    assert.ok(death, 'a death announcement must post');
    assert.match(death, /\*\*Role:\*\* Seer/, 'the dead player\'s role is revealed');
    assert.match(death, /Avenge me, the Doctor sleeps\./, 'last words are embedded (§6)');
  });

  it('§6 last words persist across a restart (cleared in-memory copy still prints)', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager', 'villager'] },
    });
    const wolf = userWithRole(h.store, 'wolf');
    const seer = userWithRole(h.store, 'seer');
    await h.manager.lastwords({ guildId: GUILD, actorId: seer, text: 'Remember the cellar door.' });
    // Simulate a bot restart: the in-memory store is empty, the DB copy is not.
    clearLastWords(seer);
    assert.equal(getLastWords(seer), null);
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.lastWordsBy?.[seer], 'Remember the cellar door.');
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });
    await h.manager.resolveDawn(GUILD);
    const announcements = h.io.calls.sends
      .filter((s) => s.target === 'village-square')
      .map((s) => s.payload.content ?? '');
    const death = announcements.find((c) => c.includes(`<@${seer}>`) && c.includes('found dead'));
    assert.ok(death);
    assert.match(death, /Remember the cellar door\./);
  });

  it('§8.2 death revokes the mason lodge and wolf den, granting only the graveyard', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'mason', 'mason', 'seer', 'villager', 'villager'] },
    });
    const wolf = userWithRole(h.store, 'wolf');
    const mason = userWithRole(h.store, 'mason');
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [mason] });
    await h.manager.resolveDawn(GUILD);
    assert.ok(h.io.calls.revoke?.some((r) => r.userId === mason && r.name === 'mason-lodge'),
      'dead mason is removed from #mason-lodge');
    assert.ok(h.io.calls.revoke?.some((r) => r.userId === mason && r.name === 'wolf-den'),
      'dead player loses #wolf-den too');
    assert.ok(h.io.calls.grants.some((g) => g.userId === mason && g.name === 'graveyard'),
      'dead player keeps #graveyard');
  });

  it('§4.1 an Alpha Wolf infection converts the target and moves den access', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['alpha-wolf', 'mason', 'mason', 'seer', 'villager', 'villager'] },
    });
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const masons = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.role === 'mason').map((p) => p.userId);
    const victim = masons[0];

    const sub = await h.manager.submit({ guildId: GUILD, actorId: alpha, ability: 'infect', targets: [victim] });
    assert.equal(sub.ok, true, sub.content);
    await h.manager.resolveDawn(GUILD);

    assert.equal(roleOf(h.store, victim), 'wolf', 'the infected player becomes a standard Wolf');
    assert.ok(
      h.io.calls.grants.some((g) => g.userId === victim && g.name === 'wolf-den'),
      'the infected player gets #wolf-den access',
    );
    assert.ok(
      h.io.calls.revoke?.some?.((g) => g.userId === victim && g.name === 'mason-lodge') !== false,
      'mason lodge is revoked unless Double-Agent Mode (§8.2)',
    );
    assert.ok(h.io.calls.dms.some((d) => d.userId === victim && /turned/i.test(d.payload.content)),
      'the converted player is told privately');
  });

  it('witch ward cannot stop an infection and does not spend the charge; witch is not pinged', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['alpha-wolf', 'wolf', 'witch', 'seer', 'doctor', 'villager', 'villager', 'villager'] },
    });
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const wolf = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.role === 'wolf').userId;
    const witch = userWithRole(h.store, 'witch');
    const victim = userWithRole(h.store, 'seer');
    const decoy = userWithRole(h.store, 'doctor');

    const save = await h.manager.submit({ guildId: GUILD, actorId: witch, ability: 'witch', mode: 'ward', targets: [victim] });
    assert.equal(save.ok, true, save.content);
    const maul = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [decoy] });
    assert.equal(maul.ok, true, maul.content);
    h.io.calls.dms.length = 0;
    const sub = await h.manager.submit({ guildId: GUILD, actorId: alpha, ability: 'infect', targets: [victim] });
    assert.equal(sub.ok, true, sub.content);
    await h.manager._maybeWitchPing(GUILD, { atLockout: false });
    assert.ok(!h.io.calls.dms.some((d) => d.userId === witch && /settled on/.test(d.payload.content)),
      'witch is not pinged with an infection or replaced maul target');
    await h.manager.resolveDawn(GUILD);

    assert.equal(roleOf(h.store, victim), 'wolf', 'infection still converts through the ward');
    assert.deepEqual(h.store.getGame(`guild:${GUILD}`).settings.flags.witchUsed ?? {}, {}, 'ward vs infection does not consume the charge');
  });

  it('withholds the witch ping while a living Alpha can still infect, and never pings on an infection night', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['alpha-wolf', 'wolf', 'witch', 'seer', 'doctor', 'villager', 'villager', 'villager'] },
    });
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const wolf = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.role === 'wolf').userId;
    const witch = userWithRole(h.store, 'witch');
    const victim = userWithRole(h.store, 'seer');

    h.io.calls.dms.length = 0;
    const maul = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    assert.equal(maul.ok, true, maul.content);
    assert.ok(
      !h.io.calls.dms.some((d) => d.userId === witch && /settled on/.test(d.payload.content)),
      'no early ping naming a target the Alpha might still infect',
    );

    const infect = await h.manager.submit({ guildId: GUILD, actorId: alpha, ability: 'infect', targets: [victim] });
    assert.equal(infect.ok, true, infect.content);
    await h.manager._maybeWitchPing(GUILD, { atLockout: true });
    assert.ok(
      !h.io.calls.dms.some((d) => d.userId === witch && /settled on/.test(d.payload.content)),
      'no ping at lockout when infection is pending',
    );
  });

  it('sends the withheld witch ping at lockout when no infection is submitted', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['alpha-wolf', 'wolf', 'witch', 'seer', 'doctor', 'villager', 'villager', 'villager'] },
    });
    const wolf = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.role === 'wolf').userId;
    const witch = userWithRole(h.store, 'witch');
    const victim = userWithRole(h.store, 'seer');

    h.io.calls.dms.length = 0;
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    assert.ok(
      !h.io.calls.dms.some((d) => d.userId === witch && /settled on/.test(d.payload.content)),
      'ping is deferred until the lockout',
    );
    await h.manager._maybeWitchPing(GUILD, { atLockout: true });
    assert.ok(
      h.io.calls.dms.some((d) => d.userId === witch && /settled on/.test(d.payload.content)),
      'ping fires at lockout once infection is ruled out',
    );
  });
});

describe('spec conformance: §4.1 Forger Wolf', () => {
  it('a forged last words + mangled reveal replace the real ones', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'forger-wolf', 'seer', 'doctor', 'villager', 'villager'] },
    });
    const wolf = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.role === 'wolf')?.userId;
    const forger = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.role === 'forger-wolf')?.userId;
    const seer = userWithRole(h.store, 'seer');

    await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'lastwords', targets: [], text: 'placeholder' }).catch(() => {});
    await h.manager.lastwords({ guildId: GUILD, actorId: seer, text: 'The Doctor is the wolf, I swear it.' });
    const forge = await h.manager.submit({
      guildId: GUILD,
      actorId: forger,
      ability: 'forge',
      targets: [seer],
      text: 'I was the Wolf all along.',
      mode: 'mangle',
    });
    assert.equal(forge.ok, true, forge.content);
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });

    await h.manager.resolveDawn(GUILD);

    const death = h.io.calls.sends
      .map((s) => s.payload.content ?? '')
      .find((c) => c.includes(`<@${seer}>`) && c.includes('found dead'));
    assert.ok(death, 'the death announcement must post');
    assert.match(death, /Mangled Beyond Recognition/, 'mangle mode hides the role');
    assert.match(death, /I was the Wolf all along\./, 'the forged text replaces the real last words');
    assert.doesNotMatch(death, /The Doctor is the wolf/, 'the real words must not leak');
  });
});

describe('regressions: four-way review round 2', () => {
  it('a day-time start opens a ballot and arms Night Start (not a 24h day)', async () => {
    const h = harness({ now: Date.parse('2026-12-15T18:00:00Z') }); // 13:00 ET
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    const res = await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, true, res.content);
    assert.equal(h.store.getTimer(`guild:${GUILD}`).nextPhase, 'night');
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'day');
    assert.ok(
      h.io.calls.sends.some((s) => s.payload.embed?.title === 'Hanging Vote'),
      'the ballot opens immediately for a day-time start',
    );
  });

  it('§5.1 all 6-8 living players appear on the ballot (was truncated to 5)', async () => {
    const h = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8'];
    await lobbyWith(h.manager, players);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    await h.manager._openVote(GUILD);
    const poll = h.io.calls.sends.filter((s) => s.payload.embed?.title === 'Hanging Vote').pop();
    const ids = (poll.payload.buttons ?? []).map((b) => b.customId.replace('vote:', ''));
    assert.deepEqual(ids.slice().sort(), [...players, 'kill-no-one'].sort(), 'every candidate plus Kill No One must be votable');
  });

  it('§4.2 the Seer actually receives their reading', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager', 'villager'] },
    });
    const wolf = userWithRole(h.store, 'wolf');
    const seer = userWithRole(h.store, 'seer');
    await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [wolf] });
    await h.manager.resolveDawn(GUILD);

    const reading = h.io.calls.dms.find((d) => d.userId === seer && /reading/i.test(d.payload.content ?? ''));
    assert.ok(reading, 'the Seer must be told their result');
    assert.match(reading.payload.content, /Wolf/i);
  });

  it('§4.2 the Assassin demotes, kills once, and takes the corpse off the ballot', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['assassin', 'wolf', 'doctor', 'villager', 'villager', 'villager', 'villager'] },
    });
    const killer = userWithRole(h.store, 'assassin');
    const first = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId !== killer && p.role === 'villager').userId;
    const second = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId !== killer && p.userId !== first && p.role === 'villager').userId;

    await h.manager._openVote(GUILD);
    const bystander = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.alive && p.userId !== killer && p.userId !== first).userId;
    await h.manager.vote({ guildId: GUILD, voterId: bystander, targetId: first });

    const r1 = await h.manager.assassinate({ guildId: GUILD, actorId: killer, targetId: first });
    assert.equal(r1.ok, true, r1.content);
    assert.equal(roleOf(h.store, killer), 'villager', '§4.2: the Assassin becomes a Villager');
    const run = h.store.getGame(`guild:${GUILD}`).settings.run;
    assert.ok(!Object.values(run.pollVotes ?? {}).includes(first), 'votes FOR the corpse are purged');

    const r2 = await h.manager.assassinate({ guildId: GUILD, actorId: killer, targetId: second });
    assert.equal(r2.ok, false, 'the instant kill is once per game');
  });

  it('§5.1 eclipse doubles living wolf votes in the live ballot', async () => {
    const h = harness({ now: Date.parse('2026-12-15T18:00:00Z') }); // day
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['shadow-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager'] },
    });
    const shadow = userWithRole(h.store, 'shadow-wolf');
    const res = await h.manager.eclipse({ guildId: GUILD, actorId: shadow });
    assert.equal(res.ok, true, res.content);
    const run = h.store.getGame(`guild:${GUILD}`).settings.run;
    assert.equal(run.pollWeights?.[shadow], 2, 'the shadow wolf counts double after the eclipse');
    // ...and the weight must actually reach the tally, not just the run state.
    const target = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.alive && p.userId !== shadow).userId;
    await h.manager.vote({ guildId: GUILD, voterId: shadow, targetId: target });
    const day = await h.manager.resolveDay(GUILD);
    assert.equal(day.ok, true, day.content);
    assert.ok(
      h.io.calls.sends.some((s) => /hangs/i.test(s.payload.content ?? '') && (s.payload.content ?? '').includes(target)),
      'one shadow-wolf vote must be enough to hang with weight 2',
    );
  });

  it('§8.1 an Insurance Fraudster hanged on the rolled night wins on the spot', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'tanner', 'seer', 'villager', 'villager', 'villager'] },
    });
    const tanner = userWithRole(h.store, 'tanner');
    // Pin the 1d4 roll to 3 so the day-after-Night-3 hanging is the winner.
    const rolls = h.store.getGame(`guild:${GUILD}`).settings.flags.tannerRolls ?? {};
    rolls[tanner] = 3;
    h.store.updateSettings(`guild:${GUILD}`, { flags: { tannerRolls: rolls } });
    // A hanging only happens in the day phase; simulate the Night 3 morning.
    h.store.markPhase(`guild:${GUILD}`, 'day');
    h.manager._patchRun(GUILD, { night: 3 });
    const voters = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive && p.userId !== tanner).map((p) => p.userId);
    for (const v of voters) await h.manager.vote({ guildId: GUILD, voterId: v, targetId: tanner });
    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);
    assert.equal(res.content, 'Game over: tanner.', 'the win token stays tanner');
    assert.ok(
      h.io.calls.sends.some((s) => /The Insurance Fraudster wins/.test(s.payload.content ?? '')),
      'the Insurance Fraudster banner must be posted',
    );
  });

  it('§1.2 a silenced player cannot /rumor', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['silencer-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager'] },
    });
    const silencer = userWithRole(h.store, 'silencer-wolf');
    const victim = userWithRole(h.store, 'seer');
    await h.manager.submit({ guildId: GUILD, actorId: silencer, ability: 'silence', targets: [victim] });
    await h.manager.resolveDawn(GUILD);

    const row = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === victim);
    assert.ok(row.silencedUntil, 'the store must record the silence, not just Discord');
    const rumor = await h.manager.rumor({ guildId: GUILD, actorId: victim, text: 'the doctor is a wolf' });
    assert.equal(rumor.ok, false, 'a silenced player may not start a rumor');
  });

  it('§8.3 repeating a once-per-game action overwrites instead of burning the charge', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['alpha-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager'] },
    });
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const a = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive && p.role === 'villager').map((p) => p.userId);
    const first = await h.manager.submit({ guildId: GUILD, actorId: alpha, ability: 'infect', targets: [a[0]] });
    const second = await h.manager.submit({ guildId: GUILD, actorId: alpha, ability: 'infect', targets: [a[1]] });
    assert.equal(first.ok, true, first.content);
    assert.equal(second.ok, true, 'a second call the same night replaces the first');
    const third = await h.manager.submit({ guildId: GUILD, actorId: alpha, ability: 'infect', targets: [a[0]] });
    assert.equal(third.ok, true, 'still fine — one charge, many overwrites');
  });

  it('§3.1 trapper charges come from the board config, not a hard 1', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['trapper', 'wolf', 'seer', 'villager', 'villager', 'villager'], config: { trapperCharges: 2 } },
    });
    const trapper = userWithRole(h.store, 'trapper');
    const t1 = await h.manager.submit({ guildId: GUILD, actorId: trapper, ability: 'trap', targets: [] });
    await h.manager.resolveDawn(GUILD);
    h.store.markPhase(`guild:${GUILD}`, 'night');
    h.manager._patchRun(GUILD, { night: 2 });
    const t2 = await h.manager.submit({ guildId: GUILD, actorId: trapper, ability: 'trap', targets: [] });
    assert.equal(t1.ok, true, t1.content);
    assert.equal(t2.ok, true, 'a second charge must be allowed when trapperCharges is 2');
  });
});

describe('regressions: a failed Discord write cannot brick the game', () => {
  it('§8.3 a poll that fails to post still leaves a live, advancing game', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });

    // Every send to the village now throws (rate limit, missing channel, ...).
    const realSend = h.io.send;
    h.io.send = async (target, payload) => {
      if (target === 'village-square') throw new Error('Discord 500: upstream error');
      return realSend.call(h.io, target, payload);
    };

    const res = await h.manager.resolveDawn(GUILD);
    assert.equal(res.ok, true, 'dawn must not throw on a failed poll');
    const game = h.store.getGame(`guild:${GUILD}`);
    assert.equal(game.phase, 'day');
    const timer = h.store.getTimer(`guild:${GUILD}`);
    assert.ok(timer && timer.nextPhase === 'night', 'the next transition must still be armed');
  });

  it('a select ballot rejected by Discord falls back to buttons and still opens', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u9', 'u10']);
    const started = await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager', 'villager', 'villager', 'villager', 'villager', 'villager'] },
    });
    assert.equal(started.ok, true, started.content);
    const realSend = h.io.send;
    h.io.send = async (target, payload) => {
      if (target === 'village-square' && payload.select) throw new Error('Discord 400: invalid select component');
      return realSend.call(h.io, target, payload);
    };
    const res = await h.manager.resolveDawn(GUILD);
    assert.equal(res.ok, true);
    const poll = h.io.calls.sends.filter((s) => s.payload.embed?.title === 'Hanging Vote').at(-1);
    assert.ok(poll, 'the ballot must post through the button fallback');
    assert.equal(poll.payload.select, undefined);
    assert.ok(poll.payload.buttons.some((b) => b.customId.startsWith('vote:')), 'button ballot carries the candidates');
    assert.ok(h.manager._run(h.manager._game(GUILD)).pollMessageId, 'the live poll id is recorded');
  });

  it('a failed ballot schedules automatic recovery and posts once Discord returns', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    const realSend = h.io.send;
    let broken = true;
    h.io.send = async (target, payload) => {
      if (broken && target === 'village-square') throw new Error('Discord 500: upstream error');
      return realSend.call(h.io, target, payload);
    };
    await h.manager.resolveDawn(GUILD);
    const scheduled = h.timers.splice(0).map((t) => t.ms);
    assert.deepEqual(scheduled, [30000, 120000, 300000, 900000], 'ballot recovery timers are armed');
    broken = false;
    const recovered = await h.manager.recoverDayPoll(GUILD);
    assert.equal(recovered, true);
    const poll = h.io.calls.sends.filter((s) => s.payload.embed?.title === 'Hanging Vote').at(-1);
    assert.ok(poll, 'recovery posts the missing ballot');
  });
});

describe('regressions: Wolf Cub bonus maul (§4.1)', () => {
  it('the pack can maul two players the night after the Cub dies', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'wolf-cub', 'seer', 'doctor', 'villager', 'villager'] },
    });
    const wolf = userWithRole(h.store, 'wolf');
    const cub = userWithRole(h.store, 'wolf-cub');
    const seer = userWithRole(h.store, 'seer');
    const doctor = userWithRole(h.store, 'doctor');

    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [cub] });
    await h.manager.resolveDawn(GUILD);
    assert.equal(roleOf(h.store, cub), 'wolf-cub');
    const dead = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === cub);
    assert.equal(dead.alive, false, 'the cub dies on night 1');
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.flags?.cubBonusArmed, true, 'the cub arms the bonus');

    h.store.markPhase(`guild:${GUILD}`, 'night');
    h.manager._patchRun(GUILD, { night: 2 });
    const two = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer, doctor] });
    assert.equal(two.ok, true, two.content);
    const res = await h.manager.resolveDawn(GUILD);
    assert.equal(res.ok, true, res.content);
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId);
    assert.ok(!alive.includes(seer) && !alive.includes(doctor), 'both targets must die');
  });
});

describe('regressions: §3.1 voting.tie is honoured', () => {
  it('a tie with Random mode still hangs somebody', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager', 'villager'], config: {} },
    });
    h.store.markPhase(`guild:${GUILD}`, 'day');
    h.manager._patchRun(GUILD, { night: 1 });
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId);
    const [a, b, ...rest] = alive;
    // 2-2 tie between a and b; the rest abstain.
    await h.manager.vote({ guildId: GUILD, voterId: rest[0], targetId: a });
    await h.manager.vote({ guildId: GUILD, voterId: rest[1], targetId: a });
    await h.manager.vote({ guildId: GUILD, voterId: rest[2], targetId: b });
    await h.manager.vote({ guildId: GUILD, voterId: rest[3], targetId: b });

    const set = await h.manager.setSetting({ guildId: GUILD, key: 'tieMode', value: 'Random' });
    assert.equal(set.ok, true, set.content);
    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);
    const hanged = h.io.calls.sends.map((s) => s.payload.content ?? '').find((c) => /hangs/.test(c));
    assert.ok(hanged, 'Random tie-break must hang one of the tied players');
    assert.ok(new RegExp(`${a}|${b}`).test(hanged));
  });
});

describe('regressions: round-3 concurrency + lifecycle cleanup', () => {
  it('two concurrent resolveDawn calls run the transition exactly once', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });

    const [a, b] = await Promise.all([h.manager.resolveDawn(GUILD), h.manager.resolveDawn(GUILD)]);
    const okCount = [a, b].filter((r) => r.ok).length;
    assert.equal(okCount, 1, 'only one caller may run the transition');
    const polls = h.io.calls.sends.filter((s) => s.payload.embed?.title === 'Hanging Vote');
    assert.equal(polls.length, 1, 'exactly one hanging poll must be posted');
    const dawns = h.io.calls.sends.filter((s) => /\*\*Dawn breaks — Night/.test(s.payload.content ?? ''));
    assert.equal(dawns.length, 1, 'exactly one dawn announcement');
  });

  it('two concurrent assassinate calls kill once', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['assassin', 'wolf', 'seer', 'doctor', 'villager', 'villager'] },
    });
    const killer = userWithRole(h.store, 'assassin');
    const victims = h.store.getPlayers(`guild:${GUILD}`)
      .filter((p) => p.alive && p.userId !== killer).map((p) => p.userId);

    const results = await Promise.all([
      h.manager.assassinate({ guildId: GUILD, actorId: killer, targetId: victims[0] }),
      h.manager.assassinate({ guildId: GUILD, actorId: killer, targetId: victims[1] }),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1, 'the blade is spent once');
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId);
    assert.ok(alive.includes(victims[1]) || alive.includes(victims[0]), 'only one victim may die');
  });

  it('the ballot accepts self-votes but refuses the dead and non-players', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId);

    // Voting for yourself is allowed on purpose.
    const self = await h.manager.vote({ guildId: GUILD, voterId: alive[0], targetId: alive[0] });
    assert.equal(self.ok, true, self.content);
    const run = h.store.getRun(`guild:${GUILD}`);
    assert.equal(run.pollVotes[alive[0]], alive[0], 'the self-vote is stored');

    h.store.setAlive(`guild:${GUILD}`, alive[1], false);
    const dead = await h.manager.vote({ guildId: GUILD, voterId: alive[0], targetId: alive[1] });
    assert.equal(dead.ok, false, 'the dead cannot be elected');

    const ghost = await h.manager.vote({ guildId: GUILD, voterId: alive[0], targetId: 'not-a-player' });
    assert.equal(ghost.ok, false, 'unknown players cannot be elected');
  });

  it('§2.1 a cancelled or finished game leaves no player or action rows behind', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    const wolf = userWithRole(h.store, 'wolf');
    const seer = userWithRole(h.store, 'seer');
    await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [wolf] });
    assert.ok(h.store.getPendingActions(`guild:${GUILD}`, 1).length >= 1);

    await h.manager.cancel({ guildId: GUILD, actorId: 'u1' });
    assert.equal(h.store.getGame(`guild:${GUILD}`), null);
    assert.equal(h.store.getPlayers(`guild:${GUILD}`).length, 0, 'players cascade away');
    assert.equal(h.store.getPendingActions(`guild:${GUILD}`, 1).length, 0, 'actions cascade away');
    assert.equal(h.store.getTimer(`guild:${GUILD}`), null, 'the timer is cleared');
  });

  it('§5.2 a revived player loses #graveyard access', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'shaman', 'seer', 'doctor', 'villager', 'villager'] },
    });
    const wolf = userWithRole(h.store, 'wolf');
    const shaman = userWithRole(h.store, 'shaman');
    const victim = userWithRole(h.store, 'villager');
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    await h.manager.submit({ guildId: GUILD, actorId: shaman, ability: 'revive', targets: [victim] });
    await h.manager.resolveDawn(GUILD);

    const row = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === victim);
    if (row?.alive) {
      assert.ok(
        (h.io.calls.revoke ?? []).some((r) => r.userId === victim && r.name === 'graveyard'),
        'a revived player must be removed from #graveyard',
      );
    }
  });

  it('§1.1 the lobby pings @Werewolf Player by snowflake', async () => {
    const h = harness();
    h.io.ensurePlayerRole = async () => '424242';
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: 'u1', settings: {} });
    const lobby = h.io.calls.sends.find((s) => /Lobby/.test(s.payload.embed?.title ?? ''));
    assert.ok(lobby, 'the lobby message must post');
    assert.match(lobby.payload.content, /<@&424242>/, 'the mention must carry the role id');
    assert.deepEqual(lobby.payload.allowedMentions?.roles, ['424242'], 'and be allowed to ping it');
  });

  it('§5.1 the eclipse does not leak into the next day', async () => {
    const h = harness({ now: Date.parse('2026-12-15T18:00:00Z') });
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['shadow-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager'] },
    });
    const shadow = userWithRole(h.store, 'shadow-wolf');
    await h.manager.eclipse({ guildId: GUILD, actorId: shadow });
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.run.eclipseActive, true);
    await h.manager.resolveDay(GUILD); // night falls
    await h.manager.resolveDawn(GUILD); // dawn: eclipse must be gone
    const run = h.store.getGame(`guild:${GUILD}`).settings.run;
    assert.equal(run.eclipseActive, false, 'the eclipse is a one-day effect');
  });
});

describe('regressions: round-4 termination + post-win safety', () => {
  it('a stale timer after the win refuses politely instead of throwing', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
    const wolf = userWithRole(h.store, 'wolf');
    h.store.markPhase(`guild:${GUILD}`, 'day');
    for (const v of h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive && p.userId !== wolf).map((p) => p.userId)) {
      await h.manager.vote({ guildId: GUILD, voterId: v, targetId: wolf });
    }
    const win = await h.manager.resolveDay(GUILD);
    assert.equal(win.ok, true, win.content);

    // The scheduler's timer row is gone with the game; a late fire must not throw.
    const late = await h.manager.resolveDawn(GUILD);
    assert.equal(late.ok, false);
    assert.match(late.content, /No game/i);
    const lateDay = await h.manager.resolveDay(GUILD);
    assert.equal(lateDay.ok, false);
  });

  it('three deathless nights end the game as a draw (§8.1 stall valve)', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'wolf', 'seer', 'doctor', 'villager', 'villager'] },
    });
    // Nobody acts; the wolves split their vote so §8.3 produces no kill.
    const wolves = h.store.getPlayers(`guild:${GUILD}`).filter((p) => String(p.role).split(':')[0] === 'wolf').map((p) => p.userId);
    const prey = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive && !wolves.includes(p.userId)).map((p) => p.userId);

    let result = null;
    for (let night = 1; night <= 3; night += 1) {
      h.store.markPhase(`guild:${GUILD}`, 'night');
      h.manager._patchRun(GUILD, { night });
      await h.manager.submit({ guildId: GUILD, actorId: wolves[0], ability: 'maul', targets: [prey[0]] }).catch(() => {});
      await h.manager.submit({ guildId: GUILD, actorId: wolves[1], ability: 'maul', targets: [prey[1]] }).catch(() => {});
      result = await h.manager.resolveDawn(GUILD);
      if (!result.ok) break;
      h.store.markPhase(`guild:${GUILD}`, 'day');
    }
    assert.ok(
      h.io.calls.sends.some((s) => /draw/i.test(s.payload.content ?? '')),
      'after three deathless nights the game must end in a draw, not run forever',
    );
  });

  it('the Night-1 announcement is a night template, not a dawn one', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    const res = await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, true, res.content);
    const startMsg = h.io.calls.sends.find((s) => /Night 1 falls/.test(s.payload.content ?? ''));
    assert.ok(startMsg, 'the start announcement must post');
    assert.doesNotMatch(startMsg.payload.content, /Dawn breaks/, 'it must not reuse the dawn template');
    assert.match(startMsg.payload.content, /Night falls over the village/i);
  });
});

describe('regressions: round-5 timer + stall-counter edges', () => {
  it('the dawn-lockout witch ping is silent after the game ended', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
    await h.manager.cancel({ guildId: GUILD, actorId: 'u1' });
    // The scheduler's :lock timer can still fire; it must not throw.
    await h.manager._maybeWitchPing(GUILD, { atLockout: true });
  });

  it('a hanging resets the deathless-night counter', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'wolf', 'seer', 'doctor', 'villager', 'villager'] },
    });
    // Two deathless nights...
    for (const night of [1, 2]) {
      h.store.markPhase(`guild:${GUILD}`, 'night');
      h.manager._patchRun(GUILD, { night });
      await h.manager.resolveDawn(GUILD);
    }
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.run.staleNights, 2);

    // ...then the village hangs somebody in the day.
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId);
    const victim = alive[alive.length - 1];
    for (const v of alive.filter((id) => id !== victim)) {
      await h.manager.vote({ guildId: GUILD, voterId: v, targetId: victim });
    }
    await h.manager.resolveDay(GUILD);
    assert.equal(h.store.getGame(`guild:${GUILD}`)?.settings.run.staleNights ?? 0, 0, 'a hanging is a death');
  });
});

describe('regressions: round-6 D1/D2/D3', () => {
  it('/help returns a real card, not "No compendium entry found."', async () => {
    const h = harness();
    const general = await h.manager.help({ roleId: null });
    assert.equal(general.ok, true);
    assert.doesNotMatch(general.content, /No compendium entry found/);
    assert.match(general.content, /Werewolf/i);

    const seer = await h.manager.help({ roleId: 'seer' });
    assert.doesNotMatch(seer.content, /No compendium entry found/);
    assert.match(seer.content, /Seer/i);
    assert.match(seer.content, /Alignment|Win/i, 'the card fields must be rendered');
  });

  it('the role card appended at game start carries the help text', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    const dm = h.io.calls.dms[0];
    assert.ok(dm, 'role cards are DMed');
    assert.match(dm.payload.content, /Your role/i);
    assert.doesNotMatch(dm.payload.content, /undefined/);
  });

  it('§8.3 a cooldown ability can be re-submitted the same night', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['nightmare-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager'] },
    });
    const haunter = userWithRole(h.store, 'nightmare-wolf');
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive && p.userId !== haunter).map((p) => p.userId);

    const first = await h.manager.submit({ guildId: GUILD, actorId: haunter, ability: 'haunt', targets: [alive[0]] });
    const second = await h.manager.submit({ guildId: GUILD, actorId: haunter, ability: 'haunt', targets: [alive[1]] });
    assert.equal(first.ok, true, first.content);
    assert.equal(second.ok, true, 'a same-night repeat replaces the choice, it is not a cooldown breach');
    assert.equal(second.content.includes('replaced'), true);

    // The cooldown DOES apply on the next night.
    h.store.markPhase(`guild:${GUILD}`, 'night');
    h.manager._patchRun(GUILD, { night: 2 });
    const nextNight = await h.manager.submit({ guildId: GUILD, actorId: haunter, ability: 'haunt', targets: [alive[2]] });
    assert.equal(nextNight.ok, false, 'night 2 is inside the 2-night cooldown');
  });

  it('§3.1 an impossible clock string is refused at creation, not at dawn', async () => {
    const h = harness();
    const bad = await h.manager.createGame({
      guildId: GUILD,
      channelId: 'lobby-chan',
      adminId: 'u1',
      settings: { morningStartET: '25:00' },
    });
    assert.equal(bad.ok, false, 'the create must be refused');
    assert.match(bad.content, /HH:MM|expected/i);
    assert.equal(h.store.getGame(`guild:${GUILD}`), null, 'and nothing is persisted');
  });

  it('§3.1 setSetting rejects an impossible clock string', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4']);
    const res = await h.manager.setSetting({ guildId: GUILD, key: 'morningStartET', value: '25:00' });
    assert.equal(res.ok, false);
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.morningStartET, '08:00', 'the old value survives');
  });
});

// Workstream B: settings that the menu/commands advertise must change something
// observable. Each test below fails on the pre-fix code (probe receipts in the
// design note: three rumors accepted in one day, "tie-revote" closing the day
// with no second ballot, forgerMode stored but never sent to the resolver,
// Collaborator kept out of #wolf-den with the toggle on).
describe('runtime: every advertised setting changes behaviour', () => {
  const ROLES8 = ['wolf', 'wolf', 'seer', 'doctor', 'witch', 'villager', 'villager', 'villager'];

  it('rumor.maxPerDay bites and the per-day counter resets with a new ballot', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ROLES8 } });
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const me = h.store.getPlayers(`guild:${GUILD}`)[0].userId;

    const first = await h.manager.rumor({ guildId: GUILD, actorId: me, text: 'first' });
    assert.equal(first.ok, true, first.content);
    const second = await h.manager.rumor({ guildId: GUILD, actorId: me, text: 'second' });
    assert.equal(second.ok, false, 'maxPerDay=1 must refuse the second rumor of the day');
    assert.match(second.content, /already whispered enough today/);
    assert.ok(!/limit-reached/.test(second.content), 'no raw reason code in player reply');
    assert.equal(h.manager._run(h.manager._game(GUILD)).rumorsBy[me], 1, 'the day count is recorded');

    // The cap is a number, not a boolean: 2 lets a third through but not a fourth.
    await h.manager.setSetting({ guildId: GUILD, key: 'maxRumorsPerDay', value: '2' });
    const third = await h.manager.rumor({ guildId: GUILD, actorId: me, text: 'third' });
    assert.equal(third.ok, true, third.content);
    const fourth = await h.manager.rumor({ guildId: GUILD, actorId: me, text: 'fourth' });
    assert.equal(fourth.ok, false, 'the raised cap still caps at 2');

    // A fresh ballot is a fresh day.
    await h.manager._openVote(GUILD);
    assert.deepEqual(h.manager._run(h.manager._game(GUILD)).rumorsBy, {}, 'the day counter resets');
    const nextDay = await h.manager.rumor({ guildId: GUILD, actorId: me, text: 'next day' });
    assert.equal(nextDay.ok, true, nextDay.content);
  });

  it('voting.tie Random hangs a tied leader; Revote is not an accepted mode', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager', 'villager'] } });
    h.store.markPhase(`guild:${GUILD}`, 'day');
    await h.manager.setSetting({ guildId: GUILD, key: 'tieMode', value: 'Random' });
    await h.manager.vote({ guildId: GUILD, voterId: 'u1', targetId: 'u2' });
    await h.manager.vote({ guildId: GUILD, voterId: 'u3', targetId: 'u2' });
    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u1' });
    await h.manager.vote({ guildId: GUILD, voterId: 'u4', targetId: 'u1' });
    await h.manager.resolveDay(GUILD);
    const hanged = h.io.calls.sends.map((s) => s.payload.content ?? '').filter((c) => /was hanged|hangs <@/.test(c));
    assert.ok(hanged.length >= 1, 'a tied ballot must hang a player in Random mode');
    assert.ok(hanged.every((c) => /<@u1>|<@u2>/.test(c)), `random pick must be a tied leader: ${hanged.join(' | ')}`);
    // The hanged player was the Wolf, so the hang ends the game: assert the
    // final-reveal line instead of a player row that cascades away.
    const finalReveal = h.io.calls.sends.map((s) => s.payload.content ?? '').filter((c) => /Final roles/.test(c));
    assert.equal(finalReveal.length, 1, 'the Random tie-break kill is applied, not just announced');

    // Revote was removed: it never re-opened the ballot, it only renamed the
    // no-hanging line and closed the day.
    assert.throws(() => validateSettings({ voting: { tie: 'Revote' } }), /tie|enum/i);
    assert.equal(validateSettings({ voting: { tie: 'Random' } }).voting.tie, 'Random');
  });

  it('forgerMode Mangle Role Reveal reaches the resolver when /forge sends no mode', () => {
    const st = { night: 1, players: [{ id: 'f', role: 'forger-wolf', alive: true }, { id: 'w', role: 'wolf', alive: true }, { id: 'v', role: 'villager', alive: true }], flags: {} };
    const base = resolveNight(st, { mauls: ['v'], forges: [{ actor: 'f', target: 'v', text: 'forged' }] });
    assert.equal(base.forgedApplied[0].mode, 'replace', 'the §3.1 default replaces last words');
    const mangled = resolveNight(
      { night: 1, players: [{ id: 'f', role: 'forger-wolf', alive: true }, { id: 'w', role: 'wolf', alive: true }, { id: 'v', role: 'villager', alive: true }], flags: {}, config: { forgerMode: 'Mangle Role Reveal' } },
      { mauls: ['v'], forges: [{ actor: 'f', target: 'v', text: 'forged' }] },
    );
    assert.equal(mangled.forgedApplied[0].mode, 'mangle', 'the admin setting must reach the reveal');
  });

  it('collaboratorDenAccess puts the Collaborator in #wolf-den only when enabled', () => {
    const roles = { a: 'Wolf', b: 'Collaborator', c: 'Villager' };
    const den = (plan) => plan.channels.find((c) => c.name === 'wolf-den').members;
    assert.deepEqual(den(provisionPlan(['a', 'b', 'c'], roles)), ['a'], '§4.1 default: no den for the Collaborator');
    assert.deepEqual(den(provisionPlan(['a', 'b', 'c'], roles, { collaboratorDenAccess: true })), ['a', 'b']);
  });

  it('the schedule timezone from /config set re-times the next transition', async () => {
    const h = harness();
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ROLES8 } });
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const set = await h.manager.setSetting({ guildId: GUILD, key: 'timezone', value: 'America/Chicago' });
    assert.equal(set.ok, true, set.content);
    assert.equal(h.manager._game(GUILD).settings.timezone, 'America/Chicago');
    await h.manager.resolveDay(GUILD);
    // 08:00 in Chicago (UTC-6) is 14:00Z; the New York default would be 13:00Z.
    assert.equal(h.store.getTimer(`guild:${GUILD}`).nextFireAtUTC, '2026-12-15T14:00:00.000Z');
  });
});

describe('role pings in phase announcements', () => {
  it('pings @Alive when the ballot opens and when night falls', async () => {
    const h = harness();
    h.io.stateRoleIds = async () => ({ player: 'p-role', alive: 'a-role', dead: 'd-role' });
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });

    const lobby = h.io.calls.sends.find((s) => /Lobby/.test(s.payload.embed?.title ?? ''));
    assert.match(lobby.payload.content, /<@&p-role>/, 'the lobby pings @Werewolf Player by snowflake');

    await h.manager.resolveDawn(GUILD); // day: ballot opens
    const ballot = h.io.calls.sends.find((s) => /vote to hang/i.test(String(s.payload.content ?? '')));
    assert.ok(ballot, 'the ballot must post');
    assert.match(String(ballot.payload.content), /^<@&a-role> /, 'the ballot pings @Alive');

    await h.manager.resolveDay(GUILD); // night falls
    const night = h.io.calls.sends.filter((s) => s.target === 'village-square' && /Night \d+ begins\./i.test(String(s.payload.content ?? ''))).pop();
    assert.ok(night, 'a night-start message must post');
    assert.match(String(night.payload.content), /<@&a-role>/, 'night start pings @Alive');
  });

  it('degrades to no mention when the roles cannot be resolved', async () => {
    const h = harness();
    h.io.stateRoleIds = async () => { throw new Error('gateway down'); };
    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    const res = await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, true, 'an unresolvable role must never block the game');
    await h.manager.resolveDawn(GUILD);
    const ballot = h.io.calls.sends.find((s) => /vote to hang/i.test(String(s.payload.content ?? '')));
    assert.doesNotMatch(String(ballot.payload.content), /<@&/, 'no dangling empty mention');
    assert.match(String(ballot.payload.content), /^\*\*Day/, 'the line still reads correctly');
  });
});
