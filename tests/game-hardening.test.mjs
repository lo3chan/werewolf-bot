// tests/game-hardening.test.mjs — findings 3-9 from the runtime hazard audit.
//
// Every state mutation here must survive an announcement/channel failure, and
// a failed /game start must never leave a half-dealt lobby behind.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
// 22:00 ET -> a fresh start enters phase `night`.
const NOW_NIGHT = Date.parse('2026-12-15T03:00:00Z');
// 10:00 ET -> a fresh start enters phase `day`.
const NOW_DAY = Date.parse('2026-12-15T15:00:00Z');

function strictIo({ channels = ['lobby-chan'] } = {}) {
  const calls = { sends: [], deleted: [], roles: [], dms: [] };
  const known = new Set(channels);
  let n = 0;
  const io = {
    calls,
    failSend: null,
    failAssignBulk: false,
    forget(name) { known.delete(name); },
    async assignRole(userId, role) { calls.roles.push({ userId, role }); },
    async removeRole(userId, role) { calls.roles.push({ userId, role, remove: true }); },
    async assignRolesBulk(pairs) {
      if (io.failAssignBulk) throw new Error('Missing Permissions');
      for (const [id, role] of pairs) calls.roles.push({ userId: id, role });
    },
    async createChannel({ name }) { known.add(name); return `chan-${name}`; },
    async createSecretThread({ name }) { known.add(name); return `thread-${name}`; },
    async deleteChannel(name) { calls.deleted.push(name); known.delete(name); },
    async grantChannel() {},
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send(target, payload) {
      if (io.failSend && io.failSend(target, payload)) throw new Error(`io.send: channel not found: ${target}`);
      if (!known.has(target)) throw new Error(`io.send: channel not found: ${target}`);
      calls.sends.push({ target, payload });
      n += 1;
      return `msg-${n}`;
    },
    async editMessage() {},
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
  };
  return io;
}

function harness(io, now = NOW_NIGHT) {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store,
    io,
    clock: () => now,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  return { store, manager };
}

const PLAYERS = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];

async function lobby(h, players = PLAYERS) {
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: players[0], settings: {} });
  for (const p of players.slice(1)) await h.manager.join(GUILD, p);
}

describe('finding 5: /game start is atomic', () => {
  it('rolls back the deal when provisioning throws, and a retry deals cleanly', async () => {
    const io = strictIo();
    const h = harness(io);
    await lobby(h, ['u1', 'u2', 'u3', 'u4']);
    io.failAssignBulk = true;

    const failed = await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] },
    });
    assert.equal(failed.ok, false);
    assert.match(failed.content, /No roles were dealt/i);
    assert.equal(h.manager._game(GUILD).phase, 'lobby', 'phase stays lobby');
    assert.deepEqual(
      h.manager._players(GUILD).map((p) => p.role ?? null),
      [null, null, null, null],
      'no role card is recorded on a failed start',
    );

    io.failAssignBulk = false;
    const ok = await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] },
    });
    assert.equal(ok.ok, true, ok.content);
    assert.equal(h.manager._game(GUILD).phase, 'night');
    assert.ok(h.manager._players(GUILD).every((p) => p.role), 'retry deals every role');
  });

  it('completes and commits the phase even when the start announcements fail', async () => {
    const io = strictIo();
    const h = harness(io);
    await lobby(h, ['u1', 'u2', 'u3', 'u4']);
    io.failSend = (target) => target === 'village-square';

    const res = await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] },
    });
    assert.equal(res.ok, true, res.content);
    const game = h.manager._game(GUILD);
    assert.equal(game.phase, 'night', 'phase advanced despite dropped announcements');
    assert.equal(game.settings.run.night, 1);
    assert.ok(h.manager._players(GUILD).every((p) => p.role));
  });
});

describe('findings 3/4: day resolution survives announcement failures', () => {
  it('hangs, advances to night and stays retry-safe when #village-square is unreadable', async () => {
    const io = strictIo();
    const h = harness(io, NOW_DAY);
    await lobby(h);
    const started = await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'wolf', 'seer', 'doctor', 'villager', 'villager'] },
    });
    assert.equal(started.ok, true, started.content);
    assert.equal(h.manager._game(GUILD).phase, 'day');

    const victim = h.manager._players(GUILD)
      .find((p) => !String(p.role).startsWith('wolf') && !String(p.role).startsWith('seer') && !String(p.role).startsWith('doctor'))
      .userId;
    for (const p of h.manager._players(GUILD)) {
      if (p.userId === victim) continue;
      const v = await h.manager.vote({ guildId: GUILD, voterId: p.userId, targetId: victim });
      assert.equal(v.ok, true, v.content);
    }

    io.failSend = (target) => target === 'village-square';
    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /Day resolved\. Night 1 scheduled\./);

    const game = h.manager._game(GUILD);
    assert.equal(game.phase, 'night', 'phase advances even though announcements failed');
    assert.equal(game.settings.run.night, 1);
    assert.equal(h.manager._player(GUILD, victim).alive, false, 'hanging is recorded');

    const retry = await h.manager.resolveDay(GUILD);
    assert.equal(retry.ok, false, 'retry refuses cleanly instead of throwing');
    assert.match(retry.content, /Not day/);
  });
});

describe('finding 6: /config set before /game create is a plain refusal', () => {
  it('returns no-game guidance instead of throwing', async () => {
    const h = harness(strictIo());
    const res = await h.manager.setSetting({ guildId: GUILD, key: 'theme', value: 'Gothic' });
    assert.equal(res.ok, false);
    assert.match(res.content, /No game yet — run `\/game create` first/);
  });
});

describe('finding 7: lobby cancel never posts a fake role reveal', () => {
  it('skips the Final roles announcement in the lobby', async () => {
    const io = strictIo();
    const h = harness(io);
    await lobby(h, ['u1', 'u2', 'u3', 'u4']);
    io.calls.sends.length = 0;
    const res = await h.manager.cancel({ guildId: GUILD, channelId: 'lobby-chan' });
    assert.equal(res.ok, true, res.content);
    assert.equal(h.manager._game(GUILD), null);
    const text = io.calls.sends.map((s) => String(s.payload.content ?? '')).join('\n');
    assert.ok(!/Final roles/i.test(text), 'no Final roles block in a lobby cancel');
    assert.ok(!/Unknown/i.test(text), 'no Unknown role line in a lobby cancel');
  });
});

describe('finding 8: rumor quota and audit are honest', () => {
  it('does not consume the daily quota when the post fails', async () => {
    const io = strictIo();
    const h = harness(io, NOW_DAY);
    await lobby(h, ['u1', 'u2', 'u3', 'u4']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] },
    });
    const me = h.manager._players(GUILD)[0].userId;

    io.failSend = (target) => target === 'village-square';
    const failed = await h.manager.rumor({ guildId: GUILD, actorId: me, text: 'first attempt' });
    assert.equal(failed.ok, false);
    assert.equal(h.manager._run(h.manager._game(GUILD)).rumorsBy?.[me] ?? 0, 0, 'failed post keeps quota');

    io.failSend = null;
    const posted = await h.manager.rumor({ guildId: GUILD, actorId: me, text: 'second attempt' });
    assert.equal(posted.ok, true, posted.content);
    assert.equal(h.manager._run(h.manager._game(GUILD)).rumorsBy[me], 1, 'successful post consumes quota');
    assert.ok(!io.calls.sends.some((s) => s.target === 'admin-audit'), 'no send to the never-provisioned admin-audit');
    assert.ok(!/logged for admins/i.test(posted.content), 'response does not claim a channel audit that does not exist');
  });
});

describe('finding 9: memberLeft checks win even when the announcement fails', () => {
  it('ends the game when the last wolf leaves and #village-square throws', async () => {
    const io = strictIo();
    const h = harness(io, NOW_DAY);
    await lobby(h, ['u1', 'u2', 'u3', 'u4']);
    await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'villager', 'villager', 'seer'] },
    });
    const wolf = h.manager._players(GUILD).find((p) => String(p.role).startsWith('wolf')).userId;
    io.failSend = (target) => target === 'village-square';

    const res = await h.manager.memberLeft({ guildId: GUILD, userId: wolf });
    assert.equal(res.ok, true);
    assert.equal(h.manager._game(GUILD), null, 'last wolf leaving ends the game');
  });
});
