// tests/intermission.test.mjs - the village stays open after the game so the
// role reveal is readable and the server can talk it over; only /close removes
// it, and a later start reuses the same channel.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createDiscordAdapter } from '../src/runtime/discordAdapter.js';
import { PermissionFlagsBits } from 'discord.js';

const GUILD = '111111111111111111';
const DAY_NOW = Date.parse('2026-12-15T15:00:00Z'); // 10:00 EST

function makeIo() {
  const calls = { deleted: [], sends: [], opened: 0 };
  const io = {
    calls,
    async assignRole() {},
    async removeRole() {},
    async assignRolesBulk() {},
    async createChannel({ name }) { return 'ch-' + name; },
    async createSecretThread({ name }) { return 'th-' + name; },
    async deleteChannel(name) { calls.deleted.push(name); return true; },
    async openVillage() { calls.opened += 1; return true; },
    async grantChannel() {},
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send(target, payload) { calls.sends.push({ target, content: payload.content ?? '' }); return 'msg-' + calls.sends.length; },
    async editMessage() {},
    async dm() { return true; },
  };
  return io;
}

function harness(io) {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store, io, clock: () => DAY_NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  return { store, manager };
}

async function started(io) {
  const h = harness(io);
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  for (const id of ['u2', 'u3', 'u4']) h.store.addPlayer('guild:' + GUILD, id, null);
  const res = await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
  assert.equal(res.ok, true, res.content);
  return h;
}

describe('intermission: #village-square stays open after the game', () => {
  it('game end keeps village-square, opens it to everyone and posts the intermission', async () => {
    const io = makeIo();
    const { manager } = await started(io);
    const res = await manager.cancel({ guildId: GUILD });
    assert.equal(res.ok, true);

    assert.ok(!io.calls.deleted.includes('village-square'), 'village-square must survive the game');
    assert.ok(io.calls.deleted.includes('wolf-den'), 'secret threads are still cleaned up');
    assert.ok(io.calls.deleted.includes('graveyard'));
    assert.equal(io.calls.opened, 1, 'the channel is reopened to @everyone');

    const texts = io.calls.sends.filter((s) => s.target === 'village-square').map((s) => s.content);
    assert.ok(texts.some((t) => /Final roles/.test(t)), 'role reveal stays where everyone can read it');
    assert.ok(texts.some((t) => /Intermission/.test(t) && /\/close/.test(t)), 'intermission message names /close');
  });

  it('a lobby cancel does not claim an intermission in a channel that was never created', async () => {
    const io = makeIo();
    const { manager } = harness(io);
    await manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
    const res = await manager.cancel({ guildId: GUILD });
    assert.equal(res.ok, true);
    assert.equal(io.calls.opened, 0);
    assert.ok(!io.calls.sends.some((s) => /Intermission/.test(s.content)));
  });

  it('/close removes the leftover village-square, and refuses while a game is running', async () => {
    const io = makeIo();
    const { manager } = await started(io);
    const busy = await manager.closeVillage({ guildId: GUILD });
    assert.equal(busy.ok, false, 'a running game keeps its room');
    assert.match(busy.content, /still running/);

    await manager.cancel({ guildId: GUILD });
    const res = await manager.closeVillage({ guildId: GUILD });
    assert.equal(res.ok, true, res.content);
    assert.equal(io.calls.deleted.filter((n) => n === 'village-square').length, 1);
  });
});

describe('intermission: adapter reopens the room for everyone', () => {
  class FakeCache extends Map {
    find(fn) { for (const v of this.values()) if (fn(v)) return v; return undefined; }
  }

  it('openVillage allows @everyone View+Send and drops the @Alive override', async () => {
    const square = {
      id: 'chan-village', name: 'village-square', type: 0,
      overwriteEdits: [], overwriteDeletes: [],
      permissionOverwrites: {
        edit: async (id, perms) => { square.overwriteEdits.push({ id, perms }); },
        delete: async (id) => { square.overwriteDeletes.push(id); },
      },
      send: async () => ({ id: 'm' }), edit: async () => {},
    };
    const alive = { id: 'role-alive', name: 'Alive', mentionable: true, setMentionable: async () => {} };
    const cache = new FakeCache([[square.id, square]]);
    const roleCache = new FakeCache([[alive.id, alive]]);
    const guild = {
      id: 'guild-1',
      roles: { cache: roleCache, fetch: async () => roleCache },
      members: { me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: () => 1 } } } },
      channels: {
        cache, fetch: async () => cache,
        fetchActiveThreads: async () => ({ threads: new FakeCache() }),
        fetchArchivedThreads: async () => ({ threads: new FakeCache() }),
      },
    };
    const io = createDiscordAdapter({
      client: { user: { id: 'bot-1' }, guilds: { fetch: async () => guild } },
      guildId: 'guild-1', log: { warn() {}, info() {} },
    });
    await io.openVillage();
    const ev = square.overwriteEdits.find((e) => e.id === 'guild-1');
    assert.deepEqual(ev.perms, { ViewChannel: true, SendMessages: true });
    assert.ok(ev.perms.ViewChannel && ev.perms.SendMessages);
    assert.deepEqual(square.overwriteDeletes, ['role-alive']);
  });
});
