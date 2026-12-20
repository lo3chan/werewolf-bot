import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T18:00:00Z');

function fakeIo() {
  const calls = { sends: [], dms: [] };
  let n = 0;
  return {
    calls,
    async assignRole() {}, async removeRole() {},
    async createChannel({ name }) { n += 1; return `chan-${name}`; },
    async deleteChannel() {}, async grantChannel() {}, async revokeChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage() {},
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async setSilence() { return true; },
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a-role', dead: 'd-role', player: 'p-role' }; },
    async displayNames(ids) { return Object.fromEntries(ids.map((id) => [id, `Villager ${String(id)}`])); },
  };
}

function interaction({ kind = 'command', commandName = null, customId = null, userId = 'u1', strings = {}, guildId = GUILD } = {}) {
  const calls = { reply: [], editReply: [], followUp: [], update: [], deferUpdate: 0, deferReply: [] };
  const i = {
    guildId, channelId: 'c', user: { id: userId }, member: { permissions: { has: () => false } },
    commandName, customId, values: [], deferred: false, replied: false, calls,
    options: {
      getSubcommand: () => 'show', getString: (k) => strings[k] ?? null,
      getUser: () => null, getFocused: () => '',
    },
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
    isStringSelectMenu: () => false,
    isAutocomplete: () => false,
    isFromMessage: () => kind === 'button',
    async reply(b) { calls.reply.push(b); i.replied = true; return b; },
    async editReply(b) { calls.editReply.push(b); i.replied = true; return b; },
    async followUp(b) { calls.followUp.push(b); return b; },
    async update(b) { calls.update.push(b); return b; },
    async deferReply(o) { calls.deferReply.push(o); i.deferred = true; },
    async deferUpdate() { calls.deferUpdate += 1; i.deferred = true; },
    async respond() {},
  };
  return i;
}

const lastBody = (i) => [...i.calls.reply, ...i.calls.editReply, ...i.calls.followUp, ...i.calls.update].at(-1);
function buttonIds(body) {
  const ids = [];
  for (const row of body?.components ?? []) {
    const comps = row.components ?? row.data?.components ?? [];
    for (const c of comps) ids.push(c.data?.customId ?? c.data?.custom_id ?? c.customId ?? null);
  }
  return ids;
}

async function setup() {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store, io, clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  const players = ['u1', 'u2', 'u3', 'u4'];
  await manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  const startRes = await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
  assert.equal(startRes.ok, true, startRes.content);
  store.markPhase(`guild:${GUILD}`, 'day');
  const router = createRouter({ manager, io, log: { error() {} }, fallbackGuildId: GUILD });
  return { manager, io, router };
}

const rumorCount = (io) => io.calls.sends.filter((s) => s.target === 'village-square' && /rumor spreads/.test(s.payload?.content ?? '')).length;

test('rumor default is one per day and confirmation uses the exact requested prompt', async () => {
  const { manager, io, router } = await setup();
  const before = rumorCount(io);
  const cmd = interaction({ commandName: 'rumor', userId: 'u1', strings: { text: 'secret one' } });
  await router.handle(cmd);
  const prompt = lastBody(cmd);
  assert.equal(prompt?.content, 'are you sure you want to send this rumor? You have 1 rumors remaining for today');
  assert.equal(cmd.calls.deferReply[0]?.flags, 64);
  assert.equal(rumorCount(io), before);
  assert.equal(manager._run(manager._game(GUILD)).rumorsBy?.u1 ?? 0, 0);
  const ids = buttonIds(prompt);
  assert.equal(ids.length, 2);
  assert.ok(ids[0].startsWith('rumorconfirm:'));
  assert.ok(ids[1].startsWith('rumorcancel:'));
  assert.equal(ids[0].split(':')[1], ids[1].split(':')[1]);
  assert.equal(manager.rumorPreview({ guildId: GUILD, actorId: 'u2', text: 'x' }).remaining, 1);
});

test('rumor confirm posts once, spends the daily quota, and rejects double-click and second send', async () => {
  const { manager, io, router } = await setup();
  const before = rumorCount(io);
  const cmd = interaction({ commandName: 'rumor', userId: 'u1', strings: { text: 'secret one' } });
  await router.handle(cmd);
  const confirmId = buttonIds(lastBody(cmd))[0];
  const wrong = interaction({ kind: 'button', customId: confirmId, userId: 'u2' });
  await router.handle(wrong);
  assert.match([...wrong.calls.reply, ...wrong.calls.followUp, ...wrong.calls.editReply].at(-1)?.content ?? '', /not yours/i);
  assert.equal(rumorCount(io), before);

  const btn = interaction({ kind: 'button', customId: confirmId, userId: 'u1' });
  await router.handle(btn);
  assert.equal(rumorCount(io), before + 1);
  assert.equal(btn.calls.editReply.length, 1);
  assert.equal(btn.calls.followUp.length, 0);
  assert.match(btn.calls.editReply.at(-1)?.content ?? '', /Rumor posted anonymously/);
  assert.equal((btn.calls.editReply.at(-1)?.components ?? []).length, 0);
  assert.equal(manager._run(manager._game(GUILD)).rumorsBy?.u1, 1);

  const again = interaction({ kind: 'button', customId: confirmId, userId: 'u1' });
  await router.handle(again);
  assert.equal(rumorCount(io), before + 1);
  const second = interaction({ commandName: 'rumor', userId: 'u1', strings: { text: 'again' } });
  await router.handle(second);
  const rejected = lastBody(second);
  assert.match(rejected?.content ?? '', /already whispered enough today/);
  assert.equal(rejected?.components?.length ?? 0, 0);
  assert.equal(rumorCount(io), before + 1);
});

test('rumor cancel posts nothing and leaves quota untouched', async () => {
  const { manager, io, router } = await setup();
  const before = rumorCount(io);
  const cmd = interaction({ commandName: 'rumor', userId: 'u2', strings: { text: 'draft two' } });
  await router.handle(cmd);
  const ids = buttonIds(lastBody(cmd));
  const btn = interaction({ kind: 'button', customId: ids[1], userId: 'u2' });
  await router.handle(btn);
  assert.match(btn.calls.editReply.at(-1)?.content ?? '', /Rumor cancelled\./);
  assert.equal((btn.calls.editReply.at(-1)?.components ?? []).length, 0);
  assert.equal(rumorCount(io), before);
  assert.equal(manager._run(manager._game(GUILD)).rumorsBy?.u2 ?? 0, 0);
});

test('a newer /rumor draft replaces the pending confirmation and only the new text can post', async () => {
  const { io, router } = await setup();
  const before = rumorCount(io);
  const cmdA = interaction({ commandName: 'rumor', userId: 'u3', strings: { text: 'draft A' } });
  await router.handle(cmdA);
  const idsA = buttonIds(lastBody(cmdA));
  const cmdB = interaction({ commandName: 'rumor', userId: 'u3', strings: { text: 'draft B' } });
  await router.handle(cmdB);
  const idsB = buttonIds(lastBody(cmdB));
  const stale = interaction({ kind: 'button', customId: idsA[0], userId: 'u3' });
  await router.handle(stale);
  assert.match([...stale.calls.reply, ...stale.calls.followUp, ...stale.calls.editReply].at(-1)?.content ?? '', /no longer valid/i);
  assert.equal(rumorCount(io), before);
  const fresh = interaction({ kind: 'button', customId: idsB[0], userId: 'u3' });
  await router.handle(fresh);
  assert.equal(rumorCount(io), before + 1);
  const posted = io.calls.sends.filter((s) => /rumor spreads/.test(s.payload?.content ?? '')).at(-1);
  assert.match(posted?.payload?.content ?? '', /draft B/);
  assert.doesNotMatch(posted?.payload?.content ?? '', /draft A/);
});

test('raised rumor cap is reflected in the confirmation count', async () => {
  const { manager, router } = await setup();
  await manager.setSetting({ guildId: GUILD, key: 'maxRumorsPerDay', value: '3' });
  const cmd = interaction({ commandName: 'rumor', userId: 'u4', strings: { text: 'plural check' } });
  await router.handle(cmd);
  assert.equal(lastBody(cmd)?.content, 'are you sure you want to send this rumor? You have 3 rumors remaining for today');
});
