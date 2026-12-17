// src/runtime/scheduler.js — timers for the daily phase loop (§2.2 + §5.3).
//
// The store is the source of truth: every transition is persisted before the
// timer is armed, so a restart reconciles instead of skipping a night. Two
// timers can exist per game — the dawn lockout (wolf votes freeze, Witch gets
// her ping) and the phase transition itself.

import { resolveMissedTransitions, dawnLockout, reminderAt } from '../scheduler/phases.js';

const MAX_DELAY = 2 ** 31 - 1; // setTimeout ceiling (~24.8 days)

export function createScheduler({ manager, store, clock = () => Date.now(), log = console }) {
  const handles = new Map(); // `${gameId}:${kind}` -> Timeout
  // Liveness for /healthz: a scheduler that was stopped (or never built) cannot
  // advance a phase, and a bot in that state must not report healthy.
  let alive = true;

  const guildOf = (gameId) => String(gameId).replace(/^guild:/, '');

  function clear(key) {
    const h = handles.get(key);
    if (h) clearTimeout(h);
    handles.delete(key);
  }

  function arm(key, atMs, fn) {
    clear(key);
    const delay = Math.min(Math.max(0, atMs - clock()), MAX_DELAY);
    const h = setTimeout(() => {
      handles.delete(key);
      Promise.resolve()
        .then(fn)
        .catch((err) => log.error?.(`[scheduler] ${key}: ${err?.stack ?? err}`));
    }, delay);
    h.unref?.();
    handles.set(key, h);
  }

  /** Arm both the lockout and the transition for one game, from the store. */
  function armGame(guildId) {
    const gameId = manager.gameIdFor(guildId);
    const timer = store.getTimer(gameId);
    const game = manager._game(guildId);
    if (!timer) {
      clear(`${gameId}:phase`);
      clear(`${gameId}:lock`);
      return { armed: false };
    }
    const fireAt = Date.parse(timer.nextFireAtUTC);
    if (Number.isNaN(fireAt)) {
      log.warn?.(`[scheduler] corrupt timer for ${guildId}: ${timer.nextFireAtUTC}`);
      return { armed: false };
    }

    // §3.1 "optional 1-hour phase-lock reminder ping".
    if (game?.settings?.reminderPing && game.phase !== 'lobby') {
      const at = reminderAt(fireAt, 60);
      if (at > clock()) {
        arm(`${gameId}:remind`, at, async () => {
          const phaseName = timer.nextPhase === 'day' ? 'night falls' : 'morning breaks';
          await manager.io.send('village-square', {
            content: `⏳ **One hour** until ${phaseName}. Actions lock at the transition.`,
          }).catch(() => {});
        });
      }
    }

    const phase = timer.nextPhase;
    if (phase === 'day') {
      const lockAt = dawnLockout(fireAt, game?.settings?.dawnLockoutMin ?? 30);
      if (lockAt > clock()) {
        arm(`${gameId}:lock`, lockAt, async () => {
          log.info?.(`[scheduler] ${guildId}: dawn lockout — freezing wolf votes`);
          await manager._maybeWitchPing?.(guildId, { atLockout: true });
        });
      }
    }

    arm(`${gameId}:phase`, fireAt, async () => {
      log.info?.(`[scheduler] ${guildId}: firing ${phase}`);
      if (phase === 'day') await manager.resolveDawn(guildId);
      else await manager.resolveDay(guildId);
    });
    return { armed: true, phase, fireAt: new Date(fireAt).toISOString(), inMs: fireAt - clock() };
  }

  /** Boot path: overdue transitions fire now, future ones are re-armed. */
  async function recover() {
    const now = clock();
    const { fireNow, pending } = resolveMissedTransitions(now, store.listTimers());
    for (const t of fireNow.sort((a, b) => Date.parse(a.nextFireAtUTC) - Date.parse(b.nextFireAtUTC))) {
      const guildId = guildOf(t.gameId);
      log.info?.(`[scheduler] ${guildId}: missed ${t.nextPhase} by ${Math.round(t.missedByMs / 60000)}min — resolving now`);
      try {
        if (t.nextPhase === 'day') await manager.resolveDawn(guildId);
        else await manager.resolveDay(guildId);
      } catch (err) {
        log.error?.(`[scheduler] recovery ${guildId}: ${err?.stack ?? err}`);
      }
    }
    for (const t of pending) {
      const guildId = guildOf(t.gameId);
      // A restart during the day after a failed ballot post used to leave the
      // village with no vote for the rest of the day. Re-open a missing poll.
      if (typeof manager.recoverDayPoll === 'function') {
        await manager.recoverDayPoll(guildId).catch((err) =>
          log.error?.(`[scheduler] poll recovery ${guildId}: ${err?.message ?? err}`));
      }
      armGame(guildId);
    }
    return { firedNow: fireNow.length, pending: pending.length };
  }

  return {
    armGame,
    recover,
    stop(guildId) {
      // Every key for this game, including the §3.1 `:remind` timer — it used
      // to survive game end and post "one hour until night falls" afterwards.
      const gameId = manager.gameIdFor(guildId);
      for (const key of [...handles.keys()]) {
        if (key.startsWith(`${gameId}:`)) clear(key);
      }
    },
    stopAll() {
      for (const key of [...handles.keys()]) clear(key);
      alive = false;
    },
    isAlive: () => alive,
    pendingCount: () => handles.size,
    armAll() {
      const games = store.listTimers().map((t) => guildOf(t.gameId));
      return games.map((g) => armGame(g));
    },
  };
}
