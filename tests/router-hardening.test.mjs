// tests/router-hardening.test.mjs — slow component deferral, double-click
// guards, and typed-name parity for /forge (router findings 1, 10 + parity).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';
import { ROLE_CHECK_BUTTON_ID } from '../src/discord/interactions.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z'); // 22:00 ET -> night phase

function fakeIo() {
  const calls = { sends: [], dms: [], edits: [] };
  let n = 0;
  return {
    calls,
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { n += 1; return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage(...args) { calls.edits.push(args); },
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async setSilence() { return true; },
    async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a-role', dead: 'd-role', player: 'p-role' }; },
    async displayNames(ids) {
      return Object.fromEntries(ids.map((id) => [id, `Villager ${String(id).replace(/^u/, '')}`]));
    },
  };
}

function makeInteraction({
  kind = 'button',
  customId = null,
  commandName = null,
  userId = 'u1',
  admin = false,
  values = [],
  options = {},
  withDeferUpdate = true,
} = {}) {
  const calls = { deferReply: [], deferUpdate: 0, reply: [], editReply: [], followUp: [], update: [] };
  const i = {
    guildId: GUILD,
    channelId: 'c',
    user: { id: userId },
    member: { permissions: { has: (p) => (p === 'ManageGuild' ? admin : false) } },
    customId,
    commandName,
    values,
    deferred: false,
    replied: false,
    calls,
    options: {
      getSubcommand: () => null,
      getString: (k) => options[k] ?? null,
      getUser: (k) => options[`user_${k}`] ?? null,
      getFocused: () => '',
    },
    async deferReply(opts) { calls.deferReply.push(opts); i.deferred = true; },
    async reply(body) { calls.reply.push(body); i.replied = true; return body; },
    async editReply(body) { calls.editReply.push(body); i.replied = true; return body; },
    async followUp(body) { calls.followUp.push(body); return body; },
    async update(body) { calls.update.push(body); i.replied = true; return body; },
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select',
    isAutocomplete: () => false,
    isFromMessage: () => kind === 'button' || kind === 'select',
  };
  if (withDeferUpdate) {
    i.deferUpdate = async () => { calls.deferUpdate += 1; i.deferred = true; };
  }
  return i;
}

async function setup({ roles = null, start = false, players = ['u1', 'u2', 'u3', 'u4', 'u5'] } = {}) {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store,
    io,
    clock: () => NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  if (start && roles) {
    const res = await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
    assert.equal(res.ok, true, res.content);
  }
  const router = createRouter({
    manager,
    io,
    isAdmin: (m) => Boolean(m?.permissions?.has?.('ManageGuild')),
  });
  const listPlayers = () => store.getPlayers(`guild:${GUILD}`);
  const userWith = (roleId) => listPlayers().find((p) => String(p.role).split(':')[0] === roleId)?.userId;
  return { store, io, manager, router, listPlayers, userWith };
}

describe('slow button/select interactions defer and answer exactly once', () => {
  it('lobby-join defers ephemerally before joining and answers by editing the ack', async () => {
    const h = await setup();
    const i = makeInteraction({ customId: 'lobby-join', userId: 'u2' });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1, 'join must be deferred');
    assert.ok(i.calls.deferReply[0]?.flags & MessageFlags.Ephemeral, 'ack stays ephemeral');
    assert.equal(i.calls.editReply.length, 1, 'exactly one follow-up reply');
    assert.equal(i.calls.reply.length, 0, 'no late interaction.reply');
    assert.equal(i.calls.followUp.length, 0);
    assert.match(String(i.calls.editReply[0].content), /join/i);
    assert.ok(h.listPlayers().some((p) => p.userId === 'u2'), 'player actually joined');
  });

  it('lobby-leave defers ephemerally and answers once', async () => {
    const h = await setup();
    const i = makeInteraction({ customId: 'lobby-leave', userId: 'u3' });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1);
    assert.ok(i.calls.deferReply[0]?.flags & MessageFlags.Ephemeral);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
    assert.ok(!h.listPlayers().some((p) => p.userId === 'u3'), 'player actually left');
  });

  it('game-start defers before the slow start and double-click answers "already starting"', async () => {
    const h = await setup();
    let starts = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const realStart = h.manager.start.bind(h.manager);
    h.manager.start = async (args) => {
      starts += 1;
      await gate;
      return realStart(args);
    };

    const first = makeInteraction({ customId: 'game-start', userId: 'u1', admin: true });
    const p1 = h.router.handle(first);
    // Second click lands while the first start is still awaiting.
    const second = makeInteraction({ customId: 'game-start', userId: 'u1', admin: true });
    const p2 = h.router.handle(second);
    await new Promise((r) => setImmediate(r));

    assert.equal(starts, 1, 'start runs exactly once');
    assert.match(
      String(second.calls.reply[0]?.content ?? second.calls.editReply[0]?.content ?? ''),
      /already starting/i,
      'second click is told the game is already starting',
    );
    assert.equal(first.calls.deferReply.length, 1, 'the real click deferred');
    assert.ok(first.calls.deferReply[0]?.flags & MessageFlags.Ephemeral);

    release();
    await Promise.all([p1, p2]);
    assert.equal(starts, 1);
    assert.equal(first.calls.editReply.length, 1);
    assert.equal(first.calls.reply.length, 0);
    assert.match(String(second.calls.reply[0]?.content ?? second.calls.editReply[0]?.content ?? ''), /already starting/i);
    assert.equal(second.calls.editReply.length, 0, 'second click does not double-answer');

    // Once the first run has settled the guard releases for a later attempt.
    let later = 0;
    h.manager.start = async () => { later += 1; return { ok: false, content: 'Game already started.' }; };
    const third = makeInteraction({ customId: 'game-start', userId: 'u1', admin: true });
    await h.router.handle(third);
    assert.equal(later, 1, 'guard did not wedge the button');
    assert.doesNotMatch(String(third.calls.editReply[0]?.content ?? ''), /already starting/i);
  });

  it('concurrent same-user lobby clicks are guarded to one mutation', async () => {
    const h = await setup();
    let joins = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const realJoin = h.manager.join.bind(h.manager);
    h.manager.join = async (guildId, userId) => {
      joins += 1;
      await gate;
      return realJoin(guildId, userId);
    };

    const first = makeInteraction({ customId: 'lobby-join', userId: 'u2' });
    const p1 = h.router.handle(first);
    const second = makeInteraction({ customId: 'lobby-join', userId: 'u2' });
    const p2 = h.router.handle(second);
    await new Promise((r) => setImmediate(r));

    assert.equal(joins, 1, 'join runs once');
    assert.match(String(second.calls.reply[0]?.content ?? second.calls.editReply[0]?.content ?? ''), /already/i);
    release();
    await Promise.all([p1, p2]);
    assert.equal(joins, 1);
    assert.equal(first.calls.editReply.length, 1);
  });

  it('game-cancel defers ephemerally and answers once', async () => {
    const h = await setup();
    const i = makeInteraction({ customId: 'game-cancel', userId: 'u1', admin: true });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1);
    assert.ok(i.calls.deferReply[0]?.flags & MessageFlags.Ephemeral);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
  });

  it('werewolf:check-role defers before building the panel and edits the ack', async () => {
    const h = await setup({ start: true, roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const i = makeInteraction({ customId: ROLE_CHECK_BUTTON_ID, userId: 'u2' });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1);
    assert.ok(i.calls.deferReply[0]?.flags & MessageFlags.Ephemeral);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
    assert.ok(Array.isArray(i.calls.editReply[0].components));
  });

  it('action-panel mode button defers update and edits the panel exactly once', async () => {
    const h = await setup({ start: true, roles: ['wolf', 'witch', 'doctor', 'villager', 'villager'] });
    const witch = h.userWith('witch');
    const i = makeInteraction({ customId: 'actmode:witch:kill', userId: witch });
    await h.router.handle(i);

    assert.equal(i.calls.deferUpdate, 1, 'slow displayNames panel work deferred via deferUpdate');
    assert.equal(i.calls.deferReply.length, 0);
    assert.equal(i.calls.editReply.length, 1, 'original panel edited exactly once');
    assert.equal(i.calls.update.length, 0);
    assert.equal(i.calls.reply.length, 0);
    assert.ok(i.calls.editReply[0].components.length > 0);
  });

  it('action-panel select defers update, submits, and edits the confirmation once', async () => {
    const h = await setup({ start: true, roles: ['wolf', 'witch', 'doctor', 'villager', 'villager'] });
    const witch = h.userWith('witch');
    const target = h.listPlayers().find((p) => p.userId !== witch && p.alive).userId;
    const i = makeInteraction({
      kind: 'select',
      customId: 'act:witch',
      userId: witch,
      values: [`kill:${target}`],
    });
    await h.router.handle(i);

    assert.equal(i.calls.deferUpdate, 1);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
    assert.match(String(i.calls.editReply[0].content), /recorded|potion|poison/i);
  });
});

describe('/forge target resolution parity', () => {
  it('accepts a typed player name when the user picker is null', async () => {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const forger = h.userWith('forger-wolf');
    const target = h.listPlayers().find((p) => p.userId !== forger && p.alive).userId;
    const i = makeInteraction({
      kind: 'command',
      commandName: 'forge',
      userId: forger,
      options: { player: `Villager ${target.replace(/^u/, '')}`, text: 'Seer' },
    });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1);
    assert.equal(i.calls.editReply.length, 1);
    const content = String(i.calls.editReply[0].content);
    assert.doesNotMatch(content, /Something went wrong|Cannot read properties/);
    assert.match(content, /revealed|recorded|wrote|set/i);
    const game = h.manager._game(GUILD);
    const night = h.manager._run(game)?.night ?? 1;
    const action = h.store.getAction(h.manager.gameIdFor(GUILD), night, 'forge', forger);
    assert.ok(action, 'forge action stored');
    assert.equal(action.targetId, target);
    assert.equal(action.payload.text, 'Seer');
  });

  it('still accepts a user-picker target', async () => {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const forger = h.userWith('forger-wolf');
    const target = h.listPlayers().find((p) => p.userId !== forger && p.alive).userId;
    const i = makeInteraction({
      kind: 'command',
      commandName: 'forge',
      userId: forger,
      options: { user_target: { id: target }, text: 'Seer' },
    });
    await h.router.handle(i);

    assert.equal(i.calls.editReply.length, 1);
    const game = h.manager._game(GUILD);
    const night = h.manager._run(game)?.night ?? 1;
    const action = h.store.getAction(h.manager.gameIdFor(GUILD), night, 'forge', forger);
    assert.ok(action, 'forge action stored');
    assert.equal(action.targetId, target);
  });

  it('refuses cleanly when neither target form is given', async () => {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const forger = h.userWith('forger-wolf');
    const i = makeInteraction({
      kind: 'command',
      commandName: 'forge',
      userId: forger,
      options: { text: 'Seer' },
    });
    await h.router.handle(i);

    assert.equal(i.calls.editReply.length, 1);
    assert.match(String(i.calls.editReply[0].content), /Pick a target or type `player:<name>`/);
  });
});
