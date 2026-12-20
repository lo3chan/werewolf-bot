// tests/lifetime-limits.test.mjs — lifetime / cooldown limit proof for every
// ability in ABILITIES (Discord Werewolf Bot Spec v2 §4.1-4.3, §8.3):
//   (a) the Nth use succeeds
//   (b) the (N+1)th is refused with a message naming the limit
//   (c) a same-night repeat REPLACES the pending action without burning a use
//   (d) cooldown / even-night rules fire with the right message
//   (e) a new game starts with a clean ledger
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { resolveNight } from '../src/engine/resolver.js';

const GUILD = '111111111111111111';
const KEY = `guild:${GUILD}`;
const FIXED_NOW = Date.parse('2026-12-15T03:00:00Z');

function createFakeIo() {
  const calls = { roles: [], channels: [], sends: [], edits: [], dms: [], deletes: [], grants: [], silences: [], admins: [], relays: [] };
  let n = 0;
  return {
    calls,
    async assignRole(userId, role) { calls.roles.push({ op: 'add', userId, role }); },
    async removeRole(userId, role) { calls.roles.push({ op: 'remove', userId, role }); },
    async createChannel({ name, allow = [] }) { calls.channels.push({ name, allow }); n += 1; return `chan-${name}`; },
    async deleteChannel(name) { calls.deletes.push(name); },
    async grantChannel(userId, name) { calls.grants.push({ userId, name }); },
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage(target, id, payload) { calls.edits.push({ target, id, payload }); },
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async setSilence(userId, on) { calls.silences.push({ userId, on }); return true; },
    async revokeChannel(userId, name) { calls.revoke = calls.revoke ?? []; calls.revoke.push({ userId, name }); },
    async adminsIn(ids) { return calls.admins.filter((id) => ids.includes(id)); },
    async displayNames(ids) { return Object.fromEntries(ids.map((id) => [id, `Player ${String(id).replace(/^u/, '')}`])); },
  };
}

function harness() {
  const store = openDb(':memory:');
  const io = createFakeIo();
  const manager = new GameManager({
    store,
    io,
    clock: () => FIXED_NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  return { store, io, manager };
}

async function lobbyWith(manager, ids) {
  await manager.createGame({ guildId: GUILD, channelId: 'lobby-chan', adminId: ids[0], settings: {} });
  for (const id of ids.slice(1)) await manager.join(GUILD, id);
}

async function startGame(roles, { config = {}, players = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'] } = {}) {
  const h = harness();
  await lobbyWith(h.manager, players);
  const res = await h.manager.start({
    guildId: GUILD,
    actorId: players[0],
    overrides: { roles, config },
  });
  assert.equal(res.ok, true, res.content);
  return h;
}

function userWithRole(store, roleId) {
  return store.getPlayers(KEY).find((p) => String(p.role).split(':')[0] === roleId)?.userId ?? null;
}

function others(h, actorId) {
  return h.store.getPlayers(KEY).filter((p) => p.alive && p.userId !== actorId).map((p) => p.userId);
}

function setNight(h, night, phase = 'night') {
  h.store.markPhase(KEY, phase);
  h.manager._patchRun(GUILD, { night });
}

async function submit(h, actorId, ability, targets = [], extra = {}) {
  return h.manager.submit({ guildId: GUILD, actorId, ability, targets, ...extra });
}

describe('lifetime limits: one-per-game / charged abilities', () => {
  it('/infect is once per game (alpha-wolf)', async () => {
    const h = await startGame(['alpha-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const v = others(h, alpha).filter((id) => h.store.getPlayers(KEY).find((p) => p.userId === id).role === 'villager');

    setNight(h, 1);
    const first = await submit(h, alpha, 'infect', [v[0]]);
    assert.equal(first.ok, true, first.content);
    const repeat = await submit(h, alpha, 'infect', [v[1]]);
    assert.equal(repeat.ok, true, 'same-night repeat replaces instead of burning the charge');
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getGame(KEY).settings.flags.counts[`infect:${alpha}`], 1, 'one charge consumed');

    setNight(h, 2);
    const second = await submit(h, alpha, 'infect', [v[0]]);
    assert.equal(second.ok, false);
    assert.match(second.content, /has no uses left this game \(1 per game\)/);
  });

  it('alpha can infect a collaborator but not another wolf', async () => {
    const h = await startGame(['alpha-wolf', 'wolf', 'collaborator', 'seer', 'villager', 'villager']);
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const wolf = userWithRole(h.store, 'wolf');
    const collab = userWithRole(h.store, 'collaborator');
    setNight(h, 1);

    const refused = await submit(h, alpha, 'infect', [wolf]);
    assert.equal(refused.ok, false, 'wolf must be refused');
    assert.match(refused.content, /already a Wolf|cannot turn wolves/);
    assert.equal(h.store.getAction(KEY, 1, 'infect', alpha), null, 'refused attempt stores no action');
    assert.equal(h.store.getGame(KEY).settings.flags.counts?.[`infect:${alpha}`] ?? 0, 0, 'refused attempt burns no charge');

    const allowed = await submit(h, alpha, 'infect', [collab]);
    assert.equal(allowed.ok, true, allowed.content);
    assert.match(allowed.content, /infected/i);
    assert.equal(String(h.store.getAction(KEY, 1, 'infect', alpha).targetId), collab, 'collaborator action stored');
    assert.equal(h.store.getGame(KEY).settings.flags.counts[`infect:${alpha}`], 1, 'charge consumed for collaborator');
  });

  it('/forge allows 2 per game and the same-night repeat does not burn a charge', async () => {
    const h = await startGame(['forger-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const forger = userWithRole(h.store, 'forger-wolf');
    const targets = others(h, forger);

    setNight(h, 1);
    const first = await submit(h, forger, 'forge', [targets[0]], { text: 'Seer' });
    assert.equal(first.ok, true, first.content);
    const repeat = await submit(h, forger, 'forge', [targets[1]], { text: 'Villager' });
    assert.equal(repeat.ok, true, repeat.content);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getGame(KEY).settings.flags.counts[`forge:${forger}`], 1);

    setNight(h, 2);
    const second = await submit(h, forger, 'forge', [targets[2]], { text: 'Doctor' });
    assert.equal(second.ok, true, `second charge should succeed: ${second.content}`);

    setNight(h, 3);
    const third = await submit(h, forger, 'forge', [targets[3]], { text: 'Mayor' });
    assert.equal(third.ok, false);
    assert.match(third.content, /has no uses left this game \(2 per game\)/);
  });

  it('/eclipse is once per game, day-only, and a same-day repeat replaces', async () => {
    const h = await startGame(['shadow-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const shadow = userWithRole(h.store, 'shadow-wolf');

    setNight(h, 1, 'day');
    const first = await h.manager.eclipse({ guildId: GUILD, actorId: shadow });
    assert.equal(first.ok, true, first.content);
    const repeat = await submit(h, shadow, 'eclipse', []);
    assert.equal(repeat.ok, true, 'same-day repeat replaces the pending eclipse');
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getGame(KEY).settings.flags.counts[`eclipse:${shadow}`], 1);

    setNight(h, 2, 'day');
    const second = await h.manager.eclipse({ guildId: GUILD, actorId: shadow });
    assert.equal(second.ok, false);
    assert.match(second.content, /has no uses left this game \(1 per game\)/);
  });

  it('/witch: ward placement/movement is free across nights; curse spends the single charge', async () => {
    const h = await startGame(['witch', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const witch = userWithRole(h.store, 'witch');
    const v = others(h, witch);

    // Old save/kill modes are rejected outright.
    setNight(h, 1);
    assert.equal((await submit(h, witch, 'witch', [v[0]], { mode: 'save' })).ok, false, 'mode save is no longer accepted');
    assert.equal((await submit(h, witch, 'witch', [v[0]], { mode: 'kill' })).ok, false, 'mode kill is no longer accepted');

    // Ward placement is free and repeatable: same-night move replaces, and
    // moving on a later night is still free while the charge is unspent.
    const ward1 = await submit(h, witch, 'witch', [v[0]], { mode: 'ward' });
    assert.equal(ward1.ok, true, ward1.content);
    const move = await submit(h, witch, 'witch', [v[1]], { mode: 'ward' });
    assert.equal(move.ok, true, 'same-night ward move replaces the pending choice');
    assert.match(move.content, /_\(replaced your earlier choice\)_/);
    setNight(h, 2);
    const move2 = await submit(h, witch, 'witch', [v[2]], { mode: 'ward' });
    assert.equal(move2.ok, true, 'later-night ward move is still free while the charge is unspent');

    // Curse spends the charge; any later curse/ward is refused with the
    // exact single-charge wording.
    const curse = await submit(h, witch, 'witch', [v[0]], { mode: 'curse' });
    assert.equal(curse.ok, true, curse.content);
    // Simulate dawn resolution: the pending curse spends the one charge.
    h.manager._patchFlags(GUILD, { witchUsed: { [witch]: 'curse' } });
    setNight(h, 3);
    const after = await submit(h, witch, 'witch', [v[1]], { mode: 'ward' });
    assert.equal(after.ok, false);
    assert.match(after.content, /Your single Witch charge is already spent\./);
  });

  it('resolver-side witch accounting: triggered ward spends the charge once', () => {
    const state = {
      night: 1,
      players: [
        { id: 'w', role: 'witch', alive: true },
        { id: 'v', role: 'villager', alive: true },
      ],
      flags: {},
      config: {},
    };
    const out1 = resolveNight(state, { mauls: ['v'], witch: { actor: 'w', mode: 'ward', target: 'v' } });
    assert.equal(state.flags.witchUsed.w, 'ward');
    assert.ok(!out1.deaths.some((d) => d.id === 'v'), 'ward saves from the night kill');
    assert.equal(state.flags.witchWards.w, undefined, 'triggered ward is removed');

    state.night = 2;
    const out2 = resolveNight(state, { mauls: ['v'], witch: { actor: 'w', mode: 'curse', target: 'v' } });
    assert.ok(!out2.deaths.some((d) => d.id === 'v' && d.cause === 'curse'), 'second curse is ignored by the resolver');
    assert.ok(out2.deaths.some((d) => d.id === 'v' && d.cause === 'maul'), 'the pack maul still resolves normally');
    assert.equal(state.flags.witchUsed.w, 'ward', 'mode does not change after the charge is spent');
  });

  it('/trap is 1 per game by default and follows trapperCharges', async () => {
    const h = await startGame(['trapper', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const trapper = userWithRole(h.store, 'trapper');

    setNight(h, 1);
    const first = await submit(h, trapper, 'trap', []);
    assert.equal(first.ok, true, first.content);
    const repeat = await submit(h, trapper, 'trap', []);
    assert.equal(repeat.ok, true, 'same-night repeat does not burn the charge');
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getGame(KEY).settings.flags.counts[`trap:${trapper}`], 1);

    setNight(h, 2);
    const second = await submit(h, trapper, 'trap', []);
    assert.equal(second.ok, false);
    assert.match(second.content, /has no uses left this game \(1 per game\)/);

    // trapperCharges: 2 allows a second night and refuses the third.
    const h2 = await startGame(['trapper', 'wolf', 'seer', 'villager', 'villager', 'villager'], {
      config: { trapperCharges: 2 },
    });
    const t2 = userWithRole(h2.store, 'trapper');
    setNight(h2, 1);
    assert.equal((await submit(h2, t2, 'trap', [])).ok, true);
    setNight(h2, 2);
    assert.equal((await submit(h2, t2, 'trap', [])).ok, true, 'second charge allowed');
    setNight(h2, 3);
    const third = await submit(h2, t2, 'trap', []);
    assert.equal(third.ok, false);
    assert.match(third.content, /has no uses left this game \(2 per game\)/);

    // trapperCharges: 0 refuses the first use.
    const h3 = await startGame(['trapper', 'wolf', 'seer', 'villager', 'villager', 'villager'], {
      config: { trapperCharges: 0 },
    });
    const t3 = userWithRole(h3.store, 'trapper');
    setNight(h3, 1);
    const none = await submit(h3, t3, 'trap', []);
    assert.equal(none.ok, false);
    assert.match(none.content, /has no uses left this game \(0 per game\)/);
  });

  it('/revive is once per game and repeats the same night without burning the charge', async () => {
    const h = await startGame(['shaman', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const shaman = userWithRole(h.store, 'shaman');
    const alive = others(h, shaman);
    h.store.setAlive(KEY, alive[0], false);
    h.store.setAlive(KEY, alive[1], false);

    setNight(h, 1);
    const first = await submit(h, shaman, 'revive', [alive[0]]);
    assert.equal(first.ok, true, first.content);
    const repeat = await submit(h, shaman, 'revive', [alive[1]]);
    assert.equal(repeat.ok, true, 'same-night repeat replaces the target');
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getGame(KEY).settings.flags.counts[`revive:${shaman}`], 1);

    setNight(h, 2);
    const second = await submit(h, shaman, 'revive', [alive[0]]);
    assert.equal(second.ok, false);
    assert.match(second.content, /has no uses left this game \(1 per game\)/);
  });

  it('/assassinate is once per game, turns the Assassin into a Villager, and the second refusal names the limit', async () => {
    const h = await startGame(['assassin', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const assassin = userWithRole(h.store, 'assassin');
    const targets = others(h, assassin);

    setNight(h, 1);
    const first = await h.manager.assassinate({ guildId: GUILD, actorId: assassin, targetId: targets[0] });
    assert.equal(first.ok, true, first.content);
    assert.equal(h.store.getPlayers(KEY).find((p) => p.userId === assassin).role, 'villager', 'Assassin becomes a plain Villager');
    assert.equal(h.store.getGame(KEY).settings.flags.counts[`assassinate:${assassin}`], 1);

    const second = await submit(h, assassin, 'assassinate', [targets[1]]);
    assert.equal(second.ok, false);
    assert.match(second.content, /has no uses left this game \(1 per game\)/, 'spent blade names the limit, not "different role"');
  });

  it('a new game starts with a clean ledger', async () => {
    const h = await startGame(['alpha-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const alpha = userWithRole(h.store, 'alpha-wolf');
    const v = others(h, alpha).filter((id) => h.store.getPlayers(KEY).find((p) => p.userId === id).role === 'villager');

    setNight(h, 1);
    assert.equal((await submit(h, alpha, 'infect', [v[0]])).ok, true);

    await h.manager.cancel({ guildId: GUILD });
    assert.equal(h.store.getGame(KEY), null);

    await lobbyWith(h.manager, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
    const res = await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['alpha-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager'] },
    });
    assert.equal(res.ok, true, res.content);
    const alpha2 = userWithRole(h.store, 'alpha-wolf');
    assert.equal(h.store.getGame(KEY).settings.flags?.counts, undefined, 'fresh game has no ledger');
    setNight(h, 1);
    const v2 = others(h, alpha2).filter((id) => h.store.getPlayers(KEY).find((p) => p.userId === id).role === 'villager');
    const fresh = await submit(h, alpha2, 'infect', [v2[0]]);
    assert.equal(fresh.ok, true, fresh.content);
  });
});

describe('lifetime limits: cooldowns', () => {
  it('/haunt skips the next night (night N+2 allowed) and same-night repeats replace', async () => {
    const h = await startGame(['nightmare-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const haunter = userWithRole(h.store, 'nightmare-wolf');
    const targets = others(h, haunter);

    setNight(h, 1);
    const first = await submit(h, haunter, 'haunt', [targets[0]]);
    assert.equal(first.ok, true, first.content);
    const repeat = await submit(h, haunter, 'haunt', [targets[1]]);
    assert.equal(repeat.ok, true, repeat.content);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);

    setNight(h, 2);
    const blocked = await submit(h, haunter, 'haunt', [targets[2]]);
    assert.equal(blocked.ok, false);
    assert.match(blocked.content, /still spent — it can be used again once every 2 nights/);

    setNight(h, 3);
    const allowed = await submit(h, haunter, 'haunt', [targets[0]]);
    assert.equal(allowed.ok, true, `N+2 must be allowed: ${allowed.content}`);
  });

  it('/silence skips two nights (night N+3 allowed) and same-night repeats replace', async () => {
    const h = await startGame(['silencer-wolf', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const silencer = userWithRole(h.store, 'silencer-wolf');
    const targets = others(h, silencer);

    setNight(h, 1);
    const first = await submit(h, silencer, 'silence', [targets[0]]);
    assert.equal(first.ok, true, first.content);
    const repeat = await submit(h, silencer, 'silence', [targets[1]]);
    assert.equal(repeat.ok, true, repeat.content);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);

    for (const n of [2, 3]) {
      setNight(h, n);
      const blocked = await submit(h, silencer, 'silence', [targets[0]]);
      assert.equal(blocked.ok, false, `night ${n} is inside the 2-night cooldown`);
      assert.match(blocked.content, /still spent — it can be used again once every 3 nights/);
    }

    setNight(h, 4);
    const allowed = await submit(h, silencer, 'silence', [targets[2]]);
    assert.equal(allowed.ok, true, `N+3 must be allowed: ${allowed.content}`);
  });

  it('cooldowns are per actor: two Nightmare Wolves do not share a clock', async () => {
    const h = await startGame(['nightmare-wolf', 'nightmare-wolf', 'wolf', 'seer', 'villager', 'villager']);
    const haunts = h.store.getPlayers(KEY)
      .filter((p) => String(p.role).split(':')[0] === 'nightmare-wolf')
      .map((p) => p.userId);
    assert.equal(haunts.length, 2);

    setNight(h, 1);
    const first = await submit(h, haunts[0], 'haunt', [others(h, haunts[0])[0]]);
    assert.equal(first.ok, true, first.content);

    setNight(h, 2);
    const otherWolf = await submit(h, haunts[1], 'haunt', [others(h, haunts[1])[0]]);
    assert.equal(otherWolf.ok, true, `the second holder's own cooldown is unused: ${otherWolf.content}`);
  });
});

describe('lifetime limits: per-night rules', () => {
  it('/betray: refused Night 1, accepted any night from Night 2, once per game total', async () => {
    const h = await startGame(['white-werewolf', 'wolf', 'wolf', 'seer', 'villager', 'villager']);
    const white = userWithRole(h.store, 'white-werewolf');
    // Fellow living wolves to betray; pick the two pack wolves.
    const wolves = others(h, white).filter((id) => h.store.getGame(KEY).settings.flags.roles?.[id] === 'wolf'
      || ['wolf'].includes((h.store.getPlayers(KEY).find((p) => p.userId === id) || {}).role))
      .concat(h.store.getPlayers(KEY).filter((p) => p.role === 'wolf' && p.userId !== white).map((p) => p.userId));
    const pack = [...new Set(wolves)].slice(0, 2);
    assert.ok(pack.length >= 2, 'need two living fellow wolves for the once-per-game check');
    const other = others(h, white).find((id) => !pack.includes(id));

    setNight(h, 1);
    const n1 = await submit(h, white, 'betray', [pack[0]]);
    assert.equal(n1.ok, false, 'Night 1 betray is refused');
    assert.match(n1.content, /from Night 2 onward/i);

    // Non-wolf target refused even from Night 2 (charge not spent by a refusal).
    setNight(h, 2);
    const badTarget = await submit(h, white, 'betray', [other]);
    assert.equal(badTarget.ok, false, 'betray target must be a living fellow wolf');

    const n2 = await submit(h, white, 'betray', [pack[0]]);
    assert.equal(n2.ok, true, n2.content);

    // Same-night repeat still replaces (per-night choice), but a second
    // night's betray is refused: once per game total.
    const repeat = await submit(h, white, 'betray', [pack[1]]);
    assert.equal(repeat.ok, true, 'same-night repeat replaces the target');
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);

    // Simulate dawn resolution: the pending betrayal spends the once-per-game flag.
    h.manager._patchFlags(GUILD, { betrayUsed: { [white]: true } });
    setNight(h, 3);
    const second = await submit(h, white, 'betray', [pack[1]]);
    assert.equal(second.ok, false, 'second betray night is refused');
    assert.match(second.content, /once per game/i);

    setNight(h, 4);
    assert.equal((await submit(h, white, 'betray', [pack[1]])).ok, false, 'Night 4 (and every later night) stays refused');
  });

  it('white can keep mauling on a betray night (betray is never forced)', async () => {
    const h = await startGame(['white-werewolf', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const white = userWithRole(h.store, 'white-werewolf');
    const targets = others(h, white);

    setNight(h, 2);
    const maul = await submit(h, white, 'maul', [targets[0]]);
    assert.equal(maul.ok, true, maul.content);
    const pending = h.store.getPendingActions(KEY, 2);
    assert.ok(pending.some((a) => a.type === 'maul' && a.actorId === white), 'maul recorded');
    assert.ok(!pending.some((a) => a.type === 'betray'), 'no betray submitted, none required');
  });

  it('/inspect: one target per night, repeat replaces, no lifetime cap', async () => {
    const h = await startGame(['seer', 'wolf', 'doctor', 'villager', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'seer');
    const targets = others(h, seer);

    setNight(h, 1);
    assert.equal((await submit(h, seer, 'inspect', [targets[0]])).ok, true);
    const repeat = await submit(h, seer, 'inspect', [targets[1]]);
    assert.equal(repeat.ok, true);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    const pending = h.store.getPendingActions(KEY, 1).filter((a) => a.type === 'inspect');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].targetId, targets[1], 'pending target is the replacement');

    setNight(h, 2);
    assert.equal((await submit(h, seer, 'inspect', [targets[2]])).ok, true, 'no per-game cap on inspect');
  });

  it('/sniff: one target per night, repeat replaces, no lifetime cap', async () => {
    const h = await startGame(['wolf-seer', 'wolf', 'doctor', 'villager', 'villager', 'villager']);
    const seer = userWithRole(h.store, 'wolf-seer');
    const targets = others(h, seer);

    setNight(h, 1);
    assert.equal((await submit(h, seer, 'sniff', [targets[0]])).ok, true);
    const repeat = await submit(h, seer, 'sniff', [targets[1]]);
    assert.equal(repeat.ok, true);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getPendingActions(KEY, 1).filter((a) => a.type === 'sniff').length, 1);

    setNight(h, 2);
    assert.equal((await submit(h, seer, 'sniff', [targets[2]])).ok, true);
  });

  it('/frame: one target per night, repeat replaces, no per-game charge', async () => {
    const h = await startGame(['wolf-shaman', 'wolf', 'doctor', 'villager', 'villager', 'villager']);
    const shaman = userWithRole(h.store, 'wolf-shaman');
    const targets = others(h, shaman);

    setNight(h, 1);
    assert.equal((await submit(h, shaman, 'frame', [targets[0]])).ok, true);
    const repeat = await submit(h, shaman, 'frame', [targets[1]]);
    assert.equal(repeat.ok, true);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getPendingActions(KEY, 1).filter((a) => a.type === 'frame').length, 1);

    setNight(h, 2);
    assert.equal((await submit(h, shaman, 'frame', [targets[2]])).ok, true, 'frame has no per-game charge');
  });

  it('/investigate requires three distinct living targets, once per night, no lifetime cap', async () => {
    const h = await startGame(['detective', 'wolf', 'doctor', 'villager', 'villager', 'villager']);
    const det = userWithRole(h.store, 'detective');
    const t = others(h, det);

    setNight(h, 1);
    const short = await submit(h, det, 'investigate', [t[0], t[1]]);
    assert.equal(short.ok, false);
    assert.match(short.content, /Pick exactly three living players for the investigation/);

    const dup = await submit(h, det, 'investigate', [t[0], t[1], t[0]]);
    assert.equal(dup.ok, false);
    assert.match(dup.content, /Pick different players/);

    const ok = await submit(h, det, 'investigate', [t[0], t[1], t[2]]);
    assert.equal(ok.ok, true, ok.content);
    const repeat = await submit(h, det, 'investigate', [t[1], t[2], t[3]]);
    assert.equal(repeat.ok, true);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);

    setNight(h, 2);
    assert.equal((await submit(h, det, 'investigate', [t[0], t[1], t[2]])).ok, true);
  });

  it('/investigate refuses a dead target even when the other two are alive, and resolver ignores dead-at-start targets', async () => {
    const h = await startGame(['detective', 'wolf', 'doctor', 'villager', 'villager', 'villager']);
    const det = userWithRole(h.store, 'detective');
    const t = others(h, det);
    h.store.setAlive(KEY, t[0], false);

    setNight(h, 1);
    const dead = await submit(h, det, 'investigate', [t[0], t[1], t[2]]);
    assert.equal(dead.ok, false);
    assert.match(dead.content, /is dead — choose someone among the living/);
    assert.equal(h.store.getPendingActions(KEY, 1).filter((a) => a.type === 'investigate').length, 0,
      'no pending investigation is recorded for a dead target');

    const ok = await submit(h, det, 'investigate', [t[1], t[2], t[3]]);
    assert.equal(ok.ok, true, ok.content);

    const st = {
      night: 1,
      players: [
        { id: 's', role: 'seer', alive: true },
        { id: 'ws', role: 'wolf-seer', alive: true },
        { id: 'dt', role: 'detective', alive: true },
        { id: 'v', role: 'villager', alive: false },
        { id: 'w', role: 'wolf', alive: true },
      ],
      flags: {},
      config: {},
    };
    const out = resolveNight(st, {
      inspects: { actor: 's', target: 'v' },
      sniffs: { actor: 'ws', target: 'v' },
      investigates: { actor: 'dt', targets: ['v', 'w', 's'] },
    });
    assert.equal(out.results.seer.v, undefined, 'Seer gets no reading on a dead target');
    assert.equal(out.results.wolfSeer.v, undefined, 'Wolf Seer gets no sniff on a dead target');
    assert.equal(out.results.detective.v, undefined, 'Detective gets no reading on a dead target');
    assert.ok(out.audit.some((a) => a.event === 'inspect-ignored' && /not alive/.test(a.detail)));
    assert.ok(out.audit.some((a) => a.event === 'sniff-ignored' && /not alive/.test(a.detail)));
    assert.ok(out.audit.some((a) => a.event === 'investigate-ignored' && /dead or invalid/.test(a.detail)));
  });

  it('/heal: one target per night; the resolver (not the command layer) blocks consecutive repeats unless doctorRepeatHeal', () => {
    const mk = (config = {}) => ({
      night: 1,
      players: [
        { id: 'doc', role: 'doctor', alive: true },
        { id: 'v', role: 'villager', alive: true },
        { id: 'w', role: 'wolf', alive: true },
      ],
      flags: {},
      config,
    });

    const blocked = mk();
    resolveNight(blocked, { heals: [{ actor: 'doc', target: 'v' }] });
    blocked.night = 2;
    const out2 = resolveNight(blocked, { heals: [{ actor: 'doc', target: 'v' }] });
    const ignored = out2.audit.find((a) => a.event === 'heal-ignored' && /repeat-heal/.test(a.detail));
    assert.ok(ignored, 'default config blocks the consecutive same-target heal in the resolver');
    assert.equal(blocked.flags.lastHeal.target, 'v');

    const allowed = mk({ doctorRepeatHeal: true });
    resolveNight(allowed, { heals: [{ actor: 'doc', target: 'v' }] });
    allowed.night = 2;
    const out4 = resolveNight(allowed, { heals: [{ actor: 'doc', target: 'v' }] });
    assert.ok(!out4.audit.some((a) => a.event === 'heal-ignored' && /repeat-heal/.test(a.detail)), 'doctorRepeatHeal allows the repeat');
  });

  it('/heal command layer accepts a second night and a same-night replacement (resolver decides)', async () => {
    const h = await startGame(['doctor', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const doc = userWithRole(h.store, 'doctor');
    const targets = others(h, doc);

    setNight(h, 1);
    assert.equal((await submit(h, doc, 'heal', [targets[0]])).ok, true);
    const repeat = await submit(h, doc, 'heal', [targets[1]]);
    assert.equal(repeat.ok, true);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getPendingActions(KEY, 1).filter((a) => a.type === 'heal').length, 1);

    setNight(h, 2);
    assert.equal((await submit(h, doc, 'heal', [targets[0]])).ok, true, 'no per-game command limit on heal');
  });

  it('/douse: one target per night, later douse overwrites, no lifetime cap', async () => {
    const h = await startGame(['arsonist', 'wolf', 'seer', 'villager', 'villager', 'villager']);
    const ars = userWithRole(h.store, 'arsonist');
    const targets = others(h, ars);

    setNight(h, 1);
    assert.equal((await submit(h, ars, 'douse', [targets[0]])).ok, true);
    const repeat = await submit(h, ars, 'douse', [targets[1]]);
    assert.equal(repeat.ok, true);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    const pending = h.store.getPendingActions(KEY, 1).filter((a) => a.type === 'douse');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].targetId, targets[1]);

    setNight(h, 2);
    assert.equal((await submit(h, ars, 'douse', [targets[2]])).ok, true, 'douse has no per-game cap');
  });

  it('/maul: one pack vote per night, repeat replaces, and a second target needs the Wolf Cub bonus', async () => {
    const h = await startGame(['wolf', 'wolf-cub', 'seer', 'doctor', 'villager', 'villager']);
    const wolf = userWithRole(h.store, 'wolf');
    const targets = others(h, wolf);

    setNight(h, 1);
    const one = await submit(h, wolf, 'maul', [targets[0]]);
    assert.equal(one.ok, true, one.content);
    const repeat = await submit(h, wolf, 'maul', [targets[1]]);
    assert.equal(repeat.ok, true);
    assert.match(repeat.content, /_\(replaced your earlier choice\)_/);
    assert.equal(h.store.getPendingActions(KEY, 1).filter((a) => a.type === 'maul').length, 1);

    const two = await submit(h, wolf, 'maul', [targets[0], targets[1]]);
    assert.equal(two.ok, false);
    assert.match(two.content, /takes exactly one target/);

    h.manager._patchFlags(GUILD, { cubBonusArmed: true });
    const bonus = await submit(h, wolf, 'maul', [targets[0], targets[1]]);
    assert.equal(bonus.ok, true, `cub bonus allows two targets: ${bonus.content}`);
    const three = await submit(h, wolf, 'maul', [targets[0], targets[1], targets[2]]);
    assert.equal(three.ok, false, 'never more than two targets');
  });
});
