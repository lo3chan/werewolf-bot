// tests/pack-menu-router.test.mjs — the persistent wolf-chat vote menu routes
// selections and the green Kill no one button into the normal maul submit.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRouter } from '../src/runtime/router.js';

const GUILD = '111111111111111111';

function fakeInteraction({ kind, customId, values = [], userId = 'u2' }) {
  const replies = [];
  const i = {
    guildId: GUILD,
    channelId: 'chan-den',
    user: { id: userId },
    member: { permissions: { has: () => false } },
    customId,
    values,
    deferred: false,
    replied: false,
    message: { id: 'pack-msg' },
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select',
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    async reply(body) { replies.push(body); i.replied = true; },
    async followUp(body) { replies.push(body); i.replied = true; },
    async editReply(body) { replies.push(body); },
    async update(body) { replies.push(body); },
    async deferReply() { i.deferred = true; },
  };
  return { i, replies };
}

function routerSpying() {
  const calls = [];
  const manager = {
    async submit(args) { calls.push(args); return { ok: true, content: 'Your vote to maul <@u3> is recorded.' }; },
  };
  const router = createRouter({ manager, io: {}, log: { error() {}, warn() {}, info() {} } });
  return { router, calls };
}

describe('wolf-chat pack vote menu interactions', () => {
  it('dropdown selection submits a maul for the clicking wolf', async () => {
    const { router, calls } = routerSpying();
    const { i, replies } = fakeInteraction({ kind: 'select', customId: 'packvote', values: ['u4'], userId: 'u2' });
    await router.handle(i);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].ability, 'maul');
    assert.deepEqual(calls[0].targets, ['u4']);
    assert.equal(calls[0].actorId, 'u2');
    assert.match(replies[0].content, /recorded/);
  });

  it('green Kill no one button submits the kill-no-one sentinel', async () => {
    const { router, calls } = routerSpying();
    const { i, replies } = fakeInteraction({ kind: 'button', customId: 'packvote:kill-no-one', userId: 'u2' });
    await router.handle(i);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].ability, 'maul');
    assert.deepEqual(calls[0].targets, ['kill-no-one']);
    assert.match(replies[0].content, /recorded/);
  });

  it('a player button on a small pack poll submits that player', async () => {
    const { router, calls } = routerSpying();
    const { i } = fakeInteraction({ kind: 'button', customId: 'packvote:u3', userId: 'u5' });
    await router.handle(i);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].targets, ['u3']);
    assert.equal(calls[0].actorId, 'u5');
  });
});
