// tests/adapter-hardening.test.mjs — honest deletion, archived/reused threads
// and the no-boost fallback for secret rooms.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createDiscordAdapter } from '../src/runtime/discordAdapter.js';
import { provisionPlan, cancelGamePlan } from '../src/scheduler/lifecycle.js';
import { PermissionFlagsBits } from 'discord.js';

class FakeCache extends Map {
  find(fn) {
    for (const v of this.values()) if (fn(v)) return v;
    return undefined;
  }
}

function fakeChannel({ name, type = 0, id = `id-${name}`, archived = false } = {}) {
  const channel = {
    id,
    name,
    type,
    archived,
    deleted: false,
    setArchivedCalls: [],
    sends: [],
    overwriteEdits: [],
    overwriteDeletes: [],
    send: async (body) => {
      channel.sends.push(body);
      return { id: `posted-${channel.sends.length}` };
    },
    delete: async () => {
      channel.deleted = true;
    },
    permissionOverwrites: {
      edit: async (userId, perms) => { channel.overwriteEdits.push({ userId, perms }); },
      delete: async (userId) => { channel.overwriteDeletes.push(userId); },
    },
  };
  if (type === 11 || type === 12) {
    channel.setArchived = async (value) => {
      channel.setArchivedCalls.push(value);
      channel.archived = value;
    };
    const members = new FakeCache();
    channel.membersMap = members;
    channel.members = {
      fetch: async () => members,
      add: async (userId) => { members.set(userId, { id: userId }); channel.memberAdded?.push(userId); },
      remove: async (userId) => { members.delete(userId); channel.memberRemoved?.push(userId); },
    };
    channel.memberAdded = [];
    channel.memberRemoved = [];
  }
  return channel;
}

function fakeClient({ channels = [], threads = [], archived = [], roles = [] } = {}) {
  const cache = new FakeCache();
  for (const ch of [...channels, ...threads]) cache.set(ch.id, ch);
  const activeThreads = new FakeCache(threads.map((t) => [t.id, t]));
  const archivedThreads = new FakeCache(archived.map((t) => [t.id, t]));
  const created = [];
  const roleCache = new FakeCache(roles.map((r) => [r.id, r]));
  const guild = {
    id: 'guild-1',
    roles: {
      cache: roleCache,
      fetch: async () => roleCache,
      create: async (opts) => {
        const role = { id: `role-${opts.name}`, name: opts.name, mentionable: true, setMentionable: async () => {} };
        roleCache.set(role.id, role);
        return role;
      },
    },
    members: { me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: () => 1 } } } },
    channels: {
      cache,
      fetch: async () => cache,
      fetchActiveThreads: async () => ({ threads: activeThreads }),
      fetchArchivedThreads: async () => ({ threads: archivedThreads }),
      create: async (opts) => {
        created.push(opts);
        return fakeChannel({ name: opts.name, type: opts.type, id: `chan-${opts.name}` });
      },
    },
  };
  return { client: { user: { id: 'bot-1' }, guilds: { fetch: async () => guild } }, created, cache };
}

function adapterFor(opts) {
  const warnings = [];
  const log = { warn: (m) => warnings.push(String(m)), info: () => {} };
  const fake = fakeClient(opts);
  const io = createDiscordAdapter({ client: fake.client, guildId: 'guild-1', log });
  return { io, warnings, ...fake };
}

describe('adapter: deleteChannel is honest about failures', () => {
  it('keeps the cached channel and reports it still present when delete fails', async () => {
    const den = fakeChannel({ name: 'wolf-den' });
    den.delete = async () => { throw new Error('Missing Permissions'); };
    const { io, warnings } = adapterFor({ channels: [den] });
    const gone = await io.deleteChannel('wolf-den');
    assert.equal(gone, false, 'a failed delete must not claim the room is gone');
    assert.ok(warnings.some((w) => /wolf-den/.test(w) && /still present/i.test(w)), `warned: ${warnings}`);
    assert.equal(await io.findChannelId('wolf-den'), den.id, 'cache entry kept so the live channel is not re-fetched as fresh');
  });

  it('drops the cache entry only after a confirmed delete', async () => {
    const den = fakeChannel({ name: 'wolf-den' });
    const { io, cache } = adapterFor({ channels: [den] });
    assert.equal(await io.deleteChannel('wolf-den'), true);
    assert.equal(den.deleted, true);
    cache.delete(den.id); // simulate guild cache refresh after Discord deleted it
    assert.equal(await io.findChannelId('wolf-den'), null, 'cache entry cleared after success');
  });
});

describe('adapter: archived threads are found and revived', () => {
  it('unarchives an archived private thread before sending into it', async () => {
    const parent = fakeChannel({ name: 'village-square' });
    const den = fakeChannel({ name: 'wolf-den', type: 12, id: 'thread-wolf', archived: true });
    const { io } = adapterFor({ channels: [parent], archived: [den] });
    const res = await io.send('wolf-den', { content: 'night falls' });
    assert.equal(res, 'posted-1');
    assert.deepEqual(den.setArchivedCalls, [false]);
    assert.equal(den.archived, false);
    assert.equal(den.sends.length, 1);
  });

  it('finds archived threads through the parent channel API too', async () => {
    const den = fakeChannel({ name: 'wolf-den', type: 12, id: 'thread-wolf', archived: true });
    const archivedThreads = new FakeCache([[den.id, den]]);
    const parent = fakeChannel({ name: 'village-square' });
    parent.fetchArchivedThreads = async () => ({ threads: archivedThreads });
    const { io } = adapterFor({ channels: [parent] });
    assert.equal(await io.findChannelId('wolf-den'), 'thread-wolf');
    assert.equal(den.archived, false);
  });
});

describe('adapter: reused secret thread reconciles membership', () => {
  it('removes stale members from an earlier game and invites the new allow list', async () => {
    const den = fakeChannel({ name: 'wolf-den', type: 12, id: 'thread-wolf' });
    for (const id of ['u_old', 'u1']) den.membersMap.set(id, { id });
    const { io } = adapterFor({ threads: [den] });
    const id = await io.createSecretThread({ parent: 'village-square', name: 'wolf-den', allow: ['u1', 'u2'] });
    assert.equal(id, 'thread-wolf');
    assert.deepEqual(den.memberRemoved, ['u_old']);
    assert.ok(den.memberAdded.includes('u1') && den.memberAdded.includes('u2'));
    assert.equal(den.membersMap.has('u_old'), false);
    assert.equal(den.membersMap.has('u1'), true);
    assert.equal(den.membersMap.has('u2'), true);
    assert.equal(den.membersMap.has('bot-1'), false);
  });

  it('unarchives a reused thread from an earlier game before inviting members', async () => {
    const den = fakeChannel({ name: 'wolf-den', type: 12, id: 'thread-wolf', archived: true });
    const { io } = adapterFor({ archived: [den] });
    await io.createSecretThread({ parent: 'village-square', name: 'wolf-den', allow: ['u1'] });
    assert.equal(den.archived, false);
    assert.ok(den.memberAdded.includes('u1'));
  });
});

describe('adapter: no-boost fallback + cleanup', () => {
  it('falls back to a private channel when the guild cannot create private threads', async () => {
    const parent = fakeChannel({ name: 'village-square' });
    parent.threads = { create: async () => { throw new Error('Missing Permissions: private threads unavailable'); } };
    const { io, created, warnings } = adapterFor({ channels: [parent] });
    const id = await io.createSecretThread({ parent: 'village-square', name: 'wolf-den', allow: ['u1', 'u2'] });
    assert.equal(id, 'chan-wolf-den');
    const denCreates = created.filter((o) => o.name === 'wolf-den');
    assert.equal(denCreates.length, 1);
    const opts = denCreates[0];
    assert.equal(opts.name, 'wolf-den');
    assert.equal(opts.type, 0, 'GuildText fallback');
    assert.ok(opts.permissionOverwrites.some((o) => o.id === 'guild-1' && Array.isArray(o.deny) && o.deny.length > 0), 'everyone denied');
    assert.ok(opts.permissionOverwrites.some((o) => o.id === 'u1' && o.allow));
    assert.ok(opts.permissionOverwrites.some((o) => o.id === 'u2' && o.allow));
    assert.ok(warnings.some((w) => /using a private channel/i.test(w)));
  });

  it('cleanup deletes private threads as well as text channels', async () => {
    const square = fakeChannel({ name: 'village-square' });
    const den = fakeChannel({ name: 'wolf-den', type: 12, id: 'thread-wolf' });
    const graveyard = fakeChannel({ name: 'graveyard', type: 12, id: 'thread-grave' });
    const { io } = adapterFor({ channels: [square], threads: [den, graveyard] });
    assert.equal(await io.deleteChannel('wolf-den'), true);
    assert.equal(await io.deleteChannel('graveyard'), true);
    assert.equal(await io.deleteChannel('village-square'), true);
    assert.equal(den.deleted, true);
    assert.equal(graveyard.deleted, true);
    assert.equal(square.deleted, true);
  });
});

describe('adapter: #village-square is public read-only, writable by @Alive', () => {
  const aliveRole = { id: 'role-alive', name: 'Alive', mentionable: true, setMentionable: async () => {} };

  it('creates the public room readable by @everyone, SendMessages denied, @Alive allowed to write', async () => {
    const { io, created } = adapterFor({ roles: [aliveRole] });
    await io.createChannel({ name: 'village-square', public: true, deny: [], allow: [] });
    const opts = created.find((o) => o.name === 'village-square');
    assert.ok(opts, 'village-square was created');
    const everyone = opts.permissionOverwrites.find((o) => o.id === 'guild-1');
    assert.ok(everyone.allow.includes(PermissionFlagsBits.ViewChannel), 'everyone can see the village');
    assert.ok(everyone.deny.includes(PermissionFlagsBits.SendMessages), 'everyone else is read-only');
    assert.ok(everyone.deny.includes(PermissionFlagsBits.ManageThreads), 'everyone loses ManageThreads so private secret threads cannot be browsed');
    assert.ok(everyone.deny.includes(PermissionFlagsBits.CreatePublicThreads));
    assert.ok(everyone.deny.includes(PermissionFlagsBits.CreatePrivateThreads));
    assert.ok(!everyone.deny.includes(PermissionFlagsBits.ViewChannel), 'not hidden from the server');
    const alive = opts.permissionOverwrites.find((o) => o.id === 'role-alive');
    assert.ok(alive, '@Alive gets its own overwrite');
    assert.ok(alive.allow.includes(PermissionFlagsBits.SendMessages), 'alive players can talk');
    assert.ok(alive.allow.includes(PermissionFlagsBits.ViewChannel));
    assert.ok(alive.deny.includes(PermissionFlagsBits.ManageThreads), 'alive players cannot browse secret private threads');
  });

  it('repairs an existing village-square on reuse instead of denying @everyone', async () => {
    const square = fakeChannel({ name: 'village-square' });
    const { io } = adapterFor({ channels: [square], roles: [aliveRole] });
    await io.createChannel({ name: 'village-square', public: true, deny: [], allow: [] });
    const ev = square.overwriteEdits.find((e) => e.userId === 'guild-1');
    assert.deepEqual(ev.perms, { ViewChannel: true, SendMessages: false, CreatePublicThreads: false, CreatePrivateThreads: false, ManageThreads: false });
    const al = square.overwriteEdits.find((e) => e.userId === 'role-alive');
    assert.deepEqual(al.perms, { ViewChannel: true, SendMessages: true, CreatePublicThreads: false, CreatePrivateThreads: false, ManageThreads: false });
  });

  it('a private channel (fallback secret room) is still hidden from @everyone', async () => {
    const { io, created } = adapterFor({});
    await io.createChannel({ name: 'wolf-den', deny: ['@everyone:ViewChannel'], allow: ['u1'] });
    const opts = created.find((o) => o.name === 'wolf-den');
    const everyone = opts.permissionOverwrites.find((o) => o.id === 'guild-1');
    assert.ok(everyone.deny.includes(PermissionFlagsBits.ViewChannel));
  });
});

describe('lifecycle: secret rooms match the thread model', () => {
  const players = ['w1', 'm1', 'm2', 'v1'];
  const roles = { w1: 'Wolf', m1: 'Mason', m2: 'Mason', v1: 'Villager' };

  it('provisionPlan marks secret rooms as threads under village-square with matching members/allow', () => {
    const plan = provisionPlan(players, roles);
    for (const name of ['wolf-den', 'mason-lodge', 'graveyard']) {
      const room = plan.channels.find((c) => c.name === name);
      assert.ok(room, `${name} provisioned`);
      assert.equal(room.kind, 'thread');
      assert.equal(room.parent, 'village-square');
      assert.deepEqual(room.allow.map((a) => a.split(':')[0]), room.members, 'allow list mirrors thread invite list');
      assert.ok(Array.isArray(room.members));
    }
    assert.deepEqual(plan.channels.find((c) => c.name === 'wolf-den').members, ['w1']);
    assert.deepEqual(plan.channels.find((c) => c.name === 'mason-lodge').members, ['m1', 'm2']);
    assert.deepEqual(plan.channels.find((c) => c.name === 'graveyard').members, [], 'graveyard starts empty');
    assert.ok(!plan.channels.some((c) => c.name === 'admin-audit'));
  });

  it('cancelGamePlan names the secret threads for cleanup as well as the channels', () => {
    const plan = cancelGamePlan('g1', players, roles);
    assert.deepEqual(plan.deleteThreads.slice().sort(), ['graveyard', 'mason-lodge', 'wolf-den']);
    assert.ok(plan.deleteChannels.includes('village-square'));
    assert.ok(plan.deleteChannels.includes('wolf-den'));
  });
});
