// tests/role-list-post.test.mjs - every game posts a public, pinned role
// composition in #village-square (names/counts/descriptions), pinned in its own
// slot alongside the ballot and story pins, and unpinned when the game ends.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { ROLES } from '../src/engine/roles.js';
import { detailedRoleDescription } from '../src/social/roleDescriptions.js';

const GUILD = '111111111111111111';
const DAY_NOW = Date.parse('2026-12-15T15:00:00Z'); // 10:00 EST
const STATE_ROLE_IDS = {
  player: '555555555555550001',
  alive: '555555555555550002',
  dead: '555555555555550003',
};

function makeIo(opts = {}) {
  const calls = { pins: [], sends: [], cleared: 0 };
  let seq = 0;
  let roleMessageId = null;
  let rolePostsSeen = 0;
  return {
    calls,
    async assignRole() {},
    async removeRole() {},
    async assignRolesBulk() {},
    async stateRoleIds() { return STATE_ROLE_IDS; },
    async createChannel({ name }) { return 'ch-' + name; },
    async createSecretThread({ name }) { return 'th-' + name; },
    async deleteChannel() { return true; },
    async openVillage() { return true; },
    async grantChannel() {},
    async grantChannelBulk() {},
    async revokeChannel() {},
    async setSilence() {},
    async setSilenceBulk() {},
    async send(target, payload) {
      const content = payload.content ?? '';
      const isRolePost = content.startsWith('**Roles in this game**');
      if (isRolePost && opts.sendFailRole) throw new Error('send boom');
      if (isRolePost) {
        rolePostsSeen += 1;
        if (opts.sendFailRoleN != null && rolePostsSeen === opts.sendFailRoleN) throw new Error('send boom');
      }
      seq += 1;
      const id = `msg-${seq}`;
      if (isRolePost && roleMessageId == null) roleMessageId = id;
      calls.sends.push({ id, target, content, payload });
      return id;
    },
    async editMessage() {},
    async dm() { return true; },
    async pinMessage(channel, messageId, pinned) {
      if (opts.pinFailRole && messageId === roleMessageId) throw new Error('pin boom');
      calls.pins.push({ channel, messageId, pinned });
      return true;
    },
    async clearPins() { calls.cleared += 1; return 0; },
  };
}

function harness(io) {
  const store = openDb(':memory:');
  const warnings = [];
  const manager = new GameManager({
    store,
    io,
    clock: () => DAY_NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn: (m) => warnings.push(String(m)), info() {}, error() {} },
  });
  return { store, manager, warnings };
}

async function startWith({ roles = null, io: ioOpts = {} } = {}) {
  const io = makeIo(ioOpts);
  const h = harness(io);
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  const count = roles ? roles.length : 12;
  for (let i = 2; i <= count; i += 1) {
    h.store.addPlayer('guild:' + GUILD, 'u' + i, null);
  }
  const overrides = roles ? { roles } : {};
  const res = await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides });
  assert.equal(res.ok, true, res.content);
  return { io, res, ...h, runOf: () => h.store.getGame('guild:' + GUILD).settings.run };
}

const rolePostSends = (io) => io.calls.sends.filter(
  (s) => s.target === 'village-square' && s.content.startsWith('**Roles in this game**'),
);

describe('role-list-post: public pinned role composition per game', () => {
  it('posts once in village-square with display names, descriptions, duplicate counts, no player leaks', async () => {
    const roles = ['wolf', 'seer', 'doctor', 'villager', 'villager'];
    const { io, runOf } = await startWith({ roles });
    const posts = rolePostSends(io);
    assert.equal(posts.length, 1, 'exactly one role-composition post');
    const { id, content, payload } = posts[0];
    assert.equal(payload.allowedMentions?.parse?.length, 0, 'post never pings');
    assert.match(content, /\*\*Roles in this game\*\*/);
    for (const needle of ['- **Wolf** - ', '- **Seer** - ', '- **Doctor** - ', '- **Villager** x2 - ']) {
      assert.ok(content.includes(needle), `missing ${needle} in:\n${content}`);
    }
    assert.ok(content.includes('Each night the pack votes together'), 'Wolf description present');
    assert.ok(content.includes('learn Wolf or Not a Wolf'), 'Seer description present');
    assert.ok(content.includes('no night action'), 'Villager description present');
    assert.ok(content.indexOf('- **Wolf**') < content.indexOf('- **Doctor**'), 'wolf team listed before village');
    assert.ok(content.length <= 2000, 'under Discord message limit');
    for (const id of ['u1', 'u2', 'u3', 'u4', 'u5']) {
      assert.ok(!content.includes(id), `leaked player id ${id}`);
    }
    assert.ok(!/<@/.test(content), 'no player mentions');
    for (const roleId of Object.values(STATE_ROLE_IDS)) {
      assert.ok(!content.includes(roleId), `leaked Discord role id ${roleId}`);
    }
    const run = runOf();
    assert.equal(run.pinnedRolesId, id, 'role post held in its own pin slot');
    assert.ok(io.calls.pins.some((p) => p.pinned && p.messageId === id && p.channel === 'village-square'));
    assert.ok(run.pinnedStoryId && run.pinnedPollId, 'story and ballot pins remain');
    assert.equal(new Set([run.pinnedRolesId, run.pinnedStoryId, run.pinnedPollId]).size, 3);
  });

  it('renders autobalanced-compatible roles including apprentice mentor label and duplicate counts', async () => {
    const roles = [
      'wolf', 'alpha-wolf', 'nightmare-wolf', 'seer', 'detective',
      'doctor', 'apprentice:seer', 'mason', 'mason',
      'villager', 'villager', 'necromancer',
    ];
    const { io } = await startWith({ roles });
    const posts = rolePostSends(io);
    assert.equal(posts.length, 1);
    const content = posts[0].content;
    for (const needle of [
      '- **Wolf** - ',
      '- **Alpha Wolf** - ',
      '- **Apprentice (Seer)** - ',
      '- **Mason** x2 - ',
      '- **Villager** x2 - ',
    ]) {
      assert.ok(content.includes(needle), `missing ${needle} in:\n${content}`);
    }
    assert.ok(content.includes('instead of the pack maul, you can infect one living player'), 'Alpha Wolf description');
    assert.ok(content.includes('if your mentor dies for good, you take over their role'), 'Apprentice description');
    assert.ok(content.includes('share #mason-lodge'), 'Mason description');
    assert.ok(!content.includes('apprentice:seer'), 'raw internal role id not exposed');
    assert.ok(content.indexOf('- **Alpha Wolf**') < content.indexOf('- **Apprentice (Seer)**'));
    assert.ok(content.length <= 2000);
  });

  it('keeps the roles pin through the day and unpins it on game end/cancel', async () => {
    const roles = ['wolf', 'seer', 'doctor', 'villager', 'villager'];
    const { io, manager, runOf } = await startWith({ roles });
    const initial = runOf();
    const roleId = initial.pinnedRolesId;
    const storyId = initial.pinnedStoryId;
    const pollId = initial.pinnedPollId;
    assert.ok(roleId && storyId && pollId);

    await manager.resolveDay(GUILD);
    const afterDay = runOf();
    assert.equal(afterDay.pinnedRolesId, roleId, 'roles pin survives day close');
    assert.ok(!io.calls.pins.some((p) => p.messageId === roleId && p.pinned === false), 'roles pin not dropped at day close');
    assert.ok(io.calls.pins.some((p) => p.messageId === pollId && p.pinned === false), 'poll pin still unpinned');
    assert.ok(io.calls.pins.some((p) => p.messageId === storyId && p.pinned === false), 'old story pin replaced');
    assert.ok(afterDay.pinnedStoryId && afterDay.pinnedStoryId !== roleId, 'story pin unaffected by roles slot');

    await manager.cancel({ guildId: GUILD });
    assert.ok(
      io.calls.pins.some((p) => p.messageId === roleId && p.pinned === false && p.channel === 'village-square'),
      'roles post unpinned when the game ends',
    );
    const finalRoles = io.calls.sends.find((s) => s.content.startsWith('**Final roles**'));
    assert.ok(finalRoles);
    assert.equal(
      io.calls.pins.filter((p) => p.pinned).at(-1).messageId,
      finalRoles.id,
      'final roles reveal is still the pinned story',
    );
  });

  it('tolerates a role-list send failure without aborting start', async () => {
    const roles = ['wolf', 'seer', 'doctor', 'villager'];
    const { io, runOf, warnings } = await startWith({ roles, io: { sendFailRole: true } });
    const run = runOf();
    assert.ok(!run.pinnedRolesId, 'no role pin recorded when send failed');
    assert.ok(run.pinnedStoryId && run.pinnedPollId, 'start still pinned story and ballot');
    assert.ok(warnings.some((w) => /role list post failed/.test(w)));
  });

  it('tolerates a role-list pin failure without aborting start', async () => {
    const roles = ['wolf', 'seer', 'doctor', 'villager'];
    const { io, runOf, warnings } = await startWith({ roles, io: { pinFailRole: true } });
    const run = runOf();
    assert.equal(rolePostSends(io).length, 1, 'role post was still sent');
    assert.ok(!run.pinnedRolesId, 'failed pin leaves no stored role pin id');
    assert.ok(run.pinnedStoryId && run.pinnedPollId, 'story and ballot pins still succeeded');
    assert.ok(warnings.some((w) => /pin roles failed/.test(w)));
  });

  it('includes player-facing descriptions for the sample game roles', async () => {
    const roles = [
      'wolf', 'alpha-wolf', 'mason', 'mason', 'apprentice:seer',
      'seer', 'villager', 'villager', 'arsonist', 'tanner',
    ];
    const { io } = await startWith({ roles });
    const { content } = rolePostSends(io)[0];
    for (const needle of [
      'instead of the pack maul, you can infect one living player',
      'share #mason-lodge',
      'take over their role and win condition',
      'no night action',
      'if you die while they live, they die too.',
      'You win only if hanged on the Day after that rolled Night',
    ]) {
      assert.ok(content.includes(needle), `missing description "${needle}" in:\n${content}`);
    }
    assert.ok(!content.includes('apprentice:seer'), 'raw apprentice id not exposed');
    assert.ok(!content.includes('alpha-wolf'), 'raw alpha id not exposed');
    for (let i = 1; i <= roles.length; i += 1) {
      assert.ok(!content.includes(`u${i}`), `leaked player id u${i}`);
    }
    assert.ok(!/<@/.test(content), 'no mentions');
    for (const roleId of Object.values(STATE_ROLE_IDS)) {
      assert.ok(!content.includes(roleId), `leaked Discord role id ${roleId}`);
    }
    assert.ok(content.length <= 2000, 'sample game fits Discord cap');
  });

  it('covers every registry role with a description and renders in deterministic team order', () => {
    const { manager } = harness(makeIo());
    for (const [id, role] of Object.entries(ROLES)) {
      const content = manager._roleListPost([id]);
      assert.ok(
        content.includes(`- **${role.name}** - `),
        `missing described entry for ${id} in:\n${content}`,
      );
      assert.ok(!content.includes('Unknown role'), `${id} should not be unknown`);
      assert.ok(!content.includes('No description available'), `${id} lacks a description`);
    }
    const roles = ['tanner', 'villager', 'seer', 'wolf-cub', 'alpha-wolf', 'mason', 'doctor'];
    const a = manager._roleListPost(roles);
    const b = manager._roleListPost([...roles].reverse());
    assert.equal(a, b, 'ordering is deterministic regardless of input order');
    assert.ok(a.indexOf('**Wolf team**') < a.indexOf('**Village team**'));
    assert.ok(a.indexOf('**Village team**') < a.indexOf('**Neutral**'));
    assert.ok(a.indexOf('- **Alpha Wolf**') < a.indexOf('- **Wolf Cub**'), 'alphabetical within wolf team');
    assert.ok(a.indexOf('- **Doctor**') < a.indexOf('- **Mason**'), 'alphabetical within village team');
    assert.ok(a.indexOf('- **Mason**') < a.indexOf('- **Seer**'));
    assert.ok(a.indexOf('- **Seer**') < a.indexOf('- **Villager**'));
    assert.ok(a.trim().endsWith('**Neutral**') || a.includes('- **Insurance Fraudster** - '), 'tanner displays as Insurance Fraudster');
  });

  it('handles unknown roles safely without leaking raw ids', () => {
    const { manager } = harness(makeIo());
    const content = manager._roleListPost(['not-a-real-role', '', null, '  ']);
    assert.match(content, /\*\*Roles in this game\*\*/);
    assert.ok(content.includes('- **Unknown role** - Unknown role.'), `safe unknown entry missing:\n${content}`);
    assert.ok(!content.includes('not-a-real-role'), 'raw unknown id leaked');
    assert.ok(content.length <= 2000);
    for (const line of content.split('\n').filter((l) => l.startsWith('- '))) {
      assert.match(line, /^- \*\*[^*]+\*\*( x\d+)?( - .+)?$/);
    }
    assert.equal(manager._roleListPost(null), '**Roles in this game**');
  });

  it('splits huge setups across messages: every role described exactly once, no sliced lines', () => {
    const { manager } = harness(makeIo());
    const huge = [...Object.keys(ROLES), ...Object.keys(ROLES)];
    const chunks = manager._roleListPosts(huge);
    assert.ok(chunks.length > 1, `huge setup splits into multiple messages (got ${chunks.length})`);
    assert.equal(chunks[0], manager._roleListPost(huge), 'single-post helper returns the first chunk unchanged');
    assert.ok(chunks[0].startsWith('**Roles in this game**\n'));
    for (const extra of chunks.slice(1)) {
      assert.ok(extra.startsWith('**Roles in this game** (continued)'), 'later chunks carry the continued header');
    }
    const joined = chunks.join('\n');
    for (const [id, role] of Object.entries(ROLES)) {
      if (id === 'apprentice') continue; // rendered as "Apprentice (Mentor)" only with a mentor
      const needle = `- **${role.name}**`;
      assert.equal(joined.split(needle).length - 1, 1, `role ${id} (${role.name}) appears exactly once across chunks`);
      assert.ok(joined.includes(detailedRoleDescription(id)), `description for ${id} (${role.name}) present in chunks`);
    }
    assert.ok(/- \*\*Traitor Wolf\*\*(?: x\d+)? - /.test(joined), 'Traitor Wolf keeps its description (photo bug case)');
    assert.ok(!/^- \*\*Traitor Wolf\*\*$/m.test(joined), 'Traitor Wolf is not left description-less');
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 1898, `chunk is ${chunk.length} chars (cap 1898 incl. adapter reminder reserve)`);
      assert.ok(chunk.length <= 2000, 'chunk under Discord cap');
      for (const line of chunk.split('\n')) {
        assert.match(
          line,
          /^(?:\*\*Roles in this game\*\*(?: \(continued\))?|\*\*[^*]+\*\*|- \*\*[^*]+\*\*(?: x\d+)?(?: - .+)?)$/,
          `invalid or sliced line: ${line}`,
        );
        if (line.startsWith('- **')) {
          assert.match(line, / - .+/, `every entry line carries a description: ${line}`);
        }
      }
      assert.ok(!chunk.endsWith('...'), 'no mid-word ellipsis truncation');
      assert.ok(!chunk.includes('\uFFFD'), 'no replacement chars');
    }
    assert.deepEqual(chunks, manager._roleListPosts([...huge].reverse()), 'chunking is deterministic regardless of input order');
    assert.deepEqual(chunks, manager._roleListPosts(huge), 'chunking is stable on repeat');
  });

  it('15-player-style setup includes Traitor Wolf with description across chunks', () => {
    const { manager } = harness(makeIo());
    const fifteen = [
      'wolf', 'wolf-cub', 'alpha-wolf', 'nightmare-wolf', 'silencer-wolf', 'white-werewolf',
      'seer', 'detective', 'doctor', 'witch', 'mason', 'apprentice:seer',
      'villager', 'villager', 'tanner',
    ];
    const chunks = manager._roleListPosts(fifteen);
    const joined = chunks.join('\n');
    for (const chunk of chunks) assert.ok(chunk.length <= 1898, `chunk ${chunk.length} <= 1898`);
    assert.ok(joined.includes('- **Traitor Wolf** - '), 'Traitor Wolf entry present with description');
    assert.ok(joined.includes(detailedRoleDescription('white-werewolf')), 'Traitor Wolf description present');
    assert.equal(joined.split('- **Traitor Wolf**').length - 1, 1, 'Traitor Wolf appears exactly once');
    for (const name of ['Silencer Wolf', 'Nightmare Wolf', 'Witch', 'Apprentice (Seer)', 'Insurance Fraudster']) {
      assert.equal(joined.split(`- **${name}**`).length - 1, 1, `${name} exactly once`);
    }
    assert.equal(joined.split('- **Villager**').length - 1, 1, 'Villager aggregated once');
    assert.ok(joined.includes('- **Villager** x2 - '), 'Villager x2 count kept');
    assert.ok(!joined.includes('white-werewolf'), 'internal role id not exposed');
    assert.ok(!joined.includes('apprentice:seer'), 'raw apprentice id not exposed');
  });

  it('posts multiple chunks in order to village-square and pins only the first', async () => {
    const roles = [
      'wolf', 'wolf-cub', 'alpha-wolf', 'nightmare-wolf', 'silencer-wolf', 'white-werewolf',
      'seer', 'detective', 'doctor', 'witch', 'mason', 'mason', 'apprentice:seer',
      'villager', 'tanner',
    ];
    const { io, runOf } = await startWith({ roles });
    const posts = rolePostSends(io);
    assert.ok(posts.length > 1, `expected multiple role-post messages, got ${posts.length}`);
    assert.ok(posts[0].content.startsWith('**Roles in this game**\n'));
    for (const extra of posts.slice(1)) {
      assert.ok(extra.content.startsWith('**Roles in this game** (continued)'), 'continued header on later chunks');
    }
    for (const p of posts) {
      assert.ok(p.content.length <= 1898);
      assert.equal(p.payload.allowedMentions?.parse?.length, 0, 'chunk never pings');
      assert.equal(p.target, 'village-square');
    }
    const { manager: m2 } = harness(makeIo());
    assert.deepEqual(posts.map((p) => p.content), m2._roleListPosts(roles), 'sent chunks match the chunked renderer in order');
    const run = runOf();
    assert.equal(run.pinnedRolesId, posts[0].id, 'first chunk held in roles pin slot');
    assert.ok(io.calls.pins.some((p) => p.pinned && p.messageId === posts[0].id && p.channel === 'village-square'));
    assert.ok(!io.calls.pins.some((p) => p.pinned && p.messageId === posts[1].id), 'later chunks are not pinned');
    const joined = posts.map((p) => p.content).join('\n');
    assert.ok(joined.includes('- **Traitor Wolf** - '), 'Traitor Wolf described in posted chunks');
  });

  it('tolerates a failure sending a later chunk without aborting start or losing the pin', async () => {
    const roles = [
      'wolf', 'wolf-cub', 'alpha-wolf', 'nightmare-wolf', 'silencer-wolf', 'white-werewolf',
      'seer', 'detective', 'doctor', 'witch', 'mason', 'mason', 'apprentice:seer',
      'villager', 'tanner',
    ];
    const { io, runOf, warnings } = await startWith({ roles, io: { sendFailRoleN: 2 } });
    const run = runOf();
    assert.ok(run.pinnedStoryId && run.pinnedPollId, 'start still pinned story and ballot');
    assert.equal(run.pinnedRolesId, rolePostSends(io)[0]?.id, 'first chunk still pinned despite later-chunk failure');
    assert.ok(warnings.some((w) => /role list post failed/.test(w)), 'later-chunk failure is warned');
  });

  it('handles empty, single and unknown role lists without losing entries', () => {
    const { manager } = harness(makeIo());
    assert.deepEqual(manager._roleListPosts(null), ['**Roles in this game**']);
    assert.deepEqual(manager._roleListPosts([]), ['**Roles in this game**']);
    assert.deepEqual(manager._roleListPosts(['', '  ', undefined]), ['**Roles in this game**']);
    assert.equal(manager._roleListPost(null), '**Roles in this game**');
    const single = manager._roleListPosts(['wolf']);
    assert.equal(single.length, 1);
    assert.ok(single[0].includes('- **Wolf** - '), 'single entry described');
    const unknown = manager._roleListPosts(['not-a-real-role']);
    assert.equal(unknown.length, 1);
    assert.ok(unknown[0].includes('- **Unknown role** - Unknown role.'), 'unknown entry described');
    assert.ok(!unknown[0].includes('not-a-real-role'), 'raw unknown id not leaked');
  });
});
