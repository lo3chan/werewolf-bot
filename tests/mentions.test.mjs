// tests/mentions.test.mjs — a ping that cannot ping is a bug, not a style choice.
//
// Discord needs BOTH a mentionable role and allowed_mentions.roles=parse; the
// adapter created roles without `mentionable` and stripped role mentions from
// every send, so @Werewolf Player / @Alive pings silently did nothing.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createDiscordAdapter, PLAYER_ROLE, STATE_ROLES } from '../src/runtime/discordAdapter.js';

/** Minimal guild/channel/role fakes: enough for roles + channel sends. */
function fakeClient({ existingRole = null } = {}) {
  const created = [];
  const setMentionable = [];
  const sent = [];
  const roleCache = new Map();
  if (existingRole) {
    roleCache.set(existingRole.name, {
      id: 'existing-id',
      name: existingRole.name,
      mentionable: existingRole.mentionable,
      setMentionable: async (v, reason) => { setMentionable.push({ name: existingRole.name, v, reason }); },
    });
  }
  const roles = {
    cache: { find: (fn) => [...roleCache.values()].find(fn) },
    fetch: async () => roles.cache,
    create: async ({ name, mentionable }) => {
      const role = { id: `role-${name}`, name, mentionable: mentionable === true };
      created.push(role);
      roleCache.set(name, role);
      return role;
    },
  };
  const square = {
    name: 'village-square',
    type: 0,
    send: async (body) => { sent.push(body); return { id: 'msg-1' }; },
    messages: { fetch: async () => ({ edit: async () => {} }) },
  };
  const guild = {
    id: 'guild-1',
    roles,
    members: { me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: () => 1 } } } },
    channels: {
      cache: { find: (fn) => [square].find(fn) },
      fetch: async () => [square],
      create: async ({ name, type }) => ({ id: `chan-${name}`, name, type }),
    },
  };
  return {
    created,
    setMentionable,
    sent,
    client: { user: { id: 'bot-1' }, guilds: { fetch: async () => guild } },
  };
}

describe('role pings reach players', () => {
  it('creates every state role mentionable', async () => {
    const f = fakeClient();
    const io = createDiscordAdapter({ client: f.client, guildId: 'guild-1', log: { warn() {}, info() {} } });
    const ids = await io.stateRoleIds();
    assert.deepEqual(Object.keys(ids).sort(), ['alive', 'dead', 'player']);
    assert.equal(f.created.length, 3, 'three public state roles, never a secret one');
    for (const role of f.created) {
      assert.equal(role.mentionable, true, `${role.name} must be mentionable or it cannot ping`);
      assert.deepEqual(STATE_ROLES.includes(role.name), true);
    }
    assert.equal(ids.player, `role-${PLAYER_ROLE}`);
  });

  it('repairs a role that already exists but is not mentionable', async () => {
    const f = fakeClient({ existingRole: { name: 'Alive', mentionable: false } });
    const io = createDiscordAdapter({ client: f.client, guildId: 'guild-1', log: { warn() {}, info() {} } });
    const ids = await io.stateRoleIds();
    assert.equal(ids.alive, 'existing-id');
    assert.deepEqual(f.setMentionable.map((c) => c.name), ['Alive'], 'only the broken role is touched');
    assert.equal(f.setMentionable[0].v, true);
  });

  it('does not churn a role that is already mentionable', async () => {
    const f = fakeClient({ existingRole: { name: 'Alive', mentionable: true } });
    const io = createDiscordAdapter({ client: f.client, guildId: 'guild-1', log: { warn() {}, info() {} } });
    await io.stateRoleIds();
    assert.deepEqual(f.setMentionable, []);
  });

  it('sends allow role mentions by default, so a phase ping is not stripped', async () => {
    const f = fakeClient();
    const io = createDiscordAdapter({ client: f.client, guildId: 'guild-1', log: { warn() {}, info() {} } });
    await io.send('village-square', { content: '<@&role-Alive> Night falls.' });
    const body = f.sent[0];
    assert.match(String(body.content), /<@&role-Alive>/);
    assert.ok(body.allowedMentions, 'allowed_mentions must be set explicitly');
    assert.deepEqual(body.allowedMentions.parse, ['roles'], 'roles must be parseable or nothing pings');
  });

  it('normalizes parse roles plus an explicit roles array so Discord accepts it', async () => {
    const f = fakeClient();
    const io = createDiscordAdapter({ client: f.client, guildId: 'guild-1', log: { warn() {}, info() {} } });
    await io.send('village-square', {
      content: '<@&role-Alive> dawn.',
      allowedMentions: { parse: ['roles'], roles: ['role-Alive'], users: [] },
    });
    assert.deepEqual(f.sent[0].allowedMentions, { parse: [], roles: ['role-Alive'], users: [] });
  });

  it('keeps an explicit allowlist when the caller passes one', async () => {
    const f = fakeClient();
    const io = createDiscordAdapter({ client: f.client, guildId: 'guild-1', log: { warn() {}, info() {} } });
    const explicit = { parse: [], roles: ['role-Alive'] };
    await io.send('village-square', { content: 'x', allowedMentions: explicit });
    assert.deepEqual(f.sent[0].allowedMentions, explicit);
  });
});
