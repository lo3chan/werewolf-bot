// src/social/safetext.js — one place where player/AI text is made inert.
//
// Every string a player (or a model) can influence passes through here before
// it is embedded in bot-authored Discord markdown: ping tokens are stripped by
// rumor.js's stripPings(), Markdown control characters are escaped so a dead
// player cannot forge formatting or blockquotes, and the result is length
// capped rather than silently sliced by the adapter.

import { stripPings } from './rumor.js';

const MD_SPECIAL = /([\\`*_~|>\[\]])/g;

/** Escape Markdown control characters; cap the raw text BEFORE escaping. */
export function escapeMarkdown(text, maxLen = null) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n');
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen);
  return s
    .replace(MD_SPECIAL, '\\$1')
    .replace(/^(\s*)(#{1,6})/gm, '$1\\$2');
}

/**
 * Player-authored text for public display: strip pings, remove CRs, escape
 * Markdown, then hard-cap (default 500). Trailing backslashes left by a cut
 * escape are dropped so the output never ends in a dangling escape.
 */
export function sanitizePlayerText(text, maxLen = 500) {
  const cleaned = stripPings(String(text ?? ''))
    .replace(/\r\n?/g, '\n')
    .trim();
  const escaped = escapeMarkdown(cleaned);
  if (!maxLen || escaped.length <= maxLen) return escaped;
  return escaped.slice(0, maxLen).replace(/\\+$/, '');
}

/**
 * A typed name / id echoed back in an error reply: strip pings, flatten
 * newlines, truncate to 80 chars (or maxLen) and escape Markdown.
 */
export function sanitizeEcho(text, maxLen = 80) {
  const cleaned = stripPings(String(text ?? '').replace(/\r\n?/g, ' ')).trim();
  return escapeMarkdown(cleaned.slice(0, maxLen));
}
