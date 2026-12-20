// tests/action-reminder.test.mjs — every channel post carries the small
// /act and /help reminder footer, without duplication or overflow.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTION_REMINDER, withActionReminder } from '../src/runtime/discordAdapter.js';

// Exact pinned copy: plain command text with a Discord subtext marker so the
// footer renders very small, and no backticks, matching README/ROLES/DEPLOY.
const EXPECTED_REMINDER =
  '-# Use /act to open the actions menu | /help for more information about the game. Works in DMs and chat.';

test('ACTION_REMINDER is exactly the pinned GUI-only wording', () => {
  assert.equal(ACTION_REMINDER, EXPECTED_REMINDER);
  assert.ok(ACTION_REMINDER.startsWith('-# '), 'subtext marker keeps the footer very small');
  assert.ok(!ACTION_REMINDER.includes('`'), 'no backticks');
});

test('appends the reminder under post content', () => {
  const out = withActionReminder('**Night 1 begins.**');
  assert.equal(out, `**Night 1 begins.**\n${EXPECTED_REMINDER}`);
  assert.match(ACTION_REMINDER, /\/act/);
  assert.match(ACTION_REMINDER, /\/help/);
  assert.match(ACTION_REMINDER, /DMs and chat/i);
});

test('does not duplicate a reminder already present', () => {
  const once = withActionReminder('Hello');
  assert.equal(withActionReminder(once), once);
});

test('keeps the whole message within Discord 2000-char limit', () => {
  const long = 'x'.repeat(2500);
  const out = withActionReminder(long);
  assert.ok(out.length <= 2000);
  assert.ok(out.endsWith(EXPECTED_REMINDER));
});

test('empty content still gets the reminder', () => {
  assert.equal(withActionReminder(''), EXPECTED_REMINDER);
});
