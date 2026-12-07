# Current checkpoint

- Updated: 2026-12-07T14:20:45Z
- Task/branch: safe native local runtime and isolated offline tests / fix/native-local-runtime.
- Inspected base HEAD: b02e593cebd84842d3906947ba573445b046c510.
- Goal: run the production app on the host with loopback database/search and existing compatible local-model URL checks.
- Implemented: scripts/serve-native.mjs, compose.host.yml, two build workers, README, package/lock Next 16.4.6 security patch; offline test setup/config no longer reads private .env. Public tests cover native defaults/password encoding/validation and actual offline-file isolation.
- Verification: production build passed; final typecheck passed. Four public native/environment tests passed. Full offline run on disposable PostgreSQL: 1,090 passed, 41 skipped, 2 failed (107.17s). Both failures traced to private .env contamination; synthetic regression reproduced the leak then passed after the fix, and both affected integration files passed all 16 tests. Full suite was not repeated after this focused fix. Prior dependency audit: zero known vulnerabilities. Native UI/health/model/search/browser checks passed.
- Safety: disposable test DB on separate port; live data/config preserved. No credentials, private .env or runtime service files included. Optional encrypted-vault mode unchanged.
- State: reviewed/tested, user requested PR. New context files still need staging/commit; no commit/push yet.
- Next: inspect staged source/secret scan, commit and open PR; do not automatically merge. Remove only the disposable fixture container after verification.
