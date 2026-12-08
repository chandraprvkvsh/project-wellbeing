# Work history

## 2026-12-08T12:30:00Z — self-hosted OpenAI-compatible model fixes
- Branch/base: fix/self-hosted-qwen-endpoint / c5ea22e (PR #1 squash-merged). Changed: src/server/ai/openrouter-provider.ts (reasoning_effort "none" only for non-openrouter.ai hosts; web search through SearXNG unless the host is openrouter.ai or OPENROUTER_WEB_PLUGIN=true), src/server/config/index.ts (OPENROUTER_WEB_PLUGIN), src/server/context/extraction.ts (patchCandidate: one user_confirmed assignment, explicit status decides), src/server/orchestrator/compose.ts (short plain-prose reply style for emotional_support), plus 4 new tests and one updated integration test.
- Why: found with live runs against a self-hosted model: thinking tokens, an OpenRouter-only web plugin that a local server cannot serve, a 500 on candidate edits, and long bulleted answers to a distressed message.
- Verification: tsc clean; full offline suite on disposable Postgres 1,106 passed / 42 skipped (89 files); 17 public + 14 vault-auth checks passed. Live-model checks were run on the development branch, not repeated on this snapshot.
- Not ported (this snapshot lacks the files): answer-guards leaked-reasoning stripping and the own-data research gating in chat.ts.
- Next: none for this PR; port the two remaining fixes only if chat.ts and answer-guards.ts are added to main.

## 2026-12-08T01:41:09Z — common native runtime and Linux full suite verified
- Branch/base: fix/native-local-runtime / c35fb1c9a188a2127e21d32db41398d548b02fdc. Changed native launcher env priority/symlink preflight, opt-in build workers, portable regressions/docs and CI matrix. Privacy test now checks tracked manifest, not a live empty runtime folder.
- Verification: regressions failed before fixes; 17 public + 14 vault-auth checks passed; full offline 1,092 passed/41 skipped (126.72s), build/typecheck passed, audit zero. Disposable DB isolated from live data; local service restarted after successful build. Native Mac CI pending.
- Next: push existing PR, collect native Mac/live Qwen checks; no merge, preserve user data.

## 2026-12-07T14:25:58Z — requested PR opened
- Branch/base: fix/native-local-runtime / 2d20d9098811f000756d004e17e976b5a86a2c0c. Tested source commit pushed; PR https://github.com/chandraprvkvsh/project-wellbeing/pull/1 is open.
- Changed: checkpoint publication metadata only; source/test results unchanged. No tests repeated for documentation-only handoff. Private configuration excluded; no automatic merge.
- Next: Review the open PR; do not automatically merge. Detailed validation and limitations remain above and in the verification notes. Command: gh pr view 1 --repo chandraprvkvsh/project-wellbeing.

## 2026-12-07T14:20:45Z — native runtime and offline environment isolation verified
- Branch/base: fix/native-local-runtime / b02e593cebd84842d3906947ba573445b046c510.
- Changed: native launcher/compose override/docs, two build workers, compatible Next security patch, tests/setup.ts, vitest.config.mts and public regression tests; context/startup pointers.
- Verification: production build and final typecheck passed; four native/environment tests passed; dependency audit zero known issues. Full offline 1,090 passed/41 skipped/2 failed; private-env contamination reproduced then fixed and both affected files passed (16 tests). No full-suite rerun after the narrow fix. Live UI/health/model/search/browser checks passed.
- Decision: host runtime preserves loopback HTTP model guards. Offline tests must ignore private .env, including feature/model settings. Disposable test DB separate from live DB.
- Next: requested PR after staged review/credential scan; no private config or user data published, no merge.

## 2026-12-07T03:02:18Z — local model integration and focused verification
- Branch/base: main / b02e593cebd84842d3906947ba573445b046c510. Changed: scripts/serve-native.mjs, compose.host.yml, package.json/package-lock.json (Next 16.4.6), next.config.ts (2 workers), tests/public/native-runtime.test.mjs, README.md; checkpoint/startup guidance maintained.
- Why: connect through the explicit LAN model without relaxing app URL safety checks or changing private data.
- Verification: Production build and typecheck passed; 3 native-runtime tests passed; npm audit 0; UI and /api/health HTTP 200 (DB/pgvector/9 migrations healthy); native Qwen probe passed in 569ms; public search returned 10 results with 3 engine errors.
- Handoff: Full offline suite pending approval. The supporting DB is fresh; existing disk data was preserved. Optional encrypted-vault mode unchanged. No staging/commit/push. Checkpoint files remain untracked until a later authorized commit.

## 2026-12-07T02:02:10Z — initialized local functionality checkpoint
- Branch/base: main / b02e593cebd84842d3906947ba573445b046c510. Repository was clean at task start.
- Changed: .context/STATUS.md, .context/HISTORY.md, AGENTS.md, CLAUDE.md; added durable checkpoints as required by the working agreement.
- Verification: Git status/diffs/recent commits and package metadata inspected. No application tests run yet.
- Next: inspect configuration and service state; verify local app behavior with the LAN model. No stage/commit/push authorization.
