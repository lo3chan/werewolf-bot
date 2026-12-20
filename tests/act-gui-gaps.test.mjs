// tests/act-gui-gaps.test.mjs — GUI-only /act gaps: command surface,
// >25-player pagination with remembered picks, Wolf Cub Confirm/auto-submit,
// and the Forger select -> modal -> submit flow.
//
// Standalone harness (borrowed patterns from tests/act.test.mjs and
// tests/action-panel.test.mjs). Every flow asserts payload fields,
// manager.submit calls, customIds, option counts and selected values —
// no stub-only claims. Runs against the real GameManager + router +
// buildActionPanel with fake Discord interactions.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';
import { buildCommands } from '../src/runtime/commands.js';
import { ACTION_REMINDER } from '../src/runtime/discordAdapter.js';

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

async function startedGame({ players, roles }) {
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
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: players[0], settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  const res = await manager.start({ guildId: GUILD, actorId: players[0], overrides: { roles } });
  assert.equal(res.ok, true, res.content);
  const router = createRouter({ manager, io, log: { warn() {}, info() {}, error() {} } });
  const listPlayers = () => store.getPlayers(`guild:${GUILD}`);
  const userWith = (roleId) =>
    listPlayers().find((p) => String(p.role).split(':')[0] === roleId)?.userId;
  return { store, io, manager, router, listPlayers, userWith };
}

const ids30 = () => Array.from({ length: 30 }, (_, i) => `u${i + 1}`);
const roles30 = (specialRole, specialIdx = 1) => {
  const roles = Array(30).fill('villager');
  roles[0] = 'wolf';
  roles[specialIdx] = specialRole;
  return roles;
};

function interaction({ type = 'select', customId = null, values = [], userId, commandName = null, modalText = null }) {
  const replies = [];
  const modals = [];
  const i = {
    guildId: GUILD,
    channelId: 'c',
    user: { id: userId },
    member: { id: userId, permissions: { has: () => false } },
    customId,
    values,
    commandName,
    deferred: false,
    replied: false,
    replies,
    modals,
    options: {
      getSubcommand: () => null,
      getString: () => null,
      getUser: () => null,
      getFocused: () => '',
    },
    fields: {
      getTextInputValue(fieldId) {
        assert.equal(fieldId, 'forgeRole', 'modal reads only the forgeRole input');
        if (modalText instanceof Error) throw modalText;
        return modalText;
      },
    },
    async deferReply() { i.deferred = true; },
    async deferUpdate() { i.deferred = true; },
    async editReply(body) { replies.push(body); i.replied = true; return body; },
    async reply(body) { replies.push(body); i.replied = true; return body; },
    async followUp(body) { replies.push(body); return body; },
    async update(body) { replies.push(body); i.replied = true; return body; },
    async respond() {},
    async showModal(modal) { modals.push(modal); return modal; },
    isChatInputCommand: () => type === 'command',
    isButton: () => type === 'button',
    isStringSelectMenu: () => type === 'select',
    isModalSubmit: () => type === 'modal',
    isAutocomplete: () => false,
    isFromMessage: () => type === 'button' || type === 'select',
  };
  return i;
}

function jsonRows(body) {
  return (body?.components ?? []).map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
}
function flatComponents(body) {
  return jsonRows(body).flatMap((row) => row.components ?? []).filter(Boolean);
}
function selects(body) { return flatComponents(body).filter((c) => c.type === 3); }
function buttons(body) { return flatComponents(body).filter((c) => c.type === 2); }
function buttonIds(body) { return buttons(body).map((b) => b.custom_id); }
function lastContent(ix) { return String(ix.replies.at(-1)?.content ?? ''); }

function spySubmit(manager) {
  const calls = [];
  const original = manager.submit.bind(manager);
  manager.submit = async (args) => { calls.push(args); return original(args); };
  return calls;
}

describe('/act command surface (GUI-only)', () => {
  const built = buildCommands().map((c) => c.toJSON());

  it('registers exactly the 10 commands; /act has zero options and the exact description', () => {
    assert.deepEqual(
      built.map((c) => c.name),
      ['game', 'phase', 'close', 'act', 'taunt', 'rumor', 'lastwords', 'help', 'myrole', 'config'],
    );
    const act = built.find((c) => c.name === 'act');
    assert.ok(act, '/act must be registered');
    assert.equal(act.description, 'Open your role action panel');
    assert.deepEqual(act.options ?? [], [], '/act takes no slash options at all');
  });

  it('has no /predict or /forge slash commands (predict/forge remain panel abilities)', () => {
    const names = new Set(built.map((c) => c.name));
    assert.ok(!names.has('predict'), 'no /predict command');
    assert.ok(!names.has('forge'), 'no /forge command');
    assert.equal(names.size, 10);
  });

  it('ACTION_REMINDER is exactly the requested small-subtext string', () => {
    assert.equal(
      ACTION_REMINDER,
      '-# Use /act to open the actions menu | /help for more information about the game. Works in DMs and chat.',
    );
  });
});

describe('router pagination dispatch (actpage:)', () => {
  it('actpage:investigate:-:1 re-renders page 2 in place and preserves remembered picks', async () => {
    const h = await startedGame({ players: ids30(), roles: roles30('detective') });
    const detective = h.userWith('detective');
    const calls = spySubmit(h.manager);

    const open = interaction({ type: 'command', commandName: 'act', userId: detective });
    await h.router.handle(open);
    assert.match(open.replies[0].content, /page 1 of 2/);
    assert.equal(selects(open.replies[0])[0].custom_id, 'actadd:investigate');
    assert.equal(selects(open.replies[0])[0].options.length, 25);
    assert.ok(buttonIds(open.replies[0]).includes('actpage:investigate:-:1'));

    const pick1 = interaction({ type: 'select', customId: 'actadd:investigate', values: ['u1'], userId: detective });
    await h.router.handle(pick1);
    assert.equal(calls.length, 0, 'first pick does not submit');

    const page = interaction({ type: 'button', customId: 'actpage:investigate:-:1', userId: detective });
    await h.router.handle(page);
    assert.equal(calls.length, 0, 'paging does not submit');
    const body = page.replies.at(-1);
    assert.match(body.content, /page 2 of 2/);
    assert.match(body.content, /Selected so far: Villager 1 \(1\/3\)\./);
    const sel = selects(body)[0];
    assert.equal(sel.custom_id, 'actadd:investigate');
    assert.equal(sel.options.length, 5, 'page 2 of 30 candidates holds 5 options');
    // Seat order is dealt shuffled; page-2 values are the tail of the
    // candidate list (everyone not on page 1), never the page-1 pick.
    assert.ok(!sel.options.some((o) => o.value === 'u1'));
    assert.ok(buttonIds(body).includes('actpage:investigate:-:0'), 'page 2 offers Previous back to page 1');
    assert.ok(!buttonIds(body).includes('actpage:investigate:-:2'), 'no Next past the last page');
  });

  it('a malformed or foreign actpage: id never reaches manager.submit', async () => {
    const h = await startedGame({
      players: ['u1', 'u2', 'u3', 'u4', 'u5'],
      roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'],
    });
    const doctor = h.userWith('doctor');
    const calls = spySubmit(h.manager);

    for (const [label, customId] of [
      ['non-numeric page', 'actpage:heal:-:xyz'],
      ['negative page', 'actpage:heal:-:-1'],
      ['legacy witch mode save', 'actpage:witch:save:1'],
      ['missing page segment', 'actpage:heal:1'],
    ]) {
      const ix = interaction({ type: 'button', customId, userId: doctor });
      await h.router.handle(ix);
      assert.equal(calls.length, 0, `${label}: no submit`);
      assert.match(lastContent(ix), /no longer active/, `${label}: refused as inactive`);
    }

    const foreign = interaction({ type: 'button', customId: 'actpage:forge:-:1', userId: doctor });
    await h.router.handle(foreign);
    assert.equal(calls.length, 0, 'foreign ability page: no submit');
    assert.match(lastContent(foreign), /That action is not yours\./);
  });
});

describe('Detective investigate over 25 candidates (actadd: accumulation)', () => {
  it('single-pick selects accumulate across pages and submit on the third pick', async () => {
    const h = await startedGame({ players: ids30(), roles: roles30('detective') });
    const detective = h.userWith('detective');
    const calls = spySubmit(h.manager);

    await h.router.handle(interaction({ type: 'command', commandName: 'act', userId: detective }));

    await h.router.handle(interaction({ type: 'select', customId: 'actadd:investigate', values: ['u1'], userId: detective }));
    assert.equal(calls.length, 0);

    await h.router.handle(interaction({ type: 'button', customId: 'actpage:investigate:-:1', userId: detective }));

    // Pick two distinct page-2 values straight from the rendered options.
    const page2 = interaction({ type: 'button', customId: 'actpage:investigate:-:0', userId: detective });
    await h.router.handle(page2);
    const backToPage1 = interaction({ type: 'button', customId: 'actpage:investigate:-:1', userId: detective });
    await h.router.handle(backToPage1);
    const page2Options = selects(backToPage1.replies.at(-1))[0].options.map((o) => o.value);
    assert.equal(page2Options.length, 5);

    const pick2 = interaction({ type: 'select', customId: 'actadd:investigate', values: [page2Options[2]], userId: detective });
    await h.router.handle(pick2);
    assert.equal(calls.length, 0, 'second pick still does not submit');
    assert.match(lastContent(pick2), /Selected so far: Villager 1, Villager \d+ \(2\/3\)\./);

    const pick3 = interaction({ type: 'select', customId: 'actadd:investigate', values: [page2Options[3]], userId: detective });
    await h.router.handle(pick3);
    assert.equal(calls.length, 1, 'third pick submits exactly once');
    assert.deepEqual(calls[0], {
      guildId: GUILD,
      actorId: detective,
      ability: 'investigate',
      targets: ['u1', page2Options[2], page2Options[3]],
    });
    assert.match(lastContent(pick3), /Your three names \(/);

    const stored = h.store.getAction(`guild:${GUILD}`, 1, 'investigate', detective);
    assert.ok(stored, 'investigate action stored');
    assert.deepEqual(stored.payload.targets, ['u1', page2Options[2], page2Options[3]]);
    assert.equal(stored.targetId, 'u1');
  });

  it('picks clear on submit and on reopen: a fresh pick starts the count at 1 again', async () => {
    const h = await startedGame({ players: ids30(), roles: roles30('detective') });
    const detective = h.userWith('detective');
    const calls = spySubmit(h.manager);

    await h.router.handle(interaction({ type: 'command', commandName: 'act', userId: detective }));
    await h.router.handle(interaction({ type: 'select', customId: 'actadd:investigate', values: ['u1'], userId: detective }));
    await h.router.handle(interaction({ type: 'select', customId: 'actadd:investigate', values: ['u2'], userId: detective }));
    await h.router.handle(interaction({ type: 'select', customId: 'actadd:investigate', values: ['u3'], userId: detective }));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].targets, ['u1', 'u2', 'u3']);

    // Picks cleared on submit: one more single pick must not re-submit.
    const afterSubmit = interaction({ type: 'select', customId: 'actadd:investigate', values: ['u4'], userId: detective });
    await h.router.handle(afterSubmit);
    assert.equal(calls.length, 1, 'no second submit from leftover picks');
    assert.match(lastContent(afterSubmit), /Selected so far: Villager 4 \(1\/3\)\./);

    // Picks cleared on reopen (/act runs clearPicks before building).
    await h.router.handle(interaction({ type: 'command', commandName: 'act', userId: detective }));
    const afterReopen = interaction({ type: 'select', customId: 'actadd:investigate', values: ['u5'], userId: detective });
    await h.router.handle(afterReopen);
    assert.equal(calls.length, 1);
    assert.match(lastContent(afterReopen), /Selected so far: Villager 5 \(1\/3\)\./);
    assert.doesNotMatch(lastContent(afterReopen), /Villager 4/);
  });
});

describe('Wolf Cub bonus maul over 25 candidates (actadd:maul / actdone:maul)', () => {
  async function cubGame() {
    const h = await startedGame({ players: ids30(), roles: roles30('wolf-cub') });
    h.store.updateSettings(`guild:${GUILD}`, { flags: { cubBonusArmed: true } });
    const cub = h.userWith('wolf-cub');
    const calls = spySubmit(h.manager);
    return { ...h, cub, calls };
  }

  it('one pick shows Confirm picks (actdone:maul); actdone submits exactly one pick', async () => {
    const { router, manager, store, cub, calls } = await cubGame();

    const open = interaction({ type: 'command', commandName: 'act', userId: cub });
    await router.handle(open);
    const openSel = selects(open.replies[0])[0];
    assert.equal(openSel.custom_id, 'actadd:maul');
    assert.equal(openSel.min_values, 1);
    assert.equal(openSel.max_values, 1);
    assert.equal(openSel.options.length, 25);
    assert.match(open.replies[0].content, /page 1 of 2/);
    assert.ok(buttonIds(open.replies[0]).includes('actpage:maul:-:1'));
    assert.ok(buttonIds(open.replies[0]).includes('actgo:maul'), 'Kill no one stays available before any pick');
    assert.ok(!buttonIds(open.replies[0]).includes('actdone:maul'), 'no Confirm picks before the first pick');

    const pick1 = interaction({ type: 'select', customId: 'actadd:maul', values: ['u3'], userId: cub });
    await router.handle(pick1);
    assert.equal(calls.length, 0, 'first pick does not submit by itself');
    assert.match(lastContent(pick1), /Selected so far: Villager 3 \(1\/2\)\./);
    assert.ok(buttonIds(pick1.replies.at(-1)).includes('actdone:maul'), 'Confirm picks appears after one pick');
    const confirmButton = buttons(pick1.replies.at(-1)).find((b) => b.custom_id === 'actdone:maul');
    assert.equal(confirmButton.label, 'Confirm picks');

    const done = interaction({ type: 'button', customId: 'actdone:maul', userId: cub });
    await router.handle(done);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { guildId: GUILD, actorId: cub, ability: 'maul', targets: ['u3'] });
    assert.match(lastContent(done), /Your vote to maul/);

    const stored = store.getAction(`guild:${GUILD}`, 1, 'maul', cub);
    assert.ok(stored);
    assert.deepEqual(stored.payload.targets, ['u3']);
    assert.equal(stored.payload.second, null);
    void manager;
  });

  it('a second select auto-submits both picks (picks survive paging)', async () => {
    const { router, store, cub, calls } = await cubGame();

    await router.handle(interaction({ type: 'command', commandName: 'act', userId: cub }));
    await router.handle(interaction({ type: 'select', customId: 'actadd:maul', values: ['u4'], userId: cub }));

    const page = interaction({ type: 'button', customId: 'actpage:maul:-:1', userId: cub });
    await router.handle(page);
    assert.match(lastContent(page), /Selected so far: Villager 4 \(1\/2\)\./);
    assert.ok(buttonIds(page.replies.at(-1)).includes('actdone:maul'), 'Confirm picks survives paging');

    const page2Options = selects(page.replies.at(-1))[0].options.map((o) => o.value);
    assert.equal(page2Options.length, 4, '29 candidates: page 2 holds 4 and excludes the pick is on page 1');
    const pick2 = interaction({ type: 'select', customId: 'actadd:maul', values: [page2Options[0]], userId: cub });
    await router.handle(pick2);
    assert.equal(calls.length, 1, 'second pick auto-submits');
    assert.deepEqual(calls[0], { guildId: GUILD, actorId: cub, ability: 'maul', targets: ['u4', page2Options[0]] });

    const stored = store.getAction(`guild:${GUILD}`, 1, 'maul', cub);
    assert.deepEqual(stored.payload.targets, ['u4', page2Options[0]]);
    assert.equal(stored.payload.second, page2Options[0], 'second pick lands in payload.second');
  });

  it('picks clear on open and on Change-it (act:<ability> button)', async () => {
    const { router, cub, calls } = await cubGame();

    await router.handle(interaction({ type: 'command', commandName: 'act', userId: cub }));
    await router.handle(interaction({ type: 'select', customId: 'actadd:maul', values: ['u5'], userId: cub }));
    await router.handle(interaction({ type: 'command', commandName: 'act', userId: cub }));

    const doneAfterOpen = interaction({ type: 'button', customId: 'actdone:maul', userId: cub });
    await router.handle(doneAfterOpen);
    assert.equal(calls.length, 0, 'reopened panel: remembered pick is gone');
    assert.match(lastContent(doneAfterOpen), /Pick at least one target first\./);

    await router.handle(interaction({ type: 'select', customId: 'actadd:maul', values: ['u6'], userId: cub }));
    const changeIt = interaction({ type: 'button', customId: 'act:maul', userId: cub });
    await router.handle(changeIt);
    assert.match(lastContent(changeIt), /page 1 of 2/);
    assert.doesNotMatch(lastContent(changeIt), /Selected so far/);

    const doneAfterChange = interaction({ type: 'button', customId: 'actdone:maul', userId: cub });
    await router.handle(doneAfterChange);
    assert.equal(calls.length, 0, 'Change-it cleared the pick');
    assert.match(lastContent(doneAfterChange), /Pick at least one target first\./);
  });

  it('actdone:/actadd: with a foreign ability or unknown user never submit', async () => {
    const { router, cub, calls } = await cubGame();
    await router.handle(interaction({ type: 'command', commandName: 'act', userId: cub }));

    const foreignDone = interaction({ type: 'button', customId: 'actdone:investigate', userId: cub });
    await router.handle(foreignDone);
    assert.equal(calls.length, 0);
    assert.match(lastContent(foreignDone), /That action is not yours\./);

    const foreignAdd = interaction({ type: 'select', customId: 'actadd:investigate', values: ['u1'], userId: cub });
    await router.handle(foreignAdd);
    assert.equal(calls.length, 0);
    assert.match(lastContent(foreignAdd), /That action is not yours\./);

    const stranger = interaction({ type: 'select', customId: 'actadd:maul', values: ['u1'], userId: 'stranger' });
    await router.handle(stranger);
    assert.equal(calls.length, 0);
    assert.match(lastContent(stranger), /not in this game/i);
  });

  it('normal <=25 panels keep act:investigate 3-pick and act:maul multi-select', async () => {
    const small = await startedGame({
      players: ['u1', 'u2', 'u3', 'u4', 'u5'],
      roles: ['wolf', 'detective', 'doctor', 'villager', 'villager'],
    });
    const detective = small.userWith('detective');
    const detOpen = interaction({ type: 'command', commandName: 'act', userId: detective });
    await small.router.handle(detOpen);
    const detSel = selects(detOpen.replies[0])[0];
    assert.equal(detSel.custom_id, 'act:investigate');
    assert.equal(detSel.min_values, 3);
    assert.equal(detSel.max_values, 3);
    assert.equal(detSel.options.length, 5);
    assert.ok(!buttonIds(detOpen.replies[0]).some((id) => id.startsWith('actpage:')));

    const cubSmall = await startedGame({
      players: ['u1', 'u2', 'u3', 'u4', 'u5'],
      roles: ['wolf-cub', 'wolf', 'doctor', 'villager', 'villager'],
    });
    cubSmall.store.updateSettings(`guild:${GUILD}`, { flags: { cubBonusArmed: true } });
    const cub = cubSmall.userWith('wolf-cub');
    const cubCalls = spySubmit(cubSmall.manager);
    const cubOpen = interaction({ type: 'command', commandName: 'act', userId: cub });
    await cubSmall.router.handle(cubOpen);
    const cubSel = selects(cubOpen.replies[0])[0];
    assert.equal(cubSel.custom_id, 'act:maul');
    assert.equal(cubSel.min_values, 1);
    assert.equal(cubSel.max_values, 2);
    assert.equal(cubSel.options.length, 4);

    const twoPick = interaction({ type: 'select', customId: 'act:maul', values: ['u2', 'u3'], userId: cub });
    await cubSmall.router.handle(twoPick);
    assert.equal(cubCalls.length, 1);
    assert.deepEqual(cubCalls[0].targets, ['u2', 'u3']);
  });
});

describe('Forger panel -> modal -> submit (act:forge / actforge:)', () => {
  async function forgerGame() {
    const h = await startedGame({
      players: ['u1', 'u2', 'u3', 'u4', 'u5'],
      roles: ['wolf', 'forger-wolf', 'doctor', 'villager', 'villager'],
    });
    const forger = h.userWith('forger-wolf');
    const target = h.listPlayers().find((p) => p.userId !== forger && p.alive).userId;
    const calls = spySubmit(h.manager);
    return { ...h, forger, target, calls };
  }

  it('select act:forge calls showModal immediately (no submit, no defer) with the exact modal payload', async () => {
    const { router, store, forger, target, calls } = await forgerGame();

    const sel = interaction({ type: 'select', customId: 'act:forge', values: [target], userId: forger });
    await router.handle(sel);

    assert.equal(sel.modals.length, 1, 'showModal called exactly once');
    assert.equal(sel.replies.length, 0, 'no reply/edit replaces the modal response');
    assert.equal(sel.deferred, false, 'select is not deferred before the modal');
    assert.equal(calls.length, 0, 'choosing a target submits nothing yet');
    assert.equal(store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);

    const modalJson = sel.modals[0].toJSON();
    assert.equal(modalJson.custom_id, `actforge:${target}`);
    assert.equal(modalJson.title, 'Forger Wolf — forged role');
    assert.equal(modalJson.components.length, 1);
    const input = modalJson.components[0].components[0];
    assert.equal(input.custom_id, 'forgeRole');
    assert.equal(input.label, 'Role they will appear as');
    assert.equal(input.type, 4, 'text input');
    assert.equal(input.style, 1, 'short style');
    assert.equal(input.required, true);
    assert.equal(input.max_length, 100);
  });

  it('modal submit routes to manager.submit forge with the trimmed text and stores the action', async () => {
    const { router, store, forger, target, calls } = await forgerGame();

    const modal = interaction({ type: 'modal', customId: `actforge:${target}`, userId: forger, modalText: '  Seer  ' });
    await router.handle(modal);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      guildId: GUILD,
      actorId: forger,
      ability: 'forge',
      targets: [target],
      text: 'Seer',
    });
    assert.match(lastContent(modal), /will be revealed as the role you wrote, if they die\./);

    const stored = store.getAction(`guild:${GUILD}`, 1, 'forge', forger);
    assert.ok(stored, 'forge action stored');
    assert.equal(String(stored.targetId), target);
    assert.equal(stored.payload.text, 'Seer');
    assert.deepEqual(stored.payload.targets, [target]);
  });

  it('empty or whitespace modal text is refused before submit and consumes no charge', async () => {
    const { router, store, manager, forger, target, calls } = await forgerGame();

    for (const text of ['', '   ', '\n\t ']) {
      const modal = interaction({ type: 'modal', customId: `actforge:${target}`, userId: forger, modalText: text });
      await router.handle(modal);
      assert.equal(calls.length, 0, `text ${JSON.stringify(text)} must not reach submit`);
      assert.match(lastContent(modal), /the forged role cannot be empty/);
    }
    assert.equal(store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);
    assert.equal(manager._game(GUILD).settings.flags?.counts?.[`forge:${forger}`] ?? 0, 0);
  });

  it('a modal whose text input throws is treated as empty and refused without submit', async () => {
    const { router, forger, target, calls } = await forgerGame();
    const modal = interaction({
      type: 'modal', customId: `actforge:${target}`, userId: forger, modalText: new Error('field gone'),
    });
    await router.handle(modal);
    assert.equal(calls.length, 0);
    assert.match(lastContent(modal), /the forged role cannot be empty/);
  });

  it('malformed and foreign modal ids are refused; spoofed targets still hit manager validation', async () => {
    const { router, store, forger, target, calls } = await forgerGame();

    for (const [label, customId, userId] of [
      ['empty target', 'actforge:', forger],
      ['missing colon/target', 'actforge', forger],
      ['unknown modal prefix', 'bogus:xyz', forger],
      ['another player submits the forger form', `actforge:${target}`, target],
      ['stranger submits', `actforge:${target}`, 'stranger'],
    ]) {
      const before = calls.length;
      const modal = interaction({ type: 'modal', customId, userId, modalText: 'Seer' });
      await router.handle(modal);
      assert.equal(calls.length, before, `${label}: no submit`);
      assert.match(
        lastContent(modal),
        /no longer active|not yours|not in this game/i,
        `${label}: refused ephemerally`,
      );
    }
    assert.equal(store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);

    // A forger spoofing a nonexistent target id in the modal customId: the
    // router forwards it and manager.submit is the guard that refuses it —
    // nothing is stored.
    const ghost = interaction({ type: 'modal', customId: 'actforge:ghost999', userId: forger, modalText: 'Seer' });
    await router.handle(ghost);
    assert.equal(calls.length, 1, 'spoofed target reaches submit (manager is the guard)');
    assert.deepEqual(calls[0].targets, ['ghost999']);
    assert.match(lastContent(ghost), /is not in this game — pick someone who is playing\./);
    assert.equal(store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);

    // Self-target spoof: likewise refused by manager.submit, nothing stored.
    const before = calls.length;
    const self = interaction({ type: 'modal', customId: `actforge:${forger}`, userId: forger, modalText: 'Seer' });
    await router.handle(self);
    assert.equal(calls.length, before + 1);
    assert.match(lastContent(self), /You can't target yourself/);
    assert.equal(store.getAction(`guild:${GUILD}`, 1, 'forge', forger), null);
  });

  it('act:forge from another player, or with no value, never opens a modal', async () => {
    const { router, forger, target } = await forgerGame();
    const other = target;

    const foreign = interaction({ type: 'select', customId: 'act:forge', values: [target], userId: other });
    await router.handle(foreign);
    assert.equal(foreign.modals.length, 0);
    assert.match(lastContent(foreign), /That action is not yours\./);

    const empty = interaction({ type: 'select', customId: 'act:forge', values: [], userId: forger });
    await router.handle(empty);
    assert.equal(empty.modals.length, 0);
    assert.match(lastContent(empty), /Pick a target first\./);
  });
});

describe('router dispatch refuses foreign/malformed panel components', () => {
  it('foreign act:/actadd:/actmode:/actgo: components submit nothing', async () => {
    const h = await startedGame({
      players: ['u1', 'u2', 'u3', 'u4', 'u5'],
      roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'],
    });
    const doctor = h.userWith('doctor');
    const calls = spySubmit(h.manager);

    const cases = [
      ['act: unknown ability', interaction({ type: 'select', customId: 'act:bogus', values: ['u1'], userId: doctor })],
      ['act: foreign ability', interaction({ type: 'select', customId: 'act:inspect', values: ['u1'], userId: doctor })],
      ['actadd: foreign ability', interaction({ type: 'select', customId: 'actadd:investigate', values: ['u1'], userId: doctor })],
      ['actdone: no picks + foreign', interaction({ type: 'button', customId: 'actdone:investigate', userId: doctor })],
      ['actmode: bad mode value', interaction({ type: 'button', customId: 'actmode:witch:save', userId: doctor })],
      ['actgo: foreign confirm', interaction({ type: 'button', customId: 'actgo:trap', userId: doctor })],
      ['garbage button', interaction({ type: 'button', customId: 'totally-bogus', userId: doctor })],
    ];
    for (const [label, ix] of cases) {
      await h.router.handle(ix);
      assert.equal(calls.length, 0, `${label}: no submit`);
      assert.equal(ix.modals.length, 0, `${label}: no modal`);
      assert.ok(ix.replies.length >= 1, `${label}: answered ephemerally`);
    }

    const unknown = interaction({ type: 'select', customId: 'act:bogus', values: ['u1'], userId: doctor });
    await h.router.handle(unknown);
    assert.match(lastContent(unknown), /There is no such action as "bogus"/);

    const foreignMode = interaction({ type: 'button', customId: 'actmode:witch:curse', userId: doctor });
    await h.router.handle(foreignMode);
    assert.match(lastContent(foreignMode), /That action is not yours\./);
    assert.equal(calls.length, 0);
  });
});
