// tests/admin-phase.test.mjs — the admin forced day/night transition.
//
// Two layers are proven here, both of which used to be missing:
//   1. GameManager.forcePhase resolves the CURRENT phase now by delegating to
//      the same resolveDawn/resolveDay the scheduler fires, so every downstream
//      effect (resolver, ballot, win check, next-timer arming) still happens.
//   2. The router refuses /phase and the Schedule-tab force button to anyone
//      without Manage Server, and honours them for an admin.
// No network, no login, no real Discord objects.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';
import { buildMenuPayload } from '../src/runtime/menu.js';

const GUILD = '111111111111111111';
// 2026-12-15 03:00 UTC = 22:00 ET on Dec 14: inside the night window, so a
// freshly started game is in phase `night` with the next transition at dawn.
const NOW = Date.parse('2026-12-15T03:00:00Z');

const ADMIN = { id: 'admin-1', permissions: { has: (f) => f === 'ManageGuild' } };
const PLAYER = { id: 'player-1', permissions: { has: () => false } };

function fakeIo() {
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
  manager.apiKey = null; // narrator stays on the static tier: no network
  return { store, io, manager };
}

async function startedGame({ withAdmin = false } = {}) {
  const h = harness();
  const players = ['u1', 'u2', 'u3', 'u4', 'u5'];
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: players[0], settings: {} });
  for (const p of players.slice(1)) await h.manager.join(GUILD, p);
  const res = await h.manager.start({
    guildId: GUILD,
    actorId: players[0],
    overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'] },
  });
  assert.equal(res.ok, true, res.content);
  h.router = createRouter({ manager: h.manager, io: h.io });
  h.member = withAdmin ? ADMIN : PLAYER;
  return h;
}

/** Minimal stand-in for a discord.js interaction: records every reply. */
function interaction({ commandName = null, sub = null, customId = null, member }) {
  const replies = [];
  const i = {
    guildId: GUILD,
    channelId: 'lobby-chan',
    user: { id: member.id },
    member,
    commandName,
    customId,
    values: [],
    options: {
      getSubcommand: () => sub,
      getString: () => null,
      getUser: () => null,
      getFocused: () => '',
    },
    deferred: false,
    replied: false,
    replies,
    async deferReply() { i.deferred = true; },
    async editReply(body) { replies.push(body); i.replied = true; return body; },
    async reply(body) { replies.push(body); i.replied = true; return body; },
    async followUp(body) { replies.push(body); return body; },
    async update(body) { replies.push(body); return body; },
    async respond() {},
    isChatInputCommand: () => Boolean(commandName),
    isButton: () => Boolean(customId),
    isStringSelectMenu: () => false,
    isAutocomplete: () => false,
    isFromMessage: () => Boolean(customId),
  };
  return i;
}

const lastReply = (i) => String(i.replies.at(-1)?.content ?? '');

describe('admin forced phase: GameManager.forcePhase', () => {
  it('night -> day resolves the night now and arms the next night anchor', async () => {
    const h = await startedGame();
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'night');

    const res = await h.manager.forcePhase({ guildId: GUILD, phase: 'day' });
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /Forced \*\*day\*\*/);
    assert.match(res.content, /Next transition: \*\*night\*\*/, 'the answer names the next transition');

    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'day');
    const timer = h.store.getTimer(`guild:${GUILD}`);
    assert.equal(timer.nextPhase, 'night');
    assert.ok(Date.parse(timer.nextFireAtUTC) > NOW, 'the next transition must be in the future');
    // The dawn itself ran: the day ballot is open and the announcement posted.
    const ballot = h.io.calls.sends.filter((s) => s.target === 'village-square' && s.payload.buttons?.some((b) => b.customId.startsWith('vote:')));
    assert.equal(ballot.length, 1, 'forcing day must open the hanging poll');
  });

  it('day -> night closes the ballot now and arms the next dawn', async () => {
    const h = await startedGame();
    await h.manager.forcePhase({ guildId: GUILD, phase: 'day' });
    const night = await h.manager.forcePhase({ guildId: GUILD, phase: 'night' });

    assert.equal(night.ok, true, night.content);
    assert.match(night.content, /Forced \*\*night\*\*/);
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'night');
    assert.equal(h.store.getTimer(`guild:${GUILD}`).nextPhase, 'day');
    assert.ok(h.io.calls.sends.some((s) => /begins/i.test(String(s.payload.content ?? ''))), 'a night-start message must post');
  });

  it('refuses a lobby, an ended game, a no-op and an unknown phase', async () => {
    const lobby = harness();
    await lobby.manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
    const inLobby = await lobby.manager.forcePhase({ guildId: GUILD, phase: 'night' });
    assert.equal(inLobby.ok, false);
    assert.match(inLobby.content, /has not started/);
    assert.equal(lobby.store.getGame(`guild:${GUILD}`).phase, 'lobby', 'a refused force must not move the phase');

    const noGame = await harness().manager.forcePhase({ guildId: 'no-such-guild', phase: 'day' });
    assert.equal(noGame.ok, false);

    const h = await startedGame();
    const samePhase = await h.manager.forcePhase({ guildId: GUILD, phase: 'night' });
    assert.equal(samePhase.ok, false);
    assert.match(samePhase.content, /Already/);

    const bogus = await h.manager.forcePhase({ guildId: GUILD, phase: 'dusk' });
    assert.equal(bogus.ok, false);
    assert.match(bogus.content, /day.*night/);
  });

  it('a forced transition keeps the win check live', async () => {
    // Four players, the wolf alone against three: forcing night resolves a
    // deathless night, so the game must still be running with the tally.
    const h = harness();
    await h.manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
    for (const p of ['u2', 'u3', 'u4']) await h.manager.join(GUILD, p);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
    const res = await h.manager.forcePhase({ guildId: GUILD, phase: 'day' });
    assert.equal(res.ok, true, res.content);
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'day', 'no win condition was met, so the game continues');
  });
});

describe('admin forced phase: router gate', () => {
  it('/phase is refused for a non-admin and never moves the phase', async () => {
    const h = await startedGame({ withAdmin: false });
    const i = interaction({ commandName: 'phase', sub: 'day', member: PLAYER });
    await h.router.handle(i);
    assert.match(lastReply(i), /Manage Server/);
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'night', 'refused command must not resolve the night');
  });

  it('/phase day runs for an admin', async () => {
    const h = await startedGame({ withAdmin: true });
    const i = interaction({ commandName: 'phase', sub: 'day', member: ADMIN });
    await h.router.handle(i);
    assert.match(lastReply(i), /Forced \*\*day\*\*/);
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'day');
  });

  it('the Schedule-tab force button is admin-gated and flips the phase', async () => {
    const h = await startedGame({ withAdmin: true });
    const menu = buildMenuPayload({ ...h.store.getGame(`guild:${GUILD}`).settings, phase: 'night' }, 'Schedule');
    const button = menu.buttons.find((b) => b.customId.startsWith('force:'));
    assert.equal(button?.customId, 'force:day');

    const refused = interaction({ customId: button.customId, member: PLAYER, commandName: null });
    await h.router.handle(refused);
    assert.match(lastReply(refused), /Manage Server/);
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'night');

    const allowed = interaction({ customId: button.customId, member: ADMIN, commandName: null });
    await h.router.handle(allowed);
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'day', 'the admin click must resolve the night');
    // The tab is re-rendered, so the button now offers the other direction.
    assert.equal(allowed.replies.at(-1)?.components?.length > 0, true, 'the menu payload is re-sent');
  });
});
