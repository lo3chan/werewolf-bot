// tests/targets.test.mjs — targets arrive as ids only, and the day ballot
// must label real people.
//
// Contract after the typed-target deletion: GameManager.resolveTargetNames
// and submit `targetNames`/`names` are gone. manager.submit accepts target
// ids (the `targets` array, plus `text` for forge and `mode` for witch).
// A name, an @-mention string, or a stale typed field never resolves to a
// player — the caller gets the plain target error instead. The living/dead
// and self-target rules still apply to raw ids.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { buildHangingPoll } from '../src/discord/polls.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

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

async function game() {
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
  const players = ['u1', 'u2', 'u3', 'u4', 'u5'];
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  await manager.start({
    guildId: GUILD,
    actorId: 'u1',
    overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'] },
  });
  const roleOf = (id) => store.getPlayers(`guild:${GUILD}`).find((p) => p.userId === id)?.role ?? null;
  const userWith = (roleId) => store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).split(':')[0] === roleId)?.userId;
  const actionFor = (ability, actorId) => {
    const night = manager._run(manager._game(GUILD))?.night ?? 1;
    return store.getAction(manager.gameIdFor(GUILD), night, ability, actorId) ?? null;
  };
  return { store, io, manager, roleOf, userWith, actionFor };
}

describe('id-only targets: names never resolve', () => {
  it('the name-resolution APIs are gone', async () => {
    const h = await game();
    assert.equal(typeof h.manager.resolveTargetNames, 'undefined');
    assert.equal(typeof h.manager._resolveTargetNames, 'undefined');
  });

  it('targetNames/names payload fields do not resolve to targets', async () => {
    const h = await game();
    const seer = h.userWith('seer');
    const wolf = h.userWith('wolf');
    const wolfName = `Villager ${wolf.replace(/^u/, '')}`;

    for (const payload of [
      { targets: [], targetNames: [wolfName] },
      { targets: [], names: [wolfName] },
      { targets: [], targetNames: [wolf] },
      { targetNames: [wolf] },
    ]) {
      const res = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', ...payload });
      assert.equal(res.ok, false, `${JSON.stringify(payload)}: ${res.content}`);
      assert.match(res.content, /exactly one target/, 'a name-only payload gets the plain missing-target error');
      assert.doesNotMatch(res.content, /matches .*Be more specific/, 'no ambiguity path remains');
      assert.equal(h.actionFor('inspect', seer), null, 'nothing may be stored from a name payload');
    }
  });

  it('a display name, partial name, @-mention string or raw snowflake-tail in targets[] is not a target id', async () => {
    const h = await game();
    const seer = h.userWith('seer');
    const wolf = h.userWith('wolf');
    const wolfName = `Villager ${wolf.replace(/^u/, '')}`;

    for (const typed of [wolfName, `villager ${wolf.replace(/^u/, '')}`, `<@${wolf}>`, `<@!${wolf}>`, 'Villager', 'Nobody At All']) {
      const res = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [typed] });
      assert.equal(res.ok, false, `${typed}: ${res.content}`);
      assert.match(res.content, /is not in this game/, `${typed} must get the plain not-in-game error`);
      assert.doesNotMatch(res.content, /matches .*Be more specific/, 'no ambiguity path remains');
      assert.equal(h.actionFor('inspect', seer), null);
    }
  });

  it('missing/invalid targets get the normal target errors (one-target and three-target abilities)', async () => {
    const h = await game();
    const seer = h.userWith('seer');

    const none = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [] });
    assert.equal(none.ok, false);
    assert.match(none.content, /exactly one target/);

    const unknown = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: ['ghost-user'] });
    assert.equal(unknown.ok, false);
    assert.match(unknown.content, /is not in this game/);
  });

  it('investigate still requires exactly three distinct target ids', async () => {
    const store = openDb(':memory:');
    const io = fakeIo();
    const manager = new GameManager({
      store, io, clock: () => NOW, rng: () => 0.42,
      setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
    });
    manager.apiKey = null;
    await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
    for (const p of ['u2', 'u3', 'u4', 'u5']) await manager.join(GUILD, p);
    await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'detective', 'villager'] } });
    const det = store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).split(':')[0] === 'detective').userId;
    const others = store.getPlayers(`guild:${GUILD}`).map((p) => p.userId).filter((id) => id !== det);

    const none = await manager.submit({ guildId: GUILD, actorId: det, ability: 'investigate', targets: [] });
    assert.equal(none.ok, false);
    assert.match(none.content, /exactly three/);

    const byName = await manager.submit({
      guildId: GUILD, actorId: det, ability: 'investigate', targets: [],
      targetNames: others.slice(0, 3).map((id) => `Villager ${id.replace(/^u/, '')}`),
    });
    assert.equal(byName.ok, false);
    assert.match(byName.content, /exactly three/, 'names do not satisfy the three-target rule');

    const dup = await manager.submit({ guildId: GUILD, actorId: det, ability: 'investigate', targets: [others[0], others[0], others[1]] });
    assert.equal(dup.ok, false);
    assert.match(dup.content, /same target cannot be chosen twice/);

    const two = await manager.submit({ guildId: GUILD, actorId: det, ability: 'investigate', targets: others.slice(0, 2) });
    assert.equal(two.ok, false);

    const ok = await manager.submit({ guildId: GUILD, actorId: det, ability: 'investigate', targets: others.slice(0, 3) });
    assert.equal(ok.ok, true, ok.content);
  });

  it('living/dead and self-target rules still apply to raw ids', async () => {
    const h = await game();
    const seer = h.userWith('seer');

    const self = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [seer] });
    assert.equal(self.ok, false);
    assert.match(self.content, /can't target yourself/i);

    const wolf = h.userWith('wolf');
    h.store.setAlive(`guild:${GUILD}`, wolf, false);
    const dead = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [wolf] });
    assert.equal(dead.ok, false);
    assert.match(dead.content, /is dead/);
    assert.equal(h.actionFor('inspect', seer), null, 'a refused dead target stores nothing');
  });

  it('witch still requires a panel mode; a bogus mode string submits nothing', async () => {
    const store = openDb(':memory:');
    const io = fakeIo();
    const manager = new GameManager({
      store, io, clock: () => NOW, rng: () => 0.42,
      setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
    });
    manager.apiKey = null;
    await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
    for (const p of ['u2', 'u3', 'u4', 'u5']) await manager.join(GUILD, p);
    await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'witch', 'doctor', 'villager', 'villager'] } });
    const witch = store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).split(':')[0] === 'witch').userId;
    const target = store.getPlayers(`guild:${GUILD}`).map((p) => p.userId).find((id) => id !== witch);

    for (const mode of ['bogus', null, undefined]) {
      const res = await manager.submit({ guildId: GUILD, actorId: witch, ability: 'witch', targets: [target], mode });
      assert.equal(res.ok, false, `mode=${mode}: ${res.content}`);
      assert.match(res.content, /action panel/);
    }
    const ok = await manager.submit({ guildId: GUILD, actorId: witch, ability: 'witch', targets: [target], mode: 'curse' });
    assert.equal(ok.ok, true, ok.content);
  });

  it('forge without modal text refuses and points at the panel; with text it stores by id', async () => {
    const store = openDb(':memory:');
    const io = fakeIo();
    const manager = new GameManager({
      store, io, clock: () => NOW, rng: () => 0.42,
      setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
    });
    manager.apiKey = null;
    await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
    for (const p of ['u2', 'u3', 'u4', 'u5']) await manager.join(GUILD, p);
    await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['forger-wolf', 'seer', 'doctor', 'villager', 'villager'] } });
    const forger = store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).split(':')[0] === 'forger-wolf').userId;
    const target = store.getPlayers(`guild:${GUILD}`).map((p) => p.userId).find((id) => id !== forger);

    const noText = await manager.submit({ guildId: GUILD, actorId: forger, ability: 'forge', targets: [target] });
    assert.equal(noText.ok, false);
    assert.match(noText.content, /action panel/);

    const byNameOnly = await manager.submit({ guildId: GUILD, actorId: forger, ability: 'forge', targets: [], text: 'Seer' });
    assert.equal(byNameOnly.ok, false);
    assert.match(byNameOnly.content, /exactly one target/);

    const ok = await manager.submit({ guildId: GUILD, actorId: forger, ability: 'forge', targets: [target], text: 'Seer' });
    assert.equal(ok.ok, true, ok.content);
    const night = manager._run(manager._game(GUILD))?.night ?? 1;
    const action = store.getAction(manager.gameIdFor(GUILD), night, 'forge', forger);
    assert.equal(action.targetId, target);
    assert.equal(action.payload.text, 'Seer');
  });
});

describe('day ballot labels', () => {
  it('buttons carry display names, not the tail of a snowflake', async () => {
    const h = await game();
    await h.manager.resolveDawn(GUILD);
    const ballot = h.io.calls.sends.find((s) => s.payload.buttons?.some((b) => b.customId.startsWith('vote:')));
    assert.ok(ballot, 'a ballot must open');
    for (const b of ballot.payload.buttons) {
      if (b.customId === 'vote:kill-no-one') {
        assert.equal(b.label, 'Kill No One');
        continue;
      }
      assert.match(b.label, /^Villager \d+$/, `button label "${b.label}" is not a display name`);
      assert.ok(!b.label.includes('…'), 'no truncated snowflake in the label');
    }
    // Every alive player is a candidate, and each button still votes for the id.
    const ids = ballot.payload.buttons.map((b) => b.customId.slice(5));
    assert.equal(new Set(ids).size, ids.length);
    // Self-votes are legal, so every alive player must be on the ballot.
    for (const p of h.store.getPlayers(`guild:${GUILD}`).filter((x) => x.alive)) {
      assert.ok(ids.includes(p.userId), `${p.userId} is missing from the ballot`);
    }
  });

  it('falls back to a numbered label when names are unavailable', async () => {
    const h = await game();
    h.io.displayNames = async () => ({});
    await h.manager.resolveDawn(GUILD);
    const ballot = h.io.calls.sends.find((s) => s.payload.buttons?.some((b) => b.customId.startsWith('vote:')));
    const labels = ballot.payload.buttons.map((b) => b.label);
    assert.deepEqual(labels.slice(0, 2), ['Candidate 1', 'Candidate 2']);
  });

  it('buildHangingPoll still weights the Mayor and eclipse correctly', () => {
    const poll = buildHangingPoll(['u1', 'u2'], { mayorId: 'u1' });
    assert.equal(poll.weights.u1, 2);
    assert.equal(poll.weights.u2, 1);
  });
});

describe('action confirmations', () => {
  it('the seer confirmation promises the answer at dawn and never leaks it', async () => {
    const h = await game();
    const seer = h.userWith('seer');
    const wolf = h.userWith('wolf');
    h.store.markPhase(`guild:${GUILD}`, 'night');
    const res = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [wolf] });
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /sealed/);
    assert.match(res.content, /dawn/);
    assert.ok(!/\bWolf\b/.test(res.content), 'the confirmation must not reveal the verdict');
  });

  it('the doctor confirmation says what a heal actually does', async () => {
    const h = await game();
    const doctor = h.userWith('doctor');
    const other = h.userWith('villager');
    h.store.markPhase(`guild:${GUILD}`, 'night');
    const res = await h.manager.submit({ guildId: GUILD, actorId: doctor, ability: 'heal', targets: [other] });
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /guard/i);
    assert.ok(!res.content.includes('recorded against'), 'no generic fallback text');
  });

  it('a blocked reading is reported instead of silence', async () => {
    const h = await game();
    const seer = h.userWith('seer');
    const wolf = h.userWith('wolf');
    h.store.markPhase(`guild:${GUILD}`, 'night');
    await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [wolf] });
    await h.manager._deliverResults(GUILD, { results: {} });
    const dm = h.io.calls.dms.find((d) => d.userId === seer && /No reading/.test(d.payload.content));
    assert.ok(dm, 'a haunted seer must be told the reading was blocked');
  });
});
