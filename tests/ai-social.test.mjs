// AI narrator + social utilities tests (Spec v2 §3.1, §6, §7).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MODEL_TIERS,
  GEMMA_SEED,
  STATIC_MODEL,
  mergeModels,
  prependInstructionsForGemma,
  buildRequestBody,
  redactForAI,
  renderStaticTemplate,
  generateSummary,
} from '../src/ai/narrator.js';
import { canSendRumor, stripPings, auditLog } from '../src/social/rumor.js';
import {
  setLastWords,
  getLastWords,
  resolveDeathMessage,
  MANGLED_LABEL,
} from '../src/social/lastwords.js';
import {
  ALL_ROLES,
  getHelp,
  autocompleteRoles,
  toHelpResponse,
  EPHEMERAL_FLAG,
} from '../src/social/help.js';
import { validateSettings, defaultSettings } from '../src/social/config.js';

// --- fetch mocks (unit-testable injected fetch) ---
const okRes = (text) => ({
  ok: true,
  status: 200,
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
});
const errRes = (status) => ({
  ok: false,
  status,
  statusText: 'ERR',
  json: async () => ({ error: { message: 'mock failure' } }),
});
const REDACTED_EVENT = {
  deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'Wolf maul', lastWords: 'Catch them!' }],
  rumorCount: 2,
  thwartedAttack: true,
};

describe('narrator §7.1 tiers + mergeModels', () => {
  it('MODEL_TIERS waterfall has 5 tiers: Gemma 4 first, then Gemini 4, then Flash', () => {
    assert.equal(MODEL_TIERS.length, 5);
    assert.deepEqual(GEMMA_SEED, ['gemma-4-31b-it', 'gemma-4-26b-a4b-it']);
    assert.deepEqual(MODEL_TIERS[0].models, ['gemma-4-31b-it']);
    assert.deepEqual(MODEL_TIERS[1].models, ['gemma-4-26b-a4b-it']);
    assert.deepEqual(MODEL_TIERS[2].models, [
      'gemini-4-hydrogen',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
    ]);
    assert.deepEqual(MODEL_TIERS[3].models, ['gemini-3.8-flash', 'gemini-flash-latest']);
    assert.equal(MODEL_TIERS[4].models[0], STATIC_MODEL);
  });

  it('mergeModels keeps seed order, appends new gemma + gemini 4 + flash, dedupes', () => {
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
    assert.ok(merged.includes('gemini-2.0-flash-lite'));
    assert.equal(merged.indexOf('gemma-5-9b-it') < merged.indexOf('gemini-4-neon'), true);
    assert.equal(merged.indexOf('gemini-4-neon') < merged.indexOf('gemini-2.0-flash-lite'), true);
    assert.equal(new Set(merged).size, merged.length);
  });

  it('tier walk: 429 on tier 1 -> tier 2 used', async () => {
    const valid = 'Dawn breaks over the quiet village while the remaining villagers gather in silence.';
    const fetchImpl = async (url) =>
      url.includes('gemma-4-31b-it') ? okRes(valid) : errRes(429);
    const out = await generateSummary(REDACTED_EVENT, { fetchImpl, apiKey: 'k' });
    assert.equal(out.model, 'gemma-4-31b-it');
    assert.equal(out.tier, 1);
    assert.equal(out.text, valid);
    assert.equal(out.fallback, false);
  });

  it('503 on all Gemma -> Gemini 4 tier used', async () => {
    const valid = 'Mist curls around the empty mill as the village wakes to a cold grey dawn.';
    const fetchImpl = async (url) =>
      url.includes('gemma') ? errRes(503) : okRes(valid);
    const out = await generateSummary(REDACTED_EVENT, { fetchImpl, apiKey: 'k' });
    assert.equal(out.model, 'gemini-4-hydrogen');
    assert.equal(out.tier, 3);
    assert.equal(out.text, valid);
    assert.equal(out.fallback, true);
  });

  it('total failure → Tier 5 static template (never throws)', async () => {
    const fetchImpl = async () => errRes(503);
    const out = await generateSummary(REDACTED_EVENT, { fetchImpl, apiKey: 'k' });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.ok(out.text.includes('Ava'));
    assert.equal(typeof out.text, 'string');
  });

  it('no key → static template without calling fetch', async () => {
    const fetchImpl = async () => {
      throw new Error('fetch must not be called without a key');
    };
    const out = await generateSummary(REDACTED_EVENT, { fetchImpl, apiKey: null });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.reason, 'no-key');
    assert.ok(out.text.length > 0);
  });

  it('renderStaticTemplate never throws, even on garbage', () => {
    assert.equal(typeof renderStaticTemplate(null, 'Noir'), 'string');
    assert.equal(typeof renderStaticTemplate({}, 'Sci-Fi'), 'string');
  });
});

describe('narrator §7.2 gemma prompt shape + redaction', () => {
  it('gemma prepend inlines system at top, no systemInstruction', () => {
    const combined = prependInstructionsForGemma('SYS RULES', 'PAYLOAD');
    assert.ok(combined.startsWith('SYS RULES'));
    assert.ok(combined.includes('PAYLOAD'));
    const body = buildRequestBody('gemma-4-31b-it', 'SYS RULES', 'PAYLOAD');
    assert.ok(!('systemInstruction' in body));
    assert.ok(body.contents[0].parts[0].text.startsWith('SYS RULES'));
  });

  it('flash models may use systemInstruction', () => {
    const body = buildRequestBody('gemini-2.0-flash', 'SYS', 'PAYLOAD');
    assert.ok('systemInstruction' in body);
    assert.equal(body.contents[0].parts[0].text, 'PAYLOAD');
  });

  it('redactForAI keeps the hidden curse reveal verbatim (never the true role)', () => {
    const r = redactForAI({
      deaths: [{ name: 'Ava', revealedRole: 'Unknown (hidden by a curse)', cause: 'curse', lastWords: '' }],
      rumorCount: 0,
      thwartedAttack: false,
    });
    assert.deepEqual(r.revealedRoles, ['Unknown (hidden by a curse)']);
    assert.ok(!JSON.stringify(r).includes('Seer'), 'true role must not leak into the AI payload');
  });

  it('redactForAI keeps 6 allowed fields', () => {
    const r = redactForAI({
      deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'maul', lastWords: 'bye' }],
      rumorCount: 2,
      thwartedAttack: true,
    });
    assert.deepEqual(r.deceasedNames, ['Ava']);
    assert.deepEqual(r.revealedRoles, ['Seer']);
    assert.deepEqual(r.causes, ['maul']);
    assert.deepEqual(r.lastWords, ['bye']);
    assert.equal(r.rumorCount, 2);
    assert.equal(r.thwartedAttack, true);
  });

  it('redactForAI strips 6 forbidden fields', () => {
    const r = redactForAI({
      deaths: [{ name: 'Ava', role: 'Seer', cause: 'maul', lastWords: 'x' }],
      livingSecretRoles: { Bob: 'Wolf' },
      healerId: 'doc1',
      framerId: 'shaman1',
      silencerId: 'sil1',
      silencedBy: 'sil1',
      wolfDenLogs: ['secret plan'],
    });
    for (const k of ['livingSecretRoles', 'healerId', 'framerId', 'silencerId', 'silencedBy', 'wolfDenLogs']) {
      assert.ok(!(k in r), `leaked forbidden key: ${k}`);
    }
  });
});

describe('rumor mill §6', () => {
  const baseGame = { rumorEnabled: true, maxPerDay: 1, allowedPhases: 'Day Only', silencerBlocks: true, phase: 'day' };

  it('silenced player blocked when silencerBlocks is on', () => {
    const r = canSendRumor({ isAlive: true, isSilenced: true, rumorsSentToday: 0 }, baseGame);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'silenced');
  });

  it('silenced player allowed when silencerBlocks is off', () => {
    const r = canSendRumor({ isAlive: true, isSilenced: true, rumorsSentToday: 0 }, { ...baseGame, silencerBlocks: false });
    assert.equal(r.ok, true);
  });

  it('daily limit enforced', () => {
    const r = canSendRumor({ isAlive: true, isSilenced: false, rumorsSentToday: 1 }, baseGame);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'limit-reached');
  });

  it('disabled mill + dead player rejected', () => {
    assert.equal(canSendRumor({ isAlive: true }, { ...baseGame, rumorEnabled: false }).reason, 'rumor-disabled');
    assert.equal(canSendRumor({ isAlive: false }, baseGame).reason, 'not-alive');
  });

  it('Day Only blocks night rumors; Anytime allows', () => {
    const p = { isAlive: true, isSilenced: false, rumorsSentToday: 0 };
    assert.equal(canSendRumor(p, { ...baseGame, phase: 'night' }).reason, 'phase-not-allowed');
    assert.equal(canSendRumor(p, { ...baseGame, allowedPhases: 'Anytime', phase: 'night' }).ok, true);
  });

  it('stripPings removes @everyone/@here/role pings', () => {
    const out = stripPings('hi @everyone and @here plus <@&123456> ok');
    assert.ok(!out.includes('@everyone'));
    assert.ok(!out.includes('@here'));
    assert.ok(!out.includes('<@&123456>'));
    assert.ok(out.includes('ok'));
  });

  it('auditLog keeps AuthorID→Message for admin channel only', () => {
    const a = auditLog({ authorId: 'U1', message: 'secret rumor' });
    assert.equal(a.adminOnly, true);
    assert.ok(a.content.includes('U1'));
    assert.ok(a.content.includes('secret rumor'));
  });
});

describe('last words §6 + forger §4.1', () => {
  it('set/get roundtrip while alive', () => {
    setLastWords('test-p1', 'Remember me!');
    assert.equal(getLastWords('test-p1'), 'Remember me!');
  });

  it('forged text wins over custom', () => {
    const r = resolveDeathMessage({ name: 'Bob', role: 'Doctor', lastWords: 'custom' }, 'FORGED BY WOLF');
    assert.equal(r.message, 'FORGED BY WOLF');
    assert.equal(r.forged, true);
  });

  it('custom used when no forge; default when neither', () => {
    assert.equal(resolveDeathMessage({ name: 'Bob', lastWords: 'mine' }, null).message, 'mine');
    const d = resolveDeathMessage({ name: 'Bob' }, null);
    assert.ok(d.message.includes('Bob'));
    assert.equal(d.forged, false);
  });

  it('mangled mode hides role', () => {
    const m = resolveDeathMessage({ name: 'X', role: 'Seer', mangled: true }, null);
    assert.equal(m.roleReveal, MANGLED_LABEL);
    assert.equal(m.roleReveal, 'Mangled Beyond Recognition');
    const plain = resolveDeathMessage({ name: 'X', role: 'Seer' }, null);
    assert.equal(plain.roleReveal, 'Seer');
  });
});

describe('help compendium §6', () => {
  it('general card is ephemeral with settings rules', () => {
    const c = getHelp(null, { schedule: { morningStart: '09:00', nightStart: '21:00' }, voting: { mode: 'public', tie: 'No Lynch' } });
    assert.equal(c.ephemeral, true);
    for (const k of ['alignment', 'win', 'syntax', 'edgeNotes']) assert.ok(typeof c[k] === 'string' && c[k].length > 0, k);
  });

  it('every ALL_ROLES entry has a full card', () => {
    assert.ok(ALL_ROLES.length >= 20);
    for (const role of ALL_ROLES) {
      const c = getHelp(role, {});
      assert.equal(c.ephemeral, true, `${role}: ephemeral`);
      assert.ok(c.alignment && c.alignment.length > 0, `${role}: alignment`);
      assert.ok(c.win && c.win.length > 0, `${role}: win`);
      assert.ok(c.syntax && c.syntax.length > 0, `${role}: syntax`);
    }
  });

  it('interaction wiring: EPHEMERAL flag 64 + autocomplete choices', () => {
    const resp = toHelpResponse(getHelp('seer', {}));
    assert.equal(resp.data.flags, 64);
    assert.equal(resp.data.flags, EPHEMERAL_FLAG);
    const ac = autocompleteRoles('');
    assert.equal(ac.type, 8);
    assert.ok(ac.data.choices.length <= 25);
    assert.ok(ac.data.choices.length >= 20);
    const filtered = autocompleteRoles('wolf');
    assert.ok(filtered.data.choices.length > 0);
    assert.ok(filtered.data.choices.every((c) => c.value.includes('wolf') || c.name.toLowerCase().includes('wolf')));
  });
});

describe('config §3.1 schema', () => {
  it('defaults match spec', () => {
    const s = validateSettings({});
    assert.equal(s.schedule.dawnLockoutMinutes, 30);
    assert.equal(s.voting.tie, 'No Lynch');
    assert.equal(s.rumor.maxPerDay, 1);
    assert.equal(s.rumor.silencerBlocks, true);
    assert.equal(s.roleTweaks.drunkAwakenNight, 3);
    assert.equal(s.roleTweaks.trapperCharges, 1);
    assert.equal(s.roleTweaks.collaboratorDenAccess, false);
    assert.equal(s.roleTweaks.alphaMasonRevoke, false, 'infected Masons keep the lodge by default');
    assert.equal(s.roleTweaks.forgerMode, 'Replace Last Words');
    assert.ok(typeof s.ai.theme === 'string' && s.ai.theme.length > 0);
    assert.deepEqual(defaultSettings, s);
  });

  it('invalid values throw', () => {
    assert.throws(() => validateSettings({ roleTweaks: { trapperCharges: -1 } }));
    assert.throws(() => validateSettings({ voting: { mode: 'bogus' } }));
  });
});
