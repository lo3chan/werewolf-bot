// tests/wolf-den-lore.test.mjs — the wolf chat gets its own perspective lore,
// distinct from the calm village night post.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSystemPrompt, redactForAI, renderStaticTemplate } from '../src/ai/narrator.js';

test('wolf-den prompt asks for a private, predatory pack perspective', () => {
  const p = buildSystemPrompt('Gothic Village', 'wolf-den');
  assert.match(p, /INSIDE the wolf pack/i);
  assert.match(p, /hungry perspective/i);
  assert.match(p, /private wolf-chat version/i);
  assert.match(p, /SPOILER RULES/i);
  assert.notEqual(p, buildSystemPrompt('Gothic Village', 'night'));
});

test('wolf-den static fallback is wolf-flavored and differs from the village line', () => {
  const wolf = renderStaticTemplate({ kind: 'wolf-den', night: 2 });
  const village = renderStaticTemplate({ kind: 'night', night: 2 });
  assert.notEqual(wolf, village);
  assert.match(wolf, /Night 2 belongs to the pack/);
  assert.match(wolf, /teeth|claws|hunger|hunt/i);
  assert.doesNotMatch(wolf, /Doors bolt shut and the wolves wake/i);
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
