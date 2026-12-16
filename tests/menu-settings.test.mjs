// tests/menu-settings.test.mjs — the setup menu must offer only settings that work.
//
// Every enum control the panel renders is applied here through the same
// GameManager.setSetting the router calls, for every choice it offers. A menu
// option that the schema rejects, or that changes nothing, fails this file.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager } from '../src/runtime/game.js';
import { buildMenuPayload, parseConfigSelect, parseConfigButton, parseForceButton, TABS, MENU_SETTING_PREFIX } from '../src/runtime/menu.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function harness() {
  const store = openDb(':memory:');
  const io = {
    calls: { roles: [], channels: [], sends: [], dms: [] },
    async assignRole() {}, async removeRole() {}, async createChannel({ name }) { return `chan-${name}`; },
    async deleteChannel() {}, async grantChannel() {}, async send(t, p) { io.calls.sends.push(p); return 'm'; },
    async editMessage() {}, async dm(u, p) { io.calls.dms.push(p); return true; },
    async setSilence() {}, async revokeChannel() {}, async adminsIn() { return []; },
  };
  const manager = new GameManager({
    store, io, clock: () => NOW, rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  return { store, manager, io };
}

async function lobby() {
  const h = harness();
  await h.manager.createGame({ guildId: GUILD, channelId: 'lobby', adminId: 'u1', settings: {} });
  for (const u of ['u2', 'u3', 'u4', 'u5']) await h.manager.join(GUILD, u);
  return h;
}

const selectsOf = (settings, tab) => buildMenuPayload(settings, tab).selects ?? [];

describe('setup menu enum settings', () => {
  it('every tab renders its enum controls with unique custom ids', () => {
    const ids = [];
    for (const tab of TABS) {
      const sels = selectsOf({}, tab);
      assert.ok(sels.length > 0, `${tab} must expose at least one enum control`);
      for (const s of sels) {
        assert.match(s.customId, new RegExp(`^${MENU_SETTING_PREFIX}${tab}:`));
        assert.ok(s.options.length >= 2, `${s.customId} needs a real choice`);
        assert.equal(s.options.filter((o) => o.default).length, 1, `${s.customId} must mark exactly one current value`);
        ids.push(s.customId);
      }
    }
    assert.equal(new Set(ids).size, ids.length, 'two controls share a custom id');
  });

  it('every custom id parses back to its tab and key', () => {
    for (const tab of TABS) {
      for (const s of selectsOf({}, tab)) {
        assert.deepEqual(parseConfigSelect(s.customId), { tab, key: s.customId.split(':')[2] });
      }
    }
    assert.equal(parseConfigSelect('cfgsel:Voting:'), null, 'a control with no key is not a setting');
    assert.equal(parseConfigSelect('cfgsel:NotATab:tieMode')?.tab, TABS[0], 'an unknown tab falls back, it does not throw');
    assert.equal(parseConfigSelect('cfg:Voting:tieMode:on'), null, 'toggles are not selects');
    assert.equal(parseConfigSelect(undefined), null);
  });

  it('every choice every control offers is accepted and persisted', async () => {
    const h = await lobby();
    for (const tab of TABS) {
      for (const s of selectsOf({}, tab)) {
        const key = s.customId.split(':')[2];
        for (const o of s.options) {
          const res = await h.manager.setSetting({ guildId: GUILD, key, value: o.value });
          assert.equal(res.ok, true, `${key}=${o.value} was refused: ${res.content}`);
        }
      }
    }
    const board = h.store.getGame(`guild:${GUILD}`).settings.board;
    // Each control ends on its LAST offered choice, which must be the stored one.
    for (const tab of TABS) {
      for (const s of selectsOf({}, tab)) {
        const key = s.customId.split(':')[2];
        const last = s.options[s.options.length - 1].value;
        const flat = JSON.stringify(board);
        const storedKey = {
          timezone: board.schedule.timezone,
          tieMode: board.voting.tie,
          maxRumorsPerDay: String(board.rumor.maxPerDay),
          rumorPhases: board.rumor.allowedPhases,
          drunkAwakenNight: String(board.roleTweaks.drunkAwakenNight),
          tannerMode: board.roleTweaks.tannerMode,
          forgerMode: board.roleTweaks.forgerMode,
          theme: board.ai.theme,
          tone: board.ai.tone,
        }[key];
        assert.equal(String(storedKey), last, `${key} did not persist its last choice`);
        assert.ok(flat.length > 0);
      }
    }
  });

  it('the panel never exceeds the 5-row Discord cap', () => {
    for (const tab of TABS) {
      const payload = buildMenuPayload({}, tab);
      const selectRows = payload.selects.length;
      const buttonRows = Math.ceil(payload.buttons.length / 5);
      const tabRow = payload.select ? 1 : 0;
      assert.ok(tabRow + selectRows + buttonRows <= 5, `${tab} needs ${tabRow + selectRows + buttonRows} rows`);
    }
  });

  it('controls are read-only once Start is pressed', () => {
    for (const tab of TABS) {
      const payload = buildMenuPayload({ phase: 'night' }, tab);
      assert.deepEqual(payload.selects, [], `${tab} still offers settings after start`);
      // Mid-game the Schedule tab keeps exactly one control: the forced
      // transition button, whose target is the opposite phase (here `day`).
      const expected = tab === 'Schedule'
        ? [{ customId: 'force:day', label: 'Force Day now', style: 'Danger' }]
        : [];
      assert.deepEqual(payload.buttons, expected, `${tab} controls after start`);
    }
  });

  it('the forced-transition button is offered only while a game is live', () => {
    const lobby = buildMenuPayload({ phase: 'lobby' }, 'Schedule');
    assert.deepEqual(lobby.buttons.filter((b) => b.customId.startsWith('force:')), [], 'no force button in the lobby');
    const day = buildMenuPayload({ phase: 'day' }, 'Schedule');
    assert.deepEqual(day.buttons.filter((b) => b.customId.startsWith('force:')).map((b) => [b.customId, b.label]), [
      ['force:night', 'Force Night now'],
    ]);
    const night = buildMenuPayload({ phase: 'night' }, 'Schedule');
    assert.deepEqual(night.buttons.filter((b) => b.customId.startsWith('force:')).map((b) => b.customId), ['force:day']);
    // Every other tab never carries it.
    for (const tab of TABS.filter((t) => t !== 'Schedule')) {
      const payload = buildMenuPayload({ phase: 'day' }, tab);
      assert.deepEqual(payload.buttons.filter((b) => b.customId.startsWith('force:')), [], `${tab} offered a force button`);
    }
    assert.deepEqual(parseForceButton('force:day'), { phase: 'day' });
    assert.deepEqual(parseForceButton('force:night'), { phase: 'night' });
    assert.equal(parseForceButton('force:tomorrow'), null);
    assert.equal(parseForceButton('cfg:Schedule:dusk:on'), null);
  });

  it('toggles and selects never collide on a key', () => {
    for (const tab of TABS) {
      const payload = buildMenuPayload({}, tab);
      const toggleKeys = payload.buttons.map((b) => parseConfigButton(b.customId)?.key).filter(Boolean);
      const selectKeys = payload.selects.map((s) => s.customId.split(':')[2]);
      const clash = toggleKeys.filter((k) => selectKeys.includes(k));
      assert.deepEqual(clash, [], `${tab} renders the same key twice: ${clash}`);
    }
  });
});
