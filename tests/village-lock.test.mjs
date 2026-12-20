// tests/village-lock.test.mjs — Brief A: overnight #village-square lock,
// first-night numbering, night-start pack poll, wolf-den ping + lore,
// no-hanging narration call, Discord timestamps, attach hydration, and the
// night-message moderation handler (public quip with 5s TTL).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager, howToPlay, noHangingReasonText } from '../src/runtime/game.js';
import { rumorRejectionText } from '../src/social/rumor.js';
import { createDiscordAdapter } from '../src/runtime/discordAdapter.js';

const GUILD = '111111111111111111';
const DAY_NOW = Date.parse('2026-12-15T15:00:00Z'); // 10:00 EST — day window
const NIGHT_NOW = Date.parse('2026-12-15T03:00:00Z'); // 22:00 EST — night window
const PLAYER_IDS = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];

function fakeIo({ withRoles = true } = {}) {
  const calls = { sends: [], edits: [], dms: [], deletes: [], readOnly: [], timers: [] };
  let n = 0;
  const io = {
    calls,
    async assignRole() {},
    async removeRole() {},
    async assignRolesBulk() {},
    async createChannel({ name }) { return `chan-${name}`; },
    async createSecretThread({ name }) { return `th-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async grantChannelBulk() {},
    async revokeChannel() {},
    async pinMessage() { return true; },
    async send(target, payload) {
      n += 1;
      calls.sends.push({ target, payload, id: `msg-${n}` });
      return `msg-${n}`;
    },
    async editMessage(target, id, payload) { calls.edits.push({ target, id, payload }); },
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async deleteMessage(channel, id) { calls.deletes.push({ channel, id }); return true; },
    async setVillageReadOnly(flag) { calls.readOnly.push(flag); return true; },
    async setSilence() { return true; },
    async setSilenceBulk() { return true; },
    async adminsIn() { return []; },
    async displayNames(ids) {
      return Object.fromEntries(ids.map((id) => [id, `Player ${String(id).replace(/^u/, '')}`]));
    },
  };
  if (withRoles) io.stateRoleIds = async () => ({ alive: 'a-role', dead: 'd-role', player: 'p-role' });
  return io;
}

function harness(io, now, extra = {}) {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store, io, clock: () => now, rng: () => 0.42,
    setTimeoutFn: (fn, ms) => { io.calls.timers.push({ fn, ms }); return { unref() {} }; },
    log: { warn() {}, info() {}, error() {} },
    ...extra,
  });
  return { store, manager };
}

async function startGame({ io, now, roles, settings = {}, extra = {} }) {
  const h = harness(io, now, extra);
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings });
  for (const id of PLAYER_IDS.slice(1)) h.store.addPlayer(`guild:${GUILD}`, id, null);
  const res = await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
  assert.equal(res.ok, true, res.content);
  return { ...h, started: res };
}

const VILLAGE6 = ['wolf', 'wolf-cub', 'seer', 'doctor', 'villager', 'villager'];

describe('Brief A: read-only toggle + first-night numbering + timestamps', () => {
  it('day start is Day 1 (night 0), unlocks the square, and opens a ballot with a closing tag', async () => {
    const io = fakeIo();
    const h = await startGame({ io, now: DAY_NOW, roles: VILLAGE6 });

    assert.match(h.started.content, /Day 1 begins/);
    assert.equal(h.manager._game(GUILD).settings.run.night, 0, 'day start is night 0');
    assert.deepEqual(io.calls.readOnly, [false], 'starting in day explicitly unlocks the square');
    assert.equal(io.calls.sends.filter((s) => s.target === 'wolf-den').length, 0, 'no wolf ping in day');

    const ballot = io.calls.sends.find((s) => s.target === 'village-square' && /vote to hang/i.test(s.payload.content));
    assert.ok(ballot, 'ballot posted');
    assert.match(ballot.payload.content, /^<@&a-role> \*\*Day — vote to hang\.\*\*/);
    assert.match(ballot.payload.content, /Voting closes <t:\d+:t> \(<t:\d+:R>\)\./);
    assert.deepEqual(ballot.payload.allowedMentions, { parse: [], roles: ['a-role'], users: [] });
  });

  it('day → night locks, numbers Night 1, pings @Alive, opens pack poll, and pings living wolves with lore', async () => {
    const io = fakeIo();
    const h = await startGame({ io, now: DAY_NOW, roles: VILLAGE6 });
    const players = h.manager._players(GUILD);
    const wolf = players.find((p) => p.role === 'wolf');
    const cub = players.find((p) => p.role === 'wolf-cub');
    h.store.setAlive(`guild:${GUILD}`, cub.userId, false); // dead wolf must be excluded

    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /Night 1 scheduled|Day resolved/);
    assert.equal(h.manager._game(GUILD).settings.run.night, 1, 'first night after day start is Night 1');

    assert.deepEqual(io.calls.readOnly, [false, true], 'night start locks the square');

    const squareNight = io.calls.sends.filter((s) => s.target === 'village-square' && /Night 1 begins\./.test(s.payload.content)).at(-1);
    assert.ok(squareNight, 'night post exists');
    assert.match(squareNight.payload.content, /^<@&a-role> \*\*Night 1 begins\.\*\* Dawn breaks <t:\d+:t> \(<t:\d+:R>\)\.\n\n/);
    assert.deepEqual(squareNight.payload.allowedMentions, { parse: [], roles: ['a-role'], users: [] });
    const publicLore = squareNight.payload.content.split('\n\n').slice(1).join('\n\n');

    const packPoll = io.calls.sends.filter((s) => s.target === 'wolf-den' && /Pack vote - Night 1/.test(s.payload.content));
    assert.equal(packPoll.length, 1, 'pack vote poll posted at night start');
    assert.match(packPoll[0].payload.content, /No vote yet/);
    assert.match(packPoll[0].payload.content, /Locks at <t:\d+:t> \(<t:\d+:R>\) \(dawn lockout\)\./);

    const denNight = io.calls.sends.filter((s) => s.target === 'wolf-den' && /Wolf den — Night 1\./.test(s.payload.content));
    assert.equal(denNight.length, 1, 'wolf den night ping/lore posted once');
    const content = denNight[0].payload.content;
    assert.ok(content.includes(`<@${wolf.userId}>`), 'living wolf is mentioned');
    assert.ok(!content.includes(`<@${cub.userId}>`), 'dead wolf is excluded');
    assert.deepEqual(denNight[0].payload.allowedMentions, { parse: [], users: [wolf.userId] });
    assert.ok(!content.includes(publicLore), 'wolf-den lore is distinct from the public village post');
    assert.match(content, /finds the pack gathered in the dark/, 'third-person wolf-den lore');
    assert.ok(content.indexOf('**Wolf den — Night 1.**') > content.indexOf(`<@${wolf.userId}>`), 'headline follows mentions');

    const noHang = io.calls.sends.filter((s) => s.target === 'village-square' && /No hanging today/.test(s.payload.content));
    assert.equal(noHang.length, 1, 'no-hanging result is folded into the single night post');
    assert.ok(noHang[0].payload.content.includes('**Night 1 begins.**'), 'folded into the Night 1 begins post');
    assert.match(noHang[0].payload.content, /\*\*No hanging today\*\* — Not enough voices called for a hanging\./);
    assert.ok(!/min-threshold|no-kill|tie-no-lynch/.test(noHang[0].payload.content), 'no raw reason codes');

    // night → day via dawn: unlocks and dawn post carries the next-night tag
    const dawn = await h.manager.resolveDawn(GUILD);
    assert.equal(dawn.ok, true, dawn.content);
    assert.deepEqual(io.calls.readOnly, [false, true, false], 'dawn unlocks the square');
    const dawnPost = io.calls.sends.find((s) => s.target === 'village-square' && /Dawn breaks — Night 1 end\./.test(s.payload.content));
    assert.ok(dawnPost);
    assert.match(dawnPost.payload.content, /\*\*Dawn breaks — Night 1 end\.\*\* Night falls <t:\d+:t> \(<t:\d+:R>\)\./);
  });

  it('night-phase start locks, posts Night 1 wolf-den ping/lore and pack poll without @everyone', async () => {
    const io = fakeIo();
    const h = await startGame({ io, now: NIGHT_NOW, roles: VILLAGE6 });

    assert.match(h.started.content, /Night 1 begins/);
    assert.equal(h.manager._game(GUILD).settings.run.night, 1);
    assert.deepEqual(io.calls.readOnly, [true], 'night-phase start locks the square');

    const night = io.calls.sends.find((s) => s.target === 'village-square' && /Night 1 falls over the village/.test(s.payload.content));
    assert.ok(night);
    assert.match(night.payload.content, /\*\*Night 1 falls over the village\.\*\*.*Morning comes <t:\d+:t> \(<t:\d+:R>\)\.\n\n/);

    const wolves = h.manager._players(GUILD).filter((p) => /^wolf/.test(String(p.role))).map((p) => p.userId);
    const den = io.calls.sends.find((s) => s.target === 'wolf-den' && /Wolf den — Night 1\./.test(s.payload.content));
    assert.ok(den, 'wolf den night post');
    for (const id of wolves) assert.ok(den.payload.content.includes(`<@${id}>`), `mentions ${id}`);
    assert.deepEqual(den.payload.allowedMentions, { parse: [], users: wolves });
    assert.ok(!/@everyone|@here/.test(den.payload.content), 'no @everyone in wolf den');
    const lore = night.payload.content.split('\n\n').slice(1).join('\n\n');
    assert.ok(lore.length > 0);
    assert.ok(!den.payload.content.includes(lore), 'wolf-den gets its own perspective lore');
    assert.match(den.payload.content, /finds the pack gathered in the dark/);

    const poll = io.calls.sends.find((s) => s.target === 'wolf-den' && /Pack vote - Night 1/.test(s.payload.content));
    assert.ok(poll, 'pack poll opened at night start');
  });

  it('howToPlay keeps literal clock strings and adds Discord timestamps', () => {
    const text = howToPlay({ morningStartET: '08:00', nightStartET: '20:00' }, DAY_NOW);
    assert.match(text, /Morning Start 08:00\*\* \(<t:\d+:t> · <t:\d+:R>\)/);
    assert.match(text, /Night Start 20:00\*\* \(<t:\d+:t> · <t:\d+:R>\)/);
    assert.doesNotMatch(text, /NaN|Invalid/);
  });

  it('lobby footer, maul confirmation and pack lockout carry relative timestamps', async () => {
    const io = fakeIo();
    const h = await startGame({ io, now: NIGHT_NOW, roles: VILLAGE6 });
    const lobby = io.calls.sends.find((s) => /Lobby/.test(s.payload.embed?.title ?? ''));
    assert.ok(lobby);
    assert.match(lobby.payload.embed.footer.text, /Morning 08:00 ET \(<t:\d+:t> · <t:\d+:R>\)/);
    assert.match(lobby.payload.embed.footer.text, /Night 20:00 ET \(<t:\d+:t> · <t:\d+:R>\)/);

    const players = h.manager._players(GUILD);
    const wolf = players.find((p) => p.role === 'wolf');
    const victim = players.find((p) => p.role === 'villager');
    const res = await h.manager.submit({ guildId: GUILD, actorId: wolf.userId, ability: 'maul', targets: [victim.userId] });
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /until dawn \(<t:\d+:R>\)\./);
  });

  it('attachIo hydrates state roles so a mid-game night post pings @Alive after restart', async () => {
    const io1 = fakeIo({ withRoles: false });
    const h = await startGame({ io: io1, now: DAY_NOW, roles: VILLAGE6 });

    const io2 = fakeIo();
    io2.stateRoleIds = async () => ({ alive: 'alive-boot', dead: 'dead-boot', player: 'player-boot' });
    const manager2 = new GameManager({
      store: h.store, io: io2, clock: () => DAY_NOW, rng: () => 0.42,
      setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
    });
    await manager2.attachIo(io2);

    const res = await manager2.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);
    const night = io2.calls.sends.find((s) => s.target === 'village-square' && /Night 1 begins\./.test(s.payload.content));
    assert.ok(night, 'night post after attach');
    assert.match(night.payload.content, /^<@&alive-boot> \*\*Night 1 begins\.\*\*/);
    assert.deepEqual(night.payload.allowedMentions, { parse: [], roles: ['alive-boot'], users: [] });
  });
});

describe('task 7: night #village-square moderation with disappearing mod quip', () => {
  it('night non-mod message is deleted; no quip, no DM', async () => {
    const io = fakeIo();
    const h = await startGame({ io, now: NIGHT_NOW, roles: VILLAGE6 });
    const sendsBefore = io.calls.sends.length;
    const dmsBefore = io.calls.dms.length;
    const out = await h.manager.handleVillageNightMessage({
      guildId: GUILD, authorId: 'u2', messageId: 'm-plain', isMod: false,
    });
    assert.deepEqual(out, { deleted: 1, quip: 0 });
    assert.deepEqual(io.calls.deletes, [{ channel: 'village-square', id: 'm-plain' }]);
    assert.equal(io.calls.sends.length, sendsBefore, 'nothing posted for a non-mod');
    assert.equal(io.calls.dms.length, dmsBefore, 'never DMs the quip');
  });

  it('night mod message is deleted, gets a public quip with allowedMentions, deleted after ~5s', async () => {
    const io = fakeIo();
    const h = await startGame({ io, now: NIGHT_NOW, roles: VILLAGE6 });
    const dmsBefore = io.calls.dms.length;
    const out = await h.manager.handleVillageNightMessage({
      guildId: GUILD, authorId: 'u4', messageId: 'm-mod', isMod: true,
    });
    assert.deepEqual(out, { deleted: 1, quip: 1 });
    assert.ok(io.calls.deletes.some((d) => d.channel === 'village-square' && d.id === 'm-mod'));

    const quip = io.calls.sends.find((s) => s.target === 'village-square' && /shhh, people are sleeping/.test(s.payload.content));
    assert.ok(quip, 'quip posted publicly in village-square');
    assert.equal(quip.payload.content, '<@u4> shhh, people are sleeping. quit using your mod powers for evil');
    assert.deepEqual(quip.payload.allowedMentions, { parse: [], users: ['u4'] });
    assert.equal(io.calls.dms.length, dmsBefore, 'quip is not a DM');

    assert.equal(io.calls.timers.length, 1, 'TTL timer scheduled');
    assert.ok(io.calls.timers[0].ms >= 4000 && io.calls.timers[0].ms <= 7000, 'about 5 seconds');
    io.calls.timers[0].fn();
    await new Promise((r) => setImmediate(r));
    assert.ok(io.calls.deletes.some((d) => d.channel === 'village-square' && d.id === quip.id), 'quip auto-deleted after TTL');
  });

  it('quip delete failure is ignored; message deletion still succeeds', async () => {
    const io = fakeIo();
    const h = await startGame({ io, now: NIGHT_NOW, roles: VILLAGE6 });
    io.deleteMessage = async (channel, id) => {
      io.calls.deletes.push({ channel, id });
      if (String(id).startsWith('msg-')) throw new Error('discord 500');
      return true;
    };
    const out = await h.manager.handleVillageNightMessage({
      guildId: GUILD, authorId: 'u4', messageId: 'm-mod', isMod: true,
    });
    assert.deepEqual(out, { deleted: 1, quip: 1 });
    assert.equal(io.calls.timers.length, 1);
    assert.doesNotThrow(() => io.calls.timers[0].fn());
    await new Promise((r) => setImmediate(r));
  });

  it('daytime, lobby / no game, and non-square wiring never delete or quip', async () => {
    const io = fakeIo();
    const h = await startGame({ io, now: DAY_NOW, roles: VILLAGE6 });
    const day = await h.manager.handleVillageNightMessage({
      guildId: GUILD, authorId: 'u4', messageId: 'm-day', isMod: true,
    });
    assert.deepEqual(day, { deleted: 0, quip: 0 });
    assert.equal(io.calls.deletes.length, 0);
    assert.equal(io.calls.timers.length, 0);

    const quiet = harness(fakeIo(), NIGHT_NOW);
    const none = await quiet.manager.handleVillageNightMessage({
      guildId: GUILD, authorId: 'u4', messageId: 'm-nogame', isMod: true,
    });
    assert.deepEqual(none, { deleted: 0, quip: 0 });
    assert.equal(quiet.manager._game(GUILD), null);
  });
});

describe('Brief A: adapter setVillageReadOnly + deleteMessage', () => {
  class FakeCache extends Map {
    find(fn) { for (const v of this.values()) if (fn(v)) return v; return undefined; }
  }

  function adapterHarness({ messages = {}, deleteThrows = false } = {}) {
    const square = {
      id: 'chan-village', name: 'village-square', type: 0,
      edits: [],
      permissionOverwrites: {
        edit: async (id, perms) => { square.edits.push({ id, perms }); },
        delete: async () => {},
      },
      messages: {
        fetch: async (id) => {
          const m = messages[id];
          if (!m) return null;
          return { delete: async () => { if (deleteThrows) throw new Error('500'); m.deleted = true; } };
        },
      },
      send: async () => ({ id: 'm' }), edit: async () => {},
    };
    const alive = { id: 'role-alive', name: 'Alive' };
    const cache = new FakeCache([[square.id, square]]);
    const roleCache = new FakeCache([[alive.id, alive]]);
    const guild = {
      id: 'guild-1', roles: { cache: roleCache, fetch: async () => roleCache },
      members: { me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: () => 1 } } } },
      channels: { cache, fetch: async () => cache, fetchActiveThreads: async () => ({ threads: new FakeCache() }), fetchArchivedThreads: async () => ({ threads: new FakeCache() }) },
    };
    const io = createDiscordAdapter({
      client: { user: { id: 'bot-1' }, guilds: { fetch: async () => guild } },
      guildId: 'guild-1', log: { warn() {}, info() {} },
    });
    return { io, square };
  }

  it('setVillageReadOnly true clears @Alive SendMessages (null) and false restores it', async () => {
    const { io, square } = adapterHarness();
    assert.equal(await io.setVillageReadOnly(true), true);
    assert.deepEqual(square.edits.at(-1), { id: 'role-alive', perms: { ViewChannel: true, SendMessages: null } });
    assert.equal(await io.setVillageReadOnly(false), true);
    assert.deepEqual(square.edits.at(-1), { id: 'role-alive', perms: { ViewChannel: true, SendMessages: true } });
  });

  it('reused village-square denies thread creation for everyone and Alive', async () => {
    const { io, square } = adapterHarness();
    await io.createChannel({ name: 'village-square', public: true });
    const ev = square.edits.find((e) => e.id === 'guild-1');
    assert.ok(ev, 'guild overwrite edited');
    assert.equal(ev.perms.CreatePublicThreads, false);
    assert.equal(ev.perms.CreatePrivateThreads, false);
    const al = square.edits.find((e) => e.id === 'role-alive');
    assert.ok(al, 'Alive overwrite edited');
    assert.equal(al.perms.CreatePublicThreads, false);
    assert.equal(al.perms.CreatePrivateThreads, false);
  });

  it('deleteMessage deletes known messages and returns false for unknown ones', async () => {
    const m1 = { deleted: false };
    const { io } = adapterHarness({ messages: { m1 } });
    assert.equal(await io.deleteMessage('village-square', 'm1'), true);
    assert.equal(m1.deleted, true);
    assert.equal(await io.deleteMessage('village-square', 'missing'), false);
    assert.equal(await io.deleteMessage('village-square', ''), false);
  });

  it('deleteMessage swallows delete failures and says false', async () => {
    const m1 = { deleted: false };
    const { io } = adapterHarness({ messages: { m1 }, deleteThrows: true });
    assert.equal(await io.deleteMessage('village-square', 'm1'), false);
  });
});


describe('task 8: plain-English lore messages, never raw codes', () => {
  it('maps every rumor rejection reason to English/lore without the code', () => {
    const reasons = ['rumor-disabled', 'not-alive', 'silenced', 'limit-reached', 'phase-not-allowed'];
    for (const r of reasons) {
      const text = rumorRejectionText(r);
      assert.ok(text.length > 10, `${r} has copy`);
      assert.ok(!text.includes(r), `${r} code leaked: ${text}`);
      assert.match(text, /[.!]$/, 'sentence copy');
      assert.ok(!/rejected/i.test(text), 'no robot phrasing');
    }
    assert.match(rumorRejectionText('rumor-disabled'), /rumor mill is silent/);
    assert.match(rumorRejectionText('not-alive'), /dead have no voice/);
    assert.match(rumorRejectionText('silenced'), /silencer/);
    assert.match(rumorRejectionText('limit-reached'), /whispered enough today/);
    assert.match(rumorRejectionText('phase-not-allowed'), /by daylight/);
    assert.ok(!rumorRejectionText('something-unknown').includes('something-unknown'));
  });

  it('maps no-hanging reasons to plain English without raw codes', () => {
    assert.equal(noHangingReasonText('no-kill'), 'The village chose mercy — nobody hangs.');
    assert.equal(noHangingReasonText('tie-no-lynch'), 'The vote split and nobody hangs.');
    assert.equal(noHangingReasonText('tie'), 'The vote split and nobody hangs.');
    assert.equal(noHangingReasonText('tie-random'), 'The vote split and nobody hangs.');
    assert.equal(noHangingReasonText('min-threshold'), 'Not enough voices called for a hanging.');
    for (const r of ['no-kill', 'tie-no-lynch', 'min-threshold', 'mystery']) {
      const text = noHangingReasonText(r);
      assert.ok(!text.includes(r), `raw code ${r} leaked`);
      assert.match(text, /[.!]$/);
    }
  });
});
