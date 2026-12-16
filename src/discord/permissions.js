// src/discord/permissions.js — per-user channel overwrites & role transitions.
//
// Spec §1.2 ("Per-User Channel Overwrites"): private channels grant access
// via individual User Permission Overwrites; "Temporary Silence Overwrites:
// When a Silencer Wolf silences a player, the bot applies a user-specific
// SendMessages: Deny overwrite on #village-square for the duration of that
// Day Phase and removes it automatically at Night Start."
// Spec §8.2: Alpha Wolf infecting a Mason "Revokes #mason-lodge overwrite at
// Morning Start"; Assassin kill "Immediately removes @Alive, adds @Dead".
// Spec §8.3: "When starting or ending a 20+ player game, batch or queue role
// assignments and channel permission overwrites with exponential backoff to
// avoid HTTP 429 rate limits."
//
// Unit-testability: every function below takes a minimal ADAPTER (not the
// live discord.js API), shaped as:
//
//   adapter = {
//     getChannel(channelId) -> channel object (any),
//     setOverwrite(channelId, userId, perms) -> Promise|void,
//       // perms: { Allow?: string[], Deny?: string[] } using discord.js
//       // permission names, e.g. { Deny: ['SendMessages'] }.
//       // Live wiring (public API only — cf. local guide
//       // popular-topics/permissions.md):
//       //   channel.permissionOverwrites.create(userId, { SendMessages: false })
//       //   channel.permissionOverwrites.edit(userId, { SendMessages: false })
//     deleteOverwrite(channelId, userId) -> Promise|void,
//       // Live: channel.permissionOverwrites.delete(userId)
//     assignRole(userId, roleName) -> Promise|void,
//       // Live: member.roles.add(role)  (role looked up by name first)
//     removeRole(userId, roleName) -> Promise|void,
//       // Live: member.roles.remove(role)
//   }
//
import { assertNoSecretRole } from './secrecy.js';

export const ALIVE_ROLE = 'Alive';
export const DEAD_ROLE = 'Dead';

/** Silence overwrite payload: SendMessages denied, nothing else touched. */
export function silenceOverwrite() {
  return { Deny: ['SendMessages'] };
}

/** Private-channel grant payload: read + write. */
export function grantOverwrite() {
  return { Allow: ['ViewChannel', 'SendMessages'] };
}

/**
 * Spec §1.2 — apply a Silencer Wolf silence: user-specific
 * `SendMessages: Deny` overwrite on #village-square for the Day Phase.
 */
export async function applySilence(adapter, userId, villageChannelId) {
  if (!userId || !villageChannelId) {
    throw new Error('Spec §1.2: applySilence requires userId and villageChannelId.');
  }
  await adapter.setOverwrite(villageChannelId, userId, silenceOverwrite());
}

/**
 * Spec §1.2 — remove the silence overwrite at Night Start.
 * Uses delete (not "allow") so no residue flips the player's base perms.
 */
export async function clearSilence(adapter, userId, villageChannelId) {
  if (!userId || !villageChannelId) {
    throw new Error('Spec §1.2: clearSilence requires userId and villageChannelId.');
  }
  await adapter.deleteOverwrite(villageChannelId, userId);
}

/** Spec §1.2 — grant a converted/new wolf read/write in #wolf-den. */
export async function grantDenAccess(adapter, denChannelId, userId) {
  await adapter.setOverwrite(denChannelId, userId, grantOverwrite());
}

/** Spec §1.2 — grant a mason read/write in #mason-lodge. */
export async function grantLodgeAccess(adapter, lodgeChannelId, userId) {
  await adapter.setOverwrite(lodgeChannelId, userId, grantOverwrite());
}

/** Spec §2.1/§4.2 — grant Necromancer / dead players #graveyard access. */
export async function grantGraveyardAccess(adapter, graveyardChannelId, userId) {
  await adapter.setOverwrite(graveyardChannelId, userId, grantOverwrite());
}

/**
 * Spec §8.2 (Alpha Wolf infects a Mason): "Revokes #mason-lodge overwrite at
 * Morning Start (unless admin enabled Double-Agent Mode)" — the Double-Agent
 * branch is a caller decision; this helper performs the default revoke.
 */
export async function revokeMasonLodge(adapter, lodgeChannelId, userId) {
  await adapter.deleteOverwrite(lodgeChannelId, userId);
}

/**
 * Spec §8.2 (Assassin / any death): "Immediately removes @Alive, adds @Dead".
 * Both names pass through the §1.1 secrecy guard first.
 */
export async function stripAlive_addDead(adapter, userId) {
  assertNoSecretRole(ALIVE_ROLE);
  assertNoSecretRole(DEAD_ROLE);
  await adapter.removeRole(userId, ALIVE_ROLE);
  await adapter.assignRole(userId, DEAD_ROLE);
}

function isRateLimitError(err) {
  if (!err || typeof err !== 'object') return false;
  return err.status === 429 || err.code === 429 || err.httpStatus === 429;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Spec §8.3 — rate-limit-safe batching for 20+ player games: run `fn` over
 * `items` in concurrent batches of `batchSize`, retrying HTTP 429 failures
 * with exponential backoff (`baseDelayMs * 2^attempt`).
 *
 * @param {Array} items
 * @param {(item:any)=>Promise<any>} fn
 * @param {{batchSize?:number,maxRetries?:number,baseDelayMs?:number,
 *          sleep?:(ms:number)=>Promise<void>}} [opts]
 * @returns {Promise<Array>} per-item results in input order
 */
export async function batchWithBackoff(
  items,
  fn,
  { batchSize = 5, maxRetries = 5, baseDelayMs = 1000, sleep = defaultSleep } = {},
) {
  if (!Array.isArray(items)) throw new Error('batchWithBackoff: items must be an array.');
  if (typeof fn !== 'function') throw new Error('batchWithBackoff: fn must be a function.');
  const size = Math.max(1, Math.floor(batchSize));

  async function withRetry(item) {
    let attempt = 0;
    for (;;) {
      try {
        return await fn(item);
      } catch (err) {
        if (!isRateLimitError(err) || attempt >= maxRetries) throw err;
        await sleep(baseDelayMs * 2 ** attempt);
        attempt += 1;
      }
    }
  }

  const results = [];
  for (let i = 0; i < items.length; i += size) {
    const batch = items.slice(i, i + size).map((item) => withRetry(item));
    results.push(...(await Promise.all(batch)));
  }
  return results;
}
