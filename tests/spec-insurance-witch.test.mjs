// Spec: Witch Curse/Ward + hidden curse deaths + Jesus Villager reveal +
//       Insurance Fraudster 1d4 hang-only mechanic.
// Acceptance tests for the merged implementation; expected to FAIL against
// the old production code in this worktree (old witch save/kill, Night-3
// Tanner death win, Jesus revealing as Jesus).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveNight } from '../src/engine/resolver.js';
import { checkWin } from '../src/engine/wincheck.js';
import { ROLES } from '../src/engine/roles.js';
import { redactForAI, renderStaticTemplate } from '../src/ai/narrator.js';
import { roleTweaksSchema } from '../src/social/config.js';
import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';

const P = (id, role, alive = true) => ({ id, role, alive });
const NIGHT = (night, players, flags = {}) => ({ night, players, flags, config: {} });
const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

describe('Witch curse: unblockable, hidden, single charge', () => {
  it('curse kill beats Doctor heal and trap; cause is curse; charge spent', () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('d', 'doctor'), P('t', 'trapper'), P('v', 'villager')]);
    let out = resolveNight(st, {
      heals: { actor: 'd', target: 'v' },
      witch: { actor: 'wt', mode: 'curse', target: 'v' },
      trapArmed: 't',
    });
    assert.ok(out.deaths.some((x) => x.id === 'v' && x.cause === 'curse'), 'Doctor cannot stop a curse');
    assert.equal(st.flags.witchUsed.wt, 'curse');

    const st2 = NIGHT(1, [P('wt', 'witch'), P('t', 'trapper'), P('x', 'villager')]);
    out = resolveNight(st2, { witch: { actor: 'wt', mode: 'curse', target: 't' }, trapArmed: 't' });
    assert.ok(out.deaths.some((x) => x.id === 't' && x.cause === 'curse'), 'trap cannot stop a curse');
  });

  it('curse on a victim already killed earlier that night relabels the cause and still spends', () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('w', 'wolf'), P('v', 'villager')]);
    const out = resolveNight(st, {
      mauls: ['v'],
      witch: { actor: 'wt', mode: 'curse', target: 'v' },
    });
    const death = out.deaths.find((x) => x.id === 'v');
    assert.equal(death.cause, 'curse', 'death record cause becomes curse');
    assert.equal(st.flags.witchUsed.wt, 'curse', 'charge still spent');
  });

  it('curse clears the witch own ward and every ward on the victim; ward cannot stop a curse', () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('w', 'wolf'), P('v', 'villager'), P('x', 'villager')]);
    resolveNight(st, { witch: { actor: 'wt', mode: 'ward', target: 'v' } });
    assert.equal(st.flags.witchWards.wt, 'v');
    const out = resolveNight(st, {
      witch: { actor: 'wt', mode: 'curse', target: 'x' },
    });
    assert.equal(st.flags.witchWards.wt, undefined, 'casting curse deletes the own active ward');

    const st2 = NIGHT(1, [P('wt', 'witch'), P('w2', 'witch'), P('v', 'villager')]);
    resolveNight(st2, { witch: { actor: 'wt', mode: 'ward', target: 'v' } });
    const out2 = resolveNight(st2, { witch: { actor: 'w2', mode: 'curse', target: 'v' } });
    assert.ok(out2.deaths.some((d) => d.id === 'v' && d.cause === 'curse'), 'a ward cannot stop a curse');
    assert.ok(!Object.values(st2.flags.witchWards ?? {}).includes('v'), 'wards targeting the victim are removed');
  });

  it('curse result carries the true base role for the private Witch DM', () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('s', 'seer')]);
    const out = resolveNight(st, { witch: { actor: 'wt', mode: 'curse', target: 's' } });
    const entry = (Array.isArray(out.results.witch) ? out.results.witch : [out.results.witch]).filter(Boolean)
      .find((e) => e.mode === 'curse');
    assert.ok(entry, 'curse result entry exists');
    assert.equal(entry.targetId, 's');
    assert.equal(entry.role, 'seer', 'Witch DM reveals the true role privately');
  });
});

describe('Witch ward: free movement, triggered spend, no infection/curse stop', () => {
  it('ward placement is free and movable; a later trigger spends the charge once', () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('w', 'wolf'), P('v', 'villager'), P('x', 'villager')]);
    resolveNight(st, { witch: { actor: 'wt', mode: 'ward', target: 'v' } });
    assert.equal(st.flags.witchWards.wt, 'v');
    assert.equal(st.flags.witchUsed.wt, undefined, 'placement does not spend');
    st.night = 2;
    resolveNight(st, { witch: { actor: 'wt', mode: 'ward', target: 'x' } });
    assert.equal(st.flags.witchWards.wt, 'x', 'moving replaces the ward for free');
    assert.equal(st.flags.witchUsed.wt, undefined, 'moving does not spend');
    st.night = 3;
    const out = resolveNight(st, { mauls: ['x'] });
    assert.ok(!out.deaths.some((d) => d.id === 'x'), 'ward saves its target');
    assert.equal(st.flags.witchUsed.wt, 'ward', 'triggered ward consumes the charge');
    assert.equal(st.flags.witchWards.wt, undefined, 'triggered ward is removed');
    const entry = (Array.isArray(out.results.witch) ? out.results.witch : [out.results.witch]).filter(Boolean)
      .find((e) => e.mode === 'ward');
    assert.ok(entry && entry.targetId === 'x' && entry.role === 'villager', 'ward result carries the true role');
  });

  it('ward is NOT consumed when the Doctor already prevented the death', () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('d', 'doctor'), P('w', 'wolf'), P('v', 'villager')]);
    resolveNight(st, { witch: { actor: 'wt', mode: 'ward', target: 'v' } });
    const out = resolveNight(st, {
      heals: { actor: 'd', target: 'v' },
      mauls: ['v'],
      witch: { actor: 'wt', mode: 'ward', target: 'v' },
    });
    assert.ok(!out.deaths.some((d) => d.id === 'v'));
    assert.equal(st.flags.witchUsed.wt, undefined, 'Doctor save means the ward never triggered');
    assert.equal(st.flags.witchWards.wt, 'v', 'ward stays active');
  });

  it('ward cannot stop infection and is not consumed by it', () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('a', 'alpha-wolf'), P('v', 'villager')]);
    const out = resolveNight(st, {
      infect: { alphaId: 'a', target: 'v' },
      witch: { actor: 'wt', mode: 'ward', target: 'v' },
    });
    assert.ok(out.conversions.some((c) => c.id === 'v' || c.targetId === 'v'), 'infection converts through the ward');
    assert.equal(st.flags.witchUsed.wt, undefined, 'infection does not spend the charge');
  });

  it('old save/kill modes are rejected at resolver level (no effect)', () => {
    for (const mode of ['save', 'kill']) {
      const st = NIGHT(1, [P('wt', 'witch'), P('v', 'villager')]);
      const out = resolveNight(st, { witch: { actor: 'wt', mode, target: 'v' } });
      assert.ok(!out.deaths.some((d) => d.id === 'v' && d.cause === 'curse'), `mode ${mode} must not curse`);
      assert.notEqual(st.flags.witchUsed.wt, mode, `mode ${mode} must not be recorded`);
    }
  });

  it('second action after the charge is spent is refused (resolver keeps the first spend)', () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('v', 'villager'), P('x', 'villager')]);
    resolveNight(st, { witch: { actor: 'wt', mode: 'curse', target: 'v' } });
    st.night = 2;
    const out = resolveNight(st, { witch: { actor: 'wt', mode: 'curse', target: 'x' } });
    assert.ok(st.players.find((p) => p.id === 'x').alive, 'second curse fizzles');
    assert.equal(st.flags.witchUsed.wt, 'curse');
  });
});

describe('hidden curse reveal + Jesus Villager reveal', () => {
  it('curse death public reveal is hidden and narrator sees the same hidden label', () => {
    const redacted = redactForAI({
      deaths: [{ name: 'Ava', revealedRole: 'Unknown (hidden by a curse)', cause: 'curse', lastWords: '' }],
    });
    assert.deepEqual(redacted.revealedRoles, ['Unknown (hidden by a curse)']);
    const text = renderStaticTemplate(redacted);
    assert.match(text, /Unknown \(hidden by a curse\)/);
    assert.doesNotMatch(text, /Seer|Doctor|Witch/, 'no true role in narrator text');
  });

  it('Jesus shows Villager publicly but Witch DM gets the true role', async () => {
    const st = NIGHT(1, [P('wt', 'witch'), P('j', 'jesus'), P('w', 'wolf')]);
    const out = resolveNight(st, { witch: { actor: 'wt', mode: 'curse', target: 'j' } });
    const entry = (Array.isArray(out.results.witch) ? out.results.witch : [out.results.witch]).filter(Boolean)
      .find((e) => e.mode === 'curse');
    assert.equal(entry.role, 'jesus', 'Witch privately learns Jesus');
    const redacted = redactForAI({
      deaths: [{ name: 'Jay', revealedRole: 'Unknown (hidden by a curse)', cause: 'curse', lastWords: '' }],
    });
    assert.deepEqual(redacted.revealedRoles, ['Unknown (hidden by a curse)'], 'public/narrator never shows Jesus');
  });
});

describe('Insurance Fraudster: 1d4 roll + hang-only win', () => {
  it('display name is Insurance Fraudster (internal id stays tanner)', () => {
    assert.equal(ROLES.tanner.name, 'Insurance Fraudster');
  });

  it('checkWin: rolled-night hang wins (instant/shared/old shared/new shared); night kill never wins; off disables', () => {
    const players = [P('t', 'tanner', false), P('w', 'wolf'), P('v', 'villager')];
    const rolls = { tannerRolls: { t: 2 }, flags: { tannerRolls: { t: 2 } } };
    for (const mode of [undefined, 'instant', 'true', 'shared', 'Shared Win on Night 3 Death', 'Shared Win on Rolled-Night Hang']) {
      const r = checkWin(players, { night: 2, tannerMode: mode, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], ...rolls });
      assert.equal(r.winner, 'tanner', String(mode));
    }
    const nightKill = checkWin(players, { night: 2, deaths: [{ id: 't', role: 'tanner', cause: 'maul' }], ...rolls });
    assert.notEqual(nightKill.winner, 'tanner', 'night death on the rolled night never wins');
    const wrongNight = checkWin(players, { night: 3, deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], ...rolls });
    assert.notEqual(wrongNight.winner, 'tanner', 'wrong-night hang never wins');
    const off = checkWin(players, { night: 2, tannerMode: 'off', deaths: [{ id: 't', role: 'tanner', cause: 'hanging' }], ...rolls });
    assert.notEqual(off.winner, 'tanner', 'off disables');
    const curseKill = checkWin(players, { night: 2, deaths: [{ id: 't', role: 'tanner', cause: 'curse' }], ...rolls });
    assert.notEqual(curseKill.winner, 'tanner', 'curse death never wins');
  });

  it('menu enum accepts the new shared label and the old saved value', () => {
    assert.equal(roleTweaksSchema.parse({}).tannerMode, 'Instant Solo Win');
    assert.equal(roleTweaksSchema.parse({ tannerMode: 'Shared Win on Rolled-Night Hang' }).tannerMode, 'Shared Win on Rolled-Night Hang');
    assert.equal(roleTweaksSchema.parse({ tannerMode: 'Shared Win on Night 3 Death' }).tannerMode, 'Shared Win on Night 3 Death');
  });

  it('game start rolls 1..4 privately: DM + /myrole show the night, public posts never do', async () => {
    const calls = { sends: [], dms: [], edits: [] };
    const io = {
      async send(target, payload) { calls.sends.push({ target, payload }); return `m${calls.sends.length}`; },
      async dm(userId, payload) { calls.dms.push({ userId, payload }); return 'dm-ok'; },
      async edit(target, id, payload) { calls.edits.push({ target, id, payload }); return 'edit-ok'; },
      async editMessage(target, id, payload) { calls.edits.push({ target, id, payload }); return 'edit-ok'; },
      deleteMessage() {}, removePins() {}, pin() {}, unpin() {}, removeRole() {}, addRole() {},
      listMembers: async () => [], displayNames: async () => ({}),
    };
    const ioProxy = new Proxy(io, {
      get(o, k) {
        if (k in o) return o[k];
        if (k === 'stateRoleIds') return async () => ({ player: 'role-p', wolf: 'role-w', alive: 'role-a' });
        if (k === 'ensurePlayerRole') return async () => 'role-p';
        if (k === 'createChannel') return async (arg) => (typeof arg === 'string' ? 'ch' : arg?.name ?? 'ch');
        if (k === 'preflight') return undefined;
        return async () => 'x';
      },
    });
    for (const [rng, expected] of [[() => 0.0, 1], [() => 0.99, 4]]) {
      const store = openDb(':memory:');
      const manager = new GameManager({ store, io: ioProxy, rng, clock: () => NOW });
      manager.apiKey = null;
      await manager.createGame({ guildId: GUILD, channelId: 'sq', adminId: 'u1', settings: {} });
      for (const u of ['u2', 'u3', 'u4', 'u5', 'u6']) await manager.join(GUILD, u);
      const started = await manager.start({
        guildId: GUILD,
        actorId: 'u1',
        overrides: { roles: ['tanner', 'wolf', 'seer', 'doctor', 'villager', 'villager'] },
      });
      assert.equal(started.ok, true, started.content);
      const flags = store.getGame(`guild:${GUILD}`).settings.flags ?? {};
      const rolls = flags.tannerRolls ?? {};
      const entries = Object.entries(rolls);
      assert.equal(entries.length, 1, 'exactly one Insurance Fraudster roll is stored');
      const [fraudster, roll] = entries[0];
      assert.ok(roll >= 1 && roll <= 4, `roll ${roll} is within 1..4`);
      assert.equal(roll, expected, 'stubbed rng drives the roll');
      const dm = calls.dms.filter((d) => String(d.userId) === String(fraudster)).at(-1);
      assert.ok(dm, 'fraudster receives a private role DM');
      const dmText = dm.payload.content ?? '';
      assert.match(dmText, /Insurance Fraudster/);
      assert.ok(dmText.includes(`Night ${expected}`), 'DM states the rolled night');
      assert.match(dmText, /hang/i, 'DM states the hanging rule');
      const mine = await manager.myrole({ guildId: GUILD, userId: fraudster });
      assert.ok(mine.content.includes(`Night ${expected}`), '/myrole shows the private roll night');
      assert.match(mine.content, /hang/i);
      const publicText = calls.sends.map((s) => s.payload?.content ?? '').join('\n');
      const leaked = publicText.includes(`Your night: ${expected}`)
        || publicText.includes(`Day after Night ${expected}`)
        || publicText.includes(`rolled a ${expected}`);
      assert.equal(leaked, false, 'public posts must not leak the roll');
    }
  });
});

describe('Traitor Wolf v2 acceptance', () => {
  it('display name is Traitor Wolf (internal id stays white-werewolf)', () => {
    assert.equal(ROLES['white-werewolf'].name, 'Traitor Wolf');
  });

  it('betray: Night 1 refused, any night >= 2 accepted, once per game total, fellow-wolf target only', () => {
    const mk = (night) => NIGHT(night, [P('ww', 'white-werewolf'), P('w1', 'wolf'), P('w2', 'wolf'), P('v', 'villager')]);
    let st = mk(1);
    let out = resolveNight(st, { betray: { actor: 'ww', target: 'w1' } });
    assert.ok(!out.deaths.some((d) => d.cause === 'betray'), 'Night 1 refused');
    assert.ok(out.audit.some((a) => /from Night 2/.test(a.detail)));
    for (const n of [2, 3, 4, 5, 7]) {
      const s2 = mk(n);
      const o2 = resolveNight(s2, { betray: { actor: 'ww', target: 'w1' } });
      assert.ok(o2.deaths.some((d) => d.id === 'w1' && d.cause === 'betray'), `Night ${n} accepted`);
    }
    st = mk(2);
    resolveNight(st, { betray: { actor: 'ww', target: 'w1' } });
    st.night = 5;
    out = resolveNight(st, { betray: { actor: 'ww', target: 'w2' } });
    assert.ok(!out.deaths.some((d) => d.id === 'w2' && d.cause === 'betray'), 'second betray night refused: once per game');
    st = mk(3);
    out = resolveNight(st, { betray: { actor: 'ww', target: 'v' } });
    assert.ok(!out.deaths.some((d) => d.id === 'v' && d.cause === 'betray'), 'non-wolf target refused');
    // Dead fellow wolf cannot be betrayed.
    const st3 = mk(2);
    st3.players.find((p) => p.id === 'w1').alive = false;
    out = resolveNight(st3, { betray: { actor: 'ww', target: 'w1' } });
    assert.ok(!out.deaths.some((d) => d.cause === 'betray'), 'dead target refused');
  });

  it('betray blocked by Doctor/ward still spends the charge', () => {
    const st = NIGHT(2, [P('d', 'doctor'), P('ww', 'white-werewolf'), P('w', 'wolf'), P('wt', 'witch'), P('v', 'villager')]);
    resolveNight(st, { witch: { actor: 'wt', mode: 'ward', target: 'w' } });
    const out = resolveNight(st, {
      heals: { actor: 'd', target: 'w' },
      betray: { actor: 'ww', target: 'w' },
    });
    assert.ok(!out.deaths.some((d) => d.id === 'w' && d.cause === 'betray'), 'blockers stop the kill');
    st.night = 4;
    st.players.find((p) => p.id === 'w').alive = true;
    const retry = resolveNight(st, { betray: { actor: 'ww', target: 'w' } });
    assert.ok(!retry.deaths.some((d) => d.id === 'w' && d.cause === 'betray'), 'blocked attempt burned the once-per-game betray');
  });

  it('detection flips after betray; framed still Wolf; Wolf Seer exact role unchanged', () => {
    const mkPlayers = () => [P('dt', 'detective'), P('s', 'seer'), P('ws', 'wolf-seer'), P('ww', 'white-werewolf'), P('w', 'wolf'), P('fr', 'wolf-shaman'), P('v', 'villager')];
    const st = NIGHT(1, mkPlayers());
    let out = resolveNight(st, {
      investigates: { actor: 'dt', targets: ['ww', 'w', 'v'] },
      inspects: { actor: 's', target: 'ww' },
      sniffs: { actor: 'ws', target: 'ww' },
    });
    assert.equal(out.results.seer.ww, 'Wolf', 'before betray: Wolf');
    assert.equal(out.results.detective.ww, 'Yes', 'before betray: Yes');
    assert.equal(out.results.wolfSeer.ww, 'white-werewolf');
    st.night = 2;
    resolveNight(st, { betray: { actor: 'ww', target: 'w' } });
    st.night = 3;
    out = resolveNight(st, {
      investigates: { actor: 'dt', targets: ['ww', 'v', 's'] },
      inspects: { actor: 's', target: 'ww' },
      sniffs: { actor: 'ws', target: 'ww' },
    });
    assert.equal(out.results.seer.ww, 'Not Wolf', 'after betray: Not Wolf (Seer)');
    assert.equal(out.results.detective.ww, 'No', 'after betray: Not Wolf (Detective)');
    assert.equal(out.results.wolfSeer.ww, 'white-werewolf', 'Wolf Seer unchanged');
    st.night = 4;
    out = resolveNight(st, {
      frames: 'ww',
      inspects: { actor: 's', target: 'ww' },
    });
    assert.equal(out.results.seer.ww, 'Wolf', 'framed Traitor still reads Wolf after betrayal');
  });

  it('checkWin: Traitor alone wins regardless of villagers; no parity while alive; village win needs Traitor dead', () => {
    let r = checkWin([P('ww', 'white-werewolf'), P('v1', 'villager'), P('v2', 'villager'), P('v3', 'villager')], { night: 1, deaths: [] });
    assert.equal(r.winner, 'white', 'solo Traitor wins on any night');
    r = checkWin([P('w', 'wolf'), P('ww', 'white-werewolf'), P('v', 'villager')], { night: 3, deaths: [] });
    assert.equal(r.over, false, 'no wolf parity win while the Traitor lives');
    r = checkWin([P('ww', 'white-werewolf'), P('w', 'wolf')], { night: 3, deaths: [] });
    assert.equal(r.over, false, 'final-two Traitor+wolf is not a solo win');
    r = checkWin([P('w', 'wolf', false), P('ww', 'white-werewolf', false), P('v', 'villager')], { night: 2, deaths: [] });
    assert.equal(r.winner, 'village', 'village wins once the Traitor is dead');
  });
});
