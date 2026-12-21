// src/social/roleDescriptions.js - player-facing role descriptions.
//
// One compact, detailed paragraph per role, written for the pinned initial
// role-composition post and reused by /help role:<name>. Each entry covers the
// team/win condition, what the role does at night, its key limits (once per
// game, every Nth night, charges) and any major passive.
//
// Length budget: 2 sentences, 110-160 characters, so a 15-player game with
// a dozen distinct roles still fits Discord's 2000-character post cap.
//
// Content rules: plain ASCII prose in the bot's voice; no player data, no
// Discord ids, no spec markers, no config keys or internal identifiers and no
// markdown headings. Mechanics mirror src/engine/roles.js, src/engine/resolver.js
// and ROLES.md - do not invent powers here.
//
// tests/role-descriptions.test.mjs enforces coverage of every engine role plus
// `jesus` (arriving from the parallel village-role work) and the length/hygiene
// rules above.

import { getRole } from '../engine/roles.js';

export const ROLE_DETAILS = Object.freeze({
  wolf: 'Wolf team: maul one living player and win at parity. Each night the pack votes together in #wolf-den to choose the victim.',
  'wolf-cub': 'Wolf team; maul with the pack nightly. If you die, the pack gets two maul targets on the very next night only, then back to one.',
  collaborator: 'You win with the Wolf Team and know the wolves via /myrole. You read as Not a Wolf, lack #wolf-den, and never keep the game alive alone.',
  'wolf-shaman': 'Wolf team. Day or night, stick a frame on one player: reads Wolf to Seer and Detective until switched or removed, even if you die. Wolf Seer is not fooled; framing a Wolf is a no-op.',
  'wolf-seer': 'Wolf team. Each night, besides the maul, sniff one living player to learn their exact role, unfooled by framing. A haunt blocks the result.',
  'nightmare-wolf': 'Wolf team. Each night, besides the maul, haunt one living player so their personal action does nothing. Usable every other night.',
  'alpha-wolf': 'You are a Wolf. Once per game, instead of the pack maul, you can infect one living player: they become a Wolf at dawn.',
  'monster-hunter': 'Village: win when every Wolf is dead. Wolf mauls and infection cannot remove you. Each night predict the pack target; two correct picks in a row kill a wolf.',
  martyr: 'Village: win when every Wolf is dead. Once per game at night, take the pack maul meant for someone else; a heal or ward can still save you.',
  'silencer-wolf': 'Wolf team. Each night, besides the maul, silence one player from #village-square and /rumor next Day. Usable every 3 nights.',
  'forger-wolf': 'Wolf team. Twice per game, besides the maul, forge a death reveal: replace their last words or hide their role as Mangled Beyond Recognition.',
  'shadow-wolf': 'Wolf team. Once per game by Day, bring an eclipse: that Day\'s hanging ballot is anonymous and every living Wolf\'s vote counts double.',
  'white-werewolf': 'Traitor Wolf: you pass as a Wolf and maul with the pack, but win alone once every other Wolf is dead. From Night 2, once per game, you may betray one fellow Wolf; a heal or ward blocks it.',
  tanner: 'Insurance Fraudster, neutral solo: you privately roll 1d4 (Night 1-4) at game start, and only you learn it. You win only if hanged on the Day after that rolled Night.',
  seer: 'Village: win when every Wolf is dead. Each night inspect one living player and learn Wolf or Not a Wolf; a haunt blocks it.',
  detective: 'Village: win when every Wolf is dead. Each night name three living players (yourself allowed) and learn Yes if at least one is a Wolf, but not which.',
  doctor: 'Village: win when every Wolf is dead. Each night heal one player from maul and betrayal, but never the same target twice in a row; a heal cannot stop an infection.',
  witch: 'Village: win when every Wolf is dead. One charge total: free Ward placement (never yourself) or an unblockable Curse hiding the victim role publicly; only you learn the true role.',
  trapper: 'Village: win when every Wolf is dead. Once per game, trap yourself at night: a maul or infection on you fails and kills an attacking Wolf; a Witch curse ignores it.',
  shaman: 'Village: win when every Wolf is dead. Once per game at night, revive a dead player at Morning Start; a mentor\'s heir returns as a Villager.',
  mason: 'Village: win when every Wolf is dead. You share #mason-lodge with the other Masons (pairs or trios) and read Not a Wolf.',
  psychic: 'Village: win when every Wolf is dead. Each Day you get anonymous, name-stripped snippets of #wolf-den talk by DM, delayed 15 to 45 minutes.',
  mayor: 'Village: win when every Wolf is dead. You have no night action, but your vote in the Day hanging ballot counts as two while you live.',
  assassin: 'Village: win when every Wolf is dead. Once per game, in any phase, assassinate one living player instantly; you then become a plain Villager.',
  necromancer: 'Village: win when every Wolf is dead. You have no night action, but while alive you can read and write in #graveyard with the dead.',
  drunk: 'Village: win when every Wolf is dead. You look like a plain Villager until Night 3 (or the set night), when you awaken into the first free role from a pool.',
  apprentice: 'Village: win when every Wolf is dead. You have no power of your own; if your mentor dies for good, you take over their role and win condition.',
  villager: 'Village: win when every Wolf is dead. You have no night action; your weapons are your Day hanging vote and your voice in #village-square.',
  arsonist: 'Village: win when every Wolf is dead. You can douse one player by day or night; if you die while they live, they die too.',
  jesus: 'Village passive: if killed, you rise again at the dawn three nights later. After returning, you can heal one other living player each night like a Doctor.',
});

const UNKNOWN_DESCRIPTION = 'Ask an admin - this role has no description yet.';

function baseRoleId(value) {
  const raw = value && typeof value === 'object' ? value.id ?? value.role ?? '' : value;
  return String(raw ?? '').split(':')[0].trim().toLowerCase();
}

/**
 * Player-facing description for a role. When `mentor` is supplied (the
 * Apprentice case), a closing sentence names the mentor role they inherit.
 * Unknown roles degrade to a neutral fallback instead of throwing.
 */
export function detailedRoleDescription(roleId, { mentor = null } = {}) {
  const id = baseRoleId(roleId);
  const description = ROLE_DETAILS[id];
  if (!description) return UNKNOWN_DESCRIPTION;
  if (!mentor) return description;
  const mentorId = baseRoleId(mentor);
  const mentorName = getRole(mentorId)?.name ?? mentorId;
  if (!mentorName) return description;
  return `${description} Your mentor is the ${mentorName}.`;
}
