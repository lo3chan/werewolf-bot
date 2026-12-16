// tests/ops.test.mjs - deployment artifacts must not claim more than they do.
//
// Covers deployment packaging guarantees:
//   1. docker-compose.prod.yml requires an immutable WW_TAG and never falls
//      back to the mutable `latest` tag;
//   2. DEPLOY.md instructions are followable and agree with the code;
//   3. .env.example states which values are required so a copied template
//      cannot start a bot that is unable to log in.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readConfig, ConfigError } from '../src/runtime/config.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const COMPOSE_PROD = read('docker-compose.prod.yml');
const COMPOSE_LOCAL = read('docker-compose.yml');
const DEPLOY = read('DEPLOY.md');
const ENV_EXAMPLE = read('.env.example');
const DOCKERFILE = read('Dockerfile');

/**
 * Minimal compose-spec interpolation for the forms this repo uses.
 * `${VAR:?error}` is required: unset or empty throws with `error`
 * (https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/).
 */
function interpolate(template, env) {
  return template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?\?([^}]*))?\}/g, (match, name, error) => {
    const value = env[name];
    if (error !== undefined) {
      if (value === undefined || value === '') throw new Error(error || `${name} is required`);
      return value;
    }
    return value ?? '';
  });
}

const IMAGE_LINE = COMPOSE_PROD.split('\n').find((l) => /^\s*image:/.test(l)) ?? '';
const IMAGE_VALUE = IMAGE_LINE.replace(/^\s*image:\s*/, '').replace(/^"|"$/g, '');

describe('docker-compose.prod.yml: WW_TAG is required, no latest fallback', () => {
  it('does not fall back to a mutable tag', () => {
    assert.ok(IMAGE_LINE, 'no image line found in the production compose file');
    assert.doesNotMatch(COMPOSE_PROD, /\$\{WW_TAG:-/, 'WW_TAG must not have a `:-` default');
    assert.doesNotMatch(COMPOSE_PROD, /werewolf-bot:latest/, 'the compose file must not name the mutable latest tag');
  });

  it('uses required-variable interpolation and says what to set', () => {
    assert.match(IMAGE_VALUE, /\$\{WW_TAG:\?[^}]*\}/, 'expected `${WW_TAG:?message}`');
    assert.match(IMAGE_VALUE, /sha-<commit>/, 'the error message must say which tag is expected');
  });

  it('refuses to render when WW_TAG is unset (compose interpolation rule)', () => {
    assert.throws(
      () => interpolate(IMAGE_VALUE, {}),
      (err) => {
        assert.match(err.message, /WW_TAG/);
        assert.match(err.message, /latest tag is refused/);
        return true;
      },
    );
  });

  it('refuses an empty WW_TAG (a blank env var is the same as unset)', () => {
    assert.throws(() => interpolate(IMAGE_VALUE, { WW_TAG: '' }), /WW_TAG/);
  });

  it('renders the pinned image when WW_TAG is set', () => {
    assert.equal(interpolate(IMAGE_VALUE, { WW_TAG: 'sha-abc1234' }), 'werewolf-bot:sha-abc1234');
  });

  it('keeps the three secrets as plain passthroughs so compose does not silently die on them', () => {
    for (const name of ['DISCORD_TOKEN', 'GEMINI_API_KEY', 'GUILD_ID']) {
      assert.ok(COMPOSE_PROD.includes(`"\${${name}}"`), `${name} must stay a pass-through`);
    }
  });
});

describe('healthcheck wiring', () => {
  it('probes /healthz and fails the container on a non-200', () => {
    for (const [file, src] of [['production compose', COMPOSE_PROD], ['Dockerfile', DOCKERFILE]]) {
      assert.match(src, /\/healthz/, `${file} must probe /healthz`);
      assert.match(src, /r\.ok\?0:1/, `${file} must exit non-zero on a non-200`);
    }
  });

  it('allows the readiness probe time to go green after boot', () => {
    const startPeriod = (src) => Number((src.match(/start[-_]period["':\s=]+(\d+)s/i) ?? [])[1] ?? 0);
    assert.ok(startPeriod(COMPOSE_PROD) >= 40, 'production compose start_period must cover login + registration');
    assert.ok(startPeriod(DOCKERFILE) >= 40, 'Dockerfile start-period must cover login + registration');
  });
});

describe('DEPLOY.md: every instruction is followable literally', () => {
  it('stays generic and does not reference private hosts, APIs or paths', () => {
    assert.doesNotMatch(DEPLOY, /X-API-Key|\/api\/stacks|endpoints\/\d+\/docker/i, 'must not reference private host APIs');
    assert.doesNotMatch(DEPLOY, /\/opt\/data|\/data\/compose|\/home\//, 'must not reference local absolute paths');
    assert.doesNotMatch(DEPLOY, /\b100\.\d+\.\d+\.\d+\b/, 'must not reference private overlay network addresses');
    assert.doesNotMatch(DEPLOY, /https:\/\/[a-z0-9-]+:9443/i, 'must not reference private dashboard URLs');
  });

  it('documents the build and Compose commands', () => {
    assert.match(DEPLOY, /docker build -t/, 'must show how to build the image');
    assert.match(DEPLOY, /docker compose up -d/, 'must show how to start the local stack');
    assert.match(DEPLOY, /docker compose -f docker-compose\.prod\.yml up -d/, 'must show how to start the pinned production stack');
  });

  it('documents the required environment variables', () => {
    for (const name of ['DISCORD_TOKEN', 'GEMINI_API_KEY', 'GUILD_ID', 'WW_TAG']) {
      assert.ok(DEPLOY.includes(name), `must document ${name}`);
    }
  });

  it('captures the previous image tag and has a rollback section', () => {
    assert.match(DEPLOY, /^## Rollback$/m, 'missing a Rollback section');
    const rollback = DEPLOY.slice(DEPLOY.indexOf('## Rollback'));
    assert.match(rollback, /PREV=sha-</, 'rollback must pin the previous sha tag');
    assert.match(rollback, /docker compose -f docker-compose\.prod\.yml down/, 'rollback must recreate the service with the previous tag');
  });

  it('does not claim a verify count or boot exit code the repo does not have', () => {
    assert.doesNotMatch(DEPLOY, /verify\s+#\s+45 /, 'the stale "45 checks" count must be gone');
    assert.match(DEPLOY, /no DISCORD_TOKEN -> exits 1/, 'boot exits 1 without a token');
    assert.ok(read('scripts/verify.mjs').includes('checks passed'), 'sanity: verify.mjs reports a check total');
  });

  it('describes /healthz as readiness with the four checks', () => {
    for (const check of ['store', 'client', 'guild', 'scheduler']) {
      assert.ok(new RegExp(`\`${check}\``).test(DEPLOY), `readiness doc must name the ${check} check`);
    }
    assert.match(DEPLOY, /503/);
  });
});

describe('.env.example: no placeholder is silently usable', () => {
  const pairs = ENV_EXAMPLE.split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => l.split('=').map((s) => s.trim()));

  it('declares the required variables with empty values, not fake ones', () => {
    const map = Object.fromEntries(pairs);
    assert.equal(map.DISCORD_TOKEN, '', 'DISCORD_TOKEN must be empty, not a fake token');
    assert.equal(map.GUILD_ID, '');
    assert.equal(map.GEMINI_API_KEY, '');
    assert.doesNotMatch(ENV_EXAMPLE, /DISCORD_TOKEN=\S/, 'no value may be shipped for the token');
  });

  it('documents which values are required and what a missing one does', () => {
    assert.match(ENV_EXAMPLE, /REQUIRED/, 'must mark required values');
    assert.match(ENV_EXAMPLE, /exit 1/, 'must say that boot exits 1 on a bad value');
  });

  it('a verbatim copy cannot boot: readConfig rejects it by name', () => {
    const env = Object.fromEntries(pairs);
    try {
      readConfig(env, ROOT);
      assert.fail('copying .env.example verbatim must not produce a runnable config');
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      assert.equal(err.variable, 'DISCORD_TOKEN');
    }
  });

  it('and the same file boots once the token is filled in', () => {
    const env = Object.fromEntries(pairs);
    env.DISCORD_TOKEN = 'unit-test-dummy-token';
    const cfg = readConfig(env, ROOT);
    assert.equal(cfg.healthPort, 8080);
    assert.equal(cfg.dataDir, '/data');
  });

  it('never carries a template token value that would pass validation', () => {
    for (const [, value] of pairs) {
      assert.doesNotMatch(value, /your-token|changeme|placeholder|xxx/i, 'no template value may be silently usable');
    }
  });
});
