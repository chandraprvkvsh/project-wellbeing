# Contributing

- Use synthetic data only: no real names, personal details, customer data or private documents in code, tests, fixtures or examples.
- Never commit secrets (keys, tokens, passwords, `.env` contents). Run `npm run secret-scan` before sending a change.
- Before sending a change, run `npx tsc --noEmit`, `npm run test:offline` and `npm run test:public`. Add or update tests with the change; for a bug, write the failing test first.
- Keep the README honest: if behaviour, defaults or limits change, update the README or `docs/` in the same change, and keep claims to what is tested.
- Match the existing conventions, keep changes small and focused, and avoid unrelated refactors.
