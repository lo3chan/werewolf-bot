// tests/adapter-send.test.mjs — the adapter's missing-target policy.
//
// Announcements (send/editMessage) are best-effort: a gone channel, thread or
// message logs a warning and resolves to null instead of throwing. Stateful
// operations (deleteChannel/grantChannel/revokeChannel/setSilence) must reject
// when the target is gone, because the caller relies on the permission/state
// change actually having happened. findChannel also has to resolve public and
// private threads by name, not just guild text channels.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createDiscordAdapter } from '../src/runtime/discordAdapter.js';

class FakeCache extends Map {
  find(fn) {
    for (const v of this.values()) if (fn(v)) return v;
    return undefined;
  }
}

function fakeChannel({ name, type = 0, id = `id-${name}`, messages = new Map() }) {
  const channel = {
    id,
    name,
    type,
    sends: [],
    edits: [],
    overwriteEdits: [],
    overwriteDeletes: [],
    deleted: false,
    send: async (body) => {
      channel.sends.push(body);
      return { id: `posted-${channel.sends.length}` };
    },
    messages: { fetch: async (messageId) => messages.get(messageId) ?? null },
    permissionOverwrites: {
      edit: async (userId, perms) => { channel.overwriteEdits.push({ userId, perms }); },
      delete: async (userId) => { channel.overwriteDeletes.push(userId); },
    },
    delete: async () => { channel.deleted = true; },
  };
  return channel;
}

function fakeClient({ channels = [], threads = [] } = {}) {
  const cache = new FakeCache();
  for (const ch of [...channels, ...threads]) cache.set(ch.id, ch);
  const activeThreads = new FakeCache(threads.map((t) => [t.id, t]));
  const guild = {
    id: 'guild-1',
    roles: { cache: { find: () => undefined }, fetch: async () => {}, create: async () => { throw new Error('unexpected'); } },
    members: { me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: () => 1 } } } },
    channels: {
      cache,
      fetch: async () => cache,
      fetchActiveThreads: async () => ({ threads: activeThreads }),
      create: async ({ name, type }) => ({ id: `chan-${name}`, name, type }),
    },
  };
  return { client: { user: { id: 'bot-1' }, guilds: { fetch: async () => guild } } };
}

function adapterFor(opts) {
  const warnings = [];
  const log = { warn: (m) => warnings.push(String(m)), info: () => {} };
  const io = createDiscordAdapter({ client: fakeClient(opts).client, guildId: 'guild-1', log });
  return { io, warnings };
}

describe('adapter: missing announcement targets are best-effort', () => {
  it('send to a missing channel resolves null and logs a warning', async () => {
    const { io, warnings } = adapterFor({});
    const res = await io.send('ghost-channel', { content: 'hello' });
    assert.equal(res, null);
    assert.ok(warnings.some((w) => /ghost-channel/.test(w) && /not found|dropped/i.test(w)), `warned: ${warnings}`);
  });

  it('editMessage to a missing channel resolves null and logs a warning', async () => {
    const { io, warnings } = adapterFor({});
    const res = await io.editMessage('ghost-channel', 'm1', { content: 'hi' });
    assert.equal(res, null);
    assert.ok(warnings.some((w) => /ghost-channel/.test(w) && /not found|dropped|skipped/i.test(w)), `warned: ${warnings}`);
  });

  it('editMessage on a gone message resolves null and logs a warning', async () => {
    const square = fakeChannel({ name: 'village-square' });
    const { io, warnings } = adapterFor({ channels: [square] });
    const res = await io.editMessage('village-square', 'missing-msg', { content: 'hi' });
    assert.equal(res, null);
    assert.ok(warnings.some((w) => /missing-msg/.test(w) && /not found/i.test(w)), `warned: ${warnings}`);
  });

  it('send to an existing channel still returns the message id', async () => {
    const square = fakeChannel({ name: 'village-square' });
    const { io } = adapterFor({ channels: [square] });
    const res = await io.send('village-square', { content: 'hello' });
    assert.equal(res, 'posted-1');
    assert.equal(square.sends.length, 1);
  });
});

describe('adapter: missing stateful targets still reject', () => {
  it('deleteChannel rejects when the channel is gone', async () => {
    const { io } = adapterFor({});
    await assert.rejects(() => io.deleteChannel('ghost-channel'), /deleteChannel.*channel not found.*ghost-channel/);
  });

  it('grantChannel rejects when the channel is gone', async () => {
    const { io } = adapterFor({});
    await assert.rejects(() => io.grantChannel('u1', 'ghost-channel'), /grantChannel.*channel not found.*ghost-channel/);
  });

  it('revokeChannel rejects when the channel is gone', async () => {
    const { io } = adapterFor({});
    await assert.rejects(() => io.revokeChannel('u1', 'ghost-channel'), /revokeChannel.*channel not found.*ghost-channel/);
  });

  it('setSilence rejects when village-square is gone', async () => {
    const { io } = adapterFor({});
    await assert.rejects(() => io.setSilence('u1', true), /setSilence.*channel not found.*village-square/);
  });

  it('stateful operations succeed when the target exists', async () => {
    const square = fakeChannel({ name: 'village-square' });
    const den = fakeChannel({ name: 'wolf-den' });
    const { io } = adapterFor({ channels: [square, den] });
    await io.grantChannel('u1', 'wolf-den');
    await io.revokeChannel('u1', 'wolf-den');
    await io.setSilence('u1', true);
    await io.deleteChannel('wolf-den');
    assert.equal(den.overwriteEdits.length, 1);
    assert.deepEqual(den.overwriteDeletes, ['u1']);
    assert.equal(square.overwriteEdits.length, 1);
    assert.equal(den.deleted, true);
  });
});

describe('adapter: findChannel resolves threads by name', () => {
  it('resolves a private thread (type 12) exposed only by fetchActiveThreads', async () => {
    const parent = fakeChannel({ name: 'den-parent' });
    const thread = fakeChannel({ name: 'private-den', type: 12, id: 'thread-private' });
    const { io } = adapterFor({ channels: [parent], threads: [thread] });
    assert.equal(await io.findChannelId('private-den'), 'thread-private');
  });

  it('resolves a public thread (type 11) by name and sends into it', async () => {
    const parent = fakeChannel({ name: 'den-parent' });
    const thread = fakeChannel({ name: 'public-den', type: 11, id: 'thread-public' });
    const { io } = adapterFor({ channels: [parent], threads: [thread] });
    assert.equal(await io.findChannelId('public-den'), 'thread-public');
    const res = await io.send('public-den', { content: 'in thread' });
    assert.equal(res, 'posted-1');
    assert.equal(thread.sends.length, 1);
  });

  it('returns null for names that are neither channels nor threads', async () => {
    const { io } = adapterFor({});
    assert.equal(await io.findChannelId('nowhere'), null);
  });
});
