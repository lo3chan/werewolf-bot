// tests/vote-toggle.test.mjs - clicking the same vote target again withdraws
// the day vote (Task B). Covers manager.vote toggle semantics, ballot tally
// refresh, validation, weighted/eclipse/anonymous paths, day resolution with
// no vote entry, and the router button + select handlers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T18:00:00Z'); // 13:00 ET - day window
const PLAYERS = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];

const NIGHT_REL = '<t:1797382800:R>';
const WITHDRAWN = `Vote withdrawn from <@u3>. You may vote again until Night Start (${NIGHT_REL}).`;
const RECORDED = `Vote recorded for <@u3>. You may change it until Night Start (${NIGHT_REL}).`;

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
      return Object.fromEntries(ids.map((id) => [id, `Name ${String(id).replace(/^u/, '')}`]));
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

async function startDay(h, roles) {
  await h.manager.createGame({
    guildId: GUILD, channelId: 'lobby-chan', adminId: PLAYERS[0], settings: {},
  });
  for (const p of PLAYERS.slice(1)) await h.manager.join(GUILD, p);
  const res = await h.manager.start({
    guildId: GUILD,
    actorId: PLAYERS[0],
    overrides: { roles: roles ?? ['wolf', 'seer', 'doctor', 'villager', 'villager', 'villager'] },
  });
  assert.equal(res.ok, true, res.content);
  const game = h.store.getGame(`guild:${GUILD}`);
  assert.equal(game.phase, 'day');
  return game.settings.run;
}

const runOf = (h) => h.store.getRun(`guild:${GUILD}`);
const lastEdit = (h) => h.io.calls.edits.at(-1);
const playersOf = (h) => h.store.getPlayers(`guild:${GUILD}`);
const byRole = (h, role) => playersOf(h).find((p) => p.role === role).userId;
const descOf = (edit) => String(edit.payload.embed?.description ?? '');

describe('vote toggle: manager.vote', () => {
  it('second click on the same target withdraws the vote and refreshes the tally', async () => {
    const h = harness();
    const run = await startDay(h);
    assert.deepEqual(run.pollVotes ?? {}, {}, 'day opens with no votes');
    const editsBefore = h.io.calls.edits.length;

    const first = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(first.ok, true, first.content);
    assert.equal(first.content, RECORDED);
    assert.equal(runOf(h).pollVotes.u2, 'u3');
    assert.equal(h.io.calls.edits.length, editsBefore + 1);

    const second = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(second.ok, true, second.content);
    assert.equal(second.content, WITHDRAWN);

    const votes = runOf(h).pollVotes;
    assert.equal(Object.prototype.hasOwnProperty.call(votes, 'u2'), false, 'key is deleted, not undefined');
    assert.deepEqual(votes, {});

    assert.equal(h.io.calls.edits.length, editsBefore + 2, 'withdrawal refreshes the pinned ballot');
    const edit = lastEdit(h);
    assert.equal(edit.id, run.pollMessageId);
    const desc = descOf(edit);
    assert.match(desc, /^<@u3> \u2014 \*\*0\*\* votes$/m, 'target count dropped back to zero');
    assert.match(desc, /Votes cast: 0 \/ 6 living voters\./, 'cast count dropped');
    assert.doesNotMatch(desc, /Name 2/);
    assert.doesNotMatch(String(edit.payload.content), /<@&/, 'edit never re-pings @Alive');
    assert.equal(edit.payload.components, undefined);
  });

  it('voting a different target switches the vote, and re-voting after withdrawal records again', async () => {
    const h = harness();
    await startDay(h);

    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    const switched = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u4' });
    assert.equal(switched.ok, true, switched.content);
    assert.equal(switched.content, `Vote recorded for <@u4>. You may change it until Night Start (${NIGHT_REL}).`);
    assert.deepEqual(runOf(h).pollVotes, { u2: 'u4' });
    assert.match(descOf(lastEdit(h)), /^<@u4> \u2014 \*\*1\*\* vote \(Name 2\)$/m);

    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u4' });
    assert.deepEqual(runOf(h).pollVotes, {}, 'same target again withdraws');

    const again = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(again.ok, true, again.content);
    assert.equal(again.content, RECORDED);
    assert.deepEqual(runOf(h).pollVotes, { u2: 'u3' });
  });

  it('validation is unchanged and failures do not withdraw an existing vote', async () => {
    const h = harness();
    await startDay(h);

    // Self-vote allowed, and clicking self again withdraws.
    const self = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u2' });
    assert.equal(self.ok, true, self.content);
    assert.deepEqual(runOf(h).pollVotes, { u2: 'u2' });
    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u2' });
    assert.deepEqual(runOf(h).pollVotes, {});

    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    const pollId = runOf(h).pollMessageId;
    const stale = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3', messageId: 'old-ballot' });
    assert.equal(stale.ok, false);
    assert.match(stale.content, /ballot has closed/i);
    assert.deepEqual(runOf(h).pollVotes, { u2: 'u3' });

    const ghost = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'not-a-player' });
    assert.equal(ghost.ok, false);
    assert.equal(ghost.content, 'That player is not in this game — pick someone who is playing.');

    h.store.setAlive(`guild:${GUILD}`, 'u3', false);
    const deadTarget = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(deadTarget.ok, false, 'dead target cannot be withdrawn or elected');
    assert.match(deadTarget.content, /already dead/);
    assert.equal(runOf(h).pollVotes.u2, 'u3', 'failed validation leaves the old vote intact');

    h.store.setAlive(`guild:${GUILD}`, 'u4', false);
    const deadVoter = await h.manager.vote({ guildId: GUILD, voterId: 'u4', targetId: 'u3' });
    assert.equal(deadVoter.ok, false);
    assert.equal(deadVoter.content, 'Only the living may vote — the dead have already had their say.');

    h.store.markPhase(`guild:${GUILD}`, 'night');
    const closed = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: pollId });
    assert.equal(closed.ok, false);
    assert.equal(closed.content, 'There is no vote open right now — the hanging only happens by daylight.');
  });

  it('weighted mayor vote, anonymous mode and eclipse withdrawal still work', async () => {
    // Mayor weight applies then withdraws cleanly.
    const h = harness();
    await startDay(h, ['mayor', 'wolf', 'seer', 'doctor', 'villager', 'villager']);
    const mayor = byRole(h, 'mayor');
    const target = byRole(h, 'seer');

    await h.manager.vote({ guildId: GUILD, voterId: mayor, targetId: target });
    assert.match(descOf(lastEdit(h)), new RegExp(`^<@${target}> \u2014 \\*\\*2\\*\\* votes \\(Name ${mayor.slice(1)}\\)$`, 'm'));
    assert.equal((await h.manager.vote({ guildId: GUILD, voterId: mayor, targetId: target })).ok, true);
    assert.deepEqual(runOf(h).pollVotes, {});
    assert.match(descOf(lastEdit(h)), new RegExp(`^<@${target}> \u2014 \\*\\*0\\*\\* votes$`, 'm'));

    // Anon mode stays anonymous on withdrawal.
    const a = harness();
    await startDay(a);
    a.store.updateSettings(`guild:${GUILD}`, { voteMode: 'anon' });
    await a.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(lastEdit(a).payload.embed.title, 'Hanging Vote \u2014 anonymous');
    await a.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(lastEdit(a).payload.embed.title, 'Hanging Vote \u2014 anonymous');
    const anonDesc = descOf(lastEdit(a));
    assert.doesNotMatch(anonDesc, /Name \d/);
    assert.match(anonDesc, /^<@u3> \u2014 \*\*0\*\* votes$/m);

    // Eclipse doubles a wolf vote and withdraws it back to zero.
    const e = harness();
    await startDay(e, ['shadow-wolf', 'wolf', 'seer', 'doctor', 'villager', 'villager']);
    const shadow = byRole(e, 'shadow-wolf');
    const wolf = byRole(e, 'wolf');
    const victim = byRole(e, 'seer');
    await e.manager.eclipse({ guildId: GUILD, actorId: shadow });
    await e.manager.vote({ guildId: GUILD, voterId: wolf, targetId: victim });
    assert.match(descOf(lastEdit(e)), new RegExp(`^<@${victim}> \u2014 \\*\\*2\\*\\* votes$`, 'm'));
    await e.manager.vote({ guildId: GUILD, voterId: wolf, targetId: victim });
    assert.deepEqual(runOf(e).pollVotes, {});
    const eclipseDesc = descOf(lastEdit(e));
    assert.match(eclipseDesc, new RegExp(`^<@${victim}> \u2014 \\*\\*0\\*\\* votes$`, 'm'));
    assert.match(eclipseDesc, /Eclipse active: wolf votes count double\./);
    assert.doesNotMatch(eclipseDesc, /Name \d/);
  });

  it('day resolution still works when every vote was withdrawn', async () => {
    const h = harness();
    await startDay(h);
    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.deepEqual(runOf(h).pollVotes, {});

    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);
    const posted = h.io.calls.sends.map((s) => String(s.payload.content ?? ''));
    assert.ok(posted.some((c) => /No hanging today/.test(c)), 'poll posts the no-hanging line');
    assert.ok(!posted.some((c) => /The village hangs/.test(c)), 'nobody is hanged with no votes');
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'night');
  });
});

describe('vote toggle: router button and select handlers', () => {
  function makeInteraction({ kind = 'button', customId, userId, values = [], messageId = null }) {
    const calls = { reply: [], editReply: [], followUp: [], update: [] };
    const i = {
      guildId: GUILD,
      channelId: 'c',
      user: { id: userId },
      member: { permissions: { has: () => false } },
      customId,
      commandName: null,
      values,
      message: messageId ? { id: messageId } : undefined,
      deferred: false,
      replied: false,
      calls,
      options: {
        getSubcommand: () => null,
        getString: () => null,
        getUser: () => null,
        getFocused: () => '',
      },
      async reply(body) { calls.reply.push(body); i.replied = true; return body; },
      async editReply(body) { calls.editReply.push(body); i.replied = true; return body; },
      async followUp(body) { calls.followUp.push(body); return body; },
      async update(body) { calls.update.push(body); i.replied = true; return body; },
      isChatInputCommand: () => false,
      isButton: () => kind === 'button',
      isStringSelectMenu: () => kind === 'select',
      isAutocomplete: () => false,
      isFromMessage: () => true,
    };
    return i;
  }

  async function setupRouter() {
    const h = harness();
    const run = await startDay(h);
    const router = createRouter({
      manager: h.manager,
      io: h.io,
      isAdmin: () => false,
    });
    return { ...h, run, router };
  }

  it('vote:<id> button click twice withdraws and replies ephemerally with the withdrawal text', async () => {
    const h = await setupRouter();
    const pollId = h.run.pollMessageId;

    const click1 = makeInteraction({ customId: 'vote:u3', userId: 'u2', messageId: pollId });
    await h.router.handle(click1);
    assert.equal(runOf(h).pollVotes.u2, 'u3');
    assert.match(String(click1.calls.reply[0]?.content ?? click1.calls.editReply[0]?.content), /Vote recorded for <@u3>/);

    const click2 = makeInteraction({ customId: 'vote:u3', userId: 'u2', messageId: pollId });
    await h.router.handle(click2);
    assert.deepEqual(runOf(h).pollVotes, {});
    const secondReply = String(click2.calls.reply[0]?.content ?? click2.calls.editReply[0]?.content ?? '');
    assert.match(secondReply, /Vote withdrawn from <@u3>\. You may vote again until Night Start \(<t:\d+:R>\)\./);
    assert.equal(click2.calls.reply[0]?.flags & 64, 64, 'reply is ephemeral');
    assert.match(descOf(lastEdit(h)), /Votes cast: 0 \/ 6 living voters\./);
  });

  it('vote select menu routes through manager.vote and toggles off on re-select', async () => {
    const h = await setupRouter();

    const sel1 = makeInteraction({ kind: 'select', customId: 'vote', userId: 'u2', values: ['u3'] });
    await h.router.handle(sel1);
    assert.equal(runOf(h).pollVotes.u2, 'u3');
    assert.match(String(sel1.calls.reply[0]?.content ?? sel1.calls.editReply[0]?.content), /Vote recorded for <@u3>/);

    const sel2 = makeInteraction({ kind: 'select', customId: 'vote', userId: 'u2', values: ['u3'] });
    await h.router.handle(sel2);
    assert.deepEqual(runOf(h).pollVotes, {});
    const secondReply = String(sel2.calls.reply[0]?.content ?? sel2.calls.editReply[0]?.content ?? '');
    assert.match(secondReply, /Vote withdrawn from <@u3>/);
  });
});
