// tests/narrator-spoilers.test.mjs — E1/E2/E3: the AI narrator must see the
// same forged/mangled death reveal the public post shows, must learn when an
// attack was thwarted, and must keep its static fallback on redacted data.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { generateSummary } from '../src/ai/narrator.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z'); // 22:00 ET — inside night
const GOOD_NARRATION = 'Mist curls over the village square as the cold dawn arrives.';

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
      return Object.fromEntries(ids.map((id) => [id, `Player ${String(id).replace(/^u/, '')}`]));
    },
  };
}

function captureFetch() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: GOOD_NARRATION }] } }],
      }),
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

// Gemma requests inline the system prompt ahead of the redacted JSON, separated
// by the "---" rule; non-Gemma requests carry the JSON directly.
function requestPayload(call) {
  const text = call.body?.contents?.[0]?.parts?.[0]?.text ?? '';
  if (call.body?.systemInstruction) return JSON.parse(text);
  const marker = '\n\n---\n\n';
  const idx = text.lastIndexOf(marker);
  return JSON.parse(idx === -1 ? text : text.slice(idx + marker.length));
}

function parseDeathPost(content) {
  const lines = String(content).split('\n');
  const roleLine = lines.find((l) => l.startsWith('**Role:** '));
  const role = roleLine
    ? roleLine.replace('**Role:** ', '').replace(/ _\(forged\)_$/, '')
    : null;
  const wordIdx = lines.findIndex((l) => l.startsWith('> '));
  let words = null;
  if (wordIdx !== -1) {
    const parts = [];
    for (let i = wordIdx; i < lines.length && lines[i].startsWith('> '); i += 1) {
      parts.push(lines[i].slice(2));
    }
    words = parts.join('\n');
  }
  return { role, words };
}

async function setup({ players = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'], roles } = {}) {
  const store = openDb(':memory:');
  const io = fakeIo();
  const fetchImpl = captureFetch();
  const manager = new GameManager({
    store, io,
    clock: () => NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = 'test-key';
  manager.generateSummary = (event, opts = {}) =>
    generateSummary(event, { ...opts, fetchImpl, listModels: null });
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: players[0], settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  const started = await manager.start({
    guildId: GUILD,
    actorId: players[0],
    overrides: roles ? { roles } : {},
  });
  assert.equal(started.ok, true, started.content);
  fetchImpl.calls.length = 0; // ignore the game-start narration
  const byRole = (role) =>
    store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).split(':')[0] === role)?.userId;
  return { store, io, manager, fetchImpl, byRole };
}

describe('E1: forged/mangled death reveals never leak truth to the narrator', () => {
  it('Mangle Role Reveal hides the true role and original last words from the model', async () => {
    const h = await setup({ roles: ['wolf', 'forger-wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const wolf = h.byRole('wolf');
    const forger = h.byRole('forger-wolf');
    const seer = h.byRole('seer');

    const setting = await h.manager.setSetting({
      guildId: GUILD, key: 'forgerMode', value: 'Mangle Role Reveal',
    });
    assert.equal(setting.ok, true, setting.content);
    await h.manager.lastwords({ guildId: GUILD, actorId: seer, text: 'The Doctor is the wolf, I swear it.' });

    const forge = await h.manager.submit({
      guildId: GUILD,
      actorId: forger,
      ability: 'forge',
      targets: [seer],
      text: 'I was the Wolf all along.',
    });
    assert.equal(forge.ok, true, forge.content);
    const maul = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });
    assert.equal(maul.ok, true, maul.content);

    await h.manager.resolveDawn(GUILD);

    const death = h.io.calls.sends
      .map((s) => s.payload?.content ?? '')
      .find((c) => c.includes(`<@${seer}>`) && c.includes('found dead'));
    assert.ok(death, 'public death post must exist');
    const shown = parseDeathPost(death);
    assert.equal(shown.role, 'Mangled Beyond Recognition');
    assert.equal(shown.words, 'I was the Wolf all along.');
    assert.doesNotMatch(death, /\bSeer\b/);
    assert.doesNotMatch(death, /The Doctor is the wolf/);

    assert.ok(h.fetchImpl.calls.length >= 1, 'the model request must be captured');
    const call = h.fetchImpl.calls.at(-1);
    const payload = requestPayload(call);
    assert.equal(payload.revealedRoles[0], 'Mangled Beyond Recognition');
    assert.equal(payload.lastWords[0], 'I was the Wolf all along.');
    // Public post and model payload agree word-for-word on the reveal fields.
    assert.equal(payload.revealedRoles[0], shown.role);
    assert.equal(payload.lastWords[0], shown.words);
    assert.equal(payload.causes[0], 'maul');
    const bodyText = JSON.stringify(call.body);
    assert.ok(bodyText.includes('Mangled Beyond Recognition'));
    assert.ok(bodyText.includes('I was the Wolf all along.'));
    assert.ok(!bodyText.includes('The Doctor is the wolf'));
    assert.ok(!bodyText.includes('Seer'));
  });

  it('replacement last words hide the original words from the model', async () => {
    const h = await setup({ roles: ['wolf', 'forger-wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const wolf = h.byRole('wolf');
    const forger = h.byRole('forger-wolf');
    const seer = h.byRole('seer');

    await h.manager.lastwords({ guildId: GUILD, actorId: seer, text: 'The Doctor is the wolf, I swear it.' });
    const forge = await h.manager.submit({
      guildId: GUILD,
      actorId: forger,
      ability: 'forge',
      targets: [seer],
      text: 'I was the Wolf all along.',
    });
    assert.equal(forge.ok, true, forge.content);
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });

    await h.manager.resolveDawn(GUILD);

    const death = h.io.calls.sends
      .map((s) => s.payload?.content ?? '')
      .find((c) => c.includes(`<@${seer}>`) && c.includes('found dead'));
    assert.ok(death, 'public death post must exist');
    const shown = parseDeathPost(death);
    assert.equal(shown.role, 'Seer');
    assert.equal(shown.words, 'I was the Wolf all along.');
    assert.doesNotMatch(death, /The Doctor is the wolf/);

    const payload = requestPayload(h.fetchImpl.calls.at(-1));
    assert.equal(payload.revealedRoles[0], shown.role);
    assert.equal(payload.lastWords[0], shown.words);
    assert.ok(JSON.stringify(payload).includes('I was the Wolf all along.'));
    assert.ok(!JSON.stringify(payload).includes('The Doctor is the wolf'));
  });
});

describe('E2: a thwarted attack reaches the narrator', () => {
  it('successful doctor heal -> thwartedAttack true; redaction stays the 6 allowed keys', async () => {
    const h = await setup({
      players: ['u1', 'u2', 'u3', 'u4', 'u5'],
      roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'],
    });
    const wolf = h.byRole('wolf');
    const doctor = h.byRole('doctor');
    const victim = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.role === 'villager')?.userId;

    const heal = await h.manager.submit({ guildId: GUILD, actorId: doctor, ability: 'heal', targets: [victim] });
    assert.equal(heal.ok, true, heal.content);
    const maul = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    assert.equal(maul.ok, true, maul.content);

    await h.manager.resolveDawn(GUILD);

    assert.ok(h.fetchImpl.calls.length >= 1, 'the model request must be captured');
    const payload = requestPayload(h.fetchImpl.calls.at(-1));
    assert.equal(payload.thwartedAttack, true);
    assert.deepEqual(Object.keys(payload).sort(), [
      'causes',
      'deceasedNames',
      'lastWords',
      'revealedRoles',
      'rumorCount',
      'thwartedAttack',
    ]);
  });
});

describe('E3: static-template fallback uses redacted event data', () => {
  it('aiEnabled false dawn summary names the deceased and role, never "no one"', async () => {
    const h = await setup({
      players: ['u1', 'u2', 'u3', 'u4', 'u5'],
      roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'],
    });
    const wolf = h.byRole('wolf');
    const seer = h.byRole('seer');

    const setting = await h.manager.setSetting({ guildId: GUILD, key: 'aiEnabled', value: false });
    assert.equal(setting.ok, true, setting.content);
    h.manager.generateSummary = async () => { throw new Error('must not call AI when off'); };

    const maul = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [seer] });
    assert.equal(maul.ok, true, maul.content);
    await h.manager.resolveDawn(GUILD);

    const dawn = h.io.calls.sends
      .map((s) => s.payload?.content ?? '')
      .find((c) => c.includes('Dawn breaks — Night 1 end'));
    assert.ok(dawn, 'dawn announcement must exist');
    assert.ok(dawn.includes(`Player ${seer.replace(/^u/, '')}`), 'names the deceased');
    assert.match(dawn, /Seer/, 'shows the revealed role');
    assert.doesNotMatch(dawn, /\bno one\b/i);
  });
});
