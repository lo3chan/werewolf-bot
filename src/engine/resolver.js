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
//              witchUsed?, shamanUsed?, mentorReplaced?, cubBonusNext?... },
//   }
//   actions = {
//     mauls: [targetId],            // pack vote result (≤2 when cub bonus armed)
//     infect: { alphaId?, target } | null,  // replaces the pack maul (§5.2 st6)
//     haunts: id | [ids],           // Nightmare Wolf roleblocks
//     frames: id | [ids],           // Wolf Shaman frames
//     sniffs: {actor,target} | [...], inspects: {...}|[...],
//     investigates: {actor,targets:[3]} | [...],
//     heals: {actor,target} | [...], witch: {actor, mode:'save'|'kill', target?},
//     trapArmed: actorId,           // Trapper self-trap (§4.2)
//     revives: {actor,target} | [...],
//     betray: {actor,target} | [...],       // White Werewolf, optional, every third night (3, 6, 9...)
//     douseUpdates: [{actor,target}] | {...},
//     forges: [{actor,target,text,mode?}],
//     silences: id | [ids], eclipse?: ignored (day-only, §4.1 Shadow Wolf)
//   }
// Returns { deaths, conversions, promotions, revived, results, silenced,
//           forgedApplied, win, audit } with an audit entry per step.

import { checkWin } from './wincheck.js';
import { apprenticeMentorOf } from './autobalance.js';
import { detectsAsWolf, hasDenAccess, isBetrayNight, canAlphaInfectTarget } from './roles.js';

// §8.2 "Drunk Pool Exhaustion": awaken into a random *unallocated*
// Village/Neutral role; if every pool role is already in play -> Villager.
// Deterministic (first-free) so resolution stays unit-testable.
export const DRUNK_POOL = Object.freeze([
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
  const results = { seer: {}, detective: {}, wolfSeer: {}, saved: [] };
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
    alphaDoubleAgent: false, // §3.1: Revoke #mason-lodge access (default)
    forgerMode: 'Replace Last Words', // §3.1: what a forge does to the reveal
    ...(state.config ?? {}),
  };
  state.flags = state.flags ?? {};
  const F = state.flags;
  F.dousedBy = F.dousedBy ?? {}; // { arsonistId: targetId } — persistent §4.3
  F.mentorReplaced = F.mentorReplaced ?? {}; // { mentorRole: true } — §8.2
  F.trapperUsed = F.trapperUsed ?? {};
  F.witchUsed = F.witchUsed ?? {};
  F.shamanUsed = F.shamanUsed ?? {};

  const step = (n, event, detail) => audit.push({ step: n, event, detail });

  const byId = new Map(state.players.map((p) => [p.id, p]));
  const aliveAtStart = new Set(state.players.filter((p) => p.alive).map((p) => p.id));
  const wasAlive = (id) => aliveAtStart.has(id);
  const isAlive = (id) => byId.has(id) && byId.get(id).alive;

  const markDead = (id, cause, st) => {
    const p = byId.get(id);
    if (!p || !p.alive) return false;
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
  // Target registers as Wolf to Seer AND Detective until Morning Start.
  // Framing a Wolf/Collaborator does not invert anything (§8.2).
  const framed = new Set(Array.isArray(F.framed) ? F.framed : []);
  {
    const framers = state.players.filter((p) => p.alive && p.role === 'wolf-shaman');
    for (const t of asArray(actions.frames)) {
      if (framers.length === 0) { step(3, 'frame-ignored', `No living Wolf Shaman; frame on ${t} ignored.`); continue; }
      if (framers.some((f) => blocked.has(f.id))) { step(3, 'frame-blocked', `Framer haunted; frame on ${t} cancelled.`); continue; }
      if (!wasAlive(t)) { step(3, 'frame-ignored', `Frame target ${t} not alive.`); continue; }
      framed.add(t);
      step(3, 'frame', `${t} framed — reads as Wolf tonight.`);
    }
    if (asArray(actions.frames).length === 0) step(3, 'frame', 'No frames submitted.');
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

  // ---- Step 5: Protections — Doctor /heal + Witch /witch save (§5.2.5) ----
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
    const w = actions.witch;
    if (w && (w.mode === 'save' || (!w.mode && w.save))) {
      const { actor } = w;
      const doc = byId.get(actor);
      // Default save target: tonight's maul victim. Infection is not a kill.
      const fallback = asArray(actions.mauls)[0];
      const target = w.target ?? fallback;
      if (!doc || !wasAlive(actor) || doc.role !== 'witch') step(5, 'witch-save-ignored', `${actor} is not a living Witch.`);
      else if (blocked.has(actor)) step(5, 'witch-save-blocked', `Witch ${actor} haunted — save cancelled.`);
      else if (F.witchUsed[actor]) step(5, 'witch-save-ignored', `Witch ${actor} already spent 1-time potion (${F.witchUsed[actor]}).`);
      else if (!target || !wasAlive(target)) step(5, 'witch-save-ignored', `Witch save target ${target ?? 'none'} not alive.`);
      else if (actions.infect && String(actions.infect.target) === String(target)) {
        step(5, 'witch-save-ignored', `Witch save on ${target} ignored — infection is not a kill (potion kept).`);
      } else {
        protectedSet.add(target);
        F.witchUsed[actor] = 'save';
        step(5, 'witch-save', `Witch ${actor} saves ${target} (potion spent).`);
      }
    }
    if (asArray(actions.heals).length === 0 && !actions.witch) step(5, 'protect', 'No protections submitted.');
  }

  // ---- Step 6: Wolf Pack Action — Infect OR Maul (§5.2.6) ----
  {
    const infect = actions.infect;
    const cubBonus = !!F.cubBonusArmed;
    if (infect) {
      const alphaId = infect.alphaId ?? livingRole(state.players, 'alpha-wolf')?.id;
      const alpha = alphaId ? byId.get(alphaId) : null;
      const target = infect.target;
      step(6, 'infect-attempt', `Alpha ${alphaId} infects ${target} (replaces pack maul).`);
      if (!alpha || !wasAlive(alphaId) || alpha.role !== 'alpha-wolf') {
        step(6, 'infect-failed', 'No living Alpha Wolf — infection fizzles, no maul fallback (pack committed).');
      } else if (blocked.has(alphaId)) {
        step(6, 'infect-failed', `Alpha ${alphaId} haunted — infection cancelled, no maul fallback.`);
      } else if (!wasAlive(target)) {
        step(6, 'infect-failed', `Infect target ${target} not alive.`);
      } else if (!canAlphaInfectTarget(byId.get(target).role)) {
        step(6, 'infect-failed', `Infect target ${target} already wolf-aligned — no effect.`);
      } else if (armed.has(target)) {
        // §5.2 st6: infecting an armed Trapper fails and Alpha dies.
        markDead(alphaId, 'trapper', 6);
        step(6, 'infect-failed', `Target ${target} was trapped — infection fails, Alpha ${alphaId} dies.`);
      } else {
        const from = byId.get(target).role;
        byId.get(target).role = 'wolf'; // §8.2: convert + strip old win/powers.
        conversions.push({
          id: target, from, to: 'wolf', kind: 'infect',
          lodgeRevoked: from === 'mason' && !config.alphaDoubleAgent, // §8.2 mason / double-agent
          strippedNeutral: from === 'tanner', // §8.2 neutral strip (Tanner only)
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
      if (mauls.length === 0) step(6, 'maul', 'No maul votes — quiet night (§8.3 AFK).');
      for (const target of mauls) {
        if (!wasAlive(target)) { step(6, 'maul-ignored', `Maul target ${target} not alive.`); continue; }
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
          step(6, 'maul-blocked', `Maul on ${target} blocked by Doctor/Witch.`);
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

  // ---- Step 7: Solo & Lethal — White /betray + Witch /witch kill (§5.2.7) ----
  {
    for (const b of asArray(actions.betray)) {
      const { actor, target } = b;
      const w = byId.get(actor);
      if (!w || !wasAlive(actor) || w.role !== 'white-werewolf') { step(7, 'betray-ignored', `${actor} is not a living White Werewolf.`); continue; }
      if (blocked.has(actor)) { step(7, 'betray-blocked', `White ${actor} haunted — betray cancelled.`); continue; }
      if (!isBetrayNight(night)) { step(7, 'betray-ignored', `Betray only on every third night (§4.3: Nights 3, 6, 9...); Night ${night} rejected.`); continue; }
      const t = byId.get(target);
      if (!t || !wasAlive(target)) { step(7, 'betray-ignored', `Betray target ${target} not alive.`); continue; }
      if (!hasDenAccess(t.role) || t.role === 'white-werewolf') { step(7, 'betray-ignored', `Betray target ${target} is not a fellow pack Wolf.`); continue; }
      // §5.2 st7: betray blocked by Doctor or Witch save.
      if (protectedSet.has(target)) {
        markSaved(target);
        step(7, 'betray-blocked', `Betray on ${target} blocked by Doctor/Witch.`);
        continue;
      }
      markDead(target, 'betray', 7);
    }
    const w = actions.witch;
    if (w && w.mode === 'kill') {
      const { actor, target } = w;
      const wt = byId.get(actor);
      if (!wt || !wasAlive(actor) || wt.role !== 'witch') step(7, 'witch-kill-ignored', `${actor} is not a living Witch.`);
      else if (blocked.has(actor)) step(7, 'witch-kill-blocked', `Witch ${actor} haunted — kill cancelled.`);
      else if (F.witchUsed[actor]) step(7, 'witch-kill-ignored', `Witch ${actor} already spent 1-time potion (${F.witchUsed[actor]}).`);
      else if (!wasAlive(target)) step(7, 'witch-kill-ignored', `Witch kill target ${target} not alive.`);
      else {
        F.witchUsed[actor] = 'kill';
        // §5.2 st7: bypasses Trapper; blocked by Doctor.
        if (armed.has(target)) step(7, 'witch-kill', `Witch kill bypasses ${target}'s trap.`);
        if (protectedSet.has(target)) {
          markSaved(target);
          step(7, 'witch-kill-blocked', `Witch kill on ${target} blocked by Doctor.`);
        }
        else markDead(target, 'witch-kill', 7);
      }
    }
    if (asArray(actions.betray).length === 0 && !(actions.witch && actions.witch.mode === 'kill')) {
      step(7, 'lethal', 'No betray / witch-kill submitted.');
    }
  }

  // ---- Step 8: Investigative Results (§5.2.8; framing from Step 3 applies) ----
  {
    const verdict = (targetId) => {
      const t = byId.get(targetId);
      if (!t) return 'Unknown';
      return (detectsAsWolf(t.role) || framed.has(targetId)) ? 'Wolf' : 'Not Wolf';
    };
    for (const s of asArray(actions.sniffs)) {
      const me = byId.get(s.actor);
      if (!me || !wasAlive(s.actor) || me.role !== 'wolf-seer') { step(8, 'sniff-ignored', `${s.actor} is not a living Wolf Seer.`); continue; }
      if (blocked.has(s.actor)) { step(8, 'sniff-blocked', `Wolf Seer ${s.actor} haunted — no result.`); continue; }
      if (!wasAlive(s.target)) { step(8, 'sniff-ignored', `Sniff target ${s.target} not alive.`); continue; }
      results.wolfSeer[s.target] = byId.get(s.target)?.role ?? 'Unknown'; // exact role, framing irrelevant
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
  const win = checkWin(state.players, { night, tannerMode: config.tannerMode, deaths: effectiveDeaths });
  step(13, 'wincheck', win.over ? `GAME OVER — ${win.winner}: ${win.reason}` : 'No winner yet.');

  return { deaths, conversions, promotions, revived, results, silenced, forgedApplied, win, audit };
}
