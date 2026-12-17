// §6 Social Utilities — Anonymous Rumor Mill (/rumor [message]).
//
// Available to @Alive players (blocked if silenced by Silencer Wolf when
// `silencerBlocks` is on, default Yes per §3.1). Enforces per-player daily
// limits, strips @everyone/@here/role pings, and logs AuthorID → Message
// strictly to a private admin audit channel.

export const RUMOR_DEFAULTS = {
  enabled: true,
  maxPerDay: 1,
  allowedPhases: 'Day Only',
  silencerBlocks: true,
};

function normPhase(phase) {
  return String(phase ?? 'day').trim().toLowerCase();
}

// game: { rumorEnabled|enabled, maxPerDay, allowedPhases, silencerBlocks, phase }
// player: { isAlive|alive, isSilenced|silenced, rumorsSentToday|rumorsSent|count }
export function canSendRumor(player = {}, game = {}) {
  const enabled = (game.rumorEnabled ?? game.enabled ?? RUMOR_DEFAULTS.enabled) !== false;
  if (!enabled) return { ok: false, reason: 'rumor-disabled' };

  const alive = player.isAlive ?? player.alive ?? true;
  if (!alive) return { ok: false, reason: 'not-alive' };

  const silencerBlocks = game.silencerBlocks ?? RUMOR_DEFAULTS.silencerBlocks;
  const silenced = Boolean(player.isSilenced ?? player.silenced ?? false);
  if (silenced && silencerBlocks) return { ok: false, reason: 'silenced' };

  const maxPerDay = game.maxPerDay ?? RUMOR_DEFAULTS.maxPerDay;
  const sent = player.rumorsSentToday ?? player.rumorsSent ?? player.count ?? 0;
  if (Number(sent) >= Number(maxPerDay)) return { ok: false, reason: 'limit-reached' };

  const allowed = game.allowedPhases ?? RUMOR_DEFAULTS.allowedPhases;
  const phase = normPhase(game.phase ?? 'day');
  const dayOnly =
    allowed === 'Day Only' ||
    allowed === 'day-only' ||
    allowed === 'day' ||
    (Array.isArray(allowed) && allowed.map(normPhase).includes('day') && !allowed.map(normPhase).includes('night'));
  if (dayOnly && phase !== 'day') return { ok: false, reason: 'phase-not-allowed' };

  return { ok: true, reason: 'ok' };
}

// Player-facing rejection copy. Internal reason codes stay in the return value
// for logs/tests; players only ever see plain English with a little lore.
const RUMOR_REJECTION_TEXT = {
  'rumor-disabled': 'The rumor mill is silent in this village — no whispers today.',
  'not-alive': 'The dead have no voice in the rumor mill.',
  silenced: 'Your voice is bound by the silencer — you cannot start a rumor today.',
  'limit-reached': 'You have already whispered enough today — the rumor mill will hear you again tomorrow.',
  'phase-not-allowed': 'The village sleeps — rumors only travel by daylight.',
};

export function rumorRejectionText(reason) {
  return RUMOR_REJECTION_TEXT[String(reason ?? '')] ?? 'The rumor mill will not carry that whisper right now.';
}

// §6: strip @everyone, @here, role AND user pings before posting. User mentions
// (<@id>) were the gap — a player could ping anyone from the bot's own message.
export function stripPings(text = '') {
  return String(text ?? '')
    .replace(/@everyone/gi, '')
    .replace(/@here/gi, '')
    .replace(/<@!?\d+>/g, '')
    .replace(/<@&\d+>/g, '')
    .replace(/<@&[^>]*>/g, '')
    .replace(/<#\d+>/g, '');
}

// §6: AuthorID → Message audit, admin channel ONLY (never public).
export function auditLog(entry = {}) {
  const authorId = entry.authorId ?? entry.authorID ?? entry.userId ?? 'unknown';
  const message = entry.message ?? entry.text ?? '';
  const timestamp = entry.timestamp ?? entry.at ?? new Date().toISOString();
  return {
    adminOnly: true,
    channel: 'admin-audit',
    content: `[${timestamp}] AuthorID ${authorId} -> ${message}`,
  };
}
