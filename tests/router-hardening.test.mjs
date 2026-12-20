// tests/router-hardening.test.mjs — slow component deferral, double-click
// guards, and the GUI-only /act surface (router findings 1, 10 + panel hardening).
//
// Contract after the typed-/act deletion: a bare `/act` opens the action
// panel; stale client-side options carried on the interaction (ability /
// player / target / text / mode) are NEVER submitted. Forger target picks go
// through a modal (`actforge:<targetId>`), and every component/modal id is
// re-validated against the caller's own role before anything is stored.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { createRouter } from '../src/runtime/router.js';
import { ROLE_CHECK_BUTTON_ID } from '../src/discord/interactions.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z'); // 22:00 ET -> night phase

function fakeIo() {
  const calls = { sends: [], dms: [], edits: [] };
  let n = 0;
  return {
    calls,
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { n += 1; return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage(...args) { calls.edits.push(args); },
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

function makeInteraction({
  kind = 'button',
  customId = null,
  commandName = null,
  userId = 'u1',
  admin = false,
  values = [],
  options = {},
  withDeferUpdate = true,
  modalText = null,
} = {}) {
  const calls = { deferReply: [], deferUpdate: 0, reply: [], editReply: [], followUp: [], update: [], showModal: [] };
  const i = {
    guildId: GUILD,
    channelId: 'c',
    user: { id: userId },
    member: { id: userId, permissions: { has: (p) => (p === 'ManageGuild' ? admin : false) } },
    customId,
    commandName,
    values,
    deferred: false,
    replied: false,
    calls,
    options: {
      getSubcommand: () => options.subcommand ?? null,
      getString: (k) => options[k] ?? null,
      getUser: (k) => options[`user_${k}`] ?? null,
      getFocused: () => '',
    },
    fields: modalText == null
      ? undefined
      : { getTextInputValue: (k) => (k === 'forgeRole' ? modalText : '') },
    async deferReply(opts) { calls.deferReply.push(opts); i.deferred = true; },
    async reply(body) { calls.reply.push(body); i.replied = true; return body; },
    async editReply(body) { calls.editReply.push(body); i.replied = true; return body; },
    async followUp(body) { calls.followUp.push(body); return body; },
    async update(body) { calls.update.push(body); i.replied = true; return body; },
    async showModal(body) { calls.showModal.push(body); i.replied = true; return body; },
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select',
    isModalSubmit: () => kind === 'modal',
    isAutocomplete: () => false,
    isFromMessage: () => kind === 'button' || kind === 'select',
  };
  if (withDeferUpdate) {
    i.deferUpdate = async () => { calls.deferUpdate += 1; i.deferred = true; };
  }
  return i;
}

async function setup({ roles = null, start = false, players = ['u1', 'u2', 'u3', 'u4', 'u5'] } = {}) {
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
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of players.slice(1)) await manager.join(GUILD, p);
  if (start && roles) {
    const res = await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
    assert.equal(res.ok, true, res.content);
  }
  const router = createRouter({
    manager,
    io,
    isAdmin: (m) => Boolean(m?.permissions?.has?.('ManageGuild')),
  });
  const listPlayers = () => store.getPlayers(`guild:${GUILD}`);
  const userWith = (roleId) => listPlayers().find((p) => String(p.role).split(':')[0] === roleId)?.userId;
  const actionFor = (ability, actorId) => {
    const night = manager._run(manager._game(GUILD))?.night ?? 1;
    return store.getAction(manager.gameIdFor(GUILD), night, ability, actorId) ?? null;
  };
  return { store, io, manager, router, listPlayers, userWith, actionFor };
}

const answeredText = (i) => [...i.calls.reply, ...i.calls.editReply, ...i.calls.followUp, ...i.calls.update]
  .map((b) => String(b?.content ?? '')).join('\n');

describe('slow button/select interactions defer and answer exactly once', () => {
  it('lobby-join defers ephemerally before joining and answers by editing the ack', async () => {
    const h = await setup();
    const i = makeInteraction({ customId: 'lobby-join', userId: 'u2' });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1, 'join must be deferred');
    assert.ok(i.calls.deferReply[0]?.flags & MessageFlags.Ephemeral, 'ack stays ephemeral');
    assert.equal(i.calls.editReply.length, 1, 'exactly one follow-up reply');
    assert.equal(i.calls.reply.length, 0, 'no late interaction.reply');
    assert.equal(i.calls.followUp.length, 0);
    assert.match(String(i.calls.editReply[0].content), /join/i);
    assert.ok(h.listPlayers().some((p) => p.userId === 'u2'), 'player actually joined');
  });

  it('lobby-leave defers ephemerally and answers once', async () => {
    const h = await setup();
    const i = makeInteraction({ customId: 'lobby-leave', userId: 'u3' });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1);
    assert.ok(i.calls.deferReply[0]?.flags & MessageFlags.Ephemeral);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
    assert.ok(!h.listPlayers().some((p) => p.userId === 'u3'), 'player actually left');
  });

  it('game-start defers before the slow start and double-click answers "already starting"', async () => {
    const h = await setup();
    let starts = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const realStart = h.manager.start.bind(h.manager);
    h.manager.start = async (args) => {
      starts += 1;
      await gate;
      return realStart(args);
    };

    const first = makeInteraction({ customId: 'game-start', userId: 'u1', admin: true });
    const p1 = h.router.handle(first);
    // Second click lands while the first start is still awaiting.
    const second = makeInteraction({ customId: 'game-start', userId: 'u1', admin: true });
    const p2 = h.router.handle(second);
    await new Promise((r) => setImmediate(r));

    assert.equal(starts, 1, 'start runs exactly once');
    assert.match(
      String(second.calls.reply[0]?.content ?? second.calls.editReply[0]?.content ?? ''),
      /already starting/i,
      'second click is told the game is already starting',
    );
    assert.equal(first.calls.deferReply.length, 1, 'the real click deferred');
    assert.ok(first.calls.deferReply[0]?.flags & MessageFlags.Ephemeral);

    release();
    await Promise.all([p1, p2]);
    assert.equal(starts, 1);
    assert.equal(first.calls.editReply.length, 1);
    assert.equal(first.calls.reply.length, 0);
    assert.match(String(second.calls.reply[0]?.content ?? second.calls.editReply[0]?.content ?? ''), /already starting/i);
    assert.equal(second.calls.editReply.length, 0, 'second click does not double-answer');

    // Once the first run has settled the guard releases for a later attempt.
    let later = 0;
    h.manager.start = async () => { later += 1; return { ok: false, content: 'Game already started.' }; };
    const third = makeInteraction({ customId: 'game-start', userId: 'u1', admin: true });
    await h.router.handle(third);
    assert.equal(later, 1, 'guard did not wedge the button');
    assert.doesNotMatch(String(third.calls.editReply[0]?.content ?? ''), /already starting/i);
  });

  it('concurrent same-user lobby clicks are guarded to one mutation', async () => {
    const h = await setup();
    let joins = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const realJoin = h.manager.join.bind(h.manager);
    h.manager.join = async (guildId, userId) => {
      joins += 1;
      await gate;
      return realJoin(guildId, userId);
    };

    const first = makeInteraction({ customId: 'lobby-join', userId: 'u2' });
    const p1 = h.router.handle(first);
    const second = makeInteraction({ customId: 'lobby-join', userId: 'u2' });
    const p2 = h.router.handle(second);
    await new Promise((r) => setImmediate(r));

    assert.equal(joins, 1, 'join runs once');
    assert.match(String(second.calls.reply[0]?.content ?? second.calls.editReply[0]?.content ?? ''), /already/i);
    release();
    await Promise.all([p1, p2]);
    assert.equal(joins, 1);
    assert.equal(first.calls.editReply.length, 1);
  });

  it('game-cancel defers ephemerally and answers once', async () => {
    const h = await setup();
    const i = makeInteraction({ customId: 'game-cancel', userId: 'u1', admin: true });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1);
    assert.ok(i.calls.deferReply[0]?.flags & MessageFlags.Ephemeral);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
  });

  it('werewolf:check-role defers before building the panel and edits the ack', async () => {
    const h = await setup({ start: true, roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const i = makeInteraction({ customId: ROLE_CHECK_BUTTON_ID, userId: 'u2' });
    await h.router.handle(i);

    assert.equal(i.calls.deferReply.length, 1);
    assert.ok(i.calls.deferReply[0]?.flags & MessageFlags.Ephemeral);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
    assert.ok(Array.isArray(i.calls.editReply[0].components));
  });

  it('action-panel mode button defers update and edits the panel exactly once', async () => {
    const h = await setup({ start: true, roles: ['wolf', 'witch', 'doctor', 'villager', 'villager'] });
    const witch = h.userWith('witch');
    const i = makeInteraction({ customId: 'actmode:witch:curse', userId: witch });
    await h.router.handle(i);

    assert.equal(i.calls.deferUpdate, 1, 'slow displayNames panel work deferred via deferUpdate');
    assert.equal(i.calls.deferReply.length, 0);
    assert.equal(i.calls.editReply.length, 1, 'original panel edited exactly once');
    assert.equal(i.calls.update.length, 0);
    assert.equal(i.calls.reply.length, 0);
    assert.ok(i.calls.editReply[0].components.length > 0);
  });

  it('action-panel select defers update, submits, and edits the confirmation once', async () => {
    const h = await setup({ start: true, roles: ['wolf', 'witch', 'doctor', 'villager', 'villager'] });
    const witch = h.userWith('witch');
    const target = h.listPlayers().find((p) => p.userId !== witch && p.alive).userId;
    const i = makeInteraction({
      kind: 'select',
      customId: 'act:witch',
      userId: witch,
      values: [`curse:${target}`],
    });
    await h.router.handle(i);

    assert.equal(i.calls.deferUpdate, 1);
    assert.equal(i.calls.editReply.length, 1);
    assert.equal(i.calls.reply.length, 0);
    assert.match(String(i.calls.editReply[0].content), /curse|charge|ward/i);
  });
});

describe('GUI-only /act: stale typed options never submit', () => {
  it('a replayed /act carrying ability/target/text/mode options only opens the panel', async () => {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const forger = h.userWith('forger-wolf');
    const target = h.listPlayers().find((p) => p.userId !== forger && p.alive).userId;
    const i = makeInteraction({
      kind: 'command',
      commandName: 'act',
      userId: forger,
      options: {
        ability: 'forge',
        player: `Villager ${target.replace(/^u/, '')}`,
        text: 'Seer',
        mode: 'curse',
        user_target: { id: target },
        user_player: { id: target },
      },
    });
    await h.router.handle(i);

    assert.equal(i.calls.editReply.length, 1);
    const content = String(i.calls.editReply[0].content);
    assert.match(content, /Action panel/);
    assert.doesNotMatch(content, /revealed as the role you wrote/i, 'no forge confirmation was produced');
    assert.equal(h.actionFor('forge', forger), null, 'stale typed options must not store a forge action');
    assert.equal(i.calls.showModal.length, 0, 'the modal opens only from a panel select, never from /act options');
  });

  it('stale typed options aimed at another ability still open the caller panel and store nothing', async () => {
    const h = await setup({ start: true, roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const seer = h.userWith('seer');
    const target = h.listPlayers().find((p) => p.userId !== seer && p.alive).userId;
    const i = makeInteraction({
      kind: 'command',
      commandName: 'act',
      userId: seer,
      options: { ability: 'inspect', text: 'x', mode: 'curse', user_target: { id: target } },
    });
    await h.router.handle(i);

    assert.match(String(i.calls.editReply[0].content), /Action panel/);
    assert.equal(h.actionFor('inspect', seer), null, 'a typed replay must not submit an inspect');
  });

  it('the legacy /forge command is not wired and stores nothing', async () => {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const forger = h.userWith('forger-wolf');
    const target = h.listPlayers().find((p) => p.userId !== forger && p.alive).userId;
    const i = makeInteraction({
      kind: 'command',
      commandName: 'forge',
      userId: forger,
      options: { player: `Villager ${target.replace(/^u/, '')}`, text: 'Seer', user_target: { id: target } },
    });
    await h.router.handle(i);

    assert.match(answeredText(i), /not wired yet/);
    assert.equal(h.actionFor('forge', forger), null);
  });
});

describe('panel component hardening: foreign, unknown, malformed and expired ids', () => {
  // One shared game: forger-wolf u?, seer, doctor, detective, villager.
  async function panelGame() {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'detective', 'villager'] });
    return {
      ...h,
      forger: h.userWith('forger-wolf'),
      seer: h.userWith('seer'),
      doctor: h.userWith('doctor'),
      detective: h.userWith('detective'),
      villager: h.userWith('villager'),
    };
  }

  const refusedCases = [
    // [label, interaction args, expected refusal pattern]
    ['actpage with a foreign ability (villager paging heal)', { kind: 'button', customId: 'actpage:heal:-:1', userId: 'villager' }, /not yours/],
    ['actpage from a user who is not in the game', { kind: 'button', customId: 'actpage:heal:-:1', userId: 'stranger' }, /not in this game/],
    ['actpage missing its page segment', { kind: 'button', customId: 'actpage:heal', userId: 'doctor' }, /no longer active/],
    ['actpage with an empty mode segment', { kind: 'button', customId: 'actpage:heal::1', userId: 'doctor' }, /no longer active/],
    ['actpage with a bogus ability', { kind: 'button', customId: 'actpage:bogus:-:0', userId: 'doctor' }, /no such action/],
    ['act button with a bogus ability', { kind: 'button', customId: 'act:bogus', userId: 'doctor' }, /no such action/],
    ['act select with a bogus ability', { kind: 'select', customId: 'act:bogus', userId: 'doctor', values: ['u1'] }, /no such action/],
    ['act:heal:extra trailing segment', { kind: 'button', customId: 'act:heal:extra', userId: 'doctor' }, /no longer active/],
    ['garbage customId', { kind: 'button', customId: 'actseen:heal', userId: 'doctor' }, /no longer active/],
    ['actdone with a foreign ability (doctor confirming investigate)', { kind: 'button', customId: 'actdone:investigate', userId: 'doctor' }, /not yours/],
    ['actdone from a user who is not in the game', { kind: 'button', customId: 'actdone:investigate', userId: 'stranger' }, /not in this game/],
    ['actadd with a foreign ability (doctor adding investigates)', { kind: 'select', customId: 'actadd:investigate', userId: 'doctor', values: ['u1'] }, /not yours/],
    ['actadd from a user who is not in the game', { kind: 'select', customId: 'actadd:investigate', userId: 'stranger', values: ['u1'] }, /not in this game/],
    ['act select with another role ability (doctor inspecting)', { kind: 'select', customId: 'act:inspect', userId: 'doctor', values: ['u1'] }, /not yours/],
    ['actforge delivered as a button instead of a modal', { kind: 'button', customId: 'actforge:u1', userId: 'forger' }, /no longer active/],
  ];

  for (const [label, args, pattern] of refusedCases) {
    it(`refuses ${label}`, async () => {
      const h = await panelGame();
      const resolved = { ...args, userId: h[args.userId] ?? args.userId };
      const i = makeInteraction(resolved);
      await h.router.handle(i);

      assert.equal(i.calls.editReply.length + i.calls.update.length, 0, 'a refused component never re-renders the panel');
      assert.equal(i.calls.showModal.length, 0, 'a refused component never opens a modal');
      assert.match(answeredText(i), pattern);
      // Nothing was submitted on the caller's behalf by any of these ids.
      assert.equal(h.actionFor('heal', h.doctor), null);
      assert.equal(h.actionFor('investigate', h.detective), null);
      assert.equal(h.actionFor('inspect', h.doctor), null);
      assert.equal(h.actionFor('forge', h.forger), null);
    });
  }

  it('an expired (cooldown) ability component is refused and stores nothing', async () => {
    const h = await setup({ start: true, roles: ['nightmare-wolf', 'seer', 'doctor', 'villager', 'villager'] });
    const wolf = h.userWith('nightmare-wolf');
    const target = h.listPlayers().find((p) => p.userId !== wolf && p.alive).userId;
    h.manager._patchRun(GUILD, { night: 3 });
    h.manager._patchFlags(GUILD, { lastUse: { [`haunt:${wolf}`]: 2 } });
    const i = makeInteraction({ kind: 'select', customId: 'act:haunt', userId: wolf, values: [target] });
    await h.router.handle(i);

    assert.match(answeredText(i), /still spent|wait|later|again/i);
    assert.equal(h.store.getAction(h.manager.gameIdFor(GUILD), 3, 'haunt', wolf) ?? null, null);
  });

  it('legit actadd/actdone still work: picks accumulate, then a bare confirm refuses cleanly', async () => {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'detective', 'villager'] });
    const detective = h.userWith('detective');
    const others = h.listPlayers().filter((p) => p.userId !== detective && p.alive).map((p) => p.userId);

    const bare = makeInteraction({ kind: 'button', customId: 'actdone:investigate', userId: detective });
    await h.router.handle(bare);
    assert.match(answeredText(bare), /Pick at least one target first/);

    const add = makeInteraction({ kind: 'select', customId: 'actadd:investigate', userId: detective, values: [others[0]] });
    await h.router.handle(add);
    assert.equal(add.calls.deferUpdate, 1, 'legit actadd re-renders via deferUpdate');
    assert.equal(add.calls.editReply.length, 1);
    assert.match(String(add.calls.editReply[0].content), /Action panel/);
  });

  it('a huge actpage page number is clamped to a live page instead of crashing', async () => {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'detective', 'villager'] });
    const doctor = h.userWith('doctor');
    const i = makeInteraction({ kind: 'button', customId: 'actpage:heal:-:999', userId: doctor });
    await h.router.handle(i);

    assert.equal(i.calls.deferUpdate, 1);
    assert.equal(i.calls.editReply.length, 1);
    assert.match(String(i.calls.editReply[0].content), /Action panel/);
  });
});

describe('forger modal flow', () => {
  async function forgerGame() {
    const h = await setup({ start: true, roles: ['forger-wolf', 'seer', 'doctor', 'detective', 'villager'] });
    return {
      ...h,
      forger: h.userWith('forger-wolf'),
      seer: h.userWith('seer'),
      doctor: h.userWith('doctor'),
      detective: h.userWith('detective'),
      villager: h.userWith('villager'),
    };
  }

  it('panel select calls showModal with actforge:<targetId> and stores nothing yet', async () => {
    const h = await forgerGame();
    const i = makeInteraction({ kind: 'select', customId: 'act:forge', userId: h.forger, values: [h.villager] });
    await h.router.handle(i);

    assert.equal(i.calls.showModal.length, 1, 'forger select must open the role modal');
    const modal = i.calls.showModal[0];
    const json = typeof modal?.toJSON === 'function' ? modal.toJSON() : modal;
    assert.equal(json.custom_id, `actforge:${h.villager}`);
    assert.equal(h.actionFor('forge', h.forger), null, 'nothing is stored until the modal submits');
  });

  it('a valid modal submit stores the forge against the modal target', async () => {
    const h = await forgerGame();
    const i = makeInteraction({ kind: 'modal', customId: `actforge:${h.villager}`, userId: h.forger, modalText: 'Seer' });
    await h.router.handle(i);

    assert.match(answeredText(i), /revealed as the role you wrote/);
    const action = h.actionFor('forge', h.forger);
    assert.ok(action, 'forge action stored');
    assert.equal(action.targetId, h.villager);
    assert.equal(action.payload.text, 'Seer');
  });

  it('modal text is stored raw but sanitized/escaped where rendered at death', async () => {
    const h = await forgerGame();
    const i = makeInteraction({
      kind: 'modal',
      customId: `actforge:${h.doctor}`,
      userId: h.forger,
      modalText: '**@everyone** Wizard',
    });
    await h.router.handle(i);
    assert.match(answeredText(i), /revealed as the role you wrote/);

    const reveal = h.manager._deathReveal(GUILD, { id: h.doctor, role: 'doctor' }, [
      { target: h.doctor, text: '**@everyone** Wizard', mode: 'replace' },
    ]);
    assert.equal(reveal.forged, true);
    assert.ok(!reveal.displayWords.includes('@everyone'), 'the ping token must not survive rendering');
    assert.ok(!reveal.displayWords.includes('**'), 'rendered forged text must be Markdown-escaped');
    assert.ok(reveal.displayWords.includes('Wizard'), 'the forged role text is still readable');
  });

  it('a whitespace-only modal submission is refused and stores nothing', async () => {
    const h = await forgerGame();
    const i = makeInteraction({ kind: 'modal', customId: `actforge:${h.doctor}`, userId: h.forger, modalText: '   ' });
    await h.router.handle(i);

    assert.match(answeredText(i), /cannot be empty/);
    assert.equal(h.actionFor('forge', h.forger), null);
  });

  const modalRefusals = [
    ['foreign user (seer forging)', 'seer', (h) => `actforge:${h.villager}`, /not yours/],
    ['user not in the game', 'stranger', (h) => `actforge:${h.villager}`, /not in this game/],
    ['self-target spoof (forger forging themselves)', 'forger', (h) => `actforge:${h.forger}`, /can't target yourself/i],
    ['nonexistent target spoof', 'forger', () => 'actforge:ghost-user', /not in this game/],
    ['empty target segment', 'forger', () => 'actforge:', /no longer active/],
    ['missing colon', 'forger', () => 'actforge', /no longer active/],
    ['foreign prefix', 'forger', (h) => `forge:${h.villager}`, /no longer active/],
  ];
  for (const [label, who, idFor, pattern] of modalRefusals) {
    it(`refuses a modal with ${label} and stores nothing`, async () => {
      const h = await forgerGame();
      const userId = h[who] ?? who;
      const i = makeInteraction({ kind: 'modal', customId: idFor(h), userId, modalText: 'Seer' });
      await h.router.handle(i);

      assert.match(answeredText(i), pattern);
      assert.equal(h.actionFor('forge', h.forger), null, 'a refused modal must not store a forge');
    });
  }
});
