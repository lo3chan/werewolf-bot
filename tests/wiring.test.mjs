// tests/wiring.test.mjs — static gates against the recurring defect class.
//
// Every bug found in this repo so far was the same shape: a module returned or
// exported something and the layer above never consumed it (resolver `revived`
// dropped, `silenced` dropped, settings schema unreachable, nine modules
// imported by nothing). Behavioural tests can all stay green while that is
// true. These gates read the source and fail the build when a producer has no
// consumer.
//
// They are deliberately source-text based: the point is to catch a missing link
// even when nobody wrote a test for the feature yet.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ABILITIES } from '../src/runtime/game.js';
import { buildCommands } from '../src/runtime/commands.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('wiring: producer -> consumer gates', () => {
  it('every field the night resolver returns is consumed by the runtime', () => {
    const resolver = read('src/engine/resolver.js');
    const runtime = read('src/runtime/game.js');

    // The single structured return of resolveNight().
    const ret = resolver.match(/return \{ deaths[\s\S]*?\};/);
    assert.ok(ret, 'resolveNight return statement not found — update this gate');

    const keys = ret[0]
      .replace(/return \{|\};/g, '')
      .split(',')
      .map((s) => s.trim().split(':')[0].trim())
      .filter((k) => /^[a-zA-Z_$][\w$]*$/.test(k));

    assert.ok(keys.length >= 8, `expected the full resolver payload, parsed ${keys.length}: ${keys.join(',')}`);
    const dropped = keys.filter((k) => !new RegExp(`\\b(out\\.|res\\.)${k}\\b`).test(runtime));
    assert.deepEqual(dropped, [], `resolver output produced but never applied: ${dropped.join(', ')}`);
  });

  it('every §3.1 settings field reaches a runtime consumer', () => {
    const config = read('src/social/config.js');
    const game = read('src/runtime/game.js');

    // Field names declared in the zod board schema.
    const fields = [...config.matchAll(/^\s{2}([a-zA-Z]+): z\./gm)].map((m) => m[1]);
    assert.ok(fields.length > 12, `expected the §3.1 board fields, parsed ${fields.length}`);

    // A field counts as consumed if the runtime mentions it, or if it is mapped
    // through one of the three board->runtime translators.
    const unconsumed = fields.filter((f) => !new RegExp(`\\b${f}\\b`).test(game));
    assert.deepEqual(unconsumed, [], `§3.1 setting declared but never read at runtime: ${unconsumed.join(', ')}`);
  });

  it('every ability is reached through /act, which is gated by ABILITIES', () => {
    const built = buildCommands().map((c) => c.toJSON().name);
    const abilities = Object.keys(ABILITIES);
    // Surface commands, gated elsewhere: game/config/phase/close by Manage
    // Server, help is public, rumor/lastwords/myrole by the router's membership
    // gate (COMMAND_ACCESS === 'player') plus their own alive checks, act
    // dispatches into ABILITIES when a panel control submits (router refuses
    // unknown names before submit), and taunt is role-checked directly in
    // GameManager.taunt. No ability name may also be a slash command:
    // Predict and Forge live only in the panel.
    const surface = new Set(['game', 'help', 'config', 'phase', 'close', 'rumor', 'lastwords', 'myrole', 'act', 'taunt']);
    const missing = built.filter((n) => !surface.has(n) && !abilities.includes(n));
    assert.deepEqual(missing, [], `commands with no ABILITIES gate (never role-checked): ${missing.join(', ')}`);
    assert.equal(built.length, 10, 'the command surface is 10 commands');
    assert.ok(!built.includes('predict'), '/predict is deleted; Predict is a panel ability');
    assert.ok(!built.includes('forge'), '/forge is deleted; Forge is a panel ability');
    // The ability entry point must be registered as bare /act with no options.
    assert.ok(built.includes('act'), '/act must be the registered ability entry point');
    const act = buildCommands().find((c) => c.toJSON().name === 'act').toJSON();
    assert.equal(act.description, 'Open your role action panel');
    assert.deepEqual(act.options ?? [], [], '/act takes zero slash options');
    const perAbility = built.filter((n) => abilities.includes(n));
    assert.deepEqual(perAbility, [], `no ability may also be a slash command: ${perAbility.join(', ')}`);
  });

  it('every role named in an ability gate exists in the role table', () => {
    const roles = read('src/engine/roles.js');
    const ids = new Set([...roles.matchAll(/'([a-z][a-z-]*)(?::[a-z]+)?':\s*def\(/g)].map((m) => m[1]));
    const unknown = [];
    for (const [ability, spec] of Object.entries(ABILITIES)) {
      for (const r of spec.roles ?? []) {
        const base = String(r).split(':')[0];
        if (!ids.has(base)) unknown.push(`${ability}:${base}`);
      }
    }
    assert.deepEqual(unknown, [], `abilities gated on roles that do not exist: ${unknown.join(', ')}`);
  });

  it('every exported module is reachable from the entrypoint (no islands)', () => {
    const seen = new Set(['src/index.js']);
    const queue = ['src/index.js'];
    while (queue.length) {
      const file = queue.pop();
      const src = read(file);
      for (const m of src.matchAll(/from ['"](\.[^'"]+)['"]/g)) {
        const resolved = path
          .relative(ROOT, path.resolve(path.dirname(path.join(ROOT, file)), m[1]))
          .replaceAll('\\', '/');
        if (fs.existsSync(path.join(ROOT, resolved)) && !seen.has(resolved)) {
          seen.add(resolved);
          queue.push(resolved);
        }
      }
    }
    const all = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (e.name.endsWith('.js')) all.push(rel);
      }
    };
    walk('src');
    const orphans = all.filter((f) => !seen.has(f)).sort();
    assert.deepEqual(orphans, [], `modules unreachable from index.js: ${orphans.join(', ')}`);
  });
});

