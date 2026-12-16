# Changelog

## 0.1.0

- Initial public snapshot of the Discord Werewolf bot.
- Long-form async game loop with persisted timers and crash recovery.
- Secrecy architecture: public state roles only, private threads for secret rooms.
- Deterministic night resolution, win checks, role abilities and action panels.
- Optional Gemini/Gemma narrator waterfall with static template fallback.
- SQLite persistence via `node:sqlite`, health readiness endpoint, Docker image.
