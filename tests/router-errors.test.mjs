// tests/router-errors.test.mjs — the router's top-level failure surface.
//
// Live report: `/game cancel` answered "Something went wrong: io.send: channel
// not found: village-square" — an opaque string nobody could act on. Known
// failure classes must explain the fix; unknown failures keep a generic line,
// log the stack with a correlation id, and quote that id to the user. And one
// interaction must never receive two ephemeral replies (or none).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRouter } from '../src/runtime/router.js';

const GUILD = '111111111111111111';

function makeInteraction({
  kind = 'button',
  customId = null,
  commandName = null,
  sub = null,
  deferred = false,
  replied = false,
  failReply = false,
} = {}) {
  const calls = { reply: [], editReply: [], followUp: [], update: [], respond: [], deferReply: 0 };
  const interaction = {
    guildId: GUILD,
    channelId: 'chan-lobby',
    user: { id: 'u1' },
    member: { permissions: { has: () => true } },
    customId,
    commandName,
    values: [],
    deferred,
    replied,
    calls,
    options: {
      getSubcommand: () => sub,
      getString: () => null,
      getUser: () => null,
      getFocused: () => { throw new Error('autocomplete boom'); },
    },
    isAutocomplete: () => kind === 'autocomplete',
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select',
    isFromMessage: () => false,
    async deferReply() { calls.deferReply += 1; interaction.deferred = true; },
    async reply(body) {
      calls.reply.push(body);
      interaction.replied = true;
      if (failReply) throw new Error('reply network failure');
      return body;
    },
    async editReply(body) {
      calls.editReply.push(body);
      if (failReply) throw new Error('edit network failure');
      return body;
    },
    async followUp(body) {
      calls.followUp.push(body);
      interaction.replied = true;
      if (failReply) throw new Error('followup network failure');
      return body;
    },
    async update(body) { calls.update.push(body); interaction.replied = true; return body; },
    async respond(value) { calls.respond.push(value); return value; },
  };
  return interaction;
}

function routerThrowing(err, { newRef = () => 'ref123' } = {}) {
  const logged = [];
  const boom = async () => { throw err; };
  const manager = {
    join: boom,
    cancel: boom,
    vote: boom,
    submit: boom,
    myrole: boom,
  };
  const router = createRouter({
    manager,
    io: {},
    log: { error: (line) => logged.push(String(line)), warn() {}, info() {} },
    isAdmin: () => true,
    newRef,
  });
  return { router, logged };
}

function routerReturning(result, { newRef = () => 'ref123' } = {}) {
  const logged = [];
  const manager = { join: async () => result };
  const router = createRouter({
    manager,
    io: {},
    log: { error: (line) => logged.push(String(line)), warn() {}, info() {} },
    isAdmin: () => true,
    newRef,
  });
  return { router, logged };
}

const textOf = (calls) => [...calls.reply, ...calls.editReply, ...calls.followUp, ...calls.update]
  .map((b) => String(b?.content ?? ''))
  .join('\n');

describe('router failure classes are actionable', () => {
  it('names the recovery for a missing channel', async () => {
    const { router, logged } = routerThrowing(new Error('io.send: channel not found: village-square'));
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    // lobby buttons defer first, so the error is delivered by editing the ack.
    assert.equal(i.calls.deferReply, 1);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
    const content = textOf(i.calls);
    assert.match(content, /channels are gone/);
    assert.match(content, /\/game cancel/);
    assert.match(content, /start again/);
    assert.doesNotMatch(content, /io\.send|village-square|Something went wrong/);
    assert.equal(logged.length, 1, 'known failures are logged too');
  });

  it('treats a missing thread like a missing channel', async () => {
    const { router } = routerThrowing(new Error('io.send: thread not found: 1234567890'));
    const i = makeInteraction({ customId: 'vote:u2' });
    await router.handle(i);

    assert.equal(i.calls.reply.length, 1);
    assert.match(textOf(i.calls), /channels are gone.*\/game cancel.*start again/s);
  });

  it('classifies DiscordAPIError unknown-channel by code', async () => {
    const err = Object.assign(new Error('Unknown Channel'), { code: 10003 });
    const { router } = routerThrowing(err);
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    assert.match(textOf(i.calls), /channels are gone.*\/game cancel.*start again/s);
    assert.doesNotMatch(textOf(i.calls), /Something went wrong/);
  });

  it('names the permission and where to grant it (50013)', async () => {
    const err = Object.assign(new Error('Missing Permissions'), { code: 50013 });
    const { router } = routerThrowing(err);
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    const content = textOf(i.calls);
    assert.match(content, /Send Messages/);
    assert.match(content, /Server Settings/);
    assert.match(content, /bot's role/);
    assert.match(content, /Channel Settings/);
    assert.doesNotMatch(content, /Something went wrong/);
  });

  it('names Manage Roles when the error says which permission', async () => {
    const err = new Error('missing permission: Manage Roles');
    const { router } = routerThrowing(err);
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    const content = textOf(i.calls);
    assert.match(content, /\*\*Manage Roles\*\*/);
    assert.match(content, /Server Settings/);
  });

  it('treats Missing Access (50001) as a View Channel permission failure', async () => {
    const err = Object.assign(new Error('Missing Access'), { code: 50001 });
    const { router } = routerThrowing(err);
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    const content = textOf(i.calls);
    assert.match(content, /\*\*View Channel\*\*/);
    assert.match(content, /Server Settings/);
  });

  it('says to run /game create when there is no game', async () => {
    const { router } = routerThrowing(new Error('No game in this server. An admin must run /game create.'));
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    const content = textOf(i.calls);
    assert.match(content, /No game is running/);
    assert.match(content, /\/game create/);
    assert.doesNotMatch(content, /Something went wrong/);
  });

  it('names the wrong phase and tells the player what to do', async () => {
    const { router } = routerThrowing(new Error('`/heal` can only be used during the **night** phase (it is currently day).'));
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    const content = textOf(i.calls);
    assert.match(content, /current phase/);
    assert.match(content, /night/);
    assert.match(content, /Wait for the next phase/);
    assert.doesNotMatch(content, /Something went wrong/);
  });
});

describe('unknown failures keep a generic line, a logged stack and a correlation id', () => {
  it('quotes the ref in the reply and logs it with the stack, without leaking internals', async () => {
    const err = new Error('kaboom: database locked');
    const { router, logged } = routerThrowing(err);
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    assert.equal(i.calls.deferReply, 1);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
    const content = textOf(i.calls);
    assert.match(content, /Something went wrong/);
    assert.match(content, /\bref123\b/);
    assert.doesNotMatch(content, /database locked|kaboom/);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /\[router#ref123\]/);
    assert.ok(logged[0].includes(err.stack), 'the stack is logged');
  });

  it('generates a short hex ref, logs it, and returns the same ref to the user', async () => {
    const { router, logged } = routerThrowing(new Error('mystery'), { newRef: null });
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    const fromLog = /\[router#([0-9a-f]{6})\]/.exec(logged[0]);
    assert.ok(fromLog, `log line has a 6-hex ref: ${logged[0]}`);
    assert.ok(textOf(i.calls).includes(fromLog[1]), 'the reply quotes the logged ref');
  });
});

describe('exactly one ephemeral reply per interaction', () => {
  it('does not answer again when the handler already replied before throwing', async () => {
    const { router, logged } = routerThrowing(new Error('io.send: channel not found: village-square'));
    const i = makeInteraction({ customId: 'lobby-join', replied: true });
    await router.handle(i);

    assert.equal(i.calls.reply.length, 0);
    assert.equal(i.calls.followUp.length, 0);
    assert.equal(i.calls.editReply.length, 0);
    assert.equal(i.calls.update.length, 0);
    assert.equal(logged.length, 1, 'the throw is still logged with a ref');
    assert.match(logged[0], /\[router#ref123\]/);
  });

  it('does not retry when the reply itself throws after being recorded', async () => {
    const { router, logged } = routerReturning({ ok: true, content: 'Joined.' });
    const i = makeInteraction({ customId: 'lobby-join', failReply: true });
    await router.handle(i);

    assert.equal(i.calls.reply.length, 0);
    assert.equal(i.calls.followUp.length, 0);
    assert.equal(i.calls.editReply.length, 1, 'one edit attempt only');
    assert.equal(logged.length, 1);
    assert.match(logged[0], /\[router#ref123\]/);
  });

  it('a deferred command whose handler throws is answered once by editing the deferred reply', async () => {
    const { router } = routerThrowing(new Error('io.send: channel not found: village-square'));
    const i = makeInteraction({ kind: 'command', commandName: 'game', sub: 'cancel' });
    await router.handle(i);

    assert.equal(i.calls.deferReply, 1);
    assert.equal(i.calls.editReply.length, 1, 'the deferred reply is edited exactly once');
    assert.equal(i.calls.reply.length, 0);
    assert.equal(i.calls.followUp.length, 0);
    assert.match(textOf(i.calls), /\/game cancel/);
  });

  it('a successful handler still replies exactly once', async () => {
    const { router, logged } = routerReturning({ ok: true, content: 'Joined the lobby.' });
    const i = makeInteraction({ customId: 'lobby-join' });
    await router.handle(i);

    assert.equal(i.calls.reply.length, 0);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.followUp.length, 0);
    assert.equal(logged.length, 0);
  });

  it('an autocomplete throw answers with empty choices rather than an ephemeral reply', async () => {
    const { router } = routerThrowing(new Error('boom'), {});
    const i = makeInteraction({ kind: 'autocomplete' });
    await router.handle(i);

    assert.equal(i.calls.reply.length, 0);
    assert.equal(i.calls.editReply.length, 0);
    assert.equal(i.calls.followUp.length, 0);
    assert.deepEqual(i.calls.respond, [[]]);
  });

  it('a throwing /act autocomplete source also answers with empty choices', async () => {
    const logged = [];
    const router = createRouter({
      manager: { abilitiesFor: () => { throw new Error('abilities boom'); } },
      io: {},
      log: { error: (line) => logged.push(String(line)), warn() {}, info() {} },
      isAdmin: () => true,
    });
    const i = makeInteraction({ kind: 'autocomplete', commandName: 'act' });
    await router.handle(i);

    assert.equal(i.calls.reply.length, 0);
    assert.equal(i.calls.editReply.length, 0);
    assert.equal(i.calls.followUp.length, 0);
    assert.deepEqual(i.calls.respond, [[]]);
  });
});
