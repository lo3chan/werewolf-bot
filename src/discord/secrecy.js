// src/discord/secrecy.js — Role secrecy & anti-leak architecture.
//
// Spec §1.1 ("Strict Prohibition of Secret Discord Roles"): the bot may ONLY
// manage public game-state roles — `@Werewolf Player`, `@Alive`, `@Dead`.
// "All secret roles (Wolf, Seer, Doctor, Mayor, Alpha Wolf, etc.) are stored
// strictly in the bot's persistent state/database and never reflected as
// Discord roles, nicknames, or public embeds."
//
// Spec §1.2 ("Per-User Channel Overwrites"): private channels are created
// under a dedicated game category with `@everyone` denied `ViewChannel`, and
// access is granted via individual User Permission Overwrites.
//
// This module uses only discord.js public-API-compatible inputs: permission
// names ('ViewChannel' / 'SendMessages') are valid `PermissionOverwriteOptions`
// keys for `channel.permissionOverwrites.create()` / `GuildChannelManager#create`
// (`permissionOverwrites: [{ id, allow, deny }]`), so the returned descriptors
// can be passed straight through to the live client. No live import here so
// the module stays unit-testable without network/login.

/// Spec §1.1 — the ONLY Discord roles the bot may ever create/assign.
export const PUBLIC_ROLES = Object.freeze([
  'Werewolf Player',
  'Alive',
  'Dead',
]);

// Well-known secret identities (never exhaustive — ANY name outside
// PUBLIC_ROLES is rejected). Listed for clearer error messages.
const KNOWN_SECRET_ROLES = Object.freeze([
  'Wolf',
  'Alpha Wolf',
  'Seer',
  'Doctor',
  'Mayor',
  'Mason',
  'Psychic',
  'Witch',
  'Trapper',
  'Shaman',
  'Assassin',
  'Necromancer',
  'Drunk',
  'Insurance Fraudster',
  'Arsonist',
  'Traitor Wolf',
  'Collaborator',
  'Detective',
]);

/**
 * Spec §1.1 — throw unless `name` is a public game-state role.
 * Guards every code path that would create/assign a Discord role, so a
 * secret identity (Wolf, Seer, …) can never leak onto a user profile.
 *
 * @param {string} name role name to assign
 * @returns {true} when allowed
 * @throws {Error} when `name` is not in PUBLIC_ROLES
 */
export function assertNoSecretRole(name) {
  if (!PUBLIC_ROLES.includes(name)) {
    const hint = KNOWN_SECRET_ROLES.includes(name)
      ? ` — "${name}" is a database-only identity and must never become a Discord role`
      : '';
    throw new Error(
      `Spec §1.1: refusing to manage non-public role "${name}". ` +
        `Allowed: ${PUBLIC_ROLES.join(', ')}${hint}.`,
    );
  }
  return true;
}

/**
 * Spec §1.2 — category-level overwrite: `@everyone` denied `ViewChannel`.
 * Live wiring (public API only):
 *   guild.channels.create({ name: 'werewolf-game',
 *     type: ChannelType.GuildCategory,
 *     permissionOverwrites: buildGameCategoryOverwrites(guild.roles.everyone.id) });
 *
 * @param {string} everyoneId the guild's @everyone role id (== guild id)
 * @returns {Array<{id:string, deny:string[]}>} overwrite descriptors
 */
export function buildGameCategoryOverwrites(everyoneId) {
  if (!everyoneId) throw new Error('Spec §1.2: everyoneId is required.');
  return [{ id: everyoneId, deny: ['ViewChannel'] }];
}

/**
 * Spec §1.2 — per-user allow overwrite for private channels
 * (#wolf-den, #mason-lodge, #graveyard).
 * Live wiring (public API only):
 *   channel.permissionOverwrites.create(userId, grantUser(userId).allow
 *     ? { ViewChannel: true, SendMessages: true } : {});
 *
 * @param {string} userId Discord user id to authorize
 * @returns {{id:string, allow:string[]}} overwrite descriptor
 */
export function grantUser(userId) {
  if (!userId) throw new Error('Spec §1.2: userId is required.');
  return { id: userId, allow: ['ViewChannel', 'SendMessages'] };
}

/**
 * Spec §1.2 "Admin Warning": "Users with Discord's Administrator permission
 * bypass channel overwrites and can see all private channels. The bot must
 * display a warning in the lobby if an admin joins as a player."
 *
 * Accepts either a live discord.js GuildMember (uses
 * `member.permissions.has(PermissionFlagsBits.Administrator)` — public API)
 * or a minimal fake `{ permissions: { has(name) }, }`,
 * `{ permissions: <bitfield number|bigint> }`, or `{ isAdmin: boolean }`.
 *
 * @param {object} member GuildMember (live or fake)
 * @returns {string|null} lobby warning string when admin, else null
 */
export function isAdmin(member) {
  let admin = false;
  const perms = member?.permissions;
  if (typeof perms?.has === 'function') {
    try {
      // discord.js public API accepts both the bit flag and the name string.
      admin = perms.has('Administrator');
    } catch {
      admin = false;
    }
    if (!admin) {
      try {
        admin = perms.has(8n) || perms.has(8);
      } catch {
        /* ignore */
      }
    }
  } else if (typeof perms === 'bigint') {
    admin = (perms & 8n) === 8n; // Administrator bit, cf. PermissionFlagsBits
  } else if (typeof perms === 'number') {
    admin = (perms & 8) === 8;
  } else if (member?.isAdmin === true) {
    admin = true;
  }
  if (!admin) return null;
  const who = member?.user?.username ?? member?.username ?? member?.id ?? 'A player';
  return (
    `⚠️ Admin-bypass warning (Spec §1.2): ${who} has the Administrator ` +
    `permission, which bypasses channel overwrites and can see all private ` +
    `channels (#wolf-den, #mason-lodge, #graveyard). ` +
    `They should not play, or an admin should remove that permission first.`
  );
}
