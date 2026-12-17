// Narrator output quality: prompt-echo / chain-of-thought rejection.
// Covers the live 2026-12-15 defect where the Gemma tier echoed the system
// prompt and its own mental drafts back as the narration.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  FLASH_DEFAULT,
  FLASH_ALIAS,
  FLASH_LITE_DEFAULTS,
  MODEL_TIERS,
  STATIC_MODEL,
  GEMMA_SEED,
  ECHO_PATTERNS,
  validateNarration,
  generateSummary,
  DEFAULT_TOTAL_MS,
} from '../src/ai/narrator.js';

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

const VALID_PROSE =
  'A pale, sickly sun rises over the square. Ava was found beneath the old mill, and two whispers already circle the well.';
const VALID_PROSE_2 =
  'Fog crawls between the shutters at dawn. The village wakes to an empty noose and a door left open in the night.';

// Verbatim echo from the live Discord defect (2026-12-15T14:33Z).
const LIVE_ECHO = `
*   Role: Narrator of a Discord Werewolf game.
*   Theme: Gothic Village, Atmospheric.
*   Goal: Write a short morning/night summary.
*   Constraint 1: Under 120 words.
*   Constraint 2 (SPOILER RULES): only mention deceased players.
*   Input Data (JSON): {"deceasedNames":[]}
    *   *Draft 1 (Mental):* a pale sun over the square.
    *   *Draft 2 (Atmospheric/Gothic):* A pale, sickly sun rises over the village.
`;

const madeOfWords = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
const EVENT = {
  deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'Wolf maul', lastWords: 'Catch them!' }],
  rumorCount: 2,
  thwartedAttack: true,
};

describe('validateNarration echo/meta guard', () => {
  it('ships the exact echo pattern list', () => {
    assert.deepEqual(
      ECHO_PATTERNS.map((p) => p.name),
      [
        'constraint',
        'spoiler-rules',
        'input-data',
        'json',
        'draft',
        'role-narrator',
        'as-an-ai',
        'heres',
        'bullet-label',
        'fenced-code',
        'heading',
        'list-line',
        'md-link',
        'spoiler',
        'label-echo',
        'payload-json',
        'headline-echo',
        'discord-token',
        'payload-unquoted',
      ],
    );
  });

  it('rejects each meta/echo pattern individually', () => {
    const samples = {
      constraint: 'The night is quiet and still. Constraint 1 says keep it short and plain.',
      'spoiler-rules': 'The night is quiet and still. SPOILER RULES aside, the moon is pale tonight.',
      'input-data': 'The night is quiet and still. Input Data arrives with the dawn wind now.',
      json: 'The night is quiet and still. The JSON of the vale whispers through the square.',
      draft: 'The night is quiet and still. Draft 1 was softer, but the sun rises anyway.',
      'role-narrator': 'Role: Narrator of the game.\nThe night is quiet and still and the village sleeps.',
      'as-an-ai': 'The night is quiet and still. As an AI I cannot see the square tonight.',
      heres: "The night is quiet and still. Here's the summary of what happened in the square.",
      'bullet-label': 'The night is quiet and still.\n* Constraint: keep it short and quiet.',
    };
    for (const [name, text] of Object.entries(samples)) {
      const v = validateNarration(text);
      assert.equal(v.ok, false, name);
      assert.match(v.reason, new RegExp(name === 'bullet-label' ? 'bullet-label' : `echo:${name}`), name);
    }
  });

  it('rejects the verbatim live prompt echo', () => {
    const v = validateNarration(LIVE_ECHO);
    assert.equal(v.ok, false);
    assert.match(v.reason, /markers|echo|bullet/);
  });

  it('rejects a labelled bullet list longer than 3 lines', () => {
    const text = [
      '* Theme: Gothic Village',
      '* Goal: Write a summary',
      '* Constraint: under 120 words',
      '* Role: draft helper',
    ].join('\n');
    assert.equal(validateNarration(text).ok, false);
  });

  it('rejects too short (< 8 words) and too long (> maxWords)', () => {
    assert.equal(validateNarration('Dawn breaks over the village.').reason, 'too-short');
    assert.equal(validateNarration(madeOfWords(7)).ok, false);
    assert.equal(validateNarration(madeOfWords(8)).ok, true);
    assert.equal(validateNarration(madeOfWords(121)).reason, 'too-long');
    assert.equal(validateNarration(madeOfWords(121), { maxWords: 200 }).ok, true);
    assert.equal(validateNarration(madeOfWords(201), { maxWords: 200 }).reason, 'too-long');
  });

  it('accepts valid atmospheric prose and guards non-strings', () => {
    assert.deepEqual(validateNarration(VALID_PROSE), { ok: true, reason: 'ok' });
    assert.equal(validateNarration('').reason, 'empty');
    assert.equal(validateNarration(null).reason, 'empty');
    assert.equal(validateNarration(undefined).reason, 'empty');
  });
});

describe('generateSummary echo rejection + tier walk', () => {
  const isPrimary = (url) => url.includes('gemma-4-31b-it');

  it('(a) live prompt echo is rejected and generateSummary moves to the next tier', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      return isPrimary(url) ? okRes(LIVE_ECHO) : okRes(VALID_PROSE_2);
    };
    const out = await generateSummary(EVENT, { fetchImpl, apiKey: 'k' });
    assert.notEqual(out.text, LIVE_ECHO);
    assert.equal(out.text, VALID_PROSE_2);
    assert.equal(out.model, 'gemma-4-26b-a4b-it');
    assert.equal(out.tier, 2);
    assert.equal(out.fallback, true);
    assert.ok(calls[0].includes(GEMMA_SEED[0]), 'gemma-4-31b-it tried first');
    assert.ok(calls[1].includes(GEMMA_SEED[1]), 'gemma-4-26b-a4b-it tried second');
    assert.equal(out.rejected.length, 1);
    assert.deepEqual(out.rejected.map((r) => r.model), [GEMMA_SEED[0]]);
    for (const r of out.rejected) assert.match(r.reason, /markers|echo|bullet/);
  });

  it('(b) valid prose is returned from tier 1 with model gemma-4-31b-it', async () => {
    const out = await generateSummary(EVENT, {
      fetchImpl: async () => okRes(VALID_PROSE),
      apiKey: 'k',
    });
    assert.equal(out.text, VALID_PROSE);
    assert.equal(out.model, 'gemma-4-31b-it');
    assert.equal(out.tier, 1);
    assert.equal(out.fallback, false);
    assert.equal(out.reason, 'ok');
    assert.equal('rejected' in out, false);
    assert.equal(FLASH_DEFAULT, 'gemini-3.8-flash');
    assert.equal(FLASH_ALIAS, 'gemini-flash-latest');
    assert.deepEqual(MODEL_TIERS[0].models, [GEMMA_SEED[0]]);
    assert.deepEqual(MODEL_TIERS[1].models, [GEMMA_SEED[1]]);
    assert.deepEqual(GEMMA_SEED, ['gemma-4-31b-it', 'gemma-4-26b-a4b-it']);
    assert.equal(MODEL_TIERS[3].models[0], FLASH_DEFAULT);
    assert.deepEqual(MODEL_TIERS[4].models, [STATIC_MODEL]);
  });

  it('(c) 200-word valid text is rejected for length and the next tier answers', async () => {
    const longText = madeOfWords(200);
    const fetchImpl = async (url) => (isPrimary(url) ? okRes(longText) : okRes(VALID_PROSE));
    const out = await generateSummary(EVENT, { fetchImpl, apiKey: 'k' });
    assert.notEqual(out.text, longText);
    assert.equal(out.text, VALID_PROSE);
    assert.equal(out.model, 'gemma-4-26b-a4b-it');
    assert.equal(out.tier, 2);
    assert.equal(out.rejected.length, 1);
    assert.deepEqual(out.rejected.map((r) => r.model), [GEMMA_SEED[0]]);
    for (const r of out.rejected) assert.equal(r.reason, 'too-long');
  });

  it('(d) all tiers echo → static template with reason and rejected populated', async () => {
    const fetchImpl = async () => okRes(LIVE_ECHO);
    const out = await generateSummary(EVENT, { fetchImpl, apiKey: 'k' });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.equal(out.fallback, true);
    assert.notEqual(out.text, LIVE_ECHO);
    assert.ok(out.text.includes('Ava'));
    assert.ok(typeof out.reason === 'string' && out.reason.length > 0);
    assert.match(out.reason, /rejected/i);
    assert.ok(Array.isArray(out.rejected));
    // 2 Gemma 4 seeds + 4 Gemini 4 models + Flash fallbacks (including Lite defaults).
    assert.equal(out.rejected.length, GEMMA_SEED.length + 4 + 2 + FLASH_LITE_DEFAULTS.length);
    for (const r of out.rejected) {
      assert.equal(typeof r.model, 'string');
      assert.match(r.reason, /markers|echo|bullet/);
    }
  });

  it('(e) no apiKey → static template, no fetch call, no rejected list', async () => {
    let called = 0;
    const fetchImpl = async () => {
      called += 1;
      throw new Error('fetch must not be called without a key');
    };
    const out = await generateSummary(EVENT, { fetchImpl, apiKey: null });
    assert.equal(called, 0);
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.equal(out.reason, 'no-key');
    assert.equal('rejected' in out, false);
  });

  it('503 is retried once in the same tier, then falls through (503, 503, 200)', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return calls <= 2 ? errRes(503) : okRes(VALID_PROSE);
    };
    const out = await generateSummary(EVENT, { fetchImpl, apiKey: 'k' });
    assert.equal(calls, 3);
    assert.equal(out.text, VALID_PROSE);
    // First tier retried once (2 x 503), then the next Gemma candidate answers.
    assert.equal(out.model, 'gemma-4-26b-a4b-it');
    assert.equal(out.tier, 2);
    assert.equal(out.fallback, true);
  });

  it('429 is retried once in the same tier, then falls through', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return calls <= 2 ? errRes(429) : okRes(VALID_PROSE_2);
    };
    const out = await generateSummary(EVENT, { fetchImpl, apiKey: 'k' });
    assert.equal(calls, 3);
    assert.equal(out.text, VALID_PROSE_2);
    assert.equal(out.model, 'gemma-4-26b-a4b-it');
    assert.equal(out.tier, 2);
  });

  it('a hanging tier times out (AbortController) and the next tier answers', async () => {
    let signals = [];
    const fetchImpl = (url, opts) => {
      signals.push(opts?.signal);
      if (url.includes('gemma-4-31b-it')) return new Promise(() => {}); // never resolves, ignores abort
      return Promise.resolve(okRes(VALID_PROSE));
    };
    const started = Date.now();
    const out = await generateSummary(EVENT, { fetchImpl, apiKey: 'k', timeoutMs: 40 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `timed out tier must not hang (elapsed ${elapsed}ms)`);
    assert.equal(out.text, VALID_PROSE);
    assert.equal(out.model, 'gemma-4-26b-a4b-it');
    assert.equal(out.tier, 2);
    assert.ok(signals.length >= 2);
    assert.ok(signals.every((s) => s && typeof s.aborted === 'boolean'));
    assert.ok(signals[0].aborted, 'first hanging tier was aborted');
  });

  it('every tier hanging → static template, never hangs', async () => {
    const started = Date.now();
    const out = await generateSummary(EVENT, {
      fetchImpl: () => new Promise(() => {}),
      apiKey: 'k',
      timeoutMs: 30,
    });
    const elapsed = Date.now() - started;
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.match(out.reason, /timed out/i);
    assert.ok(elapsed < 3000, `elapsed ${elapsed}ms`);
  });

  it('HTTP failures still walk the whole chain to static', async () => {
    const out = await generateSummary(EVENT, {
      fetchImpl: async () => errRes(503),
      apiKey: 'k',
    });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.equal('rejected' in out, false);
  });
});

describe('credential handling and the total budget', () => {
  it('sends the API key in a header, never in the URL', async () => {
    const seen = [];
    await generateSummary(EVENT, {
      apiKey: 'SECRET-KEY',
      fetchImpl: async (url, init) => {
        seen.push({ url, headers: init?.headers ?? {} });
        return okRes('Dawn comes grey and slow over the square, and nobody is missing this morning.');
      },
    });
    assert.ok(seen.length > 0, 'at least one call');
    for (const call of seen) {
      assert.ok(!String(call.url).includes('key='), `key leaked into the URL: ${call.url}`);
      assert.ok(!String(call.url).includes('SECRET-KEY'), 'key leaked into the URL');
      assert.equal(call.headers['x-goog-api-key'], 'SECRET-KEY');
    }
  });

  it('honours a total budget across the whole waterfall', async () => {
    const start = Date.now();
    const out = await generateSummary(EVENT, {
      apiKey: 'k',
      timeoutMs: 5000,
      totalMs: 1200,
      // Every candidate hangs until aborted.
      fetchImpl: (url, init) => new Promise((_, reject) => {
        const t = setTimeout(() => reject(Object.assign(new Error('aborted'), { status: 504 })), 5000);
        if (typeof t?.unref === 'function') t.unref();
        init?.signal?.addEventListener?.('abort', () => reject(Object.assign(new Error('aborted'), { status: 504 })));
      }),
    });
    const elapsed = Date.now() - start;
    assert.equal(out.model, STATIC_MODEL, 'static template is the floor');
    assert.ok(elapsed < DEFAULT_TOTAL_MS, `elapsed ${elapsed}ms must stay under the default budget`);
    assert.ok(elapsed < 4000, `elapsed ${elapsed}ms must respect totalMs`);
  });
});
