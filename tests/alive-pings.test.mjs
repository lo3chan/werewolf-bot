// tests/alive-pings.test.mjs — @Alive pings on phase-critical public posts.
//
// The day ballot and "Night N begins" already pinged @Alive. Dawn and the
// hanging outcome did not, so players who were relying on the ping missed the
// two messages that tell them what happened. Both now ping @Alive and nothing
// else: the allowlist names only the Alive role id, so a user mention inside
// the post (the hanged player) never pings.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z'); // 22:00 ET — night window
const FOUR = ['u1', 'u2', 'u3', 'u4'];
const FOUR_ROLES = ['wolf', 'seer', 'doctor', 'villager'];
const ALLOW = { parse: ['roles'], roles: ['a-role'], users: [] };

function fakeIo() {
  const calls = { sends: [] };
  let n = 0;
  return {
    calls,
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { n += 1; return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage() {},
    async dm() { return true; },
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
    store,
    io,
    clock: () => NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  return { store, io, manager };
}

async function startGame(manager) {
  await manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: FOUR[0], settings: {} });
  for (const p of FOUR.slice(1)) await manager.join(GUILD, p);
  const started = await manager.start({ guildId: GUILD, actorId: FOUR[0], overrides: { roles: FOUR_ROLES } });
  assert.equal(started.ok, true, started.content);
}

const publicSends = (io) =>
  io.calls.sends.filter((s) => s.target === 'village-square').map((s) => s.payload);

describe('@Alive ping on dawn and hanging outcome', () => {
  it('dawn post pings @Alive and allows only the Alive role', async () => {
    const h = harness();
    await startGame(h.manager);
    const res = await h.manager.resolveDawn(GUILD);
    assert.equal(res.ok, true, res.content);

    const dawn = publicSends(h.io).filter((p) => /\*\*Dawn breaks — Night/.test(p.content ?? '')).at(-1);
    assert.ok(dawn, 'dawn announcement must exist');
    assert.match(dawn.content, /^<@&a-role> \*\*Dawn breaks — Night/, 'dawn starts with the @Alive ping');
    assert.deepEqual(dawn.allowedMentions, ALLOW);
  });

  it('hanging outcome pings @Alive but never pings the hanged user', async () => {
    const h = harness();
    await startGame(h.manager);
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const target = 'u3';
    for (const voter of FOUR.filter((id) => id !== target)) {
      await h.manager.vote({ guildId: GUILD, voterId: voter, targetId: target });
    }
    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);

    const hanging = publicSends(h.io).find((p) => p.content?.includes('**The village hangs'));
    assert.ok(hanging, 'hanging announcement must exist');
    assert.match(hanging.content, /^<@&a-role> \*\*The village hangs <@u3>\./, 'ping precedes the outcome');
    assert.deepEqual(hanging.allowedMentions, ALLOW);
    assert.deepEqual(hanging.allowedMentions.users, [], 'the victim mention is never parseable');
  });

  it('no-hanging outcome also pings @Alive', async () => {
    const h = harness();
    await startGame(h.manager);
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);

    const none = publicSends(h.io).find((p) => p.content?.includes('**No hanging today**'));
    assert.ok(none, 'no-hanging result must be folded into the night post');
    assert.match(none.content, /^<@&a-role> \*\*Night \d+ begins\.\*\*/);
    assert.match(none.content, /\n\n\*\*No hanging today\*\* — /);
    assert.deepEqual(none.allowedMentions, ALLOW);
  });

  it('without a resolved Alive role id the posts fall back to no mentions', async () => {
    const h = harness();
    h.io.stateRoleIds = async () => ({});
    await startGame(h.manager);
    const res = await h.manager.resolveDawn(GUILD);
    assert.equal(res.ok, true, res.content);

    const dawn = publicSends(h.io).filter((p) => /\*\*Dawn breaks — Night/.test(p.content ?? '')).at(-1);
    assert.ok(dawn);
    assert.ok(!String(dawn.content).startsWith('<@&'), 'no ping token when the role id is unknown');
    assert.deepEqual(dawn.allowedMentions, { parse: [] });
  });
});
