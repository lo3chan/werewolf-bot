// Narrator reliability + 'no-hanging' narration kind.
// Live 2026-12-17: Gemma tiers timed out / 503'd and consumed the whole 25s
// waterfall before Flash was ever tried, so a phase posted the bland static
// template. These tests pin the prompt/static/fallback support for the new
// 'no-hanging' kind and the budget/thought-part fixes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  FLASH_DEFAULT,
  STATIC_MODEL,
  DEFAULT_TIMEOUT_MS,
  DISCOVERY_TIMEOUT_MS,
  buildSystemPrompt,
  buildRequestBody,
  redactForAI,
  renderStaticTemplate,
  validateNarration,
  generateSummary,
} from '../src/ai/narrator.js';
import { narrationRejectReason } from '../src/runtime/game.js';

const okRes = (text, extraParts = []) => ({
  ok: true,
  status: 200,
  json: async () => ({
    candidates: [{ content: { parts: [...extraParts, { text }] } }],
  }),
});
const errRes = (status) => ({
  ok: false,
  status,
  statusText: 'ERR',
  json: async () => ({ error: { message: `mock ${status}` } }),
});

const NO_HANG_PROSE =
  'The square exhales as the count is read and no rope is raised. Lanterns stay lit, the stalls reopen, and the village keeps every soul it counted this morning.';

describe('no-hanging narration kind', () => {
  it('buildSystemPrompt asks for a no-hanging day story with no death or role reveal', () => {
    const prompt = buildSystemPrompt('Gothic Village', 'no-hanging');
    assert.match(prompt, /nobody was hanged/i);
    assert.match(prompt, /SPOILER RULES/i);
    assert.match(prompt, /Do NOT mention any player names, any roles, any death/i);
    assert.ok(!/carrying out a hanging/i.test(prompt), 'must not reuse the hanging prompt');
  });

  it('renderStaticTemplate returns evocative prose, not the hanging template', () => {
    const text = renderStaticTemplate({ kind: 'no-hanging', night: 2 }, 'Gothic Village');
    assert.notEqual(text, renderStaticTemplate({ kind: 'hanging', deceasedNames: ['Ava'], revealedRoles: ['Wolf'] }));
    assert.ok(!/is hanged/i.test(text), 'must not say someone was hanged');
    assert.ok(!/The village carries out the sentence/.test(text), 'must not reuse hanging copy');
    assert.ok(text.split(/\s+/).length >= 8, 'evocative prose, not a stub');
    assert.equal(narrationRejectReason(text), null, 'static template must survive the game guard');
    assert.equal(validateNarration(text).ok, true, 'static template must look like narration');
  });

  it('redactForAI keeps the six-field allowlist and drops kind/night metadata', () => {
    const redacted = redactForAI({
      kind: 'no-hanging',
      night: 2,
      deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'hanging', lastWords: 'secret' }],
      rumorCount: 1,
    });
    assert.deepEqual(Object.keys(redacted), [
      'deceasedNames',
      'revealedRoles',
      'causes',
      'lastWords',
      'rumorCount',
      'thwartedAttack',
    ]);
    assert.ok(!('kind' in redacted));
    assert.ok(!('night' in redacted));
    assert.deepEqual(redacted.deceasedNames, []);
    assert.deepEqual(redacted.revealedRoles, []);
    assert.equal(redacted.rumorCount, 0);
  });

  it('fallback path (no API key) uses the no-hanging static template', async () => {
    const out = await generateSummary({ kind: 'no-hanging', night: 2 }, { apiKey: null });
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.equal(out.fallback, true);
    assert.equal(out.reason, 'no-key');
    assert.equal(out.text, renderStaticTemplate({ kind: 'no-hanging' }, 'Gothic Village'));
    assert.deepEqual(Object.keys(out.redacted), [
      'deceasedNames',
      'revealedRoles',
      'causes',
      'lastWords',
      'rumorCount',
      'thwartedAttack',
    ]);
  });

  it('LLM path for no-hanging sends the no-hanging prompt and redacted payload', async () => {
    let seenBody = null;
    const fetchImpl = async (url, init) => {
      seenBody = JSON.parse(init.body);
      return okRes(NO_HANG_PROSE);
    };
    const out = await generateSummary(
      { kind: 'no-hanging', night: 2, deaths: [{ name: 'Ava', cause: 'hanging' }] },
      { apiKey: 'k', fetchImpl },
    );
    assert.equal(out.model, 'gemma-4-31b-it');
    assert.equal(out.text, NO_HANG_PROSE);
    const promptText = seenBody.contents[0].parts[0].text;
    assert.match(promptText, /nobody was hanged/i);
    assert.ok(!/Ava/.test(promptText), 'deaths must not leak into no-hanging narration');
    const payloadJson = promptText.slice(promptText.lastIndexOf('---') + 3).trim();
    assert.deepEqual(Object.keys(JSON.parse(payloadJson)), [
      'deceasedNames',
      'revealedRoles',
      'causes',
      'lastWords',
      'rumorCount',
      'thwartedAttack',
    ]);
  });
});

describe('narrator reliability', () => {
  it('Gemma thought parts are never joined into the narration', async () => {
    const fetchImpl = async () =>
      okRes(NO_HANG_PROSE, [{ thought: true, text: 'Spoiler rules: draft 1 with Role: Narrator and JSON.' }]);
    const out = await generateSummary({ kind: 'no-hanging', night: 2 }, { apiKey: 'k', fetchImpl });
    assert.equal(out.text, NO_HANG_PROSE);
    assert.ok(!/draft 1|Role: Narrator/i.test(out.text));
  });

  it('Flash requests disable thinking and cap output; Gemma never gets thinkingConfig', () => {
    const flash = buildRequestBody(FLASH_DEFAULT, 'SYS', '{}');
    assert.deepEqual(flash.generationConfig, {
      maxOutputTokens: 400,
      thinkingConfig: { thinkingBudget: 0 },
    });
    const gemma = buildRequestBody('gemma-4-31b-it', 'SYS', '{}');
    assert.ok(!('generationConfig' in gemma));
  });

  it('a hanging Gemma tier cannot starve the Flash tier within the total budget', async () => {
    const calls = [];
    const fetchImpl = (url) => {
      calls.push(String(url));
      if (/gemma|gemini-4/.test(url)) return new Promise(() => {}); // hang until aborted
      return Promise.resolve(okRes(NO_HANG_PROSE));
    };
    const started = Date.now();
    const out = await generateSummary(
      { kind: 'no-hanging', night: 2 },
      { apiKey: 'k', fetchImpl, timeoutMs: 120, totalMs: 1500 },
    );
    const elapsed = Date.now() - started;
    assert.equal(out.text, NO_HANG_PROSE);
    assert.equal(out.model, FLASH_DEFAULT);
    assert.equal(out.tier, 4);
    assert.ok(calls.some((u) => /gemini-3\.8-flash/.test(u)), 'Flash was actually tried');
    assert.ok(elapsed < 1500, `elapsed ${elapsed}ms must stay inside totalMs`);
  });

  it('timing constants leave room for the whole waterfall', () => {
    assert.ok(DEFAULT_TIMEOUT_MS > 0 && DEFAULT_TIMEOUT_MS < 25000);
    assert.ok(DISCOVERY_TIMEOUT_MS > 0 && DISCOVERY_TIMEOUT_MS <= 3000);
  });

  it('all tiers failing for no-hanging still lands on the evocative static template', async () => {
    const out = await generateSummary(
      { kind: 'no-hanging', night: 2 },
      { apiKey: 'k', fetchImpl: async () => errRes(503), timeoutMs: 50, totalMs: 300 },
    );
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.ok(!/is hanged/i.test(out.text));
  });
});
