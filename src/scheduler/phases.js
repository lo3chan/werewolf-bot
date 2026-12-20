// Daily phase scheduler — Spec v2 §2.2 "Daily Phase Schedule (Eastern Time)"
// and §5.3 "Solving Async Witch Timing".
//
// Pure functions + injectable clock (`nowMs`, default Date.now()) so the whole
// module is unit-testable without timers or Discord. DST is honored via the
// Intl API against the IANA zone (default America/New_York); no dependencies.

import { rel, shortTime } from '../time/discordTime.js';

export const DEFAULT_ZONE = 'America/New_York';

/** "HH:MM" 24h wall-clock validation. */
export function parseClockString(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim());
  if (!m) throw new Error(`parseClockString: invalid time ${JSON.stringify(hhmm)}, expected "HH:MM"`);
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) throw new Error(`parseClockString: out of range ${JSON.stringify(hhmm)}`);
  return { hh, mm };
}

/**
 * Offset of an IANA zone at a UTC instant, in minutes (e.g. EDT = -240,
 * EST = -300). Derived from Intl so DST transitions are automatic —
 * Spec §2.2 "America/New_York recommended so Daylight Saving Time
 * transitions automatically".
 */
export function tzOffsetMinutes(utcMs, zone = DEFAULT_ZONE) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour) === 24 ? 0 : Number(parts.hour),
    Number(parts.minute), Number(parts.second),
  );
  return Math.round((asUtc - utcMs) / 60000);
}

/** Calendar date (Y/M/D) of `nowMs` as seen in `zone`. */
export function etDateParts(nowMs = Date.now(), zone = DEFAULT_ZONE) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric',
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

/**
 * Convert an Eastern wall time on a given ET calendar date to a UTC epoch-ms
 * instant. Iterates the offset lookup twice so dates near a DST switchover
 * converge on the correct side of the transition.
 */
export function etWallToUtcMs({ year, month, day }, hhmm, zone = DEFAULT_ZONE) {
  const { hh, mm } = parseClockString(hhmm);
  const wallAsUtc = Date.UTC(year, month - 1, day, hh, mm, 0, 0);
  let utc = wallAsUtc - tzOffsetMinutes(wallAsUtc, zone) * 60000;
  utc = wallAsUtc - tzOffsetMinutes(utc, zone) * 60000;
  return utc;
}

/**
 * Parse an "HH:MM" Eastern anchor (§2.2 Morning/Night Start) for the ET
 * calendar date containing `refNowMs`. Returns the UTC epoch-ms fire instant.
 * Same wall time yields different UTC under EDT vs EST — covered by tests.
 */
export function parseETTime(hhmm, refNowMs = Date.now(), zone = DEFAULT_ZONE) {
  const date = etDateParts(refNowMs, zone);
  return etWallToUtcMs(date, hhmm, zone);
}

/**
 * §2.2 anchors: Morning Start (night resolves -> Day) and Night Start
 * (poll closes -> Night). Given `nowMs`, return the next phase transition.
 *
 * @returns {{phase: 'day'|'night', fireAt: number}} fireAt is UTC epoch-ms.
 *   `phase` is the phase that BEGINS at fireAt.
 */
export function computeNextFire(nowMs, morningET, nightET, zone = DEFAULT_ZONE) {
  const date = etDateParts(nowMs, zone);
  const morningUtc = etWallToUtcMs(date, morningET, zone);
  const nightUtc = etWallToUtcMs(date, nightET, zone);
  if (nowMs < morningUtc) return { phase: 'day', fireAt: morningUtc };
  if (nowMs < nightUtc) return { phase: 'night', fireAt: nightUtc };
  // Past both anchors: tomorrow morning (add 1 calendar day in ET).
  const tomorrow = new Date(Date.UTC(date.year, date.month - 1, date.day) + 86400000);
  const nextDate = {
    year: tomorrow.getUTCFullYear(),
    month: tomorrow.getUTCMonth() + 1,
    day: tomorrow.getUTCDate(),
  };
  return { phase: 'day', fireAt: etWallToUtcMs(nextDate, morningET, zone) };
}

/**
 * §5.3 Dawn Lockout Window: wolf /maul (and Alpha /infect) votes lock
 * `lockoutMin` (default 30) before Morning Start. Returns the UTC lock instant.
 */
export function dawnLockout(morningFireAtMs, lockoutMin = 30) {
  return morningFireAtMs - lockoutMin * 60000;
}

/**
 * §5.3: as soon as wolves reach consensus OR the lockout hits, the Witch gets
 * an ephemeral ping showing the doomed victim. Consensus = every submitted
 * maul vote names the same target (AFK/zero votes = no consensus, no maul).
 */
export function maulConsensus(maulActions) {
  const votes = (maulActions ?? []).filter((a) => a.type === 'maul' && a.targetId);
  if (votes.length === 0) return { consensus: false, victimId: null, reason: 'no-votes' }; // §8.3 AFK
  const targets = new Set(votes.map((v) => v.targetId));
  if (targets.size === 1) return { consensus: true, victimId: votes[0].targetId, reason: 'consensus' };
  return { consensus: false, victimId: null, reason: 'split' };
}

/** Build the Witch ping payload sent at consensus/lockout (§5.3). */
export function buildWitchPingPayload(victimId, lockAtMs, morningFireAtMs) {
  return {
    kind: 'witch-ping',
    victimId,
    lockAtUTC: new Date(lockAtMs).toISOString(),
    resolvesAtUTC: new Date(morningFireAtMs).toISOString(),
    message:
      `The wolves have settled on <@${victimId}>. ` +
      `You have until morning (${rel(lockAtMs)}; ${shortTime(lockAtMs)}) to use /act ability:witch mode:ward (free to place or move) or mode:curse (spends your one charge). ` +
      `Dawn resolves ${rel(morningFireAtMs)}.`,
  };
}

/** Optional 1-hour phase-lock reminder ping (§3.1 Schedule settings). */
export function reminderAt(fireAtMs, leadMinutes = 60) {
  return fireAtMs - leadMinutes * 60000;
}

export function isOverdue(nowMs, fireAtMs) {
  return nowMs >= fireAtMs;
}

/**
 * §2.2 "Persistence & Crash Recovery": on restart, reconcile stored timers
 * against the clock. Overdue transitions fire immediately (returned in
 * `fireNow`, preserving their intended `nextPhase`); future ones stay queued.
 *
 * @param {number} nowMs injectable clock
 * @param {Array<{gameId,nextPhase,nextFireAtUTC}>} storedTimers rows from store.listTimers()
 * @returns {{fireNow: Array, pending: Array}}
 */
export function resolveMissedTransitions(nowMs, storedTimers) {
  const fireNow = [];
  const pending = [];
  for (const t of storedTimers ?? []) {
    const fireAt = typeof t.nextFireAtUTC === 'string' ? Date.parse(t.nextFireAtUTC) : t.nextFireAtUTC;
    if (Number.isNaN(fireAt)) {
      pending.push(t); // corrupt row: leave for admin triage, never crash boot
      continue;
    }
    if (isOverdue(nowMs, fireAt)) fireNow.push({ ...t, missedByMs: nowMs - fireAt });
    else pending.push(t);
  }
  return { fireNow, pending };
}
