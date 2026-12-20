// tests/wolf-den-lore.test.mjs — the wolf chat gets its own perspective lore,
// distinct from the calm village night post. Wolf-den narration is told by a
// third-person outside narrator: the pack is observed, never spoken as "we".
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSystemPrompt, hasFirstPersonPronoun, redactForAI, renderStaticTemplate, validateNarration } from '../src/ai/narrator.js';

test('wolf-den prompt asks for a third-person outside narrator, never the pack voice', () => {
  const p = buildSystemPrompt('Gothic Village', 'wolf-den');
  assert.match(p, /third-person narrator voice/i);
  assert.match(p, /outside narrator/i);
  assert.match(p, /NEVER write as one of the wolves/i);
  assert.match(p, /first-person pronouns/i);
  assert.match(p, /"we're", "we'll", "I'm"/);
  assert.match(p, /only in the third person \(the pack, they, the wolves\)/i);
  assert.match(p, /private wolf-chat version/i);
  assert.match(p, /SPOILER RULES/i);
  assert.notEqual(p, buildSystemPrompt('Gothic Village', 'night'));
  // The old inside-the-pack voice is gone: no wolf speaks the narration.
  assert.doesNotMatch(p, /INSIDE the wolf pack/i);
  assert.doesNotMatch(p, /hungry perspective/i);
});

test('wolf-den static fallback is third-person, wolf-flavored and differs from the village line', () => {
  const wolf = renderStaticTemplate({ kind: 'wolf-den', night: 2 });
  const village = renderStaticTemplate({ kind: 'night', night: 2 });
  assert.notEqual(wolf, village);
  assert.equal(
    wolf,
    'Night 2 finds the pack gathered in the dark. Teeth flash, claws flex against the cold earth, and the wolves slip out toward the sleeping village.',
  );
  assert.match(wolf, /teeth|claws/i);
  assert.doesNotMatch(wolf, /Doors bolt shut and the wolves wake/i);
  assert.equal(hasFirstPersonPronoun(wolf), false, 'static wolf-den line must have no first-person pronouns');
  assert.doesNotMatch(wolf, /\b(we|us|our|I|me|my)\b/);
});

test('validateNarration rejects first-person wolf-den prose and falls back to the static line', () => {
  const firstPerson = [
    'We slip through the dark trees toward the sleeping village while the cold moon watches over the valley below.',
    'Let us slip through the dark trees toward the sleeping village while the cold moon watches over the valley.',
    'Our teeth flash in the dark as the pack slips through the trees toward the sleeping village tonight.',
    'I watch the village lights fade as the pack slips through the dark trees toward the sleeping houses.',
    'Their eyes follow me through the dark trees while the pack slips toward the sleeping village tonight.',
    'My teeth flash in the dark as the pack slips through the trees toward the sleeping village tonight.',
    "We're hungry tonight as the pack moves through the dark trees toward the sleeping village beyond.",
    "I'm watching the sleeping village from the dark trees while the pack gathers quietly tonight.",
    "Let's hunt through the dark trees toward the sleeping village while the cold moon watches us go.",
  ];
  for (const text of firstPerson) {
    const verdict = validateNarration(text, { kind: 'wolf-den' });
    assert.equal(verdict.ok, false, `wolf-den must reject: ${text}`);
    assert.equal(verdict.reason, 'first-person-wolf-voice', `wolf-den rejection reason for: ${text}`);
  }
  // The fallback the caller substitutes for rejected prose is itself valid
  // third-person wolf-den narration.
  const fallback = renderStaticTemplate({ kind: 'wolf-den', night: 1 });
  assert.equal(validateNarration(fallback, { kind: 'wolf-den' }).ok, true);
});

test('validateNarration allows third-person wolf-den prose and first-person public village prose', () => {
  const thirdPerson = 'The pack slips through the trees in silence, every shadow watched, every step measured against the sleeping village beyond.';
  assert.equal(validateNarration(thirdPerson, { kind: 'wolf-den' }).ok, true);
  // The ban is wolf-den only: the public village narrator may still say "we".
  const village = 'We bolt the doors and wait through the long night as the village sleeps uneasily under a cold moon.';
  assert.equal(validateNarration(village, { kind: 'night' }).ok, true);
});

test('wolf-den redaction forwards only the night number', () => {
  const r = redactForAI({
    kind: 'wolf-den',
    night: 3,
    players: ['Alice', 'Bob'],
    deaths: [{ name: 'Alice', role: 'Seer' }],
    lastWords: ['secret'],
    wolfChat: ['kill Bob'],
  });
  assert.deepEqual(r, { night: 3 });
});
