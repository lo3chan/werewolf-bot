// tests/haunt-block.test.mjs — the Nightmare Wolf's /haunt must block EVERY
// night action, not just the ones that carried an actor into the resolver.
//
// Before this, framers, trappers, doctors, witches, betrayals, revives and all
// investigators were blocked, but the forger, silencer, arsonist and assassin
// slipped through: silences reached the resolver as a bare list of target ids
// with the actor discarded, and the assassin strike resolves immediately in the
// runtime instead of at dawn. The role card promises "whatever they tried
// tonight does nothing", so those four were lying.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveNight } from '../src/engine/resolver.js';
import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const P = (id, role, alive = true) => ({ id, role, alive });
const codes = (out) => out.audit.map((a) => a.event);

describe('haunt blocks the forger, arsonist and silencer (resolver)', () => {
  it('a haunted Forger Wolf forges nothing', () => {
    const state = { night: 2, players: [P('n', 'nightmare-wolf'), P('fg', 'forger-wolf'), P('v', 'villager')], flags: {} };
    const out = resolveNight(state, {
      haunts: 'fg',
      mauls: ['v'],
      forges: [{ actor: 'fg', target: 'v', text: 'Forged role' }],
    });
    assert.equal(out.forgedApplied.length, 0, 'no forge applied');
    assert.ok(codes(out).includes('forge-blocked'), 'the block is audited');
    assert.ok(!codes(out).includes('forge'), 'no forge step');
  });

  it('a haunted Arsonist douses nothing', () => {
    const state = { night: 2, players: [P('n', 'nightmare-wolf'), P('ar', 'arsonist'), P('v', 'villager')], flags: {} };
    const out = resolveNight(state, { haunts: 'ar', douseUpdates: [{ actor: 'ar', target: 'v' }] });
    assert.deepEqual(state.flags.dousedBy, {}, 'no douse recorded');
    assert.ok(codes(out).includes('douse-blocked'));
  });

  it('a haunted Silencer Wolf silences nobody', () => {
    const state = { night: 2, players: [P('n', 'nightmare-wolf'), P('s', 'silencer-wolf'), P('v', 'villager')], flags: {} };
    const out = resolveNight(state, { haunts: 's', silences: [{ actor: 's', target: 'v' }] });
    assert.deepEqual(out.silenced, []);
    assert.ok(codes(out).includes('silence-blocked'));
  });

  it('unhaunted actors still work - the block is not a blanket ban', () => {
    const state = { night: 2, players: [P('n', 'nightmare-wolf'), P('fg', 'forger-wolf'), P('s', 'silencer-wolf'), P('v', 'villager'), P('x', 'villager')], flags: {} };
    const out = resolveNight(state, {
      haunts: 'x',
      mauls: ['v'],
      forges: [{ actor: 'fg', target: 'v', text: 'Forged role' }],
      silences: [{ actor: 's', target: 'x' }],
    });
    assert.equal(out.forgedApplied.length, 1, 'forge applied');
    assert.deepEqual(out.silenced, ['x'], 'silence applied');
  });

  it('legacy bare-id silences still resolve (back-compat)', () => {
    const state = { night: 2, players: [P('s', 'silencer-wolf'), P('v', 'villager')], flags: {} };
    const out = resolveNight(state, { silences: ['v'] });
    assert.deepEqual(out.silenced, ['v']);
  });
});

// ---- runtime side -------------------------------------------------------
const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function fakeIo() {
  const calls = { sends: [], edits: [], dms: [] };
  let n = 0;
  return {
    calls,
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage(t, id, p) { calls.edits.push({ t, id, p }); },
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async setSilence() { return true; },
    async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a', dead: 'd', player: 'p' }; },
    async displayNames(ids) { return Object.fromEntries(ids.map((id) => [id, `Player ${String(id).replace(/^u/, '')}`])); },
  };
}

async function game(roles) {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store, io, clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  const joins = ['u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u9'].slice(0, roles.length - 1);
  for (const p of joins) await manager.join(GUILD, p);
  await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
  store.markPhase(`guild:${GUILD}`, 'night');
  const players = store.getPlayers(`guild:${GUILD}`);
  const withRole = (id) => players.find((p) => String(p.role).split(':')[0] === id);
  return { store, io, manager, withRole };
}

describe('haunt blocks the assassin strike (runtime)', () => {
  it('a haunted Assassin cannot strike and keeps the charge', async () => {
    const h = await game(['nightmare-wolf', 'assassin', 'villager', 'villager', 'villager']);
    const nightmare = h.withRole('nightmare-wolf').userId;
    const assassin = h.withRole('assassin').userId;
    const victim = h.withRole('villager').userId;

    const haunt = await h.manager.submit({ guildId: GUILD, actorId: nightmare, ability: 'haunt', targets: [assassin] });
    assert.equal(haunt.ok, true, haunt.content);

    const res = await h.manager.assassinate({ guildId: GUILD, actorId: assassin, targetId: victim });
    assert.equal(res.ok, false, 'the strike must be refused');
    assert.match(res.content, /nightmare has you in its grip/i);
    assert.equal(h.withRole('assassin').userId, assassin, 'still an Assassin');
    const target = h.manager._player(GUILD, victim);
    assert.equal(target.alive, true, 'the victim lives');
  });

  it('an unhaunted Assassin still kills and is demoted', async () => {
    const h = await game(['nightmare-wolf', 'assassin', 'villager', 'villager', 'villager']);
    const assassin = h.withRole('assassin').userId;
    const victim = h.withRole('villager').userId;
    const res = await h.manager.assassinate({ guildId: GUILD, actorId: assassin, targetId: victim });
    assert.equal(res.ok, true, res.content);
    assert.equal(h.manager._player(GUILD, victim).alive, false);
    assert.equal(String(h.manager._player(GUILD, assassin).role), 'villager', 'demoted');
  });

  it('the runtime hands the resolver silences WITH their actor', async () => {
    const h = await game(['nightmare-wolf', 'silencer-wolf', 'villager', 'villager', 'villager']);
    const silencer = h.withRole('silencer-wolf').userId;
    const victim = h.withRole('villager').userId;
    await h.manager.submit({ guildId: GUILD, actorId: silencer, ability: 'silence', targets: [victim] });
    const g = h.manager._game(GUILD);
    const night = h.manager._run(g).night ?? 1;
    const pending = h.store.getPendingActions(h.manager.gameIdFor(GUILD), night);
    const actions = h.manager._actionsForResolver(pending, g);
    const s = actions.silences;
    assert.ok(Array.isArray(s) && s.length === 1, 'one silence');
    assert.deepEqual(s[0], { actor: silencer, target: victim }, 'actor travels with the target');
  });
});
