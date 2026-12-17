// src/social/briefs.js — the player-facing half of a role.
//
// The role DM (and /myrole) used to paste the whole /help compendium card:
// internals like "step 5", the `doctorRepeatHeal` toggle name,
// "apprentice-eligible", and the names of secret roles the player has not met
// ("a living White Werewolf", "Alpha infection", "a lone Collaborator"). A
// player reading their card learned the whole cast list and a pile of resolver
// trivia, and none of the prose was formatted for a DM.
//
// This table is the fixed, spoiler-free version: what you are, what you do, and
// the exact command. Detail stays in /help, which is opt-in and ephemeral.
// Leak rules for every line here:
//   - never name another role (no "White Werewolf", "Alpha", "Collaborator");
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
 * roleId -> { team, blurb, command }. `command` is the literal syntax (rendered
 * in inline code) or null for a passive role.
 */
export const ROLE_BRIEFS = {
  wolf: {
    blurb: 'You are a wolf. Each night the pack chooses one victim together; by day you blend in and steer the hanging.',
    command: '/maul target:<player>',
  },
  'wolf-cub': {
    blurb: 'You are a wolf. If the village kills you, the pack gets two victims the following night.',
    command: '/maul target:<player>',
  },
  collaborator: {
    blurb: 'You are on the wolves\' side but you pass as a villager. You know who the wolves are, and by day you vote with them.',
    command: null,
  },
  'wolf-shaman': {
    blurb: 'You are a wolf. Each night you can make one player look like a wolf to anyone checking.',
    command: '/frame target:<player>',
  },
  'wolf-seer': {
    blurb: 'You are a wolf. Each night you can learn exactly which role one player has.',
    command: '/sniff target:<player>',
  },
  'nightmare-wolf': {
    blurb: 'You are a wolf. Each night you can block one player, so whatever they tried does nothing.',
    command: '/haunt target:<player>',
  },
  'alpha-wolf': {
    blurb: 'You are a wolf. Once per game you can turn the pack\'s victim into a wolf instead of killing them.',
    command: '/infect target:<player>',
  },
  'silencer-wolf': {
    blurb: 'You are a wolf. Each night you can silence one player, so they cannot speak during the next day.',
    command: '/silence target:<player>',
  },
  'forger-wolf': {
    blurb: 'You are a wolf. Twice per game you can decide what role a dead player is revealed as.',
    command: '/forge target:<player> text:<role>',
  },
  'shadow-wolf': {
    blurb: 'You are a wolf. Once per game, during the day, you can make the wolves\' votes count double in that day\'s hanging.',
    command: '/eclipse',
  },
  'white-werewolf': {
    blurb: 'You pass as a wolf, but you win alone. On every third night (3, 6, 9...) you may kill a wolf instead of joining the pack.',
    command: '/betray target:<player>',
  },
  seer: {
    blurb: 'Each night you can look at one player and learn whether they are a wolf.',
    command: '/inspect target:<player>',
  },
  detective: {
    blurb: 'Each night you can name three players and learn whether any of them is a wolf.',
    command: '/investigate first:<player> second:<player> third:<player>',
  },
  doctor: {
    blurb: 'Each night you can protect one player from the night\'s kill.',
    command: '/heal target:<player>',
  },
  witch: {
    blurb: 'You hold one potion for the whole game: use it to save tonight\'s victim, or to kill someone else.',
    command: '/witch mode:<save|kill> target:<player>',
  },
  trapper: {
    blurb: 'Once per game you can arm your trap on yourself: whoever comes for you that night dies instead.',
    command: '/trap',
  },
  shaman: {
    blurb: 'Once per game you can bring a dead player back; they return on the next morning.',
    command: '/revive target:<dead player>',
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
    command: '/assassinate target:<player>',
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
    blurb: 'You win on your own. The game has to take you out on night 3, so your job is to get yourself killed.',
    command: null,
  },
  arsonist: {
    blurb: 'You are on the village side. At any time while you are alive you can douse one player with fuel. If you die, your most recently doused player goes down with you.',
    command: '/douse target:<player>',
  },
  // Ready for the parallel village role; only listed once the engine deals it.
  ...(ROLES.jesus
    ? {
        jesus: {
          blurb: 'You are a village passive. If you are killed, you rise again three nights later, and can then heal one other player each night.',
          command: '/heal target:<player>',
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
