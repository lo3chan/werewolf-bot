// tests/review-round8.test.mjs - leftovers from review R1/R2:
// D1 start rollback must undo Discord rooms and the phantom patch.
// D2 a stale vote button from an earlier ballot/game must not register.
// D3 cancel is single-flight per guild.
// D4 a synchronous dm() returning false must not throw after roles commit.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const DAY_NOW = Date.parse('2026-12-15T15:00:00Z'); // 10:00 EST - starts in day

function makeIo() {
  const calls = { created: [], deleted: [], roles: [], sends: [], grants: [] };
  const io = {
    calls,
    failBulk: false,
    async assignRole(userId, role) { calls.roles.push({ userId, role }); },
    async removeRole() {},
    async assignRolesBulk(pairs) {
      if (io.failBulk) throw new Error('Missing Permissions');
      for (const [id, role] of pairs) calls.roles.push({ userId: id, role });
    },
    async createChannel({ name }) { calls.created.push(name); return 'ch-' + name; },
    async createSecretThread({ name }) { calls.created.push(name); return 'th-' + name; },
    async deleteChannel(name) { calls.deleted.push(name); return true; },
    async grantChannel(userId, name) { calls.grants.push({ userId, name }); },
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send(target, payload) { calls.sends.push({ target, content: payload.content ?? '' }); return 'msg-' + calls.sends.length; },
    async editMessage() {},
    async dm() { return false; },
  };
  return io;
}

function harness(io, { testMode = false } = {}) {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store, io, testMode, clock: () => DAY_NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  return { store, manager };
}

async function startedGame(io, opts = {}) {
  const h = harness(io, opts);
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  for (const id of ['u2', 'u3', 'u4']) h.store.addPlayer('guild:' + GUILD, id, null);
  const res = await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
  return { ...h, res };
}

describe('review round 8', () => {
  it('D1: a failed start deletes the rooms it created and clears the phantom patch', async () => {
    const io = makeIo();
    io.failBulk = true;
    const h = harness(io, { testMode: true });
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
    const res = await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, false);
    assert.match(res.content, /No roles were dealt/);
    assert.ok(io.calls.created.includes('village-square'), 'rooms were created before the failure');
    assert.deepEqual([...io.calls.deleted].sort(), [...io.calls.created].sort(), 'every room created is deleted');
    const game = h.manager._game(GUILD);
    assert.equal(game.phase, 'lobby');
    assert.deepEqual(game.settings.run.phantoms ?? [], [], 'phantom patch rolled back');
    assert.equal(game.settings.run.channelIds?.['village-square'], undefined, 'no channelIds recorded on failure');
  });

  it('D2: a stale ballot message id is refused, the current one accepted', async () => {
    const io = makeIo();
    const { manager, store } = await startedGame(io);
    const poll = store.getGame('guild:' + GUILD).settings.run.pollMessageId;
    assert.ok(poll, 'day start opens a ballot with a message id');
    const stale = await manager.vote({ guildId: GUILD, voterId: 'u1', targetId: 'u2', messageId: 'old-ballot' });
    assert.equal(stale.ok, false);
    assert.match(stale.content, /ballot has closed/i);
    const good = await manager.vote({ guildId: GUILD, voterId: 'u1', targetId: 'u2', messageId: poll });
    assert.equal(good.ok, true, good.content);
    const legacy = await manager.vote({ guildId: GUILD, voterId: 'u1', targetId: 'u3' });
    assert.equal(legacy.ok, true, 'no message id provided still works');
  });

  it('D3: cancel is single-flight per guild', async () => {
    const io = makeIo();
    const { manager } = await startedGame(io);
    const [a, b] = await Promise.all([
      manager.cancel({ guildId: GUILD }),
      manager.cancel({ guildId: GUILD }),
    ]);
    assert.equal([a, b].filter((r) => r.ok).length, 1, 'exactly one cancel runs');
    assert.equal(manager._game(GUILD), null);
  });

  it('lobby redraw keeps the host as a real mention, not the word "admin"', async () => {
    const io = makeIo();
    const edits = [];
    io.editMessage = async (target, id, payload) => { edits.push(payload); };
    const { store, manager } = harness(io);
    await manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
    assert.equal(store.getGame('guild:' + GUILD).settings.hostId, 'u1', 'hostId is persisted at create');
    store.addPlayer('guild:' + GUILD, 'u2', null);
    await manager.join(GUILD, 'u2');
    const text = String(edits.at(-1)?.embed?.description ?? '');
    assert.match(text, /Hosted by <@u1>/);
    assert.doesNotMatch(text, /the admin/i);
    assert.deepEqual(edits.at(-1).allowedMentions.users, ['u1']);
  });

  it('D4: a synchronous dm() that returns false does not throw after commit', async () => {
    const io = makeIo();
    io.dm = () => false;
    const { res } = await startedGame(io);
    assert.equal(res.ok, true, res.content);
  });
});
