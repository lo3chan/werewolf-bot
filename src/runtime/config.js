// src/runtime/config.js - boot configuration, validated loudly.
//
// Every value the bot cannot run without is checked here, before the store is
// opened and before login, so a bad container env fails with one line that names
// the variable instead of a discord.js stack trace or a silently degraded bot.
//
// Rules:
//   - no default may be silently usable when it starts a bot that cannot work
//     (an empty Discord token, HEALTH_PORT=0 which binds a random port the
//     healthcheck never reaches, a GUILD_ID that is not a snowflake and so can
//     never be fetched);
//   - DATA_DIR has no implicit fallback in the container: if it is set, it must
//     be an absolute path, because a relative one resolves against the image
//     WORKDIR and the sqlite file quietly lands outside the named volume.

import path from 'node:path';

/** Configuration failure: message is the whole user-facing explanation. */
export class ConfigError extends Error {
  constructor(variable, message) {
    super(`${variable} ${message}`);
    this.name = 'ConfigError';
    this.variable = variable;
  }
}

// Values that are obviously still the template. A token that logs in as nobody
// is a worse failure than no token: it crash-loops with 401 instead of saying why.
const PLACEHOLDER_VALUES = new Set([
  'changeme',
  'change-me',
  'change_me',
  'your-token-here',
  'your_token_here',
  'yourtokenhere',
  'your-token',
  'your-bot-token',
  'bot-token-here',
  'token-here',
  'placeholder',
  'todo',
  'xxx',
  'dummy',
  '<token>',
  '<bot-token>',
  'paste-token-here',
]);

const SNOWFLAKE = /^\d{17,20}$/;

/**
 * Read and validate the boot configuration.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd used only to resolve a local (non-container) DATA_DIR
 * @throws {ConfigError} naming the offending variable
 */
export function readConfig(env = process.env, cwd = process.cwd()) {
  // --- DISCORD_TOKEN: required, no usable default, template values rejected.
  const rawToken = env.DISCORD_TOKEN ?? '';
  const token = rawToken.trim();
  if (!token) {
    throw new ConfigError(
      'DISCORD_TOKEN',
      'not set - the bot cannot log in. Set it in the deployment environment ' +
        'or in .env; see .env.example.',
    );
  }
  if (PLACEHOLDER_VALUES.has(token.toLowerCase())) {
    throw new ConfigError(
      'DISCORD_TOKEN',
      `is the placeholder value "${token}" - paste the real bot token from ` +
        'https://discord.com/developers/applications -> Bot -> Reset Token.',
    );
  }
  if (/\s/.test(token)) {
    throw new ConfigError('DISCORD_TOKEN', 'contains whitespace - it was probably quoted or wrapped when pasted.');
  }

  // --- GUILD_ID: optional, but when present it must be a real snowflake, else
  // guilds.fetch() throws UnknownGuild and command registration silently skips.
  const rawGuild = (env.GUILD_ID ?? '').trim();
  if (rawGuild && !SNOWFLAKE.test(rawGuild)) {
    throw new ConfigError(
      'GUILD_ID',
      `is "${rawGuild}", which is not a Discord snowflake (17-20 digits). ` +
        'Copy it with Developer Mode -> right-click the server -> Copy Server ID, or leave it empty.',
    );
  }

  // --- HEALTH_PORT: the container healthcheck curls this exact port, so 0
  // (ephemeral) or a non-numeric value produces a permanently unhealthy bot.
  const rawPort = env.HEALTH_PORT ?? '8080';
  const healthPort = Number(rawPort);
  if (!Number.isInteger(healthPort) || healthPort < 1 || healthPort > 65535) {
    throw new ConfigError(
      'HEALTH_PORT',
      `is "${rawPort}", which is not a TCP port (1-65535). The container healthcheck ` +
        'curls this port; leave it unset for 8080.',
    );
  }

  // --- DATA_DIR: where the sqlite store lives. In the container it must be the
  // mounted volume path; a relative value would write outside /data.
  const rawDataDir = (env.DATA_DIR ?? '').trim();
  if (rawDataDir && !path.isAbsolute(rawDataDir)) {
    throw new ConfigError(
      'DATA_DIR',
      `is "${rawDataDir}", which is relative. Use an absolute path - inside the ` +
        'container the named volume is mounted at /data.',
    );
  }
  const dataDir = rawDataDir || path.resolve(cwd, 'data');
  const dbPath = (env.DB_PATH ?? '').trim() || path.join(dataDir, 'werewolf.sqlite');

  // --- GEMINI_API_KEY: genuinely optional (Tier-5 static narrator), but a
  // template value must not look like a configured narrator.
  const rawKey = (env.GEMINI_API_KEY ?? '').trim();
  if (rawKey && PLACEHOLDER_VALUES.has(rawKey.toLowerCase())) {
    throw new ConfigError(
      'GEMINI_API_KEY',
      `is the placeholder value "${rawKey}" - either set a real key or leave it empty ` +
        'to use the static Tier-5 narrator.',
    );
  }

  // --- WW_TEST_MODE: opt-in only. Fills the lobby with inert phantom players
  // so one human can exercise a full cycle; never enabled by a default.
  const testMode = /^(1|true|yes|on)$/i.test(String(env.WW_TEST_MODE ?? '').trim());

  return {
    testMode,
    token,
    guildId: rawGuild || null,
    geminiKey: rawKey || null,
    dataDir,
    dbPath,
    healthPort,
    tz: (env.TZ ?? '').trim() || 'America/New_York',
  };
}
