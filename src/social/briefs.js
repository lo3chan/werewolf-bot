// src/social/briefs.js — the player-facing half of a role.
//
// The role DM (and /myrole) used to paste the whole /help compendium card:
// internals like "step 5", the `doctorRepeatHeal` toggle name,
// "apprentice-eligible", and the names of secret roles the player has not met
// ("a living Traitor Wolf", "Alpha infection", "a lone Collaborator"). A
// player reading their card learned the whole cast list and a pile of resolver
// trivia, and none of the prose was formatted for a DM.
//
// This table is the fixed, spoiler-free version: what you are, what you do, and
// the exact command. Detail stays in /help, which is opt-in and ephemeral.
// Leak rules for every line here:
//   - never name another role (no "Traitor Wolf", "Alpha", "Collaborator");
//   - never name a setting, toggle, spec section or resolver step;
//   - "village", "wolves", "the pack" and "the dead" are allowed.
// tests/role-primer.test.mjs enforces both coverage and the leak rules.

import { ROLES } from '../engine/roles.js';

const TEAM_LABEL = {
  village: 'Village team',
  wolf: 'Wolf team',
  neutral: 'Neutral',
};

/**
 * roleId -> { team, blurb, command }. `command` is the GUI instruction for the /act panel (rendered
 * in inline code) or null for a passive role.
 */
export const ROLE_BRIEFS = {
  wolf: {
    blurb: 'You are a wolf. Each night the pack chooses one victim together; by day you blend in and steer the hanging.',
    command: '/act - choose Maul',
  },
  'wolf-cub': {
    blurb: 'You are a wolf. If the village kills you, the pack gets two victims the following night.',
    command: '/act - choose Maul',
  },
  collaborator: {
    blurb: 'You are on the wolves\' side but you pass as a villager. You know who the wolves are, and by day you vote with them.',
    command: null,
  },
  'wolf-shaman': {
    blurb: 'You are a wolf. Set a sticky frame on one player: they read as a Wolf to investigative checks, day or night, until you switch or remove it. The Bloodhound sniff is not fooled.',
    command: '/act - choose Frame',
  },
  'wolf-seer': {
    blurb: 'You are a wolf. Each night you can learn exactly which role one player has.',
    command: '/act - choose Sniff',
  },
  'nightmare-wolf': {
    blurb: 'You are a wolf. Each night you can block one player, so whatever they tried does nothing.',
    command: '/act - choose Haunt',
  },
  'alpha-wolf': {
    blurb: 'You are a wolf. Once per game you can turn the pack\'s victim into a wolf instead of killing them.',
    command: '/act - choose Infect',
  },
  'silencer-wolf': {
    blurb: 'You are a wolf. Each night you can silence one player, so they cannot speak during the next day.',
    command: '/act - choose Silence',
  },
  'forger-wolf': {
    blurb: 'You are a wolf. Twice per game you can decide what role a dead player is revealed as.',
    command: '/act - choose Forge, pick a player, then enter the role in the pop-up form',
  },
  'shadow-wolf': {
    blurb: 'You are a wolf. Once per game, during the day, you can make the wolves\' votes count double in that day\'s hanging.',
    command: '/act - choose Eclipse, then Confirm',
  },
  'white-werewolf': {
    blurb: 'You pass as a wolf, but you win alone once every other wolf is dead. From Night 2, once per game, you may betray one fellow wolf to die at dawn instead of mauling.',
    command: '/act - choose Maul or Betray',
  },
  seer: {
    blurb: 'Each night you can look at one player and learn whether they are a wolf.',
    command: '/act - choose Inspect',
  },
  detective: {
    blurb: 'Each night you can name three players and learn whether any of them is a wolf.',
    command: '/act - choose Investigate, pick 3 players',
  },
  doctor: {
    blurb: 'Each night you can protect one player from the night\'s kill.',
    command: '/act - choose Heal',
  },
  witch: {
    blurb: 'You have one charge: place a free Ward to guard a player, or spend it on an unblockable Curse that hides their role from the public.',
    command: '/act - Ward or Curse buttons, then pick a player',
  },
  trapper: {
    blurb: 'Once per game you can arm your trap on yourself: whoever comes for you that night dies instead.',
    command: '/act - choose Trap, then Confirm',
  },
  shaman: {
    blurb: 'Once per game you can bring a dead player back; they return on the next morning.',
    command: '/act - choose Revive',
  },
  mason: {
    blurb: 'You are a villager who knows the other masons and shares a private lodge with them.',
    command: null,
  },
  psychic: {
    blurb: 'During the day you receive anonymous fragments of the wolves\' private conversation by DM.',
    command: null,
  },
  mayor: {
    blurb: 'You are a villager whose vote counts twice in the hanging.',
    command: null,
  },
  assassin: {
    blurb: 'Once per game, at any moment day or night, you can kill a player outright. Afterwards you become a plain villager.',
    command: '/act - choose Assassinate',
  },
  necromancer: {
    blurb: 'While you are alive you can talk with the dead in the graveyard channel.',
    command: null,
  },
  drunk: {
    blurb: 'You look like a plain villager and have no power - until you sober up and become a different village role.',
    command: null,
  },
  apprentice: {
    blurb: 'You have no power of your own. If your mentor dies for good, you take over their role.',
    command: null,
  },
  villager: {
    blurb: 'You have no special power. Your vote is your weapon - and so is everything you say.',
    command: null,
  },
  tanner: {
    blurb: 'You win on your own only if the village hangs you on the Day after your privately rolled Night (1d4, Night 1-4); only you know the roll.',
    command: null,
  },
  arsonist: {
    blurb: 'You are on the village side. At any time while you are alive you can douse one player with fuel. If you die, your most recently doused player goes down with you.',
    command: '/act - choose Douse',
  },
  // Ready for the parallel village role; only listed once the engine deals it.
  ...(ROLES.jesus
    ? {
        jesus: {
          blurb: 'You are a village passive. If you are killed, you rise again three nights later, and can then heal one other player each night.',
          command: '/act - choose Heal (after rising)',
        },
      }
    : {}),
  // Monster Hunter and Martyr live in /help's detail; the DM brief stays
  // short and spoiler-free, so it names no other role.
  ...(ROLES['monster-hunter']
    ? {
        'monster-hunter': {
          blurb: 'The pack\'s kills and infection cannot remove you. Each night predict who the pack will maul; two correct picks in a row loose the hounds on a wolf.',
          command: '/act - choose Predict, or /taunt text:<message>',
        },
      }
    : {}),
  ...(ROLES.martyr
    ? {
        martyr: {
          blurb: 'Once per game at night you can take the pack maul meant for someone else; a heal or ward can still save you.',
          command: '/act - choose Martyr, then Confirm',
        },
      }
    : {}),
};

/** Player-facing card parts for one role. Unknown ids degrade to the bare name. */
export function roleBrief(roleId) {
  const id = String(roleId).split(':')[0].trim().toLowerCase();
  const brief = ROLE_BRIEFS[id];
  return brief ?? { team: null, blurb: 'Ask an admin - this role has no briefing yet.', command: null };
}

export function teamLabel(role, brief) {
  const team = (role && role.team) || null;
  return (team && TEAM_LABEL[team]) || brief?.team || null;
}
