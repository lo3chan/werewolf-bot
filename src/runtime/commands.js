// src/runtime/commands.js — the 11 slash-command surface (Spec §1.3, §2.1,
// §4.1–4.3, §6, §7.1) as real discord.js builders.
//
// The 17 per-role abilities are no longer separate slash commands: Discord
// shows every command to server admins, so the picker stays short with one
// generic `/act` whose autocomplete offers only the caller's role powers.
//
// `COMMAND_NAMES` in src/index.js is the spec checklist (locked by
// scripts/verify.mjs checks 16–18); this module is the executable twin. A
// mismatch between the two is a bug, and verify.mjs check 32 asserts they are
// the same set.

import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { COMMAND_ACCESS, ADMIN_PERMISSIONS } from './access.js';
import { ALL_ROLES } from '../social/help.js';
import { MAX_LAST_WORDS } from '../social/lastwords.js';

export function buildCommands() {
  const game = new SlashCommandBuilder()
    .setName('game')
    .setDescription('Create, start or cancel a Werewolf game')
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('create').setDescription('Open a lobby in this channel')
      .addStringOption((o) => o.setName('morning').setDescription('Morning Start, "HH:MM" ET').setRequired(false))
      .addStringOption((o) => o.setName('night').setDescription('Night Start, "HH:MM" ET').setRequired(false)))
    .addSubcommand((s) => s.setName('start').setDescription('Close the lobby, deal roles and begin Night 1')
      .addStringOption((o) => o.setName('roles').setDescription('Comma-separated role ids to force (optional)').setRequired(false)))
    .addSubcommand((s) => s.setName('menu').setDescription('Admin: open the multi-tab setup menu'))
    .addSubcommand((s) => s.setName('cancel').setDescription('Abort the game, reveal roles and clean up channels'));

  // Admin-only phase escape hatch: the two clock anchors decide when day and
  // night trade places, and until now an admin had no way to move the game on
  // without editing the DB and restarting the container.
  const phase = new SlashCommandBuilder()
    .setName('phase')
    .setDescription('Admin: force the current phase to resolve right now')
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('day').setDescription('Resolve the night immediately and open the day'))
    .addSubcommand((s) => s.setName('night').setDescription('Close the ballot immediately and start the night'));

  // Admin-only: #village-square survives the game for the reveal and post-game
  // discussion; this is the only thing that removes it.
  const close = new SlashCommandBuilder()
    .setName('close')
    .setDescription('Admin: close #village-square after the post-game intermission')
    .setDMPermission(false);

  // One generic ability command. The autocomplete offers only the abilities the
  // caller's current role can use right now; the runtime re-validates every
  // ability server-side whichever command invoked it.
  const act = new SlashCommandBuilder()
    .setName('act')
    .setDescription('Open your role action panel (or supply the options to submit directly)')
    .setDMPermission(true)
    .addStringOption((o) => o.setName('ability').setDescription('Optional: pick a power to open its panel or submit').setRequired(false).setAutocomplete(true))
    .addUserOption((o) => o.setName('target').setDescription('Target player').setRequired(false))
    .addUserOption((o) => o.setName('target2').setDescription('Second target (Wolf Cub maul, Detective)').setRequired(false))
    .addUserOption((o) => o.setName('target3').setDescription('Third target (Detective)').setRequired(false))
    .addStringOption((o) => o.setName('player').setDescription('Or type a player name / @mention').setRequired(false))
    .addStringOption((o) => o.setName('mode').setDescription('Witch: ward or curse').setRequired(false)
      .addChoices({ name: 'ward', value: 'ward' }, { name: 'curse', value: 'curse' }))
    .addStringOption((o) => o.setName('text').setDescription('Forged role name (Forger)').setRequired(false));

  const commands = [
    game,
    phase,
    close,
    act,
    new SlashCommandBuilder().setName('taunt').setDescription('Monster Hunter: send a taunt to the wolf den').setDMPermission(false)
      .addStringOption((o) => o.setName('text').setDescription('Your taunt').setRequired(true).setMaxLength(2000)),
    new SlashCommandBuilder().setName('predict').setDescription('Monster Hunter: predict who the pack will maul tonight').setDMPermission(true)
      .addUserOption((o) => o.setName('target').setDescription('Who the pack will maul').setRequired(true)),
    new SlashCommandBuilder().setName('rumor').setDescription('Spread an anonymous rumor in the village').setDMPermission(true)
      .addStringOption((o) => o.setName('text').setDescription('What the village hears').setRequired(true).setMaxLength(500)),
    new SlashCommandBuilder().setName('lastwords').setDescription('Living players: record your parting message for when you die').setDMPermission(true)
      .addStringOption((o) => o.setName('text').setDescription('Your last words').setRequired(true).setMaxLength(MAX_LAST_WORDS)),
    new SlashCommandBuilder().setName('help').setDescription('Role compendium').setDMPermission(true)
      .addStringOption((o) => o.setName('role').setDescription('Role to look up').setRequired(false).setAutocomplete(true)),
    new SlashCommandBuilder().setName('myrole').setDescription('Privately show your role card').setDMPermission(true),
    new SlashCommandBuilder().setName('config').setDescription('Admin: game settings and narrator key')
      .setDMPermission(false)
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .addSubcommand((s) => s.setName('show').setDescription('Show the current settings'))
      .addSubcommand((s) => s.setName('set').setDescription('Change one setting')
        .addStringOption((o) => o.setName('key').setDescription('Setting to change').setRequired(true)
          .addChoices(
            { name: 'theme', value: 'theme' },
            { name: 'morningStartET', value: 'morningStartET' },
            { name: 'nightStartET', value: 'nightStartET' },
            { name: 'dawnLockoutMin', value: 'dawnLockoutMin' },
            { name: 'timezone', value: 'timezone' },
            { name: 'geminiKey', value: 'geminiKey' },
          ))
        .addStringOption((o) => o.setName('value').setDescription('New value').setRequired(true))),
  ];

  // Admin commands are hidden behind Manage Server at the Discord layer; player
  // commands are listed in COMMAND_ACCESS so index.js can PUT the @Werewolf
  // Player role overwrite at boot - but only when DISCORD_OAUTH_TOKEN is set,
  // because Discord refuses that endpoint to bot tokens (403, code 20001).
  // Without it the overwrite is the manual Server Settings -> Integrations step
  // in DEPLOY.md; authorization never depends on it. "Is in the game" is not a
  // permission bit, and secret roles must never exist as Discord roles (§1.1).
  for (const builder of commands) {
    const name = typeof builder.toJSON === 'function' ? builder.toJSON().name : builder.name;
    if (COMMAND_ACCESS[name] === 'admin') builder.setDefaultMemberPermissions(ADMIN_PERMISSIONS);
  }
  return commands;
}

export function autocompleteRole(focused = '') {
  const q = String(focused).toLowerCase();
  return (ALL_ROLES ?? [])
    .map((r) => (typeof r === 'string' ? { id: r, name: r } : { id: r.id ?? r.role ?? r, name: r.name ?? r.id ?? r }))
    .filter((r) => !q || r.id.toLowerCase().includes(q) || r.name.toLowerCase().includes(q))
    .slice(0, 25);
}
