# Current checkpoint

- Updated: 2026-12-07T14:25:58Z
- Task/branch: safe native local runtime and isolated offline tests / fix/native-local-runtime.
- Inspected base HEAD: 2d20d9098811f000756d004e17e976b5a86a2c0c (tested source commit inspected for this publication checkpoint).
- Goal: run the production app on the host with loopback database/search and existing compatible local-model URL checks.
- Implemented: scripts/serve-native.mjs, compose.host.yml, two build workers, README, package/lock Next 16.4.6 security patch; offline test setup/config no longer reads private .env. Public tests cover native defaults/password encoding/validation and actual offline-file isolation.
- Verification: production build passed; final typecheck passed. Four public native/environment tests passed. Full offline run on disposable PostgreSQL: 1,090 passed, 41 skipped, 2 failed (107.17s). Both failures traced to private .env contamination; synthetic regression reproduced the leak then passed after the fix, and both affected integration files passed all 16 tests. Full suite was not repeated after this focused fix. Prior dependency audit: zero known vulnerabilities. Native UI/health/model/search/browser checks passed.
- Safety: disposable test DB on separate port; live data/config preserved. No credentials, private .env or runtime service files included. Optional encrypted-vault mode unchanged.
- Publication: tested source commit 2d20d9098811f000756d004e17e976b5a86a2c0c pushed on fix/native-local-runtime; PR open: https://github.com/chandraprvkvsh/project-wellbeing/pull/1.
- Next: Review the open PR; do not automatically merge. Detailed validation and limitations remain above and in the verification notes. Command: gh pr view 1 --repo chandraprvkvsh/project-wellbeing.

- Final handoff: requested source PR is open; no automatic merge. Checkpoint publication is recorded by the following documentation commit. Private runtime/configuration remains outside Git.

- Portability task resumed 2026-12-08T01:10:13Z; branch fix/native-local-runtime, inspected base c35fb1c9a188a2127e21d32db41398d548b02fdc. User requests Linux and macOS compatibility and updated PRs. Preserve previous fixes and unrelated edits. Audit: Linux-only systemd app helper, bwrap-only coding smoke, mandatory thermal-run instructions, globally capped Next build workers and missing automatic Mac checks. Plan: OS-specific service adapters, isolated Docker Desktop coding check, platform-aware guidance/build limits, and native Mac CI for affected paths. Add focused regressions before fixes; no new full local suite requested/run. Next implement and test root platform adapters, then update app CI/docs and PRs.

- 2026-12-08T01:41:09Z portability verified on Linux: shared native env precedence/preflight, explicit OS-independent PW_BUILD_CPUS (unset keeps Next defaults), and Git-manifest privacy test instead of inspecting live ignored files. Production build/typecheck passed; 17 public and 14 secure-auth tests passed; dependency audit zero issues. Full offline on separate disposable PostgreSQL: 1,092 passed, 41 skipped (126.72s), zero failures. Laptop retains private build cap 2; data/config/logs preserved. Added native Linux/macOS launcher/public/build CI, pending actual Mac run. Next publish tested PR update, remove only owned fixture, collect Mac and real Qwen results.
