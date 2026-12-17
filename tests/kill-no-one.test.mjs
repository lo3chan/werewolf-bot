// tests/kill-no-one.test.mjs - explicit Kill No One option on every poll.
//
// Day hanging ballot: Kill No One is a real option; if it leads the weighted
// tally (and meets the minimum), the day resolves with no hanging.
// Wolf pack vote: wolves can vote Kill No One instead of a player; a unanimous
// Kill No One vote resolves the night with no maul.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { buildHangingPoll, resolveHangingPoll, KILL_NO_ONE_ID, KILL_NO_ONE_LABEL } from '../src/discord/polls.js';
import { buildActionPanel } from '../src/runtime/actionPanel.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T18:00:00Z'); // 13:00 ET - day window

function fakeIo() {
  const calls = { sends: [], edits: [], dms: [] };
  let n = 0;
  return {
    calls,
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { n += 1; return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async pinMessage() { return true; },
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage(target, id, payload) { calls.edits.push({ target, id, payload }); },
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

function harness() {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store, io,
    clock: () => NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  return { store, io, manager };
}

describe('Kill No One on the day hanging ballot', () => {
  it('is a real option with no voter weight of its own', () => {
    const poll = buildHangingPoll(['a', 'b'], { mayorId: 'a' });
    assert.ok(poll.options.includes(KILL_NO_ONE_ID));
    assert.equal(poll.weights[KILL_NO_ONE_ID], undefined);
    assert.equal(poll.options.at(-1), KILL_NO_ONE_ID);
  });

  it('leading the weighted tally resolves with no hanging', () => {
    const r = resolveHangingPoll({ a: KILL_NO_ONE_ID, b: KILL_NO_ONE_ID, c: 'x' }, {});
    assert.equal(r.hangedId, null);
    assert.equal(r.tie, false);
    assert.equal(r.reason, 'no-kill');
    assert.equal(r.tally[KILL_NO_ONE_ID], 2);
  });

  it('below the minimum-2 threshold nobody hangs', () => {
    const r = resolveHangingPoll({ a: KILL_NO_ONE_ID, b: 'x' }, {});
    assert.equal(r.hangedId, null);
    assert.equal(r.reason, 'min-threshold');
  });

  it('a tie with a player follows the tie rule (no hanging by default)', () => {
    const r = resolveHangingPoll({ a: KILL_NO_ONE_ID, b: KILL_NO_ONE_ID, c: 'x', d: 'x' }, {});
    assert.equal(r.hangedId, null);
    assert.equal(r.tie, true);
    assert.equal(r.reason, 'tie-no-lynch');
  });

  it('weighted votes count toward Kill No One (Mayor / eclipse)', () => {
    const r = resolveHangingPoll({ mayor: KILL_NO_ONE_ID, v1: 'x' }, { mayor: 2, v1: 1 });
    assert.equal(r.hangedId, null);
    assert.equal(r.reason, 'no-kill');
    assert.equal(r.tally[KILL_NO_ONE_ID], 2);
  });

  it('the live day ballot accepts a Kill No One vote and resolves without a death', async () => {
    const h = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5'];
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
    for (const p of players.slice(1)) await h.manager.join(GUILD, p);
    const started = await h.manager.start({
      guildId: GUILD, actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'] },
    });
    assert.equal(started.ok, true, started.content);
    const run = h.store.getGame(`guild:${GUILD}`).settings.run;
    const v1 = await h.manager.vote({ guildId: GUILD, voterId: 'u1', targetId: KILL_NO_ONE_ID, messageId: run.pollMessageId });
    assert.equal(v1.ok, true, v1.content);
    assert.match(v1.content, /Kill No One/);
    const poll = h.io.calls.sends.filter((s) => s.target === 'village-square' && s.payload.embed?.title === 'Hanging Vote').at(-1);
    const button = poll.payload.buttons.find((b) => b.customId === `vote:${KILL_NO_ONE_ID}`);
    assert.ok(button, 'Kill No One button is on the ballot');
    assert.equal(button.label, KILL_NO_ONE_LABEL);
    assert.equal(button.style, 'Success');
    assert.equal(button.newRow, true, 'Kill No One starts its own row');
    const edited = h.io.calls.edits.at(-1);
    assert.match(String(edited.payload.embed.description), /Kill No One .*\*\*1\*\* vote/);
    const v2 = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: KILL_NO_ONE_ID, messageId: run.pollMessageId });
    assert.equal(v2.ok, true, v2.content);
    const resolved = await h.manager.resolveDay(GUILD);
    assert.equal(resolved.ok, true, resolved.content);
    for (const p of h.store.getPlayers(`guild:${GUILD}`)) assert.equal(p.alive, true, `${p.userId} should still be alive`);
    const none = h.io.calls.sends.find((s) => s.payload.content?.includes('**No hanging today**'));
    assert.ok(none, 'a no-hanging story is posted');
    assert.match(none.payload.content, /The village chose mercy — nobody hangs\./);
    assert.ok(!/no-kill|tie-no-lynch|min-threshold/.test(none.payload.content), 'no raw reason codes');
  });
});

describe('Kill No One on the wolf pack vote', () => {
  it('maul panel offers a Kill no one button', () => {
    const panel = buildActionPanel({
      roleId: 'wolf', ability: 'maul', players: [{ userId: 'u2', alive: true }],
      names: { u2: 'Victim' }, phase: 'night',
    });
    const btn = (panel.buttons ?? []).find((b) => b.customId === 'actgo:maul');
    assert.ok(btn, 'Kill no one button exists on the maul panel');
    assert.equal(btn.label, 'Kill no one');
    assert.equal(btn.style, 'Success');
    assert.equal(btn.newRow, true, 'Kill no one gets its own button row');
  });

  it('a wolf can vote Kill No One; unanimous no-kill means no maul at dawn', async () => {
    const h = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5'];
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
    for (const p of players.slice(1)) await h.manager.join(GUILD, p);
    const started = await h.manager.start({
      guildId: GUILD, actorId: 'u1',
      overrides: { roles: ['wolf', 'wolf-cub', 'seer', 'doctor', 'villager'] },
    });
    assert.equal(started.ok, true, started.content);
    h.store.markPhase(`guild:${GUILD}`, 'night');
    const playersNow = h.store.getPlayers(`guild:${GUILD}`);
    const wolves = playersNow.filter((p) => ['wolf', 'wolf-cub'].includes(String(p.role).split(':')[0]));
    for (const w of wolves) {
      const res = await h.manager.submit({ guildId: GUILD, actorId: w.userId, ability: 'maul', targets: [KILL_NO_ONE_ID] });
      assert.equal(res.ok, true, res.content);
      assert.match(res.content, /Kill No One/);
    }
    const pack = h.io.calls.sends.filter((s) => s.target === 'wolf-den').at(-1);
    assert.match(pack.payload.content, /Kill No One/, 'pack tally names the no-kill vote');
    assert.ok(!/<@/.test(pack.payload.content), 'pack tally uses names');
    const game = h.store.getGame(`guild:${GUILD}`);
    const pending = h.store.getPendingActions(`guild:${GUILD}`, 1).filter((a) => a.type === 'maul');
    const acts = h.manager._actionsForResolver(pending, game);
    assert.deepEqual(acts.mauls, [], 'no maul target is sent to the resolver');
    const resolved = await h.manager.resolveDawn(GUILD);
    assert.equal(resolved.ok, true, resolved.content);
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId).sort();
    assert.deepEqual(alive, players.slice().sort(), 'nobody died overnight');
  });

  it('Kill No One cannot be mixed with a player target in the cub double maul', async () => {
    const h = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5'];
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
    for (const p of players.slice(1)) await h.manager.join(GUILD, p);
    await h.manager.start({
      guildId: GUILD, actorId: 'u1',
      overrides: { roles: ['wolf', 'wolf-cub', 'seer', 'doctor', 'villager'] },
    });
    h.store.markPhase(`guild:${GUILD}`, 'night');
    h.manager._patchFlags(GUILD, { cubBonusArmed: true });
    const wolf = h.store.getPlayers(`guild:${GUILD}`).find((p) => p.role === 'wolf').userId;
    const res = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [KILL_NO_ONE_ID, 'u3'] });
    assert.equal(res.ok, false);
    assert.match(res.content, /cannot be combined with a target/i);
  });
});
