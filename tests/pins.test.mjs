// tests/pins.test.mjs - #village-square keeps the active ballot and the latest
// story post pinned; old pins are replaced, not piled up, and a new game starts
// with a clean pin board.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createDiscordAdapter } from '../src/runtime/discordAdapter.js';

const GUILD = '111111111111111111';
const DAY_NOW = Date.parse('2026-12-15T15:00:00Z'); // 10:00 EST

function makeIo() {
  const calls = { pins: [], sends: [], cleared: 0 };
  let seq = 0;
  const io = {
    calls,
    async assignRole() {},
    async removeRole() {},
    async assignRolesBulk() {},
    async createChannel({ name }) { return 'ch-' + name; },
    async createSecretThread({ name }) { return 'th-' + name; },
    async deleteChannel() { return true; },
    async openVillage() { return true; },
    async grantChannel() {},
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send(target, payload) { seq += 1; const id = `msg-${seq}`; calls.sends.push({ id, target, content: payload.content ?? '' }); return id; },
    async editMessage() {},
    async dm() { return true; },
    async pinMessage(channel, messageId, pinned) { calls.pins.push({ channel, messageId, pinned }); return true; },
    async clearPins() { calls.cleared += 1; return 0; },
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
const runOf = (store) => store.getGame('guild:' + GUILD).settings.run;

describe('pins: active ballot and latest story live at the top of #village-square', () => {
  it('starting in day pins the opening story and the ballot; old pins are cleared first', async () => {
    const io = makeIo();
    const { store } = await started(io);
    const run = runOf(store);
    assert.equal(io.calls.cleared, 1, 'a new game clears last game\'s pins');
    assert.ok(run.pinnedStoryId, 'opening story is pinned');
    assert.ok(run.pinnedPollId, 'ballot is pinned');
    assert.notEqual(run.pinnedStoryId, run.pinnedPollId);
    const pinnedTrue = io.calls.pins.filter((p) => p.pinned).map((p) => p.messageId);
    assert.ok(pinnedTrue.includes(run.pinnedStoryId));
    assert.ok(pinnedTrue.includes(run.pinnedPollId));
    assert.ok(io.calls.pins.every((p) => p.channel === 'village-square'));
  });

  it('closing the day unpins the ballot and replaces the story pin with the newest post', async () => {
    const io = makeIo();
    const { manager, store } = await started(io);
    const firstStory = runOf(store).pinnedStoryId;
    const pollId = runOf(store).pinnedPollId;

    await manager.resolveDay(GUILD);

    const run = runOf(store);
    assert.ok(io.calls.pins.some((p) => p.messageId === pollId && p.pinned === false), 'closed ballot unpinned');
    assert.ok(io.calls.pins.some((p) => p.messageId === firstStory && p.pinned === false), 'old story unpinned');
    assert.ok(run.pinnedStoryId && run.pinnedStoryId !== firstStory, 'latest story (Night begins) is pinned');
    const newestPinned = io.calls.pins.filter((p) => p.pinned && p.channel === 'village-square').at(-1);
    assert.equal(newestPinned.messageId, run.pinnedStoryId);
    assert.ok(run.pinnedPackId, 'pack ballot is pinned in wolf-den');
    assert.ok(io.calls.pins.some((p) => p.channel === 'wolf-den' && p.messageId === run.pinnedPackId && p.pinned === true), 'pack menu pinned');
    assert.ok(!run.pinnedPollId, 'no ballot held while night runs');
  });

  it('game end pins the final-roles reveal and drops the ballot pin', async () => {
    const io = makeIo();
    const { manager, store } = await started(io);
    const pollId = runOf(store).pinnedPollId;
    const pinsBefore = io.calls.pins.length;
    await manager.cancel({ guildId: GUILD });
    const pinsAfter = io.calls.pins.slice(pinsBefore);
    assert.ok(pinsAfter.some((p) => p.pinned === false && p.messageId === pollId), 'poll pin cleared');
    const finalRoles = io.calls.sends.find((s) => /Final roles/.test(s.content));
    assert.ok(finalRoles, 'reveal was posted');
    assert.equal(
      io.calls.pins.filter((p) => p.pinned).at(-1).messageId,
      finalRoles.id,
      'the final roles message is the pinned story at game end',
    );
  });
});

describe('pins: adapter pinMessage / clearPins', () => {
  class FakeCache extends Map {
    find(fn) { for (const v of this.values()) if (fn(v)) return v; return undefined; }
  }

  function makeAdapter({ failAlready = false } = {}) {
    const msg = {
      pinned: false, pinCalls: [], unpinCalls: [],
      async pin() {
        if (failAlready || msg.pinned) throw new Error('Message is already pinned');
        msg.pinned = true; msg.pinCalls.push(true);
      },
      async unpin() { msg.pinned = false; msg.unpinCalls.push(true); },
    };
    const oldMsg = { pinned: true, pin: async () => {}, unpin: async () => { oldMsg.pinned = false; }, unpinCalls: [] };
    const square = {
      id: 'chan-village', name: 'village-square', type: 0,
      messages: {
        fetch: async (id) => (id === 'msg-1' ? msg : id === 'old' ? oldMsg : null),
        fetchPinned: async () => new FakeCache([['old', oldMsg]]),
      },
      permissionOverwrites: { edit: async () => {}, delete: async () => {} },
      send: async () => ({ id: 'm' }), edit: async () => {},
    };
    const cache = new FakeCache([[square.id, square]]);
    const guild = {
      id: 'guild-1',
      roles: { cache: new FakeCache(), fetch: async () => new FakeCache() },
      members: { me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: () => 1 } } } },
      channels: {
        cache, fetch: async () => cache,
        fetchActiveThreads: async () => ({ threads: new FakeCache() }),
        fetchArchivedThreads: async () => ({ threads: new FakeCache() }),
      },
    };
    const warnings = [];
    const io = createDiscordAdapter({
      client: { user: { id: 'bot-1' }, guilds: { fetch: async () => guild } },
      guildId: 'guild-1', log: { warn: (m) => warnings.push(String(m)), info: () => {} },
    });
    return { io, msg, oldMsg, warnings };
  }

  it('pins, unpins, treats already-pinned as success, and clears old pins', async () => {
    const { io, msg, oldMsg } = makeAdapter({ failAlready: true });
    assert.equal(await io.pinMessage('village-square', 'msg-1', true), true, 'already pinned is not an error');
    assert.equal(await io.pinMessage('village-square', 'msg-1', false), true);
    assert.equal(msg.pinned, false);
    const cleared = await io.clearPins('village-square');
    assert.equal(cleared, 1);
    assert.equal(oldMsg.pinned, false);
  });

  it('a missing message is reported false, not thrown', async () => {
    const { io } = makeAdapter();
    assert.equal(await io.pinMessage('village-square', 'nope', true), false);
  });
});
