// tests/pack-vote.test.mjs — the wolf pack has to SEE its own vote.
//
// Before this, /maul recorded a vote into the store and nothing in #wolf-den
// showed it: wolves had to ask each other who they picked. Every maul/infect
// submit now posts (then edits) one live tally in #wolf-den, listing each
// wolf's vote, the tally, and who has not voted yet.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function fakeIo() {
  const calls = { sends: [], edits: [], dms: [], pins: [] };
  let n = 0;
  return {
    calls,
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage(target, messageId, payload) { calls.edits.push({ target, messageId, payload }); },
    async pinMessage(channel, messageId, pinned) { calls.pins.push({ channel, messageId, pinned }); return true; },
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async setSilence() { return true; },
    async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a', dead: 'd', player: 'p' }; },
    async displayNames(ids) {
      return Object.fromEntries(ids.map((id) => [id, `Player ${String(id).replace(/^u/, '')}`]));
    },
  };
}

async function game(roles = ['wolf', 'wolf-cub', 'seer', 'doctor', 'villager']) {
  const joins = ['u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u9', 'u10'].slice(0, Math.max(0, roles.length - 1));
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
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of joins) await manager.join(GUILD, p);
  await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
  store.markPhase(`guild:${GUILD}`, 'night');
  const players = store.getPlayers(`guild:${GUILD}`);
  const withRole = (id) => players.find((p) => String(p.role).split(':')[0] === id)?.userId;
  const packVote = () => io.calls.sends.filter((s) => s.target === 'wolf-den' && /Pack vote - Night/.test(String(s.payload.content ?? '')));
  const packEdits = () => io.calls.edits.filter((e) => e.target === 'wolf-den' && /Pack vote - Night/.test(String(e.payload.content ?? '')));
  return { store, io, manager, withRole, packVote, packEdits };
}

describe('pack vote in #wolf-den', () => {
  it('posts the vote with names, the tally and who is missing', async () => {
    const h = await game();
    const wolf = h.withRole('wolf');
    const cub = h.withRole('wolf-cub');
    const victim = h.withRole('villager');

    const squareBefore = h.io.calls.sends.filter((s) => s.target === 'village-square').length;
    const res = await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    assert.equal(res.ok, true, res.content);

    const posts = h.packVote();
    assert.equal(posts.length, 1, 'exactly one pack message (opened at night start)');
    assert.match(posts[0].payload.content, /No vote yet/, 'night start opened the pack poll');
    // The private wolf-chat opening is told from the pack's perspective, not a
    // copy of the public village night post.
    const denLore = h.io.calls.sends.find((s) => s.target === 'wolf-den' && /Wolf den — Night 1/.test(String(s.payload.content ?? '')));
    assert.ok(denLore, 'wolf-den lore post was sent');
    assert.match(denLore.payload.content, /finds the pack gathered in the dark/, 'third-person wolf-den lore is distinct');
    const villageNight = h.io.calls.sends.find((s) => s.target === 'village-square' && /Night 1/.test(String(s.payload.content ?? '')));
    assert.ok(villageNight, 'public night post was sent');
    assert.doesNotMatch(villageNight.payload.content, /finds the pack gathered in the dark/);
    const edits = h.packEdits();
    assert.equal(edits.length, 1, 'the first vote edits the night-start pack message');
    const text = edits.at(-1).payload.content;
    assert.match(text, /Pack vote - Night 1/);
    assert.match(text, new RegExp(`Player ${wolf.slice(1)} -> Player ${victim.slice(1)}`));
    assert.match(text, /Tally:/);
    assert.match(text, new RegExp(`Waiting on: Player ${cub.slice(1)}`), 'silent wolves are named');
    assert.ok(!text.includes('<@'), 'the tally uses names, not raw mentions');

    // Nothing about the pack vote may reach the public square.
    assert.equal(h.io.calls.sends.filter((s) => s.target === 'village-square').length, squareBefore);
  });

  it('a second vote edits the same message instead of spamming a new one', async () => {
    const h = await game();
    const wolf = h.withRole('wolf');
    const cub = h.withRole('wolf-cub');
    const victim = h.withRole('villager');
    const other = h.withRole('seer');

    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    await h.manager.submit({ guildId: GUILD, actorId: cub, ability: 'maul', targets: [other] });
    const again = await h.manager.submit({ guildId: GUILD, actorId: cub, ability: 'maul', targets: [victim] });

    assert.equal(again.ok, true, again.content);
    assert.match(again.content, /replaced your earlier choice/);
    assert.equal(h.packVote().length, 1, 'still one pack message');
    const edits = h.packEdits();
    assert.equal(edits.length, 3, 'each vote after night start edits the message');
    const finalText = edits.at(-1).payload.content;
    assert.match(finalText, /Tally:\*\* Player \d+ 2/, 'two votes now stack on the victim');
    assert.ok(!/Waiting on/.test(finalText), 'nobody is silent any more');
  });

  it('Alpha infect shows a dedicated infection line, stays visible, and stays out of the maul tally', async () => {
    const h = await game(['alpha-wolf', 'wolf-cub', 'wolf', 'seer', 'doctor', 'villager']);
    const alpha = h.withRole('alpha-wolf');
    const cub = h.withRole('wolf-cub');
    const wolf = h.withRole('wolf');
    const victim = h.withRole('villager');
    const other = h.withRole('seer');

    // Alpha infection gets its own clear line (not a maul vote).
    await h.manager.submit({ guildId: GUILD, actorId: alpha, ability: 'infect', targets: [victim] });
    let text = h.packEdits().at(-1).payload.content;
    assert.match(text, /infection/i, 'dedicated Alpha infection line is shown in the pack vote');
    assert.ok(text.includes(victim) || /Player \d+/.test(text), 'infection target is shown');
    assert.doesNotMatch(text, /Tally:\*\*[^\n]*infect/i, 'infection is not counted as a maul vote');
    const infectTally = text.match(/Tally:\*\* ([^\n]*)/);
    assert.ok(!infectTally || !infectTally[1].includes(String(victim).replace('u', 'Player ')), 'maul tally does not include the infection target');

    // A maul vote afterwards: tally counts only the maul, infection line remains visible.
    await h.manager.submit({ guildId: GUILD, actorId: cub, ability: 'maul', targets: [other] });
    text = h.packEdits().at(-1).payload.content;
    assert.match(text, /infection/i, 'infection line remains visible after a maul vote');
    assert.match(text, /Tally:\*\* Player \d+ 1/, 'maul tally counts only the maul vote');

    // Wolf mauls the infection target too: tally = 1 maul; infection still separate.
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    text = h.packEdits().at(-1).payload.content;
    assert.match(text, /infection/i, 'infection line still visible');
    const tallyLine = (text.match(/Tally:\*\* ([^\n]*)/) || [])[1] ?? '';
    assert.ok(/Player \d+ 1/.test(tallyLine) && !/Player \d+ 2/.test(tallyLine), `maul tally excludes the infect: ${tallyLine}`);
  });

  it('labels the cub-bonus double maul', async () => {
    const h = await game(['alpha-wolf', 'wolf-cub', 'seer', 'doctor', 'villager']);
    const cub = h.withRole('wolf-cub');
    const victim = h.withRole('villager');
    const other = h.withRole('seer');
    h.manager._patchFlags(GUILD, { cubBonusArmed: true });
    const res = await h.manager.submit({ guildId: GUILD, actorId: cub, ability: 'maul', targets: [victim, other] });
    assert.equal(res.ok, true, res.content);
    const edited = h.packEdits().at(-1).payload.content;
    assert.match(edited, /Player \d+ \+ Player \d+/, 'both victims are shown');
  });

  it('night-start pack message carries the same kind of vote menu as the village ballot', async () => {
    const h = await game();
    const post = h.packVote()[0].payload;
    assert.ok(Array.isArray(post.buttons), 'small pack poll uses buttons');
    assert.ok(!post.select, 'no dropdown when all candidates fit as buttons');
    const kill = post.buttons.find((b) => b.customId === 'packvote:kill-no-one');
    assert.ok(kill, 'Kill no one is on the menu');
    assert.equal(kill.style, 'Success');
    assert.equal(kill.newRow, true);
    assert.ok(post.buttons.some((b) => b.customId?.startsWith('packvote:u')), 'player choices are buttons');
  });

  it('a large living roster gets a dropdown with Kill no one on its own green row', async () => {
    const roles = ['wolf', 'wolf-cub', 'seer', 'doctor', 'villager', 'villager', 'villager', 'villager', 'villager', 'villager'];
    const h = await game(roles);
    const post = h.packVote()[0].payload;
    assert.ok(post.select, 'dropdown for larger roster');
    assert.equal(post.select.customId, 'packvote');
    assert.match(post.select.placeholder, /maul/i);
    assert.equal(post.select.options.length, h.manager._alive(GUILD).length);
    assert.ok(post.select.options.every((o) => o.value && o.label));
    assert.deepEqual(post.buttons.map((b) => b.customId), ['packvote:kill-no-one']);
    assert.equal(post.buttons[0].style, 'Success');
    assert.equal(post.buttons[0].newRow, true);
  });

  it('a fresh night starts a fresh pack message', async () => {
    // Six players, so the first maul does not hand the wolves parity and end the game.
    const h = await game(['wolf', 'wolf-cub', 'seer', 'doctor', 'villager', 'villager']);
    const wolf = h.withRole('wolf');
    const victim = h.withRole('villager');
    assert.equal(h.packVote().length, 1, 'night start posts the pack poll');
    const firstPackMessage = h.manager._run(h.manager._game(GUILD)).packMessageId;
    assert.ok(h.io.calls.pins.some((x) => x.channel === 'wolf-den' && x.messageId === firstPackMessage && x.pinned === true), 'pack vote menu is pinned in wolf-den at night start');
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    assert.equal(h.packVote().length, 1, 'a vote edits the existing poll');
    assert.ok(firstPackMessage, 'the tally message id is stored');

    await h.manager.resolveDawn(GUILD);
    // The reset belongs to the night rollover (resolveDay), not to dawn: the
    // pack keeps looking at its last vote while the village deliberates — but
    // the ballot is unpinned when morning comes.
    assert.equal(h.manager._run(h.manager._game(GUILD)).packMessageId, firstPackMessage, 'dawn keeps the tally');
    assert.equal(h.manager._run(h.manager._game(GUILD)).pinnedPackId, null, 'dawn clears the pack pin slot');
    assert.ok(h.io.calls.pins.some((x) => x.channel === 'wolf-den' && x.messageId === firstPackMessage && x.pinned === false), 'dawn unpins the pack vote menu');
    await h.manager.resolveDay(GUILD);
    const run = h.manager._run(h.manager._game(GUILD));
    assert.ok(run.packMessageId, 'the new night opens a fresh pack poll at night start');
    assert.notEqual(run.packMessageId, firstPackMessage, 'fresh message id for night 2');
    assert.ok(h.io.calls.pins.some((x) => x.channel === 'wolf-den' && x.messageId === run.packMessageId && x.pinned === true), 'night 2 pack menu is pinned');
    assert.equal(h.packVote().length, 2, 'night 2 posts its own message');
    assert.match(h.packVote().at(-1).payload.content, /Pack vote - Night 2/);

    const wolf2 = h.manager._players(GUILD).find((p) => p.alive && String(p.role).startsWith('wolf'));
    const target = h.manager._players(GUILD).find((p) => p.alive && p.userId !== wolf2.userId);
    await h.manager.submit({ guildId: GUILD, actorId: wolf2.userId, ability: 'maul', targets: [target.userId] });
    assert.equal(h.packVote().length, 2, 'a night-2 vote edits the fresh poll');
    assert.match(h.packEdits().at(-1).payload.content, /Pack vote - Night 2/);
  });
});
