// tests/act.test.mjs — the GUI-only `/act` ability surface.
//
// `/act` has ZERO slash options: bare /act (and /myrole, which attaches the
// same panel) opens the role-tailored action panel, and every ability is
// submitted by clicking panel controls. Stale option-bearing payloads from
// old clients cannot submit anything — the router ignores typed
// ability/target/mode/text entirely. The Forger's forged-role name comes
// from a modal (`act:forge` select -> showModal `actforge:<targetId>` ->
// `manager.submit({ability:'forge', targets:[id], text})`).
// No network, no login, no real Discord objects.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager, ABILITIES } from '../src/runtime/game.js';
import { buildCommands } from '../src/runtime/commands.js';
import { COMMAND_ACCESS } from '../src/runtime/access.js';
import { ROLES } from '../src/engine/roles.js';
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
function fakeInteraction({
  commandName = 'act', strings = {}, users = {}, autocomplete = false,
  userId = PLAYER.id, modal = false, component = null, customId = null,
  values = [], fieldValues = null,
} = {}) {
  const replies = [];
  const responded = [];
  const shownModals = [];
  const i = {
    guildId: GUILD,
    channelId: 'lobby-chan',
    user: { id: userId },
    member: { id: userId, permissions: { has: () => false } },
    commandName,
    customId,
    values,
    deferred: false,
    replied: false,
    replies,
    responded,
    shownModals,
    fields: fieldValues ? { getTextInputValue: (id) => fieldValues[id] ?? '' } : undefined,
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
    async showModal(m) { shownModals.push(m); return m; },
    isChatInputCommand: () => !autocomplete && !modal && !component,
    isButton: () => component === 'button',
    isStringSelectMenu: () => component === 'select',
    isAutocomplete: () => autocomplete,
    isModalSubmit: () => modal,
    isFromMessage: () => Boolean(component),
  };
  return i;
}

const replyText = (i) => i.replies.map((r) => String(r?.content ?? '')).join('\n');
const EPHEMERAL = 64;

describe('/act command surface', () => {
  const built = buildCommands().map((c) => c.toJSON());
  const act = built.find((c) => c.name === 'act');

  it('/act has zero options and the exact panel description', () => {
    assert.ok(act, '/act must be a registered command');
    assert.deepEqual(act.options ?? [], [], '/act takes no slash options: the panel is the only input path');
    assert.equal(act.description, 'Open your role action panel');
  });

  it('registers exactly the 10 commands, with no predict/forge top-level commands', () => {
    const names = new Set(built.map((c) => c.name));
    assert.equal(names.size, 10);
    assert.deepEqual(
      [...names].sort(),
      ['act', 'close', 'config', 'game', 'help', 'lastwords', 'myrole', 'phase', 'rumor', 'taunt'],
    );
    assert.ok(!names.has('predict'), '/predict is gone: prediction is a panel ability');
    assert.ok(!names.has('forge'), '/forge is gone: forging is a panel ability behind a modal');
    assert.ok('forge' in ABILITIES, 'the forge ability itself still exists for the panel');
    assert.ok('predict' in ABILITIES, 'the predict ability itself still exists for the panel');
    for (const ability of Object.keys(ABILITIES)) {
      assert.ok(!names.has(ability), `${ability} must be reached through the panel, not its own command`);
    }
    // /taunt is role-checked in GameManager.taunt, not an ABILITIES entry.
    assert.ok(!('taunt' in ABILITIES));
    assert.ok(names.has('taunt'));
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

function componentJson(reply) {
  return (reply.components ?? []).map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
}
function allSelects(reply) {
  return componentJson(reply).flatMap((row) => row.components ?? []).filter((c) => c.type === 3);
}
function allButtons(reply) {
  return componentJson(reply).flatMap((row) => row.components ?? []).filter((c) => c.type === 2);
}

describe('/act router dispatch (GUI only)', () => {
  // A manager stub just rich enough for openActPanel/buildPanelFor: a living
  // seer in a night game with one other player to target.
  function fakeManager({ role = 'seer', abilities = [{ name: 'inspect' }] } = {}) {
    const calls = [];
    const manager = {
      calls,
      _player: () => ({ id: PLAYER.id, alive: true, role }),
      _game: () => ({ phase: 'night', settings: {} }),
      _players: () => [
        { userId: PLAYER.id, alive: true, role },
        { userId: 'u2', alive: true, role: 'wolf' },
      ],
      _run: () => ({ night: 1 }),
      abilitiesFor: () => abilities,
      async submit(args) { calls.push({ fn: 'submit', args }); return { ok: true, content: 'Submitted.' }; },
      async eclipse(args) { calls.push({ fn: 'eclipse', args }); return { ok: true, content: 'Eclipse armed.' }; },
    };
    const router = createRouter({ manager, io: {}, log: { warn() {}, info() {}, error() {} } });
    return { manager, router };
  }

  it('bare /act opens the panel and submits nothing', async () => {
    const { manager, router } = fakeManager();
    const i = fakeInteraction();
    await router.handle(i);
    assert.deepEqual(manager.calls, [], 'opening the panel must not reach submit/eclipse');
    assert.equal(i.replies.length, 1);
    assert.equal(i.deferred, true, 'panel ack is an ephemeral deferReply (handleCommand defers before dispatch)');
    assert.match(replyText(i), /Action panel — Seer/);
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:inspect');
    assert.deepEqual(allSelects(i.replies[0])[0].options.map((o) => o.value), ['u2'], 'caller excluded from own targets');
  });

  it('a stale option-bearing /act payload cannot submit an ability', async () => {
    const { manager, router } = fakeManager();
    const i = fakeInteraction({
      strings: { ability: 'inspect', mode: 'curse', text: 'Seer' },
      users: { target: { id: 'u2' }, player: { id: 'u2' } },
    });
    await router.handle(i);
    assert.deepEqual(manager.calls, [], 'typed ability/target/mode/text must be ignored');
    assert.match(replyText(i), /Action panel — Seer/, 'stale payload still just opens the panel');
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:inspect');
  });

  it('a stale bogus ability name in the payload is ignored, not dispatched', async () => {
    const { manager, router } = fakeManager();
    const i = fakeInteraction({ strings: { ability: 'bogus' } });
    await router.handle(i);
    assert.deepEqual(manager.calls, []);
    assert.match(replyText(i), /Action panel — Seer/);
    assert.doesNotMatch(replyText(i), /no such action/i);
  });

  it('a stale eclipse ability in the payload does not call manager.eclipse', async () => {
    const { manager, router } = fakeManager({ role: 'shadow-wolf', abilities: [{ name: 'maul' }] });
    const i = fakeInteraction({ strings: { ability: 'eclipse' } });
    await router.handle(i);
    assert.deepEqual(manager.calls, [], 'typed eclipse must not bypass the confirm button');
    assert.match(replyText(i), /Action panel — Shadow Wolf/);
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:maul', 'night panel is the caller\'s own maul');
  });
});

describe('/act autocomplete', () => {
  it('/act autocomplete always returns [] (no options exist to complete)', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    for (const userId of [userWithRole(h.store, 'seer'), userWithRole(h.store, 'wolf'), 'stranger']) {
      const i = fakeInteraction({ commandName: 'act', autocomplete: true, userId, strings: { __focused: 'ins' } });
      await h.router.handle(i);
      assert.deepEqual(i.responded, [[]], `/act autocomplete for ${userId} must be empty`);
    }
  });

  it('any non-help commandName gets [] from autocomplete', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    for (const commandName of ['game', 'taunt', 'rumor', 'myrole', 'phase']) {
      const i = fakeInteraction({ commandName, autocomplete: true, strings: { __focused: '' } });
      await h.router.handle(i);
      assert.deepEqual(i.responded, [[]], `${commandName} autocomplete must be empty`);
    }
  });

  it('/help autocomplete returns role ids filtered by the focused text', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const i = fakeInteraction({ commandName: 'help', autocomplete: true, strings: { __focused: 'see' } });
    await h.router.handle(i);
    assert.equal(i.responded.length, 1);
    const values = i.responded[0].map((c) => c.value);
    assert.ok(values.includes('seer'), 'seer matches "see"');
    assert.ok(values.includes('wolf-seer'), 'wolf-seer matches "see"');
    assert.ok(!values.includes('doctor'), 'doctor does not match "see"');
    for (const choice of i.responded[0]) {
      assert.ok(typeof choice.value === 'string' && choice.value.length > 0, 'choices carry role ids');
      assert.ok(choice.name.length > 0 && choice.name.length <= 100, 'choice names fit Discord limits');
      const expected = ROLES[choice.value]?.name ?? choice.value;
      assert.equal(choice.name, expected, 'choice label is the display role name, not the raw id');
    }
    assert.ok(i.responded[0].some((c) => c.value === 'seer' && c.name === 'Seer'));
    assert.ok(i.responded[0].some((c) => c.value === 'wolf-seer' && c.name === 'Wolf Seer (Bloodhound)'));
    const all = fakeInteraction({ commandName: 'help', autocomplete: true, strings: { __focused: '' } });
    await h.router.handle(all);
    assert.ok(all.responded[0].length > 0, 'empty focus lists roles');
    assert.ok(all.responded[0].length <= 25, 'Discord caps autocomplete at 25 choices');
    assert.ok(all.responded[0].some((c) => c.value === 'wolf'));
  });
});

describe('/act opens the tailored action panel', () => {
  it('bare /act opens the Doctor target menu (no submission yet)', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = userWithRole(h.store, 'doctor');
    const i = fakeInteraction({ userId: doctor });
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

  it('/myrole attaches the same panel /act opens', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = userWithRole(h.store, 'doctor');
    const act = fakeInteraction({ userId: doctor });
    await h.router.handle(act);
    const myrole = fakeInteraction({ commandName: 'myrole', userId: doctor });
    await h.router.handle(myrole);
    assert.match(replyText(myrole), /Doctor/, '/myrole still shows the role card');
    assert.equal(allSelects(myrole.replies[0])[0].custom_id, 'act:heal');
    assert.deepEqual(
      allSelects(myrole.replies[0])[0].options.map((o) => o.value),
      allSelects(act.replies[0])[0].options.map((o) => o.value),
      'both entry points offer the same targets',
    );
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'heal', doctor), null, 'neither entry point submits');
  });

  it('stale /act ability option is ignored: the caller still gets their own panel', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'seer');
    const i = fakeInteraction({ userId: seer, strings: { ability: 'inspect' }, users: { target: { id: 'u2' } } });
    await h.router.handle(i);
    assert.equal(i.replies.length, 1);
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:inspect');
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'inspect', seer), null, 'typed target must not submit');
  });

  it('a pack special role gets switch buttons for its other power (alpha wolf: infect + maul)', async () => {
    const h = await startedGame(['alpha-wolf', 'doctor', 'seer', 'villager', 'villager']);
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const i = fakeInteraction({ userId: alpha });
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
    const i = fakeInteraction({ userId: cub });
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
    const i = fakeInteraction({ userId: villager });
    await h.router.handle(i);
    assert.match(replyText(i), /passive/i);
    assert.equal(componentJson(i.replies[0]).length, 0);
  });

  it('Traitor Wolf panel: Night 1 offers maul only; from Night 2 betray is offered (optional, once per game)', async () => {
    const h = await startedGame(['white-werewolf', 'wolf', 'doctor', 'seer', 'villager']);
    const ww = userWithRole(h.store, 'white-werewolf');
    h.manager._patchRun(GUILD, { night: 1 });
    const n1 = fakeInteraction({ userId: ww });
    await h.router.handle(n1);
    assert.equal(allSelects(n1.replies[0])[0].custom_id, 'act:maul', 'Night 1: betray is not offered');
    assert.ok(!allButtons(n1.replies[0]).some((b) => b.custom_id === 'act:betray'));

    h.manager._patchRun(GUILD, { night: 2 });
    const n2 = fakeInteraction({ userId: ww });
    await h.router.handle(n2);
    assert.match(replyText(n2), /Traitor Wolf/);
    assert.ok(/betray/i.test(replyText(n2)), 'Night 2: betray is offered');
    assert.match(replyText(n2), /from Night 2|once per game/i, 'panel states the Night-2 start / once-per-game limit');
    assert.doesNotMatch(replyText(n2), /every third night/i, 'no every-third-night cadence');
    const ids = allButtons(n2.replies[0]).map((b) => b.custom_id);
    assert.ok(ids.includes('act:maul'), 'maul stays available as a switch button');

    h.manager._patchRun(GUILD, { night: 4 });
    const n4 = fakeInteraction({ userId: ww });
    await h.router.handle(n4);
    assert.ok(/betray/i.test(replyText(n4)), 'Night 4: betray is still offered (any night from Night 2)');
    assert.doesNotMatch(replyText(n4), /every third night/i);
  });

  it('refuses dead players, non-players, lobby and missing game with the submit() wording', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = userWithRole(h.store, 'doctor');
    h.store.setAlive(`guild:${GUILD}`, doctor, false);
    const dead = fakeInteraction({ userId: doctor });
    await h.router.handle(dead);
    assert.match(replyText(dead), /dead may not act/i);

    const stranger = fakeInteraction({ userId: 'stranger' });
    await h.router.handle(stranger);
    assert.match(replyText(stranger), /not in this game/i);

    const empty = harness();
    empty.router = createRouter({ manager: empty.manager, io: empty.io, log: { warn() {}, info() {}, error() {} } });
    const noGame = fakeInteraction({ userId: 'u1' });
    await empty.router.handle(noGame);
    assert.match(replyText(noGame), /not in this game|No game here yet/i);
  });

  it('a stale out-of-phase eclipse option opens the caller\'s own night panel instead', async () => {
    const h = await startedGame(['wolf', 'shadow-wolf', 'doctor', 'villager', 'villager']);
    const shadow = userWithRole(h.store, 'shadow-wolf');
    const i = fakeInteraction({ userId: shadow, strings: { ability: 'eclipse' } });
    await h.router.handle(i);
    assert.match(replyText(i), /Action panel — Shadow Wolf/);
    assert.match(replyText(i), /Phase: \*\*night\*\*/);
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:maul', 'eclipse is a day power; at night the panel offers maul');
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.run?.eclipseActive ?? false, false, 'typed eclipse must not fire');
  });

  it('a stale other-role ability option still opens the caller\'s own panel', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'seer');
    const i = fakeInteraction({ userId: seer, strings: { ability: 'heal' } });
    await h.router.handle(i);
    assert.match(replyText(i), /Action panel — Seer/);
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:inspect');
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'heal', seer), null);
  });

  it('the Forger panel offers the forge select and states the remaining charges', async () => {
    const h = await startedGame(['forger-wolf', 'wolf', 'seer', 'doctor', 'villager']);
    const forger = userWithRole(h.store, 'forger-wolf');
    const i = fakeInteraction({ userId: forger });
    await h.router.handle(i);
    assert.match(replyText(i), /Action panel — Forger Wolf/);
    assert.equal(allSelects(i.replies[0])[0].custom_id, 'act:forge');
    assert.match(replyText(i), /Charges: \*\*2 left\*\* \(0\/2 used\)/);
    assert.match(replyText(i), /enter the role they will appear as in the form that opens/);
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null, 'opening the panel submits nothing');
  });
});

function componentInteraction({ customId, values = [], userId, type = 'button' }) {
  return fakeInteraction({ commandName: null, component: type, customId, values, userId });
}

describe('/act action-panel components', () => {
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

  it('a Doctor heal select submits the target and shows a Change it confirmation', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = userWithRole(h.store, 'doctor');
    const target = userWithRole(h.store, 'villager');
    const sel = componentInteraction({ customId: 'act:heal', values: [target], userId: doctor, type: 'select' });
    await h.router.handle(sel);
    const action = h.store.getAction(`guild:${GUILD}`, 1, 'heal', doctor);
    assert.equal(action.targetId, target);
    assert.deepEqual(action.payload.targets, [target]);
    assert.match(replyText(sel), /guarding/i);
    assert.ok(allButtons(sel.replies[0]).some((b) => b.custom_id === 'act:heal'), 'confirmation offers Change it back to the panel');
  });

  it('pack kill-no-one: the maul panel\'s actgo:maul button records the kill-no-one vote', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const wolf = userWithRole(h.store, 'wolf');
    const panel = fakeInteraction({ userId: wolf });
    await h.router.handle(panel);
    const kno = allButtons(panel.replies[0]).find((b) => b.custom_id === 'actgo:maul');
    assert.ok(kno, 'maul panel must offer the Kill no one button');
    assert.equal(kno.label, 'Kill no one');
    assert.equal(allSelects(panel.replies[0])[0].custom_id, 'act:maul');

    const btn = componentInteraction({ customId: 'actgo:maul', userId: wolf });
    await h.router.handle(btn);
    const action = h.store.getAction(`guild:${GUILD}`, 1, 'maul', wolf);
    assert.equal(action.targetId, 'kill-no-one');
    assert.deepEqual(action.payload.targets, ['kill-no-one']);
    assert.match(replyText(btn), /Kill No One/);
    assert.ok(allButtons(btn.replies[0]).some((b) => b.custom_id === 'act:maul'), 'confirmation offers Change it');
  });

  it('actgo:trap arms the trap through the confirm button', async () => {
    const h = await startedGame(['trapper', 'wolf', 'seer', 'doctor', 'villager']);
    const trapper = userWithRole(h.store, 'trapper');
    const panel = fakeInteraction({ userId: trapper });
    await h.router.handle(panel);
    assert.ok(allButtons(panel.replies[0]).some((b) => b.custom_id === 'actgo:trap'));
    const btn = componentInteraction({ customId: 'actgo:trap', userId: trapper });
    await h.router.handle(btn);
    assert.match(replyText(btn), /trap is armed/i);
    assert.ok(h.store.getAction(`guild:${GUILD}`, 1, 'trap', trapper), 'confirm button submits the trap');
  });

  it('witch panel defaults to ward; the curse button re-renders curse-prefixed options', async () => {
    const h = await startedGame(['witch', 'wolf', 'seer', 'doctor', 'villager']);
    const witch = userWithRole(h.store, 'witch');
    const panel = fakeInteraction({ userId: witch });
    await h.router.handle(panel);
    const sel = allSelects(panel.replies[0])[0];
    assert.equal(sel.custom_id, 'act:witch');
    assert.equal(sel.placeholder, 'Target to ward');
    assert.ok(sel.options.length > 0);
    assert.ok(sel.options.every((o) => String(o.value).startsWith('ward:')), 'default mode is ward');
    const byId = Object.fromEntries(allButtons(panel.replies[0]).map((b) => [b.custom_id, b]));
    assert.equal(byId['actmode:witch:ward'].style, 3, 'ward button highlighted (Success) by default');
    assert.equal(byId['actmode:witch:curse'].style, 2, 'curse button secondary by default');
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'witch', witch), null);

    const curseBtn = componentInteraction({ customId: 'actmode:witch:curse', userId: witch });
    await h.router.handle(curseBtn);
    const sel2 = allSelects(curseBtn.replies[0])[0];
    assert.equal(sel2.placeholder, 'Target to curse');
    assert.ok(sel2.options.every((o) => String(o.value).startsWith('curse:')), 'curse mode reaches the panel');
    const byId2 = Object.fromEntries(allButtons(curseBtn.replies[0]).map((b) => [b.custom_id, b]));
    assert.equal(byId2['actmode:witch:curse'].style, 4, 'curse button highlighted (Danger) in curse mode');
    assert.equal(byId2['actmode:witch:ward'].style, 2);
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'witch', witch), null, 'switching mode submits nothing');
  });

  it('witch curse select submits with mode curse and spends the one charge', async () => {
    const h = await startedGame(['witch', 'wolf', 'seer', 'doctor', 'villager']);
    const witch = userWithRole(h.store, 'witch');
    const target = userWithRole(h.store, 'villager');
    const sel = componentInteraction({ customId: 'act:witch', values: [`curse:${target}`], userId: witch, type: 'select' });
    await h.router.handle(sel);
    const action = h.store.getAction(`guild:${GUILD}`, 1, 'witch', witch);
    assert.equal(action.targetId, target);
    assert.equal(action.payload.mode, 'curse');
    assert.deepEqual(action.payload.targets, [target]);
    assert.match(replyText(sel), /curse is cast/i);
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.flags?.counts?.[`witch:${witch}`], 1, 'the curse spends the charge');
  });

  it('witch ward select submits mode ward without spending the charge', async () => {
    const h = await startedGame(['witch', 'wolf', 'seer', 'doctor', 'villager']);
    const witch = userWithRole(h.store, 'witch');
    const target = userWithRole(h.store, 'villager');
    const sel = componentInteraction({ customId: 'act:witch', values: [`ward:${target}`], userId: witch, type: 'select' });
    await h.router.handle(sel);
    const action = h.store.getAction(`guild:${GUILD}`, 1, 'witch', witch);
    assert.equal(action.payload.mode, 'ward');
    assert.match(replyText(sel), /warded/i);
    // The charge gate is flags.witchUsed; a ward must not set it, and the
    // generic counts ledger must stay clean too.
    const flags = h.store.getGame(`guild:${GUILD}`).settings.flags;
    assert.ok(!flags?.witchUsed?.[String(witch)], 'a ward is free: witchUsed stays unset');
    assert.equal(flags?.counts?.[`witch:${witch}`] ?? 0, 0, 'a ward does not consume a ledger use');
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
    assert.equal(dead.replies.length, 1);

    h.store.setAlive(`guild:${GUILD}`, doctor, true);
    h.store.markPhase(`guild:${GUILD}`, 'ended');
    const ended = componentInteraction({ customId: 'act:heal', values: [other], userId: doctor, type: 'select' });
    await h.router.handle(ended);
    assert.match(replyText(ended), /game is over/i);
    assert.equal(ended.deferred, false);

    h.store.markPhase(`guild:${GUILD}`, 'lobby');
    const lobby = componentInteraction({ customId: 'act:heal', values: [other], userId: doctor, type: 'select' });
    await h.router.handle(lobby);
    assert.match(replyText(lobby), /not started yet/i);
    assert.equal(lobby.deferred, false);

    const empty = harness();
    empty.router = createRouter({ manager: empty.manager, io: empty.io, log: { warn() {}, info() {}, error() {} } });
    const gone = componentInteraction({ customId: 'act:heal', values: ['u2'], userId: 'u1', type: 'select' });
    await empty.router.handle(gone);
    assert.match(replyText(gone), /No game here yet|not in this game/i);
    assert.equal(gone.deferred, false);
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

  it('forge direct submit without text is refused in panel wording and consumes no charge', async () => {
    const h = await startedGame(['forger-wolf', 'wolf', 'seer', 'doctor', 'villager']);
    const forger = userWithRole(h.store, 'forger-wolf');
    const target = userWithRole(h.store, 'villager');
    const direct = await h.manager.submit({ guildId: GUILD, actorId: forger, ability: 'forge', targets: [target], text: '   ' });
    assert.equal(direct.ok, false);
    assert.match(direct.content, /Pick your forge target in the action panel, then enter the role they will appear as/);
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.flags?.counts?.[`forge:${forger}`] ?? 0, 0);
  });

  it('collaborator maul parity: guard, submit and components all refuse', async () => {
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
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'maul', collab), null);
  });
});

describe('Forger modal flow', () => {
  function fakeForgeManager({ role = 'forger-wolf' } = {}) {
    const calls = [];
    const manager = {
      calls,
      _player: () => ({ id: PLAYER.id, alive: true, role }),
      _game: () => ({ phase: 'night', settings: {} }),
      abilitiesFor: () => [{ name: 'forge' }],
      async submit(args) { calls.push(args); return { ok: true, content: 'Forged.' }; },
    };
    const router = createRouter({ manager, io: {}, log: { warn() {}, info() {}, error() {} } });
    return { manager, router };
  }

  it('selecting act:forge shows the modal and submits nothing yet', async () => {
    const { manager, router } = fakeForgeManager();
    const sel = fakeInteraction({
      commandName: null, component: 'select', customId: 'act:forge',
      values: ['u9'], modal: false,
    });
    await router.handle(sel);
    assert.deepEqual(manager.calls, [], 'picking a target must not submit before the role name exists');
    assert.equal(sel.replies.length, 0, 'a modal replaces the reply');
    assert.equal(sel.shownModals.length, 1, 'exactly one modal shown');
    const modal = sel.shownModals[0].toJSON();
    assert.equal(modal.custom_id, 'actforge:u9', 'modal id carries the chosen target');
    assert.equal(modal.title, 'Forger Wolf — forged role');
    const inputs = modal.components.flatMap((row) => row.components ?? []);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].custom_id, 'forgeRole');
    assert.equal(inputs[0].required, true, 'the forged role name is required');
    assert.equal(inputs[0].max_length, 100);
  });

  it('act:forge with no picked target refuses instead of opening a modal', async () => {
    const { manager, router } = fakeForgeManager();
    const sel = fakeInteraction({ commandName: null, component: 'select', customId: 'act:forge', values: [] });
    await router.handle(sel);
    assert.equal(sel.shownModals.length, 0);
    assert.deepEqual(manager.calls, []);
    assert.match(replyText(sel), /Pick a target first\./);
  });

  it('modal submit calls manager.submit with ability forge, the target id and the trimmed text', async () => {
    const { manager, router } = fakeForgeManager();
    const m = fakeInteraction({
      commandName: null, modal: true, customId: 'actforge:u9',
      fieldValues: { forgeRole: '  Seer  ' },
    });
    await router.handle(m);
    assert.equal(manager.calls.length, 1);
    assert.deepEqual(manager.calls[0], {
      guildId: GUILD, actorId: PLAYER.id, ability: 'forge', targets: ['u9'], text: 'Seer',
    });
    assert.match(replyText(m), /Forged\./);
    assert.equal(m.replies[0].flags & EPHEMERAL, EPHEMERAL, 'modal answer is ephemeral');
  });

  it('modal submit with empty or whitespace forgeRole is refused and submits nothing', async () => {
    for (const text of ['', '   ']) {
      const { manager, router } = fakeForgeManager();
      const m = fakeInteraction({
        commandName: null, modal: true, customId: 'actforge:u9', fieldValues: { forgeRole: text },
      });
      await router.handle(m);
      assert.deepEqual(manager.calls, [], `empty text ${JSON.stringify(text)} must not reach submit`);
      assert.match(replyText(m), /forged role cannot be empty/i);
    }
  });

  it('unknown or malformed modal ids are refused without submitting', async () => {
    for (const customId of ['actforge:', 'actforge', 'bogus:u9', 'forge:u9', '']) {
      const { manager, router } = fakeForgeManager();
      const m = fakeInteraction({
        commandName: null, modal: true, customId, fieldValues: { forgeRole: 'Seer' },
      });
      await router.handle(m);
      assert.deepEqual(manager.calls, [], `modal id ${JSON.stringify(customId)} must not reach submit`);
      assert.match(replyText(m), /no longer active/i);
    }
  });

  it('a modal submit from a non-Forger is refused as not their action', async () => {
    const { manager, router } = fakeForgeManager({ role: 'seer' });
    const m = fakeInteraction({
      commandName: null, modal: true, customId: 'actforge:u9', fieldValues: { forgeRole: 'Seer' },
    });
    await router.handle(m);
    assert.deepEqual(manager.calls, []);
    assert.match(replyText(m), /That action is not yours\./);
  });

  it('end to end: select -> modal -> stored forge action with one charge spent', async () => {
    const h = await startedGame(['forger-wolf', 'wolf', 'seer', 'doctor', 'villager']);
    const forger = userWithRole(h.store, 'forger-wolf');
    const target = userWithRole(h.store, 'villager');

    const sel = componentInteraction({ customId: 'act:forge', values: [target], userId: forger, type: 'select' });
    await h.router.handle(sel);
    assert.equal(sel.shownModals.length, 1);
    assert.equal(sel.shownModals[0].toJSON().custom_id, `actforge:${target}`);
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null, 'no charge before the modal submits');

    const m = fakeInteraction({
      commandName: null, modal: true, customId: `actforge:${target}`,
      userId: forger, fieldValues: { forgeRole: 'Seer' },
    });
    await h.router.handle(m);
    assert.match(replyText(m), /will be revealed as the role you wrote/i);
    const action = h.store.getAction(`guild:${GUILD}`, 1, 'forge', forger);
    assert.equal(action.targetId, target);
    assert.equal(action.payload.text, 'Seer');
    assert.deepEqual(action.payload.targets, [target]);
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.flags?.counts?.[`forge:${forger}`], 1, 'one forge charge spent');
  });

  it('end to end: empty modal text on the real manager stores nothing and spends no charge', async () => {
    const h = await startedGame(['forger-wolf', 'wolf', 'seer', 'doctor', 'villager']);
    const forger = userWithRole(h.store, 'forger-wolf');
    const target = userWithRole(h.store, 'villager');
    const m = fakeInteraction({
      commandName: null, modal: true, customId: `actforge:${target}`,
      userId: forger, fieldValues: { forgeRole: '   ' },
    });
    await h.router.handle(m);
    assert.match(replyText(m), /forged role cannot be empty/i);
    assert.equal(h.store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);
    assert.equal(h.store.getGame(`guild:${GUILD}`).settings.flags?.counts?.[`forge:${forger}`] ?? 0, 0);
  });
});
