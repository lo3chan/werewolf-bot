// tests/ballot-tally.test.mjs - live weighted tally on the pinned day ballot.
//
// Offline proof that the day ballot is edited in place on every vote change:
// public votes show weighted counts + voter names, anonymous/eclipse hides
// voter identities, mayor/eclipse weights apply, dead candidates disappear,
// the edit preserves components and never re-pings @Alive, and any missing
// ballot or io failure is swallowed without aborting the state mutation.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T18:00:00Z'); // 13:00 ET - day window
const PLAYERS = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];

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
    // Display names distinguish voters from candidates: candidates render as
    // mentions, voters as "Name N".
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

const playersOf = (h) => h.store.getPlayers(`guild:${GUILD}`);
const byRole = (h, role) => playersOf(h).find((p) => p.role === role).userId;
const lastEdit = (h) => h.io.calls.edits.at(-1);

describe('ballot tally: opening ballot', () => {
  it('lists every living candidate at 0 votes and keeps buttons + the initial @Alive ping', async () => {
    const h = harness();
    await startDay(h);
    const poll = h.io.calls.sends
      .filter((s) => s.target === 'village-square' && s.payload.embed?.title === 'Hanging Vote')
      .at(-1);
    assert.ok(poll, 'a hanging ballot must post');
    assert.match(String(poll.payload.content), /^<@&a-role> /, 'initial post pings @Alive');
    assert.equal(poll.payload.embed.title, 'Hanging Vote');
    const desc = String(poll.payload.embed.description);
    for (const id of PLAYERS) {
      assert.match(desc, new RegExp(`^<@${id}> \u2014 \\*\\*0\\*\\* votes$`, 'm'));
    }
    assert.equal(poll.payload.buttons.length, PLAYERS.length + 1, 'buttons stay on the ballot plus Kill No One');
    assert.ok(poll.payload.buttons.some((b) => b.customId === 'vote:u3'));
    assert.ok(poll.payload.buttons.some((b) => b.customId === 'vote:kill-no-one'), 'Kill No One button exists');
  });
});

describe('ballot tally: live refresh on vote', () => {
  it('public vote edits the pinned ballot with weighted counts and voter names', async () => {
    const h = harness();
    const run = await startDay(h);
    const pollId = run.pollMessageId;
    assert.ok(pollId, 'ballot id is stored');
    const before = h.io.calls.edits.length;

    const res = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(res.ok, true, res.content);
    assert.equal(h.io.calls.edits.length, before + 1, 'one edit per vote');

    const edit = lastEdit(h);
    assert.equal(edit.target, 'village-square');
    assert.equal(edit.id, pollId, 'the pinned ballot is the message edited');
    assert.equal(edit.payload.embed.title, 'Hanging Vote');
    const desc = String(edit.payload.embed.description);
    assert.match(desc, /^<@u3> \u2014 \*\*1\*\* vote \(Name 2\)$/m, 'leader first with voter name');
    assert.match(desc, /^<@u1> \u2014 \*\*0\*\* votes$/m, 'zero-vote living candidates stay listed');
    assert.doesNotMatch(String(edit.payload.content), /<@&/, 'edit never re-pings @Alive');
    assert.doesNotMatch(String(edit.payload.content), /a-role/);
    assert.deepEqual(edit.payload.allowedMentions, { parse: [] });
    assert.equal(edit.payload.components, undefined, 'components omitted so buttons survive');
    assert.equal(edit.payload.buttons, undefined);
    assert.equal(edit.payload.select, undefined);

    // Changing a vote moves the voter's name to the new target.
    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u4' });
    const desc2 = String(lastEdit(h).payload.embed.description);
    assert.match(desc2, /^<@u4> \u2014 \*\*1\*\* vote \(Name 2\)$/m);
    assert.match(desc2, /^<@u3> \u2014 \*\*0\*\* votes$/m);
  });

  it('mayor vote counts double and the highest tally sorts first', async () => {
    const h = harness();
    await startDay(h, ['mayor', 'wolf', 'seer', 'doctor', 'villager', 'villager']);
    const mayor = byRole(h, 'mayor');
    const target = byRole(h, 'seer');
    const other = byRole(h, 'doctor');
    const voter = byRole(h, 'villager');

    await h.manager.vote({ guildId: GUILD, voterId: mayor, targetId: target });
    const desc = String(lastEdit(h).payload.embed.description);
    assert.match(desc, new RegExp(`^<@${target}> \u2014 \\*\\*2\\*\\* votes \\(Name ${mayor.slice(1)}\\)$`, 'm'));

    await h.manager.vote({ guildId: GUILD, voterId: voter, targetId: other });
    const desc2 = String(lastEdit(h).payload.embed.description);
    const lines = desc2.split('\n').filter((l) => l.startsWith('<@'));
    assert.ok(lines[0].startsWith(`<@${target}>`), 'weighted leader sorts first');
    assert.match(desc2, new RegExp(`^<@${other}> \u2014 \\*\\*1\\*\\* vote \\(Name ${voter.slice(1)}\\)$`, 'm'));
  });

  it('voteMode anon hides voter names and switches the title to anonymous', async () => {
    const h = harness();
    await startDay(h);
    h.store.updateSettings(`guild:${GUILD}`, { voteMode: 'anon' });
    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });

    const edit = lastEdit(h);
    assert.equal(edit.payload.embed.title, 'Hanging Vote \u2014 anonymous');
    const desc = String(edit.payload.embed.description);
    assert.doesNotMatch(desc, /Name 2/, 'voter display names are hidden');
    assert.match(desc, /^<@u3> \u2014 \*\*1\*\* vote$/m, 'counts are still shown');
  });
});

describe('ballot tally: eclipse keeps components and anonymity', () => {
  it('eclipse makes the ballot anonymous, doubles living wolf votes and leaves components untouched', async () => {
    const h = harness();
    await startDay(h, ['shadow-wolf', 'wolf', 'seer', 'doctor', 'villager', 'villager']);
    const shadow = byRole(h, 'shadow-wolf');
    const wolf = byRole(h, 'wolf');
    const target = byRole(h, 'seer');
    const target2 = byRole(h, 'doctor');

    await h.manager.vote({ guildId: GUILD, voterId: wolf, targetId: target });
    assert.match(
      String(lastEdit(h).payload.embed.description),
      new RegExp(`^<@${target}> \u2014 \\*\\*1\\*\\* vote \\(Name ${wolf.slice(1)}\\)$`, 'm'),
      'public ballot names the wolf voter before the eclipse',
    );

    const res = await h.manager.eclipse({ guildId: GUILD, actorId: shadow });
    assert.equal(res.ok, true, res.content);
    const eclipseEdit = lastEdit(h);
    assert.equal(eclipseEdit.payload.embed.title, 'Hanging Vote \u2014 anonymous');
    assert.equal(eclipseEdit.payload.components, undefined, 'no components field: existing buttons survive');
    assert.equal(eclipseEdit.payload.buttons, undefined);
    assert.equal(eclipseEdit.payload.select, undefined);
    assert.doesNotMatch(String(eclipseEdit.payload.content), /<@&/, 'eclipse edit never re-pings @Alive');
    const descE = String(eclipseEdit.payload.embed.description);
    assert.doesNotMatch(descE, /Name \d/, 'anonymous ballot hides voter display names');
    assert.match(descE, new RegExp(`^<@${target}> \u2014 \\*\\*2\\*\\* votes$`, 'm'), 'the already-cast wolf vote now weighs 2');
    assert.match(descE, /Eclipse active: wolf votes count double\./, 'eclipse note in the tally');

    await h.manager.vote({ guildId: GUILD, voterId: shadow, targetId: target2 });
    const desc2 = String(lastEdit(h).payload.embed.description);
    assert.match(desc2, new RegExp(`^<@${target2}> \u2014 \\*\\*2\\*\\* votes$`, 'm'), 'eclipse wolf vote weighs 2');
    assert.doesNotMatch(desc2, /Name \d/, 'still anonymous after later votes');
    assert.equal(lastEdit(h).payload.embed.title, 'Hanging Vote \u2014 anonymous');
  });
});

describe('ballot tally: dead candidates and failure tolerance', () => {
  it('dead candidates are dropped from the ballot and their stale votes are ignored', async () => {
    const h = harness();
    await startDay(h);
    await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    await h.manager.vote({ guildId: GUILD, voterId: 'u4', targetId: 'u5' });
    h.store.setAlive(`guild:${GUILD}`, 'u5', false);

    assert.equal(await h.manager._refreshHangingTally(GUILD), true);
    const desc = String(lastEdit(h).payload.embed.description);
    assert.doesNotMatch(desc, /^<@u5> /m, 'dead candidate must not appear');
    assert.match(desc, /^<@u3> \u2014 \*\*1\*\* vote \(Name 2\)$/m);
    assert.match(desc, /1 stale vote ignored/, 'the stale vote for the dead candidate is noted');
  });

  it('assassin kill removes the victim from the ballot and refreshes the tally', async () => {
    const h = harness();
    await startDay(h, ['assassin', 'wolf', 'seer', 'doctor', 'villager', 'villager']);
    const killer = byRole(h, 'assassin');
    const victim = byRole(h, 'seer');
    const voter = byRole(h, 'doctor');

    await h.manager.vote({ guildId: GUILD, voterId: voter, targetId: victim });
    const editsBefore = h.io.calls.edits.length;
    const res = await h.manager.assassinate({ guildId: GUILD, actorId: killer, targetId: victim });
    assert.equal(res.ok, true, res.content);
    assert.ok(h.io.calls.edits.length > editsBefore, 'assassin kill refreshes the ballot');

    const edit = lastEdit(h);
    const desc = String(edit.payload.embed.description);
    assert.doesNotMatch(desc, new RegExp(`^<@${victim}> `, 'm'), 'victim removed from candidates');
    assert.doesNotMatch(desc, /Name \d/, 'votes cast for the corpse are gone');
    assert.equal(edit.payload.embed.title, 'Hanging Vote');
    assert.equal(edit.payload.buttons, undefined, 'components still untouched');
  });

  it('a missing ballot is a quiet no-op and the vote still lands', async () => {
    const h = harness();
    const run = await startDay(h);
    h.store.updateSettings(`guild:${GUILD}`, { run: { ...run, pollMessageId: null } });
    const edits = h.io.calls.edits.length;

    assert.equal(await h.manager._refreshHangingTally(GUILD), false);
    assert.equal(h.io.calls.edits.length, edits);
    const res = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(res.ok, true, res.content);
    assert.equal(h.store.getRun(`guild:${GUILD}`).pollVotes.u2, 'u3', 'state mutation survives the missing ballot');
    assert.equal(h.io.calls.edits.length, edits, 'no edit attempted without a ballot id');
  });

  it('a missing or throwing editMessage is swallowed and the vote still lands', async () => {
    const h = harness();
    await startDay(h);
    delete h.io.editMessage;
    const r1 = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u3' });
    assert.equal(r1.ok, true, r1.content);
    assert.equal(h.store.getRun(`guild:${GUILD}`).pollVotes.u2, 'u3');

    h.io.editMessage = async () => { throw new Error('discord down'); };
    const r2 = await h.manager.vote({ guildId: GUILD, voterId: 'u2', targetId: 'u4' });
    assert.equal(r2.ok, true, r2.content);
    assert.equal(h.store.getRun(`guild:${GUILD}`).pollVotes.u2, 'u4', 'the changed vote still saved');
  });
});
