// sec 6 Social Utilities - Role Compendium (/help [role] with autocomplete).
//
// /help with no argument shows a friendly how-to-play guide (quick start, the
// current schedule, voting and night rules, and the command list); /help <role>
// returns an ephemeral role guide in plain English; /help <command> returns
// "How to use /<command>".
//
// Every card here is derived from the executable truth: the role list comes
// from src/engine/roles.js (so a new role cannot ship without a card) and the
// numbers (cooldowns, per-game limits, phases, target shapes) come from the
// ABILITIES table in src/runtime/game.js and the builders in
// src/runtime/commands.js. tests/help-completeness.test.mjs fails when the two
// drift apart.
//
// Player-facing copy stays free of spec section references and internal
// identifiers; spec refs live only in comments like this one.

import { ROLES } from '../engine/roles.js';
import { detailedRoleDescription } from './roleDescriptions.js';
import { sanitizeEcho } from './safetext.js';
import { nextPhaseTimes, rel, shortTime } from '../time/discordTime.js';

// The engine registry is the single source of truth for which roles exist.
// A hand-maintained list here used to advertise 'masons' (not a role id) and
// omit 'mason' (a real one), so /help autocomplete offered a dead option and
// the real role had no card.
export const ALL_ROLES = Object.freeze(Object.keys(ROLES));

const C = (alignment, win, syntax, edgeNotes) => ({ alignment, win, syntax, edgeNotes });

// Plain-English role guides. Field names stay (alignment/win/syntax/edgeNotes)
// so consumers and tests keep reading the same shape; the wording is written
// for players: no toggle names, internal config keys, step numbers or spec
// section markers.
export const ROLE_CARDS = {
  'wolf': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` each night to choose Maul and pick a player: `/act ability:maul player:<name>`. The pack votes together in #wolf-den, where the live tally shows who voted for whom. After a Wolf Cub dies, the next night lets the pack maul two players.',
    'No pack vote means no kill that night.\n- Picking again the same night replaces your choice, so the pack can settle on one target.\n- You cannot target yourself, a dead player, or the same player twice.\n- The pack vote locks 30 minutes before Night Start by default (the admin can change the lockout).',
  ),
  'wolf-cub': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` each night to vote with the pack: `/act ability:maul player:<name>`. After you die, the very next night gives the pack two target picks for one maul.',
    'Your death arms a one-night bonus: the next night the pack may maul two players, and the bonus is used up after that night.\n- Both victims are chosen in one maul, not two separate votes.\n- Otherwise you vote exactly like any other Wolf.',
  ),
  'collaborator': C(
    'Wolf Team',
    'You win with the Wolf Team, but a lone living Collaborator does not keep the game going: the village still wins if only you remain.',
    'No night action. Use `/myrole` to see privately which players are Wolves.',
    'You read as "Not a Wolf" to inspection.\n- You do not get #wolf-den access by default (the admin can allow it).\n- You count toward the wolves\' numbers and toward the village win check, so you never need to be turned into a Wolf.',
  ),
  'wolf-shaman': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` each night to choose Frame and pick a player: `/act ability:frame player:<name>`.',
    'A framed player reads as a Wolf to inspection until Morning Start.\n- Framing a real Wolf changes nothing.\n- Framing is not a kill; the pack maul is the pack\'s kill.',
  ),
  'wolf-seer': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` each night to choose Sniff and pick a player: `/act ability:sniff player:<name>`.',
    'You learn the target\'s exact role, not just Wolf or Not a Wolf - a Collaborator shows as Collaborator.\n- Framing and false readings do not fool you.\n- Your result arrives privately.\n- A Nightmare Wolf\'s haunt blocks your result for that night.',
  ),
  'nightmare-wolf': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` each night to choose Haunt and pick a player: `/act ability:haunt player:<name>`.',
    'The haunted player cannot use their ability that night.\n- Use it once every other night: after a haunt, the next night is skipped.\n- Picking again the same night changes your target without starting the cooldown early.\n- A blocked ability simply gets no result that night.',
  ),
  'silencer-wolf': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` each night to choose Silence and pick a player: `/act ability:silence player:<name>`.',
    'The silenced player cannot talk in #village-square for the next Day and cannot use /rumor, but their hanging vote still counts.\n- Use it once every 3 nights: after a silence, the next two nights are skipped.\n- Picking again the same night changes your target without starting the cooldown early.',
  ),
  'forger-wolf': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` each night to choose Forge, pick a player, and type the role they should appear as: `/act ability:forge player:<name> text:<role>`.',
    'You can forge twice per game.\n- A forged victim\'s last words may be replaced, or their revealed role may be hidden as "Mangled Beyond Recognition", depending on the admin\'s setup.\n- Picking again the same night replaces the pending forge without spending a second use.',
  ),
  'alpha-wolf': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` each night to choose Infect and pick a player: `/act ability:infect player:<name>`. Once per game, and it replaces that night\'s pack maul.',
    'The victim becomes a Wolf instead of dying; no heal or save can stop the conversion, but an armed trap cancels it.\n- You can infect once per game. You cannot infect a Wolf, a wolf variant, or the White Werewolf; a Collaborator can still be converted into a real Wolf.\n- An infected Mason loses access to #mason-lodge unless the admin enables Double-Agent Mode (the turned Mason keeps the lodge as a spy).\n- An infected Tanner loses their neutral win.',
  ),
  'shadow-wolf': C(
    'Wolf Team',
    'Your team wins once the living wolves (including a Collaborator) equal or outnumber everyone else.',
    'Use `/act` during the Day to choose Eclipse: `/act ability:eclipse`. It needs no target.',
    'For that Day the ballot is anonymous and every living Wolf\'s vote counts twice.\n- You can use it once per game, and only during the Day.\n- The effect lasts for that Day only.',
  ),
  'white-werewolf': C(
    'Neutral (Solo)',
    'You win by being the last player standing.',
    'Use `/act` each night to vote with the pack (`/act ability:maul player:<name>`), and on every third night (3, 6, 9...) you may choose Betray and pick a Wolf to kill: `/act ability:betray player:<name>`. Betray is optional - you can always keep mauling with the pack.',
    'You read as a Wolf, share #wolf-den, and join the pack maul.\n- The wolves cannot win while you are alive.\n- Betray is optional and works only on every third night (3, 6, 9...); a heal or save on the target blocks it.',
  ),
  'seer': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'Use `/act` each night to choose Inspect and pick a player: `/act ability:inspect player:<name>`.',
    'You learn whether the player reads as a Wolf or Not a Wolf.\n- A Collaborator reads Not a Wolf, and a framed player reads Wolf.\n- A haunt blocks your result for that night.\n- An Apprentice can inherit your role if you die.',
  ),
  'detective': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'Use `/act` each night to choose Investigate and pick three different players: `/act ability:investigate`.',
    'You learn only Yes or No: Yes means at least one of the three reads as a Wolf, and you are not told which one.\n- All three must be living and different from each other; you may include yourself.\n- An Apprentice can inherit your role if you die.',
  ),
  'doctor': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'Use `/act` each night to choose Heal and pick a player: `/act ability:heal player:<name>`.',
    'A heal blocks the pack maul and the White Werewolf\'s betrayal on that player; it cannot stop an Alpha Wolf\'s infection.\n- You cannot heal the same player two nights in a row unless the admin turned on repeat healing.\n- An Apprentice can inherit your role if you die.',
  ),
  'witch': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'Use `/act` each night to choose Witch, pick save or kill, and pick a player: `/act ability:witch mode:save player:<name>` or `/act ability:witch mode:kill player:<name>`. Save protects the doomed victim; kill strikes a player of your choice.',
    'The bot privately pings you with the player the pack is about to maul - never if the Alpha Wolf infects someone that night, and it waits for the lockout while infection is still possible.\n- Save blocks the maul and betrayal on that player; it cannot stop an Alpha Wolf\'s infection. Aiming a save at an infection target is ignored and keeps your potion.\n- Kill ignores a trap but is stopped by a Doctor\'s heal.\n- You have only one potion for the whole game, and the first save or kill uses it up.\n- An Apprentice can inherit your role if you die.',
  ),
  'trapper': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'Use `/act` each night to choose Trap: `/act ability:trap`. It needs no target - it arms on yourself.',
    'You can arm your trap once per game (the admin can allow more uses).\n- An armed trap cancels a maul or infection on you and kills one of the attacking wolves at random.\n- A Witch\'s kill ignores your trap.\n- Trap arms on yourself; the Detective may also name themselves in an investigation.',
  ),
  'shaman': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'Use `/act` at night to choose Revive and pick a dead player: `/act ability:revive player:<name>`.',
    'The player returns to life at Morning Start.\n- You can revive once per game, and only at night.\n- If you revive a mentor whose Apprentice already took over the role, they come back as a plain Villager.\n- An Apprentice can inherit your role if you die.',
  ),
  'mason': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'No night action. You share #mason-lodge with the other Masons, created when two or more Masons are in the game.',
    'Masons never start alone: they are dealt in pairs or groups of three.\n- You read as Not a Wolf.\n- An Alpha Wolf\'s infection cuts off your #mason-lodge access unless the admin allows protected Masons to keep it.',
  ),
  'psychic': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'No night action. You receive short, anonymous snippets of #wolf-den talk by private message.',
    'Each snippet has names, mentions, and emojis stripped out, and arrives after a random 15 to 45 minute delay so timing cannot be linked to the den.\n- Your own messages in #wolf-den are never sent to you.',
  ),
  'mayor': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'No night action. Your vote in the Day hanging ballot counts as two.',
    'Your double vote applies as long as you are alive.\n- The 2-vote minimum still applies to the weighted total.\n- A tie still means No Lynch.\n- An Apprentice can inherit your role if you die.',
  ),
  'assassin': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'Use `/act` in any phase to choose Assassinate and pick a player: `/act ability:assassinate player:<name>`. Once per game.',
    'The kill is instant, and you become a plain Villager afterwards.\n- You can assassinate once per game.\n- Your kill can set off an Arsonist\'s retaliation or a Wolf Cub\'s dying bonus.\n- A player you kill loses any pending vote or night action.',
  ),
  'necromancer': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'No night action. While you are alive you can read and write in #graveyard, so you can talk with the dead.',
    'Your access is granted when the game starts and lasts while you live.\n- You read as Not a Wolf.\n- An Apprentice can inherit your role if you die.',
  ),
  'drunk': C(
    'Village Team',
    'Eliminate every living Wolf (this does not change when you awaken).',
    'No night action. You appear as a Villager until the night you awaken.',
    'On Night 3 (or the night the admin chose) you become the first available role from a fixed pool of Village roles.\n- If no role is free, you stay a Villager.\n- The role you receive is fixed in advance, not random.',
  ),
  'apprentice': C(
    'Village Team',
    'When you take over from your mentor, you inherit their win condition.',
    'No night action. When your mentor dies for good, you become their role.',
    'Your mentor must be in the game for you to be dealt.\n- You are told privately the moment the role passes to you.\n- If your mentor is revived later, they come back as a plain Villager.\n- The mentor\'s role does not die with them: you carry it on.',
  ),
  'tanner': C(
    'Neutral (Chaos)',
    'You win by getting yourself killed on Night 3.',
    'No night action. Talk the village and the wolves into hanging you.',
    'Your win only triggers if you die on Night 3.\n- The admin can change this to a shared win or turn the rule off.\n- If an Alpha Wolf infects you, you lose your solo win.',
  ),
  'arsonist': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf. If your fire kills everyone left, the game can end in a Draw.',
    'Use `/act` while alive to choose Douse and pick a player: `/act ability:douse player:<name>`. You can douse by day or by night; a daytime pick takes effect that coming night.',
    'You can keep one player doused at a time - dousing someone new replaces your old target.\n- When you die, your most recently doused player dies with you if they are still alive.\n- With no target marked, or a target already dead, nothing happens.',
  ),
  'villager': C(
    'Village Team',
    'Eliminate every living Wolf, including the White Werewolf.',
    'No night action. Vote in the Day hanging ballot in #village-square.',
    'At least 2 weighted votes are needed to hang anyone, and a tie for first place means No Lynch.\n- A Silencer Wolf can stop you talking in #village-square, but never your vote.',
  ),
  // Ready for the parallel village role: only advertised once the engine
  // registry actually deals it, so ROLE_CARDS keeps mirroring ROLES.
  ...(ROLES.jesus
    ? {
        'jesus': C(
          'Village Team',
          'Eliminate every living Wolf, including the White Werewolf.',
          'No night action while you are dead. Once you have risen, use `/act` each night to choose Heal and pick another living player: `/act ability:heal player:<name>`.',
          'If you are killed, you rise again at the dawn three nights later. You only gain the heal after returning to life, and each night you can heal one other living player, never yourself.',
        ),
      }
    : {}),
};

// Per-command metadata: the usage line (for /help <command> and the general
// list), a plain-English summary, who may use it, and an example.
// Keys are the registered slash command names; tests/help-completeness.test.mjs
// asserts this set equals buildCommands() exactly.
const COMMAND_META = {
  game: {
    usage: '/game create | start | menu | cancel',
    summary: 'Create a lobby, start the game, open the setup menu, or cancel the game.',
    short: 'create, start, or cancel a game, or open the setup menu.',
    who: 'Admin (needs Manage Server)',
    example: '/game create morning:08:00 night:20:00',
  },
  act: {
    usage: '/act [ability] [player]',
    summary: 'Open your role\'s action panel, or name an ability and target to submit in one step. Only powers your role can use are offered.',
    short: 'open your role\'s action panel.',
    who: 'Player (in a game)',
    example: '/act',
  },
  rumor: {
    usage: '/rumor text:<message>',
    summary: 'Post an anonymous rumor in the village (500 characters max).',
    short: 'post an anonymous rumor (500 characters max).',
    who: 'Player (alive, in a game)',
    example: '/rumor text:Watch the baker after dark.',
  },
  lastwords: {
    usage: '/lastwords text:<message>',
    summary: 'Record your last words while you are alive (1,000 characters max). The village reads them when you die.',
    short: 'record your last words while alive.',
    who: 'Player (alive)',
    example: '/lastwords text:It was the butler.',
  },
  help: {
    usage: '/help [role|<command>]',
    summary: 'Show the how-to-play guide, a role guide, or help for a command. Role names autocomplete.',
    short: 'this guide, a role guide, or help for a command.',
    who: 'Everyone',
    example: '/help role:seer',
  },
  myrole: {
    usage: '/myrole',
    summary: 'Privately show your own role card and how to play.',
    short: 'privately show your role card.',
    who: 'Player (in a game)',
    example: '/myrole',
  },
  config: {
    usage: '/config show | set key:<setting> value:<value>',
    summary: 'View or change game settings (times, theme, narrator key).',
    short: 'view or change game settings.',
    who: 'Admin (needs Manage Server)',
    example: '/config show',
  },
  phase: {
    usage: '/phase day | night',
    summary: 'Resolve the current phase immediately instead of waiting for the clock.',
    short: 'resolve the current phase right away.',
    who: 'Admin (needs Manage Server)',
    example: '/phase night',
  },
  close: {
    usage: '/close',
    summary: 'Close #village-square after the post-game break; the next game opens a fresh one.',
    short: 'close #village-square after the post-game break.',
    who: 'Admin (needs Manage Server)',
    example: '/close',
  },
};

export const COMMAND_HELP = Object.freeze(
  Object.fromEntries(
    Object.entries(COMMAND_META).map(([name, meta]) => [name, `${meta.usage} - ${meta.summary}`]),
  ),
);

// Commands are listed in the general guide in two separate groups.
const PLAYER_COMMANDS = ['help', 'myrole', 'act', 'rumor', 'lastwords'];
const ADMIN_COMMANDS = ['game', 'config', 'phase', 'close'];

// Per local docs: discord-api-docs/developers/interactions/
// receiving-and-responding.mdx - EPHEMERAL message flag is `1 << 6` (64);
// autocomplete uses callback type 8 with max 25 choices.
export const EPHEMERAL_FLAG = 1 << 6;
export const AUTOCOMPLETE_CALLBACK_TYPE = 8;
export const AUTOCOMPLETE_CHOICE_LIMIT = 25;

const MAX_CARD_CHARS = 2000;

const ZONE_LABELS = {
  'America/New_York': 'ET',
  'America/Chicago': 'CT',
  'America/Denver': 'MT',
  'America/Los_Angeles': 'PT',
  UTC: 'UTC',
  ET: 'ET',
  CT: 'CT',
  MT: 'MT',
  PT: 'PT',
};

function zoneLabel(zone) {
  const z = String(zone ?? '').trim();
  if (!z) return 'ET';
  return ZONE_LABELS[z] ?? z;
}

/**
 * Render a 24-hour clock value ("08:00", "20:00", "12:00", "00:00") in
 * friendly 12-hour form with a zone label: "8:00 AM ET", "8:00 PM ET".
 * Already-friendly or unparseable values are passed through unchanged so the
 * fallback stays sane rather than printing NaN.
 */
export function formatClock12h(value, zone = '') {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const match = /^(\d{1,2}):([0-5]\d)/.exec(raw);
  if (!match) return raw;
  const hour24 = Number(match[1]);
  if (hour24 > 23) return raw;
  const minutes = match[2];
  const suffix = hour24 < 12 ? 'AM' : 'PM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const label = zoneLabel(zone);
  return `${hour12}:${minutes} ${suffix}${label ? ` ${label}` : ''}`;
}

// Keep a card inside Discord's 2000-char cap without cutting mid-sentence when
// a boundary is close enough to the limit.
function clipCard(text) {
  if (text.length <= MAX_CARD_CHARS) return text;
  const budget = MAX_CARD_CHARS - 3;
  const cut = text.slice(0, budget);
  const sentence = cut.lastIndexOf('. ');
  const line = cut.lastIndexOf('\n');
  const boundary = Math.max(sentence, line);
  const body = boundary > budget * 0.6 ? cut.slice(0, boundary + 1) : cut;
  return `${body.trimEnd()}...`;
}

function splitLines(text) {
  if (text == null) return [];
  return String(text)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}

function sectionsFor(card) {
  if (Array.isArray(card.sections) && card.sections.length > 0) return card.sections;
  // Legacy/flat cards still render in the same friendly shape.
  const out = [];
  if (card.alignment) out.push({ heading: 'Team', lines: [card.alignment] });
  if (card.win) out.push({ heading: 'Win condition', lines: [card.win] });
  if (card.syntax) out.push({ heading: 'What you can do', lines: splitLines(card.syntax) });
  if (card.edgeNotes) out.push({ heading: 'Good to know', lines: splitLines(card.edgeNotes) });
  return out;
}

/**
 * Render any getHelp() card into Discord markdown. Shared by toHelpResponse()
 * (ephemeral interaction reply) and game.js formatHelpCard() (the /help
 * manager path) so both surfaces always produce identical text.
 */
export function renderHelpCard(card) {
  if (card == null) return '';
  if (typeof card === 'string') return card;
  const blocks = [];
  if (card.title) blocks.push(`**${card.title}**`);
  for (const section of sectionsFor(card)) {
    const lines = [];
    if (section.heading) lines.push(`**${section.heading}**`);
    for (const line of section.lines ?? []) {
      if (line) lines.push(String(line));
    }
    if (lines.length > 0) blocks.push(lines.join('\n'));
  }
  return clipCard(blocks.join('\n\n'));
}

// Map a help card to a ChannelMessageWithSource interaction response
// carrying the EPHEMERAL flag (visible only to the clicking user, sec 1.3).
export function toHelpResponse(card) {
  const c = card ?? getHelp(null, {});
  return { type: 4, data: { content: renderHelpCard(c), flags: EPHEMERAL_FLAG } };
}

// Autocomplete responder for `/help [role]`: filters ALL_ROLES by the
// focused option text, capped at 25 choices per the docs.
export function autocompleteRoles(focused = '') {
  const q = String(focused ?? '').trim().toLowerCase();
  const matches = ALL_ROLES.filter((r) => (q === '' ? true : r.includes(q))).slice(
    0,
    AUTOCOMPLETE_CHOICE_LIMIT,
  );
  return {
    type: AUTOCOMPLETE_CALLBACK_TYPE,
    data: { choices: matches.map((r) => ({ name: r, value: r })) },
  };
}

function scheduleNextTag(ms) {
  const short = shortTime(ms);
  if (!short) return '';
  return ` (${short}, ${rel(ms)})`;
}

function generalSections(settings, nowMs = Date.now()) {
  const s = settings ?? {};
  const schedule = s.schedule ?? {};
  const voting = s.voting ?? {};
  const morningRaw = schedule.morningStart ?? schedule.morningStartET ?? s.morningStartET ?? s.morningStart ?? '08:00';
  const nightRaw = schedule.nightStart ?? schedule.nightStartET ?? s.nightStartET ?? s.nightStart ?? '20:00';
  const zone = schedule.timezone ?? s.timezone ?? 'America/New_York';
  const morning = formatClock12h(morningRaw, zone);
  const night = formatClock12h(nightRaw, zone);
  const anonymous = voting.mode === 'anon';
  const randomTie = voting.tie === 'Random';

  const quickStart = [
    '1. **Join the lobby**: click the **Join** button on the lobby post.',
    '2. **`/myrole`** privately shows your role and what you can do.',
    '3. **Day**: vote in the #village-square ballot.',
    '4. **Night**: `/act` opens your action panel.',
    '5. **Before death**: `/lastwords` written while alive is read when you die.',
    '6. **Dead**: talk in #graveyard; no voting or acting.',
  ];

  const nextTimes = nextPhaseTimes(nowMs, morningRaw, nightRaw, zone);
  const scheduleLines = [
    `- Morning Start: **${morning}**${scheduleNextTag(nextTimes.morningAt)} - the night resolves and the Day opens.`,
    `- Night Start: **${night}**${scheduleNextTag(nextTimes.nightAt)} - voting closes and the most-voted player is hanged.`,
  ];

  const votingLines = [
    '- Click a player to vote for them, or **Kill No One** to hang nobody.',
    '- Changed your mind? Click the same choice again to withdraw your vote.',
    '- Most votes wins: that player hangs, or nobody if **Kill No One** wins.',
    '- At least 2 votes are needed to hang anyone.',
    randomTie
      ? '- A tie for first place is broken at random.'
      : '- A tie for first place means No Lynch: nobody is hanged.',
    '- The Mayor\'s vote counts twice.',
    anonymous ? '- This game uses an anonymous ballot.' : '- This game uses a public ballot.',
  ];

  const nightLines = [
    '- Use `/act` to open your role\'s action panel, tailored to what your role can do.',
    '- Change your pick any time until dawn; **Kill No One** is a pack vote option too.',
    '- Wolves coordinate together in #wolf-den.',
    '- Night results arrive privately.',
  ];

  const rolesLines = [
    `There are ${ALL_ROLES.length} roles. Run \`/help role:<name>\` for a role guide (e.g. \`/help role:seer\`), or \`/help <command>\` for a command.`,
  ];

  const playerLines = PLAYER_COMMANDS.filter((name) => COMMAND_META[name]).map(
    (name) => `- \`/${name}\` - ${COMMAND_META[name].short}`,
  );
  const adminLines = ADMIN_COMMANDS.filter((name) => COMMAND_META[name]).map(
    (name) => `- \`/${name}\` - ${COMMAND_META[name].short}`,
  );

  return [
    { heading: 'Quick start', lines: quickStart },
    { heading: 'Schedule', lines: scheduleLines },
    { heading: 'Voting', lines: votingLines },
    { heading: 'Night', lines: nightLines },
    { heading: 'Roles', lines: rolesLines },
    { heading: 'Player commands', lines: playerLines },
    { heading: 'Admin commands', lines: adminLines },
  ];
}

function commandCard(key) {
  const meta = COMMAND_META[key];
  return {
    ephemeral: true,
    kind: 'command',
    commandId: key,
    title: `How to use /${key}`,
    alignment: 'Command',
    win: `Who can use it: ${meta.who}.`,
    syntax: COMMAND_HELP[key],
    edgeNotes: `Example: ${meta.example}. Use /help for the full how-to-play guide.`,
    sections: [
      { heading: 'What it does', lines: [meta.summary] },
      { heading: 'Who can use it', lines: [meta.who] },
      { heading: 'Example', lines: [`\`${meta.example}\``] },
      {
        heading: 'More help',
        lines: ['Run `/help` for the full how-to-play guide, or `/help role:<name>` for a role guide.'],
      },
    ],
  };
}

// getHelp(roleId|null, gameSettings) -> ephemeral card.
export function getHelp(roleId = null, gameSettings = {}, nowMs = Date.now()) {
  const s = gameSettings ?? {};
  if (roleId == null) {
    const schedule = s.schedule ?? {};
    const voting = s.voting ?? {};
    const sections = generalSections(s, nowMs);
    const morningRaw = schedule.morningStart ?? schedule.morningStartET ?? s.morningStartET ?? s.morningStart ?? '08:00';
    const nightRaw = schedule.nightStart ?? schedule.nightStartET ?? s.nightStartET ?? s.nightStart ?? '20:00';
    const zone = schedule.timezone ?? s.timezone ?? 'America/New_York';
    const morning = formatClock12h(morningRaw, zone);
    const night = formatClock12h(nightRaw, zone);
    const tie = voting.tie === 'Random' ? 'Random' : 'No Lynch';
    return {
      ephemeral: true,
      kind: 'general',
      title: 'Werewolf - How to Play',
      alignment: 'General',
      win: 'Village: eliminate every living Wolf. Wolves: equal or outnumber the rest. Neutrals: see their role guide.',
      syntax: `/help [role|<command>] - ${ALL_ROLES.length} role guides and ${Object.keys(COMMAND_HELP).length} commands.`,
      edgeNotes: sections
        .map((section) => [section.heading, ...(section.lines ?? [])].filter(Boolean).join('\n'))
        .join('\n\n'),
      schedule: { morning, night, tie },
      settings: s,
      sections,
    };
  }
  const key = String(roleId).trim().toLowerCase();
  const card = ROLE_CARDS[key];
  if (!card) {
    if (COMMAND_HELP[key]) return commandCard(key);
    const safe = sanitizeEcho(roleId, 80);
    return {
      ephemeral: true,
      kind: 'unknown-role',
      title: `Unknown role: ${safe}`,
      alignment: 'Unknown',
      win: 'Unknown',
      syntax: '/help [role|<command>] - try a role name, or run /help and let autocomplete suggest one.',
      edgeNotes: 'Role not recognized. Try /help role:<name> and pick from the autocomplete list, or run /help to see every role.',
      sections: [
        {
          heading: 'Role not recognized',
          lines: [
            'That name did not match a role or a command.',
            'Use `/help role:<name>` and pick from the autocomplete list, or run `/help` to see the full guide and every role name.',
          ],
        },
      ],
    };
  }
  const role = ROLES[key];
  const roleName = role?.name ?? key;
  const description = detailedRoleDescription(key);
  return {
    ephemeral: true,
    kind: 'role',
    roleId: key,
    roleName,
    title: `${roleName} - Role Guide`,
    alignment: card.alignment,
    win: card.win,
    syntax: card.syntax,
    edgeNotes: card.edgeNotes,
    description,
    sections: [
      { heading: 'Description', lines: [description] },
      { heading: 'Team', lines: [card.alignment] },
      { heading: 'Win condition', lines: [card.win] },
      { heading: 'What you can do', lines: splitLines(card.syntax) },
      { heading: 'Good to know', lines: splitLines(card.edgeNotes) },
    ],
  };
}
