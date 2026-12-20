// tests/review-round8.test.mjs - leftovers from review R1/R2:
// D1 start rollback must undo Discord rooms and the phantom patch.
// D2 a stale vote button from an earlier ballot/game must not register.
// D3 cancel is single-flight per guild.
// D4 a synchronous dm() returning false must not throw after roles commit.
// D5 a DM failure must be visible in #village-square (count + /myrole,
//    no names/roles/pings) — not only in the /game start admin reply.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const DAY_NOW = Date.parse('2026-12-15T15:00:00Z'); // 10:00 EST - starts in day

function makeIo() {
  const calls = { created: [], deleted: [], roles: [], sends: [], grants: [] };
  const io = {
    calls,
    failBulk: false,
    async assignRole(userId, role) { calls.roles.push({ userId, role }); },
    async removeRole() {},
    async assignRolesBulk(pairs) {
      if (io.failBulk) throw new Error('Missing Permissions');
      for (const [id, role] of pairs) calls.roles.push({ userId: id, role });
    },
    async createChannel({ name }) { calls.created.push(name); return 'ch-' + name; },
    async createSecretThread({ name }) { calls.created.push(name); return 'th-' + name; },
    async deleteChannel(name) { calls.deleted.push(name); return true; },
    async grantChannel(userId, name) { calls.grants.push({ userId, name }); },
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send(target, payload) { calls.sends.push({ target, content: payload.content ?? '', payload }); return 'msg-' + calls.sends.length; },
    async editMessage() {},
    async dm() { return false; },
  };
  return io;
}

function harness(io, { testMode = false } = {}) {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store, io, testMode, clock: () => DAY_NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  return { store, manager };
}

async function startedGame(io, opts = {}) {
  const h = harness(io, opts);
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  for (const id of ['u2', 'u3', 'u4']) h.store.addPlayer('guild:' + GUILD, id, null);
  const res = await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
  return { ...h, res };
}

describe('review round 8', () => {
  it('D1: a failed start deletes the rooms it created and clears the phantom patch', async () => {
    const io = makeIo();
    io.failBulk = true;
    const h = harness(io, { testMode: true });
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
    const res = await h.manager.start({ guildId: GUILD, actorId: 'u1' });
    assert.equal(res.ok, false);
    assert.match(res.content, /No roles were dealt/);
    assert.ok(io.calls.created.includes('village-square'), 'rooms were created before the failure');
    assert.deepEqual([...io.calls.deleted].sort(), [...io.calls.created].sort(), 'every room created is deleted');
    const game = h.manager._game(GUILD);
    assert.equal(game.phase, 'lobby');
    assert.deepEqual(game.settings.run.phantoms ?? [], [], 'phantom patch rolled back');
    assert.equal(game.settings.run.channelIds?.['village-square'], undefined, 'no channelIds recorded on failure');
  });

  it('D2: a stale ballot message id is refused, the current one accepted', async () => {
    const io = makeIo();
    const { manager, store } = await startedGame(io);
    const poll = store.getGame('guild:' + GUILD).settings.run.pollMessageId;
    assert.ok(poll, 'day start opens a ballot with a message id');
    const stale = await manager.vote({ guildId: GUILD, voterId: 'u1', targetId: 'u2', messageId: 'old-ballot' });
    assert.equal(stale.ok, false);
    assert.match(stale.content, /ballot has closed/i);
    const good = await manager.vote({ guildId: GUILD, voterId: 'u1', targetId: 'u2', messageId: poll });
    assert.equal(good.ok, true, good.content);
    const legacy = await manager.vote({ guildId: GUILD, voterId: 'u1', targetId: 'u3' });
    assert.equal(legacy.ok, true, 'no message id provided still works');
  });

  it('D3: cancel is single-flight per guild', async () => {
    const io = makeIo();
    const { manager } = await startedGame(io);
    const [a, b] = await Promise.all([
      manager.cancel({ guildId: GUILD }),
      manager.cancel({ guildId: GUILD }),
    ]);
    assert.equal([a, b].filter((r) => r.ok).length, 1, 'exactly one cancel runs');
    assert.equal(manager._game(GUILD), null);
  });

  it('lobby redraw keeps the host as a real mention, not the word "admin"', async () => {
    const io = makeIo();
    const edits = [];
    io.editMessage = async (target, id, payload) => { edits.push(payload); };
    const { store, manager } = harness(io);
    await manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
    assert.equal(store.getGame('guild:' + GUILD).settings.hostId, 'u1', 'hostId is persisted at create');
    store.addPlayer('guild:' + GUILD, 'u2', null);
    await manager.join(GUILD, 'u2');
    const text = String(edits.at(-1)?.embed?.description ?? '');
    assert.match(text, /Hosted by <@u1>/);
    assert.doesNotMatch(text, /the admin/i);
    assert.deepEqual(edits.at(-1).allowedMentions.users, ['u1']);
  });

  it('D4: a synchronous dm() that returns false does not throw after commit', async () => {
    const io = makeIo();
    io.dm = () => false;
    const { res } = await startedGame(io);
    assert.equal(res.ok, true, res.content);
  });

  it('D5: DM failures post a public village notice with the count and /myrole, no names, roles or pings', async () => {
    const io = makeIo(); // dm() returns false for every player
    const { res, store } = await startedGame(io);
    assert.equal(res.ok, true, res.content);
    // The existing admin reply keeps its warning (count + /myrole).
    assert.match(res.content, /4 player\(s\) could not be DM'd \(DMs closed\) — they must use \/myrole/);
    // The public notice is a separate message in #village-square, because
    // start() can run outside the slash command where the admin reply is
    // never seen by the affected players.
    const notices = io.calls.sends.filter(
      (s) => s.target === 'village-square' && /could not be DM'd/.test(s.content),
    );
    assert.equal(notices.length, 1, `expected exactly one DM notice, got ${notices.length}: ${JSON.stringify(io.calls.sends.map((s) => s.content))}`);
    const notice = notices[0];
    assert.match(notice.content, /^_4 players could not be DM'd \(DMs closed\)/, 'notice carries the failure count');
    assert.match(notice.content, /\/myrole/, 'notice tells the affected players how to see their card');
    // Non-spoiling: no player ids, mentions, or role names in the notice.
    for (const id of ['u1', 'u2', 'u3', 'u4']) {
      assert.ok(!notice.content.includes(`<@${id}>`), `notice must not mention ${id}`);
      assert.ok(!notice.content.includes(id), `notice must not name player id ${id}`);
    }
    for (const roleName of ['wolf', 'seer', 'doctor', 'villager', 'Traitor', 'Mason']) {
      assert.ok(!new RegExp(`\\b${roleName}\\b`, 'i').test(notice.content), `notice must not name a role: ${roleName}`);
    }
    // Nobody is pinged, and parse is never combined with explicit arrays.
    assert.deepEqual(notice.payload.allowedMentions, { parse: [] });
    // The dealt roles themselves are unaffected by the failed DMs.
    const dealt = store.getPlayers('guild:' + GUILD).map((p) => String(p.role).split(':')[0]);
    assert.deepEqual([...dealt].sort(), ['doctor', 'seer', 'villager', 'wolf'], `all roles dealt despite DM failures: ${dealt}`);
  });

  it('D5: a single DM failure uses the singular count in the village notice', async () => {
    const io = makeIo();
    let dmCalls = 0;
    io.dm = async () => { dmCalls += 1; return dmCalls > 1; }; // only the first player fails
    const { res } = await startedGame(io);
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /1 player\(s\) could not be DM'd/);
    const notice = io.calls.sends.find(
      (s) => s.target === 'village-square' && /could not be DM'd/.test(s.content),
    );
    assert.ok(notice, 'village notice posted for the one failure');
    assert.match(notice.content, /^_1 player could not be DM'd \(DMs closed\)/, 'singular wording');
    assert.match(notice.content, /\/myrole/);
    assert.deepEqual(notice.payload.allowedMentions, { parse: [] });
  });

  it('D5: when every DM succeeds, no village notice is posted', async () => {
    const io = makeIo();
    io.dm = async () => true;
    const { res } = await startedGame(io);
    assert.equal(res.ok, true, res.content);
    assert.doesNotMatch(res.content, /could not be DM'd/, 'admin reply has no warning when all DMs landed');
    const notices = io.calls.sends.filter(
      (s) => s.target === 'village-square' && /could not be DM'd/.test(s.content),
    );
    assert.equal(notices.length, 0, 'no DM-failure notice when every DM succeeded');
  });
});
