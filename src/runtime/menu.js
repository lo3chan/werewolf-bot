// src/runtime/menu.js — §3 Admin Setup Menu: multi-tab select menu + toggles.
//
// Spec §3: "The /game create setup panel is an interactive, multi-tab menu
// using Discord select menus and toggle buttons. All settings are editable
// until Start Game is pressed."
//
// This module only *renders* the panel and maps a click to a (key, value) pair;
// GameManager.setSetting applies it and re-validates against the §3.1 schema.
// Keeping the rendering free of Discord objects (plain payloads) is what lets
// tests/dashboard code reuse it.

import { nextPhaseTimes, when } from '../time/discordTime.js';

export const MENU_SELECT_ID = 'cfgmenu:tab';
export const MENU_BUTTON_PREFIX = 'cfg:';
export const MENU_SETTING_PREFIX = 'cfgsel:';
export const MENU_FORCE_PREFIX = 'force:';

export const TABS = ['Schedule', 'Voting', 'Rumor', 'Roles', 'Narrator'];

/**
 * Each tab is a list of controls. `toggle` renders two buttons (on/off);
 * `enum` renders one button per allowed value (Discord caps a row at 5).
 */
function tabControls(tab, s, nowMs = Date.now()) {
  const board = s.board ?? {};
  const schedule = board.schedule ?? {};
  const voting = board.voting ?? {};
  const rumor = board.rumor ?? {};
  const tweaks = board.roleTweaks ?? {};
  const ai = board.ai ?? {};

  switch (tab) {
    case 'Schedule': {
      const morningStart = schedule.morningStart ?? '08:00';
      const nightStart = schedule.nightStart ?? '20:00';
      const zone = schedule.timezone ?? 'America/New_York';
      const nextTimes = nextPhaseTimes(nowMs, morningStart, nightStart, zone);
      const nextSuffix = (ms) => (when(ms) ? ` - next ${when(ms)}` : '');
      return {
        lines: [
          `Morning Start: **${morningStart} ET**${nextSuffix(nextTimes.morningAt)}`,
          `Night Start: **${nightStart} ET**${nextSuffix(nextTimes.nightAt)}`,
          `Dawn lockout: **${schedule.dawnLockoutMinutes ?? 30} min**`,
          `1-hour reminder ping: **${schedule.phaseLockReminder ? 'on' : 'off'}**`,
        ],
        controls: [{ type: 'toggle', key: 'reminderPing', label: 'Reminder ping', on: Boolean(schedule.phaseLockReminder) }],
        selects: [
          {
            key: 'timezone',
            label: 'Schedule time zone',
            value: schedule.timezone ?? 'America/New_York',
            choices: ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'UTC'],
          },
        ],
      };
    }
    case 'Voting':
      return {
        lines: [
          `Ballot: **${voting.mode === 'anon' ? 'anonymous' : 'public'}**`,
          `Tie-breaker: **${voting.tie ?? 'No Lynch'}**`,
        ],
        controls: [
          { type: 'toggle', key: 'voteMode', label: 'Anonymous ballot', on: voting.mode === 'anon' },
          { type: 'toggle', key: 'publicBallot', label: 'Public ballot', on: voting.mode !== 'anon' },
        ],
        selects: [
          {
            key: 'tieMode',
            label: 'Tie-breaker',
            value: voting.tie ?? 'No Lynch',
            choices: ['No Lynch', 'Random'],
          },
        ],
      };
    case 'Rumor':
      return {
        lines: [
          `Rumor mill: **${rumor.enabled === false ? 'off' : 'on'}**`,
          `Max per player/day: **${rumor.maxPerDay ?? 1}**`,
          `Allowed: **${rumor.allowedPhases ?? 'Day Only'}**`,
          `Silencer blocks /rumor: **${rumor.silencerBlocks === false ? 'no' : 'yes'}**`,
        ],
        controls: [
          { type: 'toggle', key: 'rumorEnabled', label: 'Rumor mill', on: rumor.enabled !== false },
          { type: 'toggle', key: 'silencerBlocksRumor', label: 'Silencer blocks rumors', on: rumor.silencerBlocks !== false },
        ],
        selects: [
          {
            key: 'maxRumorsPerDay',
            label: 'Max rumors per player per day',
            value: String(rumor.maxPerDay ?? 1),
            choices: ['0', '1', '2', '3', '5'],
          },
          {
            key: 'rumorPhases',
            label: 'Rumors allowed during',
            value: rumor.allowedPhases ?? 'Day Only',
            choices: ['Day Only', 'Anytime'],
          },
        ],
      };
    case 'Roles':
      return {
        lines: [
          `Drunk awakens: **Night ${tweaks.drunkAwakenNight ?? 3}**`,
          `Insurance Fraudster: **${tweaks.tannerMode === 'Shared Win on Night 3 Death' ? 'Shared Win on Rolled-Night Hang' : (tweaks.tannerMode ?? 'Instant Solo Win')}**`,
          `Doctor repeat heal: **${tweaks.doctorRepeat ? 'yes' : 'no'}**`,
          `Trapper charges: **${tweaks.trapperCharges ?? 1}**`,
          `Collaborator den access: **${tweaks.collaboratorDenAccess ? 'on' : 'off'}**`,
          `Alpha Mason revoke: **${tweaks.alphaMasonRevoke === false ? 'off — Double-Agent Mode (turned Mason keeps lodge)' : 'on (turned Mason loses lodge)'}**`,
          `Forger mode: **${tweaks.forgerMode ?? 'Replace Last Words'}**`,
        ],
        controls: [
          { type: 'toggle', key: 'doctorRepeat', label: 'Doctor repeat heal', on: Boolean(tweaks.doctorRepeat) },
          { type: 'toggle', key: 'collaboratorDenAccess', label: 'Collaborator den', on: Boolean(tweaks.collaboratorDenAccess) },
          { type: 'toggle', key: 'alphaMasonRevoke', label: 'Revoke Mason on infect (off = Double-Agent)', on: tweaks.alphaMasonRevoke !== false },
        ],
        selects: [
          {
            key: 'drunkAwakenNight',
            label: 'Drunk awakens on night',
            value: String(tweaks.drunkAwakenNight ?? 3),
            choices: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
          },
          {
            key: 'tannerMode',
            label: 'Insurance Fraudster win mode',
            value: tweaks.tannerMode === 'Shared Win on Night 3 Death' ? 'Shared Win on Rolled-Night Hang' : (tweaks.tannerMode ?? 'Instant Solo Win'),
            choices: ['Instant Solo Win', 'Shared Win on Rolled-Night Hang'],
          },
          {
            key: 'forgerMode',
            label: 'Forger mode',
            value: tweaks.forgerMode ?? 'Replace Last Words',
            choices: ['Replace Last Words', 'Mangle Role Reveal', 'Choice'],
          },
        ],
      };
    case 'Narrator':
    default:
      return {
        lines: [
          `AI narrator: **${ai.enabled === false ? 'off' : 'on'}**`,
          `Theme: **${ai.theme ?? 'Gothic Village'}**`,
          `Tone: **${ai.tone ?? 'Atmospheric'}**`,
        ],
        controls: [
          { type: 'toggle', key: 'aiEnabled', label: 'AI narrator', on: ai.enabled !== false },
        ],
        selects: [
          {
            key: 'theme',
            label: 'Narration theme',
            value: ai.theme ?? 'Gothic Village',
            choices: ['Gothic Village', 'Cyberpunk', 'Pirate Cove', 'Space Station', '1920s Speakeasy'],
          },
          {
            key: 'tone',
            label: 'Narration tone',
            value: ai.tone ?? 'Atmospheric',
            choices: ['Atmospheric', 'Comedic', 'Grim', 'Whimsical'],
          },
        ],
      };
  }
}

/** Payload the adapter can send: one embed, one select row, toggle buttons. */
export function buildMenuPayload(settings, tab = TABS[0], nowMs = Date.now()) {
  const active = TABS.includes(tab) ? tab : TABS[0];
  const { lines, controls, selects = [] } = tabControls(active, settings ?? {}, nowMs);
  const phase = settings?.phase ?? 'lobby';
  const locked = phase !== 'lobby';

  return {
    embed: {
      title: `Werewolf — Admin Setup (${active})`,
      description: [
        lines.join('\n'),
        '',
        locked
          ? '🔒 **Start has been pressed — settings are locked.**'
          : 'Settings stay editable until **Start Game**.',
      ].join('\n'),
      footer: `Tab ${TABS.indexOf(active) + 1}/${TABS.length} · use the dropdown to switch`,
    },
    select: {
      customId: MENU_SELECT_ID,
      placeholder: 'Setup tab',
      options: TABS.map((t) => ({ label: t, value: t, default: t === active })),
    },
    // Enum settings (tie mode, rumor caps, time zone, role tweaks) render as
    // one select row each: the menu used to show these as read-only lines while
    // setSetting already supported them.
    selects: locked
      ? []
      : selects.map((c) => ({
          customId: `${MENU_SETTING_PREFIX}${active}:${c.key}`,
          placeholder: String(c.label).slice(0, 150),
          options: c.choices.map((choice) => ({
            label: String(choice).slice(0, 100),
            value: String(choice),
            default: String(choice) === String(c.value),
          })),
        })),
    // Toggles only; the adapter renders them as buttons and the router routes
    // `cfg:<key>:on|off` back through manager.setSetting. The Schedule tab also
    // carries the forced-transition button: it appears exactly while a game is
    // live, which is when the toggles above are locked.
    buttons: [
      ...(locked
        ? []
        : controls
            .filter((c) => c.type === 'toggle')
            .map((c) => ({
              customId: `${MENU_BUTTON_PREFIX}${active}:${c.key}:${c.on ? 'off' : 'on'}`,
              label: `${c.label}: ${c.on ? 'ON' : 'OFF'}`,
              style: c.on ? 'Success' : 'Secondary',
            }))),
      ...(active === 'Schedule' ? forceButtons(phase) : []),
    ],
  };
}

/**
 * Schedule tab only: one button that resolves the current phase now. Its target
 * is the opposite phase, so the label says what the click will do.
 */
function forceButtons(phase) {
  if (phase !== 'day' && phase !== 'night') return [];
  const toNight = phase === 'day';
  return [
    {
      customId: `${MENU_FORCE_PREFIX}${toNight ? 'night' : 'day'}`,
      label: toNight ? 'Force Night now' : 'Force Day now',
      style: 'Danger',
    },
  ];
}

/** Parse `cfg:<key>:<value>`; null when the id is not a config toggle. */
export function parseConfigButton(customId) {
  if (!String(customId).startsWith(MENU_BUTTON_PREFIX)) return null;
  const parts = String(customId).slice(MENU_BUTTON_PREFIX.length).split(':');
  if (parts.length === 2) return finish(undefined, parts[0], parts[1]);
  if (parts.length >= 3) return finish(parts[0], parts[1], parts[2]);
  return null;
}

/** Parse `force:<phase>`; null when the id is not a forced transition button. */
export function parseForceButton(customId) {
  const id = String(customId ?? '');
  if (!id.startsWith(MENU_FORCE_PREFIX)) return null;
  const phase = id.slice(MENU_FORCE_PREFIX.length);
  return phase === 'day' || phase === 'night' ? { phase } : null;
}

/** Parse `cfgsel:<tab>:<key>`; the chosen value arrives as the select value. */
export function parseConfigSelect(customId) {
  const id = String(customId ?? '');
  if (!id.startsWith(MENU_SETTING_PREFIX)) return null;
  const [tab, key] = id.slice(MENU_SETTING_PREFIX.length).split(':');
  if (!key) return null;
  return { tab: TABS.includes(tab) ? tab : TABS[0], key };
}

function finish(tab, key, value) {
  if (!key || !value) return null;
  const on = value === 'on';
  if (key === 'publicBallot') return { tab, key: 'voteMode', value: on ? 'public' : 'anon' };
  return { tab, key, value: on ? 'true' : 'false' };
}
