# Discord Werewolf Bot

A long-form, asynchronous Werewolf (Mafia) game for Discord. Games run on a
daily phase schedule, keep every secret role in the database rather than in
Discord roles, and resolve night actions deterministically.

## Features

- **Long-form async play**: lobby, role assignment, night, dawn, day, hanging
  vote, and win checks run on persisted timers, so a restart resumes the game
  instead of restarting the night.
- **Secrecy by construction**: Discord only ever shows the public state roles
  `@Werewolf Player`, `@Alive`, and `@Dead`. Secret roles live in SQLite, and
  secret rooms (`#wolf-den`, `#mason-lodge`, `#graveyard`) are private threads
  under `#village-square` with per-player overwrites.
- **Deterministic nights**: a 13-step resolver decides deaths, conversions,
  protections, and investigations in a fixed order.
- **Optional AI narration**: a Gemini/Gemma model waterfall with a static
  template fallback. Without `GEMINI_API_KEY` every phase still resolves, just
  without generated prose.
- **Monster Hunter and Martyr**: a Monster Hunter who reads as a Wolf to
  investigations, taunts the pack anonymously, and can call the hounds down on
  a predicted Wolf; a Martyr who redirects one pack maul onto themselves.
- **Rumor confirmation**: one rumor per day by default, with a confirmation
  prompt before a rumor is posted.
- **Interactive controls**: slash commands, role panels, buttons, polls, and
  admin setup menus.
- **SQLite persistence**: uses Node's built-in `node:sqlite` (WAL mode); no
  native build step required.

## Requirements

- Node 23.4+ (`node:sqlite` is unflagged from 23.4 onward; the Docker image
  uses `node:24-alpine`).
- A Discord application and bot token with the **Server Members** and
  **Message Content** intents enabled.
- Docker is optional but recommended for deployment.

## Quick start

```bash
npm install
cp .env.example .env
# edit .env and set DISCORD_TOKEN (GUILD_ID and GEMINI_API_KEY are optional)
npm test
npm run verify
npm start
```

Without `DISCORD_TOKEN`, `npm start` exits with a clear configuration error
before opening the store or logging in. The test suite and `verify` script do
not require network access or a Discord login.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token from the Discord Developer Portal. |
| `GUILD_ID` | no | Registers slash commands instantly in one server (17-20 digit snowflake). Empty registers global commands (~1 hour propagation). |
| `GEMINI_API_KEY` | no | Enables AI narration. Empty uses the static template narrator. |
| `DATA_DIR` | no | Absolute path for the SQLite store. Defaults to `./data` locally and `/data` in the container. |
| `HEALTH_PORT` | no | Loopback HTTP readiness-probe port (1-65535, default `8080`). |
| `TZ` | no | Container clock; phase math is UTC-based and this affects log timestamps. |

Configuration is validated at boot. An empty or template token, an invalid
port, a relative `DATA_DIR`, or a non-numeric `GUILD_ID` exits 1 with one line
naming the offending variable.

## Docker deployment

See [`DEPLOY.md`](DEPLOY.md) for a complete self-hosted deployment guide using
Docker Compose, including immutable image tags, health checks, rollback, and
the one-time Discord-side permissions setup.

## Slash commands

`/game` (admin), `/config` (admin), `/phase` (admin), `/close` (admin),
`/act`, `/rumor`, `/lastwords`, `/myrole`, `/taunt` (players), `/help` (public).

`/act` has no slash options: it is the only surface for role abilities. Bare
`/act` opens the role-tailored interactive action panel, and `/myrole` attaches
the same panel to the role card; players pick targets with select menus (the
Detective picks 3, the Wolf Cub picks up to 2; the Witch uses Ward/Curse
buttons then a target; Trap, Eclipse and Martyr use Confirm; the pack can
choose Kill no one; multi-power roles use switch-ability buttons). The old
per-ability slash commands are gone, and the Monster Hunter now predicts
through the `/act` panel - `/taunt text:<message>` is the one typed Monster
Hunter (social) command left. Games with more than 25 players page through
targets with the panel's page controls. Small-print subtext reminder footers read: "-# Use /act to
open the actions menu | /help for more information about the game. Works in
DMs and chat." The panel works in DMs and server chat, and the server
re-validates role, phase, cooldowns and targets on submit. The Assassin's pick
kills instantly when chosen from the panel (day or night) and demotes the
Assassin to Villager, with no "Change it" undo on the confirmation. Role cards are DM'd spoiler-free at game start; if DMs are closed, the bot posts a public count-only notice asking affected players to run `/myrole`, which re-sends the same card privately. The public role-composition post in `#village-square` always shows every role and description - long lists split across consecutive `**Roles in this game**` messages (later ones marked `(continued)`) and the first is pinned, so nothing is truncated.

Forger Wolf flow: open `/act`, choose Forge, pick the player, then enter the
role name in the pop-up form that opens (free text, max 100 characters). The
mechanics are unchanged (night, 1 living target, max 2 per game, same modes
and the repeat-same-night rule).

## Project layout

- `src/engine/` - pure game logic: roles, night resolver, win checks, auto-balance.
- `src/discord/` - secrecy rules, permission helpers, polls, interaction helpers.
- `src/scheduler/` - phase schedule and game lifecycle tables.
- `src/store/` - SQLite persistence and crash recovery.
- `src/runtime/` - game manager, Discord adapter, router, slash commands, health.
- `src/ai/` - narrator model waterfall, redaction, static templates.
- `src/social/` - rumors, last words, help cards, text safety, settings.
- `src/index.js` - bot entrypoint.
- `scripts/verify.mjs` - structural/spec verification harness.
- `tests/` - offline test suite (`node --test tests/*.test.mjs`).

## Game rules and roles

See [`ROLES.md`](ROLES.md) for the role compendium, teams, abilities, and win
conditions.

## Testing

```bash
npm test
npm run verify
```

Both commands print their own totals. The tests use fake Discord adapters and
do not touch the network.

## License

MIT - see [`LICENSE`](LICENSE).
