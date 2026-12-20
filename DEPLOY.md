# Deploying the Werewolf Bot

This guide covers a self-hosted Docker deployment. The bot has no inbound
network surface: it only needs outbound access to Discord and, if you enable AI
narration, the Gemini API.

## What gets deployed

| Piece | Value |
|---|---|
| Image | `werewolf-bot:sha-<commit>` (immutable) plus `werewolf-bot:latest` for local use |
| Image tag in production compose | `WW_TAG` - **required**, no `latest` fallback |
| Base image | `node:24-alpine` - required because `node:sqlite` is unflagged there |
| Store | `/data/werewolf.sqlite` (SQLite, WAL) on a named volume |
| Health | `:8080/healthz` inside the container only - never published |
| Restart policy | `unless-stopped` |
| Logging | json-file, 10 MB x 3 |

## Required environment

Copy `.env.example` to `.env` and fill in the values, or supply them through
your deployment environment.

| Variable | Required | Missing or invalid value |
|---|---|---|
| `WW_TAG` | yes (production compose) | compose refuses to start: `required variable WW_TAG is missing a value` |
| `DISCORD_TOKEN` | yes | container exits 1: `[boot] fatal: DISCORD_TOKEN not set` (also exits 1 for a template value such as `changeme`) |
| `GUILD_ID` | no | if set it must be a 17-20 digit snowflake, else the container exits 1 naming `GUILD_ID`; if empty, commands register globally (~1 h propagation) |
| `GEMINI_API_KEY` | no | empty means the static narrator; a template value (`changeme`, `your-token-here`) exits 1 naming `GEMINI_API_KEY` |
| `DATA_DIR` | no | defaults to `/data` in the image and must be absolute when set |
| `HEALTH_PORT` | no | defaults to `8080`; must be a real port (1-65535) |

Config is validated before the store is opened and before login, so a bad env
fails in under a second with one line naming the variable.

Never commit `.env`; it is ignored by `.gitignore`.

## Build the image

Build with an immutable tag based on the commit, and optionally keep `latest`
as a convenience tag for local use:

```bash
COMMIT=$(git rev-parse --short HEAD)
docker build -t "werewolf-bot:sha-$COMMIT" -t werewolf-bot:latest .
```

If you build in CI, push the immutable tag to your own registry and update the
`image:` line in `docker-compose.prod.yml` to point at that registry.

## Run with Docker Compose

The local development compose file builds from source and reads `.env`:

```bash
docker compose up -d --build
docker compose logs -f werewolf
```

For a pinned production deploy, use `docker-compose.prod.yml`. It requires
`WW_TAG` and passes `DISCORD_TOKEN`, `GEMINI_API_KEY`, and `GUILD_ID` through
from the environment (or from a `.env` file next to the compose file):

```bash
export WW_TAG="sha-$(git rev-parse --short HEAD)"
export DISCORD_TOKEN='...'
export GUILD_ID='...'          # optional
export GEMINI_API_KEY='...'    # optional
docker compose -f docker-compose.prod.yml up -d
```

The data volume is named `werewolf-data`; deleting the container or recreating
the compose project does not remove it.

## Updating

1. Build and tag the new image with its immutable `sha-<commit>` tag.
2. Confirm the image exists locally or in your registry.
3. Recreate the service with the new `WW_TAG`:

```bash
export WW_TAG="sha-<new commit>"
docker compose -f docker-compose.prod.yml up -d
```

4. Verify the deployment (see "Verifying a live deployment").

## Rollback

Rollback uses the previous immutable image tag; no rebuild is needed if that
tag still exists locally or in the registry.

```bash
PREV=sha-<previous commit>
docker compose -f docker-compose.prod.yml down
WW_TAG="$PREV" docker compose -f docker-compose.prod.yml up -d
```

If the previous image tag was pruned, check out that commit and rebuild it -
do not deploy `latest` "just to get it up", because that reintroduces the drift
`WW_TAG` exists to prevent.

Rollback does **not** roll back the SQLite store. A schema change that is not
forward-compatible needs a volume restore from backup.

## Discord-side setup (required, one time)

1. **Invite scopes**: `bot` + `applications.commands`.
2. **Intents** in the Discord developer portal -> Bot: enable **Server Members**
   and **Message Content**.
3. **Bot permissions in the guild** - the bot refuses `/game start` without
   these, and the refusal is listed by name. Manage Channels + Manage Roles are
   the minimum; Administrator also satisfies the preflight because it is a
   superset:
   - Manage Channels - creates `#wolf-den`, `#mason-lodge`, `#graveyard`, `#village-square`
   - Manage Roles - creates/assigns `Werewolf Player`, `Alive`, `Dead`
   - Send Messages, Embed Links, Read Message History

   Administrator is *not* required; if the bot has it, per-player overwrites are
   bypassed and secrecy is no longer enforceable.
4. Run `/config show` - it prints phase, schedule, narrator key state and the
   permission preflight.
5. **One-time visibility step (server admin, 1 minute).** Discord only lets an
   *OAuth2 user token* edit per-command role permissions - a bot token gets
   `403 Bots cannot use this endpoint` (code 20001). So:
   **Server Settings -> Integrations -> Werewolf -> Manage** and add
   `@Werewolf Player` to `/act`, `/rumor`, `/lastwords`, `/myrole` and `/taunt`
   (`/help` stays public for everyone, so it needs no overwrite). There are no
   per-ability commands and `/act` has no slash options: bare `/act` opens the
   interactive action panel (also attached by `/myrole`), and players pick
   targets with select menus in DMs and server chat. `/game`, `/config`,
   `/phase` and `/close` are already hidden from anyone without **Manage
   Server** via `default_member_permissions`, so the one-time visibility step
   only covers the five player commands.

## Operating notes

- **Slash commands**: 10 commands, registered once. With `GUILD_ID` set they
  are guild-scoped (instant propagation); without it they are global (up to an
  hour to propagate).
- **GUI-only abilities**: `/act` takes no typed options - there is no typed
  fallback. The action panel (also attached by `/myrole`) resolves every
  ability: players pick targets with select menus, the Detective picks 3,
  the Wolf Cub picks up to 2, the Witch uses Ward/Curse buttons then a
  target, Trap/Eclipse/Martyr use Confirm, the pack can choose Kill no one,
  and multi-power roles use switch-ability buttons. In games over 25 players
  the panel pages players with page controls. The Forger picks a player in
  the panel, then types the role name into the pop-up form that opens.
  `/taunt text:<message>` is the one remaining typed social command.
- **Restart safety**: every phase transition is written to the `timers` table
  before the timer is armed. On boot overdue transitions fire immediately and
  future ones are re-armed.
- **In-memory fallback is fatal on purpose**: if `node:sqlite` is unavailable
  the container exits 1 rather than silently running without persistence.
- **Narrator**: with no `GEMINI_API_KEY` every phase still resolves through the
  static template. A key enables AI prose.
- **Token rotation**: update the value in the environment or `.env`, then
  recreate the service with `docker compose ... up -d`.

## Health and readiness

`/healthz` is a **readiness** probe, not a liveness one. It answers 200 only
when all four checks pass, and 503 with the failing names otherwise:

| Check | Fails when |
|---|---|
| `store` | the store is not SQLite, or a real read throws (locked/corrupt file) |
| `client` | the gateway session is not established |
| `guild` | `GUILD_ID` (or the only guild) is not cached, or the guild is unavailable |
| `scheduler` | the timer scheduler was never created or has been stopped |

The probe keeps answering while degraded; the `restart: unless-stopped` policy
and Docker healthcheck decide when to restart. During boot the probe answers
503 until the guild and scheduler exist (`start_period` 45 s in the compose
file covers that window).

## Verifying a live deployment

```bash
# 1. readiness as the container sees it
docker exec werewolf node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>r.text()).then(t=>console.log(t))"

# 2. container health status
docker inspect --format '{{json .State.Health.Status}}' werewolf

# 3. boot log should show store, login, command registration, timers and permissions
docker compose logs werewolf | grep '\[boot\]'
```

A healthy `/healthz` body has `ok: true` and `failed: []`.

## Local development

```bash
npm install
npm test
npm run verify
```

### Test mode (one player, real night cycle)

`WW_TEST_MODE=1` tops a short lobby up to the four-player minimum with inert
*phantom* players: they hold real roles and can be voted on and killed, but they
have no Discord account, receive no DM, get no role or channel overwrite, and
take no actions. The host sits in seat 0 and roles are dealt unshuffled, so the
role list given to `/game start` is the order the host receives.

Use it to exercise channels, roles, pings, DMs and the phase timers alone.
Remove the variable (or set it to `0`) for normal play - a lobby of fewer than
four real players is refused without it.

```bash
npm test          # pure modules + runtime + adapter payloads + boot/config/health
npm run verify    # structural and conformance checks (prints its own total)
node src/index.js # no DISCORD_TOKEN -> exits 1 and says so
```
