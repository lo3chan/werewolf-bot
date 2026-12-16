// Win-condition checks — Spec v2 §8.1. PURE LOGIC, no discord.js.
// Priority order (evaluated after EVERY death event: morning resolution,
// day hanging, instant /assassinate):
//   1. Tanner Instant Win — Tanner dies on Night 3 (instant mode on).
//   2. Mutual Destruction (0 Alive) — Draw.
//   3. White Werewolf Solo Win — only living player (or White + 1 non-Wolf
//      on a betray night: every third night, 3, 6, 9...).
//   4. Village Win — 0 living Wolves, White included; a living Collaborator
//      alone does NOT keep the game going.
//   5. Wolf Team Win — living wolf-team members (excluding White while White
//      is alive) >= living non-Wolves.

import {
  countsAsWolfForVillageWin,
  countsForWolfParity,
  isBetrayNight,
  isWolfTeamMember,
} from './roles.js';

export const WINNERS = Object.freeze({
  TANNER: 'tanner',
  DRAW: 'draw',
  WHITE: 'white',
  VILLAGE: 'village',
  WOLVES: 'wolves',
});

/**
 * @param {Array<{id:string, role:string, alive:boolean}>} players
 * @param {{night?:number, tannerMode?:string, deaths?:Array<{id:string, role:string}>}} ctx
 *   tannerMode: 'instant' (default, §3.1/§8.1) | 'shared' | 'off'.
 *   deaths: players who died in the triggering event (need role at death).
 * @returns {{over:boolean, winner:string|null, reason:string}}
 */
export function checkWin(players, ctx = {}) {
  const { night = 0, tannerMode = 'instant', deaths = [] } = ctx;
  const living = players.filter((p) => p.alive);

  // --- Rule 1: Tanner Instant Win (§8.1.1). Only on Night 3 per spec. ---
  if ((tannerMode === 'instant' || tannerMode === 'shared' || tannerMode === true) && night === 3) {
    if (deaths.some((d) => d.role === 'tanner')) {
      return {
        over: true,
        winner: WINNERS.TANNER,
        reason: tannerMode === 'shared'
          ? '§8.1 rule 1 (shared mode): Tanner died on Night 3.'
          : '§8.1 rule 1: Tanner died on Night 3 (instant win).',
      };
    }
  }

  // --- Rule 2: Mutual Destruction — 0 alive => Draw (§8.1.2). ---
  if (living.length === 0) {
    return { over: true, winner: WINNERS.DRAW, reason: '§8.1 rule 2: 0 players alive — draw.' };
  }

  const whiteAlive = living.some((p) => p.role === 'white-werewolf');

  // --- Rule 3: White Werewolf Solo Win (§8.1.3). ---
  if (whiteAlive && living.length === 1) {
    return { over: true, winner: WINNERS.WHITE, reason: '§8.1 rule 3: White Werewolf is the only living player.' };
  }
  if (whiteAlive && living.length === 2 && isBetrayNight(night)) {
    const other = living.find((p) => p.role !== 'white-werewolf');
    // Last 2 = White + 1 non-Wolf on a betray night (every third night): White wins solo.
    if (other && !isWolfTeamMember(other.role)) {
      return { over: true, winner: WINNERS.WHITE, reason: '§8.1 rule 3: White + 1 non-Wolf remain on a betray night (every third night).' };
    }
  }

  // --- Rule 4: Village Win — 0 living Wolves incl. White (§8.1.4). ---
  // Collaborator is excluded from the wolf count, so Collaborator-alone
  // still ends the game as a Village win.
  const wolvesAlive = living.filter((p) => countsAsWolfForVillageWin(p.role)).length;
  if (wolvesAlive === 0) {
    return { over: true, winner: WINNERS.VILLAGE, reason: '§8.1 rule 4: 0 living Wolves (Collaborator alone does not block Village win).' };
  }

  // --- Rule 5: Wolf Team Win — parity (§8.1.5). ---
  // White is excluded from the wolf count while alive; everyone else alive
  // (villagers, neutrals, and a living White) counts as non-Wolves.
  const parityWolves = living.filter((p) => countsForWolfParity(p.role)).length;
  const nonWolves = living.length - parityWolves;
  if (parityWolves > 0 && parityWolves >= nonWolves) {
    return { over: true, winner: WINNERS.WOLVES, reason: `§8.1 rule 5: wolf-team parity ${parityWolves} >= ${nonWolves} non-Wolves.` };
  }

  return { over: false, winner: null, reason: 'No win condition met — game continues.' };
}
