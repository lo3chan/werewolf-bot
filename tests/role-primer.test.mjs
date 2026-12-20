// tests/role-primer.test.mjs — every player gets a "how to play" primer with
// their role card: the role-specific part comes from getHelp(), the shared part
// from howToPlay(). Both the Start DM and /myrole must carry both halves, and
// the primer must quote the real clock anchors, not hardcoded defaults.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/store/db.js';
import { GameManager, howToPlay } from '../src/runtime/game.js';
import { ROLES } from '../src/engine/roles.js';
import { ROLE_BRIEFS, roleBrief } from '../src/social/briefs.js';

const GUILD = '111111111111111111';
const NOW = Date.parse('2026-12-15T03:00:00Z');

function fakeIo() {
  const calls = { roles: [], channels: [], sends: [], dms: [] };
  let n = 0;
  return {
    calls,
    async assignRole(userId, role) { calls.roles.push({ op: 'add', userId, role }); },
    async removeRole(userId, role) { calls.roles.push({ op: 'remove', userId, role }); },
    async createChannel({ name }) { n += 1; return `chan-${name}`; },
    async deleteChannel() {},
    async grantChannel() {},
    async send(target, payload) { calls.sends.push({ target, payload }); n += 1; return `msg-${n}`; },
    async editMessage() {},
    async dm(userId, payload) { calls.dms.push({ userId, payload }); return true; },
    async setSilence() { return true; },
    async revokeChannel() {},
    async adminsIn() { return []; },
    async stateRoleIds() { return { alive: 'a-role', dead: 'd-role', player: 'p-role' }; },
  };
}

function harness() {
  const store = openDb(':memory:');
  const io = fakeIo();
  const manager = new GameManager({
    store,
    io,
    clock: () => NOW,
    rng: () => 0.42,
    setTimeoutFn: () => ({ unref() {} }),
    log: { warn() {}, info() {}, error() {} },
  });
  manager.apiKey = null;
  return { store, io, manager };
}

describe('role card primer', () => {
  it('howToPlay() quotes the configured clock anchors and zone', () => {
    const text = howToPlay({ morningStartET: '08:15', nightStartET: '20:45', timezone: 'America/Chicago' });
    assert.match(text, /\*\*How to play\*\*/);
    assert.match(text, /Morning Start 08:15/);
    assert.match(text, /Night Start 20:45/);
    assert.match(text, /America\/Chicago/);
    // Defaults stay sane when nothing is configured.
    const fallback = howToPlay();
    assert.match(fallback, /Morning Start 08:00/);
    assert.match(fallback, /Night Start 20:00/);
  });

  it('every role card is a short briefing plus the primer, with no spoilers', () => {
    const h = harness();
    const roles = Object.keys(ROLES);
    assert.ok(roles.length > 10, 'the role table is populated');
    const forbidden = ['Win:', 'Alignment:', 'Syntax:', 'apprentice-eligible', 'toggle', 'doctorRepeatHeal', '§', '**Role:', 'step '];
    for (const roleId of roles) {
      const card = h.manager._roleCard(roleId, {}, { morningStartET: '09:00', nightStartET: '21:00' });
      const name = ROLES[roleId].name ?? roleId;
      // Player-facing shape: role line, blank, one-paragraph blurb, blank, move,
      // blank, primer.
      assert.match(card, new RegExp(`^\\*\\*Your role: ${name.replace(/[()]/g, '.')}\\*\\*`), `${roleId}: first line is not the role`);
      assert.ok(card.includes('**How to play**'), `${roleId} card is missing the primer`);
      assert.ok(card.includes('Night Start 21:00'), `${roleId} card is missing the clock anchors`);
      assert.ok(!/\n\n\n/.test(card), `${roleId} card has a triple blank line`);
      // No internal wording.
      for (const bad of forbidden) {
        assert.ok(!card.includes(bad), `${roleId} card leaks internal wording: ${bad}`);
      }
      // No other role's name (the player's own name is expected). Word-boundary
      // matching, and a name that is part of the player's own name is exempt
      // ("Wolf" inside "Wolf Cub").
      // "Wolf team" is the card's own team label, so "Wolf" is not a leak on a
      // wolf-team card.
      const teamNameAllowed = ROLES[roleId].team === 'wolf' ? ['Wolf'] : [];
      for (const other of roles) {
        if (other === roleId) continue;
        const otherName = ROLES[other].name ?? other;
        if (name.includes(otherName) || teamNameAllowed.includes(otherName)) continue;
        const re = new RegExp(`\\b${otherName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
        assert.ok(!re.test(card), `${roleId} card names another role: ${otherName}`);
      }
      assert.ok(card.length < 1400, `${roleId} card is ${card.length} chars - too long for a DM`);
    }
  });

  it('the brief table covers every engine role and matches the 10-command surface', () => {
    const roles = Object.keys(ROLES);
    for (const roleId of roles) {
      assert.ok(ROLE_BRIEFS[roleId], `${roleId} has no player-facing brief`);
      const { blurb, command } = roleBrief(roleId);
      assert.ok(blurb && blurb.length > 20, `${roleId} blurb is too thin`);
      if (command) {
        assert.match(command, /^\/[a-z]+/, `${roleId} command must start with a slash`);
        assert.ok(!/\n/.test(command), `${roleId} command must be one line`);
      }
    }
    assert.deepEqual(Object.keys(ROLE_BRIEFS).filter((k) => !roles.includes(k)), [], 'briefs for roles that do not exist');
  });

  it('a command role shows bare /act panel guidance in inline code; a passive role says so', () => {
    const h = harness();
    const doctor = h.manager._roleCard('doctor', {}, {});
    assert.ok(doctor.includes('**Your command:** `/act`'), 'doctor command must point at the bare /act panel in inline code');
    assert.match(doctor, /open the action panel and pick your target there/);
    assert.doesNotMatch(doctor, /ability:/, 'role card must not document typed ability syntax');
    assert.doesNotMatch(doctor, /player:</, 'role card must not document typed player syntax');
    const villager = h.manager._roleCard('villager', {}, {});
    assert.ok(villager.includes('**Your move:**'), 'a passive role must say it has no night action');
    assert.ok(!villager.includes('**Your command:**'), 'a passive role must not show a command');
    // The mentor line belongs to the apprentice and nobody else.
    // A dealt apprentice carries the mentor in its role id ("apprentice:seer").
    assert.ok(h.manager._roleCard('apprentice:seer', { u9: 'seer' }, {}).includes('Your mentor: <@u9>'), 'apprentice must name the mentor');
    assert.ok(!h.manager._roleCard('seer', { u9: 'seer' }, {}).includes('Your mentor:'), 'only the apprentice gets a mentor line');
  });

  it('role briefs are GUI-only: every command brief points at bare /act, none documents typed syntax or deleted commands', () => {
    for (const [roleId, brief] of Object.entries(ROLE_BRIEFS)) {
      const text = `${brief.blurb} ${brief.command ?? ''}`;
      assert.doesNotMatch(text, /ability:/, `${roleId} brief documents typed ability syntax`);
      assert.doesNotMatch(text, /\/act\s+(ability|player|mode|target):/, `${roleId} brief documents typed /act options`);
      assert.doesNotMatch(text, /player:<name>/, `${roleId} brief documents typed player:<name>`);
      assert.doesNotMatch(text, /\/predict\b/, `${roleId} brief documents the deleted /predict command`);
      assert.doesNotMatch(text, /\/forge\b/, `${roleId} brief documents the deleted /forge command`);
      if (!brief.command) continue;
      // Hunter pairs /act Predict with the real /taunt slash command; every
      // other command brief is the bare /act panel instruction.
      if (roleId === 'monster-hunter') {
        assert.match(brief.command, /^\/act - choose Predict, or \/taunt text:<message>$/);
        continue;
      }
      assert.match(brief.command, /^\/act(?:\s|$)/, `${roleId} brief command must start with bare /act`);
    }
    // Panel-only abilities named in the briefs that used to be slash commands.
    assert.match(roleBrief('monster-hunter').command, /choose Predict/);
    assert.match(roleBrief('forger-wolf').command, /choose Forge.*pop-up form/);
    assert.equal(roleBrief('villager').command, null, 'passive roles have no command brief');
  });

  it('every Start DM carries the primer', async () => {
    const h = harness();
    const players = ['u1', 'u2', 'u3', 'u4', 'u5'];
    await h.manager.createGame({ guildId: GUILD, channelId: 'c', adminId: players[0], settings: { morningStartET: '10:00', nightStartET: '22:00' } });
    for (const p of players.slice(1)) await h.manager.join(GUILD, p);
    const res = await h.manager.start({
      guildId: GUILD,
      actorId: 'u1',
      overrides: { roles: ['wolf', 'seer', 'doctor', 'villager', 'villager'] },
    });
    assert.equal(res.ok, true, res.content);
    assert.equal(h.io.calls.dms.length, players.length, 'one DM per player');
    for (const dm of h.io.calls.dms) {
      assert.match(String(dm.payload.content), /\*\*How to play\*\*/, `no primer for ${dm.userId}`);
      assert.match(String(dm.payload.content), /Morning Start 10:00/, `no clock anchor for ${dm.userId}`);
      assert.ok(String(dm.payload.content).length <= 2000, `DM for ${dm.userId} exceeds Discord's 2000-char cap`);
    }
  });

  it('/myrole returns the same card plus the role-specific instructions', async () => {
    const h = harness();
    const players = ['u1', 'u2', 'u3', 'u4'];
    await h.manager.createGame({ guildId: GUILD, channelId: 'c', adminId: 'u1', settings: {} });
    for (const p of players.slice(1)) await h.manager.join(GUILD, p);
    await h.manager.start({ guildId: GUILD, actorId: 'u1', overrides: { roles: ['wolf', 'seer', 'doctor', 'villager'] } });
    const res = await h.manager.myrole({ guildId: GUILD, userId: 'u1' });
    assert.equal(res.ok, true, res.content);
    assert.match(res.content, /\*\*How to play\*\*/);
    assert.match(res.content, /Your role:/);
  });
});
