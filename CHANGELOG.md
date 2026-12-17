# Changelog

## Unreleased

- Village square overnight read-only toggle; user threads are blocked and stray ones deleted.
- Night 1 numbering in narrator prompts and phase text.
- Wolf-den pack poll, ping, and lore updates.
- `@Alive` ping hydration when players are resurrected or replaced.
- Mod night chat cleanup with a disappearing quip.
- Narrator "no-hanging" narration kind, plain-English rumor/no-hanging error text, and narration reliability/Lite fallbacks.
- Discord relative timestamp helper and timestamp-aware UI.

## 0.1.0

- Initial public snapshot of the Discord Werewolf bot.
- Long-form async game loop with persisted timers and crash recovery.
- Secrecy architecture: public state roles only, private threads for secret rooms.
- Deterministic night resolution, win checks, role abilities and action panels.
- Optional Gemini/Gemma narrator waterfall with static template fallback.
- SQLite persistence via `node:sqlite`, health readiness endpoint, Docker image.
