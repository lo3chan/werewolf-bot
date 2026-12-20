// Completeness of the player-facing manual (sec 6 /help compendium).
//
// These tests exist because the compendium drifted from the engine: it listed
// 'masons' (no such role) and omitted 'mason' (a real role), advertised
// cooldowns the ability table does not have, documented a /witch syntax the
// builder could not satisfy, and had no entry for most of the 23 commands.
// They also pin the friendly UX: 12-hour times, no spec markers or internal
// names in player-facing copy, shared rendering across both /help paths.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { ROLES } from '../src/engine/roles.js';
import {
  ALL_ROLES,
  ROLE_CARDS,
  COMMAND_HELP,
  getHelp,
  autocompleteRoles,
  toHelpResponse,
  renderHelpCard,
} from '../src/social/help.js';
import { buildCommands } from '../src/runtime/commands.js';
import { ABILITIES, formatHelpCard } from '../src/runtime/game.js';
import { COMMAND_ACCESS } from '../src/runtime/access.js';
import { ACTION_REMINDER } from '../src/runtime/discordAdapter.js';

const builderNames = () => buildCommands().map((b) => b.toJSON().name);
const BANNED = /TODO|FIXME|coming soon|TBD|placeholder|lorem ipsum/i;
const FIELDS = [
  ['alignment', 4],
  ['win', 15],
  ['syntax', 20],
  ['edgeNotes', 60],
];

// Internal jargon that must never reach a player-facing card body. Spec
// section markers (§) live only in source comments.
const JARGON = [
  /\u00a7/,
  /\bAlignment:/,
  /\bSyntax:/,
  /\bWin:/,
  /\bNotes:/,
  /edgeNotes/,
  /\btoggle\b/i,
  /\bstep \d/i,
  /\b(dawnLockoutMin|cooldownNights|maxPerGame|oncePerGame|cubBonusArmed|trapperCharges|drunkAwakenNight|doctorRepeatHeal|collaboratorDenAccess|alphaDoubleAgent|tannerMode|forgerMode)\b/,
  /\b\d+\s*\/\s*game\b/,
];

const body = (card) => toHelpResponse(card).data.content;

test('every role in the engine registry has a card, and only those roles do', () => {
  const engine = Object.keys(ROLES).sort();
  assert.deepEqual(Object.keys(ROLE_CARDS).sort(), engine, 'ROLE_CARDS must mirror src/engine/roles.js');
  assert.deepEqual([...ALL_ROLES].sort(), engine, 'ALL_ROLES must be the engine registry');
  // sec 3.2: Masons spawn in pairs or trios - the id is singular in the engine.
  assert.ok(ALL_ROLES.includes('mason'), 'mason is a real role id');
  assert.ok(!ALL_ROLES.includes('masons'), 'masons is not a role id');
});

test('no role card is a stub: real fields, real length, no filler', () => {
  for (const [id, card] of Object.entries(ROLE_CARDS)) {
    for (const [field, min] of FIELDS) {
      const value = card[field];
      assert.equal(typeof value, 'string', `${id}.${field} must be a string`);
      assert.ok(value.length >= min, `${id}.${field} is only ${value.length} chars (min ${min})`);
      assert.ok(!BANNED.test(value), `${id}.${field} contains filler text`);
    }
    const rendered = getHelp(id, {});
    assert.equal(rendered.kind, 'role', `${id} must resolve to a role card`);
    assert.equal(rendered.roleId, id);
    assert.equal(rendered.roleName, ROLES[id].name, `${id} must carry the engine display name`);
    assert.ok(rendered.title.startsWith(`${ROLES[id].name} - `), `${id} title must use the display name, not the raw id`);
    const text = body(rendered);
    assert.ok(text.length <= 2000, `${id} card exceeds the Discord 2000-char body`);
    assert.ok(text.includes(rendered.alignment) && text.includes(rendered.win), `${id} card body is complete`);
    for (const heading of ['Team', 'Win condition', 'What you can do', 'Good to know']) {
      assert.ok(text.includes(heading), `${id} card is missing the ${heading} section`);
    }
  }
});

test('role cards render friendly sections with no jargon or spec markers', () => {
  for (const id of ALL_ROLES) {
    const text = body(getHelp(id, {}));
    for (const re of JARGON) {
      assert.ok(!re.test(text), `${id} card leaks internal wording (${re})`);
    }
    assert.ok(!/undefined|null|\[object/.test(text), `${id} card has a broken placeholder`);
  }
});

test('the help compendium has no dead roles and every engine role resolves', () => {
  for (const role of ALL_ROLES) {
    const card = getHelp(role, {});
    assert.equal(card.kind, 'role');
    assert.ok(!BANNED.test(`${card.syntax} ${card.edgeNotes}`));
  }
  assert.equal(getHelp('masons', {}).kind, 'unknown-role', 'plural id must not resolve');
  assert.equal(getHelp('not-a-role', {}).kind, 'unknown-role');
  const ac = autocompleteRoles('');
  assert.ok(ac.data.choices.length > 0 && ac.data.choices.length <= 25);
  for (const choice of ac.data.choices) {
    assert.ok(ROLES[choice.value], `autocomplete offered a non-role: ${choice.value}`);
    assert.equal(choice.name, ROLES[choice.value].name, 'autocomplete shows the display role name');
  }
  const filtered = autocompleteRoles('wolf');
  assert.ok(filtered.data.choices.some((c) => c.value === 'wolf'));
  assert.ok(filtered.data.choices.some((c) => c.value === 'white-werewolf' && c.name === 'Traitor Wolf'));
  assert.ok(filtered.data.choices.every((c) => c.value.includes('wolf') || c.name.toLowerCase().includes('wolf')));
  assert.equal(getHelp('Traitor Wolf', {}).kind, 'role', 'display name resolves without autocomplete');
  assert.equal(getHelp('Traitor Wolf', {}).roleName, 'Traitor Wolf');
});

test('every registered command has a help entry and no phantom command is claimed', () => {
  const registered = builderNames();
  assert.equal(registered.length, 10, 'the command surface is 10 commands');
  assert.deepEqual([...registered].sort(), [
    'act', 'close', 'config', 'game', 'help', 'lastwords', 'myrole', 'phase', 'rumor', 'taunt',
  ]);
  assert.ok(!registered.includes('predict'), '/predict is deleted; Predict is a panel ability');
  assert.ok(!registered.includes('forge'), '/forge is deleted; Forge is a panel ability');
  assert.deepEqual(Object.keys(COMMAND_HELP).sort(), [...registered].sort());
  assert.ok(!('predict' in COMMAND_HELP), 'help must not document the deleted /predict command');
  assert.ok(!('forge' in COMMAND_HELP), 'help must not document the deleted /forge command');
  // COMMAND_ACCESS used to classify a /guess command that does not exist.
  assert.deepEqual(Object.keys(COMMAND_ACCESS).sort(), [...registered].sort());
  for (const [name, text] of Object.entries(COMMAND_HELP)) {
    const meta = getHelp(name, {});
    const who = meta.sections.find((s) => s.heading === 'Who can use it')?.lines?.[0] ?? '';
    if (COMMAND_ACCESS[name] === 'admin') {
      assert.match(who, /Admin/i, `/${name} must say it is admin-only`);
    } else {
      assert.match(who, /Player|Everyone/i, `/${name} must say who can use it`);
    }
  }
});

test('every command help entry is usable, non-trivial and self-naming', () => {
  for (const [name, text] of Object.entries(COMMAND_HELP)) {
    assert.ok(text.startsWith(`/${name}`), `${name} help must start with its own slash command`);
    assert.ok(text.length >= 40, `${name} help is only ${text.length} chars`);
    assert.ok(!BANNED.test(text), `${name} help contains filler text`);
  }
  const asRole = getHelp('seer', {});
  assert.equal(asRole.kind, 'role', 'a role lookup wins over a command lookup');
  const asCommand = getHelp('lastwords', {});
  assert.equal(asCommand.kind, 'command');
  assert.equal(asCommand.title, 'How to use /lastwords');
  assert.ok(asCommand.commandId === 'lastwords');
  assert.ok(asCommand.syntax.startsWith('/lastwords'));
  const text = body(asCommand);
  assert.ok(text.includes('Who can use it') && text.includes('Example'), 'command card must explain who and show an example');
  assert.ok(text.length <= 2000);
});

test('general /help is a friendly how-to-play guide with every command listed', () => {
  const general = getHelp(null, {
    schedule: { morningStart: '09:00', nightStart: '21:00' },
    voting: { mode: 'public', tie: 'No Lynch' },
  });
  assert.equal(general.kind, 'general');
  assert.equal(general.title, 'Werewolf - How to Play');
  for (const heading of ['Quick start', 'Schedule', 'Voting', 'Night', 'Roles', 'Player commands', 'Admin commands']) {
    assert.ok(body(general).includes(`**${heading}**`), `general help is missing ${heading}`);
  }
  const text = body(general);
  // every command listed in the structured card (pre-clip source of truth)
  for (const name of Object.keys(COMMAND_HELP)) {
    assert.ok(general.edgeNotes.includes(`/${name}`), `general help must list /${name}`);
  }
  // /act is documented as opening the panel, never as typed ability syntax.
  assert.match(text, /`\/act` opens your action panel/);
  assert.match(COMMAND_HELP.act, /no typed options/);
  assert.match(COMMAND_HELP.act, /action panel/);
  assert.doesNotMatch(text, /ability:/);
  assert.doesNotMatch(text, /\/predict\b/);
  assert.doesNotMatch(text, /\/forge\b/);
  // The full guide, including /phase and /close and the reminder footer,
  // must fit inside Discord's 2000-char cap without clipping.
  for (const name of ['help', 'myrole', 'act', 'rumor', 'lastwords', 'taunt', 'game', 'config', 'phase', 'close']) {
    assert.ok(text.includes(`/${name}`), `rendered general help must list /${name}`);
  }
  assert.ok(!text.endsWith('...'), 'rendered general help must not be clipped');
  assert.ok(text.length + 1 + ACTION_REMINDER.length <= 2000, 'general help plus the reminder footer must fit 2000 chars');
  // Player and admin commands live in separate groups.
  const playerBlock = text.slice(text.indexOf('**Player commands**'), text.indexOf('**Admin commands**'));
  const adminBlock = text.slice(text.indexOf('**Admin commands**'));
  for (const name of ['help', 'myrole', 'act', 'rumor', 'lastwords', 'taunt']) {
    assert.ok(playerBlock.includes(`/${name}`), `/ ${name} belongs under player commands`);
  }
  for (const name of ['game', 'config', 'phase', 'close']) {
    assert.ok(adminBlock.includes(`/${name}`), `/${name} belongs under admin commands`);
  }
  assert.ok(!playerBlock.includes('/game'), 'admin commands must not appear in the player list');
  assert.ok(text.includes('withdraw'), 'voting help must explain that clicking again withdraws the vote');
  assert.match(text, /At least 2 votes/);
  assert.match(text, /No Lynch/);
  assert.ok(!text.includes('8:00 AM ET'), 'explicit schedule must not show default times');
  assert.ok(text.includes('9:00 AM ET') && text.includes('9:00 PM ET'), 'schedule must render in 12-hour ET form');
  assert.ok(text.length <= 2000, 'general help exceeds the Discord 2000-char cap');
  for (const re of JARGON) {
    assert.ok(!re.test(text), `general help leaks internal wording (${re})`);
  }
  assert.ok(!/undefined|null|\[object|@everyone/.test(text), 'general help leaks a placeholder or ping');
});

test('general /help formats clocks in 12-hour ET form including noon and midnight', () => {
  const defaults = body(getHelp(null, {}));
  assert.ok(defaults.includes('8:00 AM ET'), 'default Morning Start must render as 8:00 AM ET');
  assert.ok(defaults.includes('8:00 PM ET'), 'default Night Start must render as 8:00 PM ET');
  const flat = body(getHelp(null, { morningStartET: '07:30', nightStartET: '22:15' }));
  assert.ok(flat.includes('7:30 AM ET') && flat.includes('10:15 PM ET'), 'flat settings keys must be honoured');
  const edges = body(getHelp(null, { schedule: { morningStart: '12:00', nightStart: '00:00' } }));
  assert.ok(edges.includes('12:00 PM ET'), 'noon must render as 12:00 PM ET');
  assert.ok(edges.includes('12:00 AM ET'), 'midnight must render as 12:00 AM ET');
  const central = body(getHelp(null, { schedule: { morningStart: '09:00', nightStart: '21:00', timezone: 'America/Chicago' } }));
  assert.ok(central.includes('9:00 AM CT') && central.includes('9:00 PM CT'), 'timezone label must be respected');
  const random = body(getHelp(null, { voting: { mode: 'anon', tie: 'Random' } }));
  assert.match(random, /random/i, 'Random tie-breaker must be explained');
  assert.match(random, /anonymous/i, 'anonymous ballot mode must be explained');
});

test('role cards quote the real cooldowns and per-game limits in plain words', () => {
  const expectations = [
    ['nightmare-wolf', 'haunt', 'every other night'],
    ['silencer-wolf', 'silence', 'every 3 nights'],
  ];
  for (const [role, ability, phrase] of expectations) {
    assert.ok(ABILITIES[ability].cooldownNights >= 1, `${ability} must declare cooldownNights`);
    assert.ok(
      ROLE_CARDS[role].edgeNotes.includes(phrase),
      `${role} card must state the ${ability} cooldown as "${phrase}"`,
    );
  }
  assert.equal(ABILITIES.forge.maxPerGame, 2, 'forger limit is 2 per game');
  assert.ok(ROLE_CARDS['forger-wolf'].edgeNotes.includes('twice per game'), 'forger must say twice per game');
  for (const role of ['alpha-wolf', 'shaman', 'assassin', 'shadow-wolf']) {
    assert.ok(ROLE_CARDS[role].edgeNotes.includes('once per game'), `${role} must state its once-per-game limit in words`);
  }
  assert.ok(/trap/i.test(ROLE_CARDS['trapper'].edgeNotes), 'trapper card must describe the trap');
  // Traitor Wolf betray (v2): optional, once per game from Night 2; wins alone
  // when every other Wolf is dead; Seer/Detective see Wolf before, Not a Wolf after.
  const white = ROLE_CARDS['white-werewolf'];
  assert.ok(white.syntax.includes('once per game'), 'white card must state the once-per-game limit');
  assert.ok(white.syntax.includes('Night 2'), 'white card must state betray starts on Night 2');
  assert.match(white.syntax, /optional/i, 'white card must say betray is optional');
  assert.doesNotMatch(`${white.syntax} ${white.edgeNotes}`, /every third night|3, 6, 9/i, 'old betray cadence must be gone');
  assert.match(white.edgeNotes, /every other Wolf is dead/i, 'white card must state the solo win');
  assert.match(white.win, /every other Wolf is dead/i, 'white win text must state the solo win');
  assert.match(white.win, /cannot win|pack cannot win/i, 'pack cannot win while Traitor lives');
  assert.match(white.edgeNotes, /before.*betray.*Not a Wolf|Not a Wolf after/i, 'white card must state detection change');
  assert.match(ROLE_CARDS.seer.edgeNotes, /Traitor Wolf reads Wolf before betrayal and Not a Wolf after/i, 'seer card must state Traitor detection');
  assert.match(ROLE_CARDS.detective.edgeNotes, /Traitor Wolf counts as a Wolf before betrayal and Not a Wolf after/i, 'detective card must state Traitor detection');
  assert.doesNotMatch(`${white.syntax} ${white.edgeNotes}`, /even-night|even night/i);
  // The witch card documents panel buttons (Ward/Curse), not typed syntax.
  assert.match(ROLE_CARDS['witch'].syntax, /`\/act`/);
  assert.match(ROLE_CARDS['witch'].syntax, /Ward or Curse buttons/);
  assert.match(ROLE_CARDS['witch'].syntax, /pick a player from the menu/);
  assert.doesNotMatch(ROLE_CARDS['witch'].syntax, /ability:/);
  assert.doesNotMatch(ROLE_CARDS['witch'].syntax, /mode:ward\|curse/);
  assert.doesNotMatch(ROLE_CARDS['witch'].syntax, /player:<name>/);
  assert.match(`${ROLE_CARDS['witch'].syntax} ${ROLE_CARDS['witch'].edgeNotes}`, /unblockable/i);
  assert.match(ROLE_CARDS['witch'].edgeNotes, /Unknown \(hidden by a curse\)/);
  assert.match(ROLE_CARDS['witch'].edgeNotes, /never on yourself/i);
  assert.doesNotMatch(`${ROLE_CARDS['witch'].syntax} ${ROLE_CARDS['witch'].edgeNotes}`, /\bpotion\b|mode:save|mode:kill/i);
  // Insurance Fraudster (id tanner): hanging-only win on the rolled-night Day.
  assert.match(`${ROLE_CARDS['tanner'].win} ${ROLE_CARDS['tanner'].syntax} ${ROLE_CARDS['tanner'].edgeNotes}`, /1d4/);
  assert.match(`${ROLE_CARDS['tanner'].win} ${ROLE_CARDS['tanner'].edgeNotes}`, /hang/i);
  assert.doesNotMatch(`${ROLE_CARDS['tanner'].win} ${ROLE_CARDS['tanner'].syntax} ${ROLE_CARDS['tanner'].edgeNotes}`, /Night 3/);

});

test('/help and role cards are GUI-only: bare /act panel guidance, no typed ability syntax, no /predict or /forge', () => {
  // /help for /act itself: panel language, zero typed options.
  assert.match(COMMAND_HELP.act, /^\/act - /);
  assert.match(COMMAND_HELP.act, /interactive action panel/);
  assert.match(COMMAND_HELP.act, /no typed options/);
  assert.doesNotMatch(COMMAND_HELP.act, /ability:/);
  assert.doesNotMatch(COMMAND_HELP.act, /player:</);
  assert.doesNotMatch(COMMAND_HELP.act, /mode:/);
  const actCard = getHelp('act', {});
  assert.equal(actCard.kind, 'command');
  assert.match(body(actCard), /action panel/);
  assert.doesNotMatch(body(actCard), /ability:/);
  // Deleted commands have no help card at all.
  assert.equal(getHelp('predict', {}).kind, 'unknown-role', '/predict help must not exist');
  assert.equal(getHelp('forge', {}).kind, 'unknown-role', '/forge help must not exist');
  assert.ok(!Object.hasOwn(COMMAND_HELP, 'predict'));
  assert.ok(!Object.hasOwn(COMMAND_HELP, 'forge'));
  // Every role card guides to the panel (or says there is no action); none
  // documents typed /act ability:... / player:... / mode:... syntax.
  for (const [roleId, card] of Object.entries(ROLE_CARDS)) {
    const text = `${card.syntax} ${card.edgeNotes}`;
    assert.doesNotMatch(text, /ability:/, `${roleId} card documents typed ability syntax`);
    assert.doesNotMatch(text, /\/act\s+(ability|player|mode|target):/, `${roleId} card documents typed /act options`);
    assert.doesNotMatch(text, /player:<name>/, `${roleId} card documents typed player:<name>`);
    assert.doesNotMatch(text, /\/predict\b/, `${roleId} card documents the deleted /predict command`);
    assert.doesNotMatch(text, /\/forge\b/, `${roleId} card documents the deleted /forge command`);
    if (/No night action|no night action|No action/i.test(card.syntax)) continue;
    assert.match(card.syntax, /`\/act`/, `${roleId} card must point at the bare /act panel`);
  }
  // Spot-check the two panel-only abilities the brief calls out.
  assert.match(ROLE_CARDS['monster-hunter'].syntax, /open `\/act`, choose Predict, and pick who the pack will maul from the menu/);
  assert.match(ROLE_CARDS['forger-wolf'].syntax, /Open `\/act`.*choose Forge.*pop-up form/);
  assert.match(ROLE_CARDS.seer.syntax, /Open `\/act` each night, choose Inspect, and pick a player from the menu/);
});

test('the /help card renderer is identical on the interaction and manager paths', () => {
  for (const card of [
    getHelp(null, { schedule: { morningStart: '08:00', nightStart: '20:00' } }),
    getHelp('seer', {}),
    getHelp('lastwords', {}),
    getHelp('not-a-role', {}),
  ]) {
    const shared = renderHelpCard(card);
    assert.equal(toHelpResponse(card).data.content, shared, 'toHelpResponse must use renderHelpCard');
    assert.equal(formatHelpCard(card), shared, 'formatHelpCard must use renderHelpCard');
    assert.ok(shared.length <= 2000);
    assert.ok(shared.length > 0);
  }
  // Plain strings and null still behave.
  assert.equal(formatHelpCard('plain'), 'plain');
  assert.equal(renderHelpCard(null), '');
  // Over-long synthetic cards are clipped without cutting mid-sentence when possible.
  const long = renderHelpCard({
    title: 'Long',
    sections: [{ heading: 'Body', lines: ['A sentence that ends. '.repeat(150)] }],
  });
  assert.ok(long.length <= 2000);
  assert.ok(long.endsWith('...'));
});

test('the help source carries no em dashes or curly quotes', () => {
  const src = fs.readFileSync(new URL('../src/social/help.js', import.meta.url), 'utf8');
  // The spec section marker is U+00A7 and is repo convention in comments; the
  // characters that actually break tooling are dashes and smart quotes.
  const banned = ['\u2014', '\u2013', '\u2018', '\u2019', '\u201c', '\u201d', '\u2026'];
  const bad = banned.filter((ch) => src.includes(ch));
  assert.deepEqual(bad, [], `typographic characters in help.js: ${bad.join(' ')}`);
  assert.equal([...src].filter((ch) => ch.charCodeAt(0) > 127 && ch !== '\u00a7').length, 0);
});

test('README and DEPLOY point at the live totals instead of quoting a count', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const deploy = fs.readFileSync(new URL('../DEPLOY.md', import.meta.url), 'utf8');
  for (const [name, doc] of [['README', readme], ['DEPLOY', deploy]]) {
    assert.ok(doc.includes('npm test'), `${name} must tell the reader to run the suite`);
    assert.ok(doc.includes('npm run verify'), `${name} must tell the reader to run verify`);
    // A hardcoded total is a placeholder the moment a test is added: the docs
    // said 371 while the suite ran 438. Quote commands, never counts.
    assert.doesNotMatch(doc, /\b\d{3,4} tests\b/, `${name} quotes a test count that will go stale`);
    assert.doesNotMatch(doc, /\b\d{2,3} (spec\/structural )?checks\b/, `${name} quotes a verify count that will go stale`);
  }
  assert.ok(readme.includes('Node 23.4+'), 'README must quote the engines floor (23.4), not Node 20');
  assert.ok(!/registered globally \*and\*/.test(deploy), 'DEPLOY must not claim double registration');
});
