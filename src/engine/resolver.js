// Night-phase deterministic resolution — Spec v2 §5.2 (13 steps, EXACT order).
// PURE LOGIC, no discord.js. Fully unit-testable.
//
// resolveNight(state, actions):
//   state = {
//     players: [{ id, role, alive, mentor? }],   // mutated in place
//     night: number,
//     config: { drunkAwakenNight=3, tannerMode='instant', doctorRepeatHeal=false,
//               trapperCharges=1, alphaDoubleAgent=false, whiteWerewolfMode?... },
//     flags: { cubBonusArmed?, dousedBy?, framed?, lastHeal?, trapperUsed?,
//              witchUsed? (userId -> 'curse'|'ward'), witchWards? (witchId -> targetId), betrayUsed? (userId -> true), tannerRolls? (userId -> rolled night), shamanUsed?, mentorReplaced?, cubBonusNext?... },
//   }
//   actions = {
//     mauls: [targetId],            // pack vote result (≤2 when cub bonus armed)
//     infect: { alphaId?, target } | null,  // replaces the pack maul (§5.2 st6)
//     haunts: id | [ids],           // Nightmare Wolf roleblocks
//     frames: id | [ids],           // Wolf Shaman frames
//     sniffs: {actor,target} | [...], inspects: {...}|[...],
//     investigates: {actor,targets:[3]} | [...],
//     heals: {actor,target} | [...], witch: {actor, mode:'ward'|'curse', target?} | [...],
//     trapArmed: actorId,           // Trapper self-trap (§4.2)
//     revives: {actor,target} | [...],
//     betray: {actor,target} | [...],       // Traitor Wolf, once per game, any night from Night 2
//     douseUpdates: [{actor,target}] | {...},
//     forges: [{actor,target,text,mode?}],
//     silences: id | [ids], eclipse?: ignored (day-only, §4.1 Shadow Wolf)
//     predictions: {actor,target} | [...]  (Monster Hunter /predict, compared
//                with the pack's ORIGINAL primary maul target)
//     martyrs: actorId | {actor} | [...]  (Martyr sacrifice; no target)
//   state.rng?: () => number in [0,1) — Hunter hound target pick (default Math.random)
//   results.hunter: [{hunterId,predictedId,correct,streak,hound,killedId,reason}]
//   results.maulFoughtOff: [{targetId}]  (pack maul on the Monster Hunter)
//   results.infectionFailed: [{alphaId,targetId,reason}] (one per failed attempt)
//   results.martyrSaved: [{martyrId,savedId}]
//   }
// Returns { deaths, conversions, promotions, revived, results, silenced,
//           forgedApplied, win, audit } with an audit entry per step.

import { checkWin } from './wincheck.js';
import { apprenticeMentorOf } from './autobalance.js';
import { detectsAsWolf, hasDenAccess, canAlphaInfectTarget, getRole, FRAME_CLEAR_ID } from './roles.js';

// §8.2 "Drunk Pool Exhaustion": awaken into a random *unallocated*
// Village/Neutral role; if every pool role is already in play -> Villager.
// Deterministic (first-free) so resolution stays unit-testable.
const DRUNK_POOL = Object.freeze([
  'seer', 'detective', 'doctor', 'witch', 'trapper', 'shaman',
  'psychic', 'mayor', 'necromancer', 'mason', 'tanner', 'arsonist',
]);

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

function livingRole(players, role) {
  return players.find((p) => p.alive && p.role === role);
}

function mentorOf(player) {
  if (player.mentor) return player.mentor;
  const m = apprenticeMentorOf(player.role);
  return m || null;
}

export function resolveNight(state, actions = {}) {
  const audit = [];
  const deaths = [];
  const conversions = [];
  const promotions = [];
  const revived = [];
  const results = { seer: {}, detective: {}, wolfSeer: {}, saved: [], witch: [], hunter: [], maulFoughtOff: [], infectionFailed: [], martyrSaved: [] };
  const silenced = [];
  const forgedApplied = [];
  const markSaved = (target) => {
    if (target != null && !results.saved.includes(target)) results.saved.push(target);
  };

  const night = state.night ?? 1;
  const config = {
    drunkAwakenNight: 3, // §3.1 default Night 3
    tannerMode: 'instant', // §3.1/§8.1
    doctorRepeatHeal: false, // §3.1 toggle; false = classic no-repeat
    trapperCharges: 1, // §3.1 default 1/game
    alphaDoubleAgent: true, // default: infected Mason keeps #mason-lodge as a double agent
    forgerMode: 'Replace Last Words', // §3.1: what a forge does to the reveal
    ...(state.config ?? {}),
  };
  state.flags = state.flags ?? {};
  const F = state.flags;
  F.dousedBy = F.dousedBy ?? {}; // { arsonistId: targetId } — persistent §4.3
  F.mentorReplaced = F.mentorReplaced ?? {}; // { mentorRole: true } — §8.2
  F.trapperUsed = F.trapperUsed ?? {};
  if (!F.witchUsed || typeof F.witchUsed !== 'object') F.witchUsed = {}; // userId -> 'curse'|'ward' (the one charge)
  if (!F.witchWards || typeof F.witchWards !== 'object') F.witchWards = {}; // witchUserId -> targetId (free, moveable)
  if (!F.betrayUsed || typeof F.betrayUsed !== 'object') F.betrayUsed = {}; // Traitor Wolf betrayals spent
  if (!F.tannerRolls || typeof F.tannerRolls !== 'object') F.tannerRolls = {}; // Insurance Fraudster rolled nights
  F.shamanUsed = F.shamanUsed ?? {};
  if (!F.hunterStreak || typeof F.hunterStreak !== 'object') F.hunterStreak = {}; // Monster Hunter id -> 1 (2 resolves immediately)
  if (!F.martyrUsed || typeof F.martyrUsed !== 'object') F.martyrUsed = {}; // Martyr id -> true
  const rngFn = typeof state.rng === 'function' ? state.rng : Math.random;
  const clampRng = () => { const v = Number(rngFn()); return Number.isFinite(v) ? Math.min(0.999999, Math.max(0, v)) : 0; };
  const predictions = asArray(actions.predictions).map((p) => (typeof p === 'string' ? { actor: null, target: p } : p)).filter(Boolean);
  const martyrActors = asArray(actions.martyrs).map((m) => (typeof m === 'string' ? m : m?.actor)).filter(Boolean);
  let martyrActiveId = null;
  let originalMaulPrimary = null;
  const infectionAttempted = !!actions.infect;

  const step = (n, event, detail) => audit.push({ step: n, event, detail });

  const byId = new Map(state.players.map((p) => [p.id, p]));
  const aliveAtStart = new Set(state.players.filter((p) => p.alive).map((p) => p.id));
  const wasAlive = (id) => aliveAtStart.has(id);
  const isAlive = (id) => byId.has(id) && byId.get(id).alive;

  const markDead = (id, cause, st) => {
    const p = byId.get(id);
    if (!p || !p.alive) return false;
    // Witch ward trigger: protections already ran before markDead, so reaching
    // here means the victim would die - unless a ward spends its charge to
    // save them. Curses ignore wards. Only current-role witches with an
    // unspent charge trigger; the first eligible caster (insertion order)
    // consumes theirs and the victim lives.
    if (cause !== 'curse' && cause !== 'hunter') {
      for (const [caster, warded] of Object.entries(F.witchWards)) {
        if (String(warded) !== String(id)) continue;
        const casterPlayer = byId.get(caster);
        if (!casterPlayer || casterPlayer.role !== 'witch' || F.witchUsed[caster]) continue;
        delete F.witchWards[caster];
        F.witchUsed[caster] = 'ward';
        markSaved(id);
        results.witch.push({ actorId: caster, mode: 'ward', targetId: id, role: String(p.role).split(':')[0] });
        step(st, 'witch-ward-trigger', `Witch ward from ${caster} saved ${id} (charge spent).`);
        return false;
      }
    }
    // The victim actually dies: clean any wards pointing at them.
    for (const [caster, warded] of Object.entries(F.witchWards)) {
      if (String(warded) === String(id)) delete F.witchWards[caster];
    }
    p.alive = false;
    deaths.push({ id, role: p.role, cause, night });
    step(st, 'death', `${id} (${p.role}) died — cause: ${cause}.`);
    return true;
  };

  // ---- Step 1: Drunk Awakening (§5.2.1) ----
  if (night === config.drunkAwakenNight) {
    for (const p of state.players) {
      if (!p.alive || p.role !== 'drunk') continue;
      const taken = new Set(state.players.map((q) => q.role));
      const free = DRUNK_POOL.find((r) => !taken.has(r));
      const to = free ?? 'villager'; // §8.2 pool exhaustion -> Villager
      conversions.push({ id: p.id, from: 'drunk', to, kind: 'awaken' });
      p.role = to;
      step(1, 'awaken', `${p.id} awakened Drunk -> ${to}${free ? '' : ' (pool exhausted)'}.`);
    }
  } else {
    step(1, 'awaken', `Night ${night} != awaken night ${config.drunkAwakenNight}; no awakening.`);
  }

  // ---- Step 2: Roleblocks — Nightmare Wolf /haunt (§5.2.2, §4.1) ----
  // Cancels the victim's pending personal night action (Seer, Detective,
  // Doctor, Witch, Trapper, Shaman, frame/sniff/silence, White /betray...).
  // Pack maul / Alpha infect are team actions and are NOT cancelled by
  // haunting a single voter (the haunt targets personal actions).
  const blocked = new Set();
  {
    const haunters = state.players.filter((p) => p.alive && p.role === 'nightmare-wolf');
    for (const t of asArray(actions.haunts)) {
      if (haunters.length === 0) { step(2, 'haunt-ignored', `No living Nightmare Wolf; haunt on ${t} ignored.`); continue; }
      if (!wasAlive(t)) { step(2, 'haunt-ignored', `Haunt target ${t} not alive at night start.`); continue; }
      blocked.add(t);
      step(2, 'roleblock', `${t} is haunted — personal night action cancelled.`);
    }
    if (asArray(actions.haunts).length === 0) step(2, 'roleblock', 'No haunts submitted.');
  }

  // ---- Step 3: Framing — Wolf Shaman /frame (§5.2.3) ----
  // The frame is STICKY: a target stays framed across nights until the Framer
  // switches it to someone else or removes it (FRAME_CLEAR_ID). A night with
  // no frame submission leaves the frame exactly where it is. Because the
  // frame is the role's one lasting effect, it is not erased if the Framer
  // dies; only a living Framer can switch or remove it (or a day-time pick
  // made while alive, even if the Framer died before nightfall).
  // Target registers as Wolf to Seer AND Detective; Wolf Seer Sniff still sees
  // the exact role. Framing a Wolf/Collaborator does not invert anything (§8.2).
  //
  // Round-1 review fixes (A1-A3):
  //  - A1: seed pruning — only string ids in F.framed naming a CURRENTLY
  //    LIVING player survive; the rest is dropped and audited. A framed corpse
  //    must not hold the sticky slot forever or be re-framed after a revive.
  //  - A2: frame entries may be strings (legacy), {target}/{targetId} objects,
  //    or runtime pairs {actor, target, dayPick}. Legacy entries are honored
  //    when any living Framer exists and at least one is not blocked.
  //  - A3: entries are processed sequentially; last writer wins. An invalid
  //    pick from a valid actor (missing/dead/self) clears the frame instead
  //    of silently retaining the previous target.
  const livingPlayerIds = new Set(state.players.filter((p) => p.alive).map((p) => p.id));
  const framed = new Set();
  let seedDropped = false;
  for (const id of Array.isArray(F.framed) ? F.framed : []) {
    if (typeof id === 'string' && livingPlayerIds.has(id)) framed.add(id);
    else seedDropped = true;
  }
  if (seedDropped) step(3, 'frame-cleared', 'Sticky frame cleared — target is no longer alive.');
  {
    const frames = asArray(actions.frames);
    const framers = state.players.filter((p) => p.alive && p.role === 'wolf-shaman');
    const frameActorOf = (raw) => {
      if (typeof raw === 'string') return null;
      return raw?.actor ?? raw?.actorId ?? null;
    };
    const frameTargetOf = (raw) => (
      typeof raw === 'string' ? raw : raw?.target ?? raw?.targetId ?? ''
    );
    const isDayPick = (raw) => typeof raw === 'object' && raw !== null && raw.dayPick === true;
    // A named action is admissible when its actor is a living Framer, or a
    // day-time pick by a Framer who was alive at submit time but has since
    // died (honored per A2 so day Remove/switch is not silently voided).
    const canFrame = (actor) => {
      const p = byId.get(actor);
      if (!p || p.role !== 'wolf-shaman') return 'unknown';
      if (p.alive) return blocked.has(actor) ? 'blocked' : 'ok';
      return 'dead';
    };
    let acted = false;
    for (const raw of frames) {
      const actor = frameActorOf(raw);
      const t = String(frameTargetOf(raw) ?? '');
      if (actor != null) {
        const verdict = canFrame(actor);
        if (verdict === 'unknown') {
          step(3, 'frame-ignored', `Frame action from non-Framer ${actor} ignored.`);
          continue;
        }
        if (verdict === 'dead' && !isDayPick(raw)) {
          step(3, 'frame-ignored', `Frame action from ${actor}, a dead Framer, ignored.`);
          continue;
        }
        if (verdict === 'blocked') {
          step(3, 'frame-blocked', `Framer ${actor} haunted; sticky frame unchanged.`);
          continue;
        }
        // verdict 'ok', or a honored day pick from a now-dead Framer.
      } else {
        // Actorless legacy entry: any living Framer can drive it.
        if (framers.length === 0) {
          step(3, 'frame-ignored', 'No living Wolf Shaman; sticky frame unchanged.');
          continue;
        }
        if (framers.every((f) => blocked.has(f.id))) {
          step(3, 'frame-blocked', 'Framer haunted; sticky frame unchanged.');
          continue;
        }
      }
      acted = true;
      if (t === FRAME_CLEAR_ID) {
        framed.clear();
        step(3, 'frame-cleared', 'Framer removed the sticky frame.');
        continue;
      }
      // A pick. Self-frame is rejected for engine/runtime parity; a dead or
      // missing target cannot be framed either. Either way the valid actor
      // tried to move the frame, so the stale target is cleared.
      if (actor != null && String(t) === String(actor)) {
        framed.clear();
        step(3, 'frame-ignored', `Frame target ${t} is the Framer themselves; sticky frame cleared.`);
        continue;
      }
      if (!t || !wasAlive(t)) {
        framed.clear();
        step(3, 'frame-ignored', `Frame target ${t || '(none)'} not alive; sticky frame cleared.`);
        continue;
      }
      framed.clear();
      framed.add(String(t));
      step(3, 'frame', `${t} framed — sticky: reads as Wolf until switched or removed.`);
    }
    if (!acted) {
      step(3, 'frame-persist', framed.size > 0 ? `Sticky frame remains on ${[...framed].join(', ')}.` : 'No sticky frame set.');
    }
    F.framed = [...framed];
  }

  // ---- Step 4: Trapper Arming (§5.2.4) ----
  const armed = new Set();
  {
    const actor = actions.trapArmed;
    if (actor != null) {
      const p = byId.get(actor);
      const used = F.trapperUsed[actor] ?? 0;
      if (!p || !wasAlive(actor) || p.role !== 'trapper') step(4, 'trap-ignored', `${actor} is not a living Trapper.`);
      else if (blocked.has(actor)) step(4, 'trap-blocked', `${actor} haunted — trap fails.`);
      else if (used >= config.trapperCharges) step(4, 'trap-ignored', `${actor} has no charges left (${used}/${config.trapperCharges}).`);
      else {
        armed.add(actor);
        F.trapperUsed[actor] = used + 1;
        step(4, 'trap-armed', `${actor} armed a self-trap (charge ${used + 1}/${config.trapperCharges}).`);
      }
    } else step(4, 'trap-armed', 'No trap armed.');
  }

  // ---- Step 5: Protections — Doctor /heal + Witch ward placement (§5.2.5) ----
  // Both block the pack maul and White betray on the target. Alpha infection
  // is a conversion, not a kill, so neither protection stops it.
  const protectedSet = new Set();
  {
    for (const h of asArray(actions.heals)) {
      const { actor, target } = h;
      const doc = byId.get(actor);
      const canHeal = doc && wasAlive(actor) && (doc.role === 'doctor' || (doc.role === 'jesus' && doc.resurrected === true));
      if (!canHeal) { step(5, 'heal-ignored', `${actor} is not a living Doctor or risen Jesus.`); continue; }
      if (blocked.has(actor)) { step(5, 'heal-blocked', `Doctor ${actor} haunted — heal cancelled.`); continue; }
      if (!wasAlive(target)) { step(5, 'heal-ignored', `Heal target ${target} not alive.`); continue; }
      // §3.1 Doctor consecutive same-target rule.
      if (!config.doctorRepeatHeal && F.lastHeal && F.lastHeal.actor === actor && F.lastHeal.target === target) {
        step(5, 'heal-ignored', `Doctor ${actor} repeat-heal on ${target} disallowed by config.`);
        continue;
      }
      protectedSet.add(target);
      F.lastHeal = { actor, target };
      step(5, 'heal', `Doctor ${actor} protects ${target}.`);
    }
    for (const w of asArray(actions.witch)) {
      if (String(w?.mode ?? '').trim().toLowerCase() !== 'ward') continue;
      const { actor, target } = w;
      const wd = byId.get(actor);
      if (!wd || !wasAlive(actor) || wd.role !== 'witch') step(5, 'witch-ward-ignored', `${actor} is not a living Witch.`);
      else if (blocked.has(actor)) step(5, 'witch-ward-ignored', `Witch ${actor} haunted - ward ignored (any existing ward stays).`);
      else if (F.witchUsed[actor]) step(5, 'witch-ward-ignored', `Witch ${actor} charge already spent (${F.witchUsed[actor]}).`);
      else if (!target || !wasAlive(target)) step(5, 'witch-ward-ignored', `Witch ward target ${target ?? 'none'} not alive.`);
      else {
        F.witchWards[actor] = target; // FREE: the charge is spent only when the ward triggers.
        step(5, 'witch-ward', `Witch ${actor} wards ${target} (free; re-submitting moves the ward).`);
      }
    }
    if (asArray(actions.heals).length === 0 && !asArray(actions.witch).some((x) => String(x?.mode ?? '').trim().toLowerCase() === 'ward')) step(5, 'protect', 'No protections submitted.');
  }

  // ---- Step 6: Wolf Pack Action — Infect OR Maul (§5.2.6) ----
  {
    const infect = actions.infect;
    const cubBonus = !!F.cubBonusArmed;
    if (infect) {
      // Martyr activation spends its charge even on an infection night; no redirect.
      for (const mid of martyrActors) {
        const mp = byId.get(mid);
        if (!mp || !wasAlive(mid) || String(mp.role).split(':')[0] !== 'martyr') { step(6, 'martyr-ignored', `${mid} is not a living Martyr.`); continue; }
        if (F.martyrUsed[mid]) { step(6, 'martyr-ignored', `Martyr ${mid} charge already spent.`); continue; }
        F.martyrUsed[mid] = true;
        step(6, blocked.has(mid) ? 'martyr-blocked' : 'martyr-infection', `Martyr ${mid} charge spent${blocked.has(mid) ? ' (haunted)' : ''} — infection night, no redirect.`);
      }
      const alphaId = infect.alphaId ?? livingRole(state.players, 'alpha-wolf')?.id;
      const alpha = alphaId ? byId.get(alphaId) : null;
      const target = infect.target;
      step(6, 'infect-attempt', `Alpha ${alphaId} infects ${target} (replaces pack maul).`);
      const infectFail = (reason, msg) => { results.infectionFailed.push({ alphaId: alphaId ?? null, targetId: target ?? null, reason }); step(6, 'infect-failed', msg); };
      if (!alpha || !wasAlive(alphaId) || alpha.role !== 'alpha-wolf') {
        infectFail('no-alpha', 'No living Alpha Wolf — infection fizzles, no maul fallback (pack committed).');
      } else if (blocked.has(alphaId)) {
        infectFail('blocked', `Alpha ${alphaId} haunted — infection cancelled, no maul fallback.`);
      } else if (!wasAlive(target)) {
        infectFail('dead-target', `Infect target ${target} not alive.`);
      } else if (String(byId.get(target).role).split(':')[0] === 'monster-hunter') {
        // Monster Hunter fights off infection: no conversion, no maul fallback.
        infectFail('hunter-resisted', `Infect target ${target} fought off the infection — cannot be turned.`);
      } else if (!canAlphaInfectTarget(byId.get(target).role)) {
        infectFail('invalid-target', `Infect target ${target} already wolf-aligned — no effect.`);
      } else if (armed.has(target)) {
        // §5.2 st6: infecting an armed Trapper fails and Alpha dies.
        markDead(alphaId, 'trapper', 6);
        infectFail('trapped', `Target ${target} was trapped — infection fails, Alpha ${alphaId} dies.`);
      } else {
        const from = byId.get(target).role;
        byId.get(target).role = 'wolf'; // §8.2: convert + strip old win/powers.
        conversions.push({
          id: target, from, to: 'wolf', kind: 'infect',
          lodgeRevoked: from === 'mason' && !config.alphaDoubleAgent, // §8.2 mason / double-agent
          strippedNeutral: from === 'tanner', // §8.2 neutral strip (Insurance Fraudster only)
        });
        step(6, 'infect', `${target} converted ${from} -> Wolf${from === 'mason' ? (config.alphaDoubleAgent ? ' (double-agent: keeps lodge)' : ' (mason lodge revoked)') : ''}${from === 'tanner' ? ' (neutral win stripped)' : ''}.`);
      }
    } else {
      // Pack maul — 2 targets only while the Cub bonus is armed (§4.1).
      const mauls = asArray(actions.mauls).slice(0, cubBonus ? 2 : 1);
      if (cubBonus) {
        F.cubBonusArmed = false; // next-night-only: consumed whether used or not
        step(6, 'cub-bonus', 'Wolf Cub bonus consumed (2 maul targets this night only).');
      }
      originalMaulPrimary = mauls[0] ?? null;
      if (mauls.length === 0) step(6, 'maul', 'No maul votes — quiet night (§8.3 AFK).');
      // Martyr redirect (start of maul branch, before protections/traps):
      // a living, unblocked, unspent Martyr takes every pack maul target.
      let effectiveMauls = mauls;
      for (const mid of martyrActors) {
        const mp = byId.get(mid);
        if (!mp || !wasAlive(mid) || String(mp.role).split(':')[0] !== 'martyr') { step(6, 'martyr-ignored', `${mid} is not a living Martyr.`); continue; }
        if (F.martyrUsed[mid]) { step(6, 'martyr-ignored', `Martyr ${mid} charge already spent.`); continue; }
        F.martyrUsed[mid] = true; // spent even if haunted / quiet night
        if (blocked.has(mid)) { step(6, 'martyr-blocked', `Martyr ${mid} haunted — sacrifice fails, charge spent.`); continue; }
        martyrActiveId = mid;
        step(6, 'martyr', `Martyr ${mid} takes the killing blow for tonight.`);
        if (mauls.length) {
          for (const orig of mauls) {
            if (String(orig) !== String(mid)) {
              markSaved(orig);
              if (!results.martyrSaved.some((e) => String(e.martyrId) === String(mid) && String(e.savedId) === String(orig))) results.martyrSaved.push({ martyrId: mid, savedId: orig });
            }
          }
          effectiveMauls = [...new Set(mauls.map(() => mid))];
        }
        break;
      }
      for (const target of effectiveMauls) {
        if (!wasAlive(target)) { step(6, 'maul-ignored', `Maul target ${target} not alive.`); continue; }
        if (String(byId.get(target).role).split(':')[0] === 'monster-hunter') {
          if (!results.maulFoughtOff.some((e) => String(e.targetId) === String(target))) results.maulFoughtOff.push({ targetId: target });
          step(6, 'hunter-fought-off', `Maul on Monster Hunter ${target} fought off — no death.`);
          continue;
        }
        if (armed.has(target)) {
          // §5.2 st6: maul fails, 1 random living Wolf dies. Deterministic:
          // lowest sorted id among living den members (unit-testable).
          step(6, 'maul-trapped', `Maul on trapped ${target} fails.`);
          const candidates = state.players.filter((p) => p.alive && hasDenAccess(p.role)).map((p) => p.id).sort();
          if (candidates.length > 0) markDead(candidates[0], 'trapper', 6);
          else step(6, 'maul-trapped', 'No living Wolf to kill in retaliation.');
          continue;
        }
        if (protectedSet.has(target)) {
          markSaved(target);
          step(6, 'maul-blocked', `Maul on ${target} blocked by Doctor.`);
          continue;
        }
        if (markDead(target, 'maul', 6)) {
          for (const fg of asArray(actions.forges)) {
            if (blocked.has(fg.actor)) {
              step(6, 'forge-blocked', `Forger ${fg.actor} haunted — forge cancelled.`);
              continue;
            }
            if (fg.target === target && wasAlive(fg.actor)) {
              // §3.1 forgerMode: an explicit per-command mode wins ("Choice"),
              // otherwise the admin's setting decides mangle vs replace.
              const forgeMode = fg.mode
                ?? (String(config.forgerMode) === 'Mangle Role Reveal' ? 'mangle' : 'replace');
              forgedApplied.push({ target, text: fg.text, mode: forgeMode });
              step(6, 'forge', `Forger Wolf text applied to ${target}'s last words.`);
            }
          }
        }
      }
    }
  }

  // ---- Step 7: Solo & Lethal — Traitor Wolf betray + Witch curse (§5.2.7) ----
  {
    for (const b of asArray(actions.betray)) {
      const { actor, target } = b;
      const w = byId.get(actor);
      if (!w || !wasAlive(actor) || String(w.role).split(':')[0] !== 'white-werewolf') { step(7, 'betray-ignored', `${actor} is not a living Traitor Wolf.`); continue; }
      if (blocked.has(actor)) { step(7, 'betray-blocked', `Traitor ${actor} haunted — betray cancelled.`); continue; }
      if (night < 2) { step(7, 'betray-ignored', `Traitor Wolf betrayal can only strike from Night 2 onward (Night ${night} rejected).`); continue; }
      if (F.betrayUsed[actor]) { step(7, 'betray-ignored', `Traitor ${actor} already spent their one betrayal.`); continue; }
      const t = byId.get(target);
      if (!t || !wasAlive(target)) { step(7, 'betray-ignored', `Betray target ${target} not alive.`); continue; }
      if (!hasDenAccess(t.role) || String(t.role).split(':')[0] === 'white-werewolf') { step(7, 'betray-ignored', `Betray target ${target} is not a fellow pack Wolf.`); continue; }
      // A valid betray attempt spends the once-per-game charge even if protected.
      F.betrayUsed[actor] = true;
      if (protectedSet.has(target)) {
        markSaved(target);
        step(7, 'betray-blocked', `Betray on ${target} blocked by Doctor.`);
        continue;
      }
      // markDead applies any Witch ward (spending the Witch charge, saving the
      // target) - the betrayal charge above is spent either way.
      markDead(target, 'betray', 7);
    }
    for (const w of asArray(actions.witch)) {
      if (String(w?.mode ?? '').trim().toLowerCase() !== 'curse') continue;
      const { actor, target } = w;
      const wt = byId.get(actor);
      if (!wt || !wasAlive(actor) || wt.role !== 'witch') step(7, 'witch-curse-ignored', `${actor} is not a living Witch.`);
      else if (blocked.has(actor)) step(7, 'witch-curse-ignored', `Witch ${actor} haunted - curse cancelled.`);
      else if (F.witchUsed[actor]) step(7, 'witch-curse-ignored', `Witch ${actor} charge already spent (${F.witchUsed[actor]}).`);
      else if (!target || !wasAlive(target)) step(7, 'witch-curse-ignored', `Witch curse target ${target} not alive at night start.`);
      else {
        // Unblockable magic kill: bypasses Doctor heals, wards and traps.
        F.witchUsed[actor] = 'curse';
        delete F.witchWards[actor]; // casting a curse drops the caster's own ward
        for (const [caster, warded] of Object.entries(F.witchWards)) {
          if (String(warded) === String(target)) delete F.witchWards[caster];
        }
        const earlier = deaths.find((d) => String(d.id) === String(target));
        if (earlier) {
          earlier.cause = 'curse';
        } else {
          const tp = byId.get(target);
          if (tp && tp.alive) {
            tp.alive = false;
            deaths.push({ id: target, role: tp.role, cause: 'curse', night });
          }
        }
        const victimRole = String(byId.get(target)?.role ?? earlier?.role ?? 'villager').split(':')[0];
        results.witch.push({ actorId: actor, mode: 'curse', targetId: target, role: victimRole });
        step(7, 'witch-curse', `Witch ${actor} curses ${target} (unblockable; charge spent).`);
      }
    }
    if (asArray(actions.betray).length === 0 && !asArray(actions.witch).some((x) => String(x?.mode ?? '').trim().toLowerCase() === 'curse')) {
      step(7, 'lethal', 'No betray / witch-curse submitted.');
    }
  }

  // ---- Step 8: Investigative Results (§5.2.8; framing from Step 3 applies) ----
  {
    const verdict = (targetId) => {
      const t = byId.get(targetId);
      if (!t) return 'Unknown';
      if (framed.has(targetId)) return 'Wolf'; // framing always forces Wolf
      if (String(t.role).split(':')[0] === 'white-werewolf') {
        // Traitor Wolf reads Wolf until the betrayal, then Not Wolf.
        return F.betrayUsed?.[targetId] ? 'Not Wolf' : 'Wolf';
      }
      return detectsAsWolf(t.role) ? 'Wolf' : 'Not Wolf';
    };
    for (const s of asArray(actions.sniffs)) {
      const me = byId.get(s.actor);
      if (!me || !wasAlive(s.actor) || me.role !== 'wolf-seer') { step(8, 'sniff-ignored', `${s.actor} is not a living Wolf Seer.`); continue; }
      if (blocked.has(s.actor)) { step(8, 'sniff-blocked', `Wolf Seer ${s.actor} haunted — no result.`); continue; }
      if (!wasAlive(s.target)) { step(8, 'sniff-ignored', `Sniff target ${s.target} not alive.`); continue; }
      { const tRole = byId.get(s.target)?.role ?? 'Unknown'; results.wolfSeer[s.target] = String(tRole).split(':')[0] === 'monster-hunter' ? (getRole('monster-hunter')?.name ?? 'Monster Hunter') : tRole; } // exact role, framing irrelevant
      step(8, 'sniff', `Wolf Seer ${s.actor} sniffed ${s.target}: ${results.wolfSeer[s.target]}.`);
    }
    for (const s of asArray(actions.inspects)) {
      const me = byId.get(s.actor);
      if (!me || !wasAlive(s.actor) || me.role !== 'seer') { step(8, 'inspect-ignored', `${s.actor} is not a living Seer.`); continue; }
      if (blocked.has(s.actor)) { step(8, 'inspect-blocked', `Seer ${s.actor} haunted — no result.`); continue; }
      if (!wasAlive(s.target)) { step(8, 'inspect-ignored', `Inspect target ${s.target} not alive.`); continue; }
      results.seer[s.target] = verdict(s.target);
      step(8, 'inspect', `Seer ${s.actor} inspected ${s.target}: ${results.seer[s.target]}.`);
    }
    for (const inv of asArray(actions.investigates)) {
      const me = byId.get(inv.actor);
      if (!me || !wasAlive(inv.actor) || me.role !== 'detective') { step(8, 'investigate-ignored', `${inv.actor} is not a living Detective.`); continue; }
      if (blocked.has(inv.actor)) { step(8, 'investigate-blocked', `Detective ${inv.actor} haunted — no result.`); continue; }
      if (!Array.isArray(inv.targets) || inv.targets.length === 0 || !inv.targets.every((t) => wasAlive(t))) {
        step(8, 'investigate-ignored', `Detective ${inv.actor} named a dead or invalid target — no result.`);
        continue;
      }
      const yes = inv.targets.some((t) => verdict(t) === 'Wolf');
      for (const t of inv.targets) results.detective[t] = yes ? 'Yes' : 'No';
      step(8, 'investigate', `Detective ${inv.actor} on [${inv.targets.join(', ')}]: ${yes ? 'Yes' : 'No'}.`);
    }
    if (asArray(actions.sniffs).length === 0 && asArray(actions.inspects).length === 0 && asArray(actions.investigates).length === 0) {
      step(8, 'investigate', 'No investigative actions submitted.');
    }
  }

  // ---- Step 9: Retaliatory Triggers — Arsonist (§5.2.9, §4.3, §8.2) ----
  // "If an Arsonist died in steps 6–7 and has a living /douse target, that
  // target dies immediately." Chains if the victim is itself a doused Arsonist.
  {
    const updates = Array.isArray(actions.douseUpdates)
      ? actions.douseUpdates
      : Object.entries(actions.douseUpdates ?? {}).map(([actor, target]) => ({ actor, target }));
    for (const u of updates) {
      const a = byId.get(u.actor);
      if (!a || !wasAlive(u.actor) || a.role !== 'arsonist') { step(9, 'douse-ignored', `${u.actor} is not a living-at-start Arsonist.`); continue; }
      if (blocked.has(u.actor)) { step(9, 'douse-blocked', `Arsonist ${u.actor} haunted — douse cancelled.`); continue; }
      if (!wasAlive(u.target)) { step(9, 'douse-ignored', `Douse target ${u.target} not alive.`); continue; }
      F.dousedBy[u.actor] = u.target; // can update anytime while alive (§4.3)
      step(9, 'douse', `Arsonist ${u.actor} doused ${u.target}.`);
    }
    const queue = deaths.filter((d) => d.role === 'arsonist').map((d) => d.id);
    const seen = new Set();
    while (queue.length > 0) {
      const dead = queue.shift();
      if (seen.has(dead)) continue;
      seen.add(dead);
      const target = F.dousedBy[dead];
      // §8.2: no target / already-dead target -> no retaliation.
      if (!target || !isAlive(target)) {
        step(9, 'retaliate-none', `Arsonist ${dead} dies with no living doused target — no retaliation.`);
        continue;
      }
      if (markDead(target, 'arsonist', 9)) {
        step(9, 'retaliate', `Arsonist ${dead} takes doused ${target} down.`);
        if (byId.get(target)?.role === undefined) continue;
        const victimRole = deaths[deaths.length - 1].role;
        if (victimRole === 'arsonist') queue.push(target); // chain
      }
    }
    if (queue.length === 0 && deaths.every((d) => d.role !== 'arsonist')) step(9, 'retaliate', 'No Arsonist deaths — no retaliation.');
  }


  // ---- Step 9b: The Hunt — Monster Hunter hounds (§5.2 step 9b) ----
  // After Arsonist retaliation, before Revives/win. Compares each living-at-
  // start Hunter's prediction with the pack's ORIGINAL primary maul target.
  {
    const hunters = state.players.filter((p) => wasAlive(p.id) && String(p.role).split(':')[0] === 'monster-hunter');
    for (const hp of hunters) {
      const hid = hp.id;
      const pred = predictions.find((p) => p && String(p.actor ?? '') === String(hid))
        ?? (predictions.length === 1 && predictions[0]?.actor == null && hunters.length === 1 ? predictions[0] : null);
      const predictedId = pred?.target ?? null;
      const reset = (reason, why) => {
        delete F.hunterStreak[hid];
        results.hunter.push({ hunterId: hid, predictedId, correct: false, streak: 0, hound: false, killedId: null, reason });
        step(9, 'hunter-reset', `Hunter ${hid}: ${why} — streak reset.`);
      };
      if (!hp.alive) { reset('dead', 'Hunter dead before the Hunt'); continue; }
      if (blocked.has(hid)) { reset('blocked', 'Hunter haunted'); continue; }
      if (infectionAttempted) { reset('infection', 'infection night'); continue; }
      if (!pred) { reset('skip', 'no prediction'); continue; }
      const correct = originalMaulPrimary != null && String(predictedId) === String(originalMaulPrimary);
      if (!correct) { reset('wrong', originalMaulPrimary == null ? 'no valid maul target' : 'wrong prediction'); continue; }
      const streak = (Number(F.hunterStreak[hid]) || 0) + 1;
      if (streak >= 2) {
        F.hunterStreak[hid] = 0;
        const candidates = state.players.filter((p) => p.alive && hasDenAccess(p.role)).map((p) => p.id).sort((x, y) => String(x).localeCompare(String(y)));
        let killedId = null;
        if (candidates.length) {
          killedId = candidates[Math.floor(clampRng() * candidates.length)] ?? candidates[0];
          const beforeLen = deaths.length;
          markDead(killedId, 'hunter', 9);
          if (deaths.length === beforeLen) killedId = null; // ward-exempt path should not happen; keep honest
        }
        results.hunter.push({ hunterId: hid, predictedId, correct: true, streak: 2, hound: true, killedId, reason: 'hound' });
        step(9, 'hunter-hounds', `Hunter ${hid} correct twice — hounds kill ${killedId ?? 'no wolf (none living)'}.`);
      } else {
        F.hunterStreak[hid] = 1;
        results.hunter.push({ hunterId: hid, predictedId, correct: true, streak: 1, hound: false, killedId: null, reason: 'trail' });
        step(9, 'hunter-trail', `Hunter ${hid} correct — trail (1/2).`);
      }
    }
    if (hunters.length === 0) step(9, 'hunter', 'No Monster Hunter — no Hunt step.');
  }

  // ---- Step 10: Resurrections — Shaman /revive (§5.2.10) ----
  // Only targets dead PRIOR to this night. §8.2: reviving a replaced mentor
  // (apprentice already promoted) returns them as a standard Villager.
  {
    for (const r of asArray(actions.revives)) {
      const { actor, target } = r;
      const sh = byId.get(actor);
      if (!sh || !wasAlive(actor) || sh.role !== 'shaman') { step(10, 'revive-ignored', `${actor} is not a living Shaman.`); continue; }
      if (blocked.has(actor)) { step(10, 'revive-blocked', `Shaman ${actor} haunted — revive cancelled.`); continue; }
      if (F.shamanUsed[actor]) { step(10, 'revive-ignored', `Shaman ${actor} already revived (1/game).`); continue; }
      const t = byId.get(target);
      if (!t || t.alive || wasAlive(target)) { step(10, 'revive-ignored', `${target} was not dead prior to this night.`); continue; }
      F.shamanUsed[actor] = true;
      if (F.mentorReplaced[t.role]) {
        conversions.push({ id: target, from: t.role, to: 'villager', kind: 'revive-replaced-mentor' });
        t.role = 'villager'; // §8.2 balance rule
        step(10, 'revive', `${target} revived as Villager (mentor role already replaced).`);
      } else {
        step(10, 'revive', `${target} revived as ${t.role}.`);
      }
      t.alive = true;
      revived.push({ id: target, role: t.role });
    }
    if (asArray(actions.revives).length === 0) step(10, 'revive', 'No revives submitted.');
  }

  // ---- Step 11: Apprentice Promotions (§5.2.11, §4.2) ----
  // A mentor who died PERMANENTLY this night (dead, not revived, still dead)
  // promotes their living Apprentice. Infecting a mentored role (§8.2) leaves
  // the mentor alive -> no promotion.
  {
    const permDeadRoles = new Set(
      deaths.filter((d) => !isAlive(d.id)).map((d) => d.role),
    );
    for (const p of state.players) {
      if (!p.alive) continue;
      const mentor = mentorOf(p);
      if (!mentor) continue;
      if (p.role !== 'apprentice' && apprenticeMentorOf(p.role) === undefined) continue;
      if (!permDeadRoles.has(mentor)) continue;
      // The dead mentor must actually be one of tonight's permanent deaths.
      const mentorDeath = deaths.find((d) => d.role === mentor && !isAlive(d.id));
      if (!mentorDeath) continue;
      const from = p.role;
      p.role = mentor;
      promotions.push({ id: p.id, from, to: mentor });
      F.mentorReplaced[mentor] = true;
      step(11, 'promote', `Apprentice ${p.id} inherits ${mentor} (mentor died permanently).`);
    }
    if (promotions.length === 0) step(11, 'promote', 'No promotions.');
  }

  // ---- Step 12: Day Debuffs — Silencer Wolf /silence (§5.2.12) ----
  {
    const silencers = state.players.filter((p) => p.alive && p.role === 'silencer-wolf');
    for (const raw of asArray(actions.silences)) {
      // Accepts both shapes: a bare target id (older callers) and {actor,target},
      // which is what the runtime sends so a haunted Silencer can be blocked.
      const t = typeof raw === 'string' ? raw : raw?.target;
      const silencerActor = typeof raw === 'string' ? null : raw?.actor ?? null;
      if (silencerActor && blocked.has(silencerActor)) {
        step(12, 'silence-blocked', `Silencer ${silencerActor} haunted — silence cancelled.`);
        continue;
      }
      if (silencers.length === 0) { step(12, 'silence-ignored', 'No living Silencer Wolf.'); continue; }
      if (!wasAlive(t)) { step(12, 'silence-ignored', `Silence target ${t} not alive.`); continue; }
      silenced.push(t);
      step(12, 'silence', `${t} silenced for the upcoming Day Phase.`);
    }
    if (asArray(actions.silences).length === 0) step(12, 'silence', 'No silences submitted.');
    if (actions.eclipse != null) step(12, 'eclipse', 'Eclipse is Day-phase only (§4.1) — ignored at night.');
  }

  // Arm next night's Cub bonus if a Cub died tonight (§4.1: next night only).
  if (deaths.some((d) => d.role === 'wolf-cub')) {
    F.cubBonusArmed = true;
    step(12, 'cub-bonus-armed', 'Wolf Cub died — pack gets 2 maul targets NEXT night.');
  }

  // ---- Step 13: Win Condition Check (§5.2.13 -> §8.1) ----
  const effectiveDeaths = deaths.filter((d) => !isAlive(d.id));
  const win = checkWin(state.players, { night, tannerMode: config.tannerMode, deaths: effectiveDeaths, tannerRolls: F.tannerRolls ?? state.flags?.tannerRolls ?? {} });
  step(13, 'wincheck', win.over ? `GAME OVER — ${win.winner}: ${win.reason}` : 'No winner yet.');

  return { deaths, conversions, promotions, revived, results, silenced, forgedApplied, win, audit };
}
