// tests/secret-threads.test.mjs - spec 1.2 secret rooms live inside the one
// public channel as private threads, so nobody outside the room sees them in
// their sidebar - not even a server owner or an Administrator.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function threadIo() {
  const events = [];
  const io = {
    events,
    async assignRole() {},
    async removeRole() {},
    async assignRolesBulk() {},
    async createChannel(opts) { events.push({ kind: 'channel', name: opts.name, opts }); return `ch-${opts.name}`; },
    async createSecretThread({ parent, name, allow }) {
      events.push({ kind: 'thread', parent, name, allow: [...allow] });
      return `th-${name}`;
    },
    async deleteChannel() {},
    async grantChannel(userId, name) { events.push({ kind: 'grant', userId, name }); },
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send() { return 'msg-1'; },
    async editMessage() {},
    async dm() { return true; },
  };
  return io;
}

async function started(io) {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store, io, testMode: true, clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  await manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  const res = await manager.start({
    guildId: GUILD,
    actorId: 'u1',
    overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] },
  });
  return { manager, res, store };
}

describe('secret rooms are private threads under #village-square', () => {
  it('creates village-square first, then the dens as threads in it', async () => {
    const io = threadIo();
    const { res } = await started(io);
    assert.equal(res.ok, true, res.content);

    const firstChannel = io.events.find((e) => e.kind === 'channel');
    assert.equal(firstChannel.name, 'village-square', 'the parent room comes first');
    assert.equal(firstChannel.opts.public, true, 'village-square is the public read-only room, not a private channel');

    const threads = io.events.filter((e) => e.kind === 'thread');
    assert.deepEqual(threads.map((t) => t.name).sort(), ['graveyard', 'wolf-den']);
    assert.ok(threads.every((t) => t.parent === 'village-square'), 'every den hangs off village-square');

    const wolfDen = threads.find((t) => t.name === 'wolf-den');
    assert.deepEqual(wolfDen.allow, ['u1'], 'only the wolf is invited');
    assert.deepEqual(threads.find((t) => t.name === 'graveyard').allow, []);

    const channelNames = io.events.filter((e) => e.kind === 'channel').map((e) => e.name);
    assert.deepEqual(channelNames, ['village-square'], 'no secret channel is created');
  });

  it('the adapter creates private threads with invitable off', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/runtime/discordAdapter.js'), 'utf8');
    assert.match(source, /createSecretThread/);
    assert.match(source, /type:\s*ChannelType\.PrivateThread/);
    assert.match(source, /invitable:\s*false/);
    assert.match(source, /ch\.members\.add\(userId/, 'thread access is membership');
    assert.match(source, /ch\.members\.remove\(userId/);
  });

  it('falls back to createChannel when the adapter has no thread support', async () => {
    const io = threadIo();
    delete io.createSecretThread;
    const { res } = await started(io);
    assert.equal(res.ok, true, res.content);
    const names = io.events.filter((e) => e.kind === 'channel').map((e) => e.name).sort();
    assert.deepEqual(names, ['graveyard', 'village-square', 'wolf-den']);
  });
});
