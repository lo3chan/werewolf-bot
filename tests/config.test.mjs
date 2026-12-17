// tests/config.test.mjs - boot configuration must fail loudly and by name.
//
// Before this, an empty DISCORD_TOKEN was the only fatal case; HEALTH_PORT=0
// bound an ephemeral port the healthcheck never reaches, a non-snowflake
// GUILD_ID made command registration silently skip, and a relative DATA_DIR put
// the sqlite file outside the mounted volume. Each is a bot that starts and
// cannot work.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readConfig, ConfigError } from '../src/runtime/config.js';

const TOKEN = 'MTAxMDAxMDAxMDAxMDAx.ABCDEF.abcdefghijklmnopqrstuvwx';
const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');

function baseEnv(extra = {}) {
  return { DISCORD_TOKEN: TOKEN, ...extra };
}

/** Rejects with a ConfigError naming `variable`. */
function assertConfigError(env, variable) {
  try {
    readConfig(env, '/srv/werewolf-bot');
    assert.fail(`expected a ConfigError naming ${variable}`);
  } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${err?.name}: ${err?.message}`);
    assert.equal(err.variable, variable);
    assert.ok(err.message.includes(variable), `message must name ${variable}: ${err.message}`);
    return err;
  }
  return null;
}

function runBoot(env) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [ENTRY], { env, timeout: 15000 }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') return reject(err);
      resolve({ code: err && typeof err.code === 'number' ? err.code : 0, stdout, stderr });
    });
  });
}

describe('readConfig: valid environments', () => {
  it('accepts a token and applies the documented defaults', () => {
    const cfg = readConfig(baseEnv(), '/srv/werewolf-bot');
    assert.equal(cfg.token, TOKEN);
    assert.equal(cfg.guildId, null);
    assert.equal(cfg.geminiKey, null);
    assert.equal(cfg.healthPort, 8080);
    assert.equal(cfg.dataDir, path.resolve('/srv/werewolf-bot', 'data'));
    assert.equal(cfg.dbPath, path.join(cfg.dataDir, 'werewolf.sqlite'));
  });

  it('accepts a snowflake GUILD_ID and an absolute DATA_DIR', () => {
    const cfg = readConfig(baseEnv({ GUILD_ID: '123456789012345678', DATA_DIR: '/data', HEALTH_PORT: '9090' }), '/tmp');
    assert.equal(cfg.guildId, '123456789012345678');
    assert.equal(cfg.dataDir, '/data');
    assert.equal(cfg.healthPort, 9090);
  });
});

describe('readConfig: no placeholder or invalid value is silently usable', () => {
  it('rejects a missing DISCORD_TOKEN', () => {
    const err = assertConfigError({}, 'DISCORD_TOKEN');
    assert.match(err.message, /not set/);
  });

  it('rejects a whitespace-only DISCORD_TOKEN', () => {
    assertConfigError({ DISCORD_TOKEN: '   ' }, 'DISCORD_TOKEN');
  });

  it('rejects a template DISCORD_TOKEN instead of crash-looping on 401', () => {
    const err = assertConfigError({ DISCORD_TOKEN: 'changeme' }, 'DISCORD_TOKEN');
    assert.match(err.message, /placeholder/);
  });

  it('rejects a token with embedded whitespace (quoted/wrapped paste)', () => {
    assertConfigError({ DISCORD_TOKEN: `${TOKEN} extra` }, 'DISCORD_TOKEN');
  });

  it('rejects HEALTH_PORT=0, which would bind a port the healthcheck never reaches', () => {
    const err = assertConfigError(baseEnv({ HEALTH_PORT: '0' }), 'HEALTH_PORT');
    assert.match(err.message, /1-65535/);
  });

  it('rejects a non-numeric HEALTH_PORT', () => {
    assertConfigError(baseEnv({ HEALTH_PORT: 'http' }), 'HEALTH_PORT');
  });

  it('rejects an out-of-range HEALTH_PORT', () => {
    assertConfigError(baseEnv({ HEALTH_PORT: '70000' }), 'HEALTH_PORT');
  });

  it('rejects a GUILD_ID that is not a snowflake (fetch would throw UnknownGuild)', () => {
    const err = assertConfigError(baseEnv({ GUILD_ID: 'my-server' }), 'GUILD_ID');
    assert.match(err.message, /snowflake/);
  });

  it('rejects a relative DATA_DIR (the sqlite file would leave the volume)', () => {
    const err = assertConfigError(baseEnv({ DATA_DIR: 'data' }), 'DATA_DIR');
    assert.match(err.message, /absolute/);
  });

  it('rejects a placeholder GEMINI_API_KEY instead of pretending a narrator exists', () => {
    assertConfigError(baseEnv({ GEMINI_API_KEY: 'your-token-here' }), 'GEMINI_API_KEY');
  });
});

describe('boot: invalid env exits 1 naming the variable (no login attempt)', () => {
  it('exits 1 and names HEALTH_PORT', async () => {
    const { code, stdout, stderr } = await runBoot(baseEnv({ HEALTH_PORT: '0' }));
    assert.equal(code, 1, `expected exit 1; stderr=${stderr}`);
    assert.match(stdout + stderr, /HEALTH_PORT/);
    assert.doesNotMatch(stdout + stderr, /logged in/, 'must fail before login');
  });

  it('exits 1 and names GUILD_ID', async () => {
    const { code, stdout, stderr } = await runBoot(baseEnv({ GUILD_ID: 'not-a-guild' }));
    assert.equal(code, 1, `expected exit 1; stderr=${stderr}`);
    assert.match(stdout + stderr, /GUILD_ID/);
  });

  it('exits 1 and names DATA_DIR when the directory cannot be created', async () => {
    const { code, stdout, stderr } = await runBoot(baseEnv({ DATA_DIR: '/dev/null/data' }));
    assert.equal(code, 1, `expected exit 1; stderr=${stderr}`);
    assert.match(stdout + stderr, /DATA_DIR/);
  });

  it('exits 1 and names DISCORD_TOKEN when it is the template value', async () => {
    const { code, stdout, stderr } = await runBoot({ DISCORD_TOKEN: 'your-token-here' });
    assert.equal(code, 1, `expected exit 1; stderr=${stderr}`);
    assert.match(stdout + stderr, /DISCORD_TOKEN/);
  });
});
