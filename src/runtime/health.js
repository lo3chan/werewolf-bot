// src/runtime/health.js - the container readiness probe (honest /healthz).
//
// Why this module exists: the probe used to answer `ok: client.isReady()` in the
// body while the HTTP status was `client.isReady() && store.kind === 'sqlite'`,
// so the JSON and the status code could disagree, and a bot that was logged in
// but sitting in no guild (or whose scheduler never started) reported healthy.
// Docker only reads the status code, so that was a green light on a dead bot.
//
// A ready process is one that can actually run a game:
//   - store:     sqlite (not the memory fallback) and a real query succeeds
//   - client:    the gateway session is established (client.isReady())
//   - guild:     GUILD_ID (or the only guild) is present in the cache and usable
//   - scheduler: the timer scheduler exists, is not stopped and reports a count
//
// Every check is evaluated defensively: a throwing store or a half-constructed
// client degrades the report instead of killing the process. The probe never
// exits - the restart policy, not the probe, decides that.

import http from 'node:http';

/** Run one check, converting a throw into a failed check with the reason. */
function probe(fn) {
  try {
    const out = fn();
    if (out && typeof out === 'object') {
      return { ok: out.ok === true, detail: out.detail ?? null };
    }
    return { ok: out === true, detail: null };
  } catch (err) {
    return { ok: false, detail: `threw: ${err?.message ?? err}` };
  }
}

/**
 * Evaluate readiness without touching the network.
 * Returns { ok, status, body }; body always carries the per-check verdicts.
 */
export function evaluateReadiness({
  client,
  store,
  scheduler,
  guildId,
  getCommands,
  getPerms,
  startedAt = Date.now(),
  now = Date.now(),
} = {}) {
  const checks = {};

  // Store: sqlite and answering. listTimers() is a real read against the WAL db,
  // so a locked or corrupt file fails here instead of at the next phase change.
  checks.store = probe(() => {
    if (!store) return { ok: false, detail: 'no store' };
    if (store.kind !== 'sqlite') return { ok: false, detail: `kind=${store.kind ?? 'unknown'}` };
    if (typeof store.listTimers !== 'function') return { ok: false, detail: 'store has no listTimers()' };
    const timers = store.listTimers();
    return { ok: true, detail: `sqlite, ${Array.isArray(timers) ? timers.length : 0} timer row(s)` };
  });

  // Client: gateway session established.
  checks.client = probe(() => {
    if (!client) return { ok: false, detail: 'no client' };
    const ready = typeof client.isReady === 'function' ? client.isReady() === true : false;
    return { ok: ready, detail: ready ? `logged in as ${client.user?.tag ?? 'unknown'}` : 'gateway not ready' };
  });

  // Guild: the guild the game runs in is resolved and available. A logged-in bot
  // that was removed from its guild can do nothing, so this is not optional.
  checks.guild = probe(() => {
    if (!guildId) return { ok: false, detail: 'no GUILD_ID and no guild cached' };
    const cache = client?.guilds?.cache;
    if (!cache) return { ok: false, detail: 'guild cache unavailable' };
    const guild = typeof cache.get === 'function' ? cache.get(guildId) : undefined;
    if (!guild) return { ok: false, detail: `guild ${guildId} not in cache` };
    if (guild.available === false) return { ok: false, detail: `guild ${guildId} unavailable (outage)` };
    return { ok: true, detail: `guild ${guildId}` };
  });

  // Scheduler: exists, not stopped, and able to report its timer count.
  checks.scheduler = probe(() => {
    if (!scheduler) return { ok: false, detail: 'scheduler not started' };
    if (typeof scheduler.pendingCount !== 'function') return { ok: false, detail: 'scheduler has no pendingCount()' };
    if (typeof scheduler.isAlive === 'function' && scheduler.isAlive() === false) {
      return { ok: false, detail: 'scheduler stopped' };
    }
    const pending = scheduler.pendingCount();
    if (!Number.isFinite(pending)) return { ok: false, detail: `pendingCount=${pending}` };
    return { ok: true, detail: `${pending} timer(s) armed` };
  });

  const failed = Object.entries(checks)
    .filter(([, v]) => !v.ok)
    .map(([k]) => k);
  const ok = failed.length === 0;

  const body = {
    ok,
    // Legacy top-level fields kept so an existing monitor/runbook keeps parsing.
    uptimeS: Math.max(0, Math.round((now - startedAt) / 1000)),
    user: client?.user?.tag ?? null,
    guilds: client?.guilds?.cache?.size ?? 0,
    store: store?.kind ?? 'none',
    timers: (() => {
      try {
        return scheduler?.pendingCount?.() ?? 0;
      } catch {
        return 0;
      }
    })(),
    commands: getCommands?.() ?? null,
    permissions: getPerms?.() ?? null,
    // The honest part: which checks failed and why.
    guildId: guildId ?? null,
    failed,
    checks: Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, v.ok])),
    details: Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, v.detail])),
  };

  return { ok, status: ok ? 200 : 503, body };
}

/**
 * Start the probe. Reads state through getters every request, because scheduler
 // and guildId are created after the server binds - capturing them by value was
 * how `timers` reported 0 on a live game.
 *
 * Listens on 0.0.0.0 inside the container network namespace; the port is never
 * published. Returns the http.Server (call .close() on shutdown).
 */
export function startHealthServer({
  port,
  client,
  store,
  getScheduler,
  getGuildId,
  getCommands,
  getPerms,
  log = console,
  startedAt = Date.now(),
} = {}) {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (!url.startsWith('/healthz') && url !== '/') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    let verdict;
    try {
      verdict = evaluateReadiness({
        client,
        store,
        scheduler: getScheduler?.(),
        guildId: getGuildId?.(),
        getCommands,
        getPerms,
        startedAt,
      });
    } catch (err) {
      // A bug in the probe must not look healthy.
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, failed: ['probe'], details: { probe: String(err?.message ?? err) } }));
      return;
    }
    res.writeHead(verdict.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(verdict.body));
  });
  server.on('error', (err) => log.error?.(`[health] ${err?.message ?? err}`));
  server.listen(port, '0.0.0.0');
  return server;
}
