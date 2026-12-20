// tests/role-descriptions.test.mjs - detailed role descriptions:
// coverage (every engine role plus the incoming jesus role), length budget for
// the pinned post, plain theme hygiene, mentor labels, unknown fallback and
// the /help surface wiring.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ROLES, getRole } from '../src/engine/roles.js';
import { ROLE_DETAILS, detailedRoleDescription } from '../src/social/roleDescriptions.js';
import { ALL_ROLES, ROLE_CARDS, getHelp, renderHelpCard } from '../src/social/help.js';
import { ROLE_BRIEFS, roleBrief } from '../src/social/briefs.js';

const MIN_LEN = 110;
const MAX_LEN = 190;

const PLACEHOLDER = /TODO|FIXME|TBD|coming soon|placeholder|lorem ipsum/i;
const JARGON = [
  /\u00a7/,
  /\bAlignment:/,
  /\bSyntax:/,
  /\bWin:/,
  /edgeNotes/,
  /\btoggle\b/i,
  /\bstep \d/i,
  /\b(dawnLockoutMin|cooldownNights|maxPerGame|oncePerGame|cubBonusArmed|trapperCharges|drunkAwakenNight|doctorRepeatHeal|collaboratorDenAccess|alphaDoubleAgent|tannerMode|forgerMode)\b/,
  /\b\d+\s*\/\s*game\b/,
];
// Infra/agent words that must never reach player-facing prose.
const INFRA = /\b(api key|secret|password|token)\b/i;

const expectedIds = () => [...new Set([...Object.keys(ROLES), 'jesus'])].sort();

test('ROLE_DETAILS is frozen and covers every engine role plus jesus exactly once', () => {
  assert.equal(Object.isFrozen(ROLE_DETAILS), true, 'ROLE_DETAILS must be frozen');
  assert.deepEqual(Object.keys(ROLE_DETAILS).sort(), expectedIds(), 'ROLE_DETAILS must cover ROLES plus jesus with no extras');
  for (const id of Object.keys(ROLES)) {
    assert.ok(ROLE_DETAILS[id], `${id} is missing a detailed description`);
  }
  assert.ok(ROLE_DETAILS.jesus, 'jesus must be described before the role merges');
  assert.match(ROLE_DETAILS.jesus, /three nights later/i);
  assert.match(ROLE_DETAILS.jesus, /heal/i);
});

test('every description is compact, plain ASCII and within the post length budget', () => {
  for (const [id, text] of Object.entries(ROLE_DETAILS)) {
    assert.equal(typeof text, 'string', `${id} description must be a string`);
    assert.equal(text, text.trim(), `${id} has surrounding whitespace`);
    assert.ok(text.length >= MIN_LEN, `${id} description is ${text.length} chars (min ${MIN_LEN})`);
    assert.ok(text.length <= MAX_LEN, `${id} description is ${text.length} chars (max ${MAX_LEN})`);
    assert.ok(!/\n/.test(text), `${id} description must be one paragraph`);
    assert.match(text, /^[\x20-\x7e]+$/, `${id} description must be plain ASCII`);
    assert.ok(!/^\s*#|\*\*/.test(text), `${id} description must not use markdown headings or bold`);
    assert.match(text, /\.$/, `${id} description must end with a sentence stop`);
    assert.ok(text.split('. ').length >= 2, `${id} description should be 2-3 sentences`);
    assert.ok(!PLACEHOLDER.test(text), `${id} description contains filler text`);
    for (const re of JARGON) {
      assert.ok(!re.test(text), `${id} description leaks internal wording (${re})`);
    }
    assert.ok(!INFRA.test(text), `${id} description leaks an internal name`);
    assert.ok(!/<@|<#|@everyone|@here/.test(text), `${id} description must not contain a mention`);
    assert.ok(!/\b\d{17,20}\b/.test(text), `${id} description must not contain a Discord id`);
    assert.ok(!/undefined|null|\[object/.test(text), `${id} description has a broken placeholder`);
  }
});

test('descriptions cover the key mechanics for representative roles', () => {
  assert.match(ROLE_DETAILS.wolf, /maul/i);
  assert.match(ROLE_DETAILS['wolf-cub'], /two maul targets/i);
  assert.match(ROLE_DETAILS['nightmare-wolf'], /every other night/i);
  assert.match(ROLE_DETAILS['silencer-wolf'], /every 3 nights/i);
  assert.match(ROLE_DETAILS['forger-wolf'], /Twice per game/i);
  assert.match(ROLE_DETAILS['alpha-wolf'], /Once per game/i);
  assert.match(ROLE_DETAILS['white-werewolf'], /Traitor Wolf/);
  assert.match(ROLE_DETAILS['white-werewolf'], /once per game/i);
  assert.match(ROLE_DETAILS['white-werewolf'], /Night 2/i);
  assert.match(ROLE_DETAILS['white-werewolf'], /every other Wolf is dead/i);
  assert.doesNotMatch(ROLE_DETAILS['white-werewolf'], /every third night|3, 6, 9/i);
  assert.match(ROLE_DETAILS.witch, /one charge/i);
  assert.match(ROLE_DETAILS.witch, /Ward/i);
  assert.match(ROLE_DETAILS.witch, /Curse/i);
  assert.match(ROLE_DETAILS.witch, /unblockable/i);
  assert.doesNotMatch(ROLE_DETAILS.witch, /potion|save the pack/i);

  assert.match(ROLE_DETAILS.trapper, /Once per game/i);
  assert.match(ROLE_DETAILS.shaman, /Once per game/i);
  assert.match(ROLE_DETAILS.assassin, /Once per game/i);
  assert.match(ROLE_DETAILS.drunk, /Night 3/i);
  assert.match(ROLE_DETAILS.arsonist, /douse/i);
  assert.match(ROLE_DETAILS.tanner, /Insurance Fraudster/i);
  assert.match(ROLE_DETAILS.tanner, /1d4/);
  assert.match(ROLE_DETAILS.tanner, /hang/i);
  assert.doesNotMatch(ROLE_DETAILS.tanner, /Night 3/i);

  assert.match(ROLE_DETAILS.villager, /no night action/i);
});

test('detailedRoleDescription returns the base text, appends mentor names and degrades safely', () => {
  for (const [id, text] of Object.entries(ROLE_DETAILS)) {
    assert.equal(detailedRoleDescription(id), text, `${id} must return its stored text`);
    assert.equal(detailedRoleDescription(id.toUpperCase()), text, `${id} lookup must be case-insensitive`);
    assert.equal(detailedRoleDescription(id, { mentor: null }), text, `${id} with no mentor must not append a sentence`);
    assert.ok(!/Your mentor is/.test(detailedRoleDescription(id)), `${id} must not mention a mentor by default`);
  }
  // Apprentice inherits from a named engine role.
  const apprentice = detailedRoleDescription('apprentice', { mentor: 'seer' });
  assert.ok(apprentice.startsWith(ROLE_DETAILS.apprentice), 'mentor sentence must be appended after the base text');
  assert.ok(apprentice.endsWith('Your mentor is the Seer.'), 'mentor sentence must use the engine display name');
  assert.equal(
    detailedRoleDescription('apprentice', { mentor: 'doctor' }),
    `${ROLE_DETAILS.apprentice} Your mentor is the Doctor.`,
  );
  // A dealt apprentice id ("apprentice:seer") still resolves; an unknown
  // mentor id falls back to the raw label instead of throwing.
  assert.equal(detailedRoleDescription('apprentice:seer'), ROLE_DETAILS.apprentice);
  assert.match(detailedRoleDescription('apprentice', { mentor: 'mystery-role' }), /Your mentor is the mystery-role\.$/);
  // Unknown roles return a neutral fallback, never undefined or a throw.
  for (const unknown of ['not-a-role', '', null, undefined, 'masons']) {
    const text = detailedRoleDescription(unknown);
    assert.ok(typeof text === 'string' && text.length > 10, 'unknown role fallback must be a readable string');
    assert.match(text, /Ask an admin/i);
    assert.ok(!/undefined|null/.test(text));
  }
  // Sanity: getRole drives the mentor label.
  assert.equal(getRole('seer')?.name, 'Seer');
});

test('every role guide in /help carries the detailed description', () => {
  for (const id of ALL_ROLES) {
    const card = getHelp(id, {});
    assert.equal(card.kind, 'role', `${id} must resolve to a role card`);
    const expected = detailedRoleDescription(id);
    assert.equal(card.description, expected, `${id} card must expose the detailed description`);
    assert.equal(card.sections[0].heading, 'Description', `${id} card must open with a Description section`);
    assert.deepEqual(card.sections[0].lines, [expected], `${id} Description section must hold the detailed text`);
    const body = renderHelpCard(card);
    assert.ok(body.includes(expected), `${id} rendered card must include the detailed description`);
    assert.ok(body.length <= 2000, `${id} rendered card exceeds the Discord cap`);
    for (const heading of ['Team', 'Win condition', 'What you can do', 'Good to know']) {
      assert.ok(body.includes(`**${heading}**`), `${id} card lost its ${heading} section`);
    }
    // Help must not leak the brief-table command path or internal jargon.
    for (const re of JARGON) assert.ok(!re.test(body), `${id} help card leaks internal wording (${re})`);
  }
});

test('role cards and DM briefs stay ready for the jesus role and keep their separate jobs', () => {
  for (const id of ALL_ROLES) {
    assert.ok(ROLE_CARDS[id], `${id} must have a help card`);
    assert.ok(ROLE_BRIEFS[id], `${id} must have a short DM brief`);
    const brief = roleBrief(id);
    assert.ok(brief.blurb && brief.blurb.length > 20, `${id} brief is too thin`);
    assert.notEqual(brief.blurb, detailedRoleDescription(id), `${id} brief is meant to stay short and spoiler-free`);
  }
  assert.deepEqual(Object.keys(ROLE_CARDS).sort(), Object.keys(ROLES).sort(), 'ROLE_CARDS must mirror ROLES');
  assert.deepEqual(
    Object.keys(ROLE_BRIEFS).filter((k) => !Object.keys(ROLES).includes(k)),
    [],
    'briefs for roles that do not exist',
  );
  // Once the engine registry deals jesus, every surface must already cover it.
  if (ROLES.jesus) {
    assert.ok(ROLE_CARDS.jesus, 'jesus help card must be advertised when the registry deals it');
    assert.ok(ROLE_BRIEFS.jesus, 'jesus brief must be advertised when the registry deals it');
    const card = getHelp('jesus', {});
    assert.equal(card.kind, 'role');
    assert.ok(renderHelpCard(card).includes(detailedRoleDescription('jesus')));
  }
});
