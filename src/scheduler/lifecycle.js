// Game lifecycle: lobby, channel provisioning, cancel + member-leave handling.
// Spec v2 §2.1 "Lobby & Initialization", §1 "Role Secrecy & Anti-Leak
// Architecture", §8.3 "Operational & Discord API Edge Cases".
//
// This module builds pure data *plans* (embeds, button descriptors, channel
// permission plans) so discord.js wiring stays thin and everything is testable
// without a Discord connection. A `discord` adapter is expected to execute the
// returned plans (create channels, assign roles, send embeds).

export const PUBLIC_STATE_ROLES = ['Werewolf Player', 'Alive', 'Dead']; // §1.1
export const MIN_PLAYERS = 4; // §3.2 pre-start validation

/**
 * §2.1 step 1 — Create Lobby (/game create): pings @Werewolf Player with a
 * Join/Leave embed and opens the Admin Setup Menu.
 */
export function createLobby(adminId, opts = {}) {
  if (!adminId) throw new Error('createLobby: adminId required');
  const lobby = {
    adminId,
    players: [],
    settings: {
      morningStartET: opts.morningStartET ?? '08:00',
      nightStartET: opts.nightStartET ?? '20:00',
      dawnLockoutMin: opts.dawnLockoutMin ?? 30, // §5.3 default 30 min
      reminderLeadMin: opts.reminderLeadMin ?? 60, // §3.1 1-hr lock reminder
      ...opts.settings,
    },
    createdAt: new Date().toISOString(),
  };
  const embed = {
    title: 'Werewolf — Lobby',
    description: `Hosted by <@${adminId}>. Click Join to play!`,
    pingRole: 'Werewolf Player', // §1.1 public ping role only
    fields: [{ name: 'Players', value: '_None yet_' }],
  };
  const joinLeaveButtons = [
    { customId: 'lobby-join', label: 'Join', style: 'Success' },
    { customId: 'lobby-leave', label: 'Leave', style: 'Danger' },
  ];
  const setupMenu = {
    // §3 Admin Configuration Menu tabs; ephemeral/admin-only until Start.
    customId: 'setup-menu',
    ephemeral: true,
    tabs: ['Schedule', 'Voting Rules', 'Rumor Mill', 'Role Tweaks', 'AI Narrator'],
    startButton: { customId: 'game-start', label: 'Start Game' },
    cancelButton: { customId: 'game-cancel', label: 'Cancel' },
  };
  return { lobby, embed, joinLeaveButtons, setupMenu };
}

/** Players join/leave freely until admin presses Start (§2.1 step 2). */
export function joinLobby(lobby, userId) {
  if (!lobby || !userId) throw new Error('joinLobby: lobby and userId required');
  if (lobby.players.includes(userId)) return { ok: false, reason: 'already-joined', lobby };
  lobby.players.push(userId);
  return { ok: true, lobby };
}

export function leaveLobby(lobby, userId) {
  if (!lobby || !userId) throw new Error('leaveLobby: lobby and userId required');
  const i = lobby.players.indexOf(userId);
  if (i === -1) return { ok: false, reason: 'not-in-lobby', lobby };
  lobby.players.splice(i, 1);
  return { ok: true, lobby };
}

/** True when a lobby member has the Discord Administrator bit (§1.2 warning). */
export function adminWarningFor(userPermissions) {
  return userPermissions === 'Administrator'
    ? 'Warning: players with the Administrator permission bypass channel overwrites and can see private channels.'
    : null;
}

// --- Role helpers -----------------------------------------------------------

const WOLF_ALIGNED = new Set([
  'Wolf', 'Wolf Cub', 'Wolf Shaman', 'Wolf Seer', 'Nightmare Wolf', 'Alpha Wolf',
  'Silencer Wolf', 'Forger Wolf', 'Shadow Wolf', 'White Werewolf', 'Collaborator',
]);
const WOLF_KILLERS = new Set([
  'Wolf', 'Wolf Cub', 'Wolf Shaman', 'Wolf Seer', 'Nightmare Wolf', 'Alpha Wolf',
  'Silencer Wolf', 'Forger Wolf', 'Shadow Wolf', 'White Werewolf',
  // Collaborator is wolf-aligned but NOT a killer — must not satisfy the check.
]);

const isWolfKiller = (role) => WOLF_KILLERS.has(role);
const isWolfAligned = (role) => WOLF_ALIGNED.has(role);
const mentorOf = (role) => {
  const m = /^Apprentice\s+(.+)$/.exec(role ?? '');
  return m ? m[1] : null;
};

/**
 * §3.2 Pre-Start Validation. Blocks Start Game with errors when:
 * total < 4, 0 wolf-aligned killers, Apprentice without mentor, Masons == 1.
 * `engineValidate` is the engine's validateSetup hook (§2.1 "startGame
 * validation hook (calls engine validateSetup)") — injected so this module
 * never imports the engine directly.
 */
export function validateStart({ players = [], roles = {}, roleCounts = null, engineValidate = null } = {}) {
  const errors = [];
  const list = [...players];
  if (list.length < MIN_PLAYERS) errors.push(`Need at least ${MIN_PLAYERS} players (have ${list.length}).`);

  // Normalize to counts: explicit roleCounts win, else tally per-player roles.
  const counts = roleCounts ? { ...roleCounts } : {};
  if (!roleCounts) {
    for (const p of list) {
      const r = roles[p];
      if (r) counts[r] = (counts[r] ?? 0) + 1;
    }
  }
  const entries = Object.entries(counts);
  const killers = entries.filter(([r]) => isWolfKiller(r)).reduce((n, [, c]) => n + c, 0);
  if (killers === 0) errors.push('Need at least 1 wolf-aligned killer role.');
  for (const [role] of entries) {
    const mentor = mentorOf(role);
    if (mentor && !counts[mentor]) errors.push(`Apprentice role "${role}" enabled without its mentor "${mentor}".`);
  }
  if ((counts.Masons ?? counts['Mason'] ?? 0) === 1) errors.push('Masons must spawn in pairs/trios — never solo.');
  if (typeof engineValidate === 'function') {
    const extra = engineValidate({ players: list, roles, roleCounts: counts });
    if (Array.isArray(extra)) errors.push(...extra);
    else if (typeof extra === 'string' && extra) errors.push(extra);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * §2.1 step 3 — Channel Provisioning plan. Assigns @Alive to all participants,
 * locks #village-square to @Alive writers, provisions #wolf-den, #mason-lodge
 * (iff >= 2 masons) and #graveyard. Per §1.2 access is granted via individual
 * user permission overwrites with @everyone denied ViewChannel.
 */
export function provisionPlan(players, rolesByUserId = {}, { collaboratorDenAccess = false } = {}) {
  const wolves = players.filter((id) => isWolfAligned(rolesByUserId[id])
    && (rolesByUserId[id] !== 'Collaborator' || collaboratorDenAccess === true));
  // Collaborator knows wolves via /myrole only — no den access by default (§4.1)
  // unless the admin enables §3.1 `roleTweaks.collaboratorDenAccess`.
  const masons = players.filter((id) => rolesByUserId[id] === 'Mason' || rolesByUserId[id] === 'Masons');
  // Secret rooms are private threads under #village-square: `members` is the
  // invite list (the adapter creates/repairs the thread with it), while
  // `allow`/`deny` remain for the fallback private-channel path.
  const secretRoom = (name, members) => ({
    name,
    kind: 'thread',
    parent: 'village-square',
    deny: ['@everyone:ViewChannel'],
    allow: members.map((id) => `${id}:ViewChannel+SendMessages`),
    members: [...members],
  });
  const channels = [
    secretRoom('wolf-den', wolves),
    ...(masons.length >= 2 ? [secretRoom('mason-lodge', masons)] : []),
    secretRoom('graveyard', []), // granted to @Dead on death; Necromancer while alive (§4.2)
  ];
  return {
    assignRoles: players.map((id) => ({ userId: id, add: ['Alive'], remove: [] })),
    locks: [{ channel: 'village-square', writers: ['Alive'] }],
    channels,
  };
}

/**
 * §2.1 step 4 — Abort/Cleanup (/game cancel): reveal all roles, delete temp
 * channels, strip @Alive/@Dead roles.
 */
export function cancelGamePlan(gameId, players, rolesByUserId = {}) {
  return {
    gameId,
    reveal: players.map((id) => ({ userId: id, role: rolesByUserId[id] ?? 'Unknown' })),
    deleteChannels: ['wolf-den', 'mason-lodge', 'graveyard', 'village-square'],
    // Secret rooms are threads under village-square on current guilds.
    deleteThreads: ['wolf-den', 'mason-lodge', 'graveyard'],
    stripRoles: players.map((id) => ({ userId: id, remove: ['Alive', 'Dead'] })), // §1.1 public state only
  };
}

/**
 * §8.3 "Player Leaves Server Mid-Game": listen to guildMemberRemove,
 * auto-modkill the departed player, reveal their role, and re-run win checks
 * so the game cannot soft-lock.
 */
export function modKillPlan(departedId, players, rolesByUserId = {}) {
  return {
    departedId,
    modKill: true,
    reveal: { userId: departedId, role: rolesByUserId[departedId] ?? 'Unknown' },
    removeFromPoll: true,
    cancelPendingActions: true,
    recheckWin: true, // §8.1 evaluated after every death event
    stripRoles: [{ userId: departedId, remove: ['Alive'], add: ['Dead'] }],
    remainingPlayers: (players ?? []).filter((id) => id !== departedId),
  };
}

/**
 * §8.3 "AFK / No Night Actions": wolves submitting 0 maul votes = no maul.
 * The resolution engine calls this before applying pack kills.
 */
export function zeroMaulCheck(maulActions) {
  const votes = (maulActions ?? []).filter((a) => a.type === 'maul' && a.targetId);
  return votes.length === 0 ? { maulOccurs: false, reason: 'afk-no-votes' } : { maulOccurs: true, votes };
}
