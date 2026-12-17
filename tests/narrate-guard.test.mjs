// tests/narrate-guard.test.mjs — runtime guard: never post a broken narration.
//
// The narrator's own retry gate lives in src/ai/narrator.js, but the runtime
// must not trust whatever the AI seam returns. A prompt echo / chain-of-thought
// draft (or an empty / runaway reply) must be replaced by the static template
// before anything is posted to Discord.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { renderStaticTemplate } from '../src/ai/narrator.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

// The exact shape of the broken message posted to Discord on 2026-12-15T14:33Z.
const ECHO = [
  '* Role: Narrator',
  '* Constraint 1: Under 120 words',
  '* Constraint 2: Never reveal living roles',
  '* Draft 1 (Mental): The village sleeps beneath a cold moon...',
  'Input Data: {"deceasedNames":[],"revealedRoles":[]}',
].join('\n');

function fakeIo() {
  const calls = { roles: [], channels: [], sends: [], dms: [] };
  let n = 0;
  return {
    calls,
    async assignRole(userId, role) { calls.roles.push({ op: 'add', userId, role }); },
    async removeRole(userId, role) { calls.roles.push({ op: 'remove', userId, role }); },
    async createChannel({ name }) { n += 1; return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage() {},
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

function themeOf(store) {
  const game = store.getGame(`guild:${GUILD}`);
  return [game?.settings?.theme ?? 'Gothic Village', game?.settings?.board?.ai?.tone]
    .filter(Boolean)
    .join(', ');
}

async function game({ generate } = {}) {
  const store = openDb(':memory:');
  const io = fakeIo();
  const warns = [];
  const manager = new GameManager({
    store, io,
    clock: () => NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn: (...args) => warns.push(args.join(' ')), info() {}, error() {} },
  });
  // A key keeps the AI path (rather than aiEnabled=false) in play; the
  // generateSummary hook below stands in for the network call.
  manager.apiKey = 'test-key';
  if (generate) manager.generateSummary = generate;
  const players = ['u1', 'u2', 'u3', 'u4', 'u5'];
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  await manager.start({
    guildId: GUILD,
    actorId: 'u1',
    overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'] },
  });
  return { store, io, manager, warns };
}

function startSend(io) {
  return io.calls.sends.find(
    (s) => s.target === 'village-square' && /village convenes|Night 1 falls/.test(String(s.payload?.content ?? '')),
  );
}

describe('runtime narration guard: prompt echo is never posted', () => {
  it('game-start: replaces a prompt echo with the static template on village-square', async () => {
    const h = await game({ generate: async () => ({ text: ECHO }) });
    const sent = startSend(h.io);
    assert.ok(sent, 'the game-start announcement must still post');
    const content = String(sent.payload.content);
    assert.doesNotMatch(content, /constraint/i);
    assert.doesNotMatch(content, /draft 1/i);
    assert.doesNotMatch(content, /input data/i);
    assert.doesNotMatch(content, /role:\s*narrator/i);

    const expected = renderStaticTemplate({ kind: 'game-start', players: 5 }, themeOf(h.store));
    assert.ok(content.endsWith(expected), `expected static template prose, got: ${content}`);

    const rejectWarns = h.warns.filter((w) => w.startsWith('[narrate] rejected AI summary:'));
    assert.equal(rejectWarns.length, 2, 'one warn per rejected narrator event (public + wolf lore)');
  });

  it('dawn: the posted announcement uses static prose, not the echo', async () => {
    const h = await game({ generate: async () => ({ text: ECHO }) });
    await h.manager.resolveDawn(GUILD);
    const dawn = h.io.calls.sends.find(
      (s) => s.target === 'village-square' && /Dawn breaks/.test(String(s.payload?.content ?? '')),
    );
    assert.ok(dawn, 'the dawn announcement must post');
    const content = String(dawn.payload.content);
    assert.doesNotMatch(content, /constraint/i);
    assert.doesNotMatch(content, /draft 1/i);
    assert.doesNotMatch(content, /input data/i);
    const expected = renderStaticTemplate({ kind: 'dawn', night: 1, deaths: [] }, themeOf(h.store));
    assert.ok(content.includes(expected), `expected static dawn prose, got: ${content}`);
  });

  it('rejects every sanity-gate trigger plus over-long and too-short text', async () => {
    const h = await game({ generate: async () => ({ text: 'A quiet dawn settles over the village square.' }) });
    const expectedDawn = renderStaticTemplate({ kind: 'dawn', night: 1, deaths: [] }, themeOf(h.store));
    const bad = [
      '* Constraint 1: keep the narration under one hundred and twenty words tonight',
      'SPOILER RULES: never mention living players or wolf-den logs in this village',
      'Input Data: {"deceasedNames":[],"revealedRoles":[]} should never be echoed to players',
      '* Draft 1 (Mental): I will describe a foggy morning over the quiet village',
      'Role: Narrator\nA prompt echo long enough to pass the length check for this village',
      'A'.repeat(1001),
      'Too short.',
    ];
    for (const text of bad) {
      h.manager.generateSummary = async () => ({ text });
      const out = await h.manager._narrate({ kind: 'dawn', night: 1, deaths: [] }, GUILD);
      assert.equal(out, expectedDawn, `should fall back for: ${text.slice(0, 60)}`);
    }
  });

  it('passes a good summary through unchanged', async () => {
    const good = 'Mist curls over the empty square as the village wakes to a cold dawn.';
    const h = await game({ generate: async () => ({ text: good }) });
    const out = await h.manager._narrate({ kind: 'dawn', night: 1, deaths: [] }, GUILD);
    assert.equal(out, good);
    assert.ok(!h.warns.some((w) => w.startsWith('[narrate] rejected AI summary:')), 'no rejection warn');
  });

  it('trims edges and collapses 3+ blank lines', async () => {
    const h = await game({ generate: async () => ({ text: 'The mist rises.\n\n\n\n\nThe village waits.' }) });
    const out = await h.manager._narrate(
      { kind: 'dawn', night: 1, deaths: [] },
      GUILD,
    );
    assert.equal(out, 'The mist rises.\n\nThe village waits.');
  });

  it('never throws when the AI seam throws, and falls back to the static template', async () => {
    const h = await game({ generate: async () => { throw new Error('AI seam exploded'); } });
    const sent = startSend(h.io);
    assert.ok(sent, 'start must still post despite the narrator failure');
    assert.doesNotMatch(String(sent.payload.content), /constraint|draft 1|input data/i);

    const expectedDawn = renderStaticTemplate({ kind: 'dawn', night: 1, deaths: [] }, themeOf(h.store));
    const out = await h.manager._narrate({ kind: 'dawn', night: 1, deaths: [] }, GUILD);
    assert.equal(out, expectedDawn);
    assert.ok(
      h.warns.some((w) => w.startsWith('[narrate] rejected AI summary:') && w.includes('AI seam exploded')),
      'the thrown seam error is logged as a rejected summary',
    );
  });
});
