// tests/sticky-frame-router.test.mjs -- sticky Wolf Shaman frame: panel
// status/button, actclear: parsing, pending-clear summary, and the router
// Remove-frame button path (manager.submit with FRAME_CLEAR_ID).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';
import { buildActionPanel, parseActionComponent } from '../src/runtime/actionPanel.js';
import { FRAME_CLEAR_ID } from '../src/engine/roles.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z'); // 22:00 ET -> night phase

const PLAYERS = [
  { userId: 'u2', alive: true },
  { userId: 'u3', alive: true },
  { userId: 'u4', alive: true },
];
const NAMES = { u2: 'Alice', u3: 'Bob', u4: 'Carol' };

function framePanel(extra = {}) {
  return buildActionPanel({
    roleId: 'wolf-shaman', ability: 'frame', players: PLAYERS, names: NAMES, phase: 'night', ...extra,
  });
}

function fakeIo() {
  let n = 0;
  return {
    async assignRole() {}, async removeRole() {},
    async createChannel({ name }) { return `chan-${name}`; },
    async deleteChannel() {}, async grantChannel() {},
    async send() { n += 1; return `msg-${n}`; },
    async editMessage() {}, async dm() { return true; },
    async setSilence() { return true; }, async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a', dead: 'd', player: 'p' }; },
    async displayNames(ids) { return Object.fromEntries(ids.map((id) => [id, NAMES[id] ?? `Player ${id}`])); },
  };
}

async function startedGame() {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store, io, clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of ['u2', 'u3', 'u4', 'u5']) await manager.join(GUILD, p);
  const roles = ['wolf', 'wolf-shaman', 'seer', 'doctor', 'villager'];
  const res = await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
  assert.equal(res.ok, true, res.content);
  const router = createRouter({ manager, io, log: { warn() {}, info() {}, error() {} } });
  const shaman = store.getPlayers(`guild:${GUILD}`)
    .find((p) => String(p.role).split(':')[0] === 'wolf-shaman')?.userId;
  assert.ok(shaman, 'a wolf-shaman was dealt');
  return { store, io, manager, router, shaman };
}

function interaction({ type = 'button', customId = null, userId, commandName = null }) {
  const replies = [];
  const i = {
    guildId: GUILD, channelId: 'c', user: { id: userId },
    member: { id: userId, permissions: { has: () => false } },
    customId, values: [], commandName,
    deferred: false, replied: false, replies,
    options: {
      getSubcommand: () => null, getString: () => null, getUser: () => null, getFocused: () => '',
    },
    async deferReply() { i.deferred = true; },
    async deferUpdate() { i.deferred = true; },
    async editReply(body) { replies.push(body); i.replied = true; return body; },
    async reply(body) { replies.push(body); i.replied = true; return body; },
    async followUp(body) { replies.push(body); return body; },
    async update(body) { replies.push(body); i.replied = true; return body; },
    async respond() {},
    isChatInputCommand: () => type === 'command',
    isButton: () => type === 'button',
    isStringSelectMenu: () => type === 'select',
    isModalSubmit: () => false,
    isAutocomplete: () => false,
    isFromMessage: () => type === 'button' || type === 'select',
  };
  return i;
}

function jsonRows(body) {
  return (body?.components ?? []).map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
}
function buttonIds(body) {
  return jsonRows(body).flatMap((row) => row.components ?? [])
    .filter((c) => c.type === 2).map((b) => b.custom_id);
}

describe('parseActionComponent actclear:', () => {
  it("parses 'actclear:frame' as a clear-mode frame component", () => {
    assert.deepEqual(parseActionComponent('actclear:frame'), { ability: 'frame', mode: 'clear', clear: true });
    assert.equal(FRAME_CLEAR_ID, 'frame:clear');
  });

  it('rejects malformed actclear ids', () => {
    assert.equal(parseActionComponent('actclear:'), null);
    assert.equal(parseActionComponent('actclear:Frame'), null);
    assert.equal(parseActionComponent('actclear:frame:extra'), null);
    assert.equal(parseActionComponent('actclear'), null);
  });
});

describe('buildActionPanel sticky frame status', () => {
  it('with stickyFrameId: sticky line names the target and a Danger Remove frame button precedes alternates', () => {
    const panel = framePanel({ stickyFrameId: 'u2', alternates: ['maul'] });
    assert.match(panel.content, /Sticky frame: \*\*Alice\*\* \(active now; persists until you switch or remove it\)\./);
    const clear = (panel.buttons ?? []).find((b) => b.customId === 'actclear:frame');
    assert.deepEqual(clear, { customId: 'actclear:frame', label: 'Remove frame', style: 'Danger' });
    assert.ok(
      (panel.buttons ?? []).findIndex((b) => b.customId === 'actclear:frame')
        < (panel.buttons ?? []).findIndex((b) => b.customId === 'act:maul'),
      'clear button comes before switch-power alternates',
    );
    assert.equal(panel.select.customId, 'act:frame', 'target select still offered');
  });

  it('without stickyFrameId: none-set line and no Remove frame button', () => {
    for (const extra of [{}, { stickyFrameId: null }]) {
      const panel = framePanel(extra);
      assert.match(panel.content, /Sticky frame: none set\./);
      assert.ok(!(panel.buttons ?? []).some((b) => b.customId === 'actclear:frame'));
    }
  });

  it('falls back to <@id> when the sticky target has no display name', () => {
    const panel = buildActionPanel({
      roleId: 'wolf-shaman', ability: 'frame', players: PLAYERS, names: {},
      stickyFrameId: '999999999999999999', phase: 'night',
    });
    assert.match(panel.content, /Sticky frame: \*\*<@999999999999999999>\*\*/);
    assert.ok((panel.buttons ?? []).some((b) => b.customId === 'actclear:frame'));
  });

  it('shows the Remove button on the empty-candidates path too (store panels)', () => {
    const panel = buildActionPanel({
      roleId: 'wolf-shaman', ability: 'frame', players: [], names: NAMES,
      stickyFrameId: 'u2', phase: 'night',
    });
    assert.match(panel.content, /Sticky frame: \*\*Alice\*\*/);
    assert.ok((panel.buttons ?? []).some((b) => b.customId === 'actclear:frame' && b.style === 'Danger'));
  });

  it('does not leak sticky UI onto other abilities', () => {
    const panel = buildActionPanel({
      roleId: 'doctor', ability: 'heal', players: PLAYERS, names: NAMES,
      stickyFrameId: 'u2', phase: 'night',
    });
    assert.ok(!panel.content.includes('Sticky frame'));
    assert.ok(!(panel.buttons ?? []).some((b) => b.customId === 'actclear:frame'));
  });

  it('respects the row budget with paging + alternates: clear before alternates, paging kept', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ userId: `u${100 + i}`, alive: true }));
    const panel = buildActionPanel({
      roleId: 'wolf-shaman', ability: 'frame', players: many, names: {},
      stickyFrameId: 'u100', phase: 'night', alternates: ['maul'], page: 0,
    });
    const ids = (panel.buttons ?? []).map((b) => b.customId);
    assert.ok(ids.includes('actclear:frame'));
    assert.ok(ids.includes('actpage:frame:-:1'), 'paging still offered on page 1');
    assert.ok(ids.indexOf('actclear:frame') < ids.indexOf('act:maul'), 'clear precedes switch-power alternates');
    assert.ok(panel.buttons.length <= 5, 'buttons fit one row budget');
  });
});

describe('buildActionPanel pending summary', () => {
  it('shows a pending FRAME_CLEAR_ID as Remove frame, never Player frame:cl', () => {
    const panel = framePanel({ pending: { targets: [FRAME_CLEAR_ID] } });
    assert.match(panel.content, /Current choice: Remove frame \(clears at next resolution\)\./);
    assert.ok(!/Player frame/.test(panel.content));
  });

  it('shows a normal pending frame target by name', () => {
    const panel = framePanel({ pending: { targets: ['u3'] }, stickyFrameId: 'u2' });
    assert.match(panel.content, /Current choice: Bob\./);
    assert.match(panel.content, /Sticky frame: \*\*Alice\*\*/);
  });
});

describe('router actclear:frame button', () => {
  it('submits [FRAME_CLEAR_ID] for frame and edits to the confirmation with Change it', async () => {
    const h = await startedGame();
    // Seed a live sticky frame so the round-1 redundant-Remove guard admits this click.
    h.manager._patchFlags(GUILD, { framed: [h.store.getPlayers(`guild:${GUILD}`).find((p) => String(p.userId) !== h.shaman).userId] });
    const calls = [];
    const original = h.manager.submit.bind(h.manager);
    h.manager.submit = async (args) => { calls.push(args); return original(args); };

    const ix = interaction({ type: 'button', customId: 'actclear:frame', userId: h.shaman });
    await h.router.handle(ix);

    assert.equal(calls.length, 1, 'exactly one submit');
    assert.deepEqual(calls[0], { guildId: GUILD, actorId: h.shaman, ability: 'frame', targets: [FRAME_CLEAR_ID] });
    const body = ix.replies.at(-1);
    assert.match(String(body?.content ?? ''), /cleared your sticky frame/i);
    assert.ok(buttonIds(body).includes('act:frame'), 'confirmation offers Change it back to the frame panel');
  });

  it('refuses actclear for a non-frame ability without submitting', async () => {
    const h = await startedGame();
    // Seed a live sticky frame so the round-1 redundant-Remove guard admits this click.
    h.manager._patchFlags(GUILD, { framed: [h.store.getPlayers(`guild:${GUILD}`).find((p) => String(p.userId) !== h.shaman).userId] });
    const calls = [];
    const original = h.manager.submit.bind(h.manager);
    h.manager.submit = async (args) => { calls.push(args); return original(args); };

    const ix = interaction({ type: 'button', customId: 'actclear:maul', userId: h.shaman });
    await h.router.handle(ix);
    assert.equal(calls.length, 0);
    assert.match(String(ix.replies.at(-1)?.content ?? ''), /no longer active/);
  });

  it('refuses a foreign user clicking Remove frame (panelRefusal gate)', async () => {
    const h = await startedGame();
    // Seed a live sticky frame so the round-1 redundant-Remove guard admits this click.
    h.manager._patchFlags(GUILD, { framed: [h.store.getPlayers(`guild:${GUILD}`).find((p) => String(p.userId) !== h.shaman).userId] });
    const calls = [];
    const original = h.manager.submit.bind(h.manager);
    h.manager.submit = async (args) => { calls.push(args); return original(args); };
    const outsider = h.store.getPlayers(`guild:${GUILD}`)
      .find((p) => String(p.role).split(':')[0] === 'seer')?.userId;
    assert.ok(outsider && outsider !== h.shaman);

    const ix = interaction({ type: 'button', customId: 'actclear:frame', userId: outsider });
    await h.router.handle(ix);
    assert.equal(calls.length, 0, 'non-shaman never reaches submit');
    assert.ok(ix.replies.length >= 1);
  });

  it('reopened panel after a clear shows none set (store round-trip)', async () => {
    const h = await startedGame();
    h.manager._patchFlags(GUILD, { framed: [h.store.getPlayers(`guild:${GUILD}`).find((p) => String(p.userId) !== h.shaman).userId] });
    const ix = interaction({ type: 'button', customId: 'actclear:frame', userId: h.shaman });
    await h.router.handle(ix);
    assert.match(String(ix.replies.at(-1)?.content ?? ''), /cleared your sticky frame/i);

    const open = interaction({ type: 'command', commandName: 'act', userId: h.shaman });
    await h.router.handle(open);
    assert.match(String(open.replies.at(-1)?.content ?? ''), /Remove frame \(clears at next resolution\)/);
  });
});

describe('router /act panel sticky gate (round-1 B4)', () => {
  it('dead framed target shows "none set" with no Remove button; living target shows active now', async () => {
    const h = await startedGame();
    const gid = `guild:${GUILD}`;
    const other = h.store.getPlayers(gid).find((p) => String(p.userId) !== h.shaman);
    assert.ok(other, 'a non-shaman player exists');

    // Alive framed target: the /act panel names it active now (B4 gate admits).
    h.manager._patchFlags(GUILD, { framed: [other.userId] });
    let open = interaction({ type: 'command', commandName: 'act', userId: h.shaman });
    await h.router.handle(open);
    let body = String(open.replies.at(-1)?.content ?? '');
    assert.match(body, /Sticky frame: \*\*.+\*\* \(active now; persists until you switch or remove it\)\./, 'living framed target shows the active sticky line');
    assert.ok(buttonIds(open.replies.at(-1)).includes('actclear:frame'), 'living framed target keeps the Remove frame button');

    // Dead framed target: the gate hides the sticky slot entirely.
    h.store.setAlive(gid, other.userId, false);
    open = interaction({ type: 'command', commandName: 'act', userId: h.shaman });
    await h.router.handle(open);
    body = String(open.replies.at(-1)?.content ?? '');
    assert.match(body, /Sticky frame: none set\./, 'dead framed target shows none set');
    assert.ok(!buttonIds(open.replies.at(-1)).includes('actclear:frame'), 'no Remove frame button for a dead framed target');
  });
});
