// Tier-5 static narrator templates: plain player-facing prose, no bracketed
// theme/tone label, and phase-aware game-start wording.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSystemPrompt,
  generateSummary,
  redactForAI,
  renderStaticTemplate,
  STATIC_MODEL,
} from '../src/ai/narrator.js';

const HOSTILE_THEME = '<@123456789012345678> **EVILTHEME** @everyone [Gothic Village, Atmospheric]';

const KINDS = [
  ['game-start', { kind: 'game-start', phase: 'day', players: 15 }],
  ['game-start-night', { kind: 'game-start', phase: 'night', players: 15 }],
  ['hanging', { kind: 'hanging', deceasedNames: ['Ava'], revealedRoles: ['Seer'], causes: ['hanging'], rumorCount: 1 }],
  ['night', { kind: 'night', night: 2 }],
  ['game-end', { kind: 'game-end', outcome: 'village', nights: 2 }],
  ['dawn', { kind: 'dawn', night: 2, deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'maul' }], rumorCount: 1 }],
];

describe('static templates are plain prose with no theme/tone label prefix', () => {
  it('every kind starts without a bracketed label and has no double spaces', () => {
    for (const [name, ctx] of KINDS) {
      const out = renderStaticTemplate(ctx, HOSTILE_THEME);
      assert.ok(out.length > 0, `${name}: non-empty`);
      assert.doesNotMatch(out, /^\s*\[[^\]]+\]/, `${name}: no bracketed prefix`);
      assert.doesNotMatch(out, /\[[^\]]*\]/, `${name}: no bracketed tag anywhere`);
      assert.ok(!/\s{2,}/.test(out), `${name}: no double spaces`);
      assert.match(out, /^[A-Z]/, `${name}: starts cleanly`);
      assert.ok(!out.includes('\n'), `${name}: one paragraph`);
    }
  });

  it('hostile theme never appears in static text for any kind', () => {
    for (const [name, ctx] of KINDS) {
      const out = renderStaticTemplate(ctx, HOSTILE_THEME);
      assert.ok(!out.includes('EVILTHEME'), `${name}: no theme text`);
      assert.ok(!out.includes('<@'), `${name}: no mention tokens`);
      assert.ok(!/@everyone/i.test(out), `${name}: no @everyone`);
      assert.ok(!out.includes('Gothic Village'), `${name}: no theme label`);
    }
    // Default theme label also stays out of player-facing prose.
    const plain = renderStaticTemplate({ kind: 'night', night: 1 }, 'Gothic Village');
    assert.ok(!/Gothic Village/i.test(plain));
  });

  it('catch fallback is plain text with no bracketed tag', () => {
    const boom = new Proxy({}, {
      get() {
        throw new Error('boom');
      },
    });
    const out = renderStaticTemplate(boom, HOSTILE_THEME);
    assert.equal(out, 'The story continues.');
    assert.doesNotMatch(out, /^\s*\[/);
  });
});

describe('game-start static template is phase-aware', () => {
  it('day start has no Night falls and includes the player count', () => {
    const out = renderStaticTemplate({ kind: 'game-start', phase: 'day', players: 15 }, HOSTILE_THEME);
    assert.doesNotMatch(out, /Night falls/i);
    assert.doesNotMatch(out, /door bolts/i);
    assert.ok(out.includes('15 souls'), 'mentions player count');
    assert.match(out, /convenes|day begins/i);
  });

  it('missing phase defaults to day wording', () => {
    const out = renderStaticTemplate({ kind: 'game-start', players: 9 }, HOSTILE_THEME);
    assert.doesNotMatch(out, /Night falls/i);
    assert.ok(out.includes('9 souls'));
  });

  it('night start keeps Night falls wording and player count', () => {
    const out = renderStaticTemplate({ kind: 'game-start', phase: 'night', players: 15 }, HOSTILE_THEME);
    assert.match(out, /Night falls over the village\./);
    assert.ok(out.includes('15 souls are sealed in'));
    assert.match(out, /door bolts shut/i);
  });

  it('night start without a count uses the village-sealed variant', () => {
    const out = renderStaticTemplate({ kind: 'game-start', phase: 'night' }, HOSTILE_THEME);
    assert.match(out, /Night falls over the village\./);
    assert.match(out, /The village is sealed in\./);
  });
});

describe('generateSummary Tier-5 path is phase-aware and keeps redaction intact', () => {
  it('no apiKey + phase day returns day wording with six-key redacted', async () => {
    const out = await generateSummary(
      { kind: 'game-start', phase: 'day', players: 15, secretRoles: { wolf: 'u1' }, wolfLog: ['hidden'] },
      { apiKey: null, theme: HOSTILE_THEME },
    );
    assert.equal(out.model, STATIC_MODEL);
    assert.equal(out.tier, 5);
    assert.equal(out.fallback, true);
    assert.equal(out.reason, 'no-key');
    assert.doesNotMatch(out.text, /Night falls/i);
    assert.ok(out.text.includes('15 souls'));
    assert.ok(!out.text.includes('EVILTHEME'));
    assert.deepEqual(
      Object.keys(out.redacted).sort(),
      ['causes', 'deceasedNames', 'lastWords', 'revealedRoles', 'rumorCount', 'thwartedAttack'],
    );
    assert.equal('phase' in out.redacted, false);
    assert.equal('kind' in out.redacted, false);
    assert.equal('players' in out.redacted, false);
    assert.ok(!JSON.stringify(out.redacted).includes('u1'));
  });

  it('no apiKey + phase night returns night wording', async () => {
    const out = await generateSummary(
      { kind: 'game-start', phase: 'night', players: 15 },
      { apiKey: null, theme: HOSTILE_THEME },
    );
    assert.equal(out.model, STATIC_MODEL);
    assert.match(out.text, /Night falls over the village\./);
    assert.ok(out.text.includes('15 souls are sealed in'));
    assert.ok(!out.text.includes('EVILTHEME'));
  });
});

describe('buildSystemPrompt game-start guidance differs by phase', () => {
  it('day prompt describes convening / first day vote without nightfall', () => {
    const day = buildSystemPrompt('Noir', 'game-start', 'day');
    assert.match(day, /convenes/i);
    assert.match(day, /day vote|day begins/i);
    assert.doesNotMatch(day, /nightfall|night falls/i);
    assert.match(day, /SPOILER RULES/i);
    assert.match(day, /under 120 words/i);
    assert.match(day, /no lists/i);
    assert.match(day, /@everyone/);
    assert.ok(day.includes('<@...>'));
    assert.ok(!day.includes('\n'));
  });

  it('night prompt describes nightfall and differs from day prompt', () => {
    const day = buildSystemPrompt('Noir', 'game-start', 'day');
    const night = buildSystemPrompt('Noir', 'game-start', 'night');
    assert.notEqual(day, night);
    assert.match(night, /nightfall|night falls/i);
    assert.match(night, /doors bolt shut|first choices|dark/i);
    assert.doesNotMatch(night, /convenes|first day vote/i);
    assert.match(night, /SPOILER RULES/i);
    assert.match(night, /under 120 words/i);
    assert.ok(night.includes('<@...>'));
    assert.ok(!night.includes('\n'));
  });

  it('phase-absent game-start uses day guidance', () => {
    const day = buildSystemPrompt('Noir', 'game-start', 'day');
    assert.equal(buildSystemPrompt('Noir', 'game-start'), day);
    assert.equal(buildSystemPrompt('Noir', 'game-start', null), day);
  });
});
