// tests/day-douse-heal.test.mjs — two honesty fixes from the panel/audit pass.
//
// 1. §4.3 says the Arsonist may douse "at any time while alive", but /douse was
//    night-only. Now a day-time /douse arms the COMING night (the current
//    night's actions were already resolved and are cleared when the day ends).
// 2. A doctor's consecutive heal on the same target was accepted at submit and
//    then silently dropped by the resolver unless doctorRepeatHeal is on. It is
//    now refused at submit, naming the toggle.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function fakeIo() {
  let n = 0;
  return {
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send() { n += 1; return `msg-${n}`; },
    async editMessage() {},
    async dm() { return true; },
    async setSilence() { return true; },
    async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a', dead: 'd', player: 'p' }; },
    async displayNames(ids) { return Object.fromEntries(ids.map((id) => [id, `Player ${String(id).replace(/^u/, '')}`])); },
  };
}

async function game(roles, settings = {}) {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store, io: fakeIo(), clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  const joins = ['u2', 'u3', 'u4', 'u5', 'u6'].slice(0, roles.length - 1);
  for (const p of joins) await manager.join(GUILD, p);
  await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
  if (Object.keys(settings).length) manager._patchFlags(GUILD, settings);
  const players = store.getPlayers(`guild:${GUILD}`);
  const withRole = (id) => players.find((p) => String(p.role).split(':')[0] === id);
  return { store, manager, withRole };
}

describe('the Arsonist may douse during the day (§4.3)', () => {
  it('a day-time douse is stored for the coming night and survives the day rollover', async () => {
    const h = await game(['wolf', 'arsonist', 'villager', 'villager', 'villager', 'villager']);
    const arson = h.withRole('arsonist').userId;
    const victim = h.withRole('villager').userId;
    const g = h.manager._game(GUILD);
    const night = h.manager._run(g).night ?? 1;

    h.store.markPhase(`guild:${GUILD}`, 'day');
    const res = await h.manager.submit({ guildId: GUILD, actorId: arson, ability: 'douse', targets: [victim] });
    assert.equal(res.ok, true, res.content);

    const stored = h.store.getAction(h.manager.gameIdFor(GUILD), night + 1, 'douse', arson);
    assert.ok(stored, 'the douse belongs to the coming night');
    assert.equal(stored.targetId, victim);

    // The day rollover clears night N, not night N+1.
    await h.manager.resolveDay(GUILD);
    const still = h.store.getAction(h.manager.gameIdFor(GUILD), night + 1, 'douse', arson);
    assert.ok(still, 'the douse survived the day rollover');

    // And it resolves at the next dawn.
    const out = await h.manager.resolveDawn(GUILD);
    assert.ok(out, 'dawn resolved');
    const state = h.manager._game(GUILD);
    assert.equal(state.settings.flags.dousedBy[arson], victim, 'the douse is armed');
  });

  it('a night-time douse still works exactly as before', async () => {
    const h = await game(['wolf', 'arsonist', 'villager', 'villager', 'villager', 'villager']);
    const arson = h.withRole('arsonist').userId;
    const victim = h.withRole('villager').userId;
    h.store.markPhase(`guild:${GUILD}`, 'night');
    const res = await h.manager.submit({ guildId: GUILD, actorId: arson, ability: 'douse', targets: [victim] });
    assert.equal(res.ok, true, res.content);
  });
});

describe('a doctor is told about the consecutive-heal rule at submit time', () => {
  it('refuses a repeat heal with the toggle named', async () => {
    const h = await game(['wolf', 'doctor', 'villager', 'villager', 'villager', 'villager']);
    const doc = h.withRole('doctor').userId;
    const target = h.withRole('villager').userId;
    h.store.markPhase(`guild:${GUILD}`, 'night');
    h.manager._patchFlags(GUILD, { lastHeal: { actor: doc, target } });

    const res = await h.manager.submit({ guildId: GUILD, actorId: doc, ability: 'heal', targets: [target] });
    assert.equal(res.ok, false, 'the repeat is refused');
    assert.match(res.content, /guarded that player last night/i);
    assert.doesNotMatch(res.content, /doctorRepeatHeal/);
  });

  it('accepts the repeat when doctorRepeatHeal is on, and a different target always', async () => {
    const h = await game(['wolf', 'doctor', 'villager', 'villager', 'villager', 'villager']);
    const doc = h.withRole('doctor').userId;
    const target = h.withRole('villager').userId;
    const other = h.manager._players(GUILD).find((p) => p.userId !== doc && p.userId !== target).userId;
    h.store.markPhase(`guild:${GUILD}`, 'night');
    h.manager._patchFlags(GUILD, { lastHeal: { actor: doc, target } });

    const otherTarget = await h.manager.submit({ guildId: GUILD, actorId: doc, ability: 'heal', targets: [other] });
    assert.equal(otherTarget.ok, true, otherTarget.content);

    h.manager.store.updateSettings(h.manager.gameIdFor(GUILD), {
      config: { ...h.manager._game(GUILD).settings.config, doctorRepeatHeal: true },
    });
    const repeat = await h.manager.submit({ guildId: GUILD, actorId: doc, ability: 'heal', targets: [target] });
    assert.equal(repeat.ok, true, repeat.content);
  });
});
