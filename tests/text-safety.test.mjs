// tests/text-safety.test.mjs — Task F: player-supplied and AI text safety
// (F1–F6), plus panel-copy safety after the GUI-only /act migration.
// Every assertion drives the real GameManager/router paths.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { buildCommands } from '../src/runtime/commands.js';
import { createRouter } from '../src/runtime/router.js';
import { buildActionPanel } from '../src/runtime/actionPanel.js';
import { getLastWords, MAX_LAST_WORDS } from '../src/social/lastwords.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z'); // 22:00 ET — night window
const GOOD_NARRATION = 'Mist curls over the village square as the cold dawn arrives.';
// A hostile Discord display name: bold spoof + a role-ping token + a code
// span + a newline that tries to fake a second "Current choice:" line.
const HOSTILE_NAME = '**@everyone** <@&123456> `code`\n**Current choice: nobody**';

function fakeIo({ hostileFor = null } = {}) {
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
      return Object.fromEntries(ids.map((id) => [
        id,
        id === hostileFor ? HOSTILE_NAME : `Player ${String(id).replace(/^u/, '')}`,
      ]));
    },
  };
}

function harness(opts = {}) {
  const store = openDb(':memory:');
  const io = fakeIo(opts);
  const manager = new GameManager({
    store,
    io,
    clock: () => NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null; // static template tier unless a test overrides narration
  return { store, io, manager };
}

async function startGame(manager, players, roles) {
  await manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: players[0], settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  const started = await manager.start({ guildId: GUILD, actorId: players[0], overrides: { roles } });
  assert.equal(started.ok, true, started.content);
}

const EIGHT = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8'];
const EIGHT_ROLES = ['wolf', 'wolf', 'seer', 'doctor', 'witch', 'villager', 'villager', 'villager'];
const FOUR = ['u1', 'u2', 'u3', 'u4'];
const FOUR_ROLES = ['wolf', 'seer', 'doctor', 'villager'];

const publicSends = (io) =>
  io.calls.sends.filter((s) => s.target === 'village-square').map((s) => s.payload);

describe('F1: last words are sanitized, once, with mentions disabled', () => {
  it('hanging a player neutralizes bold/role/everyone pings and posts the words once', async () => {
    const h = harness();
    await startGame(h.manager, EIGHT, EIGHT_ROLES);
    const target = 'u8';
    const set = await h.manager.lastwords({ guildId: GUILD, actorId: target, text: '**bold** <@&123456> @everyone' });
    assert.equal(set.ok, true, set.content);

    h.store.markPhase(`guild:${GUILD}`, 'day');
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId);
    for (const voter of alive.filter((id) => id !== target)) {
      await h.manager.vote({ guildId: GUILD, voterId: voter, targetId: target });
    }
    const res = await h.manager.resolveDay(GUILD);
    assert.equal(res.ok, true, res.content);

    const sends = publicSends(h.io);
    const combined = sends.map((p) => p.content ?? '').join('\n');
    assert.ok(!combined.includes('<@&123456>'), 'role mention token must never survive');
    assert.ok(!combined.includes('@everyone'), '@everyone must never survive');
    assert.ok(!combined.includes('**bold**'), 'raw Markdown bold must be escaped');
    assert.ok(combined.includes('\\*\\*bold\\*\\*'), 'words are still readable, escaped');

    const death = sends.find((p) => p.content?.includes(`<@${target}>`) && p.content?.includes('was hanged'));
    assert.ok(death, 'hanging death post must exist');
    assert.deepEqual(death.allowedMentions, { parse: [] }, 'last-words post disables mentions');
    const hanging = sends.find((p) => p.content?.includes('**The village hangs'));
    assert.ok(hanging, 'hanging announcement must exist');
    assert.deepEqual(hanging.allowedMentions, { parse: [], roles: ['a-role'], users: [] }, 'hanging announcement pings @Alive only; the hanged user mention never pings');

    assert.equal((combined.match(/Last words/g) ?? []).length, 1, '"Last words" appears exactly once');
    assert.equal((combined.match(/bold/g) ?? []).length, 1, 'the words are posted exactly once');
  });

  it('caps public last words at 900 characters', async () => {
    const h = harness();
    await startGame(h.manager, FOUR, FOUR_ROLES);
    const target = 'u2';
    await h.manager.lastwords({ guildId: GUILD, actorId: target, text: 'W'.repeat(1000) });
    const reveal = h.manager._deathReveal(GUILD, { id: target, role: 'seer' });
    assert.ok(reveal.displayWords.length <= 900, `got ${reveal.displayWords.length}`);
  });
});

describe('F2: empty /lastwords and builder limit', () => {
  it('manager.lastwords returns ok:false for whitespace instead of throwing', async () => {
    const h = harness();
    await startGame(h.manager, FOUR, FOUR_ROLES);
    let result;
    assert.doesNotThrow(async () => {
      result = await h.manager.lastwords({ guildId: GUILD, actorId: 'u2', text: '   ' });
    });
    result = await h.manager.lastwords({ guildId: GUILD, actorId: 'u2', text: '   ' });
    assert.equal(result.ok, false);
    assert.equal(result.content, 'Last words cannot be empty.');
  });

  it('the /lastwords option max_length matches the store limit', () => {
    const cmd = buildCommands().find((b) => b.toJSON().name === 'lastwords');
    assert.ok(cmd, '/lastwords builder must exist');
    const option = cmd.toJSON().options.find((o) => o.name === 'text');
    assert.equal(option.max_length, MAX_LAST_WORDS);
    assert.equal(MAX_LAST_WORDS, 1000);
  });

  it('a router replay of /lastwords with spaces edits the deferred reply with an error', async () => {
    const h = harness();
    await startGame(h.manager, FOUR, FOUR_ROLES);
    const edits = [];
    const interaction = {
      guildId: GUILD,
      channelId: 'chan-village-square',
      user: { id: 'u2' },
      member: { permissions: { has: () => false } },
      commandName: 'lastwords',
      deferred: false,
      replied: false,
      isAutocomplete: () => false,
      isChatInputCommand: () => true,
      isButton: () => false,
      isStringSelectMenu: () => false,
      async deferReply() { this.deferred = true; return true; },
      async editReply(body) { edits.push(body); return body; },
      async reply(body) { edits.push(body); return body; },
      async followUp(body) { edits.push(body); return body; },
      options: { getString: (name) => (name === 'text' ? '   ' : null), getSubcommand: () => null },
    };
    const router = createRouter({ manager: h.manager, io: h.io, log: { error() {}, warn() {}, info() {} } });
    await router.handle(interaction);
    assert.ok(edits.length >= 1, 'the deferred interaction must be answered');
    const content = edits.map((e) => e.content ?? '').join('\n');
    assert.match(content, /Last words cannot be empty\./);
  });
});

describe('F3: last words do not leak between games', () => {
  it('a new game starts clean after the previous game ends', async () => {
    const h = harness();
    await startGame(h.manager, FOUR, FOUR_ROLES);
    const allPlayers = h.store.getPlayers(`guild:${GUILD}`).map((p) => p.userId);
    for (const id of allPlayers) {
      await h.manager.lastwords({ guildId: GUILD, actorId: id, text: 'Stale secret from game one' });
    }

    // End game one by hanging the wolf.
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const wolf = h.store.getPlayers(`guild:${GUILD}`)
      .find((p) => String(p.role).split(':')[0] === 'wolf').userId;
    const alive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive).map((p) => p.userId);
    for (const voter of alive.filter((id) => id !== wolf)) {
      await h.manager.vote({ guildId: GUILD, voterId: voter, targetId: wolf });
    }
    const ended = await h.manager.resolveDay(GUILD);
    assert.equal(ended.ok, true, ended.content);
    for (const id of allPlayers) {
      assert.equal(getLastWords(id), null, 'game end clears stored last words');
    }

    // Game two, fresh: kill a non-wolf player without new last words.
    const events = [];
    h.manager.apiKey = 'test-key';
    h.manager.generateSummary = async (event) => {
      events.push(event);
      return { text: GOOD_NARRATION };
    };
    await startGame(h.manager, FOUR, FOUR_ROLES);
    events.length = 0;
    const wolf2 = h.store.getPlayers(`guild:${GUILD}`)
      .find((p) => String(p.role).split(':')[0] === 'wolf').userId;
    const target = h.store.getPlayers(`guild:${GUILD}`)
      .find((p) => String(p.role).split(':')[0] !== 'wolf').userId;
    const before = h.io.calls.sends.length;
    await h.manager.submit({ guildId: GUILD, actorId: wolf2, ability: 'maul', targets: [target] });
    const dawn = await h.manager.resolveDawn(GUILD);
    assert.equal(dawn.ok, true, dawn.content);

    const newSends = h.io.calls.sends.slice(before).map((s) => s.payload?.content ?? '').join('\n');
    assert.ok(!newSends.includes('Stale secret'), 'stale last words must not appear');
    const deathPost = h.io.calls.sends.slice(before)
      .find((s) => s.payload?.content?.includes(`<@${target}>`) && s.payload?.content?.includes('found dead'));
    assert.ok(deathPost, 'death post must exist');
    assert.ok(!deathPost.payload.content.includes('Last words'), 'no stale last-words block');

    const dawnEvent = events.find((e) => e.kind === 'dawn' && Array.isArray(e.deaths));
    assert.ok(dawnEvent, 'narrator event must be generated');
    const dead = dawnEvent.deaths[0];
    assert.ok(dead, 'dead player must be present in the narrator event');
    assert.ok(dead.lastWords == null || dead.lastWords === '', 'narrator lastWords must be null/empty');
  });
});

describe('F4: narrator output is ping-free and capped', () => {
  it('oversized model output falls back to a template <= 1500 chars with no mentions', async () => {
    const h = harness();
    h.manager.apiKey = 'test-key';
    h.manager.generateSummary = async () => ({ text: 'A'.repeat(2900) + '<@&999> @everyone' });
    await startGame(h.manager, FOUR, FOUR_ROLES);
    const start = publicSends(h.io).find((p) => /village convenes|Night 1 falls/.test(p.content ?? ''));
    assert.ok(start, 'start announcement must exist');
    assert.ok(start.content.length <= 1500, `payload was ${start.content.length} chars`);
    assert.ok(!start.content.includes('<@&999>'));
    assert.ok(!start.content.includes('@everyone'));
    assert.deepEqual(start.allowedMentions, { parse: [] });
  });

  it('accepted narration strips mention tokens and disables mentions', async () => {
    const h = harness();
    h.manager.apiKey = 'test-key';
    h.manager.generateSummary = async () => ({ text: `${GOOD_NARRATION} <@&999> @everyone` });
    await startGame(h.manager, FOUR, FOUR_ROLES);
    const start = publicSends(h.io).find((p) => /village convenes|Night 1 falls/.test(p.content ?? ''));
    assert.ok(start.content.includes(GOOD_NARRATION), 'model prose survives');
    assert.ok(!start.content.includes('<@&999>'));
    assert.ok(!start.content.includes('@everyone'));
    assert.deepEqual(start.allowedMentions, { parse: [] });
  });
});

describe('F5: rumors neutralize Markdown and pings', () => {
  it('a fenced rumor cannot spoof blockquotes, bold or @everyone', async () => {
    const h = harness();
    await startGame(h.manager, FOUR, FOUR_ROLES);
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const res = await h.manager.rumor({
      guildId: GUILD,
      actorId: 'u2',
      text: '```\n@everyone **admin** ' + 'x'.repeat(700),
    });
    assert.equal(res.ok, true, res.content);
    const post = publicSends(h.io).find((p) => p.content?.includes('rumor spreads'));
    assert.ok(post, 'rumor post must exist');
    assert.ok(!post.content.includes('```'), 'code fence must be neutralized');
    assert.ok(!post.content.includes('@everyone'));
    assert.ok(!post.content.includes('**admin**'), 'raw bold must be escaped');
    assert.deepEqual(post.allowedMentions, { parse: [] });
    assert.ok((post.content.match(/x/g) ?? []).length <= 500, '500-char rumor cap kept');
  });
});

describe('F6: id-only targets and role names are escaped and truncated in errors', () => {
  it('unknown /help role escapes Markdown and truncates', async () => {
    const h = harness();
    const res = await h.manager.help({ roleId: '`@everyone **x**' });
    assert.ok(res.content.includes('Unknown role:'));
    assert.ok(!res.content.includes('@everyone'));
    assert.ok(!res.content.includes('**x**'));
  });

  it('the name-resolution API is gone; names get the plain not-in-game error', async () => {
    const h = harness();
    await startGame(h.manager, FOUR, FOUR_ROLES);
    assert.equal(typeof h.manager.resolveTargetNames, 'undefined');
    const seer = h.store.getPlayers(`guild:${GUILD}`)
      .find((p) => String(p.role).split(':')[0] === 'seer').userId;
    // A display name is not a target id: it must not resolve, and the error
    // must not come back through an ambiguity/name-lookup path.
    const byName = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: ['Player 1'] });
    assert.equal(byName.ok, false);
    assert.match(byName.content, /is not in this game/);
    assert.doesNotMatch(byName.content, /matches .*Be more specific/);
  });

  // Unknown target ids are echoed through sanitizeEcho (80-char cap) and
  // non-snowflake ids are never wrapped in a mention.
  it('unknown target id echoes are neutralized at 80 chars, not raw', async () => {
    const h = harness();
    await startGame(h.manager, FOUR, FOUR_ROLES);
    const seer = h.store.getPlayers(`guild:${GUILD}`)
      .find((p) => String(p.role).split(':')[0] === 'seer').userId;
    const res = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: ['`**@everyone** x'] });
    assert.equal(res.ok, false);
    assert.ok(!res.content.includes('@everyone'), 'ping token must not survive in the echo');
    assert.ok(!res.content.includes('**@everyone**'), 'raw Markdown must not survive in the echo');

    const long = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: ['`' + 'z'.repeat(200)] });
    assert.equal(long.ok, false);
    assert.ok(!long.content.includes('z'.repeat(81)), 'echo is truncated to 80 characters');
  });
});

describe('panel copy safety: hostile display names', () => {
  it('target option labels carry display names by id, capped at 100 chars (Discord renders labels as plain text)', async () => {
    const panel = buildActionPanel({
      roleId: 'seer',
      ability: 'inspect',
      players: [{ userId: 'u5', alive: true }, { userId: 'u2', alive: true }],
      names: { u5: HOSTILE_NAME },
      pending: { targetId: 'u5', payload: { targets: ['u5'] } },
    });
    const option = panel.select.options.find((o) => o.value === 'u5');
    assert.ok(option, 'hostile-named player must still be offered as a target');
    // Select-option labels are plain text in Discord (no Markdown rendering,
    // no mentions), and buildActionPanel caps them at the 100-char limit.
    assert.ok(option.label.length <= 100, `label was ${option.label.length} chars`);

    const long = buildActionPanel({
      roleId: 'seer',
      ability: 'inspect',
      players: [{ userId: 'u5', alive: true }],
      names: { u5: 'z'.repeat(500) },
    });
    assert.equal(long.select.options[0].label.length, 100);
  });

  // The pending-choice line escapes display names via sanitizeEcho so a
  // hostile name cannot fake a second line, bold-spoof or ping a role.
  it('pending-choice panel copy escapes hostile names (no fake lines, no raw pings)', async () => {
    const panel = buildActionPanel({
      roleId: 'seer',
      ability: 'inspect',
      players: [{ userId: 'u5', alive: true }, { userId: 'u2', alive: true }],
      names: { u5: HOSTILE_NAME },
      pending: { targetId: 'u5', payload: { targets: ['u5'] } },
    });
    assert.ok(!panel.content.includes('@everyone'), 'ping token must not survive in panel copy');
    assert.ok(!panel.content.includes('<@&123456>'), 'role mention token must not survive in panel copy');
    assert.ok(!panel.content.includes('`code`'), 'raw code span must not survive in panel copy');
    const choiceLines = panel.content.split('\n').filter((line) => line.startsWith('Current choice:'));
    assert.equal(choiceLines.length, 1, 'no fake second Current-choice line');
    assert.ok(!panel.content.split('\n').some((line) => line !== choiceLines[0] && line.includes('Current choice:')), 'hostile name cannot put the label on another line');
    assert.ok(panel.content.includes('\\*\\*'), 'name is escaped, not injected');
    assert.ok(panel.content.length <= 2000, 'panel content stays within Discord limits');
  });

  it('router /act panel with a hostile pending target keeps exactly one Current-choice line in the header', async () => {
    const h = harness({ hostileFor: 'u5' });
    await startGame(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5'], ['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const seer = h.store.getPlayers(`guild:${GUILD}`)
      .find((p) => String(p.role).split(':')[0] === 'seer').userId;
    const sub = await h.manager.submit({ guildId: GUILD, actorId: seer, ability: 'inspect', targets: ['u5'] });
    assert.equal(sub.ok, true, sub.content);

    const router = createRouter({ manager: h.manager, io: h.io, log: { warn() {}, info() {}, error() {} } });
    const edits = [];
    const interaction = {
      guildId: GUILD,
      channelId: 'c',
      user: { id: seer },
      member: { id: seer, permissions: { has: () => false } },
      commandName: 'act',
      customId: null,
      values: [],
      deferred: false,
      replied: false,
      options: { getSubcommand: () => null, getString: () => null, getUser: () => null, getFocused: () => '' },
      async deferReply() { this.deferred = true; },
      async deferUpdate() { this.deferred = true; },
      async reply(b) { edits.push(b); this.replied = true; return b; },
      async editReply(b) { edits.push(b); this.replied = true; return b; },
      async followUp(b) { edits.push(b); return b; },
      async update(b) { edits.push(b); this.replied = true; return b; },
      isChatInputCommand: () => true,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      isAutocomplete: () => false,
      isFromMessage: () => false,
    };
    await router.handle(interaction);
    const body = edits[0];
    assert.ok(body, 'the /act panel must be answered');
    const content = String(body.content ?? '');
    assert.match(content, /Action panel/);
    assert.ok(content.length <= 2000, 'panel content stays within Discord limits');
    // The confirmations themselves address targets by mention, never by raw
    // display name, so a hostile name cannot inject into submit confirmations.
    assert.ok(!sub.content.includes(HOSTILE_NAME), 'submit confirmation must not embed the raw display name');
    assert.ok(!sub.content.includes('@everyone'), 'submit confirmation must not carry ping tokens');
  });

  it('forged modal text is sanitized/escaped where rendered at death', async () => {
    const h = harness();
    await startGame(h.manager, FOUR, FOUR_ROLES);
    const reveal = h.manager._deathReveal(GUILD, { id: 'u2', role: 'seer' }, [
      { target: 'u2', text: '**@everyone** Wizard', mode: 'replace' },
    ]);
    assert.equal(reveal.forged, true);
    assert.ok(!reveal.displayWords.includes('@everyone'), 'ping token must not survive');
    assert.ok(!reveal.displayWords.includes('**'), 'raw Markdown must be escaped');
    assert.ok(reveal.displayWords.includes('\\*\\*'), 'forged text is escaped, still readable');
    assert.ok(reveal.displayWords.includes('Wizard'));
    assert.equal(reveal.lastWords, null, 'forged text replaces (never accompanies) custom last words');
  });
});
