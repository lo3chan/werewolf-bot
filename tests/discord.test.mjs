// tests/discord.test.mjs — WS-DISCORD adapter tests (Spec v2).
// node:test only, fake guild/channel/interaction objects — no network/login.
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
  ROLE_CHECK_BUTTON_ID,
  ephemeralReply,
  buildRoleCheckButton,
  sanitizeWolfRelay,
  pickDelayMs,
  mustSendFresh,
} from '../src/discord/interactions.js';

// --- fakes ---------------------------------------------------------------

/** Minimal guild/channel adapter per the shape documented in permissions.js. */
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

const adminMember = (username = 'SneakyAdmin') => ({
  user: { username },
  permissions: { has: (flag) => flag === 'Administrator' },
});
const plainMember = () => ({
  user: { username: 'Villager' },
  permissions: { has: () => false },
});

// --- secrecy (§1.1, §1.2) --------------------------------------------------

describe('secrecy (§1.1 public roles only)', () => {
  it('exposes exactly the three public game-state roles', () => {
    assert.deepEqual([...PUBLIC_ROLES], ['Werewolf Player', 'Alive', 'Dead']);
  });

  it('allows each public role through the guard', () => {
    assert.equal(assertNoSecretRole('Werewolf Player'), true);
    assert.equal(assertNoSecretRole('Alive'), true);
    assert.equal(assertNoSecretRole('Dead'), true);
  });

  it('rejects every secret identity (Wolf/Seer/…)', () => {
    for (const secret of ['Wolf', 'Alpha Wolf', 'Seer', 'Doctor', 'Mayor', 'Mason']) {
      assert.throws(() => assertNoSecretRole(secret), /§1\.1/);
    }
  });

  it('rejects unknown names too (allowlist, not denylist)', () => {
    assert.throws(() => assertNoSecretRole('Narrator'), /Allowed/);
    assert.throws(() => assertNoSecretRole(''), /refusing/);
  });
});

describe('secrecy (§1.2 overwrites + admin warning)', () => {
  it('denies ViewChannel for @everyone on the game category', () => {
    const ow = buildGameCategoryOverwrites('guild-1');
    assert.equal(ow.length, 1);
    assert.equal(ow[0].id, 'guild-1');
    assert.deepEqual(ow[0].deny, ['ViewChannel']);
  });

  it('grants per-user ViewChannel+SendMessages for private channels', () => {
    const ow = grantUser('user-9');
    assert.equal(ow.id, 'user-9');
    assert.deepEqual(ow.allow, ['ViewChannel', 'SendMessages']);
  });

  it('requires ids', () => {
    assert.throws(() => buildGameCategoryOverwrites(''), /everyoneId/);
    assert.throws(() => grantUser(), /userId/);
  });

  it('returns a lobby warning string when an admin joins', () => {
    const warning = isAdmin(adminMember());
    assert.equal(typeof warning, 'string');
    assert.match(warning, /Administrator/);
    assert.match(warning, /bypass/);
  });

  it('returns null for non-admin players', () => {
    assert.equal(isAdmin(plainMember()), null);
  });

  it('detects admin from a raw bitfield too', () => {
    assert.equal(typeof isAdmin({ permissions: 8n, id: 'x' }), 'string');
    assert.equal(isAdmin({ permissions: 0 }), null);
  });
});

// --- permissions (§1.2, §8.2, §8.3) -----------------------------------------

describe('permissions (§1.2 silence)', () => {
  it('applySilence sets a SendMessages:Deny user overwrite on the village', async () => {
    const adapter = fakeAdapter();
    await applySilence(adapter, 'victim-1', 'village-square');
    assert.equal(adapter.calls.length, 1);
    assert.equal(adapter.calls[0].op, 'set');
    assert.equal(adapter.calls[0].channelId, 'village-square');
    assert.equal(adapter.calls[0].userId, 'victim-1');
    assert.deepEqual(adapter.calls[0].perms, { Deny: ['SendMessages'] });
  });

  it('clearSilence removes the overwrite at Night Start', async () => {
    const adapter = fakeAdapter();
    await clearSilence(adapter, 'victim-1', 'village-square');
    assert.deepEqual(adapter.calls, [
      { op: 'delete', channelId: 'village-square', userId: 'victim-1' },
    ]);
  });

  it('validates arguments', async () => {
    const adapter = fakeAdapter();
    await assert.rejects(() => applySilence(adapter, '', 'village-square'), /§1\.2/);
    await assert.rejects(() => clearSilence(adapter, 'u', ''), /§1\.2/);
  });
});

describe('permissions (private-channel grants + mason revoke, §1.2/§8.2)', () => {
  it('grants den / lodge / graveyard access', async () => {
    const adapter = fakeAdapter();
    await grantDenAccess(adapter, 'wolf-den', 'wolf-1');
    await grantLodgeAccess(adapter, 'mason-lodge', 'mason-1');
    await grantGraveyardAccess(adapter, 'graveyard', 'necro-1');
    assert.deepEqual(adapter.calls, [
      { op: 'set', channelId: 'wolf-den', userId: 'wolf-1', perms: { Allow: ['ViewChannel', 'SendMessages'] } },
      { op: 'set', channelId: 'mason-lodge', userId: 'mason-1', perms: { Allow: ['ViewChannel', 'SendMessages'] } },
      { op: 'set', channelId: 'graveyard', userId: 'necro-1', perms: { Allow: ['ViewChannel', 'SendMessages'] } },
    ]);
  });

  it('revokeMasonLodge drops the infected mason overwrite (§8.2 Alpha)', async () => {
    const adapter = fakeAdapter();
    await revokeMasonLodge(adapter, 'mason-lodge', 'infected-1');
    assert.deepEqual(adapter.calls, [
      { op: 'delete', channelId: 'mason-lodge', userId: 'infected-1' },
    ]);
  });

  it('stripAlive_addDead removes Alive then adds Dead (§8.2)', async () => {
    const adapter = fakeAdapter();
    await stripAlive_addDead(adapter, 'dead-1');
    assert.deepEqual(adapter.calls, [
      { op: 'removeRole', userId: 'dead-1', role: 'Alive' },
      { op: 'addRole', userId: 'dead-1', role: 'Dead' },
    ]);
  });
});

describe('permissions (batchWithBackoff, §8.3 rate limits)', () => {
  it('processes a 22-player game in batches', async () => {
    const players = Array.from({ length: 22 }, (_, i) => `p${i}`);
    const seen = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const results = await batchWithBackoff(
      players,
      async (p) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          // Yield so every member of the current batch is genuinely running
          // at the same time; without this the counter could never rise.
          await new Promise((resolve) => setTimeout(resolve, 1));
          seen.push(p);
          return `role:${p}`;
        } finally {
          inFlight -= 1;
        }
      },
      { batchSize: 5 },
    );
    assert.equal(results.length, 22);
    assert.deepEqual(results, players.map((p) => `role:${p}`));
    assert.deepEqual([...seen].sort(), [...players].sort());
    // 22 players / 5 = four full batches + a 2-player tail: the batch is real
    // (5 running together, not one at a time) and the cap holds (never 22).
    assert.equal(maxInFlight, 5, `expected batches of 5 to run together, saw ${maxInFlight}`);
    assert.ok(maxInFlight <= 5, `batchSize 5 exceeded: ${maxInFlight} calls in flight`);
  });

  it('never exceeds batchSize in flight, and does reach it', async () => {
    for (const batchSize of [1, 3, 8]) {
      const items = Array.from({ length: 22 }, (_, i) => i);
      let inFlight = 0;
      let maxInFlight = 0;
      await batchWithBackoff(
        items,
        async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await new Promise((resolve) => setTimeout(resolve, 1));
            return null;
          } finally {
            inFlight -= 1;
          }
        },
        { batchSize },
      );
      assert.equal(maxInFlight, batchSize, `batchSize ${batchSize} produced ${maxInFlight} in flight`);
    }
  });

  it('backs off exponentially on 429 then succeeds', async () => {
    const delays = [];
    let attempts = 0;
    const out = await batchWithBackoff(
      ['solo'],
      async () => {
        attempts += 1;
        if (attempts <= 3) throw { status: 429 };
        return 'ok';
      },
      { batchSize: 5, baseDelayMs: 1000, sleep: async (ms) => delays.push(ms) },
    );
    assert.deepEqual(out, ['ok']);
    assert.equal(attempts, 4);
    assert.deepEqual(delays, [1000, 2000, 4000]);
  });

  it('rethinks non-429 errors immediately and gives up past maxRetries', async () => {
    const adapter = { calls: 0 };
    await assert.rejects(
      () => batchWithBackoff(['x'], async () => { adapter.calls += 1; throw new Error('boom'); }, { sleep: async () => {} }),
      /boom/,
    );
    assert.equal(adapter.calls, 1); // no retry for non-429

    let tries = 0;
    await assert.rejects(
      () =>
        batchWithBackoff(['y'], async () => { tries += 1; throw { code: 429 }; }, {
          maxRetries: 2,
          baseDelayMs: 1,
          sleep: async () => {},
        }),
      (err) => err.code === 429,
    );
    assert.equal(tries, 3); // 1 initial + 2 retries
  });
});

// --- polls (§5.1, §4.1, §8.2) --------------------------------------------------

describe('polls (§5.1 weights: mayor 2, eclipse wolf 2x + anonymous force)', () => {
  const alive = ['mayor', 'wolf1', 'wolf2', 'villager'];

  it('gives the mayor weight 2, everyone else 1', () => {
    const poll = buildHangingPoll(alive, { mayorId: 'mayor' });
    assert.equal(poll.weights.mayor, MAYOR_WEIGHT);
    assert.equal(poll.weights.villager, 1);
    assert.equal(poll.anonymous, false);
  });

  it('eclipse forces anonymous and doubles living-wolf weight (§4.1)', () => {
    const poll = buildHangingPoll(alive, {
      mayorId: 'mayor',
      eclipseActive: true,
      wolvesSet: new Set(['wolf1', 'wolf2']),
    });
    assert.equal(poll.anonymous, true);
    assert.equal(poll.weights.wolf1, ECLIPSE_WOLF_WEIGHT);
    assert.equal(poll.weights.wolf2, ECLIPSE_WOLF_WEIGHT);
    assert.equal(poll.weights.villager, 1);
    assert.equal(poll.weights.mayor, 2); // mayor keeps its standing weight
  });

  it('lists every living player as an option', () => {
    const poll = buildHangingPoll([{ id: 'a' }, 'b'], {});
    assert.deepEqual(poll.options, ['a', 'b', 'kill-no-one']);
  });

  it('applyEclipse is day-scoped: original weights untouched', () => {
    const base = buildHangingPoll(alive, { mayorId: 'mayor' });
    const before = { ...base.weights };
    const day = applyEclipse(base, ['wolf1']);
    assert.equal(day.anonymous, true);
    assert.equal(day.weights.wolf1, 2);
    assert.equal(day.weights.villager, 1);
    assert.deepEqual(base.weights, before);
  });
});

describe('polls (§5.1 resolution: min-2 threshold, ties)', () => {
  it('hangs a clear winner', () => {
    const r = resolveHangingPoll({ a: 'x', b: 'x', c: 'y' }, {});
    assert.equal(r.hangedId, 'x');
    assert.equal(r.tie, false);
    assert.equal(r.reason, 'winner');
  });

  it('requires at least 2 votes on the leader (min-threshold)', () => {
    const lone = resolveHangingPoll({ a: 'x' }, {});
    assert.equal(lone.hangedId, null);
    assert.equal(lone.tie, false);
    assert.equal(lone.reason, 'min-threshold');

    const none = resolveHangingPoll({}, {});
    assert.equal(none.reason, 'min-threshold');
    assert.equal(none.hangedId, null);
  });

  it('ties hang no one (tie-no-lynch default)', () => {
    const r = resolveHangingPoll({ a: 'x', b: 'x', c: 'y', d: 'y' }, {});
    assert.equal(r.hangedId, null);
    assert.equal(r.tie, true);
    assert.equal(r.reason, 'tie-no-lynch');
  });

  it('counts the mayor vote double', () => {
    // mayor(x) weight 2: x totals 3 vs 2 for y → x hangs.
    const r = resolveHangingPoll(
      { mayor: 'x', v1: 'x', v2: 'y', v3: 'y' },
      { mayor: 2, v1: 1, v2: 1, v3: 1 },
    );
    assert.equal(r.hangedId, 'x');
    // …but without the weight it would be a 2–2 tie.
    const tied = resolveHangingPoll({ mayor: 'x', v1: 'x', v2: 'y', v3: 'y' }, {});
    assert.equal(tied.reason, 'tie-no-lynch');
  });
});

describe('polls (§8.2 assassin mid-phase removal)', () => {
  it('removes the victim from options and cancels their vote', () => {
    const poll = {
      options: ['a', 'victim', 'c'],
      weights: { a: 1, victim: 1, c: 1 },
      votes: { victim: 'a', a: 'victim', c: 'victim' },
    };
    const out = removeFromPoll(poll, 'victim');
    assert.deepEqual(out.options, ['a', 'c']);
    assert.ok(!('victim' in out.votes)); // victim's own vote cancelled
    assert.ok(!Object.values(out.votes).includes('victim')); // votes FOR victim dropped
    assert.equal(out.votes.c, undefined);
    assert.deepEqual(Object.keys(out.weights).sort(), ['a', 'c']);
    // R0-3 clone-on-entry: input untouched, output is a fresh object.
    assert.deepEqual(poll.options, ['a', 'victim', 'c']);
    assert.deepEqual(poll.weights, { a: 1, victim: 1, c: 1 });
    assert.deepEqual(poll.votes, { victim: 'a', a: 'victim', c: 'victim' });
    assert.notEqual(out, poll);
    assert.notEqual(out.options, poll.options);
    assert.notEqual(out.weights, poll.weights);
    assert.notEqual(out.votes, poll.votes);
  });
});

// --- interactions (§1.3, §8.3) ---------------------------------------------------

describe('interactions (§1.3 ephemeral-first)', () => {
  it('ephemeralReply sends a fresh reply flagged ephemeral', async () => {
    let got;
    const interaction = { reply: async (opts) => { got = opts; return 'sent'; } };
    const res = await ephemeralReply(interaction, 'You are the Seer.');
    assert.equal(res, 'sent');
    assert.equal(got.content, 'You are the Seer.');
    assert.ok((got.flags & EPHEMERAL_FLAG) !== 0);
    assert.equal(EPHEMERAL_FLAG, 64);
  });

  it('ephemeralReply requires a live interaction object', async () => {
    await assert.rejects(() => ephemeralReply({}, 'hi'), /§1\.3/);
    await assert.rejects(() => ephemeralReply(null, 'hi'), /§1\.3/);
  });

  it('buildRoleCheckButton returns a Check-Your-Role button payload', () => {
    const msg = buildRoleCheckButton();
    const btn = msg.components[0].components[0];
    assert.equal(btn.custom_id, ROLE_CHECK_BUTTON_ID);
    assert.equal(btn.label, 'Check Your Role');
    assert.equal(btn.style, 1);
    assert.equal(msg.components[0].type, 1);
    assert.equal(btn.type, 2);
  });
});

describe('interactions (§1.3 psychic sanitizer + delay)', () => {
  it('strips author, mentions, emojis, reply refs and mass pings', () => {
    const out = sanitizeWolfRelay({
      author: { username: 'WolfAlice', avatarUrl: 'https://cdn/x.png' },
      mentions: ['<@123>', '<@&456>'],
      emojis: ['<:fang:789>'],
      replyRef: { messageId: 'm1' },
      content:
        'WolfAlice here <@123> and <@&456> in <#999> @everyone ' +
        'attack <:fang:789> tonight :dagger: agreed?',
    });
    assert.ok(!out.content.includes('WolfAlice'));
    assert.ok(!out.content.includes('<@123>'));
    assert.ok(!out.content.includes('<@&456>'));
    assert.ok(!out.content.includes('<#999>'));
    assert.ok(!out.content.includes('@everyone'));
    assert.ok(!out.content.includes('<:fang:789>'));
    assert.ok(!out.content.includes(':dagger:'));
    assert.equal(out.author, null);
    assert.equal(out.avatar, null);
    assert.deepEqual(out.mentions, []);
    assert.deepEqual(out.emojis, []);
    assert.equal(out.replyRef, null);
  });

  it('preserves the underlying message text', () => {
    const out = sanitizeWolfRelay({ content: 'attack at dawn' });
    assert.match(out.content, /attack at dawn/);
  });

  it('picks delays inside the 15–45 minute window', () => {
    assert.equal(pickDelayMs(() => 0), PSYCHIC_DELAY_MIN_MS);
    assert.equal(pickDelayMs(() => 0.9999999), PSYCHIC_DELAY_MAX_MS);
    const mid = pickDelayMs(() => 0.5);
    assert.ok(mid >= PSYCHIC_DELAY_MIN_MS && mid <= PSYCHIC_DELAY_MAX_MS);
    assert.ok(PSYCHIC_DELAY_MIN_MS === 15 * 60 * 1000);
    assert.ok(PSYCHIC_DELAY_MAX_MS === 45 * 60 * 1000);
  });
});

describe('interactions (§8.3 ephemeral token rule)', () => {
  it('mustSendFresh only after the 15-minute token TTL', () => {
    assert.equal(EPHEMERAL_TOKEN_TTL_MS, 15 * 60 * 1000);
    assert.equal(mustSendFresh(14 * 60 * 1000), false);
    assert.equal(mustSendFresh(15 * 60 * 1000), false); // boundary: not yet expired
    assert.equal(mustSendFresh(15 * 60 * 1000 + 1), true);
    assert.equal(mustSendFresh(60 * 60 * 1000), true);
  });
});
