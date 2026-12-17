// tests/dm-commands.test.mjs — slash commands and their ephemeral buttons work
// in DMs by resolving the bot's configured game server as the context.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRouter } from '../src/runtime/router.js';

const GUILD = '111111111111111111';

function dmInteraction({ commandName = null, customId = null, kind = 'command', strings = {}, sub = 'show' } = {}) {
  const replies = [];
  const i = {
    guildId: null,
    channelId: 'dm-chan',
    user: { id: 'u1' },
    member: null,
    commandName,
    customId,
    values: [],
    deferred: false,
    replied: false,
    isChatInputCommand: () => kind === 'command',
    isAutocomplete: () => false,
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select',
    options: {
      getSubcommand: () => sub,
      getString: (k) => strings[k] ?? null,
      getUser: () => null,
      getFocused: () => '',
    },
    async deferReply() { i.deferred = true; },
    async reply(body) { replies.push(body); i.replied = true; },
    async editReply(body) { replies.push(body); },
    async followUp(body) { replies.push(body); },
    async update(body) { replies.push(body); },
    async respond() {},
  };
  return { i, replies };
}

function harness() {
  const calls = [];
  const manager = {
    _player: () => ({ userId: 'u1', alive: true }),
    async myrole(args) { calls.push(['myrole', args]); return { content: 'your card' }; },
    async help(args) { calls.push(['help', args]); return { content: 'help card' }; },
    async rumor(args) { calls.push(['rumor', args]); return { content: 'rumor posted' }; },
    async togglePlayerRole(args) { calls.push(['togglePlayerRole', args]); return { content: 'toggled' }; },
    async createGame(args) { calls.push(['createGame', args]); return { ok: true, content: 'created' }; },
  };
  const router = createRouter({ manager, io: {}, log: { error() {}, warn() {}, info() {} }, fallbackGuildId: GUILD });
  return { router, calls };
}

describe('commands work in DMs', () => {
  it('/myrole in a DM resolves the configured guild context', async () => {
    const { router, calls } = harness();
    const { i, replies } = dmInteraction({ commandName: 'myrole' });
    await router.handle(i);
    assert.deepEqual(calls[0], ['myrole', { guildId: GUILD, userId: 'u1' }]);
    assert.match(replies.at(-1).content, /your card/);
  });

  it('/rumor in a DM resolves the configured guild context', async () => {
    const { router, calls } = harness();
    const { i } = dmInteraction({ commandName: 'rumor', strings: { text: 'hello' } });
    await router.handle(i);
    assert.deepEqual(calls[0], ['rumor', { guildId: GUILD, actorId: 'u1', text: 'hello' }]);
  });

  it('/help works in a DM', async () => {
    const { router, calls } = harness();
    const { i, replies } = dmInteraction({ commandName: 'help' });
    await router.handle(i);
    assert.equal(calls[0][0], 'help');
    assert.match(replies.at(-1).content, /help card/);
  });

  it('DM ephemeral buttons resolve the configured guild context', async () => {
    const { router, calls } = harness();
    const { i } = dmInteraction({ kind: 'button', customId: 'lobby-ping' });
    await router.handle(i);
    assert.deepEqual(calls[0], ['togglePlayerRole', { guildId: GUILD, userId: 'u1' }]);
  });

  it('admin commands remain refused in a DM without guild permissions', async () => {
    const { router, calls } = harness();
    const { i, replies } = dmInteraction({ commandName: 'game', sub: 'create', strings: { morning: null } });
    await router.handle(i);
    assert.equal(calls.length, 0, 'no game action runs from a DM');
    assert.match(replies.at(-1).content, /Manage Server|admin/i);
  });
});
