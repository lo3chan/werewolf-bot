// src/discord/interactions.js — ephemeral-first interactions & relay hygiene.
//
// Spec §1.3 ("Ephemeral-First Interactions"): role distribution and "every
// night/day role command MUST respond ephemerally" (DMs fail when disabled).
// "Psychic Sanitization: Messages relayed from #wolf-den to a living Psychic
// are stripped of author names, avatars, @mentions, reply references, and
// custom emojis, and delivered on a randomized delay (e.g. 15-45 minutes)".
// Spec §8.3 ("Ephemeral Token Expiration"): "Discord interaction tokens expire
// after 15 minutes. Never rely on editing an old ephemeral message hours
// later; always send fresh ephemeral responses" (local discord.js guide,
// slash-commands/response-methods: "an interaction token is valid for
// 15 minutes ... you cannot edit the ephemeral state of a message").
//
// Ephemeral flag value: MessageFlags.Ephemeral === 1 << 6 === 64 (local raw
// API docs: interactions/receiving-and-responding.mdx — "use the EPHEMERAL
// message flag 1 << 6 (64)"). We send the numeric flag (no discord.js import
// needed) — the live equivalent is
//   interaction.reply({ content, flags: MessageFlags.Ephemeral })
// (local guide, slash-commands/response-methods.md).

/// Spec §8.3 — interaction token lifetime: 15 minutes.
export const EPHEMERAL_TOKEN_TTL_MS = 15 * 60 * 1000;

/// Raw-API numeric value of MessageFlags.Ephemeral (1 << 6).
export const EPHEMERAL_FLAG = 64;

/// Spec §1.3 — Psychic relay delay window: 15–45 minutes.
export const PSYCHIC_DELAY_MIN_MS = 15 * 60 * 1000;
export const PSYCHIC_DELAY_MAX_MS = 45 * 60 * 1000;

export const ROLE_CHECK_BUTTON_ID = 'werewolf:check-role';

/**
 * Spec §1.3 — answer an interaction with a FRESH ephemeral reply.
 * Contract: always calls `interaction.reply()` (never `editReply` on an old
 * token, never edits a prior ephemeral), with the EPHEMERAL flag set.
 * Per Spec §8.3 the caller must invoke this on the *current* interaction.
 *
 * @param {{reply:(opts:object)=>Promise<any>}} interaction live or fake
 * @param {string} content message text
 * @returns {Promise<any>} whatever `interaction.reply` resolves
 */
export async function ephemeralReply(interaction, content) {
  if (!interaction || typeof interaction.reply !== 'function') {
    throw new Error('Spec §1.3: ephemeralReply requires an interaction with .reply().');
  }
  // Fresh reply (not an edit) + ephemeral flag; `ephemeral: true` kept for
  // discord.js v14 compat alongside the canonical numeric flag.
  return interaction.reply({ content, flags: EPHEMERAL_FLAG, ephemeral: true });
}

/**
 * Spec §1.3 — "Check Your Role" button posted in #village-square.
 * Returns a plain API-compatible payload (works with `channel.send(payload)`
 * — public API); live code may equivalently build it with ActionRowBuilder /
 * ButtonBuilder (customId ROLE_CHECK_BUTTON_ID, style Primary).
 */
export function buildRoleCheckButton() {
  return {
    content: 'Click below to privately check your role for this game.',
    components: [
      {
        type: 1, // ActionRow
        components: [
          {
            type: 2, // Button
            custom_id: ROLE_CHECK_BUTTON_ID,
            label: 'Check Your Role',
            style: 1, // Primary
          },
        ],
      },
    ],
  };
}

// Patterns scrubbed from relayed wolf-den snippets (Spec §1.3).
// Snowflakes are numeric, but the relay must not depend on that: a payload
// shaped `<@anything>` is a mention-shaped token either way.
const MENTION_RE = /<@!?[^>]*>|<@&[^>]*>|<#[^>]*>|@(?:everyone|here)\b/gi;
const CUSTOM_EMOJI_RE = /<a?:\w+:\d+>/g;
const WORD_EMOJI_RE = /:\w+:/g; // :rolename: style shortcodes that could name players

/**
 * Spec §1.3 — Psychic sanitizer. Strips everything that could identify the
 * author or correlate timestamps/presence: author name + avatar, @mentions
 * (user/role/channel/@everyone/@here), reply references, and custom emojis.
 *
 * @param {{author?:{username?:string,avatarUrl?:string}|string,
 *          mentions?:Array<string>, emojis?:Array<string>,
 *          replyRef?:unknown, content?:string}} message
 * @returns {{content:string, author:null, avatar:null, mentions:[],
 *           emojis:[], replyRef:null}}
 */
export function sanitizeWolfRelay(message) {
  const raw = message?.content ?? '';
  let content = String(raw)
    .replace(MENTION_RE, '[redacted]')
    .replace(CUSTOM_EMOJI_RE, '[redacted]')
    .replace(WORD_EMOJI_RE, '[redacted]');
  // Belt-and-braces: author display name must never survive the relay, even
  // as plain text (prevents "as Alice said…" correlation).
  const name = typeof message?.author === 'string' ? message.author : message?.author?.username;
  if (name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    content = content.replace(new RegExp(escaped, 'gi'), '[redacted]');
  }
  content = content.replace(/[ \t]{2,}/g, ' ').trim();
  return {
    content,
    author: null,
    avatar: null,
    mentions: [],
    emojis: [],
    replyRef: null,
  };
}

/**
 * Spec §1.3 — randomized Psychic relay delay, uniform in [15, 45] minutes.
 * @param {()=>number} [rand=Math.random] injectable RNG for tests
 * @returns {number} delay in ms
 */
export function pickDelayMs(rand = Math.random) {
  const span = PSYCHIC_DELAY_MAX_MS - PSYCHIC_DELAY_MIN_MS;
  return PSYCHIC_DELAY_MIN_MS + Math.floor(rand() * (span + 1));
}

/**
 * Spec §8.3 — ephemeral token rule: "never edit old ephemeral — always fresh
 * reply". Returns true when `elapsedMs` exceeds the 15-minute token lifetime
 * and the caller MUST start a fresh `ephemeralReply` instead of editing.
 */
export function mustSendFresh(elapsedMs) {
  return elapsedMs > EPHEMERAL_TOKEN_TTL_MS;
}
