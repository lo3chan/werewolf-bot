// tests/cancel-safe.test.mjs — cancelling must never depend on an announcement.
//
// Live bug: `/game cancel` in the lobby posted to #village-square, which only
// exists after start, so the send threw "channel not found" and aborted the
// cleanup that follows it - leaving the game un-cancellable.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function strictIo({ channels = [] } = {}) {
  const calls = { sends: [], deleted: [], roles: [] };
  const known = new Set(channels);
  return {
    calls,
    forget(name) { known.delete(name); },
    async assignRole(userId, role) { calls.roles.push({ userId, role }); },
    async removeRole(userId, role) { calls.roles.push({ userId, role, remove: true }); },
    async assignRolesBulk(pairs) { for (const [id, role] of pairs) calls.roles.push({ userId: id, role }); },
    async createChannel({ name }) { known.add(name); return `chan-${name}`; },
    async deleteChannel(name) { calls.deleted.push(name); known.delete(name); },
    async grantChannel() {},
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send(target, payload) {
      if (!known.has(target)) throw new Error(`io.send: channel not found: ${target}`);
      calls.sends.push({ target, payload });
      return 'msg-1';
    },
    async editMessage() {},
    async dm() { return true; },
  };
}

function harness(io) {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store, io, clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  return { store, manager };
}

describe('cancel: announcements are best-effort, cleanup is not', () => {
  it('cancels a lobby whose channels do not exist yet', async () => {
    const io = strictIo();
    const h = harness(io);
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: 'u1', settings: {} });

    const res = await h.manager.cancel({ guildId: GUILD, channelId: 'lobby-chan' });
    assert.equal(res.ok, true);
    assert.match(res.content, /Lobby cancelled/i);
    assert.equal(h.manager._game(GUILD), null, 'the game row is gone');
  });

  it('falls back to the invoking channel when #village-square is missing', async () => {
    const io = strictIo({ channels: ['lobby-chan'] });
    const h = harness(io);
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: 'u1', settings: {} });
    await h.manager.join(GUILD, 'u2');
    await h.manager.join(GUILD, 'u3');
    await h.manager.join(GUILD, 'u4');
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'villager', 'villager', 'seer'] } });
    io.forget('village-square');
    io.calls.sends.length = 0;
    await h.manager.cancel({ guildId: GUILD, channelId: 'lobby-chan' });
    assert.ok(io.calls.sends.some((s) => s.target === 'lobby-chan' && /Final roles/.test(String(s.payload.content))));
  });

  it('is a no-op that says so when no game exists', async () => {
    const res = await harness(strictIo()).manager.cancel({ guildId: GUILD });
    assert.equal(res.ok, false);
    assert.match(res.content, /no game/i);
  });

  it('still cleans up everything when every announcement fails', async () => {
    const io = strictIo({ channels: ['village-square', 'wolf-den', 'graveyard', 'mason-lodge'] });
    const h = harness(io);
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: 'u1', settings: {} });
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'villager', 'villager', 'seer'] } });
    // Break the channel after start: every later send must fail, and cancel must still finish.
    io.send = async (target) => { throw new Error(`io.send: channel not found: ${target}`); };
    const res = await h.manager.cancel({ guildId: GUILD, channelId: 'gone-too' });
    assert.equal(res.ok, true);
    assert.equal(h.manager._game(GUILD), null);
    assert.ok(io.calls.deleted.length >= 1, 'channels were deleted anyway');
    assert.ok(io.calls.roles.some((r) => r.remove), 'state roles were stripped anyway');
  });
});
