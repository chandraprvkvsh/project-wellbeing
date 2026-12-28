# Connect from your own script (HTTP API)

[Back to the README](../README.md)

This page shows how any assistant or script on the same computer can use Project Wellbeing. Jarvis for Linux and macOS use it:
see [Connect Jarvis](ECOSYSTEM.md#connect-jarvis-optional).

**Step 1. Start it** (after the [quick start](SETUP.md) setup): `docker compose up -d --build`

**Step 2. Know the rules.**

- Address: `http://localhost:3000` (change it with `APP_PORT`). It only listens on this computer.
- There is no login and no API key. Any local program can read and change your data, so run only software you trust.
- The `Host` header must be a loopback name (or listed in `ALLOWED_HOSTS`, comma-separated, in `.env`).
- If you send an `Origin` header, it must match the host. Scripts can leave it out.

**Step 3. Check it is up.**

```sh
curl -s http://localhost:3000/api/health     # "status":"ok" (HTTP 503 if the database is not ready)
```

**Step 4. Ask a question.** The reply is a stream of server-sent events, one JSON object per `data:` line.

```sh
curl -sN http://localhost:3000/api/chat -H 'Content-Type: application/json' \
  -d '{"message":"How should I compare two job offers?","overrides":{"webSearch":false}}'
```

Unknown fields are refused with HTTP 422. `overrides` accepts `webSearch`, `rag`, `personalContext`,
`debug`, `isolated`, and for short answers `quick` with an optional `budget` ([details](JARVIS.md#what-jarvis-asks-for)).

`"isolated": true` works for new conversations only (with `conversationId` or `regenerate` it is refused with HTTP 422).
The question does not recall other conversations, is not recalled by them, and saves or proposes nothing for memory or
Life Context. It can still read saved memories and Life Context; add `"personalContext": false` to stop that. The
conversation itself is stored in the history and stays isolated if you continue it.

Join the `delta` events to get the answer. `done` carries the saved message. `error` carries a code and a message.

Main endpoints (all JSON unless noted):

| Request | What it does |
| --- | --- |
| `GET /api/health` | database and model status |
| `POST /api/chat` | ask (`message`, optional `conversationId`, `overrides.webSearch`, `overrides.personalContext`); streams events |
| `GET /api/conversations` | list conversations |
| `GET /api/search?q=...` | search your saved data |
| `GET` / `POST /api/memories` | list or add memories |
| `GET /api/context` | your context documents |
| `GET /api/export` | download your data |
