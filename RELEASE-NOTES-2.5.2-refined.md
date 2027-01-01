# Yume Haze Zapret 2.5.2 — refined source package

## Changes in this refinement

- Updated the README product version and corrected the NSIS installation-scope description to match `perMachine: true`.
- Added a GitHub Actions workflow for source validation and reproducible Windows x64 packaging.
- The workflow builds both the NSIS installer and portable executable and uploads them as a 30-day artifact.
- Corrected the Zapret download test to check the dedicated `src/zapret-versions.js` module, where release URL construction is implemented.

## Validation performed in this environment

- JavaScript syntax lint: 28 files passed.
- Self-tests: 80 passed, 0 failed.
- Elevation tests: 8 passed, 0 failed.
- Spawn/driver tests: 23 passed, 0 failed.

## Not verified here

The Electron dependency installation did not complete in this environment, so the GUI smoke test and actual Windows EXE packaging could not be run here. The included Windows workflow performs the build on a Windows runner; it must complete successfully before its EXE files can be considered release-ready.
