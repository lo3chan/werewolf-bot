// Verification harness for WS-AI-NARRATOR + social utilities (Spec v2 §3.1, §6, §7).
// Usage: npm run verify  (node scripts/verify.mjs)
import assert from 'node:assert/strict';
import {
  MODEL_TIERS,
  GEMMA_SEED,
  mergeModels,
  buildRequestBody,
  redactForAI,
  generateSummary,
  STATIC_MODEL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOTAL_MS,
  DISCOVERY_TIMEOUT_MS,
} from '../src/ai/narrator.js';
import { canSendRumor, stripPings, auditLog } from '../src/social/rumor.js';
import { setLastWords, resolveDeathMessage } from '../src/social/lastwords.js';
import { ALL_ROLES, getHelp, autocompleteRoles } from '../src/social/help.js';
import { validateSettings } from '../src/social/config.js';
import { COMMAND_NAMES } from '../src/index.js';
import { COMMAND_ACCESS } from '../src/runtime/access.js';
import { ABILITIES } from '../src/runtime/game.js';
import { PUBLIC_ROLES } from '../src/discord/secrecy.js';
import { PUBLIC_STATE_ROLES } from '../src/scheduler/lifecycle.js';
import * as rolesMod from '../src/engine/roles.js';
import * as autobalanceMod from '../src/engine/autobalance.js';
import * as wincheckMod from '../src/engine/wincheck.js';
import * as resolverMod from '../src/engine/resolver.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let checks = 0;
const ok = (name, cond) => {
  checks += 1;
  assert.ok(cond, name);
  console.log(`ok ${checks} - ${name}`);
};

const okRes = (text) => ({
  ok: true,
  status: 200,
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
});
const errRes = (status) => ({
  ok: false,
  status,
  statusText: 'ERR',
  json: async () => ({ error: { message: 'mock' } }),
});

// §7.1 tiers + merge
ok('MODEL_TIERS has 5 tiers', MODEL_TIERS.length === 5);
ok(
  'mergeModels appends discovered gemma + flash',
  (() => {
    const m = mergeModels(GEMMA_SEED, ['gemma-9-99b-it', 'gemini-flash-x']);
    return m.slice(0, GEMMA_SEED.length).join() === GEMMA_SEED.join() && m.includes('gemini-flash-x');
  })(),
);

// §7.1 walk: 429 on the FIRST candidate → the next one answers; all-fail →
// static; no-key → static. Order-agnostic: Flash is tried before the Gemma
// chain now, so the check reads the head of MODEL_TIERS instead of hardcoding
// gemma-4-31b-it.
const FIRST_MODEL = MODEL_TIERS[0].models[0];
// The mock body has to pass validateNarration: real prose, over the word floor,
// with none of the prompt-echo markers. "t2" was rejected as too short.
const GOOD = 'Dawn comes grey and slow over the square. No blood on the stones this morning, and nobody missing.';
const walk = await generateSummary(
  { deaths: [{ name: 'Ava', revealedRole: 'Seer', cause: 'maul', lastWords: 'go' }] },
  { fetchImpl: async (u) => (u.includes(FIRST_MODEL) ? errRes(429) : okRes(GOOD)), apiKey: 'k' },
);
ok('429 on the first candidate falls to the next tier', walk.text === GOOD && walk.model !== FIRST_MODEL && walk.model !== STATIC_MODEL);
const dead = await generateSummary({ deaths: [] }, { fetchImpl: async () => errRes(503), apiKey: 'k' });
ok('total failure reaches static template', dead.model === 'static-template');
const nokey = await generateSummary(
  { deaths: [] },
  {
    fetchImpl: async () => {
      throw new Error('must not fetch');
    },
    apiKey: null,
  },
);
ok('no key uses static template', nokey.model === 'static-template');

// §7.2 prepend shape + redaction
const gbody = buildRequestBody('gemma-4-31b-it', 'SYS', 'P');
ok('gemma body has no systemInstruction', !('systemInstruction' in gbody));
const r = redactForAI({
  deaths: [{ name: 'A', revealedRole: 'Wolf', cause: 'hang', lastWords: 'w' }],
  rumorCount: 1,
  thwartedAttack: false,
  livingSecretRoles: { B: 'Wolf' },
  healerId: 'h',
  framerId: 'f',
  silencerId: 's',
  wolfDenLogs: ['x'],
});
ok(
  'redaction keeps allowlist, strips secrets',
  r.deceasedNames[0] === 'A' && !('wolfDenLogs' in r) && !('healerId' in r),
);

// §6 rumor
ok(
  'silenced blocked by default',
  canSendRumor({ isAlive: true, isSilenced: true, rumorsSentToday: 0 }, { rumorEnabled: true, phase: 'day' }).ok === false,
);
ok('ping strip', !stripPings('a @everyone <@&1>').includes('@everyone'));
ok('audit log admin-only', auditLog({ authorId: 'U', message: 'm' }).adminOnly === true);

// §6 last words / §4.1 forger
setLastWords('verify-p', 'hello');
ok('forge wins', resolveDeathMessage({ name: 'N', lastWords: 'hello' }, 'FORGED').message === 'FORGED');
ok(
  'mangled hides role',
  resolveDeathMessage({ name: 'N', role: 'Seer', mangled: true }, null).roleReveal === 'Mangled Beyond Recognition',
);

// §6 help + §3.1 config
ok('ALL_ROLES non-empty, all cards ephemeral', ALL_ROLES.every((x) => getHelp(x, {}).ephemeral === true));
ok('autocomplete capped at 25', autocompleteRoles('').data.choices.length <= 25);
const s = validateSettings({});
ok(
  'config defaults (drunk 3, trapper 1, rumor 1, lockout 30)',
  s.roleTweaks.drunkAwakenNight === 3 &&
    s.roleTweaks.trapperCharges === 1 &&
    s.rumor.maxPerDay === 1 &&
    s.schedule.dawnLockoutMinutes === 30,
);

console.log(`\nverify: ${checks} checks passed (part 1: narrator/social)`);

// ---- Part 2 (INTEGRATION): index command coverage, engine presence,
// test-suite green, secrecy audit, narrator tier constants. Additive only.

// Spec abilities (§4.1-4.3). None of these is a slash command of its own since
// the surface collapse: each is reached through the `/act` panel.
const SPEC_COMMANDS = [
  // §4.1 wolf team
  'maul', 'frame', 'sniff', 'haunt', 'infect', 'silence', 'forge', 'eclipse',
  // §4.2 village team
  'inspect', 'investigate', 'heal', 'witch', 'trap', 'revive', 'assassinate',
  // §4.3 neutral/chaos
  'douse', 'betray',
  // Monster Hunter hunt + Martyr sacrifice, also reached through /act.
  'predict', 'martyr',
];
// The complete registered slash surface: the collapsed ability command, the
// social/role commands and the admin extensions (/phase, /close). taunt is
// the typed social command; predict is only reachable through the /act panel.
const SURFACE_COMMANDS = ['game', 'phase', 'close', 'config', 'act', 'rumor', 'lastwords', 'help', 'myrole', 'taunt'];
ok('COMMAND_NAMES covers the 10-command surface', SURFACE_COMMANDS.every((c) => COMMAND_NAMES.includes(c)));
ok(
  'COMMAND_NAMES has no extras beyond the 10-command surface',
  COMMAND_NAMES.every((c) => SURFACE_COMMANDS.includes(c)),
);
ok('COMMAND_NAMES has no duplicates', new Set(COMMAND_NAMES).size === COMMAND_NAMES.length);
ok(
  'every spec ability is dispatchable through /act',
  COMMAND_NAMES.includes('act') &&
    SPEC_COMMANDS.every((a) => Object.prototype.hasOwnProperty.call(ABILITIES, a)) &&
    COMMAND_ACCESS.act === 'player',
);
{
  const builtNames = (await import('../src/runtime/commands.js')).buildCommands().map((c) => c.toJSON().name);
// No ability is a top-level slash command any more: predict included —
// it is only reachable as a power inside the /act action panel.
  const DIRECT_ABILITY_COMMANDS = new Set();
  ok(
    'no ability name is registered as its own slash command',
    SPEC_COMMANDS.every((a) => DIRECT_ABILITY_COMMANDS.has(a) || (!COMMAND_NAMES.includes(a) && !builtNames.includes(a))),
  );
}

// Engine module presence (§4, §5.2, §8.1, §3.2)
for (const [name, mod, fns] of [
  ['roles', rolesMod, ['ROLES', 'getRole', 'isWolfTeamMember', 'detectsAsWolf']],
  ['autobalance', autobalanceMod, ['autoBalance', 'validateSetup']],
  ['wincheck', wincheckMod, ['checkWin']],
  ['resolver', resolverMod, ['resolveNight']],
]) {
  ok(
    `engine/${name}.js present with ${fns.join(',')}`,
    fns.every((f) => mod[f] !== undefined),
  );
}

// All test files green: run the suite as a subprocess (honest signal, ~1s).
const testFiles = fs.readdirSync(path.join(repoRoot, 'tests')).filter((f) => f.endsWith('.test.mjs'));
ok('expected test files present (incl. any blind-*.test.mjs)', testFiles.length >= 4);
try {
  execFileSync('node', ['--test', ...testFiles.map((f) => path.join('tests', f))], {
    cwd: repoRoot,
    stdio: 'pipe',
    timeout: 120000,
  });
  ok('npm test suite fully green', true);
} catch (e) {
  ok(`npm test suite fully green (failed: ${(e.stdout ?? '').toString().slice(-500)})`, false);
}

// §1.1 secrecy audit: no secret-role strings in role-management paths.
ok('PUBLIC_ROLES is exactly the 3 spec public roles', JSON.stringify(PUBLIC_ROLES) === JSON.stringify(['Werewolf Player', 'Alive', 'Dead']));
ok(
  'lifecycle PUBLIC_STATE_ROLES matches secrecy PUBLIC_ROLES',
  JSON.stringify([...PUBLIC_STATE_ROLES].sort()) === JSON.stringify([...PUBLIC_ROLES].sort()),
);
{
  const SECRET_LITERALS = [
    'Wolf', 'Alpha Wolf', 'Seer', 'Doctor', 'Mayor', 'Mason', 'Psychic',
    'Witch', 'Trapper', 'Shaman', 'Assassin', 'Necromancer', 'Drunk',
    'Insurance Fraudster', 'Arsonist', 'Traitor Wolf', 'Collaborator', 'Detective',
    'Monster Hunter', 'Martyr',
  ];
  const ROLE_API = /roles\.(add|remove|create|set)|setRoles|ALIVE_ROLE|DEAD_ROLE|pingRole|PUBLIC_STATE_ROLES/i;
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
  const leaks = [];
  for (const f of walk(path.join(repoRoot, 'src'))) {
    if (f === path.join(repoRoot, 'src/discord/secrecy.js')) continue; // allowlist home
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (ROLE_API.test(line) && SECRET_LITERALS.some((s) => line.includes(`'${s}'`) || line.includes(`"${s}"`))) {
        leaks.push(`${path.relative(repoRoot, f)}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  // Guard must be wired: every role-mutating module references the allowlist.
  const permsSrc = fs.readFileSync(path.join(repoRoot, 'src/discord/permissions.js'), 'utf8');
  ok('no secret-role strings in discord role management paths', leaks.length === 0);
  if (leaks.length) console.log(`leaks:\n${leaks.join('\n')}`);
  ok('permissions.js guards role changes via assertNoSecretRole', permsSrc.includes('assertNoSecretRole'));
}

// §7.1 narrator tier constants (Gemma 4 first, then Gemini 4, then Flash).
{
  const SPEC_GEMMA = ['gemma-4-31b-it', 'gemma-4-26b-a4b-it'];
  const gemmaTiers = MODEL_TIERS.filter((t) => t.tier <= 2).flatMap((t) => t.models);
  const tier3 = MODEL_TIERS.find((t) => t.tier === 3)?.models ?? [];
  const tier4 = MODEL_TIERS.find((t) => t.tier === 4)?.models ?? [];
  ok('MODEL_TIERS tiers 1-2 are the Gemma 4 IDs in order', JSON.stringify(gemmaTiers) === JSON.stringify(SPEC_GEMMA));
  ok('GEMMA_SEED matches the Gemma 4 seed list', JSON.stringify(GEMMA_SEED) === JSON.stringify(SPEC_GEMMA));
  ok(
    'MODEL_TIERS tier 3 is the Gemini 4 chain',
    tier3.length > 0 && tier3.every((m) => /^gemini-4-/.test(m)),
  );
  ok(
    'MODEL_TIERS tier 4 is the current Flash fallback (no deprecated 3.5 default)',
    tier4.length > 0 && tier4.every((m) => /flash/i.test(m)) && !tier4.includes('gemini-3.5-flash'),
  );
  ok(
    'MODEL_TIERS waterfall is 5 tiers ending flash -> static',
    MODEL_TIERS.length === 5 &&
      MODEL_TIERS[4].tier === 5 &&
      MODEL_TIERS[4].models.includes('static-template'),
  );
  ok(
    'narrator timing budget is coherent (discovery < per-model < total)',
    DISCOVERY_TIMEOUT_MS > 0 &&
      DISCOVERY_TIMEOUT_MS < DEFAULT_TIMEOUT_MS &&
      DEFAULT_TIMEOUT_MS < DEFAULT_TOTAL_MS,
  );
  const narSrc = fs.readFileSync(path.join(repoRoot, 'src/ai/narrator.js'), 'utf8');
  ok(
    'narrator supports the no-hanging prompt + static branches',
    (narSrc.match(/kind === 'no-hanging'/g) ?? []).length >= 2,
  );
}

// ---------------------------------------------------------------------------
// Runtime / deployment checks (added with the execution layer).
// These are the checks that would have caught the shipped-with-no-runtime bug:
// a module that nothing imports is a module that never runs.
// ---------------------------------------------------------------------------
{
  const { buildCommands } = await import('../src/runtime/commands.js');
  const built = buildCommands().map((c) => c.toJSON().name);
  ok('runtime command builders match COMMAND_NAMES exactly', JSON.stringify([...built].sort()) === JSON.stringify([...COMMAND_NAMES].sort()));
  ok('every command builder has a description within Discord limits', buildCommands().every((c) => {
    const j = c.toJSON();
    return typeof j.description === 'string' && j.description.length > 0 && j.description.length <= 100;
  }));
  // The per-ability builders are gone and /act itself takes no options: bare
  // /act opens the role action panel (the Forger's role name arrives via a
  // modal); /help keeps the only autocomplete on the surface (role names).
  const cmdsSrc = fs.readFileSync(path.join(repoRoot, 'src/runtime/commands.js'), 'utf8');
  const routerSrc = fs.readFileSync(path.join(repoRoot, 'src/runtime/router.js'), 'utf8');
  const actJson = buildCommands().map((c) => c.toJSON()).find((c) => c.name === 'act');
  ok('/act has zero options and the panel description',
    actJson && actJson.description === 'Open your role action panel' && (actJson.options ?? []).length === 0);
  ok('/act opens the panel; no typed ability dispatch or /act autocomplete remains',
    /name === 'act'/.test(routerSrc) && /openActPanel\(interaction/.test(routerSrc)
      && !/dispatchAbility/.test(routerSrc) && !/commandName === 'act'/.test(routerSrc)
      && /autocompleteRole/.test(routerSrc));
  {
    const { ACTION_REMINDER } = await import('../src/runtime/discordAdapter.js');
    ok('ACTION_REMINDER is the GUI-only wording',
      ACTION_REMINDER === '-# Use /act to open the actions menu | /help for more information about the game. Works in DMs and chat.');
  }
  ok('router handles Forger modal submits (actforge:) via showModal',
    /isModalSubmit\(\)/.test(routerSrc) && /handleModalSubmit/.test(routerSrc)
      && /actforge:/.test(routerSrc) && /showModal/.test(routerSrc)
      && /forgeRole/.test(routerSrc));
  {
    const runtimeDir = path.join(repoRoot, 'src/runtime');
    const stale = fs.readdirSync(runtimeDir)
      .filter((f) => f.endsWith('.js'))
      .filter((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8').includes('/act ability:'));
    ok('no stale typed /act ability syntax remains in src/runtime', stale.length === 0);
    if (stale.length) console.log(`stale files:\n${stale.join('\n')}`);
  }

  for (const f of ['src/runtime/game.js', 'src/runtime/router.js', 'src/runtime/discordAdapter.js', 'src/runtime/scheduler.js', 'src/runtime/commands.js']) {
    ok(`execution layer present: ${f}`, fs.existsSync(path.join(repoRoot, f)));
  }

  // Import-graph reachability from src/index.js: no orphans.
  const srcFiles = [];
  const walkDir = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(p);
      else if (entry.name.endsWith('.js')) srcFiles.push(path.relative(repoRoot, p));
    }
  };
  walkDir(path.join(repoRoot, 'src'));
  const seen = new Set();
  const queue = ['src/index.js'];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    for (const m of text.matchAll(/from\s+'(\.[^']+)'/g)) {
      const resolved = path.relative(repoRoot, path.resolve(path.dirname(path.join(repoRoot, rel)), m[1]));
      if (fs.existsSync(path.join(repoRoot, resolved))) queue.push(resolved);
    }
  }
  const orphans = srcFiles.filter((f) => !seen.has(f)).sort();
  ok('no orphan modules (every src file is reachable from index.js)', orphans.length === 0);
  if (orphans.length) console.log(`orphans:\n${orphans.join('\n')}`);

  // Deployment artifacts.
  for (const f of ['Dockerfile', 'docker-compose.yml', '.env.example', '.dockerignore']) {
    ok(`deployment artifact present: ${f}`, fs.existsSync(path.join(repoRoot, f)));
  }
  const compose = fs.existsSync(path.join(repoRoot, 'docker-compose.yml')) ? fs.readFileSync(path.join(repoRoot, 'docker-compose.yml'), 'utf8') : '';
  ok('compose pins an explicit subnet', /subnet:\s*["']?192\.168\.\d+\.0\/24/.test(compose));
  ok('compose mounts a persistent data volume for the sqlite store', /werewolf-data:\/data/.test(compose));

  // §1-§8 conformance gates (added once the full spec text was available).
  const read = (rel) => (fs.existsSync(path.join(repoRoot, rel)) ? fs.readFileSync(path.join(repoRoot, rel), 'utf8') : '');
  const game = read('src/runtime/game.js');
  const adapter = read('src/runtime/discordAdapter.js');

  ok('§1.1 assertNoSecretRole guards role creation', /assertNoSecretRole\(name\)/.test(adapter));
  ok('§1.2 silence overwrites applied at dawn and cleared at Night Start',
    /setSilence/.test(adapter) && /_syncSilences\(guildId, out\.silenced/.test(game) && /_syncSilences\(guildId, \[\]\)/.test(game));
  ok('§1.2 secret rooms are private threads under #village-square',
    /createSecretThread/.test(adapter) && /ChannelType\.PrivateThread/.test(adapter) &&
    /createSecretThread/.test(fs.readFileSync(path.join(repoRoot, 'src/runtime/game.js'), 'utf8')));
  ok('§1.2 privilege detection covers Administrator and Manage Channels',
    /privilegedPlayers/.test(adapter) && /Management|ManageChannels/.test(adapter));
  ok('§1.1 channel reuse re-asserts the @everyone ViewChannel deny',
    /deny @everyone on reuse/.test(adapter));
  ok('§1.2 admin-bypass warning removed (dens are private threads an admin cannot read)',
    !/Admin-bypass warning/.test(game));
  ok('game end keeps #village-square open for intermission; /close removes it',
    /openVillage/.test(adapter) && /Intermission/.test(game) && /closeVillage/.test(game) && COMMAND_NAMES.includes('close'));
  ok('§1.3 psychic relay sanitized + delayed + listened for',
    /sanitizeWolfRelay/.test(game) && /pickDelayMs/.test(game) && /messageCreate/.test(read('src/index.js')));
  ok('§3 Admin Setup Menu is a multi-tab select menu', /MENU_SELECT_ID/.test(read('src/runtime/menu.js')) &&
    /isStringSelectMenu/.test(read('src/runtime/router.js')) && /'menu'/.test(read('src/runtime/commands.js')));
  ok('§3.1 every admin toggle maps to a real setting',
    ['voteMode', 'reminderPing', 'aiEnabled', 'maxRumorsPerDay', 'silencerBlocksRumor', 'forgerMode', 'collaboratorDenAccess', 'alphaMasonRevoke']
      .every((k) => game.includes(`${k}:`)));
  ok('§3.1 1-hour reminder ping is armed by the scheduler', /reminderAt/.test(read('src/runtime/scheduler.js')));
  {
    const pa = fs.readFileSync(path.join(repoRoot, 'docker-compose.prod.yml'), 'utf8');
    ok('production compose file has no build context', !/^\s*build:/m.test(pa));
    ok('production compose file has no env_file', !/^\s*env_file:/m.test(pa));
    ok('production compose pins an explicit subnet', /subnet:\s*192\.168\.\d+\.0\/24/.test(pa));
    ok('production compose declares all three secrets', ['DISCORD_TOKEN', 'GEMINI_API_KEY', 'GUILD_ID'].every((k) => pa.includes(k)));
    const df = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8');
    ok('Dockerfile uses COPY --chown (no duplicate layer)',
      df.includes('COPY --chown=node:node') && !/chown -R node:node \/data \/app/.test(df));
    ok('Dockerfile ships scripts/ for in-container verify', /COPY --chown=node:node scripts/.test(df));
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    ok('engines pins node >=23.4 for node:sqlite', />=23\.4/.test(pkg.engines?.node ?? ''));
  }
  {
    const idx = fs.readFileSync(path.join(repoRoot, 'src/index.js'), 'utf8');
    const cfgSrc = fs.readFileSync(path.join(repoRoot, 'src/runtime/config.js'), 'utf8');
    const healthSrc = fs.readFileSync(path.join(repoRoot, 'src/runtime/health.js'), 'utf8');
    ok('boot exits non-zero without DISCORD_TOKEN',
      /DISCORD_TOKEN[\s\S]{0,80}not set/.test(cfgSrc) && /readConfig\(process\.env\)[\s\S]{0,300}process\.exit\(1\)/.test(idx));
    ok('boot refuses the in-memory store fallback', /refusing to run on memory[\s\S]{0,80}exit\(1\)/.test(idx) || /sqlite store unavailable[\s\S]{0,120}process\.exit\(1\)/.test(idx));
    ok('healthz fails when the store is not sqlite or throws a real read',
      /store\.kind !== 'sqlite'/.test(healthSrc) && /store\.listTimers\(\)/.test(healthSrc));
    ok('clientReady body is guarded', /async function onReady\(/.test(idx) && /ready handler failed/.test(idx));
    ok('process has an unhandledRejection guard', /unhandledRejection/.test(idx));
    ok('commands are registered once (guild OR global)', /if \(!cfg\.guildId\)[\s\S]{0,400}commands\.set/.test(idx));
    const rt = fs.readFileSync(path.join(repoRoot, 'src/runtime/router.js'), 'utf8');
    ok('router defers the interaction before long work', /deferReply\(\{ flags: MessageFlags\.Ephemeral \}\)/.test(rt));
    ok('deferred replies edit instead of followUp', /interaction\.deferred && !interaction\.replied[\s\S]{0,120}editReply/.test(rt));
    const gm = fs.readFileSync(path.join(repoRoot, 'src/runtime/game.js'), 'utf8');
    ok('investigative results are delivered', /_deliverResults\(guildId, out\)/.test(gm) && /results\.seer/.test(gm));
    ok('eclipse rewrites the live ballot', /applyEclipse\(/.test(gm));
    ok('assassinate demotes the assassin', /assassinate[\s\S]{0,800}setRole\(gameId, actorId, 'villager'\)/.test(gm));
    const ad = fs.readFileSync(path.join(repoRoot, 'src/runtime/discordAdapter.js'), 'utf8');
    ok('buttons wrap into rows of five', /row\.components\.length === 5/.test(ad));
    ok('edits preserve components when not supplied', /payload\.components !== undefined \|\| payload\.buttons !== undefined/.test(ad));
    ok('preflight checks role hierarchy', /comparePositionTo/.test(ad));
  }
  {
    const gm = fs.readFileSync(path.join(repoRoot, 'src/runtime/game.js'), 'utf8');
    ok('transitions are serialised per guild', /_once\(`dawn:\$\{guildId\}`/.test(gm) && /_once\(`day:/.test(gm));
    // Self-votes are legal on purpose; the dead and non-players are not.
    ok('the ballot allows self-votes but refuses dead targets',
      !/You cannot vote for yourself/.test(gm) && /is already dead/.test(gm) && /Only the living may vote/.test(gm));
    ok('a revive revokes #graveyard', /revokeChannel\?\.\(r\.id, 'graveyard'\)/.test(gm));
    ok('the eclipse is cleared at dawn', /dawnResolvedFor: night, eclipseActive: false/.test(gm));
    ok('the lobby ping resolves the player role id', /this\._playerRoleId = await this\.io\.ensurePlayerRole\(\)/.test(gm));
    const db = fs.readFileSync(path.join(repoRoot, 'src/store/db.js'), 'utf8');
    ok('deleteGame cascades players/actions/timers', /clearPlayers\.run\(gameId\)/.test(db) && /clearAllActions\.run\(gameId\)/.test(db));
    const idx2 = fs.readFileSync(path.join(repoRoot, 'src/index.js'), 'utf8');
    ok('router is live before command registration', idx2.indexOf('routerRef = router;') < idx2.indexOf("guild.commands.set"));
    const lc = fs.readFileSync(path.join(repoRoot, 'src/scheduler/lifecycle.js'), 'utf8');
    ok('cancel deletes #village-square too', /deleteChannels:[^\n]*'village-square'/.test(lc));
  }
  {
    const gm4 = fs.readFileSync(path.join(repoRoot, 'src/runtime/game.js'), 'utf8');
    ok('a stale transition refuses instead of throwing', /if \(!existing\) return \{ ok: false, content: 'No game in this server/.test(gm4));
    ok('three deathless nights end the game as a draw', /staleNights >= 3/.test(gm4));
    const nar = fs.readFileSync(path.join(repoRoot, 'src/ai/narrator.js'), 'utf8');
    ok('the static template has a night-start branch', /kind === 'game-start'/.test(nar));
    ok('§7.2 allowlist stays exactly six keys', /deceasedNames, revealedRoles, causes, lastWords, rumorCount, thwartedAttack/.test(nar));
    const ix = fs.readFileSync(path.join(repoRoot, 'src/index.js'), 'utf8');
    ok('health probe binds before the guild check', ix.indexOf('if (!health)') < ix.indexOf('const guildId = cfg.guildId ??'));
  }
  {
    const gm5 = fs.readFileSync(path.join(repoRoot, 'src/runtime/game.js'), 'utf8');
    ok('the dawn-lockout timer survives a dead game',
      gm5.includes('_lockPackVoteAtDawn(guildId') && /const game = this\._game\(guildId\);\s*\n\s*if \(!game\) return;/.test(gm5));
    ok('a hanging resets the stall counter', /cause: 'hanging' \}\);[\s\S]{0,300}staleNights: 0/.test(gm5));
    const ix5 = fs.readFileSync(path.join(repoRoot, 'src/runtime/health.js'), 'utf8');
    ok('healthz reports the registered command count', /commands: getCommands\?\.\(\) \?\? null/.test(ix5));
  }
  {
    const gm6 = fs.readFileSync(path.join(repoRoot, 'src/runtime/game.js'), 'utf8');
    ok('/help renders the structured card', /formatHelpCard\(card\)/.test(gm6) && /card\.alignment/.test(gm6));
    ok('a same-night repeat is not a cooldown breach', /night !== last && night - last < spec\.cooldownNights/.test(gm6));
    ok('night actions are consumed at dawn', /clearNightActions\(gameId, night\);\s*\n\s*\n\s*\/\/ Stall valve/.test(gm6));
    const cfg = fs.readFileSync(path.join(repoRoot, 'src/social/config.js'), 'utf8');
    {
      const gm = fs.readFileSync(path.join(repoRoot, 'src/runtime/game.js'), 'utf8');
      const cfgFile = fs.readFileSync(path.join(repoRoot, 'src/runtime/config.js'), 'utf8');
      ok('WW_TEST_MODE is opt-in and fills the table with inert phantoms', /WW_TEST_MODE/.test(cfgFile) && /PHANTOM_PREFIX/.test(gm) && /guardPhantoms/.test(gm) && !/testMode = true/.test(cfgFile));
    }
    ok('state roles are created mentionable and phase posts allow role pings', /mentionable: true/.test(fs.readFileSync(path.join(repoRoot, 'src/runtime/discordAdapter.js'), 'utf8')) && /setMentionable\(true/.test(fs.readFileSync(path.join(repoRoot, 'src/runtime/discordAdapter.js'), 'utf8')) && /_ping\('alive'\)/.test(fs.readFileSync(path.join(repoRoot, 'src/runtime/game.js'), 'utf8')));
    ok('the setup menu exposes enum settings as real controls', /MENU_SETTING_PREFIX/.test(fs.readFileSync(path.join(repoRoot, 'src/runtime/menu.js'), 'utf8')) && /parseConfigSelect/.test(fs.readFileSync(path.join(repoRoot, 'src/runtime/router.js'), 'utf8')));
    ok('§3.1 clock strings are schema-validated', /expected a 24h clock time/.test(cfg) && /clockString/.test(cfg));
  }
  ok('resolver conversions are applied by the runtime', /_applyConversions\(guildId, out\.conversions/.test(game));
  ok('night deaths post role reveal + last words', /_applyDeaths\(guildId, out\.deaths, \{ cause: 'night', forged:/.test(game));
  ok('/lastwords accepts living players (§6)', /if \(!me\.alive\) return \{ ok: false, content: 'You are dead/.test(game));
  ok('wiring gates exist as tests', fs.existsSync(path.join(repoRoot, 'tests/wiring.test.mjs')));
  ok('command access table classifies every command',
    /COMMAND_ACCESS/.test(read('src/runtime/access.js')) && /COMMAND_ACCESS\[/.test(read('src/runtime/commands.js')));
  ok('admin commands carry the Manage Server permission bit',
    /setDefaultMemberPermissions\(ADMIN_PERMISSIONS\)/.test(read('src/runtime/commands.js')));
  ok('player commands are scoped to the @Werewolf Player role at boot',
    /guildPermissionPayload/.test(read('src/index.js')) && /ensurePlayerRole/.test(read('src/runtime/discordAdapter.js')));
  ok('live smoke harness ships with the image', fs.existsSync(path.join(repoRoot, 'src/scripts/live-smoke.mjs')));
  ok('§5.2 revive and apprentice-promotion results are applied',
    /_applyRevives\(guildId, out\.revived/.test(game) && /_applyPromotions\(guildId, out\.promotions/.test(game));
  ok('§8.2 instant kill clears the victim\u2019s pending action', /deleteActionsByActor/.test(game) && /deleteActionsByActor/.test(read('src/store/db.js')));
  ok('§5.1 ballot falls back to a dropdown above 20 players',
    /useSelect/.test(game) && /StringSelectMenuBuilder/.test(adapter));
  // Admin forced day/night transition: the command, the manager entry point and
  // the admin gate must all exist, and tests/admin-phase.test.mjs proves them.
  ok('admin forced phase transition is wired end to end',
    /setName\('phase'\)/.test(read('src/runtime/commands.js'))
    && /async forcePhase\(\{ guildId, phase \}\)/.test(game)
    && /name === 'phase'/.test(read('src/runtime/router.js'))
    && /COMMAND_ACCESS\[name\] === 'admin'/.test(read('src/runtime/commands.js'))
    && fs.existsSync(path.join(repoRoot, 'tests/admin-phase.test.mjs')));
  // Every player gets the shared primer with their role card (DM at Start and
  // /myrole), and the primer quotes the configured clock anchors.
  // Targeted abilities must be playable without a member picker (DM has none),
  // and the ballot must label people by name.
  // §4.3 douse is usable by day, and the doctor learns the repeat rule at submit.
  ok('douse works by day and a repeat heal is refused at submit',
    /allowDay: true/.test(game)
    && /same guard cannot be held two nights running/.test(game)
    && fs.existsSync(path.join(repoRoot, 'tests/day-douse-heal.test.mjs')));
  // §4.1 haunt: every night action respects the blocked set, including the ones
  // whose actor used to be dropped (silence) or that resolve outside the
  // resolver (assassin strike).
  ok('a haunt blocks every night action, including silence and the assassin strike',
    /forge-blocked/.test(read('src/engine/resolver.js'))
    && /douse-blocked/.test(read('src/engine/resolver.js'))
    && /silence-blocked/.test(read('src/engine/resolver.js'))
    && /silences: by\('silence'\)/.test(game)
    && /nightmare has you in its grip tonight/.test(game)
    && fs.existsSync(path.join(repoRoot, 'tests/haunt-block.test.mjs')));
  // The pack has to be able to see its own vote: #wolf-den gets a live tally on
  // every maul/infect submit, edited in place, reset when the next night starts.
  ok('the wolf pack vote is posted and updated in #wolf-den',
    /_refreshPackVote/.test(game)
    && /io\.send\('wolf-den'/.test(game)
    && /editMessage\('wolf-den'/.test(game)
    && /packMessageId: null/.test(game)
    && fs.existsSync(path.join(repoRoot, 'tests/pack-vote.test.mjs')));
  ok('targets are picked in the GUI panel (pagination + Forger modal), never typed',
    /actpage:/.test(read('src/runtime/actionPanel.js'))
    && /pageCount/.test(read('src/runtime/actionPanel.js'))
    && /showModal/.test(read('src/runtime/router.js'))
    && /isModalSubmit/.test(read('src/runtime/router.js'))
    && !/collectTargets/.test(read('src/runtime/router.js'))
    && !/_resolveTargetNames/.test(game)
    && /async displayNames\(/.test(adapter));
  ok('every role card carries the shared how-to-play primer',
    /export function howToPlay\(settings = \{\}/.test(game)
    && /howToPlay\(settings/.test(game)
    && /_roleCard\(roleId, rolesByUser, .*settings/.test(game)
    && /_roleCard\(me\.role, rolesByUser, game\.settings/.test(game)
    && fs.existsSync(path.join(repoRoot, 'tests/role-primer.test.mjs')));
  // Role cards are player-facing briefings, not the /help compendium dump: no
  // "Win:"/"Syntax:" labels, no resolver internals, no other roles' names.
  ok('village-square blocks user threads and deletes ones created anyway',
    /CreatePublicThreads: false/.test(adapter)
    && /CreatePrivateThreads: false/.test(adapter)
    && /threadCreate/.test(fs.readFileSync(path.join(repoRoot, 'src/index.js'), 'utf8'))
    && /thread\.delete\(/.test(fs.readFileSync(path.join(repoRoot, 'src/index.js'), 'utf8'))
    && /resolveChannelId/.test(fs.readFileSync(path.join(repoRoot, 'src/index.js'), 'utf8')));
  ok('role cards are spoiler-free briefings, with /help holding the detail',
    fs.existsSync(path.join(repoRoot, 'src/social/briefs.js'))
    && /export const ROLE_BRIEFS/.test(read('src/social/briefs.js'))
    && /roleBrief\(base\)/.test(game)
    && /getHelp\(/.test(game)
    && !/formatHelpCard\(help\)/.test(game));
}

console.log(`\nverify: ${checks} checks passed (total)`);
