// tests/sticky-frame.test.mjs -- sticky Wolf Shaman frame: engine + runtime.
//
// Engine (pure resolveNight): the frame is STICKY. It is persisted at
// state.flags.framed, survives nights with no frame submission, is replaced
// when the Framer switches target, is removed only by FRAME_CLEAR_ID from a
// living Framer, and persists literally after the Framer dies. A framed
// player reads as a Wolf to Seer inspect and Detective investigate, while
// Wolf Seer sniff always returns the exact role. Framing a real wolf (or a
// collaborator) never inverts any read.
//
// Runtime (GameManager): ABILITIES.frame is a night ability with
// allowDay: true. A day-time submit arms the COMING night (run.night + 1),
// exactly like douse; a night submit lands on the current night. /myrole
// exposes the sticky frame state (panel line + Remove frame button
// actclear:frame) and a clear submit empties flags.framed at the next dawn.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveNight } from '../src/engine/resolver.js';
import { FRAME_CLEAR_ID } from '../src/engine/roles.js';
import { openDb } from '../src/store/db.js';
import { GameManager, ABILITIES } from '../src/runtime/game.js';

// ---------------------------------------------------------------- engine ---

const P = (id, role, alive = true) => ({ id, role, alive });
const step3 = (out) => out.audit.filter((a) => a.step === 3).map((a) => a.event);

// Enough living players (incl. a pack killer wolf) that wincheck never ends
// the game mid-sequence: 1 killer wolf + framer + seer + detective + wolf
// seer + four villagers.
function stickyState() {
  return {
    night: 1,
    players: [
      P('s', 'seer'),
      P('dt', 'detective'),
      P('f', 'wolf-shaman'),
      P('w', 'wolf'),
      P('ws', 'wolf-seer'),
      P('a', 'villager'),
      P('b', 'villager'),
      P('c', 'villager'),
      P('d', 'villager'),
    ],
    flags: {},
  };
}

describe('sticky frame engine (resolveNight)', () => {
  it('set -> persist -> switch -> clear across nights, seen by Seer and Detective', () => {
    const state = stickyState();

    // Night 1: frame A. Seer and Detective both read A as a wolf.
    let out = resolveNight(state, {
      frames: 'a',
      inspects: { actor: 's', target: 'a' },
      investigates: { actor: 'dt', targets: ['a', 'c', 'd'] },
    });
    assert.deepEqual(state.flags.framed, ['a'], 'night 1 frame persisted in flags');
    assert.equal(out.results.seer.a, 'Wolf', 'seer reads framed A as Wolf');
    assert.equal(out.results.detective.a, 'Yes', "detective's trio verdict is Yes with framed A in it");
    assert.ok(step3(out).includes('frame'), `audit step 3 has frame: ${step3(out)}`);

    // Night 2: NO frame action at all. The frame sticks.
    state.night = 2;
    out = resolveNight(state, {
      inspects: { actor: 's', target: 'a' },
      investigates: { actor: 'dt', targets: ['a', 'c', 'd'] },
    });
    assert.deepEqual(state.flags.framed, ['a'], 'night 2: frame persisted with no submission');
    assert.equal(out.results.seer.a, 'Wolf', 'seer still reads A as Wolf on night 2');
    assert.equal(out.results.detective.a, 'Yes', 'detective still Yes on night 2');
    assert.ok(step3(out).includes('frame-persist'), `audit step 3 has frame-persist: ${step3(out)}`);

    // Night 3: switch the frame to B. A reads clean again, B reads Wolf.
    state.night = 3;
    out = resolveNight(state, {
      frames: ['b'],
      inspects: [
        { actor: 's', target: 'a' },
        { actor: 's', target: 'b' },
      ],
      investigates: { actor: 'dt', targets: ['b', 'c', 'd'] },
    });
    assert.deepEqual(state.flags.framed, ['b'], 'night 3: switch replaced A with B');
    assert.equal(out.results.seer.a, 'Not Wolf', 'A no longer reads Wolf after the switch');
    assert.equal(out.results.seer.b, 'Wolf', 'B reads Wolf after the switch');
    assert.equal(out.results.detective.b, 'Yes', 'detective trio with B is Yes');

    // Night 4: clear with FRAME_CLEAR_ID. Nobody is framed any more.
    state.night = 4;
    out = resolveNight(state, {
      frames: FRAME_CLEAR_ID,
      inspects: { actor: 's', target: 'b' },
      investigates: { actor: 'dt', targets: ['b', 'c', 'd'] },
    });
    assert.deepEqual(state.flags.framed, [], 'night 4: clear emptied flags.framed');
    assert.equal(out.results.seer.b, 'Not Wolf', 'B reads clean after the clear');
    assert.equal(out.results.detective.b, 'No', 'detective trio without a frame is No');
    assert.ok(step3(out).includes('frame-cleared'), `audit step 3 has frame-cleared: ${step3(out)}`);
  });

  it('Wolf Seer sniff returns the exact role; framing a real wolf changes nothing', () => {
    const state = {
      night: 1,
      players: [
        P('s', 'seer'),
        P('f', 'wolf-shaman'),
        P('w', 'wolf'),
        P('ws', 'wolf-seer'),
        P('col', 'collaborator'),
        P('a', 'villager'),
        P('c', 'villager'),
        P('d', 'villager'),
      ],
      flags: {},
    };

    // Night 1: framed villager sniffs as exactly 'villager', never 'Wolf'.
    let out = resolveNight(state, {
      frames: 'a',
      inspects: { actor: 's', target: 'a' },
      sniffs: { actor: 'ws', target: 'a' },
    });
    assert.equal(out.results.seer.a, 'Wolf', 'seer is fooled by the frame');
    assert.equal(out.results.wolfSeer.a, 'villager', 'wolf seer sniff is unaffected by framing');

    // Night 2: frame the actual wolf. No inversion anywhere: seer still
    // reads Wolf (as an unframed wolf would), sniff gets the exact role,
    // and the old frame on A is gone (switch replaces).
    state.night = 2;
    out = resolveNight(state, {
      frames: 'w',
      inspects: [
        { actor: 's', target: 'w' },
        { actor: 's', target: 'a' },
      ],
      sniffs: { actor: 'ws', target: 'w' },
    });
    assert.deepEqual(state.flags.framed, ['w']);
    assert.equal(out.results.seer.w, 'Wolf', 'framing a real wolf does not invert the seer read');
    assert.equal(out.results.seer.a, 'Not Wolf', 'switching the frame off A cleans A');
    assert.equal(out.results.wolfSeer.w, 'wolf', 'sniff of a framed wolf is the exact role');

    // Night 3: frame the Collaborator. Seer is forced to Wolf (frame always
    // forces Wolf) even though a Collaborator normally reads Not Wolf;
    // sniff still returns the exact role.
    state.night = 3;
    out = resolveNight(state, {
      frames: 'col',
      inspects: { actor: 's', target: 'col' },
      sniffs: { actor: 'ws', target: 'col' },
    });
    assert.deepEqual(state.flags.framed, ['col']);
    assert.equal(out.results.seer.col, 'Wolf', 'frame forces a Wolf read on the Collaborator');
    assert.equal(out.results.wolfSeer.col, 'collaborator', 'sniff of a framed collaborator is exact');
  });

  it('dead framer: the frame persists literally and late submissions are ignored', () => {
    const state = stickyState();

    // Night 1: frame A while the framer lives.
    resolveNight(state, { frames: 'a' });
    assert.deepEqual(state.flags.framed, ['a']);

    // The framer dies. Night 2: a switch attempt to B is ignored (no living
    // framer) and A still reads Wolf.
    state.players.find((p) => p.id === 'f').alive = false;
    state.night = 2;
    let out = resolveNight(state, {
      frames: 'b',
      inspects: { actor: 's', target: 'a' },
    });
    assert.deepEqual(state.flags.framed, ['a'], 'dead framer: submission ignored, frame unchanged');
    assert.equal(out.results.seer.a, 'Wolf', 'frame persists literally after the framer dies');
    assert.ok(step3(out).includes('frame-ignored'), `audit step 3 has frame-ignored: ${step3(out)}`);

    // Night 3: even a clear from beyond the grave does nothing.
    state.night = 3;
    out = resolveNight(state, {
      frames: FRAME_CLEAR_ID,
      inspects: { actor: 's', target: 'a' },
    });
    assert.deepEqual(state.flags.framed, ['a'], 'dead framer cannot clear the frame');
    assert.equal(out.results.seer.a, 'Wolf');
    assert.ok(step3(out).includes('frame-ignored'), `audit step 3 has frame-ignored: ${step3(out)}`);

    // A framer who is dead before any frame exists sets nothing.
    const still = stickyState();
    still.players.find((p) => p.id === 'f').alive = false;
    out = resolveNight(still, {
      frames: 'a',
      inspects: { actor: 's', target: 'a' },
    });
    assert.deepEqual(still.flags.framed, [], 'no living framer: no frame is set');
    assert.equal(out.results.seer.a, 'Not Wolf');
    assert.ok(step3(out).includes('frame-ignored'), `audit step 3 has frame-ignored: ${step3(out)}`);
  });

  it('haunted framer: frame-blocked leaves the sticky frame unchanged', () => {
    const state = {
      night: 1,
      players: [
        P('s', 'seer'),
        P('f', 'wolf-shaman'),
        P('n', 'nightmare-wolf'),
        P('w', 'wolf'),
        P('a', 'villager'),
        P('b', 'villager'),
        P('c', 'villager'),
      ],
      flags: {},
    };
    resolveNight(state, { frames: 'a' });
    assert.deepEqual(state.flags.framed, ['a']);

    state.night = 2;
    const out = resolveNight(state, {
      frames: 'b',
      haunts: 'f',
      inspects: [
        { actor: 's', target: 'a' },
        { actor: 's', target: 'b' },
      ],
    });
    assert.deepEqual(state.flags.framed, ['a'], 'blocked switch does not move the frame');
    assert.equal(out.results.seer.a, 'Wolf', 'old frame still live after the block');
    assert.equal(out.results.seer.b, 'Not Wolf', 'blocked switch target reads clean');
    assert.ok(step3(out).includes('frame-blocked'), `audit step 3 has frame-blocked: ${step3(out)}`);
  });
});

// --------------------------------------------------------------- runtime ---

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function fakeIo() {
  let n = 0;
  return {
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send() { n += 1; return `msg-${n}`; },
    async editMessage() {},
    async dm() { return true; },
    async setSilence() { return true; },
    async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a', dead: 'd', player: 'p' }; },
    async displayNames(ids) { return Object.fromEntries(ids.map((id) => [id, `Player ${String(id).replace(/^u/, '')}`])); },
  };
}

const RUNTIME_ROLES = ['wolf', 'wolf-shaman', 'seer', 'detective', 'villager', 'villager'];

async function runtimeGame() {
  const store = openDb(':memory:');
  const manager = new GameManager({
    store, io: fakeIo(), clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }), log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of ['u2', 'u3', 'u4', 'u5', 'u6']) await manager.join(GUILD, p);
  const res = await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: RUNTIME_ROLES } });
  assert.equal(res.ok, true, res.content);
  const players = store.getPlayers(`guild:${GUILD}`);
  const withRole = (id) => players.find((p) => String(p.role).split(':')[0] === id);
  return { store, manager, withRole };
}

const framedFlag = (manager) => manager._game(GUILD).settings.flags.framed;

describe('sticky frame runtime (day/night GameManager)', () => {
  it('frame ability is night-phase with allowDay, and a day submit arms the coming night', async () => {
    assert.equal(ABILITIES.frame.phase, 'night');
    assert.equal(ABILITIES.frame.allowDay, true);

    const h = await runtimeGame();
    const framer = h.withRole('wolf-shaman').userId;
    const victim = h.withRole('villager').userId;
    const gid = h.manager.gameIdFor(GUILD);

    // Day phase: the framer still sees the frame ability.
    h.store.markPhase(`guild:${GUILD}`, 'day');
    const night = h.manager._run(h.manager._game(GUILD)).night ?? 1;
    const names = h.manager.abilitiesFor(GUILD, framer).map((a) => a.name);
    assert.ok(names.includes('frame'), `day abilitiesFor includes frame: ${names}`);

    // Day submit: accepted, confirmation names the sticky frame + coming night.
    const res = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [victim] });
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /sticky/i, 'confirmation mentions the sticky frame');
    assert.match(res.content, /coming night/i, 'confirmation says it lands on the coming night');

    // Stored under the COMING night only; nothing under the current run night.
    const stored = h.store.getAction(gid, night + 1, 'frame', framer);
    assert.ok(stored, 'day frame stored for the coming night');
    assert.equal(stored.targetId, victim);
    assert.equal(h.store.getAction(gid, night, 'frame', framer), null, 'no frame action under the current night');

    // The day rollover keeps it, and dawn (no mauls, no deaths) applies it.
    await h.manager.resolveDay(GUILD);
    assert.ok(h.store.getAction(gid, night + 1, 'frame', framer), 'day frame survived the day rollover');
    const dawn = await h.manager.resolveDawn(GUILD);
    assert.ok(dawn, 'dawn resolved');
    assert.deepEqual(framedFlag(h.manager), [victim], 'flags.framed holds the day-picked target after dawn');
  });

  it('a night-time frame submit still works exactly as before', async () => {
    const h = await runtimeGame();
    const framer = h.withRole('wolf-shaman').userId;
    const victim = h.withRole('villager').userId;
    const gid = h.manager.gameIdFor(GUILD);

    h.store.markPhase(`guild:${GUILD}`, 'night');
    const night = h.manager._run(h.manager._game(GUILD)).night ?? 1;
    assert.ok(
      h.manager.abilitiesFor(GUILD, framer).map((a) => a.name).includes('frame'),
      'night abilitiesFor includes frame',
    );

    const res = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [victim] });
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /sticky/i, 'night confirmation names the sticky frame');
    const stored = h.store.getAction(gid, night, 'frame', framer);
    assert.ok(stored, 'night frame stored under the current night');
    assert.equal(stored.targetId, victim);

    const dawn = await h.manager.resolveDawn(GUILD);
    assert.ok(dawn, 'dawn resolved');
    assert.deepEqual(framedFlag(h.manager), [victim], 'flags.framed holds the night-picked target after dawn');
  });

  it('myrole shows the sticky frame + Remove frame; clearing empties flags.framed', async () => {
    const h = await runtimeGame();
    const framer = h.withRole('wolf-shaman').userId;
    const victim = h.withRole('villager').userId;
    const gid = h.manager.gameIdFor(GUILD);

    // Activate a frame at night 1 dawn.
    h.store.markPhase(`guild:${GUILD}`, 'night');
    const set = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [victim] });
    assert.equal(set.ok, true, set.content);
    await h.manager.resolveDawn(GUILD);
    assert.deepEqual(framedFlag(h.manager), [victim], 'frame is active before myrole');

    // /myrole for the living framer: Frame/sticky copy is visible and the
    // Remove frame button (actclear:frame) is offered.
    const card = await h.manager.myrole({ guildId: GUILD, userId: framer });
    assert.equal(card.ok, true, card.content);
    const panelText = card.panel?.content ?? '';
    assert.match(panelText, /frame/i, `panel mentions Frame:\n${panelText}`);
    assert.match(panelText, /sticky/i, `panel mentions the sticky frame:\n${panelText}`);
    assert.ok(
      (card.panel?.buttons ?? []).some((b) => b.customId === 'actclear:frame'),
      `panel offers Remove frame (actclear:frame): ${JSON.stringify(card.panel?.buttons ?? [])}`,
    );
    assert.match(`${card.content}\n${panelText}`, /frame/i, 'myrole surfaces frame info generically');

    // Clear submit (day phase now): accepted for the coming night.
    const night = h.manager._run(h.manager._game(GUILD)).night ?? 1;
    const clear = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [FRAME_CLEAR_ID] });
    assert.equal(clear.ok, true, clear.content);
    assert.match(clear.content, /clear/i, 'clear confirmation says the frame is cleared');
    assert.match(clear.content, /sticky/i, 'clear confirmation names the sticky frame');
    const stored = h.store.getAction(gid, night + 1, 'frame', framer);
    assert.ok(stored, 'day clear stored for the coming night');
    assert.equal(stored.targetId, FRAME_CLEAR_ID);

    // Resolution empties the flag: B-style set is gone for good.
    await h.manager.resolveDay(GUILD);
    const dawn = await h.manager.resolveDawn(GUILD);
    assert.ok(dawn, 'dawn resolved');
    assert.deepEqual(framedFlag(h.manager), [], 'flags.framed empty after the clear resolves');
  });
});
