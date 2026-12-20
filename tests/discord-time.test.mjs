// Discord timestamp helper + UI timestamp tag coverage.
//
// Discord renders `<t:epoch:style>` in each viewer's timezone: `R` is relative
// ("in 3 hours") and `t` is the short clock. The UI keeps its human ET string
// and appends these tags alongside it.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  discordTime,
  rel,
  shortTime,
  longDateTime,
  when,
  nextClockOccurrence,
  nextPhaseTimes,
  nextMorningAndNight,
} from '../src/time/discordTime.js';
import { buildWitchPingPayload } from '../src/scheduler/phases.js';
import { getHelp, toHelpResponse } from '../src/social/help.js';
import { buildMenuPayload } from '../src/runtime/menu.js';
import { createRouter } from '../src/runtime/router.js';

const NOW = Date.parse('2026-12-16T12:00:00Z'); // 07:00 ET

test('rel / shortTime / when render Discord tags from epoch ms', () => {
  const ms = NOW;
  assert.equal(rel(ms), `<t:${Math.floor(ms / 1000)}:R>`);
  assert.equal(shortTime(ms), `<t:${Math.floor(ms / 1000)}:t>`);
  assert.equal(longDateTime(ms), `<t:${Math.floor(ms / 1000)}:f>`);
  assert.equal(when(ms), `${shortTime(ms)} (${rel(ms)})`);
  assert.equal(discordTime(ms, 'R'), rel(ms));
  // Invalid instants produce empty tags rather than NaN.
  assert.equal(rel('not-a-date'), '');
  assert.equal(shortTime(NaN), '');
  assert.equal(when(null), '');
});

test('nextClockOccurrence finds the next wall-clock instant in the zone', () => {
  // 07:00 ET -> today's 08:00 ET is 13:00Z.
  assert.equal(new Date(nextClockOccurrence(NOW, '08:00', 'America/New_York')).toISOString(), '2026-12-16T13:00:00.000Z');
  // 21:00 ET -> today 21:00 ET is 2026-12-17T02:00Z.
  assert.equal(new Date(nextClockOccurrence(NOW, '21:00', 'America/New_York')).toISOString(), '2026-12-17T02:00:00.000Z');
  // An anchor that already passed today rolls to tomorrow.
  assert.equal(new Date(nextClockOccurrence(NOW, '06:00', 'America/New_York')).toISOString(), '2026-12-17T11:00:00.000Z');
  // Evening regression: at 21:00 ET both clocks must still point at the next
  // calendar day, not skip one because +36h crosses two midnights.
  const evening = Date.parse('2026-12-17T02:00:00Z'); // 21:00 ET Dec 16
  const eve = nextMorningAndNight(evening, '08:00', '20:00', 'America/New_York');
  assert.equal(new Date(eve.morningAt).toISOString(), '2026-12-17T13:00:00.000Z');
  assert.equal(new Date(eve.nightAt).toISOString(), '2026-12-18T01:00:00.000Z');
  // Same instant must roll forward, never return now.
  const exact = Date.parse('2026-12-16T13:00:00Z');
  assert.ok(nextClockOccurrence(exact, '08:00', 'America/New_York') > exact);
});

test('nextClockOccurrence honors DST transitions', () => {
  // Spring forward 2026-03-08: 08:00 local is EDT (UTC-4) -> 12:00Z.
  const spring = Date.parse('2026-03-08T06:00:00Z'); // 01:00 EST
  assert.equal(new Date(nextClockOccurrence(spring, '08:00', 'America/New_York')).toISOString(), '2026-03-08T12:00:00.000Z');
  // Fall back 2026-11-01: 08:00 local is EST (UTC-5) -> 13:00Z.
  const fall = Date.parse('2026-11-01T04:00:00Z'); // 00:00 EDT
  assert.equal(new Date(nextClockOccurrence(fall, '08:00', 'America/New_York')).toISOString(), '2026-11-01T13:00:00.000Z');
  // The day before spring forward still uses EST -> 13:00Z.
  const before = Date.parse('2026-03-07T12:00:00Z'); // 07:00 EST
  assert.equal(new Date(nextClockOccurrence(before, '08:00', 'America/New_York')).toISOString(), '2026-03-07T13:00:00.000Z');
});

test('nextPhaseTimes and nextMorningAndNight agree on the next anchors', () => {
  const phases = nextPhaseTimes(NOW, '08:00', '20:00', 'America/New_York');
  assert.equal(new Date(phases.morningAt).toISOString(), '2026-12-16T13:00:00.000Z');
  assert.equal(new Date(phases.nightAt).toISOString(), '2026-12-17T01:00:00.000Z');
  assert.equal(phases.next.phase, 'day');
  const pair = nextMorningAndNight(NOW, '08:00', '20:00', 'America/New_York');
  assert.equal(pair.morningAt, phases.morningAt);
  assert.equal(pair.nightAt, phases.nightAt);
  // Bad input degrades to nulls instead of throwing.
  const bad = nextPhaseTimes(NOW, 'bogus', 'nope', 'America/New_York');
  assert.equal(bad.morningAt, null);
  assert.equal(bad.nightAt, null);
});

test('general /help schedule lines keep ET wording and append next-occurrence tags', () => {
  const card = getHelp(null, { schedule: { morningStart: '09:00', nightStart: '21:00' } }, NOW);
  const text = toHelpResponse(card).data.content;
  assert.ok(text.includes('9:00 AM ET') && text.includes('9:00 PM ET'), 'human ET strings must stay');
  const morningTag = `(${shortTime(nextClockOccurrence(NOW, '09:00', 'America/New_York'))}, ${rel(nextClockOccurrence(NOW, '09:00', 'America/New_York'))})`;
  const nightTag = `(${shortTime(nextClockOccurrence(NOW, '21:00', 'America/New_York'))}, ${rel(nextClockOccurrence(NOW, '21:00', 'America/New_York'))})`;
  assert.ok(text.includes(`Morning Start: **9:00 AM ET** ${morningTag}`), 'morning line must carry its next tags');
  assert.ok(text.includes(`Night Start: **9:00 PM ET** ${nightTag}`), 'night line must carry its next tags');
  assert.ok(text.length <= 2000, `general help exceeds cap: ${text.length}`);
});

test('general /help defaults also carry tags and stay under the Discord cap', () => {
  const text = toHelpResponse(getHelp(null, {}, NOW)).data.content;
  assert.ok(text.includes('<t:') && text.includes(':R>'));
  assert.ok(text.includes('8:00 AM ET') && text.includes('8:00 PM ET'));
  const expectedMorning = shortTime(nextClockOccurrence(NOW, '08:00', 'America/New_York'));
  assert.ok(text.includes(expectedMorning), 'default morning tag must match the configured 08:00 ET anchor');
  assert.ok(text.length <= 2000, `default help exceeds cap: ${text.length}`);
});

test('Schedule tab shows the setting plus its next Discord occurrence', () => {
  const payload = buildMenuPayload({ phase: 'lobby' }, 'Schedule', NOW);
  const desc = payload.embed.description;
  const morning = nextClockOccurrence(NOW, '08:00', 'America/New_York');
  const night = nextClockOccurrence(NOW, '20:00', 'America/New_York');
  assert.ok(desc.includes(`Morning Start: **08:00 ET** - next ${when(morning)}`), desc);
  assert.ok(desc.includes(`Night Start: **20:00 ET** - next ${when(night)}`), desc);
  // Custom settings and zone are respected.
  const custom = buildMenuPayload(
    { phase: 'lobby', board: { schedule: { morningStart: '06:30', nightStart: '22:15', timezone: 'America/Chicago' } } },
    'Schedule',
    NOW,
  ).embed.description;
  const chicagoMorning = nextClockOccurrence(NOW, '06:30', 'America/Chicago');
  assert.ok(custom.includes(`Morning Start: **06:30 ET** - next ${when(chicagoMorning)}`), custom);
});

test('witch ping carries lock and dawn Discord timestamps', () => {
  const lockAt = NOW;
  const morningAt = NOW + 30 * 60000;
  const ping = buildWitchPingPayload('v9', lockAt, morningAt);
  assert.equal(ping.kind, 'witch-ping');
  assert.equal(ping.victimId, 'v9');
  assert.equal(ping.lockAtUTC, new Date(lockAt).toISOString());
  assert.equal(ping.resolvesAtUTC, new Date(morningAt).toISOString());
  assert.match(ping.message, /The wolves have settled on <@v9>\./);
  assert.ok(ping.message.includes(`(${rel(lockAt)}; ${shortTime(lockAt)})`), ping.message);
  assert.ok(ping.message.includes(`Dawn resolves ${rel(morningAt)}.`), ping.message);
  assert.match(ping.message, /\/witch (save|curse|ward)|ward.*curse|curse.*ward/i);
  assert.doesNotMatch(ping.message, /\/witch save or \/witch kill/);
});

function fakeInteraction(options = {}) {
  const calls = { reply: [], followUp: [], editReply: [] };
  const i = {
    guildId: '111111111111111111',
    channelId: 'c',
    user: { id: 'u1' },
    member: { permissions: { has: () => true } },
    commandName: 'config',
    options: {
      getSubcommand: () => 'show',
      getString: () => null,
      getUser: () => null,
    },
    deferred: false,
    replied: false,
    calls,
    async deferReply() { i.deferred = true; },
    async reply(body) { calls.reply.push(body); i.replied = true; return body; },
    async editReply(body) { calls.editReply.push(body); i.replied = true; return body; },
    async followUp(body) { calls.followUp.push(body); return body; },
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isButton: () => false,
    isStringSelectMenu: () => false,
  };
  return i;
}

const configText = (i) => [...i.calls.reply, ...i.calls.followUp, ...i.calls.editReply]
  .map((b) => String(b?.content ?? '')).join('\n');

test('/config show carries next-occurrence tags beside the configured ET clocks', async () => {
  const settings = { morningStartET: '08:00', nightStartET: '20:00', dawnLockoutMin: 30, theme: 'Gothic Village' };
  const manager = {
    _game: () => ({ phase: 'lobby', settings }),
    _player: () => null,
  };
  const router = createRouter({ manager, io: {}, log: { error() {}, warn() {}, info() {} }, isAdmin: () => true });
  const i = fakeInteraction();
  await router.handle(i);
  const text = configText(i);
  assert.ok(text.includes('`08:00` ET'), text);
  assert.ok(text.includes('`20:00` ET'), text);
  // Anchors come from the live clock, so pin the tag shape next to each ET clock.
  assert.match(text, /Morning Start: `08:00` ET - next <t:\d+:t> \(<t:\d+:R>\)/, text);
  assert.match(text, /Night Start: `20:00` ET - next <t:\d+:t> \(<t:\d+:R>\)/, text);
});

test('/config show with no game spells out default clocks with Discord tags', async () => {
  const manager = { _game: () => null, _player: () => null };
  const router = createRouter({ manager, io: {}, log: { error() {}, warn() {}, info() {} }, isAdmin: () => true });
  const i = fakeInteraction();
  await router.handle(i);
  const text = configText(i);
  assert.match(text, /No game in this server\. Defaults: Morning 08:00 ET - next <t:\d+:t> \(<t:\d+:R>\), Night 20:00 ET - next <t:\d+:t> \(<t:\d+:R>\), dawn lockout 30 min\./, text);
});
