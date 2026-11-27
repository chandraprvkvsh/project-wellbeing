# Security policy

## Reporting a problem

Report security-sensitive problems through GitHub's private vulnerability reporting (the "Report a vulnerability" option on the repository's Security tab). Do not post exploit details, proof-of-concept code or private data in public issues or discussions. Describe the affected component, the impact and steps to reproduce, using synthetic data only.

This is a small project maintained on a best-effort basis. There is no promised response or fix time.

## In scope

- The answer link filter, which is meant to stop answers from carrying private text out through links or images. It is a heuristic, not data-loss prevention; its documented limits are in the README.
- Server-side request forgery (SSRF) protections in page fetching and URL handling.
- The secure Compose stack: vault password handling, the internal network boundary, and the proxy, gateway and relay services.
- Handling of secrets (provider keys and the vault password) in configuration, logs and exports.

## Out of scope

- Findings that need an already compromised host, container runtime or browser.
- Behaviour of third-party model providers, search engines or the services you point the app at.
- Attacks on deployments exposed to the internet against the documentation's advice (the app has no login in the standard stack and is meant to run on localhost).
