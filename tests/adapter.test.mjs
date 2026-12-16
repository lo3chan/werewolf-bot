// tests/adapter.test.mjs — payload translation proof for the discord.js layer.
//
// GameManager's unit tests use a fake `io`, which means nothing verified that
// the REAL adapter turns our plan payloads into valid discord.js components.
// EmbedBuilder/ActionRowBuilder are local classes (no gateway, no network), so
// the translation can be asserted here: a button array that silently produced
// zero components would pass every game test and fail in production.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { __payload, CATEGORY_NAME, STATE_ROLES } from '../src/runtime/discordAdapter.js';
import { ActionRowBuilder, ButtonBuilder, EmbedBuilder, PermissionFlagsBits } from 'discord.js';

const { toEmbed, toComponents, permBits } = __payload;

describe('adapter: payload translation', () => {
  it('turns plan buttons into one action row with valid custom ids', () => {
    const rows = toComponents([
      { customId: 'lobby-join', label: 'Join', style: 'Success' },
      { customId: 'lobby-leave', label: 'Leave', style: 'Danger' },
      { customId: 'vote:123', label: 'Vote', style: 'Secondary' },
    ]);
    assert.equal(rows.length, 1);
    assert.ok(rows[0] instanceof ActionRowBuilder);
    const json = rows[0].toJSON();
    assert.equal(json.type, 1, 'must serialize as an ActionRow');
    assert.equal(json.components.length, 3);
    assert.ok(json.components.every((c) => c instanceof Object && typeof c.custom_id === 'string'));
    assert.deepEqual(json.components.map((c) => c.custom_id), ['lobby-join', 'lobby-leave', 'vote:123']);
  });

  it('ignores excess buttons instead of emitting an invalid row', () => {
    const rows = toComponents(Array.from({ length: 9 }, (_, i) => ({ customId: `b${i}`, label: `b${i}`, style: 'Primary' })));
    assert.equal(rows[0].toJSON().components.length, 5, 'Discord caps a row at 5 buttons');
  });

  it('builds an embed the API accepts and truncates over-long fields', () => {
    const embed = toEmbed({
      title: 'Werewolf — Lobby',
      description: 'x'.repeat(5000),
      fields: [{ name: 'Players', value: 'y'.repeat(2000), inline: false }],
      footer: { text: 'footer' },
    });
    assert.ok(embed instanceof EmbedBuilder);
    const json = embed.toJSON();
    assert.equal(json.description.length, 4096);
    assert.equal(json.fields[0].value.length, 1024);
    assert.equal(json.footer.text, 'footer');
  });

  it('maps permission names onto real PermissionFlagsBits', () => {
    const bits = permBits(['ViewChannel:SendMessages']);
    assert.ok(bits.has(PermissionFlagsBits.ViewChannel));
    assert.ok(bits.has(PermissionFlagsBits.SendMessages));
    assert.ok(!bits.has(PermissionFlagsBits.Administrator));
  });

  it('keeps the §1.1 public role list to exactly three names', () => {
    assert.deepEqual(STATE_ROLES, ['Werewolf Player', 'Alive', 'Dead']);
    assert.equal(CATEGORY_NAME, 'Werewolf');
  });
});
