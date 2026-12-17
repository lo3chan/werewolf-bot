// Discord timestamp helpers. Discord renders <t:epoch:style> in each viewer's
// own timezone; style `R` is the relative form ("in 3 hours").
import { computeNextFire, etDateParts, etWallToUtcMs } from '../scheduler/phases.js';

export function unixSeconds(ms) {
  const n = typeof ms === 'number' ? ms : Date.parse(ms);
  return Number.isFinite(n) ? Math.floor(n / 1000) : null;
}

/** Discord timestamp tag, e.g. discordTime(ms, 'R') -> <t:1700000000:R>. */
export function discordTime(ms, style = 'R') {
  const sec = unixSeconds(ms);
  return sec == null ? '' : `<t:${sec}:${style}>`;
}

export const rel = (ms) => discordTime(ms, 'R');
export const shortTime = (ms) => discordTime(ms, 't');
export const longDateTime = (ms) => discordTime(ms, 'f');

/** Lowercase short time plus relative, or '' when there is no valid instant. */
export function when(ms) {
  const tag = shortTime(ms);
  if (!tag) return '';
  return `${tag} (${rel(ms)})`;
}

/** Next UTC epoch-ms at which the HH:MM wall-clock occurs in `zone`. */
export function nextClockOccurrence(nowMs, hhmm, zone = 'America/New_York') {
  try {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const date = etDateParts(now, zone);
    let ms = etWallToUtcMs(date, hhmm, zone);
    if (ms <= now) {
      // Advance exactly one ET calendar day (never +36h, which skips a day
      // whenever the local clock is already past noon).
      const tomorrow = new Date(Date.UTC(date.year, date.month - 1, date.day) + 86400000);
      ms = etWallToUtcMs(
        { year: tomorrow.getUTCFullYear(), month: tomorrow.getUTCMonth() + 1, day: tomorrow.getUTCDate() },
        hhmm,
        zone,
      );
    }
    return ms;
  } catch {
    return null;
  }
}

/**
 * Next Morning Start and Night Start instants for the configured schedule.
 * Returns { morningAt, nightAt, next } where `next` is the next transition.
 */
export function nextPhaseTimes(nowMs, morning, night, zone = 'America/New_York') {
  try {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const first = computeNextFire(now, morning, night, zone);
    const second = computeNextFire(first.fireAt + 1, morning, night, zone);
    return {
      morningAt: first.phase === 'day' ? first.fireAt : second.fireAt,
      nightAt: first.phase === 'night' ? first.fireAt : second.fireAt,
      next: first,
    };
  } catch {
    return { morningAt: null, nightAt: null, next: null };
  }
}

/** Next occurrence of an individual HH:MM clock anchor (kept separate from computeNextFire). */
export function nextMorningAndNight(nowMs, morning, night, zone = 'America/New_York') {
  return {
    morningAt: nextClockOccurrence(nowMs, morning, zone),
    nightAt: nextClockOccurrence(nowMs, night, zone),
  };
}
