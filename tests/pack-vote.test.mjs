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
  const calls = { sends: [], edits: [], dms: [] };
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
  const joins = ['u2', 'u3', 'u4', 'u5', 'u6', 'u7'].slice(0, Math.max(0, roles.length - 1));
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

  it('labels an infection and the cub-bonus double maul', async () => {
    const h = await game(['alpha-wolf', 'wolf-cub', 'seer', 'doctor', 'villager']);
    const alpha = h.withRole('alpha-wolf');
    const cub = h.withRole('wolf-cub');
    const victim = h.withRole('villager');
    const other = h.withRole('seer');

    // Alpha infection reads as an infection, not a maul.
    await h.manager.submit({ guildId: GUILD, actorId: alpha, ability: 'infect', targets: [victim] });
    assert.match(h.packEdits().at(-1).payload.content, /infects/);

    // Cub bonus: two targets in one pack vote.
    h.manager._patchFlags(GUILD, { cubBonusArmed: true });
    const res = await h.manager.submit({ guildId: GUILD, actorId: cub, ability: 'maul', targets: [victim, other] });
    assert.equal(res.ok, true, res.content);
    const edited = h.packEdits().at(-1).payload.content;
    assert.match(edited, /Player \d+ \+ Player \d+/, 'both victims are shown');
  });

  it('a fresh night starts a fresh pack message', async () => {
    // Six players, so the first maul does not hand the wolves parity and end the game.
    const h = await game(['wolf', 'wolf-cub', 'seer', 'doctor', 'villager', 'villager']);
    const wolf = h.withRole('wolf');
    const victim = h.withRole('villager');
    assert.equal(h.packVote().length, 1, 'night start posts the pack poll');
    const firstPackMessage = h.manager._run(h.manager._game(GUILD)).packMessageId;
    await h.manager.submit({ guildId: GUILD, actorId: wolf, ability: 'maul', targets: [victim] });
    assert.equal(h.packVote().length, 1, 'a vote edits the existing poll');
    assert.ok(firstPackMessage, 'the tally message id is stored');

    await h.manager.resolveDawn(GUILD);
    // The reset belongs to the night rollover (resolveDay), not to dawn: the
    // pack keeps looking at its last vote while the village deliberates.
    assert.equal(h.manager._run(h.manager._game(GUILD)).packMessageId, firstPackMessage, 'dawn keeps the tally');
    await h.manager.resolveDay(GUILD);
    const run = h.manager._run(h.manager._game(GUILD));
    assert.ok(run.packMessageId, 'the new night opens a fresh pack poll at night start');
    assert.notEqual(run.packMessageId, firstPackMessage, 'fresh message id for night 2');
    assert.equal(h.packVote().length, 2, 'night 2 posts its own message');
    assert.match(h.packVote().at(-1).payload.content, /Pack vote - Night 2/);

    const wolf2 = h.manager._players(GUILD).find((p) => p.alive && String(p.role).startsWith('wolf'));
    const target = h.manager._players(GUILD).find((p) => p.alive && p.userId !== wolf2.userId);
    await h.manager.submit({ guildId: GUILD, actorId: wolf2.userId, ability: 'maul', targets: [target.userId] });
    assert.equal(h.packVote().length, 2, 'a night-2 vote edits the fresh poll');
    assert.match(h.packEdits().at(-1).payload.content, /Pack vote - Night 2/);
  });
});
