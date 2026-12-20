// tests/action-panel.test.mjs — TASK U1: every role can pick its target by
// clicking components instead of typing /heal target:<player>.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager, ABILITIES } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';
import {
  ABILITY_PANEL,
  PANEL_KINDS,
  buildActionPanel,
  parseActionComponent,
  abilityForRole,
} from '../src/runtime/actionPanel.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z'); // 22:00 ET -> night phase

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
    async displayNames(ids) {
      return Object.fromEntries(ids.map((id) => [id, `Villager ${String(id).replace(/^u/, '')}`]));
    },
  };
}

async function startedGame(roles = ['wolf', 'seer', 'doctor', 'villager', 'villager'], playersOverride = null) {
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
  const players = playersOverride ?? ['u1', 'u2', 'u3', 'u4', 'u5'];
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  const res = await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
  assert.equal(res.ok, true, res.content);
  const router = createRouter({ manager, io });
  const listPlayers = () => store.getPlayers(`guild:${GUILD}`);
  const userWith = (roleId) => listPlayers().find((p) => String(p.role).split(':')[0] === roleId)?.userId;
  return { store, io, manager, router, listPlayers, userWith };
}

function interaction({ type = 'select', customId = null, values = [], userId, commandName = null }) {
  const replies = [];
  const member = { id: userId, permissions: { has: () => false } };
  const i = {
    guildId: GUILD,
    channelId: 'c',
    user: { id: userId },
    member,
    customId,
    values,
    commandName,
    deferred: false,
    replied: false,
    replies,
    options: {
      getSubcommand: () => null,
      getString: () => null,
      getUser: () => null,
      getFocused: () => '',
    },
    async deferReply() { i.deferred = true; },
    async editReply(body) { replies.push(body); i.replied = true; return body; },
    async reply(body) { replies.push(body); i.replied = true; return body; },
    async followUp(body) { replies.push(body); return body; },
    async update(body) { replies.push(body); return body; },
    async respond() {},
    isChatInputCommand: () => type === 'command',
    isButton: () => type === 'button',
    isStringSelectMenu: () => type === 'select',
    isAutocomplete: () => false,
    isFromMessage: () => type === 'button' || type === 'select',
  };
  return i;
}

function jsonRows(body) {
  return (body?.components ?? []).map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
}

function allComponentIds(body) {
  const ids = [];
  for (const row of jsonRows(body)) {
    for (const c of row.components ?? []) ids.push(c.custom_id ?? c.customId);
  }
  return ids;
}

function selectOptions(body) {
  for (const row of jsonRows(body)) {
    for (const c of row.components ?? []) {
      if (Array.isArray(c.options)) return c.options;
    }
  }
  return [];
}

describe('action panel shape table', () => {
  it('maps every ability in ABILITIES to exactly one panel kind', () => {
    assert.deepEqual(Object.keys(ABILITY_PANEL).sort(), Object.keys(ABILITIES).sort());
    for (const [ability, kind] of Object.entries(ABILITY_PANEL)) {
      assert.ok(PANEL_KINDS.includes(kind), `${ability} -> ${kind} is not a known kind`);
    }
    for (const kind of ['target', 'targets3', 'witch', 'confirm', 'none']) {
      assert.ok(PANEL_KINDS.includes(kind));
    }
    assert.equal(abilityForRole('villager'), null);
  });

  it('parses act:/actgo:/actmode: component ids', () => {
    assert.deepEqual(parseActionComponent('act:heal'), { ability: 'heal', mode: null });
    assert.deepEqual(parseActionComponent('actgo:trap'), { ability: 'trap', mode: null });
    assert.deepEqual(parseActionComponent('actmode:witch:curse'), { ability: 'witch', mode: 'curse' });
    assert.deepEqual(parseActionComponent('actmode:witch:ward'), { ability: 'witch', mode: 'ward' });
    assert.equal(parseActionComponent('actmode:witch:save'), null);
    assert.equal(parseActionComponent('actmode:witch:kill'), null);
    assert.equal(parseActionComponent('cfg:Schedule:x:on'), null);
  });

  it('parses actpage:/actadd:/actdone: component ids and rejects malformed page ids', () => {
    assert.deepEqual(parseActionComponent('actpage:investigate:-:1'), { ability: 'investigate', mode: null, page: 1 });
    assert.deepEqual(parseActionComponent('actpage:witch:curse:0'), { ability: 'witch', mode: 'curse', page: 0 });
    assert.deepEqual(parseActionComponent('actpage:witch:ward:2'), { ability: 'witch', mode: 'ward', page: 2 });
    assert.deepEqual(parseActionComponent('actpage:maul:-:12'), { ability: 'maul', mode: null, page: 12 });
    assert.deepEqual(parseActionComponent('actadd:investigate'), { ability: 'investigate', mode: null });
    assert.deepEqual(parseActionComponent('actadd:maul'), { ability: 'maul', mode: null });
    assert.deepEqual(parseActionComponent('actdone:maul'), { ability: 'maul', mode: null });
    // Malformed pages / modes are not panel components at all.
    assert.equal(parseActionComponent('actpage:investigate:-:-1'), null);
    assert.equal(parseActionComponent('actpage:investigate:-:xyz'), null);
    assert.equal(parseActionComponent('actpage:witch:save:1'), null);
    assert.equal(parseActionComponent('actpage:witch:kill:1'), null);
    assert.equal(parseActionComponent('actpage:investigate:1'), null);
    assert.equal(parseActionComponent('actadd:'), null);
    assert.equal(parseActionComponent('actdone:'), null);
    // The Forger modal id is routed by the router itself, not the panel parser.
    assert.equal(parseActionComponent('actforge:u2'), null);
    assert.equal(parseActionComponent('totally-bogus'), null);
    assert.equal(parseActionComponent(null), null);
  });

  it('paginates past 25 candidates: page size 25, pageCount, bounds and page customIds', () => {
    const players = Array.from({ length: 30 }, (_, i) => `u${i + 1}`);
    const names = Object.fromEntries(players.map((id) => [id, `Villager ${id.slice(1)}`]));

    const page0 = buildActionPanel({ roleId: 'doctor', ability: 'heal', players, names, phase: 'night', page: 0 });
    assert.equal(page0.page, 0);
    assert.equal(page0.pageCount, 2);
    assert.equal(page0.select.options.length, 25, 'page size is 25');
    assert.deepEqual(page0.select.options.map((o) => o.value), players.slice(0, 25));
    assert.match(page0.content, /page 1 of 2/);
    assert.match(page0.content, /Showing players 1-25 of 30/);
    assert.deepEqual((page0.buttons ?? []).map((b) => b.customId), ['actpage:heal:-:1'], 'first page has Next only, no Previous');

    const page1 = buildActionPanel({ roleId: 'doctor', ability: 'heal', players, names, phase: 'night', page: 1 });
    assert.equal(page1.page, 1);
    assert.equal(page1.pageCount, 2);
    assert.equal(page1.select.options.length, 5);
    assert.deepEqual(page1.select.options.map((o) => o.value), players.slice(25));
    assert.match(page1.content, /page 2 of 2/);
    assert.match(page1.content, /Showing players 26-30 of 30/);
    assert.deepEqual((page1.buttons ?? []).map((b) => b.customId), ['actpage:heal:-:0'], 'last page has Previous only, no Next');

    // Out-of-range pages clamp into bounds instead of rendering empty selects.
    const clampedHigh = buildActionPanel({ roleId: 'doctor', ability: 'heal', players, names, phase: 'night', page: 99 });
    assert.equal(clampedHigh.page, 1);
    assert.deepEqual(clampedHigh.select.options.map((o) => o.value), players.slice(25));
    const clampedLow = buildActionPanel({ roleId: 'doctor', ability: 'heal', players, names, phase: 'night', page: -3 });
    assert.equal(clampedLow.page, 0);
    assert.equal(clampedLow.select.options.length, 25);

    // The witch page buttons carry the active mode so paging keeps it.
    const witchCurse = buildActionPanel({ roleId: 'witch', ability: 'witch', players, names, phase: 'night', page: 0, mode: 'curse' });
    assert.ok((witchCurse.buttons ?? []).some((b) => b.customId === 'actpage:witch:curse:1'));
    assert.ok(witchCurse.select.options.every((o) => String(o.value).startsWith('curse:')));
    const witchWard = buildActionPanel({ roleId: 'witch', ability: 'witch', players, names, phase: 'night', page: 1 });
    assert.ok((witchWard.buttons ?? []).some((b) => b.customId === 'actpage:witch:ward:0'));
  });

  it('>25 candidates switch multi-pick panels to single-pick actadd selects; <=25 keeps the normal selects', () => {
    const players30 = Array.from({ length: 30 }, (_, i) => `u${i + 1}`);
    const names30 = Object.fromEntries(players30.map((id) => [id, `Villager ${id.slice(1)}`]));

    // Detective investigate, 30 candidates: one-at-a-time actadd select.
    const det = buildActionPanel({ roleId: 'detective', ability: 'investigate', players: players30, names: names30, phase: 'night', page: 0 });
    assert.equal(det.pageCount, 2);
    assert.equal(det.select.customId, 'actadd:investigate');
    assert.equal(det.select.minValues, 1);
    assert.equal(det.select.maxValues, 1);
    assert.equal(det.select.options.length, 25);
    assert.match(det.content, /page 1 of 2/);

    const detPicked = buildActionPanel({
      roleId: 'detective', ability: 'investigate', players: players30, names: names30, phase: 'night', page: 1, selectedIds: ['u1', 'u26'],
    });
    assert.match(detPicked.content, /Selected so far: Villager 1, Villager 26 \(2\/3\)\./);
    assert.equal(detPicked.select.options.length, 4, 'already-picked players leave the visible options');
    assert.ok(!detPicked.select.options.some((o) => o.value === 'u26'));

    // Detective investigate, exactly 25 candidates: still the 3-pick menu.
    const det25 = buildActionPanel({
      roleId: 'detective', ability: 'investigate', players: players30.slice(0, 25), names: names30, phase: 'night', page: 0,
    });
    assert.equal(det25.pageCount, 1);
    assert.equal(det25.select.customId, 'act:investigate');
    assert.equal(det25.select.minValues, 3);
    assert.equal(det25.select.maxValues, 3);
    assert.ok(!/page \d+ of \d+/.test(det25.content));

    // Wolf Cub bonus maul (maxTargets 2 via the cub flag), 29 candidates.
    const cubPlayers = players30.slice(1);
    const cub = buildActionPanel({ roleId: 'wolf-cub', ability: 'maul', players: cubPlayers, names: names30, phase: 'night', page: 0, maxTargets: 2 });
    assert.equal(cub.select.customId, 'actadd:maul');
    assert.equal(cub.select.minValues, 1);
    assert.equal(cub.select.maxValues, 1);
    assert.ok((cub.buttons ?? []).some((b) => b.customId === 'actpage:maul:-:1'));
    assert.ok(!(cub.buttons ?? []).some((b) => b.customId === 'actdone:maul'), 'no Confirm picks button before the first pick');

    const cubPicked = buildActionPanel({
      roleId: 'wolf-cub', ability: 'maul', players: cubPlayers, names: names30, phase: 'night', page: 1, maxTargets: 2, selectedIds: ['u2'],
    });
    assert.match(cubPicked.content, /Selected so far: Villager 2 \(1\/2\)\./);
    assert.ok((cubPicked.buttons ?? []).some((b) => b.customId === 'actdone:maul'), 'one pick offers the Confirm picks button');
    assert.ok(!cubPicked.select.options.some((o) => o.value === 'u2'), 'the picked target leaves the visible options');

    // Wolf Cub bonus maul, 25 candidates: still the normal multi-select.
    const cub25 = buildActionPanel({
      roleId: 'wolf-cub', ability: 'maul', players: cubPlayers.slice(0, 25), names: names30, phase: 'night', page: 0, maxTargets: 2,
    });
    assert.equal(cub25.pageCount, 1);
    assert.equal(cub25.select.customId, 'act:maul');
    assert.equal(cub25.select.maxValues, 2);
    assert.ok(!(cub25.buttons ?? []).some((b) => b.customId === 'actdone:maul'));

    // A plain single-target maul over 25 candidates stays a paginated act: select.
    const maul30 = buildActionPanel({ roleId: 'wolf', ability: 'maul', players: cubPlayers, names: names30, phase: 'night', page: 0, maxTargets: 1 });
    assert.equal(maul30.select.customId, 'act:maul');
    assert.equal(maul30.select.maxValues, 1);
    assert.ok((maul30.buttons ?? []).some((b) => b.customId === 'actpage:maul:-:1'));
  });
});

describe('action panel rendering', () => {
  it('/heal select lists exactly the living players by display name (dead excluded)', async () => {
    const h = await startedGame();
    const doctor = h.userWith('doctor');
    const deadId = h.userWith('seer');
    h.store.setAlive(`guild:${GUILD}`, deadId, false);

    const res = await h.manager.myrole({ guildId: GUILD, userId: doctor });
    assert.equal(res.ok, true, res.content);
    assert.ok(res.panel?.select, 'doctor panel must contain a target select');

    const alive = h.listPlayers().filter((p) => p.alive && p.userId !== doctor);
    const labels = res.panel.select.options.map((o) => o.label);
    const values = res.panel.select.options.map((o) => o.value);
    assert.deepEqual(values.sort(), alive.map((p) => p.userId).sort());
    assert.deepEqual(labels.sort(), alive.map((p) => `Villager ${p.userId.replace(/^u/, '')}`).sort());
    assert.ok(!values.includes(doctor), 'caller must not be an option');
    assert.ok(!values.includes(deadId), 'dead player must not be an option');
    assert.equal(res.panel.select.customId, 'act:heal');
  });

  it('investigate select has minValues 3 and maxValues 3', () => {
    const players = ['u1', 'u2', 'u3', 'u4', 'u5'];
    const names = Object.fromEntries(players.map((id) => [id, `Villager ${id.slice(1)}`]));
    const panel = buildActionPanel({
      roleId: 'detective',
      ability: 'investigate',
      players,
      names,
      phase: 'night',
    });
    assert.equal(panel.select.minValues, 3);
    assert.equal(panel.select.maxValues, 3);
    assert.equal(panel.select.options.length, 5);
    assert.match(panel.content, /detective/i);
  });

  it('witch produces a mode control and a target select; curse then target submits mode curse', async () => {
    const h = await startedGame(['wolf', 'witch', 'doctor', 'villager', 'villager']);
    const witch = h.userWith('witch');
    const target = h.listPlayers().find((p) => p.userId !== witch && p.alive).userId;

    const res = await h.manager.myrole({ guildId: GUILD, userId: witch });
    assert.equal(res.panel.buttons?.length, 2, 'two mode buttons');
    assert.ok(res.panel.select, 'a target select');
    assert.deepEqual(
      res.panel.buttons.map((b) => b.customId),
      ['actmode:witch:ward', 'actmode:witch:curse'],
    );

    // Click the curse mode button: the panel is edited in place
    // and the select values now carry the mode.
    const modeAction = interaction({ type: 'button', customId: 'actmode:witch:curse', userId: witch });
    await h.router.handle(modeAction);
    assert.equal(modeAction.replies.length, 1);
    const modeOptions = selectOptions(modeAction.replies[0]);
    assert.ok(modeOptions.length > 0);
    assert.ok(modeOptions.every((o) => String(o.value).startsWith('curse:')));

    // Now choose the target through the select.
    const calls = [];
    const original = h.manager.submit.bind(h.manager);
    h.manager.submit = async (args) => {
      calls.push(args);
      return original(args);
    };
    const choose = interaction({ type: 'select', customId: 'act:witch', values: [`curse:${target}`], userId: witch });
    await h.router.handle(choose);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].ability, 'witch');
    assert.equal(calls[0].mode, 'curse');
    assert.deepEqual(calls[0].targets, [target]);

    const night = h.manager._run(h.manager._game(GUILD)).night ?? 1;
    const action = h.store.getAction(`guild:${GUILD}`, night, 'witch', witch);
    assert.equal(action.payload.mode, 'curse');
    assert.deepEqual(action.payload.targets, [target]);

    // The confirmation edited the ephemeral message and offers "Change it".
    assert.match(choose.replies[0].content, /recorded|curse|ward|charge/i);
    assert.ok(allComponentIds(choose.replies[0]).includes('act:witch'));
  });

  it('trap/eclipse produce a confirm button and no select', () => {
    const players = ['u1', 'u2', 'u3'];
    const names = { u1: 'One', u2: 'Two', u3: 'Three' };
    for (const ability of ['trap', 'eclipse']) {
      const panel = buildActionPanel({
        roleId: ability === 'trap' ? 'trapper' : 'shadow-wolf',
        ability,
        players,
        names,
        phase: 'night',
      });
      assert.equal(panel.select, undefined, `${ability} must not render a select`);
      assert.equal(panel.buttons?.length, 1, `${ability} must render one button`);
      assert.equal(panel.buttons[0].customId, `actgo:${ability}`);
    }
  });

  it('a passive role (villager) gets panel text and no components', async () => {
    const h = await startedGame();
    const villager = h.userWith('villager');
    const res = await h.manager.myrole({ guildId: GUILD, userId: villager });
    assert.equal(res.ok, true);
    assert.match(res.panel.content, /passive/i);
    assert.match(res.panel.content, /nothing chosen yet/i);
    assert.equal(res.panel.select, undefined);
    assert.equal(res.panel.buttons, undefined);

    // Through the router /myrole: card text plus passive panel, no components.
    const cmd = interaction({ type: 'command', commandName: 'myrole', userId: villager });
    await h.router.handle(cmd);
    assert.equal(cmd.replies.length, 1);
    assert.match(cmd.replies[0].content, /Your role:/);
    assert.match(cmd.replies[0].content, /passive/i);
    assert.deepEqual(jsonRows(cmd.replies[0]), []);
  });

  it('shows the pending choice and remaining charges when a limit exists', () => {
    const players = ['u1', 'u2', 'u3'];
    const names = { u1: 'Alice', u2: 'Bob', u3: 'Carol' };
    const panel = buildActionPanel({
      roleId: 'forger-wolf',
      ability: 'forge',
      players,
      names,
      pending: { targetId: 'u2', payload: { targets: ['u2'] } },
      phase: 'night',
      chargesUsed: 1,
      limit: 2,
    });
    assert.match(panel.content, /Bob/, 'pending target is named');
    assert.match(panel.content, /1 left/);
    assert.match(panel.content, /1\/2 used/);
    assert.ok(!/nothing chosen yet/.test(panel.content));

    const fresh = buildActionPanel({
      roleId: 'doctor',
      ability: 'heal',
      players,
      names,
      pending: null,
      chargesUsed: 0,
      limit: null,
    });
    assert.match(fresh.content, /nothing chosen yet/i);
    assert.ok(!/Charges:/.test(fresh.content));
  });

  it('a submit through the panel produces the same confirmation as the typed command', async () => {
    const roles = ['wolf', 'seer', 'doctor', 'villager', 'villager'];
    const typed = await startedGame(roles);
    const paneled = await startedGame(roles);
    const typedDoctor = typed.userWith('doctor');
    const panelDoctor = paneled.userWith('doctor');
    const victim = typed.listPlayers().find((p) => p.userId !== typedDoctor).userId;

    const typedRes = await typed.manager.submit({
      guildId: GUILD,
      actorId: typedDoctor,
      ability: 'heal',
      targets: [victim],
    });
    assert.equal(typedRes.ok, true, typedRes.content);

    const sel = interaction({ type: 'select', customId: 'act:heal', values: [victim], userId: panelDoctor });
    await paneled.router.handle(sel);
    assert.equal(sel.replies.length, 1);
    assert.equal(sel.replies[0].content, typedRes.content);
    assert.ok(allComponentIds(sel.replies[0]).includes('act:heal'), 'Change it button reopens panel');
  });

  it('detective may target themselves in /act and /myrole panels and in submit', async () => {
    const h = await startedGame(['wolf', 'detective', 'doctor', 'villager', 'villager']);
    const detective = h.userWith('detective');
    const open = interaction({ type: 'command', commandName: 'act', userId: detective });
    await h.router.handle(open);
    assert.ok(selectOptions(open.replies[0]).some((o) => o.value === detective), '/act panel includes the caller');

    const card = await h.manager.myrole({ guildId: GUILD, userId: detective });
    assert.ok(card.panel, '/myrole includes the action panel');
    assert.ok((card.panel.select?.options ?? []).some((o) => o.value === detective), '/myrole panel includes the caller');

    const others = h.listPlayers().filter((p) => p.userId !== detective && p.alive).slice(0, 2).map((p) => p.userId);
    const sub = await h.manager.submit({
      guildId: GUILD, actorId: detective, ability: 'investigate', targets: [detective, ...others],
    });
    assert.equal(sub.ok, true, sub.content);

    const doctor = h.userWith('doctor');
    const docOpen = interaction({ type: 'command', commandName: 'act', userId: doctor });
    await h.router.handle(docOpen);
    assert.ok(!selectOptions(docOpen.replies[0]).some((o) => o.value === doctor), 'other roles still exclude the caller');
  });

  it('alpha wolf panel defaults to infect, offers a collaborator, and excludes wolves', async () => {
    const h = await startedGame(['alpha-wolf', 'wolf', 'collaborator', 'doctor', 'villager']);
    const alpha = h.userWith('alpha-wolf');
    const wolf = h.listPlayers().find((p) => p.role === 'wolf').userId;
    const collab = h.listPlayers().find((p) => p.role === 'collaborator').userId;
    const victim = collab;
    const open = interaction({ type: 'command', commandName: 'act', userId: alpha });
    await h.router.handle(open);
    assert.equal(open.replies.length, 1);
    const comps = jsonRows(open.replies[0]);
    const selects = comps.flatMap((c) => c.components ?? c).filter((c) => c.type === 3);
    assert.ok(selects.some((s) => s.custom_id === 'act:infect'), 'primary select is infect');
    assert.ok(!selects.some((s) => s.custom_id === 'act:maul'), 'no maul select by default');
    const options = selectOptions(open.replies[0]);
    assert.ok(!options.some((o) => o.value === wolf), 'wolf teammate is not an infect candidate');
    assert.ok(options.some((o) => o.value === victim), 'collaborator remains an infect candidate');
    const sel = interaction({ type: 'select', customId: 'act:infect', values: [victim], userId: alpha });
    await h.router.handle(sel);
    assert.match(sel.replies[0].content, /infected/i);
    const row = h.store.getAction(`guild:${GUILD}`, 1, 'infect', alpha);
    assert.ok(row, 'infect action was stored');
    assert.equal(String(row.targetId), victim);
  });

  it('a player without the ability gets the ephemeral refusal', async () => {
    const h = await startedGame();
    const villager = h.userWith('villager');
    const sel = interaction({ type: 'select', customId: 'act:heal', values: ['u2'], userId: villager });
    await h.router.handle(sel);
    assert.equal(sel.replies.length, 1);
    assert.match(sel.replies[0].content, /That action is not yours\./);
  });

  it('the confirm button submits a targetless ability through the router', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    // Directly give a living player the trapper role for the panel route.
    const trapper = h.userWith('villager');
    h.store.setRole(`guild:${GUILD}`, trapper, 'trapper');
    const btn = interaction({ type: 'button', customId: 'actgo:trap', userId: trapper });
    await h.router.handle(btn);
    assert.equal(btn.replies.length, 1);
    assert.match(btn.replies[0].content, /trap/i);
    assert.ok(allComponentIds(btn.replies[0]).includes('act:trap'));
  });
});


describe('action panel review fixes', () => {
  it('/myrole drops the panel for dead, ended and lobby states but keeps the role card', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = h.userWith('doctor');

    h.store.setAlive(`guild:${GUILD}`, doctor, false);
    const dead = await h.manager.myrole({ guildId: GUILD, userId: doctor });
    assert.equal(dead.panel, null);
    assert.match(dead.content, /You are dead/i);
    assert.match(dead.content, /Your role:/i);

    h.store.setAlive(`guild:${GUILD}`, doctor, true);
    h.store.markPhase(`guild:${GUILD}`, 'ended');
    const ended = await h.manager.myrole({ guildId: GUILD, userId: doctor });
    assert.equal(ended.panel, null);
    assert.match(ended.content, /Your role:/i);

    h.store.markPhase(`guild:${GUILD}`, 'lobby');
    const lobby = await h.manager.myrole({ guildId: GUILD, userId: doctor });
    assert.equal(lobby.panel, null);
  });

  it('/myrole renders a disabled panel with a reason and no controls when the only ability is blocked', async () => {
    const h = await startedGame(['wolf', 'seer', 'doctor', 'villager', 'villager']);
    const doctor = h.userWith('doctor');
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const res = await h.manager.myrole({ guildId: GUILD, userId: doctor });
    assert.ok(res.panel, 'alive role with a blocked ability gets a disabled panel');
    assert.match(res.panel.content, /Action panel — Doctor/);
    assert.match(res.panel.content, /Not available right now:/);
    assert.match(res.panel.content, /wait for nightfall to guard someone/i);
    assert.equal(res.panel.select, undefined);
    assert.equal(res.panel.buttons, undefined);

    const cmd = interaction({ type: 'command', commandName: 'myrole', userId: doctor });
    await h.router.handle(cmd);
    assert.equal(cmd.replies.length, 1);
    assert.match(cmd.replies[0].content, /Not available right now:/);
    assert.deepEqual(jsonRows(cmd.replies[0]), [], 'disabled panel sends no components');
  });

  it('cub-bonus maul clamps maxValues to the candidate count and normalizes garbage maxTargets', () => {
    const one = buildActionPanel({
      roleId: 'wolf-cub',
      ability: 'maul',
      players: ['u1'],
      names: { u1: 'One' },
      phase: 'night',
      maxTargets: 2,
    });
    assert.equal(one.select.maxValues, 1, 'one candidate clamps maxValues to 1');
    assert.ok(!/Pick up to/.test(one.content));
    assert.equal(one.select.placeholder, 'Pick a target');

    const three = buildActionPanel({
      roleId: 'wolf-cub',
      ability: 'maul',
      players: ['u1', 'u2', 'u3'],
      names: { u1: 'One', u2: 'Two', u3: 'Three' },
      phase: 'night',
      maxTargets: 2.9,
    });
    assert.equal(three.select.maxValues, 2, 'float maxTargets truncates to a valid cap');
    assert.match(three.select.placeholder, /up to 2/);

    for (const bad of ['garbage', 0, -4, null, undefined]) {
      const p = buildActionPanel({
        roleId: 'wolf-cub',
        ability: 'maul',
        players: ['u1', 'u2'],
        names: { u1: 'One', u2: 'Two' },
        phase: 'night',
        maxTargets: bad,
      });
      assert.equal(p.select.maxValues, 1, `maxTargets ${String(bad)} clamps to at least 1`);
    }
  });

  it('revive target menu excludes the caller as well', async () => {
    const h = await startedGame(['wolf', 'seer', 'shaman', 'villager', 'villager']);
    const shaman = h.userWith('shaman');
    const deadOther = h.listPlayers().find((p) => p.userId !== shaman && p.role !== 'shaman').userId;
    h.store.setAlive(`guild:${GUILD}`, deadOther, false);
    const res = await h.manager.myrole({ guildId: GUILD, userId: shaman });
    assert.ok(res.panel?.select, 'shaman gets a revive target menu');
    assert.ok(!res.panel.select.options.some((o) => o.value === shaman), 'caller is never a revive target');
  });
});
