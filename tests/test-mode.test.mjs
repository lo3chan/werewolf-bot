// tests/test-mode.test.mjs — WW_TEST_MODE: one human, a real night cycle.
//
// A solo lobby used to be refused (MIN_PLAYERS 4). Test mode tops the table up
// with inert phantoms: real roles, real votes that can kill them, but no
// Discord presence at all. These tests prove both halves: the cycle runs, and
// no phantom id ever reaches the io adapter.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager, isPhantomId, guardPhantoms, PHANTOM_PREFIX } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function fakeIo() {
  const calls = { roles: [], dms: [], channels: [], sends: [], grants: [], bulks: [] };
  return {
    calls,
    async assignRole(userId, role) { calls.roles.push({ userId, role }); },
    async removeRole(userId, role) { calls.roles.push({ userId, role, remove: true }); },
    async assignRolesBulk(pairs) { calls.bulks.push(pairs.map(([id]) => id)); for (const [id, role] of pairs) calls.roles.push({ userId: id, role }); },
    async createChannel({ name }) { calls.channels.push(name); return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel(userId, name) { calls.grants.push({ userId, name }); },
    async grantChannelBulk(ids, name) { calls.bulks.push(ids); for (const id of ids) calls.grants.push({ userId: id, name }); },
    async setSilenceBulk(ids, on) { calls.bulks.push(ids); for (const id of ids) calls.silences = [...(calls.silences ?? []), { id, on }]; },
    async revokeChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); return 'msg-1'; },
    async editMessage() {},
    async dm(userId, payload) { calls.dms.push({ userId, content: payload.content }); return true; },
    async setSilence() {},
    async adminsIn(ids) { return ids.filter((id) => id === 'u1'); },
  };
}

function harness({ testMode = true } = {}) {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store, io, testMode, clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  return { store, io, manager };
}

async function soloLobby(h) {
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  return h;
}

describe('test mode: one human, phantom table', () => {
  it('is off by default: a solo start is still refused', async () => {
    const h = harness({ testMode: false });
    await soloLobby(h);
    const res = await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, false);
    assert.match(res.content, /players/i);
  });

  it('fills the table to the §3.2 minimum with phantoms', async () => {
    const h = await soloLobby(harness());
    const res = await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, true, res.content);
    const players = h.store.getPlayers(`guild:${GUILD}`);
    assert.equal(players.length, 4, 'three phantoms join the one human');
    assert.equal(players.filter((p) => isPhantomId(p.userId)).length, 3);
    assert.equal(players.filter((p) => p.role).length, 4, 'every seat gets a role');
  });

  it('never sends a phantom to Discord: no role grant, DM, or channel overwrite', async () => {
    const h = await soloLobby(harness());
    await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    const phantomHit = [
      ...h.io.calls.roles,
      ...h.io.calls.dms.map((d) => ({ userId: d.userId })),
      ...h.io.calls.grants,
      ...h.io.calls.bulks.flat().map((userId) => ({ userId })),
    ].filter((c) => isPhantomId(c.userId));
    assert.deepEqual(phantomHit, [], 'a phantom id reached the adapter');
    assert.ok(h.io.calls.dms.some((d) => d.userId === 'u1'), 'the human still gets their role card');
  });

  it('guardPhantoms filters bulk calls and leaves the rest untouched', async () => {
    const io = fakeIo();
    const guarded = guardPhantoms(io);
    await guarded.assignRolesBulk([['u1', 'Alive'], [`${PHANTOM_PREFIX}1`, 'Alive']]);
    await guarded.grantChannelBulk(['u1', `${PHANTOM_PREFIX}2`], 'graveyard');
    assert.deepEqual(io.calls.bulks[0], ['u1']);
    await guarded.send('village-square', { content: 'hi' });
    assert.equal(io.calls.sends.length, 1, 'non-user methods pass straight through');
  });

  it('runs a real night: the human acts, a phantom dies, the log reads clean', async () => {
    const h = await soloLobby(harness());
    const started = await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'villager', 'villager', 'seer'] },
    });
    assert.equal(started.ok, true, started.content);

    const players = h.store.getPlayers(`guild:${GUILD}`);
    const wolf = players.find((p) => String(p.role).split(':')[0] === 'wolf');
    const victim = players.find((p) => isPhantomId(p.userId) && p.alive && p.userId !== wolf.userId);

    // The human may not be the wolf; submit as whoever is.
    const sub = await h.manager.submit({ guildId: GUILD, actorId: wolf.userId, ability: 'maul', targets: [victim.userId] });
    assert.equal(sub.ok, true, sub.content);
    await h.manager.resolveDawn(GUILD);

    const after = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === victim.userId);
    assert.equal(after.alive, false, 'the mauled phantom died');

    const deathPost = h.io.calls.sends.map((s) => String(s.payload.content ?? '')).find((c) => c.includes('found dead'));
    assert.ok(deathPost, 'the death is announced');
    assert.doesNotMatch(deathPost, /<@phantom:/, 'a phantom id must never render as a raw mention');
    assert.match(deathPost, /Phantom \d/);

    const ballot = h.io.calls.sends.map((s) => String(s.payload.content ?? '')).find((c) => /vote to hang/i.test(c));
    assert.ok(ballot, 'the day ballot opens with only the human taking part');
  });

  it('a phantom never receives a command reply path: they cannot submit', async () => {
    const h = await soloLobby(harness());
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'villager', 'villager', 'seer'] } });
    const phantom = h.store.getPlayers(`guild:${GUILD}`).find((p) => isPhantomId(p.userId));
    const res = await h.manager.submit({ guildId: GUILD, actorId: phantom.userId, ability: 'maul', targets: ['u1'] });
    assert.equal(res.ok, false, 'phantoms hold no actions');
  });
});
