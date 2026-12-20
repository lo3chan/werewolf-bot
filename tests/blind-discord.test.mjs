// tests/blind-discord.test.mjs — BLIND adversarial review of the Discord layer.
// Written from "Discord Werewolf Bot Specification v2" ONLY (no src peeking
// beyond public import names): node:test, fake adapters, no network/login.
//
// Covers Spec §1.1–§1.3, §5.1, §8.2 (assassin/infect), §8.3 (token/rate-limit).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PUBLIC_ROLES,
  assertNoSecretRole,
  buildGameCategoryOverwrites,
  grantUser,
  isAdmin,
} from '../src/discord/secrecy.js';
import {
  ALIVE_ROLE,
  DEAD_ROLE,
  silenceOverwrite,
  grantOverwrite,
  applySilence,
  clearSilence,
  grantDenAccess,
  grantLodgeAccess,
  grantGraveyardAccess,
  revokeMasonLodge,
  stripAlive_addDead,
  batchWithBackoff,
} from '../src/discord/permissions.js';
import {
  MAYOR_WEIGHT,
  ECLIPSE_WOLF_WEIGHT,
  MIN_VOTES_DEFAULT,
  buildHangingPoll,
  applyEclipse,
  resolveHangingPoll,
  removeFromPoll,
} from '../src/discord/polls.js';
import {
  EPHEMERAL_FLAG,
  EPHEMERAL_TOKEN_TTL_MS,
  PSYCHIC_DELAY_MIN_MS,
  PSYCHIC_DELAY_MAX_MS,
  ephemeralReply,
  buildRoleCheckButton,
  sanitizeWolfRelay,
  pickDelayMs,
  mustSendFresh,
} from '../src/discord/interactions.js';

// --- fakes -----------------------------------------------------------------
function fakeAdapter() {
  const calls = [];
  return {
    calls,
    getChannel: (id) => ({ id }),
    setOverwrite: async (channelId, userId, perms) => {
      calls.push({ op: 'set', channelId, userId, perms });
    },
    deleteOverwrite: async (channelId, userId) => {
      calls.push({ op: 'delete', channelId, userId });
    },
    assignRole: async (userId, role) => {
      calls.push({ op: 'addRole', userId, role });
    },
    removeRole: async (userId, role) => {
      calls.push({ op: 'removeRole', userId, role });
    },
  };
}
const fakeInteraction = () => {
  const replies = [];
  return {
    replies,
    reply: async (opts) => {
      replies.push(opts);
      return { ok: true };
    },
  };
};

// === §1.1 secrecy ============================================================
describe('§1.1 — only public game-state Discord roles may exist', () => {
  it('public role set is exactly Werewolf Player / Alive / Dead', () => {
    assert.deepEqual([...PUBLIC_ROLES], ['Werewolf Player', 'Alive', 'Dead']);
  });

  it('LEAK-ATTEMPT L1: assigning secret role "Wolf" as a Discord role throws', () => {
    assert.throws(() => assertNoSecretRole('Wolf'), /§1\.1/);
  });

  it('LEAK-ATTEMPT L1b: every secret identity (Seer/Doctor/Mayor/Alpha/…) throws', () => {
    for (const secret of [
      'Wolf', 'Alpha Wolf', 'Seer', 'Doctor', 'Mayor', 'Mason', 'Psychic',
      'Witch', 'Trapper', 'Shaman', 'Assassin', 'Necromancer', 'Drunk',
      'Tanner', 'Insurance Fraudster', 'Arsonist', 'Traitor Wolf', 'Collaborator', 'Detective',
      'Wolf Shaman', 'Silencer Wolf',
    ]) {
      assert.throws(() => assertNoSecretRole(secret), /§1\.1/, `leaked: ${secret}`);
    }
  });

  it('LEAK-ATTEMPT L2: case-variant smuggling ("wolf", "SEER", " alive ") throws', () => {
    for (const sneaky of ['wolf', 'SEER', ' alive ', 'alive ', 'DEAD']) {
      assert.throws(() => assertNoSecretRole(sneaky), /§1\.1/, `leaked: ${sneaky}`);
    }
  });

  it('public roles pass the guard', () => {
    assert.equal(assertNoSecretRole('Alive'), true);
    assert.equal(assertNoSecretRole('Dead'), true);
    assert.equal(assertNoSecretRole('Werewolf Player'), true);
  });
});

// === §1.2 overwrites ==========================================================
describe('§1.2 — per-user overwrites, @everyone denied, admin warning', () => {
  it('@everyone is denied ViewChannel on the game category', () => {
    const ow = buildGameCategoryOverwrites('guild-1');
    assert.deepEqual(ow, [{ id: 'guild-1', deny: ['ViewChannel'] }]);
  });

  it('category builder requires the everyone id', () => {
    assert.throws(() => buildGameCategoryOverwrites(''), /everyoneId/);
  });

  it('LEAK-ATTEMPT L3: den access is issued per-user, never as a role-wide grant', async () => {
    const adapter = fakeAdapter();
    const everyoneId = 'guild-1'; // == @everyone role id per discord.js guide
    const wolves = ['u1', 'u2', 'u3'];
    for (const u of wolves) await grantDenAccess(adapter, 'den', u);
    assert.equal(adapter.calls.length, 3);
    for (const c of adapter.calls) {
      assert.equal(c.op, 'set');
      assert.equal(c.channelId, 'den');
      assert.ok(wolves.includes(c.userId), 'overwrite must target an individual user');
      assert.notEqual(c.userId, everyoneId, 'must never key the grant to @everyone');
      assert.deepEqual(c.perms.Allow.sort(), ['SendMessages', 'ViewChannel']);
    }
  });

  it('grantUser descriptor targets exactly one user id', () => {
    assert.deepEqual(grantUser('u9'), { id: 'u9', allow: ['ViewChannel', 'SendMessages'] });
  });

  it('LEAK-ATTEMPT L5: silence touches ONLY SendMessages (no ViewChannel collateral)', async () => {
    assert.deepEqual(silenceOverwrite(), { Deny: ['SendMessages'] });
    const adapter = fakeAdapter();
    await applySilence(adapter, 'victim', 'village-square');
    assert.deepEqual(adapter.calls, [
      { op: 'set', channelId: 'village-square', userId: 'victim', perms: { Deny: ['SendMessages'] } },
    ]);
  });

  it('silence clears at Night Start via delete (no allow-flip residue)', async () => {
    const adapter = fakeAdapter();
    await clearSilence(adapter, 'victim', 'village-square');
    assert.deepEqual(adapter.calls, [
      { op: 'delete', channelId: 'village-square', userId: 'victim' },
    ]);
  });

  it('mason revoke deletes the lodge overwrite (double-agent mode left to caller)', async () => {
    const adapter = fakeAdapter();
    await revokeMasonLodge(adapter, 'lodge', 'ließt');
    assert.deepEqual(adapter.calls, [{ op: 'delete', channelId: 'lodge', userId: 'ließt' }]);
  });

  it('death transition removes @Alive then adds @Dead (public roles only)', async () => {
    const adapter = fakeAdapter();
    await stripAlive_addDead(adapter, 'corpse');
    assert.deepEqual(adapter.calls, [
      { op: 'removeRole', userId: 'corpse', role: ALIVE_ROLE },
      { op: 'addRole', userId: 'corpse', role: DEAD_ROLE },
    ]);
    assert.equal(ALIVE_ROLE, 'Alive');
    assert.equal(DEAD_ROLE, 'Dead');
  });

  it('admin player triggers a lobby warning naming the bypass risk', () => {
    const w = isAdmin({ user: { username: 'Sneaky' }, permissions: { has: (f) => f === 'Administrator' } });
    assert.ok(typeof w === 'string' && w.includes('Sneaky'));
    assert.ok(w.includes('#wolf-den') || w.includes('bypass'));
  });

  it('admin detected via bitfield number, bigint, and isAdmin shape', () => {
    assert.ok(isAdmin({ id: 'a', permissions: 8 }));
    assert.ok(isAdmin({ id: 'b', permissions: 8n }));
    assert.ok(isAdmin({ id: 'c', isAdmin: true }));
  });

  it('non-admin yields no warning', () => {
    assert.equal(isAdmin({ user: { username: 'V' }, permissions: { has: () => false } }), null);
    assert.equal(isAdmin({ id: 'v', permissions: 0 }), null);
  });
});

// === §5.1 polls ===============================================================
describe('§5.1 — hanging poll weights, threshold, ties, eclipse', () => {
  it('mayor vote always counts double (independent of eclipse)', () => {
    assert.equal(MAYOR_WEIGHT, 2);
    const poll = buildHangingPoll(['m', 'a', 'b'], { mayorId: 'm' });
    assert.equal(poll.weights.m, 2);
    assert.equal(poll.weights.a, 1);
  });

  it('eclipse forces anonymous + living-wolf 2x weight', () => {
    const poll = buildHangingPoll(['w', 'v'], { wolvesSet: new Set(['w']), eclipseActive: true });
    assert.equal(poll.anonymous, true);
    assert.equal(poll.weights.w, ECLIPSE_WOLF_WEIGHT);
    assert.equal(poll.weights.v, 1);
  });

  it('eclipse is day-scoped and non-mutating (caller poll untouched)', () => {
    const base = buildHangingPoll(['w', 'v'], { wolvesSet: new Set(['w']) });
    const before = JSON.parse(JSON.stringify(base));
    const eclipsed = applyEclipse(base, new Set(['w']));
    assert.deepEqual(base, before, 'caller poll must not mutate');
    assert.notEqual(eclipsed, base);
    assert.equal(eclipsed.anonymous, true);
    assert.equal(eclipsed.weights.w, 2);
    assert.equal(eclipsed.weights.v, before.weights.v);
  });

  it('min-2 threshold is checked BEFORE ties (lone 1-vote leader hangs nobody)', () => {
    assert.equal(MIN_VOTES_DEFAULT, 2);
    const r = resolveHangingPoll({ a: 'x' }, {}, { minVotes: 2 });
    assert.equal(r.hangedId, null);
    assert.equal(r.reason, 'min-threshold');
    assert.equal(r.tie, false);
  });

  it('tie above threshold hangs nobody (default no-lynch)', () => {
    const r = resolveHangingPoll({ a: 'x', b: 'y', c: 'x', d: 'y' }, {}, { minVotes: 2 });
    assert.equal(r.hangedId, null);
    assert.equal(r.tie, true);
    assert.equal(r.reason, 'tie-no-lynch');
  });

  it('clear weighted winner hangs (mayor 2x breaks the tie)', () => {
    const r = resolveHangingPoll({ m: 'x', v: 'y' }, { m: 2, v: 1 });
    assert.equal(r.hangedId, 'x');
    assert.equal(r.reason, 'winner');
  });

  it('assassin kill cancels votes BOTH ways and removes victim from options', () => {
    const poll = {
      options: ['killer', 'victim', 'other'],
      weights: { killer: 1, victim: 1, other: 1 },
      votes: { killer: 'victim', victim: 'other', other: 'victim' },
    };
    const out = removeFromPoll(poll, 'victim');
    assert.deepEqual(out.options, ['killer', 'other']);
    assert.ok(!('victim' in out.weights));
    assert.ok(!('victim' in out.votes), 'vote CAST by victim cancelled');
    assert.ok(!Object.values(out.votes).includes('victim'), 'votes FOR victim cancelled');
    // R0-3 clone-on-entry: input poll untouched, output is a fresh object.
    assert.deepEqual(poll.options, ['killer', 'victim', 'other']);
    assert.deepEqual(poll.weights, { killer: 1, victim: 1, other: 1 });
    assert.deepEqual(poll.votes, { killer: 'victim', victim: 'other', other: 'victim' });
    assert.notEqual(out, poll);
    assert.notEqual(out.options, poll.options);
    assert.notEqual(out.weights, poll.weights);
    assert.notEqual(out.votes, poll.votes);
  });

  it('removeFromPoll supports Map-shaped votes', () => {
    const poll = { options: ['a', 'b'], votes: new Map([['a', 'b'], ['b', 'a']]) };
    const out = removeFromPoll(poll, 'b');
    assert.deepEqual(out.options, ['a']);
    assert.ok(!out.votes.has('b'));
    assert.ok(![...out.votes.values()].includes('b'));
    assert.ok(out.votes instanceof Map, 'output preserves Map votes shape');
    // R0-3 clone-on-entry: input untouched (options + Map votes intact).
    assert.deepEqual(poll.options, ['a', 'b']);
    assert.ok(poll.votes instanceof Map);
    assert.equal(poll.votes.get('a'), 'b');
    assert.equal(poll.votes.get('b'), 'a');
    assert.notEqual(out, poll);
    assert.notEqual(out.options, poll.options);
    assert.notEqual(out.votes, poll.votes);
  });
});

// === §1.3 / §8.3 interactions =================================================
describe('§1.3/§8.3 — ephemeral-first replies, psychic hygiene, token TTL', () => {
  it('LEAK-ATTEMPT L4: sanitizer strips mentions, reply refs, emoji, identity', () => {
    const out = sanitizeWolfRelay({
      author: { username: 'AliceWolf' },
      content: 'hey <@123> and <@&456> see <#789> @everyone @here <:wolf:111> <a:howl:222> :seer: — as AliceWolf says hi',
      mentions: ['AliceWolf'],
      emojis: ['wolf'],
      replyRef: { messageId: 'm1' },
    });
    assert.equal(out.author, null);
    assert.equal(out.avatar, null);
    assert.deepEqual(out.mentions, []);
    assert.deepEqual(out.emojis, []);
    assert.equal(out.replyRef, null);
    assert.ok(!out.content.includes('<@'), 'user/role/channel mention survived');
    assert.ok(!out.content.includes('@everyone') && !out.content.includes('@here'));
    assert.ok(!/<a?:\w+:\d+>/.test(out.content), 'custom emoji survived');
    assert.ok(!/:\w+:/.test(out.content), 'shortcode emoji survived');
    assert.ok(!/alicewolf/i.test(out.content), 'plaintext author name survived');
  });

  it('LEAK-ATTEMPT L6: role-check button + ephemeral reply expose nothing public', async () => {
    const payload = buildRoleCheckButton();
    const text = JSON.stringify(payload);
    for (const secret of ['Wolf', 'Seer', 'Mason', 'Alive', 'Dead']) {
      assert.ok(!text.includes(secret), `button leaks "${secret}"`);
    }
    const ix = fakeInteraction();
    await ephemeralReply(ix, 'You are the Seer.');
    assert.equal(ix.replies.length, 1);
    assert.equal(ix.replies[0].flags, 64);
  });

  it('ephemeral flag is exactly MessageFlags.Ephemeral (1<<6 = 64)', () => {
    assert.equal(EPHEMERAL_FLAG, 64);
    assert.equal(EPHEMERAL_FLAG, 1 << 6);
  });

  it('every role command reply is a FRESH ephemeral reply (never an edit)', async () => {
    const ix = fakeInteraction();
    ix.editReply = async () => {
      throw new Error('must not edit');
    };
    await ephemeralReply(ix, 'healed');
    assert.equal(ix.replies[0].ephemeral, true);
    assert.equal(ix.replies[0].flags, EPHEMERAL_FLAG);
  });

  it('token TTL is 15 minutes; stale tokens must send fresh', () => {
    assert.equal(EPHEMERAL_TOKEN_TTL_MS, 15 * 60 * 1000);
    assert.equal(mustSendFresh(14 * 60 * 1000), false);
    assert.equal(mustSendFresh(16 * 60 * 1000), true);
  });

  it('psychic delay is uniform in [15, 45] minutes', () => {
    assert.equal(PSYCHIC_DELAY_MIN_MS, 15 * 60 * 1000);
    assert.equal(PSYCHIC_DELAY_MAX_MS, 45 * 60 * 1000);
    assert.equal(pickDelayMs(() => 0), PSYCHIC_DELAY_MIN_MS);
    assert.equal(pickDelayMs(() => 0.9999999) <= PSYCHIC_DELAY_MAX_MS, true);
    for (let i = 0; i < 50; i++) {
      const d = pickDelayMs();
      assert.ok(d >= PSYCHIC_DELAY_MIN_MS && d <= PSYCHIC_DELAY_MAX_MS);
    }
  });

  it('§8.3 rate-limit batching retries 429 with backoff and preserves order', async () => {
    const sleeps = [];
    let n = 0;
    const out = await batchWithBackoff(
      ['a', 'b', 'c'],
      async (x) => {
        if (x === 'b' && n++ === 0) {
          const e = new Error('slow down');
          e.status = 429;
          throw e;
        }
        return x.toUpperCase();
      },
      { batchSize: 2, baseDelayMs: 5, sleep: async (ms) => sleeps.push(ms) },
    );
    assert.deepEqual(out, ['A', 'B', 'C']);
    assert.ok(sleeps.length >= 1, 'expected a backoff sleep after the 429');
  });

  it('batching rethrows non-429 errors immediately', async () => {
    const boom = new Error('bad key');
    boom.status = 403;
    await assert.rejects(
      batchWithBackoff(['x'], async () => { throw boom; }, { sleep: async () => {} }),
      /bad key/,
    );
  });
});
