# Current checkpoint

- Updated: 2026-12-08T12:30:00Z
- Task/branch: self-hosted OpenAI-compatible model fixes / fix/self-hosted-qwen-endpoint, based on main at c5ea22e (PR #1, the native Linux/macOS runtime, is merged).
- Goal: make the OpenRouter provider work against a self-hosted OpenAI-compatible server (no thinking tokens, SearXNG search, correct candidate edits, short replies to distressed messages).
- Implemented and tested: provider, config, extraction and compose changes with four new tests. tsc clean; offline suite on disposable Postgres 1,106 passed / 42 skipped; 17 public and 14 vault-auth checks passed.
- Not ported: leaked-reasoning stripping and own-data research gating (this snapshot has no answer-guards.ts and a different chat.ts).
- Safety: no credentials, private .env, hostnames, addresses or personal paths in tracked files. Private runtime configuration stays outside Git.
- Next: none for this branch. Earlier checkpoint detail is in HISTORY.md.
