// BLIND narrator+scheduler review — Spec v2 §1.2, §2.1, §2.2, §3.1, §4.1, §5.3, §6, §7, §8.3.
// Written from the spec text alone (no access to implementation internals).
// Run: node --test tests/blind-narrator-scheduler.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  GEMMA_SEED,
  STATIC_MODEL,
  MODEL_TIERS,
  FLASH_DEFAULT,
  mergeModels,
  prependInstructionsForGemma,
  buildRequestBody,
  redactForAI,
  renderStaticTemplate,
  generateSummary,
} from '../src/ai/narrator.js';
import {
  parseClockString,
  tzOffsetMinutes,
  etWallToUtcMs,
  parseETTime,
  computeNextFire,
  dawnLockout,
  maulConsensus,
  buildWitchPingPayload,
  reminderAt,
  isOverdue,
  resolveMissedTransitions,
} from '../src/scheduler/phases.js';
import {
  validateStart,
  provisionPlan,
  modKillPlan,
  zeroMaulCheck,
} from '../src/scheduler/lifecycle.js';
import { openDb } from '../src/store/db.js';
import { canSendRumor, stripPings } from '../src/social/rumor.js';
import {
  setLastWords,
  getLastWords,
  resolveDeathMessage,
  MANGLED_LABEL,
} from '../src/social/lastwords.js';

// --- hostile fetch doubles (spec §7.1 waterfall) ---
const okRes = (text) => ({
  ok: true,
  status: 200,
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
});
const errRes = (status) => ({
  ok: false,
  status,
  statusText: 'ERR',
  json: async () => ({ error: { message: `mock ${status}` } }),
});
const networkDown = async () => {
  throw new TypeError('fetch failed');
};
const EVT = {
  deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'Wolf maul', lastWords: 'Catch them!' }],
  rumorCount: 2,
  thwartedAttack: true,
};

describe('blind §7.2 redaction: allowlist shape', () => {
  it('output has exactly the 6 spec-allowed keys (§7.2)', () => {
    const r = redactForAI(EVT);
    assert.deepEqual(Object.keys(r).sort(), [
      'causes',
      'deceasedNames',
      'lastWords',
      'revealedRoles',
      'rumorCount',
      'thwartedAttack',
    ]);
  });

  it('smuggling attempt: every top-level forbidden key is dropped (§7.2 NEVER list)', () => {
    const forbidden = [
      'livingPlayers', 'livingSecretRoles', 'secretRoles', 'roles',
      'healerId', 'healedBy', 'doctorTarget', 'savedBy', 'witchSave',
      'framerId', 'framedBy', 'silencerId', 'silencedBy',
      'wolfDenLogs', 'wolfDen', 'denLogs', 'psychicSnippets',
    ];
    const evt = { deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'x', lastWords: 'y' }] };
    for (const k of forbidden) evt[k] = `LEAK-SENTINEL-${k}`;
    const r = redactForAI(evt);
    const blob = JSON.stringify(r);
    for (const k of forbidden) {
      assert.ok(!(k in r), `leaked key: ${k}`);
      assert.ok(!blob.includes(`LEAK-SENTINEL-${k}`), `leaked value for: ${k}`);
    }
  });

  it('smuggling attempt: extra keys riding inside deaths[] entries are dropped', () => {
    const r = redactForAI({
      deaths: [{
        name: 'Ava', revealedRole: 'Seer', cause: 'maul', lastWords: 'bye',
        secretRoles: { Bob: 'Wolf-SENTINEL' },
        healerId: 'HEALER-SENTINEL',
        doctorTarget: 'DOCTARGET-SENTINEL',
        silencerId: 'SILENCER-SENTINEL',
        wolfDenLogs: ['PLAN-SENTINEL attack at dawn'],
        psychicSnippets: ['SNIPPET-SENTINEL'],
        livingPlayers: ['LIVING-SENTINEL'],
        roles: ['ROLES-SENTINEL'],
      }],
      rumorCount: 0,
    });
    const blob = JSON.stringify(r);
    for (const s of ['SENTINEL']) assert.ok(!blob.includes(s), `smuggled payload leaked: ${blob}`);
    assert.deepEqual(r.deceasedNames, ['Ava']);
    assert.deepEqual(r.revealedRoles, ['Seer']);
  });

  it('smuggling attempt: nested objects inside deaths[] are dropped', () => {
    const r = redactForAI({
      deaths: [{
        name: 'Ava', cause: 'maul', lastWords: 'x',
        meta: { healerId: 'NESTED-SENTINEL', wolfDen: { log: 'NESTED-LOG-SENTINEL' } },
        extra: ['NESTED-ARR-SENTINEL'],
      }],
    });
    assert.ok(!JSON.stringify(r).includes('SENTINEL'));
  });

  it('smuggling attempt: rumor TEXT never reaches the AI, only the count (§7.2)', () => {
    const r = redactForAI({
      deaths: [],
      rumors: ['RUMOR-SENTINEL Bob is the Wolf and Alice healed last night'],
    });
    assert.equal(r.rumorCount, 1);
    assert.ok(!JSON.stringify(r).includes('RUMOR-SENTINEL'));
  });

  it('smuggling attempt: living role map never reaches the AI', () => {
    const r = redactForAI({
      deaths: [{ name: 'Ava', revealedRole: 'Villager', cause: 'x', lastWords: 'y' }],
      livingSecretRoles: { Bob: 'LIVING-WOLF-SENTINEL', Carol: 'LIVING-SEER-SENTINEL' },
    });
    assert.ok(!JSON.stringify(r).includes('SENTINEL'));
  });

  it('allowed payload: deceased last words ARE passed through (§7.2 allows them)', () => {
    const r = redactForAI({
      deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'maul', lastWords: 'Catch them!' }],
    });
    assert.deepEqual(r.lastWords, ['Catch them!']);
  });

  it('allowed payload: forged-only last words flow through (§4.1/§7.2 "or forged text")', () => {
    const r = redactForAI({
      deaths: [{ name: 'Vic', cause: 'maul', forgedLastWords: 'FORGED-BY-WOLF' }],
    });
    assert.ok(r.lastWords.includes('FORGED-BY-WOLF'));
  });

  it('mangled reveal renders as "Mangled Beyond Recognition" (§7.2)', () => {
    const r = redactForAI({ deaths: [{ name: 'Vic', mangled: true, cause: 'maul', lastWords: 'x' }] });
    assert.deepEqual(r.revealedRoles, ['Mangled Beyond Recognition']);
  });

  it('scalar fallbacks + null event never throw', () => {
    const r = redactForAI({
      deceased: 'Ava', cause: 'maul', lastWords: 'bye',
      revealedRoles: ['Seer'], rumorCount: 1,
    });
    assert.deepEqual(r.deceasedNames, ['Ava']);
    assert.equal(r.thwartedAttack, false);
    const empty = redactForAI();
    assert.deepEqual(Object.keys(empty).sort(), Object.keys(r).sort());
    assert.equal(typeof renderStaticTemplate(null, 'Noir'), 'string');
    assert.equal(typeof renderStaticTemplate({}, 'Sci-Fi'), 'string');
  });
});

describe('blind §7.2 prompt shape: gemma vs flash', () => {
  it('gemma-* inlines system at top of user block, no systemInstruction', () => {
    for (const m of ['gemma-4-31b-it', 'gemma-9-99b-it', 'GEMMA-3-4b-it']) {
      const body = buildRequestBody(m, 'SYS RULES', 'PAYLOAD');
      assert.ok(!('systemInstruction' in body), m);
      assert.ok(body.contents[0].parts[0].text.startsWith('SYS RULES'), m);
      assert.ok(body.contents[0].parts[0].text.includes('PAYLOAD'), m);
    }
    assert.ok(prependInstructionsForGemma('SYS', { a: 1 }).startsWith('SYS'));
  });

  it('flash models may use systemInstruction; payload stays separate', () => {
    const body = buildRequestBody('gemini-2.0-flash', 'SYS', 'PAYLOAD');
    assert.ok('systemInstruction' in body);
    assert.equal(body.contents[0].parts[0].text, 'PAYLOAD');
  });

  it('result object never echoes the api key (§7.1 "never echoed in logs")', async () => {
    const out = await generateSummary(EVT, {
      fetchImpl: async () => okRes('The village sleeps beneath a cold moon and the square stays empty.'),
      listModels: async () => [],
      apiKey: 'SUPERSECRETKEY123',
    });
    assert.equal(out.model, GEMMA_SEED[0]);
    assert.ok(!JSON.stringify(out).includes('SUPERSECRETKEY123'));
  });
});

describe('blind §7.1 tier waterfall with hostile doubles', () => {
  it('tiers table: 5 tiers, Gemma 4 first, Gemini 4 tier 3, static last', () => {
    assert.equal(MODEL_TIERS.length, 5);
    assert.deepEqual(MODEL_TIERS[0].models, ['gemma-4-31b-it']);
    assert.deepEqual(MODEL_TIERS[1].models, ['gemma-4-26b-a4b-it']);
    assert.deepEqual(MODEL_TIERS[2].models, [
      'gemini-4-hydrogen',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
    ]);
    assert.equal(MODEL_TIERS[3].models[0], FLASH_DEFAULT);
    assert.equal(MODEL_TIERS[4].models[0], STATIC_MODEL);
  });

  it('429 on tier 1 → tier 2 answers (hostile ListModels: null)', async () => {
    const valid = 'Fog drifts over the silent square while the first pale light touches the roofs.';
    const out = await generateSummary(EVT, {
      fetchImpl: async (url) => (url.includes('gemma-4-26b-a4b-it') ? okRes(valid) : errRes(429)),
      listModels: async () => null,
      apiKey: 'k',
    });
    assert.equal(out.model, 'gemma-4-26b-a4b-it');
    assert.equal(out.tier, 2);
    assert.equal(out.fallback, true);
  });

  it('throwing ListModels is swallowed; seed chain still answers', async () => {
    const valid = 'The moon hangs heavy over the quiet roofs and the village holds its breath tonight.';
    const out = await generateSummary(EVT, {
      fetchImpl: async () => okRes(valid),
      listModels: async () => { throw new Error('ListModels down'); },
      apiKey: 'k',
    });
    assert.equal(out.text, valid);
    assert.equal(out.model, GEMMA_SEED[0]);
    assert.equal(out.fallback, false);
  });

  it('newly discovered Gemma ID is callable after seed exhaustion (models/ prefix)', async () => {
    const valid = 'A bell tolls once across the valley and every shutter in the square is closed.';
    const out = await generateSummary(EVT, {
      fetchImpl: async (url) =>
        url.includes('gemma-9-99b-it') ? okRes(valid) : errRes(503),
      listModels: async () => ({ models: [{ name: 'models/gemma-9-99b-it' }] }),
      apiKey: 'k',
    });
    assert.equal(out.model, 'gemma-9-99b-it');
    assert.equal(out.text, valid);
  });

  it('network failure on every tier → Tier 5 static, never throws', async () => {
    const out = await generateSummary(EVT, { fetchImpl: networkDown, apiKey: 'k' });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.equal(out.fallback, true);
    assert.ok(out.text.includes('Ava'));
  });

  it('empty model text on every tier → Tier 5 static (500-class)', async () => {
    const out = await generateSummary(EVT, {
      fetchImpl: async () => okRes('   '),
      apiKey: 'k',
    });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
  });

  it('malformed fetch response shape → Tier 5 static, never throws', async () => {
    const out = await generateSummary(EVT, {
      fetchImpl: async () => ({ noOkField: true }),
      apiKey: 'k',
    });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
  });

  it('FIXED (§7.1 Tier 5): 403 falls back to static template, never rejects', async () => {
    // Spec §7.1 Tier 5: "If all API calls fail ... so phase transitions NEVER
    // hang or fail". A 403 (bad key) is an API-call failure: generateSummary
    // must resolve to the static template with the error preserved in
    // `reason`, never reject. (Formerly DOCUMENTED DIVERGENCE; fixed per
    // REVIEW-NARRATOR-SCHED ruling (b).)
    const out = await generateSummary(EVT, {
      fetchImpl: async () => errRes(403),
      listModels: async () => [],
      apiKey: 'bad-key',
    });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.match(String(out.reason), /403/);
  });

  it('no key → Tier 5 without touching the network', async () => {
    const out = await generateSummary(EVT, {
      fetchImpl: async () => { throw new Error('must not be called'); },
      apiKey: null,
    });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.reason, 'no-key');
  });
});

describe('blind §7.1 ListModels adversarial shapes', () => {
  it('null / undefined / garbage discovery → seed order intact', () => {
    for (const hostile of [null, undefined, 42, 'models/gemma-x', { bogus: 1 }]) {
      const merged = mergeModels(GEMMA_SEED, hostile);
      assert.deepEqual(merged, GEMMA_SEED, JSON.stringify(hostile));
    }
  });

  it('{models:[...]} strips models/ prefix, dedupes, gemma-before-gemini4-before-flash', () => {
    const merged = mergeModels(GEMMA_SEED, {
      models: [
        { name: 'models/gemma-4-31b-it' },
        { name: 'models/gemma-5-9b-it' },
        { name: 'models/gemini-4-neon' },
        { name: 'models/gemini-2.0-flash-lite' },
      ],
    });
    assert.deepEqual(merged.slice(0, GEMMA_SEED.length), GEMMA_SEED);
    assert.ok(merged.includes('gemma-5-9b-it'));
    assert.ok(merged.includes('gemini-4-neon'));
    assert.ok(merged.indexOf('gemma-5-9b-it') < merged.indexOf('gemini-4-neon'));
    assert.ok(merged.indexOf('gemini-4-neon') < merged.indexOf('gemini-2.0-flash-lite'));
    assert.equal(new Set(merged).size, merged.length);
  });

  it('outdated seeds are dropped and cannot outrank fresh discovery', () => {
    const merged = mergeModels(
      ['gemma-3-27b-it', 'gemini-3.5-flash', 'gemma-4-31b-it'],
      { models: [{ name: 'models/gemma-4-26b-a4b-it' }, { name: 'models/gemini-4-argon' }] },
    );
    assert.deepEqual(merged, ['gemma-4-31b-it', 'gemma-4-26b-a4b-it', 'gemini-4-argon']);
  });

  it('{data:[...]} string entries + {id} objects merge; non-gemma non-flash dropped', () => {
    const merged = mergeModels(GEMMA_SEED, {
      data: ['models/gemini-3.8-flash', { id: 'models/gemma-7b-it' }, 'text-embedding-004', 7, null, {}],
    });
    assert.ok(merged.includes('gemini-3.8-flash'));
    assert.ok(merged.includes('gemma-7b-it'));
    assert.ok(!merged.includes('text-embedding-004'));
    assert.equal(new Set(merged).size, merged.length);
  });

  it('non-array seed degrades to discovery-only (never throws)', () => {
    assert.deepEqual(mergeModels('nope', []), []);
    assert.deepEqual(mergeModels(null, [{ name: 'models/gemma-x-it' }]), ['gemma-x-it']);
  });
});

describe('blind §2.2 Eastern Time + DST edges', () => {
  const SUMMER = Date.UTC(2026, 6, 15, 12, 0, 0); // EDT
  const WINTER = Date.UTC(2026, 0, 15, 12, 0, 0); // EST

  it('EDT is -240, EST is -300; same wall clock fires 1h apart', () => {
    assert.equal(tzOffsetMinutes(SUMMER), -240);
    assert.equal(tzOffsetMinutes(WINTER), -300);
    const sFire = parseETTime('09:00', SUMMER);
    const wFire = parseETTime('09:00', WINTER);
    assert.equal(sFire, Date.UTC(2026, 6, 15, 13, 0, 0));
    assert.equal(wFire, Date.UTC(2026, 0, 15, 14, 0, 0));
    assert.equal(wFire - sFire - (Date.UTC(2026, 0, 15, 9) - Date.UTC(2026, 6, 15, 9)), 3600000);
  });

  it('southern hemisphere DST is inverted vs New York (Intl, not hardcoded)', () => {
    assert.equal(tzOffsetMinutes(Date.UTC(2026, 0, 15, 12, 0, 0), 'Australia/Sydney'), 660);
    assert.equal(tzOffsetMinutes(Date.UTC(2026, 6, 15, 12, 0, 0), 'Australia/Sydney'), 600);
  });

  it('half-hour zone resolves to the minute (Kathmandu +5:45)', () => {
    assert.equal(tzOffsetMinutes(Date.UTC(2026, 0, 15, 12, 0, 0), 'Asia/Kathmandu'), 345);
    const fire = etWallToUtcMs({ year: 2026, month: 1, day: 15 }, '09:00', 'Asia/Kathmandu');
    assert.equal(fire, Date.UTC(2026, 0, 15, 3, 15, 0));
  });

  it('spring-forward boundary: offset flips Mar 7 → Mar 9; gap wall time never throws', () => {
    assert.equal(tzOffsetMinutes(Date.UTC(2026, 2, 7, 12, 0, 0)), -300);
    assert.equal(tzOffsetMinutes(Date.UTC(2026, 2, 9, 12, 0, 0)), -240);
    assert.equal(parseETTime('09:00', Date.UTC(2026, 2, 7, 12)), Date.UTC(2026, 2, 7, 14, 0, 0));
    assert.equal(parseETTime('09:00', Date.UTC(2026, 2, 9, 12)), Date.UTC(2026, 2, 9, 13, 0, 0));
    const gap = etWallToUtcMs({ year: 2026, month: 3, day: 8 }, '02:30'); // nonexistent wall
    assert.ok(Number.isFinite(gap));
  });

  it('fall-back boundary: offset flips across Nov 1 06:00Z', () => {
    assert.equal(tzOffsetMinutes(Date.UTC(2026, 10, 1, 5, 0, 0)), -240);
    assert.equal(tzOffsetMinutes(Date.UTC(2026, 10, 1, 12, 0, 0)), -300);
  });

  it('malformed clock strings throw (spec anchors are HH:MM)', () => {
    assert.throws(() => parseClockString('9am'), /invalid time/);
    assert.throws(() => parseClockString('25:00'), /out of range/);
    assert.throws(() => parseClockString('12:60'), /out of range/);
  });
});

describe('blind §2.2 next-fire + §5.3 lockout ordering', () => {
  it('before morning → day; between → night; past night → tomorrow morning', () => {
    const before = computeNextFire(Date.UTC(2026, 0, 15, 12, 0, 0), '09:00', '21:00');
    assert.deepEqual(before, { phase: 'day', fireAt: Date.UTC(2026, 0, 15, 14, 0, 0) });
    const between = computeNextFire(Date.UTC(2026, 0, 15, 16, 0, 0), '09:00', '21:00');
    assert.deepEqual(between, { phase: 'night', fireAt: Date.UTC(2026, 0, 16, 2, 0, 0) });
    const after = computeNextFire(Date.UTC(2026, 0, 16, 5, 0, 0), '09:00', '21:00');
    assert.deepEqual(after, { phase: 'day', fireAt: Date.UTC(2026, 0, 16, 14, 0, 0) });
  });

  it('exactly at the morning anchor, the NEXT transition is night start', () => {
    const morning = parseETTime('09:00', Date.UTC(2026, 0, 15, 12, 0, 0));
    const next = computeNextFire(morning, '09:00', '21:00');
    assert.equal(next.phase, 'night');
  });

  it('reminder < lockout < morning ordering (§3.1 1hr ping, §5.3 30min lock)', () => {
    const morning = Date.UTC(2026, 0, 15, 14, 0, 0);
    const lock = dawnLockout(morning);
    const ping = reminderAt(morning, 60);
    assert.equal(lock, morning - 30 * 60000);
    assert.ok(ping < lock && lock < morning);
    assert.equal(dawnLockout(morning, 45), morning - 45 * 60000);
  });

  it('witch ping payload carries victim + ISO timestamps (§5.3)', () => {
    const morning = Date.UTC(2026, 0, 15, 14, 0, 0);
    const p = buildWitchPingPayload('v9', dawnLockout(morning), morning);
    assert.equal(p.kind, 'witch-ping');
    assert.equal(p.victimId, 'v9');
    assert.equal(p.lockAtUTC, new Date(morning - 30 * 60000).toISOString());
    assert.equal(p.resolvesAtUTC, new Date(morning).toISOString());
    assert.ok(isOverdue(morning, morning));
    assert.ok(!isOverdue(morning - 1, morning));
  });
});

describe('blind §5.3 maul consensus (AFK / split / non-maul noise)', () => {
  it('unanimous pack (even a lone wolf) = consensus', () => {
    const c = maulConsensus([{ type: 'maul', actorId: 'w1', targetId: 'v9' }]);
    assert.equal(c.consensus, true);
    assert.equal(c.victimId, 'v9');
  });

  it('split pack = no consensus; empty pack = AFK no-maul (§8.3)', () => {
    const split = maulConsensus([
      { type: 'maul', actorId: 'w1', targetId: 'a' },
      { type: 'maul', actorId: 'w2', targetId: 'b' },
    ]);
    assert.equal(split.consensus, false);
    assert.equal(split.victimId, null);
    const afk = maulConsensus([]);
    assert.equal(afk.consensus, false);
    assert.equal(afk.reason, 'no-votes');
    assert.equal(zeroMaulCheck([]).maulOccurs, false);
  });

  it('non-maul action types are ignored by consensus', () => {
    const c = maulConsensus([
      { type: 'maul', actorId: 'w1', targetId: 'v9' },
      { type: 'infect', actorId: 'alpha', targetId: 'other' },
      { type: 'heal', actorId: 'doc', targetId: 'someone' },
      { type: 'maul', actorId: 'w2', targetId: 'v9' },
    ]);
    assert.equal(c.consensus, true);
    assert.equal(c.victimId, 'v9');
  });
});

describe('blind §2.2 missed-transition recovery (crash restart)', () => {
  it('overdue timer fires immediately, keeps phase, reports lateness', () => {
    const morning = Date.UTC(2026, 0, 15, 14, 0, 0);
    const { fireNow, pending } = resolveMissedTransitions(morning + 5 * 60000, [
      { gameId: 'g1', nextPhase: 'day', nextFireAtUTC: new Date(morning).toISOString() },
    ]);
    assert.equal(fireNow.length, 1);
    assert.equal(fireNow[0].nextPhase, 'day');
    assert.equal(fireNow[0].missedByMs, 5 * 60000);
    assert.equal(pending.length, 0);
  });

  it('fireAt exactly equal to now counts as overdue (boundary)', () => {
    const now = Date.UTC(2026, 0, 15, 14, 0, 0);
    const { fireNow } = resolveMissedTransitions(now, [
      { gameId: 'g1', nextPhase: 'day', nextFireAtUTC: new Date(now).toISOString() },
    ]);
    assert.equal(fireNow.length, 1);
  });

  it('numeric epoch fireAt accepted; future timers stay queued', () => {
    const now = Date.UTC(2026, 0, 15, 12, 0, 0);
    const { fireNow, pending } = resolveMissedTransitions(now, [
      { gameId: 'g1', nextPhase: 'day', nextFireAtUTC: now - 1000 },
      { gameId: 'g2', nextPhase: 'night', nextFireAtUTC: now + 3600000 },
    ]);
    assert.equal(fireNow.length, 1);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].gameId, 'g2');
  });

  it('corrupt rows never crash boot; empty input is safe; input not mutated (no double-fire source)', () => {
    const now = Date.UTC(2026, 0, 15, 12, 0, 0);
    const rows = [
      { gameId: 'g3', nextPhase: 'day', nextFireAtUTC: 'not-a-date' },
      { gameId: 'g4', nextPhase: 'night', nextFireAtUTC: new Date(now + 1000).toISOString() },
    ];
    const snap = JSON.stringify(rows);
    const first = resolveMissedTransitions(now, rows);
    assert.equal(first.fireNow.length, 0);
    assert.equal(first.pending.length, 2);
    assert.equal(JSON.stringify(rows), snap); // pure: no missedByMs written back
    const second = resolveMissedTransitions(now, rows);
    assert.deepEqual(second, first); // deterministic: re-restart refires identically
    assert.deepEqual(resolveMissedTransitions(now, undefined), { fireNow: [], pending: [] });
    // Caller contract: clearing the fired timer (clearTimer) is what prevents
    // re-fire — after dropping the corrupt/failed row, recovery is quiet.
    const simCleared = resolveMissedTransitions(now, []);
    assert.deepEqual(simCleared, { fireNow: [], pending: [] });
  });
});

describe('blind §8.3 duplicate overwrite until lock + §5.3 lock enforcement (store)', () => {
  it('second submission overwrites pending choice (overwritten flag)', () => {
    const s = openDb(':memory:');
    s.createGame({ id: 'g1', morningStartET: '09:00', nightStartET: '21:00' });
    assert.equal(s.submitAction('g1', 1, 'maul', 'w1', 'a').overwritten, false);
    const second = s.submitAction('g1', 1, 'maul', 'w1', 'b');
    assert.equal(second.ok, true);
    assert.equal(second.overwritten, true);
    assert.equal(second.action.targetId, 'b');
    assert.equal(s.getPendingActions('g1', 1).filter((a) => a.actorId === 'w1').length, 1);
    s.close();
  });

  it('dawn lock freezes maul+infect but NOT other ability types', () => {
    const s = openDb(':memory:');
    s.createGame({ id: 'g1', morningStartET: '09:00', nightStartET: '21:00' });
    s.submitAction('g1', 1, 'maul', 'w1', 'victim-a');
    s.submitAction('g1', 1, 'infect', 'alpha', 'victim-b');
    s.submitAction('g1', 1, 'inspect', 'seer1', 'victim-c');
    assert.equal(s.lockMaulAtDawn('g1', 1).locked, 2);
    const blocked = s.submitAction('g1', 1, 'maul', 'w1', 'victim-z');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'locked');
    assert.equal(blocked.action.targetId, 'victim-a'); // original stands
    const infectBlocked = s.submitAction('g1', 1, 'infect', 'alpha', 'victim-z');
    assert.equal(infectBlocked.ok, false);
    const open = s.submitAction('g1', 1, 'inspect', 'seer1', 'victim-d');
    assert.equal(open.ok, true);
    assert.equal(open.action.targetId, 'victim-d');
    const unlocked = s.getPendingActions('g1', 1, { onlyUnlocked: true });
    assert.ok(unlocked.every((a) => a.type === 'inspect'));
    assert.ok(unlocked.length >= 1);
    s.close();
  });

  it('lock is per-night: tomorrow night stays writable', () => {
    const s = openDb(':memory:');
    s.createGame({ id: 'g1', morningStartET: '09:00', nightStartET: '21:00' });
    s.submitAction('g1', 1, 'maul', 'w1', 'a');
    s.lockMaulAtDawn('g1', 1);
    const next = s.submitAction('g1', 2, 'maul', 'w1', 'b');
    assert.equal(next.ok, true);
    assert.equal(next.action.targetId, 'b');
    s.close();
  });
});

describe('blind lifecycle spot-checks (§3.2, §1.1, §8.3)', () => {
  it('Collaborator alone is NOT a killer; <4 players blocked', () => {
    const collab = validateStart({
      players: ['a', 'b', 'c', 'd'],
      roles: { a: 'Collaborator', b: 'Seer', c: 'Doctor', d: 'Villager' },
    });
    assert.equal(collab.ok, false);
    assert.ok(collab.errors.some((e) => e.includes('killer')));
    const small = validateStart({ players: ['a', 'b'], roles: { a: 'Wolf', b: 'Seer' } });
    assert.equal(small.ok, false);
  });

  it('Apprentice without mentor + solo Mason blocked (§3.2)', () => {
    const r = validateStart({
      players: ['a', 'b', 'c', 'd', 'e'],
      roles: { a: 'Wolf', b: 'Apprentice Seer', c: 'Doctor', d: 'Mason', e: 'Villager' },
    });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('Apprentice')));
    assert.ok(r.errors.some((e) => e.includes('Mason')));
  });

  it('provision: Collaborator gets no den; solo Mason gets no lodge (§4.1, §3.2)', () => {
    const plan = provisionPlan(
      ['w1', 'c1', 'm1'],
      { w1: 'Wolf', c1: 'Collaborator', m1: 'Mason' },
    );
    const den = plan.channels.find((c) => c.name === 'wolf-den');
    assert.ok(den.members.includes('w1'));
    assert.ok(!den.members.includes('c1'));
    assert.ok(!plan.channels.some((c) => c.name === 'mason-lodge'));
  });

  it('guildMemberRemove plan: modkill + reveal + win re-check (§8.3)', () => {
    const plan = modKillPlan('w1', ['w1', 'v1'], { w1: 'Wolf', v1: 'Seer' });
    assert.equal(plan.modKill, true);
    assert.equal(plan.reveal.role, 'Wolf');
    assert.equal(plan.recheckWin, true);
    assert.deepEqual(plan.remainingPlayers, ['v1']);
  });
});

describe('blind social feeds into narrator (§6 + §4.1 Forger)', () => {
  it('forged text wins; mangled mode hides role', () => {
    const f = resolveDeathMessage({ name: 'Bob', role: 'Doctor', lastWords: 'custom' }, 'FORGED BY WOLF');
    assert.equal(f.message, 'FORGED BY WOLF');
    assert.equal(f.forged, true);
    const m = resolveDeathMessage({ name: 'X', role: 'Seer', mangled: true }, null);
    assert.equal(m.roleReveal, MANGLED_LABEL);
  });

  it('setLastWords validates; unknown player reads null', () => {
    assert.throws(() => setLastWords('  ', 'x'), /non-empty/);
    assert.throws(() => setLastWords('blind-u1', '   '), /non-empty/);
    assert.equal(getLastWords('blind-nobody-zzz'), null);
    setLastWords('blind-u1', 'Remember the mill!');
    assert.equal(getLastWords('blind-u1'), 'Remember the mill!');
  });

  it('rumor gate: silenced blocked by default; stripPings; Day-Only at night', () => {
    const day = { rumorEnabled: true, maxPerDay: 1, allowedPhases: 'Day Only', silencerBlocks: true, phase: 'day' };
    assert.equal(canSendRumor({ isAlive: true, isSilenced: true, rumorsSentToday: 0 }, day).reason, 'silenced');
    assert.equal(canSendRumor({ isAlive: true, isSilenced: false, rumorsSentToday: 0 }, { ...day, phase: 'night' }).reason, 'phase-not-allowed');
    const stripped = stripPings('hi @everyone and @here plus <@&123> ok');
    assert.ok(!stripped.includes('@everyone') && stripped.includes('ok'));
  });
});
