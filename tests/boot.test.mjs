// tests/boot.test.mjs — boot-path proof (BOOT-R03).
// node:test only. NO network, NO token, NO login: constructing a discord.js
// Client performs no I/O until login(), and the no-token subprocess asserts
// the safe no-login exit path.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client, GatewayIntentBits, Partials } from 'discord.js';
import { createClient, COMMAND_NAMES } from '../src/index.js';

const EXPECTED_COMMANDS = [
  'game', 'phase', 'close', 'config', 'act', 'rumor', 'lastwords', 'help', 'myrole',
  'taunt',
];

describe('boot path (no login)', () => {
  it('createClient() constructs a real discord.js Client with spec intents + partials', () => {
    const client = createClient();
    assert.ok(client instanceof Client, 'expected a real discord.js Client');
    for (const bit of [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers, // mod-kill §8.3
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent, // rumor strip
    ]) {
      assert.ok(client.options.intents.has(bit), `missing intent bit ${bit}`);
    }
    const partials = client.options.partials ?? [];
    // discord.js normalizes partials to numeric enum values; compare numerically.
    assert.ok(partials.includes(Number(Partials.Channel)), 'missing Partials.Channel');
    assert.ok(partials.includes(Number(Partials.GuildMember)), 'missing Partials.GuildMember');
  });

  it('COMMAND_NAMES has exactly 10 unique entries; abilities are reached through bare /act (Predict and Forge are panel-only)', () => {
    assert.equal(COMMAND_NAMES.length, 10);
    assert.equal(new Set(COMMAND_NAMES).size, 10, 'duplicate command names');
    assert.ok(COMMAND_NAMES.includes('act'), 'act is the ability entry point');
    assert.ok(COMMAND_NAMES.includes('taunt'), '/taunt is the Monster Hunter den command');
    assert.ok(!COMMAND_NAMES.includes('predict'), 'Predict is an /act panel ability, not a slash command');
    assert.ok(!COMMAND_NAMES.includes('forge'), 'Forge is an /act panel modal, not a slash command');
    assert.deepEqual([...COMMAND_NAMES].sort(), [...EXPECTED_COMMANDS].sort());
  });

  it('no-token boot exits 1 and mentions DISCORD_TOKEN (loud, no-login path)', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const entry = path.join(here, '..', 'src', 'index.js');
    const env = { ...process.env };
    delete env.DISCORD_TOKEN;
    const { code, stdout, stderr } = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [entry],
        { env, timeout: 15000 },
        (err, stdout, stderr) => {
          if (err && typeof err.code !== 'number') return reject(err);
          resolve({ code: err && typeof err.code === 'number' ? err.code : 0, stdout, stderr });
        },
      );
    });
    // Exit 1, not 0: under `restart: unless-stopped` a zero exit is an invisible
    // crash loop that never trips the healthcheck.
    assert.equal(code, 1, `expected exit 1, got ${code}; stderr: ${stderr}`);
    assert.ok(
      (stdout + stderr).includes('DISCORD_TOKEN'),
      `expected DISCORD_TOKEN mention in output; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`,
    );
  });
});
