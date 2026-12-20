// tests/act.test.mjs — the collapsed `/act` ability surface.
//
// One generic `/act` command replaces the 17 per-role slash commands. The
// command is visible to every player, offers only the abilities the caller's
// current role can use right now (autocomplete + GameManager.abilitiesFor),
// and the router refuses unknown ability names before it reaches the manager.
// No network, no login, no real Discord objects.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager, ABILITIES } from '../src/runtime/game.js';
import { buildCommands } from '../src/runtime/commands.js';
import { COMMAND_ACCESS } from '../src/runtime/access.js';
import { createRouter } from '../src/runtime/router.js';

const GUILD = '111111111111111111';
// 2026-12-15 03:00 UTC = 22:00 ET on Dec 14: inside the night window, so a
// freshly started game is in phase `night` and the next transition is dawn.
const NOW = Date.parse('2026-12-15T03:00:00Z');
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

const ROLES5 = ['u1', 'u2', 'u3', 'u4', 'u5'];

async function startedGame(roleList) {
  const h = harness();
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: ROLES5[0], settings: {} });
  for (const p of ROLES5.slice(1)) await h.manager.join(GUILD, p);
  const res = await h.manager.start({
    guildId: GUILD,
    actorId: ROLES5[0],
    overrides: { roles: roleList },
  });
  assert.equal(res.ok, true, res.content);
  h.router = createRouter({ manager: h.manager, io: h.io });
  return h;
}

function userWithRole(store, roleId) {
  return store.getPlayers(`guild:${GUILD}`).find((p) => String(p.role).split(':')[0] === roleId)?.userId ?? null;
}

/** Minimal stand-in for a discord.js interaction: records every reply. */
function fakeInteraction({ commandName = 'act', strings = {}, users = {}, autocomplete = false } = {}) {
  const replies = [];
  const responded = [];
  const i = {
    guildId: GUILD,
    channelId: 'lobby-chan',
    user: { id: PLAYER.id },
    member: PLAYER,
    commandName,
    customId: null,
    values: [],
    deferred: false,
    replied: false,
    replies,
    responded,
    options: {
      getSubcommand: () => null,
      getString: (name) => (name in strings ? strings[name] : null),
      getUser: (name) => (name in users ? users[name] : null),
      getFocused: () => strings.__focused ?? '',
    },
    async deferReply() { i.deferred = true; },
    async editReply(body) { replies.push(body); i.replied = true; return body; },
    async reply(body) { replies.push(body); i.replied = true; return body; },
    async followUp(body) { replies.push(body); return body; },
    async update(body) { replies.push(body); return body; },
    async respond(choices) { responded.push(choices); return choices; },
    isChatInputCommand: () => !autocomplete,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isAutocomplete: () => autocomplete,
    isFromMessage: () => false,
  };
  return i;
}

const replyText = (i) => i.replies.map((r) => String(r?.content ?? '')).join('\n');
const EPHEMERAL = 64;

describe('/act command surface', () => {
  const built = buildCommands().map((c) => c.toJSON());
  const act = built.find((c) => c.name === 'act');

  it('is registered with an optional autocomplete ability option (bare /act opens the role panel)', () => {
    assert.ok(act, '/act must be a registered command');
    const ability = (act.options ?? []).find((o) => o.name === 'ability');
    assert.ok(ability, '/act needs an ability option');
    assert.equal(ability.type, 3, 'ability is a string option (left the enum open for autocomplete)');
    assert.equal(ability.required, false, 'ability is optional so bare /act opens the action panel');
    assert.equal(ability.autocomplete, true, 'ability is autocompleted from the caller\'s role');
  });

  it('only predict (approved exception) has its own slash command; all other abilities use /act', () => {
    const names = new Set(built.map((c) => c.name));
    // Exact 11-command surface: the 9 legacy commands plus /taunt and /predict.
    assert.deepEqual([...names].sort(), ['act', 'close', 'config', 'game', 'help', 'lastwords', 'myrole', 'phase', 'predict', 'rumor', 'taunt']);
    for (const ability of Object.keys(ABILITIES)) {
      if (ability === 'predict') {
        assert.ok(names.has(ability), '/predict is the one approved ability that is also a command');
      } else {
        assert.ok(!names.has(ability), `${ability} must be reached through /act, not its own command`);
      }
    }
    // /taunt is role-checked in GameManager.taunt, not an ABILITIES entry.
    assert.ok(!('taunt' in ABILITIES), 'taunt must not be an ABILITIES entry');
    assert.ok(names.has('taunt'), '/taunt must be registered');
  });

  it('is player-scoped and carries no default_member_permissions', () => {
    assert.equal(COMMAND_ACCESS.act, 'player');
    assert.equal(act.default_member_permissions, undefined);
  });
});

describe('GameManager.abilitiesFor', () => {
  it('a seer sees only inspect during the night', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'seer');
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'night');
    const names = h.manager.abilitiesFor(GUILD, seer).map((a) => a.name);
    assert.deepEqual(names, ['inspect']);
    assert.ok(h.manager.abilitiesFor(GUILD, seer).every((a) => a.description.length > 0));
  });

  it('a wolf sees maul', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const wolf = userWithRole(h.store, 'wolf');
    const names = h.manager.abilitiesFor(GUILD, wolf).map((a) => a.name);
    assert.deepEqual(names, ['maul']);
  });

  it('a plain villager sees nothing', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const villager = userWithRole(h.store, 'villager');
    assert.deepEqual(h.manager.abilitiesFor(GUILD, villager), []);
  });

  it('a dead player sees nothing', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'seer');
    assert.deepEqual(h.manager.abilitiesFor(GUILD, seer).map((a) => a.name), ['inspect']);
    h.store.setAlive(`guild:${GUILD}`, seer, false);
    assert.deepEqual(h.manager.abilitiesFor(GUILD, seer), []);
  });

  it('returns [] in the lobby and when no game exists', async () => {
    const h = harness();
    await h.manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: 'u1', settings: {} });
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'lobby');
    assert.deepEqual(h.manager.abilitiesFor(GUILD, 'u1'), []);
    const fresh = harness();
    assert.deepEqual(fresh.manager.abilitiesFor(GUILD, 'u1'), []);
  });

  it('day phase hides night-only abilities and shows eclipse for a shadow wolf', async () => {
    const h = await startedGame(['wolf', 'shadow-wolf', 'doctor', 'villager', 'villager']);
    const wolf = userWithRole(h.store, 'wolf');
    const shadow = userWithRole(h.store, 'shadow-wolf');
    const forced = await h.manager.forcePhase({ guildId: GUILD, phase: 'day' });
    assert.equal(forced.ok, true, forced.content);
    assert.equal(h.store.getGame(`guild:${GUILD}`).phase, 'day');
    const shadowNames = h.manager.abilitiesFor(GUILD, shadow).map((a) => a.name);
    assert.ok(shadowNames.includes('eclipse'), 'shadow wolf can eclipse by day');
    assert.ok(!shadowNames.includes('maul'), 'day hides night-only maul');
    const wolfNames = h.manager.abilitiesFor(GUILD, wolf).map((a) => a.name);
    assert.ok(!wolfNames.includes('maul'), 'the pack vote is night-only');
  });

  it('an arsonist sees douse in day phase (allowDay)', async () => {
    const h = await startedGame(['wolf', 'arsonist', 'doctor', 'villager', 'villager']);
    const arsonist = userWithRole(h.store, 'arsonist');
    const forced = await h.manager.forcePhase({ guildId: GUILD, phase: 'day' });
    assert.equal(forced.ok, true, forced.content);
    const names = h.manager.abilitiesFor(GUILD, arsonist).map((a) => a.name);
    assert.ok(names.includes('douse'), 'douse is allowed by day');
  });
});

describe('/act router dispatch', () => {
  function fakeManager() {
    const calls = [];
    const manager = {
      calls,
      _player: () => ({ id: PLAYER.id, alive: true }),
      _game: () => null,
      abilitiesFor: () => [],
      async submit(args) { calls.push({ fn: 'submit', args }); return { ok: true, content: 'Submitted.' }; },
      async eclipse(args) { calls.push({ fn: 'eclipse', args }); return { ok: true, content: 'Eclipse armed.' }; },
    };
    const router = createRouter({ manager, io: {}, log: { warn() {}, info() {}, error() {} } });
    return { manager, router };
  }

  it('a seer\'s /act ability:inspect target:<user> reaches manager.submit with the right ability and target', async () => {
    const { manager, router } = fakeManager();
    const i = fakeInteraction({ strings: { ability: 'inspect' }, users: { target: { id: 'u2' } } });
    await router.handle(i);
    assert.equal(manager.calls.length, 1);
    const { fn, args } = manager.calls[0];
    assert.equal(fn, 'submit');
    assert.equal(args.guildId, GUILD);
    assert.equal(args.actorId, PLAYER.id);
    assert.equal(args.ability, 'inspect');
    assert.deepEqual(args.targets, ['u2']);
    assert.match(replyText(i), /Submitted\./);
  });

  it('/act ability:bogus is refused ephemerally in plain English', async () => {
    const { manager, router } = fakeManager();
    const i = fakeInteraction({ strings: { ability: 'bogus' } });
    i.deferReply = undefined; // prove the immediate refusal carries the ephemeral flag
    await router.handle(i);
    assert.equal(manager.calls.length, 0, 'unknown ability must not reach the manager');
    assert.match(replyText(i), /no such action as "bogus"/i);
    assert.doesNotMatch(replyText(i), /Unknown ability/);
    const sent = i.replies.at(-1);
    assert.equal(sent?.flags & EPHEMERAL, EPHEMERAL, 'refusal is ephemeral');
  });

  it('/act ability:eclipse calls manager.eclipse', async () => {
    const { manager, router } = fakeManager();
    const i = fakeInteraction({ strings: { ability: 'eclipse' } });
    await router.handle(i);
    assert.equal(manager.calls.length, 1);
    assert.equal(manager.calls[0].fn, 'eclipse');
    assert.deepEqual(manager.calls[0].args, { guildId: GUILD, actorId: PLAYER.id });
    assert.match(replyText(i), /Eclipse armed\./);
  });

  it('/act ability:witch mode:curse target:<user> passes mode through to submit', async () => {
    const { manager, router } = fakeManager();
    const i = fakeInteraction({ strings: { ability: 'witch', mode: 'curse' }, users: { target: { id: 'u3' } } });
    await router.handle(i);
    assert.equal(manager.calls.length, 1);
    const { fn, args } = manager.calls[0];
    assert.equal(fn, 'submit');
    assert.equal(args.ability, 'witch');
    assert.equal(args.mode, 'curse');
    assert.deepEqual(args.targets, ['u3']);
  });
});

describe('/act autocomplete', () => {
  it('offers a seer only inspect', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'seer');
    const i = fakeInteraction({ autocomplete: true, strings: { __focused: '' } });
    i.user = { id: seer };
    await h.router.handle(i);
    assert.equal(i.responded.length, 1);
    const choices = i.responded[0];
    assert.deepEqual(choices.map((c) => c.value), ['inspect']);
    assert.match(choices[0].name, /inspect/);
  });

  it('offers nothing to a non-player', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const i = fakeInteraction({ autocomplete: true, strings: { __focused: '' } });
    i.user = { id: 'stranger' };
    await h.router.handle(i);
    assert.deepEqual(i.responded, [[]]);
  });
});

function componentJson(reply) {
  return (reply.components ?? []).map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
}
function allSelects(reply) {
  return componentJson(reply).flatMap((row) => row.components ?? []).filter((c) => c.type === 3);
}
function allButtons(reply) {
  return componentJson(reply).flatMap((row) => row.components ?? []).filter((c) => c.type === 2);
}

describe('/act opens the tailored action panel', () => {
  it('bare /act opens the Doctor target menu (no submission yet)', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = userWithRole(h.store, 'doctor');
    const i = fakeInteraction({ strings: {} });
    i.user = { id: doctor };
    await h.router.handle(i);
    assert.equal(i.replies.length, 1, 'exactly one ephemeral panel');
    assert.match(replyText(i), /Action panel — Doctor/);
    const selects = allSelects(i.replies[0]);
    assert.equal(selects.length, 1);
    assert.equal(selects[0].custom_id, 'act:heal');
    const othersAlive = h.store.getPlayers(`guild:${GUILD}`).filter((p) => p.alive && p.userId !== doctor);
    assert.equal(selects[0].options.length, othersAlive.length, 'caller is excluded from their own target menu');
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'heal', doctor), null, 'opening the panel submits nothing');
  });

  it('/act ability:<name> with no target opens that ability\'s panel instead of submitting', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'seer');
    const i = fakeInteraction({ strings: { ability: 'inspect' } });
    i.user = { id: seer };
    await h.router.handle(i);
    assert.equal(i.replies.length, 1);
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:inspect');
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'inspect', seer), null);
  });

  it('a pack special role gets switch buttons for its other power (alpha wolf: infect + maul)', async () => {
    const h = await startedGame(['alpha-wolf', 'doctor', 'seer', 'villager', 'villager']);
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const i = fakeInteraction({ strings: {} });
    i.user = { id: alpha };
    await h.router.handle(i);
    assert.match(replyText(i), /Action panel — Alpha Wolf/);
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:infect');
    const ids = allButtons(i.replies[0]).map((b) => b.custom_id);
    assert.ok(ids.includes('act:maul'), `expected pack maul switch button, got ${ids.join(',')}`);
  });

  it('wolf-cub bonus maul offers a two-value target menu when cubBonusArmed is set', async () => {
    const h = await startedGame(['wolf-cub', 'doctor', 'seer', 'villager', 'villager']);
    h.store.updateSettings(`guild:${GUILD}`, { flags: { cubBonusArmed: true } });
    const cub = userWithRole(h.store, 'wolf-cub');
    const i = fakeInteraction({ strings: { ability: 'maul' } });
    i.user = { id: cub };
    await h.router.handle(i);
    const sel = allSelects(i.replies[0])[0];
    assert.equal(sel.custom_id, 'act:maul');
    assert.equal(sel.min_values, 1);
    assert.equal(sel.max_values, 2);
    assert.match(replyText(i), /up to \*\*2 targets\*\*/);
  });

  it('passive role gets the passive panel with no components', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const villager = userWithRole(h.store, 'villager');
    const i = fakeInteraction({ strings: {} });
    i.user = { id: villager };
    await h.router.handle(i);
    assert.match(replyText(i), /passive/i);
    assert.equal(componentJson(i.replies[0]).length, 0);
  });

  it('Traitor Wolf panel: Night 1 offers maul only; from Night 2 betray is offered (optional, once per game)', async () => {
    const h = await startedGame(['white-werewolf', 'wolf', 'doctor', 'seer', 'villager']);
    const ww = userWithRole(h.store, 'white-werewolf');
    h.manager._patchRun(GUILD, { night: 1 });
    const n1 = fakeInteraction({ strings: {} });
    n1.user = { id: ww };
    await h.router.handle(n1);
    assert.equal(allSelects(n1.replies[0])[0].custom_id, 'act:maul', 'Night 1: betray is not offered');
    assert.ok(!allButtons(n1.replies[0]).some((b) => b.custom_id === 'act:betray'));

    h.manager._patchRun(GUILD, { night: 2 });
    const n2 = fakeInteraction({ strings: {} });
    n2.user = { id: ww };
    await h.router.handle(n2);
    assert.match(replyText(n2), /Traitor Wolf/);
    assert.ok(/betray/i.test(replyText(n2)), 'Night 2: betray is offered');
    assert.match(replyText(n2), /from Night 2|once per game/i, 'panel states the Night-2 start / once-per-game limit');
    assert.doesNotMatch(replyText(n2), /every third night/i, 'no every-third-night cadence');
    const ids = allButtons(n2.replies[0]).map((b) => b.custom_id);
    assert.ok(ids.includes('act:maul'), 'maul stays available as a switch button');

    h.manager._patchRun(GUILD, { night: 4 });
    const n4 = fakeInteraction({ strings: {} });
    n4.user = { id: ww };
    await h.router.handle(n4);
    assert.ok(/betray/i.test(replyText(n4)), 'Night 4: betray is still offered (any night from Night 2)');
    assert.doesNotMatch(replyText(n4), /every third night/i);
  });

  it('refuses dead players, non-players, lobby and missing game with the submit() wording', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = userWithRole(h.store, 'doctor');
    h.store.setAlive(`guild:${GUILD}`, doctor, false);
    const dead = fakeInteraction({ strings: {} });
    dead.user = { id: doctor };
    await h.router.handle(dead);
    assert.match(replyText(dead), /dead may not act/i);

    const stranger = fakeInteraction({ strings: {} });
    stranger.user = { id: 'stranger' };
    await h.router.handle(stranger);
    assert.match(replyText(stranger), /not in this game/i);

    const empty = harness();
    empty.router = createRouter({ manager: empty.manager, io: empty.io, log: { warn() {}, info() {}, error() {} } });
    const noGame = fakeInteraction({ strings: {} });
    noGame.user = { id: 'u1' };
    await empty.router.handle(noGame);
    assert.match(replyText(noGame), /not in this game|No game here yet/i);
  });

  it('out-of-phase ability named on /act gets the phase message, not a broken panel', async () => {
    const h = await startedGame(['wolf', 'shadow-wolf', 'doctor', 'villager', 'villager']);
    const shadow = userWithRole(h.store, 'shadow-wolf');
    const i = fakeInteraction({ strings: { ability: 'eclipse' } });
    i.user = { id: shadow };
    await h.router.handle(i);
    assert.match(replyText(i), /eclipse can only be called by daylight/i);
    assert.equal(i.replies.length, 1);
  });

  it('another role\'s ability named on /act is refused without components', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'seer');
    const i = fakeInteraction({ strings: { ability: 'heal' } });
    i.user = { id: seer };
    await h.router.handle(i);
    assert.match(replyText(i), /belongs to another role/i);
    assert.equal(componentJson(i.replies[0]).length, 0);
  });
});


function componentInteraction({ customId, values = [], userId, type = 'button' }) {
  const i = fakeInteraction({ strings: {} });
  i.user = { id: userId };
  i.member = { id: userId, permissions: { has: () => false } };
  i.customId = customId;
  i.values = values;
  i.commandName = null;
  i.isChatInputCommand = () => false;
  i.isButton = () => type === 'button';
  i.isStringSelectMenu = () => type === 'select';
  i.isFromMessage = () => true;
  i.updates = 0;
  i.update = async (body) => { i.updates += 1; i.replies.push(body); return body; };
  return i;
}

describe('/act action-panel review fixes', () => {
  it('actgo:eclipse runs the real eclipse and doubles wolf ballot weights', async () => {
    const h = await startedGame(['shadow-wolf', 'wolf', 'seer', 'doctor', 'villager']);
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const shadow = userWithRole(h.store, 'shadow-wolf');
    const wolf = userWithRole(h.store, 'wolf');
    const btn = componentInteraction({ customId: 'actgo:eclipse', userId: shadow });
    await h.router.handle(btn);
    const run = h.store.getGame(`guild:${GUILD}`).settings.run;
    assert.equal(run.eclipseActive, true, 'the button must invoke eclipse');
    assert.equal(run.pollWeights?.[wolf], 2, 'every living wolf counts double');
    assert.equal(run.pollWeights?.[shadow], 2, 'the shadow wolf also counts double');
    assert.match(replyText(btn), /Eclipse invoked/i);
  });

  it('component handlers refuse dead, ended, lobby and missing-game states before defer/update', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = userWithRole(h.store, 'doctor');
    const other = userWithRole(h.store, 'villager');

    h.store.setAlive(`guild:${GUILD}`, doctor, false);
    const dead = componentInteraction({ customId: 'act:heal', values: [other], userId: doctor, type: 'select' });
    await h.router.handle(dead);
    assert.match(replyText(dead), /dead may not act/i);
    assert.equal(dead.deferred, false);
    assert.equal(dead.updates, 0);

    h.store.setAlive(`guild:${GUILD}`, doctor, true);
    h.store.markPhase(`guild:${GUILD}`, 'ended');
    const ended = componentInteraction({ customId: 'act:heal', values: [other], userId: doctor, type: 'select' });
    await h.router.handle(ended);
    assert.match(replyText(ended), /game is over/i);
    assert.equal(ended.deferred, false);
    assert.equal(ended.updates, 0);

    h.store.markPhase(`guild:${GUILD}`, 'lobby');
    const lobby = componentInteraction({ customId: 'act:heal', values: [other], userId: doctor, type: 'select' });
    await h.router.handle(lobby);
    assert.match(replyText(lobby), /not started yet/i);
    assert.equal(lobby.deferred, false);
    assert.equal(lobby.updates, 0);

    const empty = harness();
    empty.router = createRouter({ manager: empty.manager, io: empty.io, log: { warn() {}, info() {}, error() {} } });
    const gone = componentInteraction({ customId: 'act:heal', values: ['u2'], userId: 'u1', type: 'select' });
    await empty.router.handle(gone);
    assert.match(replyText(gone), /No game here yet|not in this game/i);
    assert.equal(gone.deferred, false);
    assert.equal(gone.updates, 0);
  });

  it('abilityRefusal and abilitiesFor hide cooldown and exhausted powers, but allow same-night replacement', async () => {
    const h = await startedGame(['nightmare-wolf', 'forger-wolf', 'seer', 'doctor', 'villager']);
    const nm = userWithRole(h.store, 'nightmare-wolf');
    const forger = userWithRole(h.store, 'forger-wolf');
    const target = userWithRole(h.store, 'villager');
    h.manager._patchRun(GUILD, { night: 3 });
    h.manager._patchFlags(GUILD, {
      lastUse: { [`haunt:${nm}`]: 2 },
      counts: { [`forge:${forger}`]: 2 },
    });

    const cd = h.manager.abilityRefusal(GUILD, nm, 'haunt');
    assert.match(cd, /still spent.*once every 2 nights/i);
    assert.ok(!/\/act ability:/.test(cd), 'refusal is plain English, not raw command syntax');
    assert.ok(!h.manager.abilitiesFor(GUILD, nm).some((a) => a.name === 'haunt'), 'cooldown power is not offered');

    const spent = h.manager.abilityRefusal(GUILD, forger, 'forge');
    assert.match(spent, /has no uses left this game \(2 per game\)/);
    assert.doesNotMatch(spent, /\/act ability:/);
    assert.ok(!h.manager.abilitiesFor(GUILD, forger).some((a) => a.name === 'forge'), 'spent power is not offered');

    h.store.submitAction(`guild:${GUILD}`, 3, 'forge', forger, target, { targets: [target], text: 'Seer' });
    assert.equal(h.manager.abilityRefusal(GUILD, forger, 'forge'), null, 'pending same-night choice may be replaced');
    assert.ok(h.manager.abilitiesFor(GUILD, forger).some((a) => a.name === 'forge'), 'pending power stays offered');
  });

  it('forge refuses select/text-only/direct submits without consuming a charge', async () => {
    const h = await startedGame(['forger-wolf', 'wolf', 'seer', 'doctor', 'villager']);
    const forger = userWithRole(h.store, 'forger-wolf');
    const target = userWithRole(h.store, 'villager');

    const textOnly = fakeInteraction({ strings: { ability: 'forge', text: 'Seer' } });
    textOnly.user = { id: forger };
    await h.router.handle(textOnly);
    assert.equal(textOnly.replies.length, 1);
    assert.match(replyText(textOnly), /\/act ability:forge target:<player> text:<role name>/);
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.flags?.counts?.[`forge:${forger}`] ?? 0, 0);

    const sel = componentInteraction({ customId: 'act:forge', values: [target], userId: forger, type: 'select' });
    await h.router.handle(sel);
    assert.equal(sel.replies.length, 1);
    assert.match(replyText(sel), /\/act ability:forge target:<player> text:<role name>/);
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);
    assert.equal(sel.deferred, false);

    const direct = await h.manager.submit({ guildId: GUILD, actorId: forger, ability: 'forge', targets: [target], text: '   ' });
    assert.equal(direct.ok, false);
    assert.match(direct.content, /\/act ability:forge target:<player> text:<role name>/);
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.flags?.counts?.[`forge:${forger}`] ?? 0, 0);
  });

  it('collaborator maul parity: guard, autocomplete, submit and components all refuse', async () => {
    const h = await startedGame(['wolf', 'collaborator', 'seer', 'doctor', 'villager']);
    const collab = userWithRole(h.store, 'collaborator');
    const target = userWithRole(h.store, 'villager');

    assert.match(h.manager.abilityRefusal(GUILD, collab, 'maul'), /Only the wolf pack's killers may vote to maul/);
    assert.ok(!h.manager.abilitiesFor(GUILD, collab).some((a) => a.name === 'maul'));
    const direct = await h.manager.submit({ guildId: GUILD, actorId: collab, ability: 'maul', targets: [target] });
    assert.equal(direct.ok, false);
    assert.match(direct.content, /Only the wolf pack's killers/i);
    const sel = componentInteraction({ customId: 'act:maul', values: [target], userId: collab, type: 'select' });
    await h.router.handle(sel);
    assert.equal(sel.replies.length, 1);
    assert.match(replyText(sel), /That action is not yours\./);
    assert.equal(sel.deferred, false);
  });

  it('witch mode-only opens the panel in that mode without submitting', async () => {
    const h = await startedGame(['witch', 'wolf', 'seer', 'doctor', 'villager']);
    const witch = userWithRole(h.store, 'witch');
    const cmd = fakeInteraction({ strings: { ability: 'witch', mode: 'curse' } });
    cmd.user = { id: witch };
    await h.router.handle(cmd);
    assert.equal(cmd.replies.length, 1);
    const sel = allSelects(cmd.replies[0])[0];
    assert.ok(sel, 'mode-only /act opens the panel');
    assert.ok(sel.options.length > 0);
    assert.ok(sel.options.every((o) => String(o.value).startsWith('curse:')), 'selected mode reaches the panel');
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'witch', witch), null);
  });
});
