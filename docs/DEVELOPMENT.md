# Development and verification

[Back to the README](../README.md)

The app uses Next.js, React, TypeScript, PostgreSQL/pgvector and Vitest (Node 20 or newer). `npm ci` uses `package-lock.json`. Runtime initialization runs SQL migrations and creates empty context templates. Tests use an isolated database named `wellbeing_test*` and synthetic fixtures. Live-provider tests require explicit credentials and are excluded or skipped offline. No paid service is required for the offline suite.

Run repository code only in a disposable environment when reviewing an untrusted checkout. `tests/Dockerfile` builds a tooling image containing Node, Git and Bash without application source. Install dependencies with `npm ci --ignore-scripts --no-audit --no-fund` in isolation, then run checks without external networking, using an internal PostgreSQL service. Never mount your home directory, Docker socket or credentials into that test environment.

Useful checks inside the isolated checkout:

```sh
npm run typecheck
npm run test:offline
npm run test:secure-auth
npm run test:public
npm run secret-scan
npm run build
```

There is no configured linter. Browser tests are available under `tests/e2e` (`npm run test:e2e`) but require a separately running disposable app and browser dependencies. Full secure-vault execution requires a FUSE-enabled environment and separate acceptance testing.

The location-only credential scanner (`npm run secret-scan`) checks working files, Git history and literal configured provider keys from `.env`. It emits paths, line numbers and credential categories, never matched values. It detects common credential forms, not all confidential information. Keep runtime files ignored and review the complete tree before publishing.
