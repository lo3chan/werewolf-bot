// Discord Werewolf Bot — entry point (integration surface; workstream modules own logic)
// Spec v2 §2 lifecycle, §7 narrator wiring. discord.js v14.16.3.
// Permission pattern (verified 2026-12-15 via discord.js docs):
//   guild.channels.create({ name, type: ChannelType.GuildText,
//     permissionOverwrites: [{ id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
//                            { id: userId, allow: [ViewChannel, SendMessages] }] })
// Admin bypass: Administrator ignores overwrites → lobby warning (§1.2).
//
// RUNTIME: as of the deployment pass this file is a real boot path, not just a
// client factory. src/runtime/ owns the execution layer (state machine,
// adapter, router, timers); this file wires them, registers the slash
// commands, recovers persisted timers after a restart (§2.2) and exposes an
// HTTP health probe for the container.

import fs from 'node:fs';
import path from 'node:path';
import { Client, GatewayIntentBits, Partials, PermissionFlagsBits } from 'discord.js';

import { openDb } from './store/db.js';
import { buildCommands } from './runtime/commands.js';
import { createDiscordAdapter } from './runtime/discordAdapter.js';
import { GameManager } from './runtime/game.js';
import { createRouter } from './runtime/router.js';
import { createScheduler } from './runtime/scheduler.js';
import { COMMAND_ACCESS, guildPermissionPayload, playerCommandNames } from './runtime/access.js';
import { readConfig, ConfigError } from './runtime/config.js';
import { startHealthServer } from './runtime/health.js';

export function createClient() {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers, // guildMemberRemove mod-kill §8.3
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent, // rumor ping strip needs raw text
    ],
    partials: [Partials.Channel, Partials.GuildMember],
  });
  return client;
}

// Wiring map (each module owned by one workstream):
//   WS-ENGINE    src/engine/{roles,resolver,wincheck,autobalance}.js  §4, §5.2, §8.1, §3.2
//   WS-DISCORD   src/discord/{secrecy,permissions,polls,interactions}.js §1, §5.1
//   WS-SCHED     src/scheduler/{phases,lifecycle}.js + src/store/db.js §2
//   WS-AI/SOCIAL src/ai/narrator.js §7 + src/social/{rumor,lastwords,help,config}.js §6, §3.1
//   RUNTIME      src/runtime/{game,router,discordAdapter,scheduler,commands}.js  (execution layer)
//
// Slash command surface (to register via REST):
export const COMMAND_NAMES = [
  'phase',       // /phase day|night - admin forced transition (extension, not spec v2)
  'close',       // /close - admin: remove leftover #village-square after intermission (extension)
  'game',        // /game create|start|cancel  §2.1 (admin-only create/cancel)
  'act',         // /act ability:<name> - role-filtered ability command §4.1–4.3
  'rumor',       // §6
  'lastwords',   // §6
  'help',        // §6 compendium + autocomplete
  'myrole',      // §1.3 ephemeral role check
  'config',      // /config gemini-key §7.1
  'taunt',       // Monster Hunter taunt to the wolf den
  'predict',     // Monster Hunter predicts the pack maul target
];

const SECRETS_FILE = 'secrets.json';

/** Narrator key: env wins; /config can persist a fallback for this deployment. */
function readPersistedKey(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, SECRETS_FILE), 'utf8')).geminiKey ?? null;
  } catch {
    return null;
  }
}

function persistKey(dataDir, key) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, SECRETS_FILE), JSON.stringify({ geminiKey: key }), { mode: 0o600 });
}

async function main() {
  // Config first, before any I/O: an empty token, HEALTH_PORT=0 or a non-snowflake
  // GUILD_ID starts a bot that cannot work, so each one is fatal and named.
  // Exit non-zero: exit 0 under `restart: unless-stopped` is an invisible crash
  // loop that never trips the healthcheck (it only binds after ready).
  let cfg;
  try {
    cfg = readConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`[boot] fatal: ${err.message} (engine/scheduler tests still run via npm test).`);
      process.exit(1);
    }
    throw err;
  }
  const token = cfg.token;

  // `node:sqlite` is unflagged from Node 23.4; below that the store silently
  // degrades to memory. Fail at boot instead of losing a game mid-night.
  const [nMajor, nMinor] = process.versions.node.split('.').map(Number);
  if (nMajor < 23 || (nMajor === 23 && nMinor < 4)) {
    console.error(`[boot] fatal: Node >=23.4 required for node:sqlite (running ${process.versions.node}).`);
    process.exit(1);
  }

  // DATA_DIR is the mounted volume in the container: if it is not writable the
  // sqlite file would land somewhere that dies with the container, so say which
  // variable is at fault instead of surfacing a raw EACCES from mkdir.
  try {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.accessSync(cfg.dataDir, fs.constants.W_OK);
  } catch (err) {
    console.error(`[boot] fatal: DATA_DIR "${cfg.dataDir}" is not writable (${err?.code ?? err?.message ?? err}). Mount a writable volume there.`);
    process.exit(1);
  }
  const store = openDb(cfg.dbPath);
  console.log(`[boot] store=${store.kind} path=${store.kind === 'sqlite' ? cfg.dbPath : ':memory:'}`);
  if (store.kind !== 'sqlite') {
    // A silent fallback means every game is lost on the next container replace,
    // while /healthz still says 200. That must be a loud, fatal failure.
    console.error(`[boot] fatal: sqlite store unavailable at ${cfg.dbPath} - refusing to run on memory.`);
    process.exit(1);
  }

  const client = createClient();
  const pendingGuilds = new Set();
  if (cfg.guildId) pendingGuilds.add(cfg.guildId);

  const manager = new GameManager({ store, log: console, testMode: cfg.testMode }); // io attached on clientReady
  if (cfg.testMode) console.warn('[boot] WW_TEST_MODE=1 - solo games are filled with inert phantom players.');
  let scheduler = null;
  // Resolved in onReady; the probe reads it through a getter so /healthz can say
  // "no guild" instead of a stale null while boot is still in progress.
  let activeGuildId = null;
  let health = null;
  let permissions = null;
  let routerRef = null;
  let routerAttached = false;
  let commandCount = null;

  client.once('clientReady', async () => {
    // discord.js does not await listeners: an unhandled rejection here exits the
    // process (Node 24 default) after login, so everything is wrapped.
    try {
      await onReady();
    } catch (err) {
      console.error(`[boot] ready handler failed: ${err?.stack ?? err}`);
    }
  });

  async function onReady() {
    console.log(`[boot] logged in as ${client.user.tag} (${client.guilds.cache.size} guild(s))`);
    // Bind the probe FIRST: an early return (no guild) or a throw later must not
    // leave the container permanently unhealthy-but-never-restarted (r4 audit).
    if (!health) {
      health = startHealthServer({
        port: cfg.healthPort,
        client,
        store,
        getScheduler: () => scheduler,
        getGuildId: () => activeGuildId,
        getPerms: () => permissions,
        getCommands: () => commandCount,
        log: console,
      });
      console.log(`[boot] health probe on :${cfg.healthPort}/healthz (early; 503 until store + client + guild + scheduler are ready)`);
    }

    const guildId = cfg.guildId ?? client.guilds.cache.first()?.id;
    activeGuildId = guildId ?? null;
    if (!guildId) {
      console.error('[boot] the bot is in no guild — invite it with the bot scope first.');
      return;
    }
    const io = createDiscordAdapter({ client, guildId, log: console });
    // Replay anything the bot tried to say before login; buffered calls settle
    // with the real adapter's results.
    await manager.attachIo(io);
    manager._lastGame = null;
    // Attach the interaction handler as early as possible: everything below can
    // throw, and a bot that is online but deaf is worse than one that is down.
    if (!routerAttached) {
      routerAttached = true;
      client.on('interactionCreate', (i) => (routerRef?.handle?.(i) ?? Promise.resolve()).catch?.(() => {}));
    }

    // §7.1 narrator: key from env, else the value /config persisted.
    manager.apiKey = cfg.geminiKey || readPersistedKey(cfg.dataDir);

    scheduler = createScheduler({ manager, store, log: console });
    manager.onSchedule = (g) => scheduler.armGame(g);

    const router = createRouter({
      manager,
      io,
      log: console,
      fallbackGuildId: guildId,
      onConfig: async (key) => {
        manager.apiKey = key;
        persistKey(cfg.dataDir, key);
      },
    });

    // Live NOW, before command registration: the registration block does several
    // round trips per command, and anything arriving in that window used to be
    // dropped unacknowledged ("The application did not respond") because
    // routerRef was still null (r3 audit item 6).
    routerRef = router;

    const commands = buildCommands();
    // Guild-scoped when GUILD_ID is set: instant propagation, and the 9-command
    // surface never leaks into unrelated servers. Global only as the fallback.
    if (!cfg.guildId) {
      try {
        await client.application.commands.set(commands);
        commandCount = commands.length;
        console.log(`[boot] registered ${commands.length} global commands`);
      } catch (err) {
        console.error(`[boot] global command registration failed: ${err?.message ?? err}`);
      }
    }
    if (cfg.guildId) {
      try {
        const guild = await client.guilds.fetch(cfg.guildId);
        await guild.commands.set(commands);
        commandCount = commands.length;
        console.log(`[boot] registered ${commands.length} commands in guild ${cfg.guildId}`);
        // Global copies carry dm_permission for player commands, so /myrole,
        // /help, /act, /rumor and /lastwords also work from DMs. Guild-scoped
        // copies still win inside the server for instant propagation.
        try {
          await client.application.commands.set(commands);
          console.log(`[boot] registered ${commands.length} global commands for DMs`);
        } catch (err) {
          console.warn(`[boot] global DM command registration failed: ${err?.message ?? err}`);
        }

        // Discord visibility layer, two halves:
        //   - admin commands: default_member_permissions=ManageGuild, applied at
        //     registration (a bot token CAN do this).
        //   - player commands: per-role command permissions, which Discord only
        //     accepts from an OAuth2 bearer token with
        //     applications.commands.permissions.update. A bot token is refused
        //     ("requires an OAuth2 bearer token"), so this half is applied only
        //     when DISCORD_OAUTH_TOKEN is supplied; otherwise it is a one-time
        //     manual step in Server Settings -> Integrations -> Werewolf.
        // Authorization itself never depends on this: GameManager.submit and
        // the router refuse by role/membership regardless of who can see what.
        const playerRoleId = await io.ensurePlayerRole().catch(() => null);
        const adminCount = commands.filter(
          (c) => typeof c.toJSON === 'function' && c.toJSON().default_member_permissions,
        ).length;

        if (process.env.DISCORD_OAUTH_TOKEN) {
          const locked = new Set(playerCommandNames());
          const registered = [
            ...(await guild.commands.fetch()).values(),
            ...(await guild.client.application.commands.fetch()).values(),
          ];
          let scoped = 0;
          for (const cmd of registered) {
            if (!locked.has(cmd.name) && COMMAND_ACCESS[cmd.name] !== 'player') continue;
            try {
              await cmd.permissions.set({
                guild,
                permissions: guildPermissionPayload(playerRoleId).permissions,
              });
              scoped += 1;
            } catch (err) {
              console.warn(`[boot] permission scope failed for /${cmd.name}: ${err?.message ?? err}`);
            }
          }
          console.log(`[boot] command access: ${scoped} player command(s) scoped to role ${playerRoleId}; ${adminCount} admin command(s) behind Manage Server`);
        } else {
          console.log(
            `[boot] command access: ${adminCount} admin command(s) behind Manage Server; ` +
              `${playerCommandNames().length} player command(s) enforced server-side only — ` +
              `role visibility needs DISCORD_OAUTH_TOKEN or Server Settings -> Integrations -> Werewolf ` +
              `(add @Werewolf Player for each ability command). Role ${playerRoleId ?? 'not created'}.`,
          );
        }
      } catch (err) {
        console.warn(`[boot] guild command registration failed: ${err?.message ?? err}`);
      }
    }

    // The persisted run records the bot's secret-room ids; public channels are
    // resolved by name from cache when the run record does not carry them.
    const resolveChannelId = (guildId, name) => {
      const stored = manager.channelIdFor?.(guildId, name);
      if (stored) return stored;
      const guild = client.guilds.cache.get(guildId);
      return guild?.channels?.cache?.find((ch) => ch.name === name)?.id
        ?? client.channels.cache.find((ch) => ch.guildId === guildId && ch.name === name)?.id
        ?? null;
    };

    // §1.3 Psychic relay: den chatter is sanitized and re-delivered on a random
    // 15-45 min delay. Only the wolf-den channel is observed.
    client.on('messageCreate', async (msg) => {
      try {
        if (msg.author?.bot || msg.webhookId || !msg.guild) return;
        const guildId = msg.guild.id;
        const denId = resolveChannelId(guildId, 'wolf-den');
        if (denId && msg.channelId === denId) {
          await manager.handleDenMessage({
            guildId,
            authorId: msg.author.id,
            content: msg.content ?? '',
          });
          return;
        }
        const squareId = resolveChannelId(guildId, 'village-square');
        if (!squareId || msg.channelId !== squareId) return;
        let isMod = msg.guild.ownerId === msg.author.id;
        if (!isMod) {
          try {
            const member = msg.member ?? (await msg.guild.members.fetch(msg.author.id));
            const perms = member?.permissions;
            isMod = Boolean(
              perms?.has?.(PermissionFlagsBits.Administrator)
              || perms?.has?.(PermissionFlagsBits.ManageChannels)
              || perms?.has?.(PermissionFlagsBits.ManageGuild)
              || perms?.has?.(PermissionFlagsBits.ManageMessages),
            );
          } catch {
            isMod = false;
          }
        }
        await manager.handleVillageNightMessage({
          guildId,
          authorId: msg.author.id,
          messageId: msg.id,
          isMod,
        });
      } catch (err) {
        console.warn(`[relay] ${err?.message ?? err}`);
      }
    });
    // #village-square is for the game, not side threads. Anyone who can still
    // open one (e.g. Administrator bypassing the deny) gets it removed; the
    // bot's own private secret-room threads (wolf-den, mason-lodge, graveyard)
    // are left alone.
    client.on('threadCreate', async (thread) => {
      try {
        const gId = thread.guildId ?? thread.guild?.id;
        const squareId = resolveChannelId(gId, 'village-square');
        if (!squareId || thread.parentId !== squareId) return;
        if (thread.ownerId && client.user && thread.ownerId === client.user.id) return;
        await thread.delete('Werewolf: user-created threads are not allowed in #village-square');
      } catch (err) {
        console.warn(`[thread] village-square thread cleanup: ${err?.message ?? err}`);
      }
    });
    client.on('guildMemberRemove', async (member) => {
      await manager.memberLeft({ guildId: member.guild.id, userId: member.id }).catch((err) => {
        console.error(`[boot] memberLeft ${member.id}: ${err?.message ?? err}`);
      });
    });

    const recovered = await scheduler.recover();
    console.log(`[boot] timers recovered: ${recovered.firedNow} fired now, ${recovered.pending} re-armed`);
    permissions = await io.preflight();
    console.log(`[boot] permissions ok=${permissions.ok} missing=${permissions.missing.join(',') || 'none'} administrator=${permissions.administrator}`);
    if (!permissions.ok) {
      console.warn('[boot] WARNING: /game start will refuse until the bot gets: ' + permissions.missing.join(', '));
    }
  }

  client.on('error', (err) => console.error(`[discord] ${err?.message ?? err}`));

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[boot] ${signal} — shutting down`);
    try {
      scheduler?.stopAll();
      health?.close();
      // Buffered io calls must fail with a clear error instead of hanging.
      manager.dispose();
      store.close();
      await client.destroy();
    } catch (err) {
      console.error(`[boot] shutdown: ${err?.message ?? err}`);
    }
    process.exit(0);
  };
  process.on('unhandledRejection', (err) => {
    // Log and keep serving: one bad async path must not kill a live game.
    console.error(`[boot] unhandled rejection: ${err?.stack ?? err}`);
  });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await client.login(token);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`[boot] fatal: ${err?.stack ?? err}`);
    process.exit(1);
  });
}
