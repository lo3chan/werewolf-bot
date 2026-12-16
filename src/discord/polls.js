// src/discord/polls.js — Day Phase hanging poll logic.
//
// Spec §5.1 ("Day Phase: Hanging Poll"): persistent poll in #village-square
// listing all @Alive players; "Minimum 2 total votes required on the leading
// candidate"; "If two or more candidates tie for first place, no one is
// hanged (default)"; vote weights — "Mayor vote counts as 2", and "If Shadow
// Wolf activates /eclipse during the day, the poll immediately hides voter
// identities and every living Wolf's vote counts as 2 for that day."
// Spec §4.1 (Shadow Wolf /eclipse): "1/game, Day Phase only. Forces the
// active hanging poll into anonymous mode and temporarily gives all living
// Wolves 2x vote weight for that single day."
// Spec §8.2 (Assassin): "Cancels any active Day vote cast by the victim,
// removes the victim from the active Hanging Poll".
//
// Pure functions only (no Discord I/O): the live layer renders `options`
// into buttons/dropdowns and feeds voter selections back into
// `resolveHangingPoll`. Unit-testable with plain objects.

export const MAYOR_WEIGHT = 2;
export const ECLIPSE_WOLF_WEIGHT = 2;
export const MIN_VOTES_DEFAULT = 2;
export const KILL_NO_ONE_ID = 'kill-no-one';
export const KILL_NO_ONE_LABEL = 'Kill No One';

function toId(entry) {
  return typeof entry === 'string' ? entry : entry?.id;
}

function toSet(value) {
  if (!value) return new Set();
  if (value instanceof Set) return new Set(value);
  return new Set(value);
}

/**
 * Spec §5.1 — build the day's hanging poll.
 *
 * @param {Array<string|{id:string}>} alivePlayers eligible candidates/voters
 * @param {{anonymous?:boolean, eclipseActive?:boolean, mayorId?:string|null,
 *          wolvesSet?:Set<string>|Array<string>}} [opts]
 * @returns {{options:string[], weights:Record<string,number>, anonymous:boolean,
 *           eclipseActive:boolean}}
 */
export function buildHangingPoll(alivePlayers, opts = {}) {
  const {
    anonymous = false,
    eclipseActive = false,
    mayorId = null,
    wolvesSet = new Set(),
  } = opts;
  const players = (alivePlayers ?? []).map(toId).filter(Boolean);
  // Explicit no-hanging option on every ballot: if it leads the weighted
  // tally, nobody is hanged; a tie still follows the board tie rule.
  const options = [...players, KILL_NO_ONE_ID];
  const wolves = toSet(wolvesSet);
  const weights = {};
  for (const id of players) {
    let w = 1;
    // Spec §5.1: Mayor vote always counts double (independent of eclipse).
    if (mayorId != null && id === mayorId) w = MAYOR_WEIGHT;
    // Spec §4.1: eclipse gives every living Wolf 2x weight that day only.
    if (eclipseActive && wolves.has(id)) w = Math.max(w, ECLIPSE_WOLF_WEIGHT);
    weights[id] = w;
  }
  // Spec §4.1: eclipse forces anonymous mode.
  return { options, weights, anonymous: anonymous || eclipseActive, eclipseActive };
}

/**
 * Spec §4.1 — apply a Shadow Wolf /eclipse to an already-built day poll (or
 * raw weights map): forces anonymous + 2x weight for living wolves.
 * "That single day" only: returns a NEW object; the caller's original poll/
 * weights are never mutated, so the next day starts clean automatically.
 *
 * @param {{options?:string[],weights?:Record<string,number>,anonymous?:boolean}|Record<string,number>} pollOrWeights
 * @param {Set<string>|Array<string>} wolvesSet living wolf ids
 * @returns {{weights:Record<string,number>, anonymous:true}} fresh eclipse view
 */
export function applyEclipse(pollOrWeights, wolvesSet) {
  const wolves = toSet(wolvesSet);
  const base =
    pollOrWeights && typeof pollOrWeights === 'object' && 'weights' in pollOrWeights
      ? pollOrWeights.weights ?? {}
      : pollOrWeights ?? {};
  const weights = {};
  for (const [id, w] of Object.entries(base)) {
    weights[id] = wolves.has(id) ? ECLIPSE_WOLF_WEIGHT : w;
  }
  // Wolves present in the set but missing from the map still get weight 2.
  for (const id of wolves) {
    if (!(id in weights)) weights[id] = ECLIPSE_WOLF_WEIGHT;
  }
  return { weights, anonymous: true };
}

/** Normalize votes (plain object or Map) to a plain object voter->target. */
function normalizeVotes(votes) {
  if (!votes) return {};
  if (votes instanceof Map) return Object.fromEntries(votes);
  if (Array.isArray(votes)) return Object.fromEntries(votes);
  return { ...votes };
}

/**
 * Spec §5.1 — resolve the hanging poll with weighted tally.
 *
 * @param {Record<string,string>|Map<string,string>} votes voterId -> targetId
 * @param {Record<string,number>} [weights] voterId -> weight (default 1)
 * @param {{minVotes?:number}} [opts] default minVotes 2 per §5.1 threshold
 * @returns {{hangedId:string|null, tie:boolean,
 *           reason:'min-threshold'|'tie-no-lynch'|'winner',
 *           tally:Record<string,number>}}
 */
export function resolveHangingPoll(votes, weights = {}, { minVotes = MIN_VOTES_DEFAULT } = {}) {
  const flat = normalizeVotes(votes);
  const tally = {};
  for (const [voter, target] of Object.entries(flat)) {
    if (!target) continue;
    tally[target] = (tally[target] ?? 0) + (weights[voter] ?? 1);
  }
  const entries = Object.entries(tally);
  if (entries.length === 0) {
    return { hangedId: null, tie: false, reason: 'min-threshold', tally };
  }
  let best = -Infinity;
  for (const [, total] of entries) if (total > best) best = total;
  // Spec §5.1 threshold: minimum 2 total votes on the leader.
  if (best < minVotes) {
    return { hangedId: null, tie: false, reason: 'min-threshold', tally };
  }
  const leaders = entries.filter(([, total]) => total === best).map(([id]) => id);
  // Spec §5.1 ties: "no one is hanged (default)".
  if (leaders.length > 1) {
    return { hangedId: null, tie: true, reason: 'tie-no-lynch', tally, leaders };
  }
  // Explicit "Kill No One" leader: the ballot resolves with no hanging.
  if (leaders[0] === KILL_NO_ONE_ID) {
    return { hangedId: null, tie: false, reason: 'no-kill', tally };
  }
  return { hangedId: leaders[0], tie: false, reason: 'winner', tally };
}

/**
 * Spec §8.2 (Assassin instant kill mid-phase): "Cancels any active Day vote
 * cast by the victim, removes the victim from the active Hanging Poll".
 * Also drops pending votes *for* the victim so the tally can never elect a
 * dead player. Clone-on-entry: returns a NEW poll object (fresh options
 * array, fresh weights object, fresh votes object-or-Map preserving the
 * input votes shape); the input poll is never mutated. Consistent with
 * non-mutating applyEclipse.
 *
 * Poll shape: `{ options:string[], weights?:Record, votes?:Record }`.
 * Extra keys (e.g. anonymous, eclipseActive) are carried over by value.
 *
 * @param {{options:string[], weights?:Record<string,number>, votes?:Record<string,string>|Map<string,string>}} poll
 * @param {string} victimId assassinated player id
 * @returns a new poll object with the victim removed
 */
export function removeFromPoll(poll, victimId) {
  if (!poll || typeof poll !== 'object') throw new Error('removeFromPoll: poll is required.');
  const out = { ...poll };
  out.options = Array.isArray(poll.options)
    ? poll.options.filter((id) => id !== victimId)
    : [];
  const weights = poll.weights ? { ...poll.weights } : {};
  delete weights[victimId];
  out.weights = weights;
  if (poll.votes instanceof Map) {
    const votes = new Map(poll.votes);
    votes.delete(victimId);
    for (const [voter, target] of [...votes.entries()]) {
      if (target === victimId) votes.delete(voter);
    }
    out.votes = votes;
  } else {
    const votes = poll.votes ? { ...poll.votes } : {};
    delete votes[victimId];
    for (const [voter, target] of Object.entries(votes)) {
      if (target === victimId) delete votes[voter];
    }
    out.votes = votes;
  }
  return out;
}
