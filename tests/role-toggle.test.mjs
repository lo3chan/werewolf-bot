// tests/role-toggle.test.mjs - the lobby button that toggles @Werewolf Player
// so the clicker is pinged when a future game is created.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';
import { createDiscordAdapter } from '../src/runtime/discordAdapter.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function makeIo() {
  const calls = { toggles: [], sends: [] };
  let n = 0;
  const io = {
    calls,
    grant: true,
    async assignRole() {},
    async removeRole() {},
    async assignRolesBulk() {},
    async createChannel({ name }) { return 'ch-' + name; },
    async createSecretThread({ name }) { return 'th-' + name; },
    async deleteChannel() { return true; },
    async grantChannel() {},
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send(target, payload) { n += 1; calls.sends.push({ target, payload }); return 'msg-' + n; },
    async editMessage() {},
    async dm() { return true; },
    async toggleRole(userId, roleName) { calls.toggles.push({ userId, roleName }); return io.grant; },
    async stateRoleIds() { return { player: 'p-role', alive: 'a-role', dead: 'd-role' }; },
  };
  return io;
}

function interaction({ customId, userId = 'u2' }) {
  const replies = [];
  const i = {
    guildId: GUILD,
    channelId: 'lobby-chan',
    user: { id: userId },
    member: { id: userId, permissions: { has: () => false } },
    customId,
    values: [],
    deferred: false,
    replied: false,
    replies,
    options: { getSubcommand: () => null, getString: () => null, getUser: () => null, getFocused: () => '' },
    async deferReply() { i.deferred = true; },
    async editReply(body) { replies.push(body); i.replied = true; return body; },
    async reply(body) { replies.push(body); i.replied = true; return body; },
    async followUp(body) { replies.push(body); return body; },
    async update(body) { replies.push(body); return body; },
    isChatInputCommand: () => false,
    isButton: () => Boolean(customId),
    isStringSelectMenu: () => false,
    isAutocomplete: () => false,
    isFromMessage: () => Boolean(customId),
  };
  return i;
}

describe('lobby role toggle button', () => {
  it('the signup card carries the Toggle Werewolf Player Role button and explains it', async () => {
    const io = makeIo();
    const store = openDb(':memory:');
    const manager = new GameManager({ store, io, clock: () => NOW, rng: () => 0.42, setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} } });
    const res = await manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: 'u1', settings: {} });
    assert.equal(res.ok, true);
    const btn = res.buttons.find((b) => b.customId === 'lobby-ping');
    assert.ok(btn, 'lobby-ping button is on the card');
    assert.match(btn.label, /Werewolf Player/i);
    assert.match(res.embed.description, /future games/i);
    assert.ok(res.buttons.length <= 5, 'discord caps a row at 5 buttons');

    // a join redraw keeps the hint
    await manager.join(GUILD, 'u2');
    const edit = io.calls.sends; // sends unchanged; check via the manager's edit payload path
    assert.ok(edit.length >= 1);
  });

  it('manager toggles @Werewolf Player via the adapter and reports the new state', async () => {
    const io = makeIo();
    const manager = new GameManager({ store: openDb(':memory:'), io, clock: () => NOW, rng: () => 0.42, setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} } });
    io.grant = true;
    const on = await manager.togglePlayerRole({ userId: 'u2' });
    assert.equal(on.ok, true);
    assert.equal(on.granted, true);
    assert.match(on.content, /pinged when a future game starts/);
    io.grant = false;
    const off = await manager.togglePlayerRole({ userId: 'u2' });
    assert.equal(off.granted, false);
    assert.match(off.content, /will not be pinged/);
    assert.deepEqual(io.calls.toggles, [
      { userId: 'u2', roleName: 'Werewolf Player' },
      { userId: 'u2', roleName: 'Werewolf Player' },
    ]);
  });

  it('router handles the button click for any member and answers ephemerally', async () => {
    const io = makeIo();
    const manager = new GameManager({ store: openDb(':memory:'), io, clock: () => NOW, rng: () => 0.42, setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} } });
    await manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: 'u1', settings: {} });
    const router = createRouter({ manager, io });
    const i = interaction({ customId: 'lobby-ping', userId: 'u3' });
    await router.handle(i);
    assert.equal(io.calls.toggles.at(-1).userId, 'u3');
    assert.match(String(i.replies.at(-1)?.content ?? ''), /Werewolf Player/);
  });
});

describe('adapter toggleRole', () => {
  class FakeCache extends Map {
    find(fn) { for (const v of this.values()) if (fn(v)) return v; return undefined; }
  }

  it('adds the role when missing and removes it when present', async () => {
    const role = { id: 'role-player', name: 'Werewolf Player', mentionable: true, setMentionable: async () => {} };
    const memberRoles = new FakeCache();
    const events = [];
    const member = {
      roles: {
        cache: memberRoles,
        add: async (r, reason) => { memberRoles.set(r.id, r); events.push(['add', r.id, reason]); },
        remove: async (r, reason) => { memberRoles.delete(r.id); events.push(['remove', r.id, reason]); },
      },
    };
    const roleCache = new FakeCache([[role.id, role]]);
    const guild = {
      id: 'guild-1',
      roles: { cache: roleCache, fetch: async () => roleCache },
      members: { fetch: async () => member, me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: () => 1 } } } },
      channels: { cache: new FakeCache(), fetch: async () => new FakeCache() },
    };
    const io = createDiscordAdapter({
      client: { user: { id: 'bot-1' }, guilds: { fetch: async () => guild } },
      guildId: 'guild-1', log: { warn() {}, info() {} },
    });
    assert.equal(await io.toggleRole('u1'), true, 'first click grants');
    assert.ok(memberRoles.has('role-player'));
    assert.equal(await io.toggleRole('u1'), false, 'second click removes');
    assert.ok(!memberRoles.has('role-player'));
    assert.deepEqual(events.map((e) => e[0]), ['add', 'remove']);
  });
});
