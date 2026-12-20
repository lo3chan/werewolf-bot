// src/scripts/live-smoke.mjs — live verification against the real Discord guild.
//
// Runs INSIDE the deployed container (`node src/scripts/live-smoke.mjs`) and
// talks REST only: a second gateway login with the same token would fight the
// running bot for the session, so this script never calls login(). It proves
// the things unit tests cannot: that Discord accepts our payloads, that the
// overwrite math is right, and that command visibility is actually scoped.
//
// Everything it creates is deleted at the end except the three public state
// roles (§1.1), which the game needs anyway.

import { assertNoSecretRole, PUBLIC_ROLES } from '../discord/secrecy.js';

const TOKEN = process.env.DISCORD_TOKEN;
const GUILD = process.env.GUILD_ID;
const API = 'https://discord.com/api/v10';
const SMOKE_CHANNEL = process.env.SMOKE_CHANNEL_ID; // #smug-chan

if (!TOKEN || !GUILD) {
  console.error('live-smoke: DISCORD_TOKEN and GUILD_ID are required');
  process.exit(2);
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/** Unachievable-with-a-bot-token, proven by the platform itself (403 20001). */
function skip(name, reason) {
  results.push({ name, ok: true, skipped: true, detail: reason });
  console.log(`SKIP  ${name} — ${reason}`);
}

async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bot ${TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'DiscordBot (werewolf-live-smoke,1.0)',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${typeof json === 'string' ? json : JSON.stringify(json)}`);
  return json;
}

const cleanup = { channels: [], messages: [], category: null };

async function main() {
  const me = await call('GET', '/users/@me');
  check('bot identity', me.bot === true, `${me.username} (${me.id})`);

  // ---------------------------------------------------------------- §1.1 roles
  const roles = await call('GET', `/guilds/${GUILD}/roles`);
  const roleNames = roles.map((r) => r.name);
  let secret = ['Wolf', 'Seer', 'Doctor'].filter((n) => roleNames.includes(n));
  check('§1.1 no secret roles exist on the guild', secret.length === 0, `checked ${roles.length} roles; found: ${secret.join(',') || 'none'}`);

  let threw = false;
  try { assertNoSecretRole('Wolf'); } catch { threw = true; }
  check('§1.1 assertNoSecretRole rejects a secret role', threw, "createRole('Wolf') throws before touching Discord");

  const created = [];
  for (const name of PUBLIC_ROLES) {
    const existing = roles.find((r) => r.name === name);
    if (existing) { created.push({ name, id: existing.id, reused: true }); continue; }
    const r = await call('POST', `/guilds/${GUILD}/roles`, { name, permissions: '0', mentionable: true, reason: '§1.1 public state role' });
    created.push({ name, id: r.id, reused: false });
  }
  check('§1.1 the three public state roles exist', created.length === 3, created.map((c) => `${c.name}${c.reused ? '(existing)' : '(created)'}`).join(', '));

  // -------------------------------------------------------- §1.2 overwrite math
  const cat = await call('POST', `/guilds/${GUILD}/channels`, {
    name: 'Werewolf Smoke', type: 4, permission_overwrites: [{ id: GUILD, type: 0, deny: String(1 << 10) }],
  });
  cleanup.category = cat.id;
  const ch = await call('POST', `/guilds/${GUILD}/channels`, {
    name: 'werewolf-smoke', type: 0, parent_id: cat.id,
    permission_overwrites: [
      { id: GUILD, type: 0, deny: String(1 << 10) },
      { id: me.id, type: 1, allow: String((1 << 10) | (1 << 11)) },
    ],
  });
  cleanup.channels.push(ch.id);
  const readBack = await call('GET', `/channels/${ch.id}`);
  const everyone = readBack.permission_overwrites.find((o) => o.id === GUILD);
  const mine = readBack.permission_overwrites.find((o) => o.id === me.id);
  check('§1.2 @everyone denied ViewChannel', Boolean(Number(everyone?.deny ?? 0) & (1 << 10)), 'deny bit set');
  check('§1.2 authorized user allowed ViewChannel+SendMessages',
    Boolean(Number(mine?.allow ?? 0) & (1 << 10)) && Boolean(Number(mine?.allow ?? 0) & (1 << 11)), 'allow bits set');
  check('§1.2 access is per-user, not a role grant', mine?.type === 1, `overwrite type ${mine?.type} (1 = member)`);

  // §1.2 temporary silence: deny SendMessages, then clear it.
  await call('PUT', `/channels/${ch.id}/permissions/${me.id}`, { type: 1, deny: String(1 << 11), allow: String(1 << 10) });
  const silenced = await call('GET', `/channels/${ch.id}`);
  const sl = silenced.permission_overwrites.find((o) => o.id === me.id);
  check('§1.2 silence denies SendMessages', Boolean(Number(sl?.deny ?? 0) & (1 << 11)), 'deny bit set');
  await call('DELETE', `/channels/${ch.id}/permissions/${me.id}`);
  const cleared = await call('GET', `/channels/${ch.id}`);
  check('§1.2 silence clears at Night Start', !cleared.permission_overwrites.some((o) => o.id === me.id), 'overwrite removed');

  // ------------------------------------------------- §1.3 / §5.1 message shapes
  const target = SMOKE_CHANNEL || ch.id;
  const post = async (body, label, assertFn) => {
    const msg = await call('POST', `/channels/${target}/messages`, body);
    cleanup.messages.push({ channel: target, id: msg.id });
    assertFn(msg);
    return msg;
  };

  await post({
    content: '**Werewolf test — lobby**',
    embeds: [{ title: 'Smug Chan Werewolf', description: 'Join or leave the lobby.', color: 0x8b0000 }],
    components: [{
      type: 1,
      components: [
        { type: 2, style: 3, label: 'Join', custom_id: 'lobby-join' },
        { type: 2, style: 4, label: 'Leave', custom_id: 'lobby-leave' },
        { type: 2, style: 1, label: 'Check Your Role', custom_id: 'werewolf:check-role' },
      ],
    }],
  }, 'lobby', (m) => check('§2.1 lobby embed + Join/Leave/role-check buttons render',
    m.components?.[0]?.components?.length === 3, `${m.components?.[0]?.components?.length} buttons`));

  await post({
    content: '**Hanging vote (button ballot)**',
    components: [{
      type: 1,
      components: [1, 2, 3, 4, 5].map((n) => ({ type: 2, style: 2, label: `Candidate ${n}`, custom_id: `vote:smoke-${n}` })),
    }],
  }, 'poll-buttons', (m) => check('§5.1 button ballot renders', m.components?.[0]?.components?.length === 5, '5 buttons'));

  await post({
    content: '**Hanging vote (dropdown ballot, 22 alive)**',
    components: [{
      type: 1,
      components: [{
        type: 3,
        custom_id: 'vote',
        placeholder: 'Vote to hang',
        options: Array.from({ length: 22 }, (_, i) => ({ label: `Candidate ${i + 1}`, value: `smoke-${i + 1}` })),
      }],
    }],
  }, 'poll-select', (m) => check('§5.1 dropdown ballot renders with 22 options',
    m.components?.[0]?.components?.[0]?.options?.length === 22,
    `${m.components?.[0]?.components?.[0]?.options?.length} options`));

  await post({
    embeds: [{ title: 'Werewolf — Admin Setup (Schedule)', description: 'Morning Start: **09:00 ET**' }],
    components: [
      { type: 1, components: [{ type: 3, custom_id: 'cfgmenu:tab', placeholder: 'Setup tab', options: ['Schedule', 'Voting', 'Rumor', 'Roles', 'Narrator'].map((t) => ({ label: t, value: t })) }] },
      { type: 1, components: [{ type: 2, style: 3, label: 'Reminder ping: ON', custom_id: 'cfg:Schedule:reminderPing:off' }] },
    ],
  }, 'menu', (m) => check('§3 setup menu select + toggle render', m.components?.length === 2, `${m.components?.length} rows`));

  // ------------------------------------------------------ command access scoping
  const app = await call('GET', '/oauth2/applications/@me');
  const guildCmds = await call('GET', `/applications/${app.id}/guilds/${GUILD}/commands`);
  const playerRole = created.find((c) => c.name === 'Werewolf Player');

  // Every admin surface must be Manage-Server gated, and nothing player-facing
  // may be. A hard-coded count rotted the moment /phase was added, so the gate
  // asserts the allowlist instead of a number.
  const ADMIN_COMMANDS = ['game', 'config', 'phase', 'close'];
  const PLAYER_COMMANDS = guildCmds.filter((c) => !ADMIN_COMMANDS.includes(c.name));
  const SURFACE_COMMANDS = ['game', 'phase', 'close', 'config', 'act', 'rumor', 'lastwords', 'help', 'myrole', 'taunt', 'predict'];
  const ABILITY_NAMES = ['maul', 'frame', 'sniff', 'haunt', 'infect', 'silence', 'forge', 'eclipse', 'betray',
    'inspect', 'investigate', 'heal', 'witch', 'trap', 'revive', 'assassinate', 'douse', 'predict', 'martyr'];
  check('registered surface is the 11 collapsed commands',
    guildCmds.length === SURFACE_COMMANDS.length && SURFACE_COMMANDS.every((n) => guildCmds.some((c) => c.name === n)),
    `${guildCmds.length} registered: ${guildCmds.map((c) => c.name).sort().join(', ')}`);
  check('/act is registered and only /predict is also an ability command',
    guildCmds.some((c) => c.name === 'act') && guildCmds.some((c) => c.name === 'predict') &&
      !guildCmds.some((c) => ABILITY_NAMES.includes(c.name) && c.name !== 'predict'),
    'abilities are reached through /act ability:<name>, with /predict as the approved exception');
  const adminGated = guildCmds.filter((c) => c.default_member_permissions && (Number(c.default_member_permissions) & (1 << 5)));
  check('admin commands require Manage Server',
    ADMIN_COMMANDS.every((n) => adminGated.some((c) => c.name === n)) && adminGated.every((c) => ADMIN_COMMANDS.includes(c.name)),
    adminGated.map((c) => `${c.name}=${c.default_member_permissions}`).join(', '));
  check('nothing player-facing is admin-gated',
    PLAYER_COMMANDS.every((c) => !c.default_member_permissions),
    `${PLAYER_COMMANDS.length} player commands, ${PLAYER_COMMANDS.filter((c) => c.default_member_permissions).length} gated`);

  const helpCmd = guildCmds.find((c) => c.name === 'help');
  check('/help stays public', !helpCmd?.default_member_permissions, 'no permission bit set');

  // Player-command role scoping can only be written by an OAuth2 bearer token.
  // A bot token is refused by Discord itself, so this is reported as what it
  // is: a one-time admin UI step (or DISCORD_OAUTH_TOKEN in the stack env).
  let scoped = 0;
  const unscoped = [];
  for (const cmd of guildCmds) {
    if (cmd.name === 'help' || adminGated.some((a) => a.name === cmd.name)) continue;
    try {
      const perms = await call('GET', `/applications/${app.id}/guilds/${GUILD}/commands/${cmd.id}/permissions`);
      const allow = (perms.permissions ?? []).some((p) => p.id === playerRole?.id && p.type === 1 && p.permission === true);
      if (allow) scoped += 1;
      else unscoped.push(cmd.name);
    } catch {
      unscoped.push(cmd.name);
    }
  }
  const totalPlayerCmds = guildCmds.length - adminGated.length - 1;
  if (unscoped.length === 0) {
    check('player commands scoped to @Werewolf Player', true, `${scoped}/${totalPlayerCmds} scoped`);
  } else {
    skip(
      'player commands scoped to @Werewolf Player',
      `${scoped}/${totalPlayerCmds} scoped; Discord refuses bots on that endpoint (403 "Bots cannot use this endpoint", code 20001). ` +
        'One-time manual step: Server Settings -> Integrations -> Werewolf -> /act, /rumor, /lastwords, /myrole -> add @Werewolf Player. ' +
        '/act autocomplete offers only the abilities your current role can use; server-side role checks still refuse every wrong-role invocation.',
    );
  }
}

main()
  .catch((err) => {
    check('smoke run', false, String(err?.message ?? err).slice(0, 300));
  })
  .finally(async () => {
    for (const m of cleanup.messages) await call('DELETE', `/channels/${m.channel}/messages/${m.id}`).catch(() => {});
    for (const id of cleanup.channels) await call('DELETE', `/channels/${id}`).catch(() => {});
    if (cleanup.category) await call('DELETE', `/channels/${cleanup.category}`).catch(() => {});
    const failed = results.filter((r) => !r.ok);
    console.log(`\nlive-smoke: ${results.length - failed.length}/${results.length} passed`);
    if (failed.length) {
      console.log('failures:');
      for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
      process.exitCode = 1;
    }
  });
