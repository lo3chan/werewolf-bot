// Persistence layer — Spec v2 §2.2 "Persistence & Crash Recovery".
//
// Phase timestamps, pending night actions, cooldowns, infection states and
// poll states MUST be persisted to storage so a restart can resume timers and
// resolve missed phase transitions gracefully.
//
// Tables:
//   games(id, phase, morningStartET, nightStartET, dawnLockoutMin, settingsJSON, createdAt)
//   players(gameId, userId, role, alive, silencedUntil)
//   actions(gameId, night, type, actorId, targetId, payloadJSON, locked)
//   timers(gameId, nextPhase, nextFireAtUTC)
//
// Backend: node:sqlite (stdlib DatabaseSync) in WAL mode when available;
// otherwise a pure-JS in-memory fallback with identical semantics so tests
// run anywhere. All SQL is parameterized (no string interpolation of values).

import { createRequire } from 'node:module';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS games(
     id TEXT PRIMARY KEY,
     phase TEXT NOT NULL DEFAULT 'lobby',
     morningStartET TEXT NOT NULL,
     nightStartET TEXT NOT NULL,
     dawnLockoutMin INTEGER NOT NULL DEFAULT 30,
     settingsJSON TEXT NOT NULL DEFAULT '{}',
     createdAt TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS players(
     gameId TEXT NOT NULL,
     userId TEXT NOT NULL,
     role TEXT,
     alive INTEGER NOT NULL DEFAULT 1,
     silencedUntil TEXT,
     PRIMARY KEY (gameId, userId)
   )`,
  // One pending row per (game, night, action type, actor): re-submitting the
  // same ability overwrites the pending choice (Spec §8.3 "Duplicate Commands").
  // `locked=1` freezes the row at the dawn lockout window (Spec §5.3).
  `CREATE TABLE IF NOT EXISTS actions(
     gameId TEXT NOT NULL,
     night INTEGER NOT NULL,
     type TEXT NOT NULL,
     actorId TEXT NOT NULL,
     targetId TEXT,
     payloadJSON TEXT NOT NULL DEFAULT '{}',
     locked INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (gameId, night, type, actorId)
   )`,
  `CREATE TABLE IF NOT EXISTS timers(
     gameId TEXT PRIMARY KEY,
     nextPhase TEXT NOT NULL,
     nextFireAtUTC TEXT NOT NULL
   )`,
];

function loadStdlib() {
  try {
    const require = createRequire(import.meta.url);
    return require('node:sqlite');
  } catch {
    return null;
  }
}

function rowToAction(r) {
  if (!r) return null;
  return {
    gameId: r.gameId,
    night: r.night,
    type: r.type,
    actorId: r.actorId,
    targetId: r.targetId,
    payload: JSON.parse(r.payloadJSON ?? '{}'),
    locked: r.locked === 1,
  };
}

// ---------------------------------------------------------------------------
// node:sqlite backend (stdlib DatabaseSync)
// ---------------------------------------------------------------------------
function createSqliteStore(Stdlib, path) {
  const db = new Stdlib.DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL'); // §2.2 crash recovery: durability on restart
  for (const ddl of SCHEMA) db.exec(ddl);

  const q = {
    insertGame: db.prepare(
      `INSERT INTO games(id, phase, morningStartET, nightStartET, dawnLockoutMin, settingsJSON, createdAt)
       VALUES (@id, @phase, @morningStartET, @nightStartET, @dawnLockoutMin, @settingsJSON, @createdAt)`,
    ),
    getGame: db.prepare(`SELECT * FROM games WHERE id = ?`),
    markPhase: db.prepare(`UPDATE games SET phase = ? WHERE id = ?`),
    updateSettings: db.prepare(`UPDATE games SET settingsJSON = ? WHERE id = ?`),
    addPlayer: db.prepare(
      `INSERT INTO players(gameId, userId, role, alive, silencedUntil)
       VALUES (?, ?, ?, 1, NULL) ON CONFLICT(gameId, userId) DO NOTHING`,
    ),
    removePlayer: db.prepare(`DELETE FROM players WHERE gameId = ? AND userId = ?`),
    setRole: db.prepare(`UPDATE players SET role = ? WHERE gameId = ? AND userId = ?`),
    setAlive: db.prepare(`UPDATE players SET alive = ? WHERE gameId = ? AND userId = ?`),
    setSilenced: db.prepare(`UPDATE players SET silencedUntil = ? WHERE gameId = ? AND userId = ?`),
    getPlayers: db.prepare(`SELECT * FROM players WHERE gameId = ? ORDER BY userId`),
    getAction: db.prepare(
      `SELECT * FROM actions WHERE gameId = ? AND night = ? AND type = ? AND actorId = ?`,
    ),
    upsertAction: db.prepare(
      `INSERT INTO actions(gameId, night, type, actorId, targetId, payloadJSON, locked)
       VALUES (@gameId, @night, @type, @actorId, @targetId, @payloadJSON, 0)
       ON CONFLICT(gameId, night, type, actorId) DO UPDATE
       SET targetId = excluded.targetId, payloadJSON = excluded.payloadJSON
       WHERE actions.locked = 0`,
    ),
    lockMaul: db.prepare(
      `UPDATE actions SET locked = 1
       WHERE gameId = ? AND night = ? AND type IN ('maul', 'infect') AND locked = 0`,
    ),
    pendingActions: db.prepare(
      `SELECT * FROM actions WHERE gameId = ? AND night = ? ORDER BY type, actorId`,
    ),
    clearNightActions: db.prepare(`DELETE FROM actions WHERE gameId = ? AND night = ?`),
    deleteActionsByActor: db.prepare(`DELETE FROM actions WHERE gameId = ? AND night = ? AND actorId = ?`),
    setTimer: db.prepare(
      `INSERT INTO timers(gameId, nextPhase, nextFireAtUTC) VALUES (?, ?, ?)
       ON CONFLICT(gameId) DO UPDATE SET nextPhase = excluded.nextPhase, nextFireAtUTC = excluded.nextFireAtUTC`,
    ),
    getTimer: db.prepare(`SELECT * FROM timers WHERE gameId = ?`),
    listTimers: db.prepare(`SELECT * FROM timers ORDER BY gameId`),
    clearTimer: db.prepare(`DELETE FROM timers WHERE gameId = ?`),
    clearPlayers: db.prepare(`DELETE FROM players WHERE gameId = ?`),
    clearAllActions: db.prepare(`DELETE FROM actions WHERE gameId = ?`),
    deleteGame: db.prepare(`DELETE FROM games WHERE id = ?`),
  };

  return {
    kind: 'sqlite',
    db,
    createGame({ id, phase = 'lobby', morningStartET, nightStartET, dawnLockoutMin = 30, settings = {} }) {
      if (!id || !morningStartET || !nightStartET) throw new Error('createGame: id, morningStartET, nightStartET required');
      q.insertGame.run({
        id, phase, morningStartET, nightStartET, dawnLockoutMin,
        settingsJSON: JSON.stringify(settings),
        createdAt: new Date().toISOString(),
      });
      return this.getGame(id);
    },
    getGame(id) {
      const r = q.getGame.get(id);
      if (!r) return null;
      return { ...r, settings: JSON.parse(r.settingsJSON ?? '{}') };
    },
    getRun(id) {
      return this.getGame(id)?.settings?.run ?? null;
    },
    markPhase(gameId, phase) {
      q.markPhase.run(phase, gameId);
      return this.getGame(gameId);
    },
    /**
     * Merge `patch` into the persisted game settings and return the new game.
     * Used by the runtime to persist resolver flags (§2.2 crash recovery) and
     * admin-configurable toggles without a dedicated column per flag.
     */
    updateSettings(gameId, patchObj = {}) {
      const game = this.getGame(gameId);
      if (!game) return null;
      const merged = { ...game.settings, ...patchObj };
      q.updateSettings.run(JSON.stringify(merged), gameId);
      return this.getGame(gameId);
    },
    addPlayer(gameId, userId, role = null) {
      q.addPlayer.run(gameId, userId, role);
      return this.getPlayers(gameId).find((p) => p.userId === userId) ?? null;
    },
    removePlayer(gameId, userId) {
      q.removePlayer.run(gameId, userId);
      return true;
    },
    setRole(gameId, userId, role) {
      q.setRole.run(role, gameId, userId);
      return this.getPlayers(gameId).find((p) => p.userId === userId) ?? null;
    },
    setAlive(gameId, userId, alive) {
      q.setAlive.run(alive ? 1 : 0, gameId, userId);
      return true;
    },
    setSilencedUntil(gameId, userId, isoUtc) {
      q.setSilenced.run(isoUtc, gameId, userId);
      return true;
    },
    getPlayers(gameId) {
      return q.getPlayers.all(gameId).map((r) => ({
        gameId: r.gameId, userId: r.userId, role: r.role,
        alive: r.alive === 1, silencedUntil: r.silencedUntil,
      }));
    },
    // §8.3 Duplicate Commands: second submission overwrites the pending choice
    // until phase lock; after lock the original stands and we report locked.
    submitAction(gameId, night, type, actorId, targetId = null, payload = {}) {
      const existing = q.getAction.get(gameId, night, type, actorId);
      if (existing && existing.locked === 1) {
        return { ok: false, reason: 'locked', action: rowToAction(existing) };
      }
      q.upsertAction.run({
        gameId, night, type, actorId, targetId,
        payloadJSON: JSON.stringify(payload ?? {}),
      });
      const saved = q.getAction.get(gameId, night, type, actorId);
      return { ok: true, overwritten: existing != null, action: rowToAction(saved) };
    },
    // §5.3 Dawn Lockout Window: freeze wolf maul / alpha infect votes so the
    // pack's final choice is stable through dawn resolution.
    lockMaulAtDawn(gameId, night) {
      const info = q.lockMaul.run(gameId, night);
      return { locked: Number(info.changes) };
    },
    /** §8.3: used to tell an overwrite from a fresh use (does it burn a charge?). */
    getAction(gameId, night, type, actorId) {
      const row = q.getAction.get(gameId, night, type, actorId);
      return row ? rowToAction(row) : null;
    },
    getPendingActions(gameId, night, { onlyUnlocked = false } = {}) {
      const rows = q.pendingActions.all(gameId, night).map(rowToAction);
      return onlyUnlocked ? rows.filter((a) => !a.locked) : rows;
    },
    /** §8.2: an instant kill must not leave the victim's night action pending. */
    deleteActionsByActor(gameId, night, actorId) {
      q.deleteActionsByActor.run(gameId, night, actorId);
    },

    clearNightActions(gameId, night) {
      q.clearNightActions.run(gameId, night);
      return true;
    },
    setTimer(gameId, nextPhase, nextFireAtUTC) {
      const iso = nextFireAtUTC instanceof Date ? nextFireAtUTC.toISOString() : nextFireAtUTC;
      q.setTimer.run(gameId, nextPhase, iso);
      return this.getTimer(gameId);
    },
    getTimer(gameId) {
      return q.getTimer.get(gameId) ?? null;
    },
    listTimers() {
      return q.listTimers.all();
    },
    clearTimer(gameId) {
      q.clearTimer.run(gameId);
      return true;
    },
    deleteGame(gameId) {
      // Cascading delete: player/action/timer rows left behind resurrected
      // corpses and stale night actions in the NEXT game in that guild (r3c S1/S3).
      q.clearPlayers.run(gameId);
      q.clearAllActions.run(gameId);
      q.clearTimer.run(gameId);
      q.deleteGame.run(gameId);
      return true;
    },
    close() {
      db.close();
    },
  };
}

// ---------------------------------------------------------------------------
// In-memory fallback backend (same method surface + semantics)
// ---------------------------------------------------------------------------
export function createMemoryStore() {
  const games = new Map();
  const players = new Map(); // gameId -> Map(userId -> player)
  const actions = new Map(); // `${gameId}\n${night}\n${type}\n${actorId}` -> action
  const timers = new Map();
  let closed = false;

  // Mirrors what a closed sqlite store does: the prepared statements are
  // finalized, so any use throws ERR_INVALID_STATE instead of quietly
  // answering from empty tables.
  const assertOpen = () => {
    if (!closed) return;
    const err = new Error('store: database is not open (the memory store was closed)');
    err.code = 'ERR_INVALID_STATE';
    throw err;
  };

  const actionKey = (gameId, night, type, actorId) => `${gameId}\n${night}\n${type}\n${actorId}`;
  const clone = (o) => JSON.parse(JSON.stringify(o));

  const api = {
    kind: 'memory',
    db: null,
    createGame({ id, phase = 'lobby', morningStartET, nightStartET, dawnLockoutMin = 30, settings = {} }) {
      if (!id || !morningStartET || !nightStartET) throw new Error('createGame: id, morningStartET, nightStartET required');
      if (games.has(id)) throw new Error(`createGame: game ${id} already exists`);
      const g = { id, phase, morningStartET, nightStartET, dawnLockoutMin, settingsJSON: JSON.stringify(settings), settings: clone(settings), createdAt: new Date().toISOString() };
      games.set(id, g);
      return clone(g);
    },
    getGame(id) {
      const g = games.get(id);
      return g ? clone(g) : null;
    },
    getRun(id) {
      return this.getGame(id)?.settings?.run ?? null;
    },
    markPhase(gameId, phase) {
      const g = games.get(gameId);
      if (!g) return null;
      g.phase = phase;
      return clone(g);
    },
    updateSettings(gameId, patchObj = {}) {
      const g = games.get(gameId);
      if (!g) return null;
      g.settings = { ...g.settings, ...patchObj };
      g.settingsJSON = JSON.stringify(g.settings);
      return clone(g);
    },
    addPlayer(gameId, userId, role = null) {
      if (!players.has(gameId)) players.set(gameId, new Map());
      const table = players.get(gameId);
      if (!table.has(userId)) table.set(userId, { gameId, userId, role, alive: true, silencedUntil: null });
      return clone(table.get(userId));
    },
    removePlayer(gameId, userId) {
      players.get(gameId)?.delete(userId);
      return true;
    },
    setRole(gameId, userId, role) {
      const p = players.get(gameId)?.get(userId);
      if (!p) return null;
      p.role = role;
      return clone(p);
    },
    setAlive(gameId, userId, alive) {
      const p = players.get(gameId)?.get(userId);
      if (p) p.alive = !!alive;
      return true;
    },
    setSilencedUntil(gameId, userId, isoUtc) {
      const p = players.get(gameId)?.get(userId);
      if (p) p.silencedUntil = isoUtc;
      return true;
    },
    getPlayers(gameId) {
      return [...(players.get(gameId)?.values() ?? [])].sort((a, b) => (a.userId < b.userId ? -1 : 1)).map(clone);
    },
    submitAction(gameId, night, type, actorId, targetId = null, payload = {}) {
      const k = actionKey(gameId, night, type, actorId);
      const existing = actions.get(k);
      if (existing && existing.locked) {
        return { ok: false, reason: 'locked', action: clone(existing) };
      }
      const row = { gameId, night, type, actorId, targetId, payload: clone(payload ?? {}), locked: false };
      actions.set(k, row);
      return { ok: true, overwritten: existing != null, action: clone(row) };
    },
    /** §8.2: an instant kill must not leave the victim's night action pending. */
    deleteActionsByActor(gameId, night, actorId) {
      for (const [k, a] of [...actions.entries()]) {
        if (a.gameId === gameId && a.night === night && a.actorId === actorId) actions.delete(k);
      }
      return true;
    },
    lockMaulAtDawn(gameId, night) {
      let locked = 0;
      for (const a of actions.values()) {
        if (a.gameId === gameId && a.night === night && (a.type === 'maul' || a.type === 'infect') && !a.locked) {
          a.locked = true;
          locked += 1;
        }
      }
      return { locked };
    },
    getAction(gameId, night, type, actorId) {
      const a = actions.get(actionKey(gameId, night, type, actorId));
      return a ? clone(a) : null;
    },
    getPendingActions(gameId, night, { onlyUnlocked = false } = {}) {
      const out = [];
      for (const a of actions.values()) {
        if (a.gameId === gameId && a.night === night && (!onlyUnlocked || !a.locked)) out.push(clone(a));
      }
      out.sort((x, y) => (x.type === y.type ? (x.actorId < y.actorId ? -1 : 1) : (x.type < y.type ? -1 : 1)));
      return out;
    },
    clearNightActions(gameId, night) {
      for (const k of [...actions.keys()]) {
        const a = actions.get(k);
        if (a.gameId === gameId && a.night === night) actions.delete(k);
      }
      return true;
    },
    setTimer(gameId, nextPhase, nextFireAtUTC) {
      const iso = nextFireAtUTC instanceof Date ? nextFireAtUTC.toISOString() : nextFireAtUTC;
      timers.set(gameId, { gameId, nextPhase, nextFireAtUTC: iso });
      return clone(timers.get(gameId));
    },
    getTimer(gameId) {
      const t = timers.get(gameId);
      return t ? clone(t) : null;
    },
    listTimers() {
      return [...timers.values()].sort((a, b) => (a.gameId < b.gameId ? -1 : 1)).map(clone);
    },
    clearTimer(gameId) {
      timers.delete(gameId);
      return true;
    },
    deleteGame(gameId) {
      // Mirrors the sqlite cascade: no player/action rows may survive the game.
      games.delete(gameId);
      players.delete(gameId);
      for (const k of [...actions.keys()]) if (k.startsWith(`${gameId}\n`)) actions.delete(k);
      timers.delete(gameId);
      return true;
    },
    close() {
      // Really release the maps: a no-op close leaked every game, player,
      // action and timer for the life of the process.
      if (closed) return;
      closed = true;
      games.clear();
      players.clear();
      actions.clear();
      timers.clear();
    },
  };

  for (const [name, value] of Object.entries(api)) {
    if (name === 'close' || typeof value !== 'function') continue;
    api[name] = (...args) => {
      assertOpen();
      return value.apply(api, args);
    };
  }
  return api;
}

/**
 * Open a game store. Uses node:sqlite (stdlib, WAL mode) when available;
 * otherwise falls back to an in-memory store with identical API.
 * Pass `:memory:` for tests.
 */
export function openDb(path = ':memory:') {
  const Stdlib = loadStdlib();
  if (Stdlib) {
    try {
      return createSqliteStore(Stdlib, path);
    } catch (err) {
      // stdlib present but store failed to open (e.g. bad path) — fall through.
      console.warn(`[store] node:sqlite open failed (${err?.message ?? err}); using in-memory fallback`);
    }
  } else {
    console.warn('[store] node:sqlite unavailable; using in-memory fallback');
  }
  return createMemoryStore();
}

export function createStore(path = ':memory:') {
  return openDb(path);
}
