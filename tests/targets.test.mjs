// tests/targets.test.mjs — targeted abilities must be playable without the
// Discord member picker, and the day ballot must label real people.
//
// Two defects this locks down:
//   1. A DM has no guild member list, so Discord will not populate a USER
//      option: "can't select other players". Every target command now also
//      takes `player:<name>` (or `players:a,b,c`), resolved server-side.
//   2. The ballot buttons were labelled "...7291" (the tail of a snowflake).
//      They now carry the player's display name.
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
  return { store, io, manager, roleOf, userWith };
}

describe('typed targets (no member picker)', () => {
  it('resolves an exact display name', async () => {
    const h = await game();
    const seer = h.userWith('seer');
    const wolf = h.userWith('wolf');
    const wolfName = `Villager ${wolf.replace(/^u/, '')}`;
    const res = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [], targetNames: [wolfName] });
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, new RegExp(`<@${wolf}>`), 'the answer names the resolved player');
  });

  it('accepts a unique partial name, an @mention and a raw id', async () => {
    const h = await game();
    const seer = h.userWith('seer');
    const wolf = h.userWith('wolf');
    for (const typed of [`villager ${wolf.replace(/^u/, '')}`, `<@${wolf}>`, `<@!${wolf}>`, wolf]) {
      const res = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [], targetNames: [typed] });
      assert.equal(res.ok, true, `${typed}: ${res.content}`);
    }
  });

  it('refuses an ambiguous name, an unknown name and an empty target', async () => {
    const h = await game();
    const seer = h.userWith('seer');
    // "villager" is a prefix of every display name in this fake guild.
    const ambiguous = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [], targetNames: ['Villager'] });
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.content, /matches .*Be more specific/);

    const unknown = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [], targetNames: ['Nobody At All'] });
    assert.equal(unknown.ok, false);
    assert.match(unknown.content, /Nobody in this game/);

    const none = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [], targetNames: [] });
    assert.equal(none.ok, false, 'still refuses a missing target');
  });

  it('a typed name cannot bypass the living/dead and self-target rules', async () => {
    const h = await game();
    const seer = h.userWith('seer');
    const seerName = `Villager ${seer.replace(/^u/, '')}`;
    const self = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: [], targetNames: [seerName] });
    assert.equal(self.ok, false);
    assert.match(self.content, /cannot target yourself/i);

    const wolf = h.userWith('wolf');
    h.store.setAlive(`guild:${GUILD}`, wolf, false);
    const dead = await h.manager.submit({
      guildId: GUILD, actorId: seer, ability: 'inspect', targets: [], targetNames: [`Villager ${wolf.replace(/^u/, '')}`],
    });
    assert.equal(dead.ok, false);
    assert.match(dead.content, /is dead/);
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
