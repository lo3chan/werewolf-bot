// Win-condition checks — Spec v2 §8.1. PURE LOGIC, no discord.js.
// Priority order (evaluated after EVERY death event: morning resolution,
// day hanging, instant /assassinate):
//   1. Insurance Fraudster Win — hanged on the Day after their rolled Night.
//   2. Mutual Destruction (0 Alive) — Draw.
//   3. Traitor Wolf Solo Win — living Traitor with no other living wolf
//      counted for village win remaining.
//   4. Village Win — 0 living Wolves, Traitor included; a living Collaborator
//      alone does NOT keep the game going.
//   5. Wolf Team Win — parity, only when no Traitor Wolf is alive.

import {
  countsAsWolfForVillageWin,
  countsForWolfParity,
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
  const { night = 0, tannerMode = 'instant', deaths = [], tannerRolls = {} } = ctx;
  const living = players.filter((p) => p.alive);

  // --- Rule 1: Insurance Fraudster Win. ONLY a hanging on the Day after
  // their rolled Night counts; any night death never wins. The board stores
  // display labels ('Instant Solo Win' / 'Shared Win on ...'), so normalise
  // both labels and the short engine modes before checking.
  const modeLabel = String(tannerMode ?? 'instant').trim();
  const tannerOff = /^off$/i.test(modeLabel) || tannerMode === false;
  const tannerShared = /^shared$/i.test(modeLabel)
    || /^shared\s+win\s+on\s+(night\s+3\s+death|rolled[-\s]night\s+hang)$/i.test(modeLabel)
    || tannerMode === true;
  const tannerInstant = /^instant(\s+solo\s+win)?/i.test(modeLabel) || modeLabel === 'true';
  if (!tannerOff && (tannerInstant || tannerShared)) {
    const fraudsterDeath = deaths.find(
      (d) => String(d.role ?? '').split(':')[0] === 'tanner' && d.cause === 'hanging' && night === Number(tannerRolls?.[d.id]),
    );
    if (fraudsterDeath) {
      return {
        over: true,
        winner: WINNERS.TANNER,
        reason: tannerShared
          ? `§8.1 rule 1 (shared mode): Insurance Fraudster was hanged on the Day after Night ${night} (their rolled night).`
          : `§8.1 rule 1: Insurance Fraudster was hanged on the Day after Night ${night} (their rolled night, instant win).`,
      };
    }
  }

  // --- Rule 2: Mutual Destruction — 0 alive => Draw (§8.1.2). ---
  if (living.length === 0) {
    return { over: true, winner: WINNERS.DRAW, reason: '§8.1 rule 2: 0 players alive — draw.' };
  }

  const whiteAlive = living.some((p) => String(p.role ?? '').split(':')[0] === 'white-werewolf');

  // --- Rule 3: Traitor Wolf Solo Win. A living Traitor with zero other
  // living wolf-team wolves counting for village win (Collaborator excluded
  // as usual, the Traitor itself excluded) wins alone.
  if (whiteAlive) {
    const otherWolves = living.filter(
      (p) => String(p.role ?? '').split(':')[0] !== 'white-werewolf' && countsAsWolfForVillageWin(String(p.role ?? '').split(':')[0]),
    ).length;
    if (otherWolves === 0) {
      return { over: true, winner: WINNERS.WHITE, reason: '§8.1 rule 3: Traitor Wolf is the only wolf-team killer remaining — Traitor Wolf wins alone.' };
    }
  }

  // --- Rule 4: Village Win — 0 living Wolves incl. White (§8.1.4). ---
  // Collaborator is excluded from the wolf count, so Collaborator-alone
  // still ends the game as a Village win.
  const wolvesAlive = living.filter((p) => countsAsWolfForVillageWin(p.role)).length;
  if (wolvesAlive === 0) {
    return { over: true, winner: WINNERS.VILLAGE, reason: '§8.1 rule 4: 0 living Wolves (Collaborator alone does not block Village win).' };
  }

  // --- Rule 5: Wolf Team Win — parity (§8.1.5). Cannot fire while a
  // Traitor Wolf lives (the pack cannot win under a living Traitor).
  // Traitor is excluded from the wolf count while alive; everyone else alive
  // (villagers, neutrals, and a living White) counts as non-Wolves.
  const parityWolves = living.filter((p) => countsForWolfParity(p.role)).length;
  const nonWolves = living.length - parityWolves;
  if (!whiteAlive && parityWolves > 0 && parityWolves >= nonWolves) {
    return { over: true, winner: WINNERS.WOLVES, reason: `§8.1 rule 5: wolf-team parity ${parityWolves} >= ${nonWolves} non-Wolves.` };
  }

  return { over: false, winner: null, reason: 'No win condition met — game continues.' };
}
