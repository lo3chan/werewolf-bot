// src/runtime/discordAdapter.js — the concrete `io` for GameManager.
//
// This is the ONLY file in the repo that performs Discord side effects for the
// game state machine. It is intentionally dumb: it resolves names to objects
// and applies what GameManager decided. Every decision (who dies, who may act,
// what the poll threshold is) belongs to the pure modules.
//
// §1.2 secrecy is enforced here structurally: private channels are created
// inside a locked category with @everyone ViewChannel denied and per-user
// allow overwrites, never a role grant.
//
// ── Missing-target policy ──────────────────────────────────────────────────
// Every Discord target lookup is either an ANNOUNCEMENT or a STATEFUL call:
//
//   * ANNOUNCEMENTS (`send`, `editMessage`) are best-effort. If the channel,
//     thread or message is gone, the call logs a warning and resolves to
//     `null` — it never throws. A missing announcement target must never abort
//     cleanup or leave a game half-mutated.
//   * STATEFUL operations (`deleteChannel`, `grantChannel`, `revokeChannel`,
//     `setSilence`) change what a player can see or do, and the caller relies
//     on that change. If the target is gone they reject with
//     `<method>: channel not found: <name>` so the caller can decide to skip
//     or report instead of silently believing the change happened.
//
// Channel lookup resolves guild text channels AND public/private threads by
// name (active threads are fetched explicitly, because threads are not
// guaranteed to be present in the guild channel cache).

import {
  ChannelType,
  PermissionFlagsBits,
  PermissionsBitField,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
} from 'discord.js';
import { assertNoSecretRole, PUBLIC_ROLES } from '../discord/secrecy.js';
import { batchWithBackoff } from '../discord/permissions.js';

export const CATEGORY_NAME = 'Werewolf';

/** The opt-in lobby role (§1.1) — the only role player commands are gated on. */
export const PLAYER_ROLE = PUBLIC_ROLES?.[0] ?? 'Werewolf Player';

/** §5.1 wants a dropdown listing every @Alive player: buttons cap at 25. */
function toSelectRow({ customId, placeholder = 'Choose', options = [] }) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(placeholder)
    .addOptions(
      options.slice(0, 25).map((o) => ({
        label: String(o.label ?? o.value).slice(0, 100),
        value: String(o.value),
        default: Boolean(o.default),
      })),
    );
  return new ActionRowBuilder().addComponents(menu);
}

// Exposed for tests: these two are the whole payload translation surface and
// they build real discord.js components/embeds, which can be inspected with
// .toJSON() without any network or gateway connection.
export const __payload = { toEmbed, toComponents, permBits };
export const STATE_ROLES = ['Werewolf Player', 'Alive', 'Dead'];

const STYLE = {
  Primary: ButtonStyle.Primary,
  Secondary: ButtonStyle.Secondary,
  Success: ButtonStyle.Success,
  Danger: ButtonStyle.Danger,
};

const PERM = {
  ViewChannel: PermissionFlagsBits.ViewChannel,
  SendMessages: PermissionFlagsBits.SendMessages,
  AddReactions: PermissionFlagsBits.AddReactions,
  ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory,
};

/**
 * Accepts every shape the pure plans emit: 'ViewChannel',
 * 'ViewChannel+SendMessages', '123456789:ViewChannel+SendMessages',
 * '@everyone:ViewChannel'. Every recognised permission name in the string is
 * accumulated — splitting on ':' alone silently dropped the second permission
 * of the 'Allow+Allow' form.
 */
function permBits(list = []) {
  let bits = 0n;
  for (const raw of list) {
    for (const m of String(raw).matchAll(/[A-Za-z]+/g)) {
      if (PERM[m[0]]) bits |= PERM[m[0]];
    }
  }
  return new PermissionsBitField(bits);
}

function toEmbed(embed) {
  if (!embed) return null;
  const e = new EmbedBuilder();
  if (embed.title) e.setTitle(String(embed.title).slice(0, 256));
  if (embed.description) e.setDescription(String(embed.description).slice(0, 4096));
  if (Array.isArray(embed.fields)) {
    for (const f of embed.fields.slice(0, 25)) {
      e.addFields({ name: String(f.name ?? '\u200b').slice(0, 256), value: String(f.value ?? '\u200b').slice(0, 1024), inline: Boolean(f.inline) });
    }
  }
  if (embed.footer?.text) e.setFooter({ text: String(embed.footer.text).slice(0, 2048) });
  return e;
}

// Tiny reminder footer shown under every bot post in the game channels.
export const ACTION_REMINDER = '-# Use /act to open the actions menu | /help for more information about the game. Works in DMs and chat.';
export function withActionReminder(content) {
  const raw = String(content ?? '');
  if (raw.includes('Use /act to open the actions menu')) return raw;
  if (!raw.trim()) return ACTION_REMINDER;
  const room = 2000 - ACTION_REMINDER.length - 1;
  const body = raw.length > room ? raw.slice(0, room).trimEnd() : raw;
  return `${body}\n${ACTION_REMINDER}`;
}

// Discord rejects parse:['roles'] together with an explicit roles:[...] list.
// Normalize so every caller produces a valid allowed_mentions payload.
function normalizeAllowedMentions(allowed) {
  if (!allowed || typeof allowed !== 'object') return allowed;
  const out = { ...allowed };
  if (Array.isArray(out.parse) && out.parse.includes('roles')
      && Array.isArray(out.roles) && out.roles.length) {
    out.parse = out.parse.filter((x) => x !== 'roles');
  }
  return out;
}

function toComponents(buttons = []) {
  if (!buttons.length) return [];
  // A message allows 5 rows x 5 buttons = 25. The old code emitted exactly one
  // row of five, so ballots of 6-20 players silently dropped candidates 6..N.
  // A button with `newRow` starts a fresh row so standalone actions (for
  // example Kill No One) stay visually separated from the player buttons.
  const rows = [];
  let row = new ActionRowBuilder();
  const capped = buttons.slice(0, 25);
  for (const b of capped) {
    if (b.newRow && row.components.length) {
      rows.push(row);
      row = new ActionRowBuilder();
    }
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(String(b.customId).slice(0, 100))
        .setLabel(String(b.label ?? 'Button').slice(0, 80))
        .setStyle(STYLE[b.style] ?? ButtonStyle.Secondary),
    );
    if (row.components.length === 5) {
      rows.push(row);
      row = new ActionRowBuilder();
    }
    if (rows.length >= 5) break;
  }
  if (row.components.length && rows.length < 5) rows.push(row);
  return rows;
}

export function createDiscordAdapter({ client, guildId, log = console }) {
  let guild = null;
  const roleCache = new Map();
  const channelCache = new Map();

  async function getGuild() {
    if (guild) return guild;
    guild = await client.guilds.fetch(guildId);
    return guild;
  }

  async function ensureRole(name) {
    // Spec §1.1: the bot may only ever materialise the three public state
    // roles. Anything else (Wolf, Seer, ...) is a DB-only identity, so this
    // throws instead of leaking a secret role onto a profile.
    assertNoSecretRole(name);
    if (roleCache.has(name)) return roleCache.get(name);
    const g = await getGuild();
    await g.roles.fetch();
    let role = g.roles.cache.find((r) => r.name === name);
    if (!role) {
      role = await g.roles.create({ name, mentionable: true, reason: 'Werewolf §1.1 public state role' });
      log.info?.(`[io] created role "${name}"`);
    }
    // A non-mentionable role renders as <@&id> but pings nobody, so the lobby
    // opt-in and every phase ping silently did nothing. Fix the flag on sight.
    if (!role.mentionable) {
      try {
        await role.setMentionable(true, 'Werewolf: state roles must ping their members');
        log.info?.(`[io] made role "${name}" mentionable`);
      } catch (err) {
        log.warn?.(`[adapter] could not make "${name}" mentionable: ${err?.message ?? err}`);
      }
    }
    roleCache.set(name, role);
    return role;
  }

  async function ensureCategory() {
    const g = await getGuild();
    await g.channels.fetch();
    let cat = g.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === CATEGORY_NAME);
    if (cat) return cat;
    cat = await g.channels.create({
      name: CATEGORY_NAME,
      type: ChannelType.GuildCategory,
      permissionOverwrites: [{ id: g.id, deny: [PermissionFlagsBits.ViewChannel] }],
    });
    return cat;
  }

  const CHANNEL_TYPES = new Set([ChannelType.GuildText, ChannelType.PublicThread, ChannelType.PrivateThread]);
  const THREAD_TYPES = new Set([ChannelType.PublicThread, ChannelType.PrivateThread]);
  const isThread = (ch) => Boolean(ch) && THREAD_TYPES.has(ch.type);

  /**
   * Discord archives threads after inactivity. An archived thread is not in
   * the active-thread list and rejects new sends until unarchived, so a game
   * that reuses a room must unarchive it before touching it again.
   */
  async function unarchiveIfNeeded(ch, reason) {
    if (!isThread(ch)) return ch;
    const archived = ch.archived === true || ch.threadMetadata?.archived === true || ch.isArchived?.() === true;
    if (!archived) return ch;
    try {
      await ch.setArchived?.(false, reason);
      ch.archived = false;
      log.info?.(`[adapter] unarchived thread "${ch.name}"`);
    } catch (err) {
      log.warn?.(`[adapter] could not unarchive thread "${ch.name}": ${err?.message ?? err}`);
    }
    return ch;
  }

  /** Archived threads live outside fetchActiveThreads; search both API shapes. */
  async function findArchivedThread(name) {
    const g = await getGuild();
    const collect = (data) => {
      if (!data?.threads) return null;
      const values = typeof data.threads.values === 'function' ? [...data.threads.values()] : Object.values(data.threads);
      const hit = values.find((t) => t?.name === name && CHANNEL_TYPES.has(t.type));
      if (hit && hit.archived === undefined) hit.archived = true;
      return hit ?? null;
    };
    for (const type of ['public', 'private']) {
      try {
        if (typeof g.channels.fetchArchivedThreads === 'function') {
          const hit = collect(await g.channels.fetchArchivedThreads({ type, limit: 50 }));
          if (hit) return hit;
        }
      } catch (err) {
        log.warn?.(`[adapter] archived thread lookup for "${name}" failed: ${err?.message ?? err}`);
      }
    }
    const parents = [...g.channels.cache.values()].filter(
      (c) => c.type !== ChannelType.PublicThread && c.type !== ChannelType.PrivateThread && typeof c.fetchArchivedThreads === 'function',
    );
    for (const parent of parents) {
      for (const type of ['public', 'private']) {
        try {
          const hit = collect(await parent.fetchArchivedThreads({ type, limit: 50 }));
          if (hit) return hit;
        } catch (err) {
          log.warn?.(`[adapter] archived thread lookup in "${parent.name}" failed: ${err?.message ?? err}`);
        }
      }
    }
    return null;
  }

  async function findChannel(name) {
    if (channelCache.has(name)) {
      return unarchiveIfNeeded(channelCache.get(name), 'Werewolf: room reused');
    }
    const g = await getGuild();
    await g.channels.fetch();
    let ch = g.channels.cache.find((c) => c.name === name && CHANNEL_TYPES.has(c.type));
    if (!ch) {
      // Threads are not guaranteed to be in the guild channel cache; ask the
      // API for the active ones and search both public (11) and private (12).
      try {
        const active = await g.channels.fetchActiveThreads?.();
        if (active?.threads) {
          ch = [...active.threads.values()].find((t) => t.name === name && CHANNEL_TYPES.has(t.type));
        }
      } catch (err) {
        log.warn?.(`[adapter] thread lookup for "${name}" failed: ${err?.message ?? err}`);
      }
    }
    if (!ch) ch = await findArchivedThread(name);
    if (ch) {
      await unarchiveIfNeeded(ch, 'Werewolf: room reused');
      channelCache.set(name, ch);
    }
    return ch ?? null;
  }

  /** Current member ids of a thread, or null when the API cannot tell us. */
  async function threadMemberIds(thread) {
    try {
      const res = await thread.members?.fetch?.();
      if (!res) return null;
      if (res instanceof Map) return [...res.keys()].map(String);
      if (Array.isArray(res)) return res.map((m) => String(typeof m === 'string' ? m : m.id ?? m.userId));
      if (typeof res.values === 'function') return [...res.values()].map((m) => String(typeof m === 'string' ? m : m.id ?? m.userId));
      if (typeof res.keys === 'function') return [...res.keys()].map(String);
    } catch (err) {
      log.warn?.(`[adapter] could not read members of thread "${thread.name}": ${err?.message ?? err}`);
    }
    return null;
  }

  /** Resolve a channel/thread by name, or by snowflake id when target is an id. */
  async function resolveTarget(target) {
    const g = await getGuild();
    if (typeof target === 'string' && /^\d{5,}$/.test(target)) {
      return g.channels.cache.get(target) ?? (await g.channels.fetch(target).catch(() => null));
    }
    return (await findChannel(target)) ?? g.channels.cache.get(target) ?? null;
  }

  async function requireChannel(method, name) {
    const ch = await findChannel(name);
    if (!ch) throw new Error(`${method}: channel not found: ${name}`);
    return ch;
  }

  return {
    /** Permissions the game cannot run without (§1.2 channels, §1.1 roles). */
    async preflight() {
      const g = await getGuild();
      const me = g.members.me ?? (await g.members.fetch(client.user.id));
      const need = {
        ManageChannels: PermissionFlagsBits.ManageChannels,
        ManageRoles: PermissionFlagsBits.ManageRoles,
        SendMessages: PermissionFlagsBits.SendMessages,
        EmbedLinks: PermissionFlagsBits.EmbedLinks,
        ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory,
      };
      const missing = Object.entries(need)
        .filter(([, bit]) => !me.permissions.has(bit))
        .map(([name]) => name);
      // Permission bits are not enough: roles.add() needs the bot's top role
      // ABOVE every state role, or the whole deal fails with 50013 mid-start.
      try {
        await g.roles.fetch();
        for (const name of [PLAYER_ROLE, ...STATE_ROLES]) {
          const role = g.roles.cache.find((r) => r.name === name);
          if (role && me.roles.highest.comparePositionTo(role) <= 0) missing.push(`role-position:${name}`);
        }
      } catch (err) {
        // A failed roles.fetch() is not evidence of a missing permission —
        // blocking every start on it would be worse than proceeding.
        log.warn?.(`[adapter] role hierarchy check skipped: ${err?.message ?? err}`);
      }
      return { ok: missing.length === 0, missing, administrator: me.permissions.has(PermissionFlagsBits.Administrator) };
    },

    /** §1.1: the opt-in ping role the player commands are gated on. */
    async ensurePlayerRole() {
      const role = await ensureRole(PLAYER_ROLE);
      return role.id;
    },

    /** §1.1 state roles as snowflakes, so announcements can actually ping. */
    async stateRoleIds() {
      const [player, alive, dead] = await Promise.all([ensureRole(PLAYER_ROLE), ensureRole('Alive'), ensureRole('Dead')]);
      return { player: player.id, alive: alive.id, dead: dead.id };
    },

    async assignRole(userId, roleName) {
      const g = await getGuild();
      const role = await ensureRole(roleName);
      const member = await g.members.fetch(userId).catch(() => null);
      if (!member) return;
      await member.roles.add(role, 'Werewolf state role');
    },

    async removeRole(userId, roleName) {
      const g = await getGuild();
      const role = g.roles.cache.find((r) => r.name === roleName) ?? (await ensureRole(roleName));
      const member = await g.members.fetch(userId).catch(() => null);
      if (!member) return;
      await member.roles.remove(role, 'Werewolf state role cleanup').catch(() => {});
    },

    /**
     * Flip a public state role on one member. Used by the lobby's
     * "Toggle Werewolf Player Role" button: holding it is what makes the
     * lobby creation ping reach you for future games. Returns true when the
     * role was granted, false when it was removed, null when the member is gone.
     */
    async toggleRole(userId, roleName = PLAYER_ROLE) {
      const role = await ensureRole(roleName);
      const g = await getGuild();
      const member = await g.members.fetch(userId).catch(() => null);
      if (!member) return null;
      const has = Boolean(member.roles?.cache?.has?.(role.id));
      if (has) {
        await member.roles.remove(role, 'Werewolf: toggle role off');
        return false;
      }
      await member.roles.add(role, 'Werewolf: toggle role on');
      return true;
    },

    /** Idempotent: an existing channel of that name is reused, never duplicated. */
    async createChannel({ name, deny = [], allow = [], public: isPublic = false }) {
      const existing = await findChannel(name);
      if (existing) {
        // Re-assert the visibility on reuse. A leftover channel from an earlier
        // game (or one someone edited by hand) may still carry the wrong
        // overwrites, and silently handing back an open "private" channel is a
        // §1.1 leak (or an invisible public room is the opposite bug).
        const g2 = await getGuild();
        if (isPublic) {
          // Public room: everyone on the server can read, only @Alive can write.
          const alive = await ensureRole('Alive');
          await existing.permissionOverwrites
            .edit(g2.id, {
              ViewChannel: true,
              SendMessages: false,
              CreatePublicThreads: false,
              CreatePrivateThreads: false,
              ManageThreads: false,
            }, { reason: 'Werewolf: #village-square public read-only on reuse (no user threads, no thread listing)' })
            .catch(() => {});
          await existing.permissionOverwrites
            .edit(alive.id, {
              ViewChannel: true,
              SendMessages: true,
              CreatePublicThreads: false,
              CreatePrivateThreads: false,
              ManageThreads: false,
            }, { reason: 'Werewolf: @Alive may write in #village-square (no user threads, no thread listing)' })
            .catch(() => {});
        } else {
          await existing.permissionOverwrites
            .edit(g2.id, { ViewChannel: false }, { reason: 'Werewolf §1.1 deny @everyone on reuse' })
            .catch(() => {});
        }
        for (const userId of allow) {
          await existing.permissionOverwrites
            .edit(userId, { ViewChannel: true, SendMessages: true }, { reason: 'Werewolf §1.2 per-user allow' })
            .catch(() => {});
        }
        return existing.id;
      }
      const g = await getGuild();
      const cat = await ensureCategory();
      const overwrites = isPublic
        ? [
            // Readable by the whole server, read-only for @everyone; @Alive
            // (the players in the running game) talk here. Nobody may open
            // threads in the village square: bot secret rooms live under it.
            // ManageThreads is ALSO denied: Discord lets anyone holding that
            // permission discover every private thread in the channel, even
            // if they are not a member. Denying it here blocks moderator roles
            // (Judge/Senator/etc.) from browsing the secret rooms; only
            // server Administrators bypass channel overwrites.
            {
              id: g.id,
              allow: [PermissionFlagsBits.ViewChannel],
              deny: [
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.CreatePublicThreads,
                PermissionFlagsBits.CreatePrivateThreads,
                PermissionFlagsBits.ManageThreads,
              ],
            },
            {
              id: (await ensureRole('Alive')).id,
              allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
              deny: [
                PermissionFlagsBits.CreatePublicThreads,
                PermissionFlagsBits.CreatePrivateThreads,
                PermissionFlagsBits.ManageThreads,
              ],
            },
          ]
        : [{ id: g.id, deny: [PermissionFlagsBits.ViewChannel] }];
      for (const d of deny) {
        const [target, perms] = String(d).split(':');
        if (target === '@everyone' && !isPublic) overwrites[0].deny = [...new Set([...overwrites[0].deny, ...permBits(perms ? [perms] : ['ViewChannel']).toArray()])];
      }
      for (const userId of allow) {
        overwrites.push({ id: userId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] });
      }
      const ch = await g.channels.create({
        name,
        type: ChannelType.GuildText,
        parent: cat.id,
        permissionOverwrites: overwrites,
        reason: isPublic ? 'Werewolf: public read-only #village-square' : 'Werewolf §1.2 private channel',
      });
      channelCache.set(name, ch);
      return ch.id;
    },

    /**
     * Spec 1.2 secret rooms are PRIVATE THREADS under the one public channel
     * (#village-square), not channels of their own. Discord hides a private
     * thread from non-members EXCEPT anyone with ManageThreads - and an
     * Administrator has every permission, including ManageThreads. The parent
     * channel therefore explicitly denies ManageThreads for @everyone and
     * @Alive, so only server Administrators (who bypass overwrites) can list
     * the threads. `invitable: false` stops members adding anyone else.
     * Falls back to the legacy private channel when the guild cannot have
     * private threads (needs Boost Tier 2) or the create call is rejected.
     */
    async createSecretThread({ parent = 'village-square', name, allow = [] }) {
      const existing = await findChannel(name);
      if (existing) {
        await unarchiveIfNeeded(existing, 'Werewolf: den reused');
        if (isThread(existing)) {
          // A room left over from an earlier game can still contain its old
          // wolves/masons/ghosts. Access is membership, so reconcile both ways:
          // remove stale members, then invite the new allow list.
          const allowSet = new Set(allow.map(String));
          const current = await threadMemberIds(existing);
          const botId = client.user?.id ? String(client.user.id) : null;
          if (current) {
            for (const userId of current) {
              if (!userId || allowSet.has(userId) || userId === botId) continue;
              await existing.members?.remove?.(userId, 'Werewolf cleanup: stale den member').catch(() => {});
            }
          }
          for (const userId of allow) {
            await existing.members?.add?.(userId, 'Werewolf 1.2 grant').catch(() => {});
          }
        } else {
          for (const userId of allow) await this.grantChannel(userId, name);
        }
        return existing.id;
      }
      const parentCh = await requireChannel('io.createSecretThread', parent);
      try {
        const t = await parentCh.threads.create({
          name,
          type: ChannelType.PrivateThread,
          invitable: false,
          autoArchiveDuration: 10080,
          reason: 'Werewolf private den',
        });
        channelCache.set(name, t);
        for (const userId of allow) await this.grantChannel(userId, name);
        return t.id;
      } catch (err) {
        log.warn?.('[adapter] private thread "' + name + '" refused (' + (err?.message ?? err) + '); using a private channel');
        return this.createChannel({ name, deny: ['@everyone:ViewChannel'], allow });
      }
    },

    /**
     * Honest deletion: only forget the channel when Discord confirms it is
     * gone. A swallowed failure used to drop the cache entry while the channel
     * (and its old ballot messages / live `vote:<id>` buttons) survived, so
     * the next game silently reused it. Returns true when gone, false when it
     * is still present.
     */
    async deleteChannel(name) {
      const ch = await requireChannel('io.deleteChannel', name);
      try {
        await ch.delete('Werewolf game cleanup §2.1 step 4');
      } catch (err) {
        // Unknown Channel (10003) means someone already deleted it: that is gone.
        if (err?.code === 10003) {
          channelCache.delete(name);
          return true;
        }
        log.warn?.(`[adapter] io.deleteChannel: could not delete ${name}: ${err?.message ?? err} — still present`);
        return false;
      }
      channelCache.delete(name);
      return true;
    },

    /** §8.3: overwrite writes are rate limited per channel — batch them. */
    async setSilenceBulk(userIds, on) {
      return batchWithBackoff(userIds, (userId) => this.setSilence(userId, on));
    },

    /** §8.3: same for den/lodge/graveyard grants on a 20-player start. */
    async grantChannelBulk(userIds, name) {
      return batchWithBackoff(userIds, (userId) => this.grantChannel(userId, name));
    },

    /** Spec §1.2: temporary Silence = per-user SendMessages deny in the village. */
    async setSilence(userId, on) {
      const ch = await requireChannel('io.setSilence', 'village-square');
      await ch.permissionOverwrites
        .edit(userId, { SendMessages: on ? false : null }, { reason: `Werewolf §1.2 silence ${on ? 'applied' : 'cleared'}` })
        .catch(() => {});
      return true;
    },

    /**
     * Pin or unpin one message in a named channel (the runtime keeps the active
     * ballot and the latest story post pinned in #village-square). Best-effort:
     * a Discord refusal is logged and reported as false, never thrown.
     */
    async pinMessage(channelName, messageId, pinned = true) {
      if (!messageId) return false;
      const ch = await requireChannel('io.pinMessage', channelName);
      if (!ch.messages?.fetch) return false;
      let msg = null;
      try {
        msg = await ch.messages.fetch(messageId);
      } catch (err) {
        log.warn?.(`[adapter] io.pinMessage: message ${messageId} not found in ${channelName}: ${err?.message ?? err}`);
        return false;
      }
      if (!msg) return false;
      try {
        if (pinned) await msg.pin('Werewolf: keep the active ballot / latest story pinned');
        else await msg.unpin('Werewolf: superseded');
        return true;
      } catch (err) {
        // Already pinned / already unpinned is the desired state, not a failure.
        const text = String(err?.message ?? err);
        if (/already/i.test(text)) return true;
        log.warn?.(`[adapter] io.pinMessage: ${channelName}/${messageId} ${pinned ? 'pin' : 'unpin'} failed: ${text}`);
        return false;
      }
    },

    /** Remove every pin from a channel (a new game starts with a clean pin board). */
    async clearPins(channelName) {
      const ch = await requireChannel('io.clearPins', channelName);
      if (!ch.messages?.fetchPinned) return 0;
      let pins;
      try {
        pins = await ch.messages.fetchPinned();
      } catch {
        return 0;
      }
      let n = 0;
      for (const msg of pins.values()) {
        try {
          await msg.unpin('Werewolf: new game');
          n += 1;
        } catch {
          /* already unpinned or deleted */
        }
      }
      return n;
    },

    /**
     * Intermission: the game is over and #village-square stays open for
     * post-game talk. Flip the overwrites back to public-writable (@everyone
     * View + Send) and drop the @Alive override; the next start puts the
     * read-only-for-everyone / @Alive-writes shape back.
     */
    async openVillage() {
      const ch = await requireChannel('io.openVillage', 'village-square');
      const g = await getGuild();
      await ch.permissionOverwrites.edit(g.id, { ViewChannel: true, SendMessages: true }, {
        reason: 'Werewolf: intermission - #village-square open to everyone',
      });
      const alive = g.roles.cache.find((r) => r.name === 'Alive');
      if (alive) await ch.permissionOverwrites.delete(alive.id, { reason: 'Werewolf: intermission' }).catch(() => {});
      return true;
    },

    /**
     * Overnight read-only lock for #village-square: @Alive keeps ViewChannel
     * but its SendMessages allow is cleared (null) so the @everyone deny wins.
     * Called with true at night start and false at dawn; intermission
     * openVillage() is separate and unchanged. Best-effort: never throws.
     */
    async setVillageReadOnly(readOnly = true) {
      try {
        const ch = await requireChannel('io.setVillageReadOnly', 'village-square');
        const g = await getGuild();
        const alive = g.roles.cache.find((r) => r.name === 'Alive');
        if (!alive) {
          log.warn?.('[adapter] io.setVillageReadOnly: @Alive role not found - skipped');
          return false;
        }
        await ch.permissionOverwrites.edit(
          alive.id,
          readOnly ? { ViewChannel: true, SendMessages: null } : { ViewChannel: true, SendMessages: true },
          { reason: readOnly ? 'Werewolf: night - #village-square read-only' : 'Werewolf: day - #village-square open' },
        );
        return true;
      } catch (err) {
        log.warn?.(`[adapter] io.setVillageReadOnly(${readOnly}) failed: ${err?.message ?? err}`);
        return false;
      }
    },

    /**
     * §8.3 "Discord Rate Limits": starting a 20+ player game must not fire N
     * unthrottled role writes. Batched with exponential backoff on 429s.
     */
    async assignRolesBulk(pairs) {
      return batchWithBackoff(pairs, ([userId, roleName]) => this.assignRole(userId, roleName), { batchSize: 5 });
    },

    /** Spec §1.2 "Admin Warning": who in this list bypasses channel overwrites. */
    /**
     * Which players can reach a "private" channel regardless of its overwrites?
     * Administrator ignores them outright; Manage Channels can rewrite the
     * overwrite itself. Those are the only two bits that defeat a per-user deny
     * (Manage Roles cannot: the §1.1 allow lists are user ids, not roles).
     * §1.2 secrecy can only be promised for everyone else.
     */
    async privilegedPlayers(userIds) {
      const g = await getGuild();
      const out = {};
      const BITS = [
        ['Administrator', PermissionFlagsBits.Administrator],
        ['Manage Channels', PermissionFlagsBits.ManageChannels],
      ];
      for (const id of userIds) {
        const m = await g.members.fetch(id).catch(() => null);
        if (!m) continue;
        const held = BITS.filter(([, bit]) => m.permissions.has(bit)).map(([name]) => name);
        if (held.length) out[id] = held;
      }
      return out;
    },

    async adminsIn(userIds) {
      const g = await getGuild();
      const out = [];
      for (const id of userIds) {
        const m = await g.members.fetch(id).catch(() => null);
        if (m?.permissions.has(PermissionFlagsBits.Administrator)) out.push(id);
      }
      return out;
    },

    /**
     * Guild display names for a set of user ids. The day ballot and typed
     * targets need real names: a button labelled "…7291" is unreadable, and
     * the DM form of a command has no member picker to fall back on.
     */
    async displayNames(userIds = []) {
      const g = await getGuild();
      const out = {};
      for (const id of userIds) {
        if (!id) continue;
        const m = await g.members.fetch(id).catch(() => null);
        if (m) out[id] = m.displayName ?? m.user?.username ?? null;
      }
      return out;
    },

    /** Remove a player's overwrite on a channel (§8.2 mason-lodge revoke). */
    async revokeChannel(userId, channelName) {
      const ch = await requireChannel('io.revokeChannel', channelName);
      if (ch.type === ChannelType.PrivateThread || ch.type === ChannelType.PublicThread) {
        await ch.members.remove(userId, 'Werewolf 1.2 revoke').catch(() => {});
        return;
      }
      await ch.permissionOverwrites.delete(userId).catch(() => {});
    },

    async grantChannel(userId, channelName) {
      const ch = await requireChannel('io.grantChannel', channelName);
      // A thread has no per-user overwrite: access is membership.
      if (ch.type === ChannelType.PrivateThread || ch.type === ChannelType.PublicThread) {
        await ch.members.add(userId, 'Werewolf 1.2 grant').catch(() => {});
        return;
      }
      await ch.permissionOverwrites
        .edit(userId, { ViewChannel: true, SendMessages: true }, { reason: 'Werewolf §1.2 grant' })
        .catch(() => {});
    },

    async send(target, payload) {
      const ch = await resolveTarget(target);
      if (!ch) {
        log.warn?.(`[adapter] io.send: channel not found: ${target} — announcement dropped`);
        return null;
      }
      // Accept pre-built rows (`components`) as well as our own `buttons` shape:
      // buildRoleCheckButton() returns raw components and was silently dropped (§1.3).
      const components = payload.components ?? toComponents(payload.buttons ?? []);
      if (payload.select) {
        // 5 rows total: a select row plus at most 4 button rows.
        if (components.length >= 5) components.length = 4;
        components.unshift(toSelectRow(payload.select));
      }
      const body = { content: withActionReminder(payload.content).slice(0, 2000), components };
      // Never let player-authored text ping anyone unless the caller opts in.
      body.allowedMentions = normalizeAllowedMentions(payload.allowedMentions) ?? { parse: ['roles'], users: [] };
      const embed = toEmbed(payload.embed);
      if (embed) body.embeds = [embed];
      const msg = await ch.send(body);
      return msg.id;
    },

    async editMessage(target, messageId, payload) {
      const ch = await resolveTarget(target);
      if (!ch) {
        log.warn?.(`[adapter] io.editMessage: channel not found: ${target} — edit skipped`);
        return null;
      }
      const msg = await ch.messages.fetch(messageId).catch(() => null);
      if (!msg) {
        log.warn?.(`[adapter] io.editMessage: message not found: ${messageId} in ${target} — edit skipped`);
        return null;
      }
      // An edit REPLACES components wholesale, so an absent `buttons` used to
      // erase the lobby's Join/Start row on the first refresh.
      const body = { content: withActionReminder(payload.content).slice(0, 2000) };
      if (payload.components !== undefined || payload.buttons !== undefined || payload.select !== undefined) {
        let components = payload.components ?? toComponents(payload.buttons ?? []);
        if (payload.select) {
          if (components.length >= 5) components = components.slice(0, 4);
          else components = [...components];
          components.unshift(toSelectRow(payload.select));
        }
        body.components = components;
      }
      body.allowedMentions = normalizeAllowedMentions(payload.allowedMentions) ?? { parse: ['roles'], users: [] };
      const embed = toEmbed(payload.embed);
      if (embed) body.embeds = [embed];
      await msg.edit(body).catch((err) => {
        // A deleted message between fetch and edit is still an announcement:
        // log it and resolve instead of failing the caller's state transition.
        log.warn?.(`[adapter] io.editMessage: edit failed for ${messageId} in ${target}: ${err?.message ?? err}`);
      });
      return true;
    },

    /** Returns false when the user has DMs closed (the spec's §1.3 fallback). */
    async dm(userId, payload) {
      try {
        const user = await client.users.fetch(userId);
        await user.send({
          content: String(payload.content ?? '').slice(0, 2000),
          allowedMentions: normalizeAllowedMentions(payload.allowedMentions) ?? { parse: [] },
        });
        return true;
      } catch {
        return false;
      }
    },

    /** Best-effort delete of one message; false for unknown/already-deleted. */
    async deleteMessage(channelName, messageId) {
      try {
        if (!messageId) return false;
        const ch = await resolveTarget(channelName);
        if (!ch) return false;
        const msg = await ch.messages.fetch(messageId).catch(() => null);
        if (!msg) return false;
        await msg.delete();
        return true;
      } catch (err) {
        log.warn?.(`[adapter] io.deleteMessage failed for ${messageId} in ${channelName}: ${err?.message ?? err}`);
        return false;
      }
    },

    async findChannelId(name) {
      const ch = await findChannel(name);
      return ch?.id ?? null;
    },

    ephemeral(interaction, content) {
      const body = { content: String(content ?? '').slice(0, 2000), flags: MessageFlags.Ephemeral };
      if (interaction.deferred || interaction.replied) return interaction.followUp(body);
      return interaction.reply(body);
    },
  };
}
