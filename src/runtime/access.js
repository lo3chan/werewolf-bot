// src/runtime/access.js — who may see and run each command.
//
// Two independent layers, and both are required:
//
//   1. Discord visibility (this file): `default_member_permissions` on the
//      builder, plus per-guild command permission overwrites that point at the
//      public @Werewolf Player role. The surface is kept small and fixed: one
//      generic `/act` command replaces the per-role ability commands, and its
//      autocomplete filters by the caller's current role (see
//      GameManager.abilitiesFor). Admin commands stay behind Manage Server.
//   2. Server-side authorization (GameManager.submit / router): membership,
//      alive/dead, phase, role ownership, cooldowns. That layer is
//      authoritative — hiding a command is UX, refusing it is correctness.
//
// Secret roles must NEVER be used for visibility (§1.1): the bot only owns the
// three public state roles, so /act is visible to every @Werewolf Player and
// refuses abilities outside their role ephemerally.

import { PermissionFlagsBits } from 'discord.js';

/** 'admin' -> ManageGuild bit; 'player' -> @Werewolf Player role overwrite; 'public' -> everyone. */
export const COMMAND_ACCESS = {
  // Admin surface (§2.1, §3)
  game: 'admin',
  config: 'admin',
  phase: 'admin', // forced day/night transition, Manage Server only
  close: 'admin', // close the leftover #village-square after intermission

  // Public info (§6)
  help: 'public',

  // Player surface — everything that reads or changes game state (§4, §6)
  myrole: 'player',
  lastwords: 'player',
  rumor: 'player',
  act: 'player',
  predict: 'player',
  taunt: 'player',
};

export const ADMIN_PERMISSIONS = PermissionFlagsBits.ManageGuild;

/** Commands a guild-level permission overwrite must hide from non-players. */
export function playerCommandNames() {
  return Object.entries(COMMAND_ACCESS).filter(([, lvl]) => lvl === 'player').map(([name]) => name);
}

export function adminCommandNames() {
  return Object.entries(COMMAND_ACCESS).filter(([, lvl]) => lvl === 'admin').map(([name]) => name);
}

/**
 * Discord payload for `PUT /applications/{app}/guilds/{guild}/commands/{id}/permissions`.
 * type 1 = ROLE. `permission: true` = allowed; the command is hidden from
 * everyone who is not covered by an entry, so one role entry is enough.
 */
export function guildPermissionPayload(roleId, { allow = true } = {}) {
  return { permissions: [{ id: roleId, type: 1, permission: allow }] };
}
