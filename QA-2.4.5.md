# Yume Haze Zapret 2.4.5 — QA notes

## Исправления

- IPset options now call the main-process handler immediately. The chosen mode is persisted and rendered from config; file-operation errors leave the previous selection visible. Updating IPset no longer touches the selected strategy and reapplies the selected IPset mode after downloading.
- The previously unused Stable/Beta selector is now persisted. Beta opts into GitHub prereleases; `app.canaryEnabled` blocks prerelease feeds and provides a local rollback switch to stable.
- Game-filter selection remains staged until Apply; periodic state rendering no longer overwrites the user's pending choice. Applying writes the filter file atomically, persists config, and rolls both back if restart fails.
- Config schema v4 validates core fields, backs up schema v3 before migration, preserves old lists, and saves malformed JSON aside before attempting backup recovery/defaults.
- Zapret install copies to a staging directory, verifies the expected engine/Lua payload, then promotes it while retaining the previous directory until post-promotion verification. Failed promotion restores the previous directory.
- Added exact dev dependency pins, syntax lint, focused TypeScript checking for config/version selection, and production dependency audit script.

## Checks run

- `npm run selftest`: 71 passed, 0 failed.
- `npm run test:versions`: 16 passed, 0 failed.
- `npm run lint`: 23 JavaScript files syntax-checked.
- `npm run typecheck`: passed for `src/config.js`, `src/zapret-versions.js`, and their checked dependency graph.
- `npm audit --omit=dev`: 0 production dependency vulnerabilities.
- Electron smoke test: passed.
- UI check: all 14 sections rendered; additional IPC interaction test exercised IPset `any → none → loaded`, pending/apply game-filter selection, and strategy persistence.

## Remaining platform-specific validation

- No actual Windows/UAC test was run. Administrator-denied, a genuinely locked WinDivert driver, and real disk exhaustion are not reproducible in this Linux test environment; `EBUSY`/`ENOSPC` rollback behavior is simulated at the staged-commit verification boundary.
- Offline list recovery is tested, but a full archive install under a network outage and an installation on a nearly-full volume still need Windows/VM fault-injection coverage.
- Canary currently uses explicit user opt-in plus a local feature flag; there is no server-side percentage rollout/cohort service.
- TypeScript checking is focused, not a whole-project conversion. Lint currently enforces JS syntax; it is not an ESLint style/security ruleset.
- No 2.4.5 Windows installer has been built in this environment yet.
