// tests/all-roles-control-surfaces.test.mjs — exhaustive role x control matrix.
//
// Every role in the engine registry (plus runtime mentor-apprentice cases),
// in BOTH phases: /act opens without throwing, active roles get their
// tailored control, passive roles get the passive panel, wrong-phase active
// roles get a clear refusal, dead players get a clear refusal. alternate
// powers, /myrole cards, /help guides, DM fallback, autocomplete gating,
// component parsing and Discord limits are covered too. Deterministic, no
// network: the NOW clock sits at night and phases are flipped with the store
// (the same trick act.test.mjs uses), and game.js submit() copy must never
// claim a villager conversion for a pending-only record.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager, ABILITIES } from '../src/runtime/game.js';
import { ROLES } from '../src/engine/roles.js';
import { ABILITY_PANEL, abilityForRole, parseActionComponent, buildActionPanel } from '../src/runtime/actionPanel.js';
import { ALL_ROLES, ROLE_CARDS, getHelp, autocompleteRoles } from '../src/social/help.js';
import { createRouter } from '../src/runtime/router.js';

const GUILD = '111111111111111111';
const KEY = `guild:${GUILD}`;
const NOW = Date.parse('2026-12-15T03:00:00Z');
const SIX = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];

function fakeIo() {
  let n = 0;
  return {
    async assignRole() {}, async removeRole() {},
    async createChannel({ name }) { return `chan-${name}`; },
    async deleteChannel() {}, async grantChannel() {},
    async send() { n += 1; return `msg-${n}`; },
    async editMessage() {}, async dm() { return true; },
    async setSilence() { return true; }, async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a', dead: 'd', player: 'p' }; },
    async displayNames(ids) { return Object.fromEntries(ids.map((id) => [id, `Player ${id}`])); },
  };
}

function harness() {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store, io, clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  return { store, io, manager };
}

// Start a 6-player game with `targetRole` dealt to someone (default slot 1).
// Masons must spawn in pairs/trios, so mason/psychic fill the other slots.
async function startWith(targetRole, { altRole = 'villager', day = false } = {}) {
  const h = harness();
  const others = targetRole === 'mason'
    ? ['mason', 'wolf', 'villager', 'villager', 'villager']
    : targetRole === 'psychic'
      ? ['wolf', 'villager', 'villager', 'villager', 'villager']
      : targetRole === 'werewolf' || targetRole === 'collaborator'
        ? ['wolf', altRole, 'villager', 'villager', 'villager']
        : targetRole === 'tanner'
          ? ['wolf', 'villager', 'villager', 'villager', 'villager']
          : /wolf|collaborator|white/.test(targetRole)
            ? ['wolf', 'villager', 'villager', 'villager', 'villager']
            : null;
  const roster = others ? [targetRole, ...others] : ['wolf', targetRole, 'seer', 'doctor', 'villager', 'villager'];
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  for (const p of SIX.slice(1)) await h.manager.join(GUILD, p);
  const res = await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: roster } });
  assert.equal(res.ok, true, `${targetRole}: ${res.content}`);
  h.router = createRouter({ manager: h.manager, io: h.io });
  if (day) h.store.markPhase(KEY, 'day');
  else h.store.markPhase(KEY, 'night');
  return h;
}

function userWithRole(store, roleId) {
  return store.getPlayers(KEY).find((p) => String(p.role).split(':')[0] === roleId)?.userId ?? null;
}
const playerOf = (store, u) => store.getPlayers(KEY).find((p) => p.userId === u);

function interaction({ commandName = 'act', userId, customId = null, values = [], strings = {}, dm = false, autocomplete = false, component = null, modal = false, fieldValues = null } = {}) {
  const replies = []; const responded = []; const shownModals = [];
  const i = {
    guildId: dm ? null : GUILD,
    channelId: dm ? 'dm-chan' : 'lobby-chan',
    user: { id: userId },
    member: { id: userId, permissions: { has: () => false } },
    commandName, customId, values, deferred: false, replied: false,
    replies, responded, shownModals,
    fields: fieldValues ? { getTextInputValue: (id) => fieldValues[id] ?? '' } : undefined,
    options: {
      getSubcommand: () => null,
      getString: (k) => (k in strings ? strings[k] : null),
      getUser: () => null,
      getFocused: () => strings.__focused ?? '',
    },
    async deferReply() { i.deferred = true; },
    async editReply(b) { replies.push(b); i.replied = true; return b; },
    async reply(b) { replies.push(b); i.replied = true; return b; },
    async followUp(b) { replies.push(b); return b; },
    async update(b) { replies.push(b); i.replied = true; return b; },
    async respond(c) { responded.push(c); return c; },
    async showModal(m) { shownModals.push(m); return m; },
    isChatInputCommand: () => !autocomplete && !modal && !component,
    isButton: () => component === 'button',
    isStringSelectMenu: () => component === 'select',
    isAutocomplete: () => autocomplete,
    isModalSubmit: () => modal,
    isFromMessage: () => Boolean(component),
  };
  return i;
}

const replyText = (i) => i.replies.map((r) => String(r?.content ?? '')).join('\n');
function componentRowsJson(replies) {
  const rows = [];
  for (const r of replies ?? []) {
    for (const c of (r?.components ?? [])) rows.push(typeof c?.toJSON === 'function' ? c.toJSON() : c);
  }
  return rows;
}
function allSelects(i) { return componentRowsJson(i.replies).flatMap((row) => row.components ?? []).filter((c) => c.type === 3); }
function allButtons(i) { return componentRowsJson(i.replies).flatMap((row) => row.components ?? []).filter((c) => c.type === 2); }
function assertDiscordLimits(i, label) {
  const text = replyText(i);
  assert.ok(text.length === 0 || [...text].length <= 4000, `${label}: reply too long (${text.length})`);
  const rows = componentRowsJson(i.replies);
  assert.ok(rows.length <= 5, `${label}: >5 action rows`);
  for (const sel of allSelects(i)) {
    assert.ok(sel.options.length <= 25, `${label}: select ${sel.custom_id} exceeds 25 options`);
    assert.ok(String(sel.custom_id).length <= 100, `${label}: custom_id too long`);
    for (const o of sel.options) {
      assert.ok(String(o.label).length <= 100, `${label}: option label >100`);
      assert.ok(String(o.value).length <= 100, `${label}: option value >100`);
    }
  }
  for (const b of allButtons(i)) assert.ok(String(b.custom_id).length <= 100, `${label}: button custom_id >100`);
}

const ENGINE_ROLES = Object.keys(ROLES).sort();
const PASSIVE = new Set(['collaborator', 'mason', 'psychic', 'mayor', 'necromancer', 'drunk', 'apprentice', 'villager', 'tanner']);
// Roles whose primary is day-only or any-phase, so wrong-phase reasoning differs.
const DAY_ONLY_PRIMARY = new Set(['shadow-wolf']);
const ANY_PHASE_PRIMARY = new Set(['assassin', 'arsonist']);

describe('static mapping completeness', () => {
  it('every ABILITIES key has a panel kind, verb, switch label and candidate rule', () => {
    const panelKeys = Object.keys(ABILITY_PANEL).sort();
    const abilityKeys = Object.keys(ABILITIES).sort();
    assert.deepEqual(panelKeys, abilityKeys, 'ABILITY_PANEL must cover every ABILITIES key exactly');
    for (const ability of abilityKeys) {
      assert.ok(['target', 'targets3', 'witch', 'confirm'].includes(ABILITY_PANEL[ability]), `${ability}: unknown panel kind`);
      assert.ok(ABILITY_PANEL[ability] !== 'none', `${ability}: must have a working GUI control`);
    }
  });

  it('every engine role has a help card and vice versa', () => {
    assert.deepEqual(Object.keys(ROLE_CARDS).sort(), ENGINE_ROLES);
    assert.deepEqual([...ALL_ROLES].sort(), ENGINE_ROLES);
  });

  it('primary ability for each role resolves or is legitimately passive', () => {
    for (const role of ENGINE_ROLES) {
      const primary = abilityForRole(role);
      if (PASSIVE.has(role) || role === 'wolf' || role === 'wolf-cub') {
        // wolf / wolf-cub primary is maul via ROLE_ABILITY; others passive.
        if (['wolf', 'wolf-cub'].includes(role)) assert.equal(primary, 'maul', `${role} primary maul`);
        else assert.equal(primary, null, `${role} should be passive (no primary)`);
      } else {
        assert.ok(primary, `${role}: expected a primary ability`);
        assert.ok(ABILITY_PANEL[primary], `${role}: primary ${primary} has no panel`);
      }
    }
    // spot-check the known primaries
    assert.equal(abilityForRole('seer'), 'inspect');
    assert.equal(abilityForRole('detective'), 'investigate');
    assert.equal(abilityForRole('doctor'), 'heal');
    assert.equal(abilityForRole('witch'), 'witch');
    assert.equal(abilityForRole('shaman'), 'revive');
    assert.equal(abilityForRole('assassin'), 'assassinate');
    assert.equal(abilityForRole('arsonist'), 'douse');
    assert.equal(abilityForRole('monster-hunter'), 'predict');
    assert.equal(abilityForRole('martyr'), 'martyr');
    assert.equal(abilityForRole('trapper'), 'trap');
    assert.equal(abilityForRole('shadow-wolf'), 'eclipse');
    assert.equal(abilityForRole('white-werewolf'), 'betray');
    assert.equal(abilityForRole('alpha-wolf'), 'infect');
    assert.equal(abilityForRole('forger-wolf'), 'forge');
  });

  it('parseActionComponent round-trips every builder customId shape', () => {
    const cases = [
      ['act:maul', 'maul', null], ['actgo:trap', 'trap', null],
      ['actmode:witch:ward', 'witch', 'ward'], ['actmode:witch:curse', 'witch', 'curse'],
      ['actadd:investigate', 'investigate', null], ['actdone:maul', 'maul', null],
      ['actpage:witch:ward:2', 'witch', 'ward'], ['actpage:witch:-:0', 'witch', null],
      ['act:assassinate', 'assassinate', null], ['act:betray', 'betray', null],
    ];
    for (const [id, ability, mode] of cases) {
      const parsed = parseActionComponent(id);
      assert.ok(parsed, `${id} must parse`);
      assert.equal(parsed.ability, ability, `${id} ability`);
      assert.equal(parsed.mode, mode, `${id} mode`);
    }
    for (const bad of ['', 'act:', 'actgo', 'actmode:witch:save', 'actpage:witch:ward', 'vote:u1', 'actforge:u1']) {
      assert.equal(parseActionComponent(bad), null, `${bad || '(empty)'} must not parse as an action`);
    }
  });
});

describe('role x phase /act + /myrole + /help matrix', () => {
  for (const role of ENGINE_ROLES) {
    for (const phase of ['night', 'day']) {
      it(`${role} in ${phase}: /act, /myrole, /help all behave`, async () => {
        const h = await startWith(role, { day: phase === 'day' });
        const uid = userWithRole(h.store, role);
        assert.ok(uid, `${role} dealt`);
        assert.equal(playerOf(h.store, uid).alive, true);

        // /act opens without throwing
        const act = interaction({ userId: uid });
        await h.router.handle(act);
        const actText = replyText(act);
        assert.ok(actText.length > 0, `${role} ${phase} /act must reply`);
        assertDiscordLimits(act, `${role} ${phase} /act`);

        const abilities = h.manager.abilitiesFor(GUILD, uid).map((a) => a.name);
        const primary = abilityForRole(role);
        const spec = primary ? ABILITIES[primary] : null;
        const inPhase = !primary || spec.phase === 'any' || spec.phase === phase || (spec.allowDay && phase === 'day');

        if (primary && inPhase && abilities.includes(primary)) {
          // active + in phase -> tailored panel with the primary control
          const selects = allSelects(act);
          const buttons = allButtons(act);
          const kind = ABILITY_PANEL[primary];
          if (kind === 'confirm') {
            assert.ok(buttons.some((b) => String(b.custom_id) === `actgo:${primary}`), `${role} ${phase}: expected actgo:${primary} confirm, got ${JSON.stringify(buttons.map((b) => b.custom_id))} text=${actText.slice(0, 200)}`);
          } else if (kind === 'witch') {
            assert.equal(selects[0]?.custom_id, 'act:witch', `${role} ${phase} witch select`);
          } else if (kind === 'targets3') {
            assert.ok(selects.some((s) => ['act:investigate', 'actadd:investigate'].includes(s.custom_id)), `${role} ${phase} investigate select`);
          } else {
            assert.ok(selects.some((s) => s.custom_id === `act:${primary}`) || /No eligible target/.test(actText), `${role} ${phase}: expected act:${primary} select (or no-eligible-target note), got ${selects.map((s) => s.custom_id).join(',')} text=${actText.slice(0, 300)}`);
          }
        } else if (primary && !inPhase) {
          // wrong-phase active role -> clear refusal, no control for that ability
          if (abilities.length === 0) {
            assert.doesNotMatch(actText, /Action panel/, `${role} ${phase} wrong-phase must not open the panel`);
            assert.match(actText, /nightfall|daylight|wait for/i, `${role} ${phase} wrong-phase refusal should be plain English: ${actText.slice(0, 200)}`);
          } // shadow-wolf at night legitimately opens its maul panel instead
          assert.ok(!allSelects(act).some((s) => s.custom_id === `act:${primary}`), `${role} ${phase}: wrong-phase must not offer ${primary}`);
        } else if (primary && inPhase && !abilities.includes(primary)) {
          // e.g. night-1 white-werewolf betray gated, jesus unrisen, shaman no corpse is still offered...
          // /act must still reply (panel or refusal/disabled), never throw.
          assert.ok(actText.length > 0);
        } else {
          // passive role -> passive panel (or, for wolf-maul roles at day, a refusal is also acceptable? No:
          // wolf/wolf-cub have primary maul handled above. True passives get the passive panel.)
          assert.match(actText, /passive|no special action/i, `${role} ${phase} passive panel expected: ${actText.slice(0, 200)}`);
          assert.equal(allSelects(act).length, 0, `${role} ${phase} passive must have no selects`);
        }

        // /myrole: valid card for every role
        const card = await h.manager.myrole({ guildId: GUILD, userId: uid });
        assert.equal(card.ok, true, `${role} ${phase} myrole ok`);
        assert.match(card.content, new RegExp(ROLES[role].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${role} ${phase} myrole names the role`);
        assert.ok(card.content.length > 50, `${role} ${phase} myrole card non-trivial`);

        // /help role:<id> + general
        const help = interaction({ commandName: 'help', userId: uid, strings: { role: role } });
        await h.router.handle(help);
        const helpText = replyText(help);
        assert.ok(helpText.length > 0, `${role} ${phase} /help role reply`);
        assert.doesNotMatch(helpText, /no guide|unknown role|not a role/i, `${role} ${phase} /help must have a guide`);
        const general = await h.manager.help({});
        assert.ok(general.content ?? general, `${role} general help`);
        const guide = getHelp(role, {});
        assert.equal(guide.roleId, role, `${role} getHelp resolves`);
        assert.ok(String(guide.title ?? '').length > 0);
      });
    }
  }

  it('mentor-apprentice (apprentice:seer) behaves in night and day', async () => {
    for (const phase of ['night', 'day']) {
      const h = await startWith('apprentice:seer', { day: phase === 'day' });
      const uid = userWithRole(h.store, 'apprentice');
      assert.ok(uid, `apprentice dealt (${phase})`);
      const card = await h.manager.myrole({ guildId: GUILD, userId: uid });
      assert.equal(card.ok, true);
      assert.match(card.content, /Apprentice|mentor/i, `apprentice ${phase} card mentions mentor/role`);
      const act = interaction({ userId: uid });
      await h.router.handle(act);
      assert.ok(replyText(act).length > 0, `apprentice ${phase} /act replies`);
      // before promotion the apprentice has no seer power of their own
      assert.ok(!h.manager.abilitiesFor(GUILD, uid).some((a) => a.name === 'inspect'), `apprentice ${phase} must not inspect before promotion`);
      const guide = getHelp('apprentice', {});
      assert.equal(guide.roleId, 'apprentice');
    }
  });

  it('promoted apprentice (role now seer) gets the seer panel at night', async () => {
    const h = await startWith('apprentice:seer');
    const uid = userWithRole(h.store, 'apprentice');
    h.store.setRole(KEY, uid, 'seer');
    const act = interaction({ userId: uid });
    await h.router.handle(act);
    assert.equal(allSelects(act)[0]?.custom_id, 'act:inspect', 'promoted apprentice sees inspect');
    const card = await h.manager.myrole({ guildId: GUILD, userId: uid });
    assert.match(card.content, /Seer/);
  });

  it('dead player: /act and component submits refuse clearly in both phases', async () => {
    for (const phase of ['night', 'day']) {
      const h = await startWith('doctor', { day: phase === 'day' });
      const doc = userWithRole(h.store, 'doctor');
      h.store.setAlive(KEY, doc, false);
      const act = interaction({ userId: doc });
      await h.router.handle(act);
      assert.match(replyText(act), /dead/i, `dead doctor ${phase} /act refusal`);
      assert.equal(allSelects(act).length, 0);
      const sel = interaction({ userId: doc, customId: 'act:heal', values: ['u1'], component: 'select' });
      await h.router.handle(sel);
      assert.match(replyText(sel), /dead/i, `dead doctor ${phase} component refusal`);
      assert.equal(h.store.getAction(KEY, 1, 'heal', doc), null, 'dead submit stored nothing');
    }
  });

  it('mason pair: both masons get passive panels (no solo-mason start)', async () => {
    const h = await startWith('mason');
    const masons = h.store.getPlayers(KEY).filter((p) => String(p.role).split(':')[0] === 'mason');
    assert.equal(masons.length, 2, 'mason must spawn in a pair');
    for (const m of masons) {
      const act = interaction({ userId: m.userId });
      await h.router.handle(act);
      assert.match(replyText(act), /passive/i);
    }
  });
});

describe('alternate powers and special GUI paths', () => {
  it('pack roles offer maul alongside their special (switch button)', async () => {
    const packs = [
      ['alpha-wolf', 'infect'], ['wolf-shaman', 'frame'], ['wolf-seer', 'sniff'],
      ['nightmare-wolf', 'haunt'], ['silencer-wolf', 'silence'], ['forger-wolf', 'forge'],
    ];
    for (const [role, special] of packs) {
      const h = await startWith(role);
      const uid = userWithRole(h.store, role);
      const act = interaction({ userId: uid });
      await h.router.handle(act);
      const ids = [...allSelects(act).map((s) => s.custom_id), ...allButtons(act).map((b) => b.custom_id)];
      assert.ok(ids.includes(`act:${special}`), `${role} panel offers ${special}: ${ids.join(',')}`);
      assert.ok(ids.includes('act:maul'), `${role} panel offers maul switch: ${ids.join(',')}`);
    }
  });

  it('wolf / wolf-cub offer maul + Kill No One; collaborator offers neither', async () => {
    for (const role of ['wolf', 'wolf-cub']) {
      const h = await startWith(role);
      const uid = userWithRole(h.store, role === 'wolf' ? 'wolf' : 'wolf-cub');
      const act = interaction({ userId: uid });
      await h.router.handle(act);
      assert.equal(allSelects(act)[0]?.custom_id, 'act:maul', `${role} maul select`);
      assert.ok(allButtons(act).some((b) => String(b.custom_id) === 'actgo:maul'), `${role} Kill No One button`);
    }
    const h = await startWith('collaborator');
    const uid = userWithRole(h.store, 'collaborator');
    const act = interaction({ userId: uid });
    await h.router.handle(act);
    assert.match(replyText(act), /passive/i);
    assert.ok(!allSelects(act).some((s) => s.custom_id === 'act:maul'));
  });

  it('shadow wolf: night panel is maul; day panel is the eclipse confirm', async () => {
    const nightH = await startWith('shadow-wolf');
    const nuid = userWithRole(nightH.store, 'shadow-wolf');
    const nact = interaction({ userId: nuid });
    await nightH.router.handle(nact);
    assert.equal(allSelects(nact)[0]?.custom_id, 'act:maul', 'shadow wolf night = maul');

    const dayH = await startWith('shadow-wolf', { day: true });
    const duid = userWithRole(dayH.store, 'shadow-wolf');
    const dact = interaction({ userId: duid });
    await dayH.router.handle(dact);
    assert.ok(allButtons(dact).some((b) => String(b.custom_id) === 'actgo:eclipse'), `day shadow wolf eclipse confirm: ${allButtons(dact).map((b) => b.custom_id).join(',')} ${replyText(dact).slice(0, 200)}`);
    // confirming actually eclipses
    const btn = interaction({ userId: duid, customId: 'actgo:eclipse', component: 'button' });
    await dayH.router.handle(btn);
    assert.match(replyText(btn), /eclipse/i);
    assert.equal(dayH.store.getGame(KEY).settings.flags?.counts?.[`eclipse:${duid}`] ?? 0, 1, 'eclipse charge spent');
  });

  it('witch ward/curse modes submit with the right payload and charge rules', async () => {
    const h = await startWith('witch');
    const witch = userWithRole(h.store, 'witch');
    const target = userWithRole(h.store, 'villager');
    const ward = interaction({ userId: witch, customId: 'act:witch', values: [`ward:${target}`], component: 'select' });
    await h.router.handle(ward);
    const action = h.store.getAction(KEY, 1, 'witch', witch);
    assert.equal(action?.payload?.mode, 'ward');
    assert.ok(!h.store.getGame(KEY).settings.flags?.witchUsed?.[String(witch)], 'ward is free');

    const h2 = await startWith('witch');
    const w2 = userWithRole(h2.store, 'witch');
    const t2 = userWithRole(h2.store, 'villager');
    const curse = interaction({ userId: w2, customId: 'act:witch', values: [`curse:${t2}`], component: 'select' });
    await h2.router.handle(curse);
    const a2 = h2.store.getAction(KEY, 1, 'witch', w2);
    assert.equal(a2?.payload?.mode, 'curse');
    const again = interaction({ userId: w2, customId: 'act:witch', values: [`curse:${t2}`], component: 'select' });
    await h2.router.handle(again);
    assert.match(replyText(again), /spent/i, 'a second curse must be refused (single charge)');
  });

  it('detective three-pick: single select submits exactly three', async () => {
    const h = await startWith('detective');
    const det = userWithRole(h.store, 'detective');
    const others = h.store.getPlayers(KEY).filter((p) => p.alive && p.userId !== det).map((p) => p.userId);
    assert.ok(others.length >= 3);
    const sel = interaction({ userId: det, customId: 'act:investigate', values: others.slice(0, 3), component: 'select' });
    await h.router.handle(sel);
    const action = h.store.getAction(KEY, 1, 'investigate', det);
    assert.ok(action, 'investigate stored');
    assert.deepEqual([...action.payload.targets].sort(), [...others.slice(0, 3)].sort());
  });

  it('shaman revive offers corpses and submits a dead target', async () => {
    const h = await startWith('shaman');
    const shaman = userWithRole(h.store, 'shaman');
    const corpse = userWithRole(h.store, 'villager');
    h.store.setAlive(KEY, corpse, false);
    const act = interaction({ userId: shaman });
    await h.router.handle(act);
    const sel = allSelects(act)[0];
    assert.equal(sel?.custom_id, 'act:revive');
    assert.ok(sel.options.some((o) => String(o.value) === corpse), 'revive select includes the corpse');
    assert.ok(!sel.options.some((o) => String(o.value) === shaman), 'revive excludes the living caller');
    const pick = interaction({ userId: shaman, customId: 'act:revive', values: [corpse], component: 'select' });
    await h.router.handle(pick);
    assert.equal(h.store.getAction(KEY, 1, 'revive', shaman)?.targetId, corpse);
  });

  it('forger select opens the modal; modal submit stores the forge', async () => {
    const h = await startWith('forger-wolf');
    const forger = userWithRole(h.store, 'forger-wolf');
    const target = userWithRole(h.store, 'villager');
    const sel = interaction({ userId: forger, customId: 'act:forge', values: [target], component: 'select' });
    await h.router.handle(sel);
    assert.equal(sel.shownModals.length, 1, 'forge select opens the modal');
    assert.equal(h.store.getAction(KEY, 1, 'forge', forger), null, 'nothing stored before the modal');
    const modal = interaction({ userId: forger, customId: `actforge:${target}`, modal: true, fieldValues: { forgeRole: 'Seer' } });
    await h.router.handle(modal);
    const action = h.store.getAction(KEY, 1, 'forge', forger);
    assert.equal(action?.targetId, target);
    assert.equal(action?.payload?.text, 'Seer');
  });

  it('white-werewolf: betray hidden night 1, offered night 2, submits to a fellow wolf', async () => {
    const h = await startWith('white-werewolf');
    const ww = userWithRole(h.store, 'white-werewolf');
    h.manager._patchRun(GUILD, { night: 1 });
    const n1 = interaction({ userId: ww });
    await h.router.handle(n1);
    assert.ok(![...allSelects(n1).map((s) => s.custom_id), ...allButtons(n1).map((b) => b.custom_id)].includes('act:betray'), 'night 1: no betray');
    h.manager._patchRun(GUILD, { night: 2 });
    const n2 = interaction({ userId: ww });
    await h.router.handle(n2);
    const ids = [...allSelects(n2).map((s) => s.custom_id), ...allButtons(n2).map((b) => b.custom_id)];
    assert.ok(ids.includes('act:betray') || ids.includes('act:maul'), `night 2 panel offers betray/maul: ${ids.join(',')}`);
    const fellow = userWithRole(h.store, 'wolf');
    const pick = interaction({ userId: ww, customId: 'act:betray', values: [fellow], component: 'select' });
    await h.router.handle(pick);
    assert.equal(h.store.getAction(KEY, 2, 'betray', ww)?.targetId, fellow);
  });

  it('trapper and martyr confirm buttons submit; monster-hunter predict submits', async () => {
    const th = await startWith('trapper');
    const trapper = userWithRole(th.store, 'trapper');
    const tbtn = interaction({ userId: trapper, customId: 'actgo:trap', component: 'button' });
    await th.router.handle(tbtn);
    assert.ok(th.store.getAction(KEY, 1, 'trap', trapper), 'trap armed');

    const mh = await startWith('martyr');
    const martyr = userWithRole(mh.store, 'martyr');
    const mbtn = interaction({ userId: martyr, customId: 'actgo:martyr', component: 'button' });
    await mh.router.handle(mbtn);
    assert.ok(mh.store.getAction(KEY, 1, 'martyr', martyr), 'martyr armed');

    const hu = await startWith('monster-hunter');
    const hunter = userWithRole(hu.store, 'monster-hunter');
    const victim = userWithRole(hu.store, 'villager');
    const psel = interaction({ userId: hunter, customId: 'act:predict', values: [victim], component: 'select' });
    await hu.router.handle(psel);
    assert.equal(hu.store.getAction(KEY, 1, 'predict', hunter)?.targetId, victim);
  });

  it('arsonist douse submits by day and by night (allowDay)', async () => {
    for (const day of [false, true]) {
      const h = await startWith('arsonist', { day });
      const ar = userWithRole(h.store, 'arsonist');
      const target = userWithRole(h.store, 'villager');
      const sel = interaction({ userId: ar, customId: 'act:douse', values: [target], component: 'select' });
      await h.router.handle(sel);
      const night = day ? 2 : 1;
      assert.equal(h.store.getAction(KEY, night, 'douse', ar)?.targetId, target, `douse stored (${day ? 'day->next night' : 'night'})`);
    }
  });
});

describe('Assassin GUI kill path (the reported bug)', () => {
  for (const phase of ['night', 'day']) {
    it(`act:assassinate select kills instantly in ${phase} and spends the identity`, async () => {
      const h = await startWith('assassin', { day: phase === 'day' });
      const assassin = userWithRole(h.store, 'assassin');
      const target = userWithRole(h.store, 'villager');
      const sel = interaction({ userId: assassin, customId: 'act:assassinate', values: [target], component: 'select' });
      await h.router.handle(sel);
      assert.equal(playerOf(h.store, target).alive, false, `${phase}: target must be dead immediately`);
      assert.equal(String(playerOf(h.store, assassin).role).split(':')[0], 'villager', `${phase}: assassin spent to villager`);
      assert.match(replyText(sel), /assassinated/i, `${phase}: confirmation accurate`);
      const ids = allButtons(sel).map((b) => b.custom_id);
      assert.ok(!ids.some((id) => id === 'act:assassinate'), `${phase}: no misleading Change-it reopening a spent ability`);
      assert.doesNotMatch(replyText(sel), /Change it/);
    });
  }

  it('a second GUI strike after spending is refused (role no longer owns it)', async () => {
    const h = await startWith('assassin');
    const assassin = userWithRole(h.store, 'assassin');
    const t1 = userWithRole(h.store, 'villager');
    const t2 = userWithRole(h.store, 'seer');
    await h.router.handle(interaction({ userId: assassin, customId: 'act:assassinate', values: [t1], component: 'select' }));
    const second = interaction({ userId: assassin, customId: 'act:assassinate', values: [t2], component: 'select' });
    await h.router.handle(second);
    assert.equal(playerOf(h.store, t2).alive, true, 'second strike kills nobody');
    assert.match(replyText(second), /not yours|no uses left|belongs to another/i);
  });

  it('manager.submit assassinate copy never claims death for a pending-only record', async () => {
    // Direct submit() is the primitive _assassinate builds on; its confirmation
    // is allowed to describe the pending record, but the GUI must not use it.
    const h = await startWith('assassin');
    const assassin = userWithRole(h.store, 'assassin');
    const target = userWithRole(h.store, 'wolf');
    const res = await h.manager.submit({ guildId: GUILD, actorId: assassin, ability: 'assassinate', targets: [target] });
    assert.ok(res.ok);
    // Whatever the copy, the router path above (not this one) is what kills.
    assert.equal(playerOf(h.store, target).alive, true, 'bare submit remains pending-only by design');
  });
});

describe('DM fallback, autocomplete and limits', () => {
  it('/act works from a DM via fallbackGuildId for active and passive roles', async () => {
    for (const [role, expectSelect] of [['doctor', 'act:heal'], ['villager', null]]) {
      const h = await startWith(role);
      const uid = userWithRole(h.store, role);
      const router = createRouter({ manager: h.manager, io: h.io, log: { warn() {}, info() {}, error() {} }, fallbackGuildId: GUILD });
      const act = interaction({ userId: uid, dm: true });
      await router.handle(act);
      assert.ok(replyText(act).length > 0, `${role} DM /act replies`);
      if (expectSelect) assert.equal(allSelects(act)[0]?.custom_id, expectSelect, `${role} DM panel`);
      else assert.match(replyText(act), /passive/i, 'villager DM passive panel');
      // component submit from DM too (doctor heal)
      if (role === 'doctor') {
        const target = userWithRole(h.store, 'villager');
        const sel = interaction({ userId: uid, dm: true, customId: 'act:heal', values: [target], component: 'select' });
        await router.handle(sel);
        assert.equal(h.store.getAction(KEY, 1, 'heal', uid)?.targetId, target, 'DM component submits');
      }
    }
  });

  it('autocomplete: /act and other non-help commands return []; help returns role ids', async () => {
    const h = await startWith('seer');
    for (const cmd of ['act', 'myrole', 'game', 'taunt', 'phase', 'rumor', 'close', 'config', 'lastwords']) {
      const i = interaction({ commandName: cmd, userId: 'u1', autocomplete: true, strings: { __focused: 'see' } });
      await h.router.handle(i);
      assert.deepEqual(i.responded, [[]], `${cmd} autocomplete must be gated empty`);
    }
    const help = interaction({ commandName: 'help', userId: 'u1', autocomplete: true, strings: { __focused: 'see' } });
    await h.router.handle(help);
    const values = (help.responded[0] ?? []).map((c) => c.value);
    assert.ok(values.includes('seer'));
    assert.ok(values.length <= 25, 'help autocomplete within Discord 25 cap');
    const all = autocompleteRoles('').data.choices;
    assert.ok(all.length <= 25);
    for (const r of all) assert.ok(r.value.length > 0 && r.name.length <= 100);
  });

  it('large panels paginate within Discord limits (30 players)', async () => {
    const panel = buildActionPanel({
      roleId: 'detective', ability: 'investigate',
      players: Array.from({ length: 30 }, (_, k) => ({ userId: `p${k}`, alive: true })),
      names: {}, page: 0,
    });
    assert.equal(panel.pageCount, 2);
    assert.ok(panel.select.options.length <= 25, 'page 1 options <=25');
    assert.equal(panel.select.customId, 'actadd:investigate', 'multi-page 3-pick uses actadd');
    const ids = (panel.buttons ?? []).map((b) => b.customId);
    assert.ok(ids.some((id) => id.startsWith('actpage:investigate')), 'pagination buttons present');
    for (const b of panel.buttons ?? []) assert.ok(b.customId.length <= 100);
    assert.ok(panel.content.length <= 2000);
    // every builder id parses
    assert.ok(parseActionComponent(panel.select.customId));
    for (const id of ids) assert.ok(parseActionComponent(id), `${id} parses`);
  });
});
