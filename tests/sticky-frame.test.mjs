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
import { readFileSync } from 'node:fs';
import { GameManager, ABILITIES } from '../src/runtime/game.js';
import { buildActionPanel } from '../src/runtime/actionPanel.js';
import { ROLE_DETAILS } from '../src/social/roleDescriptions.js';
import { roleBrief } from '../src/social/briefs.js';
import { ROLE_CARDS } from '../src/social/help.js';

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

  it('A1: a dead sticky target is auto-pruned; a later revive does not restore the frame', () => {
    const state = stickyState();
    resolveNight(state, { frames: 'a' });
    assert.deepEqual(state.flags.framed, ['a']);

    // A is mauled elsewhere / dies off-resolution. Next night, no frame
    // action at all: the seed is pruned with an audited frame-cleared.
    state.players.find((p) => p.id === 'a').alive = false;
    state.night = 2;
    let out = resolveNight(state, { inspects: { actor: 's', target: 'a' } });
    assert.deepEqual(state.flags.framed, [], 'dead framed target pruned from the sticky slot');
    assert.ok(step3(out).includes('frame-cleared'), `audit step 3 has frame-cleared: ${step3(out)}`);

    // A revives later. The frame is gone for good; the Seer reads clean.
    state.players.find((p) => p.id === 'a').alive = true;
    state.night = 3;
    out = resolveNight(state, { inspects: { actor: 's', target: 'a' } });
    assert.deepEqual(state.flags.framed, [], 'revived target does not regain the frame');
    assert.equal(out.results.seer.a, 'Not Wolf', 'revived A reads clean to the Seer');
  });

  it('A3: two framers, one haunted: haunted-only picks are blocked; unblocked picks never union', () => {
    const players = [
      P('s', 'seer'), P('f1', 'wolf-shaman'), P('f2', 'wolf-shaman'),
      P('n', 'nightmare-wolf'), P('w', 'wolf'),
      P('a', 'villager'), P('b', 'villager'), P('c', 'villager'), P('d', 'villager'),
    ];
    const state = { night: 1, players, flags: {} };
    resolveNight(state, { frames: { actor: 'f1', target: 'a' } });
    assert.deepEqual(state.flags.framed, ['a']);

    // Only the haunted Framer submits: blocked, old frame untouched.
    state.night = 2;
    let out = resolveNight(state, {
      frames: { actor: 'f2', target: 'b' },
      haunts: 'f2',
      inspects: { actor: 's', target: 'a' },
    });
    assert.deepEqual(state.flags.framed, ['a'], 'haunted framer pick leaves the old frame');
    assert.ok(step3(out).includes('frame-blocked'), `audit step 3 has frame-blocked: ${step3(out)}`);
    assert.equal(out.results.seer.a, 'Wolf');

    // Both framers submit unblocked picks: last writer wins, never a union.
    state.night = 3;
    out = resolveNight(state, {
      frames: [
        { actor: 'f1', target: 'a' },
        { actor: 'f2', target: 'b' },
      ],
      inspects: [
        { actor: 's', target: 'a' },
        { actor: 's', target: 'b' },
      ],
    });
    assert.equal(state.flags.framed.length, 1, 'two picks never union into two framed targets');
    assert.deepEqual(state.flags.framed, ['b'], 'last valid pick wins');
    assert.equal(out.results.seer.b, 'Wolf');
  });

  it('A3: a self-frame pick from a valid actor clears the sticky frame (parity)', () => {
    const state = stickyState();
    resolveNight(state, { frames: { actor: 'f', target: 'a' } });
    assert.deepEqual(state.flags.framed, ['a']);

    state.night = 2;
    const out = resolveNight(state, {
      frames: { actor: 'f', target: 'f' },
      inspects: [
        { actor: 's', target: 'a' },
        { actor: 's', target: 'f' },
      ],
    });
    assert.deepEqual(state.flags.framed, [], 'self-frame clears rather than retaining the old target');
    assert.equal(out.results.seer.a, 'Not Wolf');
    assert.equal(out.results.seer.f, 'Wolf', 'the Framer still reads Wolf as a wolf, not via a frame');
  });

  it('A3: a mixed clear+pick resolves in order; a final clear emits frame-cleared', () => {
    const state = stickyState();
    resolveNight(state, { frames: { actor: 'f', target: 'a' } });

    state.night = 2;
    let out = resolveNight(state, {
      frames: [
        { actor: 'f', target: 'b' },
        { actor: 'f', target: FRAME_CLEAR_ID },
      ],
      inspects: { actor: 's', target: 'b' },
    });
    assert.deepEqual(state.flags.framed, [], 'final clear wins over an earlier pick');
    assert.ok(step3(out).includes('frame-cleared'), `audit step 3 has frame-cleared: ${step3(out)}`);
    assert.equal(out.results.seer.b, 'Not Wolf');

    // And the reverse order: pick last leaves exactly that target.
    state.night = 3;
    out = resolveNight(state, {
      frames: [
        { actor: 'f', target: FRAME_CLEAR_ID },
        { actor: 'f', target: 'c' },
      ],
    });
    assert.deepEqual(state.flags.framed, ['c'], 'final pick wins over an earlier clear');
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

  it('E1: a dead framed target hides the panel sticky slot (dead-target auto-prune surface)', async () => {
    const h = await runtimeGame();
    const framer = h.withRole('wolf-shaman').userId;
    const victim = h.withRole('villager').userId;
    const gid = h.manager.gameIdFor(GUILD);

    h.store.markPhase(`guild:${GUILD}`, 'night');
    const set = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [victim] });
    assert.equal(set.ok, true, set.content);
    await h.manager.resolveDawn(GUILD);
    assert.deepEqual(framedFlag(h.manager), [victim], 'frame active before the target dies');

    // The framed player dies (e.g. mauled). The panel must not offer a
    // Remove for a corpse; the engine prune audited above clears the slot.
    h.store.setAlive(gid, victim, false);
    const card = await h.manager.myrole({ guildId: GUILD, userId: framer });
    assert.equal(card.ok, true, card.content);
    const panelText = card.panel?.content ?? '';
    assert.match(panelText, /Sticky frame: none set\./, `dead framed target hides the sticky slot:\n${panelText}`);
    assert.ok(
      !(card.panel?.buttons ?? []).some((b) => b.customId === 'actclear:frame'),
      'no Remove frame button is offered for a dead framed target',
    );
  });

  it('E3: a day pick whose target is hanged that day clears the old frame at dawn', async () => {
    const h = await runtimeGame();
    const framer = h.withRole('wolf-shaman').userId;
    const oldVictim = h.withRole('villager').userId;
    const gid = h.manager.gameIdFor(GUILD);

    // Night 1: frame A at dawn.
    h.store.markPhase(`guild:${GUILD}`, 'night');
    await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [oldVictim] });
    await h.manager.resolveDawn(GUILD);
    assert.deepEqual(framedFlag(h.manager), [oldVictim]);

    // Day 2: re-pick B for the coming night, then the village hangs B.
    const dayPick = h.withRole('detective').userId;
    const pick = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [dayPick] });
    assert.equal(pick.ok, true, pick.content);
    for (const p of h.manager._players(GUILD)) {
      if (p.userId === dayPick) continue;
      const v = await h.manager.vote({ guildId: GUILD, voterId: p.userId, targetId: dayPick });
      assert.equal(v.ok, true, v.content);
    }
    await h.manager.resolveDay(GUILD);
    assert.equal(h.manager._player(GUILD, dayPick).alive, false, 'day pick target was hanged');

    // Dawn: the day pick was made while its target lived, but the target is
    // dead now, so the valid Framer's pick clears the old frame instead of
    // keeping A framed.
    const dawn = await h.manager.resolveDawn(GUILD);
    assert.ok(dawn, 'dawn resolved');
    assert.deepEqual(framedFlag(h.manager), [], 'old frame cleared when the day-pick target died that day');
  });

  it('E4: a day Remove frame is honored even though the Framer dies that day', async () => {
    const h = await runtimeGame();
    const framer = h.withRole('wolf-shaman').userId;
    const victim = h.withRole('villager').userId;
    const gid = h.manager.gameIdFor(GUILD);

    // Night 1: frame A at dawn.
    h.store.markPhase(`guild:${GUILD}`, 'night');
    await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [victim] });
    await h.manager.resolveDawn(GUILD);
    assert.deepEqual(framedFlag(h.manager), [victim]);

    // Day 2: Remove frame for the coming night, then the Framer is hanged.
    const clear = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [FRAME_CLEAR_ID] });
    assert.equal(clear.ok, true, clear.content);
    for (const p of h.manager._players(GUILD)) {
      if (p.userId === framer) continue;
      const v = await h.manager.vote({ guildId: GUILD, voterId: p.userId, targetId: framer });
      assert.equal(v.ok, true, v.content);
    }
    await h.manager.resolveDay(GUILD);
    assert.equal(h.manager._player(GUILD, framer).alive, false, 'framer hanged after the day clear');

    // Dawn: the dayPick clear is honored (author was a living Framer at
    // submit time), so the frame is gone even though the Framer is dead.
    const dawn = await h.manager.resolveDawn(GUILD);
    assert.ok(dawn, 'dawn resolved');
    assert.deepEqual(framedFlag(h.manager), [], 'day Remove honored after the Framer died that day');
  });

  it('E5: the dawn-lock window refuses submits and ability checks until cleared', async () => {
    const h = await runtimeGame();
    const framer = h.withRole('wolf-shaman').userId;
    const victim = h.withRole('villager').userId;

    h.store.markPhase(`guild:${GUILD}`, 'night');
    h.manager._patchFlags(GUILD, { resolvingDawn: true });

    const refused = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [victim] });
    assert.equal(refused.ok, false, 'submit refused during the dawn window');
    assert.match(refused.content, /Dawn is resolving/i, refused.content);

    const blocked = h.manager.abilityRefusal(GUILD, framer, 'frame');
    assert.match(String(blocked), /Dawn is resolving/i, 'abilityRefusal names the dawn window');

    h.manager._patchFlags(GUILD, { resolvingDawn: false });
    const allowed = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [victim] });
    assert.equal(allowed.ok, true, allowed.content);
  });

  it('E6: a redundant Remove frame with no active frame is refused', async () => {
    const h = await runtimeGame();
    const framer = h.withRole('wolf-shaman').userId;

    h.store.markPhase(`guild:${GUILD}`, 'night');
    assert.deepEqual(framedFlag(h.manager) ?? [], [], 'no sticky frame is active');
    const res = await h.manager.submit({ guildId: GUILD, actorId: framer, ability: 'frame', targets: [FRAME_CLEAR_ID] });
    assert.equal(res.ok, false, 'redundant Remove refused');
    assert.match(res.content, /No sticky frame is active/i, res.content);
  });
});

describe('sticky frame docs copy pins (round-1 D3)', () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  it('ROLES.md wolf-shaman section states sticky, Remove frame, day/night, and Wolf Seer immunity', () => {
    const md = read('../ROLES.md');
    const start = md.indexOf('#### Wolf Shaman');
    const section = md.slice(start, start + 1600);
    assert.match(section, /sticky/i, 'ROLES.md names the sticky frame');
    assert.match(section, /Remove frame/, 'ROLES.md names Remove frame');
    assert.match(section, /day/i, 'ROLES.md says usable by day');
    assert.match(section, /Wolf Seer/i, 'ROLES.md names the Wolf Seer');
    assert.match(section, /does not fool Wolf Seer/i, 'ROLES.md states the Wolf Seer is not fooled');
  });

  it('roleDescriptions stays within the length budget and names Remove frame + immunity', () => {
    const text = ROLE_DETAILS['wolf-shaman'];
    assert.ok(text.length >= 110 && text.length <= 190, `wolf-shaman brief length ${text.length} within budget`);
    assert.match(text, /Remove frame/, 'description names Remove frame');
    assert.match(text, /Wolf Seer is not fooled/, 'description states the immunity');
  });

  it('help cards: detective names the framed read; wolf-shaman names sticky + immunity', () => {
    const detective = Object.values(ROLE_CARDS.detective).join(' ');
    assert.match(detective, /framed player reads as a Wolf/i, 'detective card states the framed read');
    const shaman = Object.values(ROLE_CARDS['wolf-shaman']).join(' ');
    assert.match(shaman, /frame is sticky/i, 'wolf-shaman card names the sticky frame');
    assert.match(shaman, /does not fool Wolf Seer/i, 'wolf-shaman card states the immunity');
  });

  it('panel verb + teaser: no tonight claim; Bloodhound immunity stated without naming Seer', () => {
    const panel = buildActionPanel({
      guildId: GUILD, userId: 'u1', ability: 'frame', candidates: [], names: {},
      chargesUsed: 0, limit: null, pending: null, stickyFrameId: null,
    });
    assert.match(panel.content, /read as a wolf to checks/i, 'panel verb says reads to checks');
    assert.doesNotMatch(panel.content, /wolf tonight/i, 'panel verb drops the tonight claim');
    const blurb = roleBrief('wolf-shaman').blurb;
    assert.match(blurb, /sticky frame/i, 'brief teaser names the sticky frame');
    assert.match(blurb, /Bloodhound sniff is not fooled/, 'brief teaser states the immunity (spoiler-safe wording)');
    assert.doesNotMatch(blurb, /\bSeer\b(?!\s*sniff)/, 'brief teaser does not name the Seer role');
    assert.doesNotMatch(blurb, /\bDetective\b/, 'brief teaser does not name the Detective role');
  });
});
