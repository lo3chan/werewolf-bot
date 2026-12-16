// §6 Social Utilities — Custom Last Words (/lastwords [message]).
//
// Players can set/edit their death message anytime while @Alive; it is
// embedded in the death announcement unless overwritten by Forger Wolf
// (§4.1 /forge replaces last words, or hides the role as
// 'Mangled Beyond Recognition').

import { sanitizePlayerText } from './safetext.js';

export const MANGLED_LABEL = 'Mangled Beyond Recognition';
export const MAX_LAST_WORDS = 1000;
/** Public announcements show at most this many sanitized characters. */
export const MAX_LAST_WORDS_DISPLAY = 900;

const store = new Map();

/** Sanitized one-line-block-safe text for announcements / AI prompts. */
export function sanitizeLastWords(text, maxLen = MAX_LAST_WORDS_DISPLAY) {
  return sanitizePlayerText(text, maxLen);
}

export function setLastWords(playerId, text) {
  if (typeof playerId !== 'string' || playerId.trim() === '') {
    throw new TypeError('setLastWords requires a non-empty playerId string');
  }
  if (typeof text !== 'string' || text.trim() === '') {
    throw new RangeError('Last words must be a non-empty string');
  }
  if (text.length > MAX_LAST_WORDS) {
    throw new RangeError(`Last words must be <= ${MAX_LAST_WORDS} characters`);
  }
  store.set(playerId, text);
  return { ok: true, playerId, text };
}

export function getLastWords(playerId) {
  return store.get(playerId) ?? null;
}

export function clearLastWords(playerId) {
  return store.delete(playerId);
}

function storedFor(player) {
  if (player && typeof player.id === 'string' && store.has(player.id)) return store.get(player.id);
  if (player && typeof player.playerId === 'string' && store.has(player.playerId)) {
    return store.get(player.playerId);
  }
  return null;
}

// resolveDeathMessage(player, forgedText|null): forged wins (§4.1 Forger),
// else the player's custom message, else a default. Mangled mode hides the
// role as 'Mangled Beyond Recognition'.
export function resolveDeathMessage(player = {}, forgedText = null) {
  const name = player.name ?? player.playerName ?? 'An unknown traveler';
  const custom = storedFor(player) ?? player.lastWords ?? null;

  let forged = null;
  let mangle = player.mangled === true;
  if (typeof forgedText === 'string' && forgedText.trim() !== '') {
    forged = forgedText;
  } else if (forgedText && typeof forgedText === 'object') {
    if (typeof forgedText.text === 'string' && forgedText.text.trim() !== '') forged = forgedText.text;
    if (forgedText.mangle === true || forgedText.mode === 'mangle') mangle = true;
  }

  const rawText = forged ?? custom ?? `${name} died without leaving any words.`;
  // Both a player's custom words and a Forger Wolf's forged text are
  // player-supplied: strip pings, escape Markdown and cap at 900 chars.
  const text = sanitizeLastWords(rawText);
  const roleShown = mangle ? MANGLED_LABEL : (player.role ?? player.revealedRole ?? 'Unknown');
  return {
    text,
    message: text,
    roleShown,
    roleReveal: roleShown,
    forged: forged !== null,
    mangled: mangle,
  };
}
