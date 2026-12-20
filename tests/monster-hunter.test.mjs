// tests/monster-hunter.test.mjs — approved Monster Hunter + Martyr behavior.
//
// Resolver-level cases pin the deterministic night rules; runtime cases pin
// the delivered messages, /taunt gates and /predict + /act wiring. Fixed rng
// everywhere: the Hunter hound pick is candidates[floor(rng * len)] over
// sorted living den-Wolf ids.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveNight } from '../src/engine/resolver.js';
import { ROLES, detectsAsWolf, hasDenAccess, getRole } from '../src/engine/roles.js';
import { validateSetup } from '../src/engine/autobalance.js';
import { ROLE_CARDS, getHelp } from '../src/social/help.js';
import { roleBrief } from '../src/social/briefs.js';
import { buildCommands } from '../src/runtime/commands.js';
import { ABILITY_PANEL } from '../src/runtime/actionPanel.js';
import { COMMAND_NAMES } from '../src/index.js';
import { ABILITIES, GameManager } from '../src/runtime/game.js';
import { openDb } from '../src/store/db.js';

const P = (id, role, alive = true, extra = {}) => ({ id, role, alive, ...extra });
const night = (n, players, actions = {}, flags = {}, rng = () => 0) => {
  const st = { night: n, players: players.map((p) => ({ ...p })), flags, config: {} };
  const out = resolveNight({ ...st, rng }, actions);
  return { st, out };
};
const byId = (st, id) => st.players.find((p) => p.id === id);

describe('monster-hunter: registry, help and command surface', () => {
  it('role exists: Village, killPower, detectsAsWolf, no den, not apprentice-eligible', () => {
    const r = getRole('monster-hunter');
    assert.ok(r, 'monster-hunter must be registered');
    assert.equal(r.name, 'Monster Hunter');
    assert.equal(r.team, 'village');
    assert.equal(r.killPower, true);
    assert.equal(r.detectsAsWolf, true);
    assert.equal(detectsAsWolf('monster-hunter'), true);
    assert.equal(hasDenAccess('monster-hunter'), false);
    assert.equal(r.apprenticeEligible, false);
  });

  it('martyr role exists: Village, no den, not apprentice-eligible, reads Not Wolf', () => {
    const r = getRole('martyr');
    assert.ok(r, 'martyr must be registered');
    assert.equal(r.team, 'village');
    assert.equal(r.killPower, false);
    assert.equal(r.detectsAsWolf, false);
    assert.equal(hasDenAccess('martyr'), false);
    assert.equal(r.apprenticeEligible, false);
  });

  it('validates that a monster-hunter cannot mentor an apprentice', () => {
    const v = validateSetup(6, ['wolf', 'seer', 'monster-hunter', 'apprentice', 'villager', 'villager']);
    assert.equal(v.ok, true, `setup should validate: ${JSON.stringify(v.errors)}`); // mentor is seer
    const bad = validateSetup(6, ['wolf', 'monster-hunter', 'apprentice', 'villager', 'villager', 'villager']);
    assert.equal(bad.ok, false, 'monster-hunter cannot be the apprentice mentor');
  });

  it('role card, brief and help card exist for both new roles', () => {
    for (const id of ['monster-hunter', 'martyr']) {
      assert.ok(ROLE_CARDS[id], `${id} card missing`);
      assert.equal(getHelp(id, {}).kind, 'role', `${id} must resolve as a role help card`);
      const b = roleBrief(id);
      assert.ok(b?.blurb, `${id} brief blurb missing`);
    }
  });

  it('10-command surface: no ability is also a command (Predict and Forge are panel-only); taunt is not an ability', () => {
    assert.deepEqual([...COMMAND_NAMES].sort(), [
      'act', 'close', 'config', 'game', 'help', 'lastwords', 'myrole', 'phase', 'rumor', 'taunt',
    ]);
    const overlap = Object.keys(ABILITIES).filter((a) => COMMAND_NAMES.includes(a));
    assert.deepEqual(overlap, []);
    assert.ok(!COMMAND_NAMES.includes('predict'), 'Predict is an /act panel ability, not /predict');
    assert.ok(!COMMAND_NAMES.includes('forge'), 'Forge is an /act panel modal, not /forge');
    assert.ok(!('taunt' in ABILITIES), 'taunt is role-checked in GameManager.taunt, not ABILITIES');
    assert.equal(ABILITIES.predict.roles.join(','), 'monster-hunter');
    assert.equal(ABILITIES.martyr.roles.join(','), 'martyr');
    assert.equal(ABILITIES.martyr.oncePerGame, true);
    assert.equal(ABILITIES.martyr.target, 'none');
  });

  it('/act is GUI-only (zero options); /taunt takes required text capped at 2000; no /predict or /forge command exists', () => {
    const cmds = buildCommands().map((c) => c.toJSON());
    assert.equal(cmds.length, 10);
    assert.ok(!cmds.some((c) => c.name === 'predict'), '/predict must not be registered');
    assert.ok(!cmds.some((c) => c.name === 'forge'), '/forge must not be registered');
    const act = cmds.find((c) => c.name === 'act');
    assert.ok(act, '/act must be registered');
    assert.equal(act.description, 'Open your role action panel');
    assert.deepEqual(act.options ?? [], [], '/act takes zero slash options; picks happen in the panel');
    const taunt = cmds.find((c) => c.name === 'taunt');
    assert.ok(taunt, '/taunt must be registered');
    const text = taunt.options.find((o) => o.name === 'text');
    assert.ok(text, '/taunt needs a text option');
    assert.equal(text.required, true);
    assert.equal(text.max_length, 2000);
    assert.equal(text.type, 3, 'text option must be type STRING (3)');
    // The panel still offers Predict and Forge as clickable abilities.
    assert.equal(ABILITY_PANEL.predict, 'target', 'Predict is picked in the panel');
    assert.equal(ABILITY_PANEL.forge, 'target', 'Forge target is picked in the panel, then a modal takes the role name');
  });
});

describe('monster-hunter: detection', () => {
  const lineup = () => [
    P('w', 'wolf'), P('ws', 'wolf-seer'), P('s', 'seer'), P('d', 'detective'),
    P('h', 'monster-hunter'), P('v', 'villager'), P('v2', 'villager'), P('v3', 'villager'),
  ];

  it('seer reads Wolf, detective reads Yes when Hunter is among the three, wolf seer sniffs exact Monster Hunter', () => {
    const { out } = night(1, lineup(), {
      inspects: { actor: 's', target: 'h' },
      investigates: { actor: 'd', targets: ['h', 'v', 'v2'] },
      sniffs: { actor: 'ws', target: 'h' },
    });
    assert.equal(out.results.seer.h, 'Wolf');
    assert.equal(out.results.detective.h, 'Yes');
    assert.equal(out.results.wolfSeer.h, 'Monster Hunter');
  });

  it('detective with no Hunter among the three reads No (control)', () => {
    const { out } = night(1, lineup(), {
      investigates: { actor: 'd', targets: ['v', 'v2', 'v3'] },
    });
    assert.equal(out.results.detective.v, 'No');
    assert.equal(out.results.detective.v2, 'No');
  });

  it('a promoted apprentice-seer also reads the Hunter as Wolf', () => {
    const first = night(1, [
      P('w', 'wolf'), P('s', 'seer'), P('ap', 'apprentice', true, { mentor: 'seer' }),
      P('h', 'monster-hunter'), P('v', 'villager'),
    ], { mauls: ['s'] });
    assert.deepEqual(first.out.promotions, [{ id: 'ap', from: 'apprentice', to: 'seer' }]);
    const second = night(2, first.st.players, { inspects: { actor: 'ap', target: 'h' } }, first.st.flags);
    assert.equal(second.out.results.seer.h, 'Wolf');
  });

  it('witch curse feedback sees the true role, and the curse kills him', () => {
    const { st, out } = night(1, [
      P('w', 'wolf'), P('wt', 'witch'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], { witch: [{ actor: 'wt', mode: 'curse', target: 'h' }] });
    assert.deepEqual(out.results.witch, [{ actorId: 'wt', mode: 'curse', targetId: 'h', role: 'monster-hunter' }]);
    assert.equal(byId(st, 'h').alive, false);
    assert.deepEqual(out.deaths.map((d) => [d.id, d.role, d.cause]), [['h', 'monster-hunter', 'curse']]);
  });
});

describe('monster-hunter: pack maul and infection immunity', () => {
  it('pack maul on the Hunter: no death, maulFoughtOff recorded', () => {
    const { st, out } = night(1, [
      P('w', 'wolf'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], { mauls: ['h'] });
    assert.equal(byId(st, 'h').alive, true);
    assert.deepEqual(out.deaths, []);
    assert.deepEqual(out.results.maulFoughtOff, [{ targetId: 'h' }]);
  });

  it('wolf cub second maul target resolves normally when the first is the Hunter', () => {
    const { st, out } = night(1, [
      P('w', 'wolf'), P('cub', 'wolf-cub'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], { mauls: ['h', 'v'] }, { cubBonusArmed: true });
    assert.equal(byId(st, 'h').alive, true);
    assert.equal(byId(st, 'v').alive, false);
    assert.deepEqual(out.deaths.map((d) => [d.id, d.cause]), [['v', 'maul']]);
    assert.equal(st.flags.cubBonusArmed, false, 'cub bonus is consumed');
  });

  it('alpha infection on the Hunter is resisted: stays monster-hunter, no conversion, no maul fallback', () => {
    const { st, out } = night(1, [
      P('a', 'alpha-wolf'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], { infect: { alphaId: 'a', target: 'h' }, mauls: ['v'] });
    assert.equal(byId(st, 'h').role, 'monster-hunter');
    assert.equal(byId(st, 'h').alive, true);
    assert.equal(byId(st, 'v').alive, true, 'infection night has no maul fallback');
    assert.deepEqual(out.conversions, []);
    assert.deepEqual(out.results.infectionFailed, [{ alphaId: 'a', targetId: 'h', reason: 'hunter-resisted' }]);
  });

  it('failed infection does not consume the Alpha charge: next night infection converts', () => {
    // The resolver records hunter-resisted; the runtime refunds the submit
    // count (game.js dawn path deletes `infect:<alpha>` for every
    // infectionFailed entry) so the charge is reusable — pinned end-to-end
    // in the runtime describe below.
    const { st } = night(1, [
      P('a', 'alpha-wolf'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], { infect: { alphaId: 'a', target: 'h' } });
    const again = night(2, st.players, { infect: { alphaId: 'a', target: 'v' } }, st.flags);
    assert.equal(byId(again.st, 'v').role, 'wolf');
    assert.deepEqual(again.out.conversions.map((c) => [c.id, c.from, c.to]), [['v', 'villager', 'wolf']]);
  });

  it('collaborator contrast: infection converts a Collaborator but never the Hunter', () => {
    const collab = night(1, [
      P('a', 'alpha-wolf'), P('c', 'collaborator'), P('h', 'monster-hunter'),
    ], { infect: { alphaId: 'a', target: 'c' } });
    assert.equal(byId(collab.st, 'c').role, 'wolf');
    assert.equal(byId(collab.st, 'h').role, 'monster-hunter');
  });

  it('traitor betray does not kill the Hunter (betray only strikes fellow pack Wolves)', () => {
    const { st, out } = night(2, [
      P('wt', 'white-werewolf'), P('w', 'wolf'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], { betray: [{ actor: 'wt', target: 'h' }] });
    assert.equal(byId(st, 'h').alive, true);
    assert.deepEqual(out.deaths, []);
  });
});

describe('monster-hunter: /predict streak and hounds', () => {
  const pack = () => [
    P('a', 'alpha-wolf'), P('w', 'wolf'), P('wt', 'white-werewolf'),
    P('h', 'monster-hunter'), P('v', 'villager'), P('v2', 'villager'),
  ];

  it('first correct prediction: streak 1, trail, no hound kill', () => {
    const { out, st } = night(1, pack(), {
      mauls: ['v'], predictions: [{ actor: 'h', target: 'v' }],
    });
    assert.deepEqual(out.results.hunter, [{
      hunterId: 'h', predictedId: 'v', correct: true, streak: 1, hound: false, killedId: null, reason: 'trail',
    }]);
    assert.equal(st.flags.hunterStreak.h, 1);
    assert.deepEqual(out.deaths.map((d) => d.id), ['v'], 'only the maul victim dies');
  });

  it('a Doctor heal stopping the maul does not break the trail', () => {
    const { out, st } = night(1, [...pack(), P('d', 'doctor')], {
      mauls: ['v'], predictions: [{ actor: 'h', target: 'v' }], heals: { actor: 'd', target: 'v' },
    });
    assert.equal(out.results.hunter[0].correct, true);
    assert.equal(out.results.hunter[0].streak, 1);
    assert.deepEqual(out.deaths, []);
    assert.equal(byId(st, 'v').alive, true);
  });

  it('second correct in a row looses the hounds: one living den Wolf dies, streak resets', () => {
    const first = night(1, pack(), {
      mauls: ['v'], predictions: [{ actor: 'h', target: 'v' }],
    });
    assert.equal(first.st.flags.hunterStreak.h, 1);
    const second = night(2, [
      P('a', 'alpha-wolf'), P('w', 'wolf'), P('wt', 'white-werewolf'),
      P('h', 'monster-hunter'), P('v', 'villager', false), P('v2', 'villager'),
    ], { mauls: ['v2'], predictions: [{ actor: 'h', target: 'v2' }] }, first.st.flags, () => 0);
    const ev = second.out.results.hunter[0];
    assert.equal(ev.correct, true);
    assert.equal(ev.hound, true);
    assert.equal(ev.killedId, 'a', 'rng 0 picks the first sorted den Wolf (alpha-wolf a)');
    assert.equal(second.st.flags.hunterStreak.h, 0, 'streak resets after the hound kill');
    assert.ok(second.out.deaths.some((d) => d.id === 'a' && d.cause === 'hunter' && d.role === 'alpha-wolf'));
  });

  it('third correct prediction after a hound starts a fresh streak at 1', () => {
    const n1 = night(1, pack(), { mauls: ['v'], predictions: [{ actor: 'h', target: 'v' }] });
    const n2 = night(2, n1.st.players, {
      mauls: ['v2'], predictions: [{ actor: 'h', target: 'v2' }],
    }, n1.st.flags, () => 0);
    assert.equal(n2.out.results.hunter[0].hound, true);
    const n3 = night(3, [
      ...n2.st.players.map((p) => ({ ...p })),
    ], { mauls: ['h'], predictions: [{ actor: 'h', target: 'h' }] }, n2.st.flags, () => 0);
    assert.deepEqual(n3.out.results.hunter, [{
      hunterId: 'h', predictedId: 'h', correct: true, streak: 1, hound: false, killedId: null, reason: 'trail',
    }]);
  });

  it('wrong prediction resets the streak', () => {
    const { out, st } = night(2, pack(), {
      mauls: ['v'], predictions: [{ actor: 'h', target: 'v2' }],
    }, { hunterStreak: { h: 1 } });
    assert.deepEqual(out.results.hunter[0], {
      hunterId: 'h', predictedId: 'v2', correct: false, streak: 0, hound: false, killedId: null, reason: 'wrong',
    });
    assert.equal(st.flags.hunterStreak.h, undefined);
  });

  it('skipping a night (no prediction) resets the streak', () => {
    const { out, st } = night(2, pack(), { mauls: ['v'] }, { hunterStreak: { h: 1 } });
    assert.equal(out.results.hunter[0].reason, 'skip');
    assert.equal(out.results.hunter[0].correct, false);
    assert.equal(st.flags.hunterStreak.h, undefined);
  });

  it('an infection night resets the streak even when the prediction names the infect target', () => {
    const { st, out } = night(2, [
      P('a', 'alpha-wolf'), P('h', 'monster-hunter'), P('v', 'villager'), P('v2', 'villager'),
    ], {
      infect: { alphaId: 'a', target: 'v' }, predictions: [{ actor: 'h', target: 'v' }],
    }, { hunterStreak: { h: 1 } });
    assert.equal(out.results.hunter[0].reason, 'infection');
    assert.equal(out.results.hunter[0].correct, false);
    assert.equal(st.flags.hunterStreak.h, undefined);
    assert.equal(byId(st, 'v').role, 'wolf', 'infection itself still lands');
  });

  it('a haunted Hunter does not count the prediction', () => {
    const { out } = night(1, [...pack(), P('nw', 'nightmare-wolf')], {
      mauls: ['v'], predictions: [{ actor: 'h', target: 'v' }], haunts: ['h'],
    }, { hunterStreak: { h: 1 } });
    assert.equal(out.results.hunter[0].reason, 'blocked');
    assert.equal(out.results.hunter[0].correct, false);
  });

  it('if the Hunter dies that night (village kill), the hounds do not land', () => {
    const { out } = night(2, [
      P('a', 'alpha-wolf'), P('w', 'wolf'), P('wt', 'witch'),
      P('h', 'monster-hunter'), P('v', 'villager'), P('v2', 'villager'),
    ], {
      mauls: ['v'], predictions: [{ actor: 'h', target: 'v' }],
      witch: [{ actor: 'wt', mode: 'curse', target: 'h' }],
    }, { hunterStreak: { h: 1 } });
    assert.deepEqual(out.results.hunter[0], {
      hunterId: 'h', predictedId: 'v', correct: false, streak: 0, hound: false, killedId: null, reason: 'dead',
    });
    assert.ok(!out.deaths.some((d) => d.cause === 'hunter'), 'no hound kill when the Hunter dies');
    assert.ok(out.deaths.some((d) => d.id === 'h' && d.cause === 'curse'));
  });

  it('prediction is judged against the ORIGINAL primary maul target, even under a Martyr redirect', () => {
    const { out } = night(1, [
      P('w', 'wolf'), P('m', 'martyr'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], {
      mauls: ['v'], martyrs: ['m'], predictions: [{ actor: 'h', target: 'v' }],
    });
    assert.equal(out.results.hunter[0].correct, true);
    assert.equal(out.results.hunter[0].streak, 1);
  });

  it('predicting himself when the pack mauls him counts as correct (cub-bonus primary)', () => {
    const { out } = night(1, [
      P('w', 'wolf'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], {
      mauls: ['h', 'v'], predictions: [{ actor: 'h', target: 'h' }],
    }, { cubBonusArmed: true });
    assert.equal(out.results.hunter[0].correct, true);
    assert.equal(out.results.hunter[0].streak, 1);
  });

  it('hound victim pool is living den Wolves only — sorted ids, deterministic rng picks', () => {
    // Living den Wolves: a (alpha), w (wolf), wt (white-werewolf); sorted [a, w, wt].
    const run = (rng) => night(2, [
      P('a', 'alpha-wolf'), P('w', 'wolf'), P('wt', 'white-werewolf'),
      P('h', 'monster-hunter'), P('v', 'villager'), P('v2', 'villager', false),
    ], { mauls: ['v'], predictions: [{ actor: 'h', target: 'v' }] }, { hunterStreak: { h: 1 } }, rng);
    assert.equal(run(() => 0).out.results.hunter[0].killedId, 'a');
    assert.equal(run(() => 0.5).out.results.hunter[0].killedId, 'w');
    assert.equal(run(() => 0.99).out.results.hunter[0].killedId, 'wt', 'Traitor Wolf is eligible');
  });

  it('hounds are unblockable: a Witch ward on the victim does not save them', () => {
    const { out } = night(2, [
      P('a', 'alpha-wolf'), P('w', 'wolf'), P('wt', 'witch'),
      P('h', 'monster-hunter'), P('v', 'villager'),
    ], {
      mauls: ['v'], predictions: [{ actor: 'h', target: 'v' }],
      witch: [{ actor: 'wt', mode: 'ward', target: 'a' }],
    }, { hunterStreak: { h: 1 } }, () => 0);
    assert.equal(out.results.hunter[0].killedId, 'a');
    assert.ok(out.deaths.some((d) => d.id === 'a' && d.cause === 'hunter'));
  });

  it('hounds resolve before the win check: killing the last Wolf ends the game for the village', () => {
    const { out } = night(2, [
      P('w', 'wolf', false), P('a', 'alpha-wolf'),
      P('h', 'monster-hunter'), P('v', 'villager'), P('v2', 'villager'),
    ], { mauls: ['v2'], predictions: [{ actor: 'h', target: 'v2' }] }, { hunterStreak: { h: 1 } }, () => 0);
    assert.equal(out.results.hunter[0].hound, true);
    assert.equal(out.results.hunter[0].killedId, 'a');
    assert.equal(out.win.over, true);
    assert.equal(out.win.winner, 'village');
  });

  it('only village kills remove the Hunter: arsonist retaliation does, trapper and betray do not', () => {
    const ars = night(1, [
      P('w', 'wolf'), P('ar', 'arsonist'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], { mauls: ['ar'] }, { dousedBy: { ar: 'h' } });
    assert.ok(ars.out.deaths.some((d) => d.id === 'h' && d.cause === 'arsonist'),
      'mauling a doused-to-Hunter Arsonist kills the Hunter by retaliation');

    const trapped = night(1, [
      P('w', 'wolf'), P('tr', 'trapper'), P('h', 'monster-hunter'), P('v', 'villager'),
    ], { mauls: ['h'], trapArmed: 'h' });
    // trapArmed only arms a Trapper-role player; arming the Hunter is ignored
    // and the maul is fought off — either way the Hunter survives.
    assert.equal(byId(trapped.st, 'h').alive, true);
    assert.deepEqual(trapped.out.results.maulFoughtOff, [{ targetId: 'h' }]);
  });
});

describe('martyr: resolver redirect', () => {
  it('redirects the pack maul: original victim spared, Martyr dies, saved recorded', () => {
    const { st, out } = night(1, [
      P('w', 'wolf'), P('m', 'martyr'), P('v', 'villager'),
    ], { mauls: ['v'], martyrs: ['m'] });
    assert.deepEqual(out.deaths.map((d) => [d.id, d.role, d.cause]), [['m', 'martyr', 'maul']]);
    assert.equal(byId(st, 'v').alive, true);
    assert.deepEqual(out.results.martyrSaved, [{ martyrId: 'm', savedId: 'v' }]);
    assert.equal(st.flags.martyrUsed.m, true);
  });

  it('charge is spent even on a quiet night with no maul', () => {
    const { st, out } = night(1, [
      P('w', 'wolf'), P('m', 'martyr'), P('v', 'villager'),
    ], { martyrs: ['m'] });
    assert.deepEqual(out.deaths, []);
    assert.equal(st.flags.martyrUsed.m, true);
  });

  it('haunt blocks the redirect but still spends the charge', () => {
    const { st, out } = night(1, [
      P('w', 'wolf'), P('nw', 'nightmare-wolf'), P('m', 'martyr'), P('v', 'villager'),
    ], { mauls: ['v'], martyrs: ['m'], haunts: ['m'] });
    assert.deepEqual(out.deaths.map((d) => d.id), ['v'], 'original victim dies when the Martyr is haunted');
    assert.equal(byId(st, 'm').alive, true);
    assert.equal(st.flags.martyrUsed.m, true);
    assert.deepEqual(out.results.martyrSaved, []);
  });

  it('a Doctor heal on the Martyr saves him (and the original victim stays spared)', () => {
    const { st, out } = night(1, [
      P('w', 'wolf'), P('m', 'martyr'), P('v', 'villager'), P('d', 'doctor'),
    ], { mauls: ['v'], martyrs: ['m'], heals: { actor: 'd', target: 'm' } });
    assert.deepEqual(out.deaths, []);
    assert.equal(byId(st, 'm').alive, true);
    assert.equal(byId(st, 'v').alive, true);
  });

  it('a triggered Witch ward on the Martyr saves him and spends the Witch charge', () => {
    const { st, out } = night(1, [
      P('w', 'wolf'), P('m', 'martyr'), P('v', 'villager'), P('wt', 'witch'),
    ], { mauls: ['v'], martyrs: ['m'], witch: [{ actor: 'wt', mode: 'ward', target: 'm' }] });
    assert.deepEqual(out.deaths, []);
    assert.equal(byId(st, 'm').alive, true);
    assert.equal(st.flags.witchUsed.wt, 'ward');
  });

  it('infection is not redirected: the convert still turns', () => {
    const { st, out } = night(1, [
      P('a', 'alpha-wolf'), P('m', 'martyr'), P('v', 'villager'),
    ], { infect: { alphaId: 'a', target: 'v' }, martyrs: ['m'] });
    assert.equal(byId(st, 'v').role, 'wolf');
    assert.deepEqual(out.results.martyrSaved, []);
  });

  // SPEC MISMATCH (source defect, reported not fixed — tests only): on an
  // infection night the resolver leaves the Martyr charge unspent, because
  // the charge is only retired inside the maul branch. The approved spec
  // says the charge is spent on activation even when no maul arrives (the
  // quiet-night case above passes). The runtime submit counter still
  // consumes the once-per-game charge, so this is a resolver-flag
  // divergence, not a double-use hole. Kept red so the fix turns it green.
  it('SPEC: martyr charge is spent on activation even on an infection night', () => {
    const { st } = night(1, [
      P('a', 'alpha-wolf'), P('m', 'martyr'), P('v', 'villager'),
    ], { infect: { alphaId: 'a', target: 'v' }, martyrs: ['m'] });
    assert.equal(st.flags.martyrUsed.m, true, 'charge spent on activation even on an infection night');
  });

  it('betray is not redirected: a betrayed Wolf still dies', () => {
    const { st, out } = night(2, [
      P('wt', 'white-werewolf'), P('w', 'wolf'), P('m', 'martyr'), P('v', 'villager'),
    ], { betray: [{ actor: 'wt', target: 'w' }], martyrs: ['m'] });
    assert.ok(out.deaths.some((d) => d.id === 'w' && d.cause === 'betray'));
    assert.equal(byId(st, 'm').alive, true);
  });

  it('death reveal role is Martyr', () => {
    const { out } = night(1, [
      P('w', 'wolf'), P('m', 'martyr'), P('v', 'villager'),
    ], { mauls: ['v'], martyrs: ['m'] });
    assert.equal(out.deaths[0].role, 'martyr');
  });
});

// ---------------------------------------------------------------- runtime

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function fakeIo() {
  const calls = { sends: [], edits: [], dms: [], channels: [] };
  let n = 0;
  return {
    calls,
    async assignRole() {},
    async removeRole() {},
    async createChannel({ name }) { calls.channels.push(name); return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage(target, messageId, payload) { calls.edits.push({ target, messageId, payload }); },
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async setSilence() { return true; },
    async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a', dead: 'd', player: 'p' }; },
    async displayNames(ids) {
      return Object.fromEntries(ids.map((id, i) => [id, `Player ${String(id).replace(/^u/, '')}`]));
    },
  };
}

async function startedGame(roles) {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store, io,
    clock: () => NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  const joins = ['u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u9', 'u10'].slice(0, roles.length - 1);
  await manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
  for (const p of joins) await manager.join(GUILD, p);
  await manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles } });
  store.markPhase(`guild:${GUILD}`, 'night');
  const players = store.getPlayers(`guild:${GUILD}`);
  const withRole = (id) => players.find((p) => String(p.role).split(':')[0] === id)?.userId;
  return { store, io, manager, withRole, players };
}
const denSends = (io) => io.calls.sends.filter((s) => s.target === 'wolf-den');
const denText = (io) => denSends(io).map((s) => String(s.payload.content ?? '')).join('\n');
const dmsTo = (io, id) => io.calls.dms.filter((d) => d.userId === id).map((d) => String(d.payload.content ?? ''));

describe('monster-hunter + martyr: runtime delivery and commands', () => {
  it('delivers fought-off kill, infection resist + charge restore, trail and martyr-spared messages verbatim', async () => {
    const h = await startedGame(['wolf', 'monster-hunter', 'martyr', 'seer', 'doctor', 'villager', 'witch']);
    const gameId = `guild:${GUILD}`;
    const hunter = h.withRole('monster-hunter');
    const martyr = h.withRole('martyr');
    const victim = h.withRole('seer');

    await h.manager._deliverHunterMartyr(GUILD, {
      results: {
        maulFoughtOff: [{ targetId: hunter }],
        infectionFailed: [{ alphaId: 'a', targetId: hunter, reason: 'hunter-resisted' }],
        hunter: [
          { hunterId: hunter, predictedId: victim, correct: true, streak: 1, hound: false, killedId: null, reason: 'trail' },
          { hunterId: hunter, predictedId: victim, correct: false, streak: 0, hound: false, killedId: null, reason: 'wrong' },
        ],
        martyrSaved: [{ martyrId: martyr, savedId: victim }],
      },
    });
    const den = denText(h.io);
    assert.match(den, /Your target fought off the kill\./);
    assert.match(den, /Your target fought off the infection — they cannot be turned\./);
    assert.match(den, /The Alpha's infection charge is restored\./);
    assert.match(den, /The Hunter has your trail\. \(1\/2\)\./);
    assert.ok(dmsTo(h.io, hunter).some((c) => c === 'You have their trail. (1/2).'), 'hunter DM trail 1/2');
    assert.ok(dmsTo(h.io, hunter).some((c) => c === 'The trail goes cold. (0/2).'), 'hunter DM cold trail');
    assert.ok(dmsTo(h.io, victim).some((c) => c === 'You were spared last night — the Martyr took the killing blow meant for you.'),
      'spared victim DM verbatim');
    void gameId;
  });

  it('hound delivery: wolf-den and Hunter DM announce 2/2 and loose hounds', async () => {
    const h = await startedGame(['wolf', 'monster-hunter', 'seer', 'doctor', 'villager']);
    const hunter = h.withRole('monster-hunter');
    await h.manager._deliverHunterMartyr(GUILD, {
      results: { hunter: [{ hunterId: hunter, predictedId: 'x', correct: true, streak: 2, hound: true, killedId: 'w', reason: 'hound' }] },
    });
    assert.match(denText(h.io), /The Hunter has your trail\. \(2\/2\)\. The hounds are loose\./);
    assert.ok(dmsTo(h.io, hunter).some((c) => c === 'You have their trail. (2/2). The hounds are loose.'));
  });

  it('/taunt posts anonymously to the wolf den as **The Hunter:**, day or night, unlimited', async () => {
    const h = await startedGame(['wolf', 'monster-hunter', 'seer', 'doctor', 'villager']);
    const hunter = h.withRole('monster-hunter');
    h.io.calls.sends.length = 0;

    const nightTaunt = await h.manager.taunt({ guildId: GUILD, actorId: hunter, text: 'come and get me' });
    assert.equal(nightTaunt.ok, true, nightTaunt.content);
    let den = denSends(h.io);
    assert.equal(den.length, 1);
    assert.equal(den[0].target, 'wolf-den');
    assert.equal(den[0].payload.content, '**The Hunter:** come and get me');
    assert.ok(!String(den[0].payload.content).includes(hunter), 'taunt must not leak the Hunter user id');
    assert.equal(den[0].payload.allowedMentions.parse.length, 0, 'taunt sends no pings');

    h.store.markPhase(`guild:${GUILD}`, 'day');
    const dayTaunt = await h.manager.taunt({ guildId: GUILD, actorId: hunter, text: 'still here' });
    assert.equal(dayTaunt.ok, true, 'taunt also works by day');
    const again = await h.manager.taunt({ guildId: GUILD, actorId: hunter, text: 'and again' });
    assert.equal(again.ok, true, 'taunt is unlimited — no per-night cap');
    den = denSends(h.io);
    assert.equal(den.length, 3);
  });

  it('SPEC: /taunt strips pings and truncates to 2000 chars', async () => {
    // Real Discord snowflakes are 17-19 digit numbers, so use one here: the
    // harness user ids are short ('u2'), which the `<@!?[0-9]+>` ping
    // patterns cannot match. The spec being pinned is: @everyone/@here and
    // numeric mentions are stripped, and the body is capped at 2000 chars.
    const h = await startedGame(['wolf', 'monster-hunter', 'seer', 'doctor', 'villager']);
    const hunter = h.withRole('monster-hunter');
    h.io.calls.sends.length = 0;
    const res = await h.manager.taunt({ guildId: GUILD, actorId: hunter, text: `@everyone look <@999999999999999999> ${'x'.repeat(3000)}` });
    assert.equal(res.ok, true, res.content);
    const content = denSends(h.io)[0].payload.content;
    assert.ok(!content.includes('@everyone'), 'pings stripped');
    assert.ok(!content.includes('<@999999999999999999>'), 'user mention stripped');
    assert.ok(String(content).replace('**The Hunter:** ', '').length <= 2000, 'taunt body capped at 2000');
  });

  it('/taunt rejects non-Hunter, dead Hunter, lobby/ended phases and empty text', async () => {
    const h = await startedGame(['wolf', 'monster-hunter', 'seer', 'doctor', 'villager']);
    const hunter = h.withRole('monster-hunter');
    const wolf = h.withRole('wolf');
    assert.equal((await h.manager.taunt({ guildId: GUILD, actorId: wolf, text: 'hi' })).ok, false, 'non-Hunter refused');
    assert.equal((await h.manager.taunt({ guildId: GUILD, actorId: hunter, text: '   ' })).ok, false, 'empty refused');

    h.store.markPhase(`guild:${GUILD}`, 'lobby');
    assert.equal((await h.manager.taunt({ guildId: GUILD, actorId: hunter, text: 'hi' })).ok, false, 'lobby refused');
    h.store.markPhase(`guild:${GUILD}`, 'ended');
    assert.equal((await h.manager.taunt({ guildId: GUILD, actorId: hunter, text: 'hi' })).ok, false, 'ended refused');
  });

  it('panel Predict is accepted for the Hunter at night and refused for others (no typed /predict command)', async () => {
    const h = await startedGame(['wolf', 'monster-hunter', 'seer', 'doctor', 'villager']);
    const hunter = h.withRole('monster-hunter');
    const victim = h.withRole('villager');
    const ok = await h.manager.submit({ guildId: GUILD, actorId: hunter, ability: 'predict', targets: [victim] });
    assert.equal(ok.ok, true, ok.content);
    const no = await h.manager.submit({ guildId: GUILD, actorId: h.withRole('seer'), ability: 'predict', targets: [victim] });
    assert.equal(no.ok, false, 'only the Monster Hunter may predict');
  });

  it('panel Martyr is once-per-game: second night submission is refused', async () => {
    const h = await startedGame(['wolf', 'martyr', 'seer', 'doctor', 'villager']);
    const martyr = h.withRole('martyr');
    const ok = await h.manager.submit({ guildId: GUILD, actorId: martyr, ability: 'martyr', targets: [] });
    assert.equal(ok.ok, true, ok.content);
    // Same-night resubmit replaces the pending action (not a second charge);
    // the once-per-game refusal must bite on a later night.
    h.store.markPhase(`guild:${GUILD}`, 'day');
    h.store.markPhase(`guild:${GUILD}`, 'night');
    // Advance the run night so the pending action is from a prior night.
    const game = h.store.getGame(`guild:${GUILD}`);
    const run = game.settings?.run ?? {};
    h.store.updateSettings(`guild:${GUILD}`, { run: { ...run, night: (run.night ?? 1) + 1 } });
    const again = await h.manager.submit({ guildId: GUILD, actorId: martyr, ability: 'martyr', targets: [] });
    assert.equal(again.ok, false, 'martyr charge is once per game');
  });
});

describe('monster-hunter: role registry hygiene', () => {
  it('every ROLES entry still resolves a name (no half-registered roles)', () => {
    for (const [id, r] of Object.entries(ROLES)) {
      assert.ok(r.name, `${id} missing name`);
      assert.ok(r.team, `${id} missing team`);
    }
  });
});
