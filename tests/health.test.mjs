// tests/health.test.mjs - /healthz readiness must reflect a usable bot.
//
// The old probe answered `ok: client.isReady()` in the body while the status code
// was `client.isReady() && store.kind === 'sqlite'`: with the memory fallback the
// body said ok:true next to a 503, and with a sqlite store it answered a flat 200
// for a bot with no guild cached or no scheduler at all. Each degraded mode below
// is one of those cases.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateReadiness, startHealthServer } from '../src/runtime/health.js';
import { createScheduler } from '../src/runtime/scheduler.js';

const GUILD_ID = '123456789012345678';

function readyState() {
  return {
    client: {
      isReady: () => true,
      user: { tag: 'werewolf#0001' },
      guilds: { cache: new Map([[GUILD_ID, { id: GUILD_ID, available: true }]]) },
    },
    store: { kind: 'sqlite', listTimers: () => [] },
    scheduler: { pendingCount: () => 2, isAlive: () => true },
    guildId: GUILD_ID,
  };
}

function verdict(state) {
  return evaluateReadiness(state);
}

describe('healthz readiness: fully ready', () => {
  it('every check passes and the status is 200', () => {
    const { ok, status, body } = verdict(readyState());
    assert.equal(ok, true);
    assert.equal(status, 200);
    assert.deepEqual(body.checks, { store: true, client: true, guild: true, scheduler: true });
    assert.deepEqual(body.failed, []);
    assert.equal(body.ok, true);
  });

  it('keeps the legacy top-level fields a monitor may parse', () => {
    const { body } = verdict(readyState());
    for (const key of ['ok', 'uptimeS', 'user', 'guilds', 'store', 'timers', 'commands', 'permissions']) {
      assert.ok(key in body, `missing legacy field ${key}`);
    }
    assert.equal(body.store, 'sqlite');
    assert.equal(body.timers, 2);
  });
});

describe('healthz readiness: degraded modes (each one used to look healthy)', () => {
  it('fails when the store is the in-memory fallback', () => {
    const state = readyState();
    state.store = { kind: 'memory', listTimers: () => [] };
    const { ok, status, body } = verdict(state);
    assert.equal(ok, false);
    assert.equal(status, 503);
    assert.equal(body.ok, false);
    assert.deepEqual(body.failed, ['store']);
    assert.match(body.details.store, /memory/);
  });

  it('fails when the store throws on a real read (locked or corrupt sqlite)', () => {
    const state = readyState();
    state.store = {
      kind: 'sqlite',
      listTimers: () => {
        throw new Error('database is locked');
      },
    };
    const { status, body } = verdict(state);
    assert.equal(status, 503);
    assert.deepEqual(body.failed, ['store']);
    assert.match(body.details.store, /database is locked/);
  });

  it('fails when the client is not ready', () => {
    const state = readyState();
    state.client.isReady = () => false;
    const { status, body } = verdict(state);
    assert.equal(status, 503);
    assert.deepEqual(body.failed, ['client']);
  });

  it('fails when GUILD_ID is set but the guild is not cached (bot was kicked)', () => {
    const state = readyState();
    state.client.guilds.cache = new Map();
    const { status, body } = verdict(state);
    assert.equal(status, 503);
    assert.deepEqual(body.failed, ['guild']);
    assert.match(body.details.guild, /not in cache/);
  });

  it('fails when no guild was resolved at all', () => {
    const state = readyState();
    state.guildId = null;
    const { status, body } = verdict(state);
    assert.equal(status, 503);
    assert.deepEqual(body.failed, ['guild']);
    assert.match(body.details.guild, /no GUILD_ID/);
  });

  it('fails when the guild is unavailable (Discord outage)', () => {
    const state = readyState();
    state.client.guilds.cache = new Map([[GUILD_ID, { id: GUILD_ID, available: false }]]);
    const { status, body } = verdict(state);
    assert.equal(status, 503);
    assert.deepEqual(body.failed, ['guild']);
    assert.match(body.details.guild, /unavailable/);
  });

  it('fails when the scheduler was never started (boot returned early)', () => {
    const state = readyState();
    state.scheduler = null;
    const { status, body } = verdict(state);
    assert.equal(status, 503);
    assert.deepEqual(body.failed, ['scheduler']);
  });

  it('fails when the scheduler has been stopped', () => {
    // Real scheduler, stopped: this is the shutdown/alive flag, not a stub.
    const scheduler = createScheduler({ manager: { gameIdFor: () => 'guild:1' }, store: { getTimer: () => null }, log: {} });
    assert.equal(scheduler.isAlive(), true, 'a fresh scheduler must report alive');
    scheduler.stopAll();
    assert.equal(scheduler.isAlive(), false, 'stopAll() must clear the liveness flag');
    const state = readyState();
    state.scheduler = scheduler;
    const { status, body } = verdict(state);
    assert.equal(status, 503);
    assert.deepEqual(body.failed, ['scheduler']);
    assert.match(body.details.scheduler, /stopped/);
  });

  it('reports every failed check at once, not just the first', () => {
    const { status, body } = verdict({ client: null, store: { kind: 'memory' }, scheduler: null, guildId: null });
    assert.equal(status, 503);
    assert.deepEqual([...body.failed].sort(), ['client', 'guild', 'scheduler', 'store']);
  });

  it('never lets the body and the status code disagree', () => {
    for (const state of [
      readyState(),
      { ...readyState(), scheduler: null },
      { ...readyState(), client: null },
      { ...readyState(), store: { kind: 'memory' } },
    ]) {
      const { ok, status, body } = verdict(state);
      assert.equal(ok, body.ok, 'ok field must match the returned verdict');
      assert.equal(status, ok ? 200 : 503, 'status must follow ok');
    }
  });
});

describe('healthz HTTP surface', () => {
  it('serves 503 with the failing checks and stays alive, then 200 once ready', async () => {
    // Getters are re-read per request: the old probe captured scheduler by value
    // before it existed, so `timers` was permanently 0 on a live game.
    let scheduler = null;
    let guildId = null;
    const server = startHealthServer({
      port: 0,
      client: readyState().client,
      store: readyState().store,
      getScheduler: () => scheduler,
      getGuildId: () => guildId,
      log: {},
    });
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/healthz`;

      const degraded = await fetch(url);
      const degradedBody = await degraded.json();
      assert.equal(degraded.status, 503);
      assert.equal(degradedBody.ok, false);
      assert.deepEqual([...degradedBody.failed].sort(), ['guild', 'scheduler']);

      // Process is alive and still answering: readiness failures never exit.
      const again = await fetch(url);
      assert.equal(again.status, 503);

      scheduler = { pendingCount: () => 1, isAlive: () => true };
      guildId = GUILD_ID;
      const healthy = await fetch(url);
      const healthyBody = await healthy.json();
      assert.equal(healthy.status, 200);
      assert.equal(healthyBody.ok, true);
      assert.equal(healthyBody.timers, 1, 'timers must come from the live scheduler, not a captured null');

      const other = await fetch(`http://127.0.0.1:${port}/nope`);
      assert.equal(other.status, 404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
