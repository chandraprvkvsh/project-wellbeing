# Project Wellbeing for Jarvis (always-on, unencrypted)

This profile runs Project Wellbeing as a background service that the Jarvis assistant asks wellbeing and research
questions. It is the plain counterpart of the encrypted vault profiles (`compose.secure.yml`, `wellbeing.sh`):

| | Vault profiles (default) | Jarvis profile (`compose.jarvis.yml`) |
|---|---|---|
| Storage | Postgres inside a gocryptfs vault (`secure_vault` volume), locked until a password is entered | plain Postgres in the named volume `jarvis-wellbeing_database`; NOT encrypted at rest |
| Unlock | browser login + vault password after every start | none: starts by itself (`restart: unless-stopped`) |
| Model credential | Docker secret read by `remote-model-relay` | the same relay and secret mechanism, file written by `scripts/jarvis-up.sh` |
| Front door | nginx ingress + auth gateway on 127.0.0.1:3010/3011 | the app directly on 127.0.0.1:28310 (no login; Wellbeing's own loopback Host and Origin checks) |

The Jarvis profile stores data unencrypted. Use full-disk encryption to protect it at rest, or use the vault profiles.

## Install and start

```sh
scripts/jarvis-up.sh            # first time: writes the private files, builds the image (once), starts, waits healthy
scripts/jarvis-up.sh status
scripts/jarvis-up.sh down       # stop; data stays in the named volumes
```

`jarvis-up.sh` reads `LOCAL_LLM_BASE_URL`, `LOCAL_LLM_API_KEY` and `LOCAL_LLM_MODEL` from your model env file
(`--llm-env FILE`, `$JARVIS_LLM_ENV`, default `~/.config/local-llm/local-llm.env`) as literal values (the file
is never sourced) and writes, in `~/.config/jarvis-wellbeing/` (0700; files 0600; outside git; never printed):

- `stack.env`: a generated database password (kept across runs), the model id, the docker0 address for the search
  gateway, the path of `model.env`. Used as `docker compose --env-file`.
- `model.env`: the endpoint and key only, written as `REMOTE_BASE_URL` and `REMOTE_API_KEY`. Mounted as a Docker secret into `remote-model-relay`, the only container that
  can read it. The relay accepts plain HTTP only with `RELAY_ALLOW_PRIVATE_HTTP=1` and only to a private IPv4 address
  (10/8, 172.16/12, 192.168/16) ending in `/v1`; HTTPS endpoints work as before.

Do not run `docker compose config` or `docker inspect` on this project while sharing your screen: they show the
database password.

## Ports and services (chosen once)

| Service | Where | Notes |
|---|---|---|
| app | 127.0.0.1:28310 | Wellbeing's web UI and API |
| db | no host port | pgvector/pg17, volume `jarvis-wellbeing_database` |
| remote-model-relay | no host port | injects the model key; LAN model over HTTP |
| search-gateway | docker0 address :28389 (host network, bridge only, not the LAN) | forwards to Jarvis's own SearXNG on 127.0.0.1:28888 (`jarvis-searxng`) |

If Jarvis's SearXNG is not running, research questions answer that web research was unavailable; advice still works.
Turn web research off entirely with `WEB_SEARCH_ENABLED=false` in `stack.env`.

## What Jarvis asks for

- `overrides.quick: true` (Jarvis's default): one planned search, one extraction, no reflection, follow-up searches,
  advice review or tool loops, and no title, summary or memory work after the answer: at most 6 model calls, ended by a
  hard budget (`QUICK_BUDGET_MS`, 60 s) with the error `quick_budget_exceeded`. "deep research on ..." in Jarvis sends
  the request without `quick` (the full multi-pass research, minutes).
- `overrides.budget` (with `quick` only; ignored otherwise): the caller's own, lower limits for one question, e.g.
  `{"maxModelCalls": 2, "timeMs": 25000, "answerWords": 150}` for a spoken answer. `/api/health` lists `"chat_budget"`
  under `features` when the server understands it (Jarvis sends it only then).
  - The server keeps its own maxima: `QUICK_MAX_MODEL_CALLS` (default 6) and `QUICK_BUDGET_MS` (default 60 s). A hint
    can only lower them; a larger value is clamped down, never honoured.
  - Validation: `maxModelCalls` an integer 1 to 6, `timeMs` an integer 1000 to 300000, `answerWords` an integer 30 to
    600, no other keys. Anything else (strings, fractions, negative, `null`, huge numbers, extra keys) is a 400.
  - `maxModelCalls` counts every model call of the request, a JSON repair attempt included. Below 5 there is no web
    research (it needs the public question, the plan and one extraction), so 2 means the analysis plus one answer
    pass, and 1 means a deterministic analysis plus the answer. The call that would pass the limit is refused and the
    request ends with `quick_budget_exceeded`; so does running past `timeMs`.
  - `answerWords`: adds "Answer in at most N words." to the instructions and caps the answer pass at 2.5 x N output
    tokens (an answer that runs over gets the usual `answer_truncated` warning).
  - Without a hint, quick mode now also enforces `QUICK_MAX_MODEL_CALLS`.
- `overrides.isolated: true`: the question neither recalls earlier conversations nor proposes memory candidates. This
  profile also sets `CONVERSATION_RECALL_ENABLED=false` for the whole instance.
- `/api/health` reports status and features, not model names.
- A single invented citation label is dropped (with a `citation_removed` warning) instead of replacing the whole
  research answer with a list of sources.

## Connect Jarvis for Linux

The app listens on 28310, the port [Jarvis for Linux](https://github.com/chandraprvkvsh/jarvis-personal-assistant-linux)
looks on by default. To use the quick voice mode, start Jarvis with `PA_WELLBEING_QUICK=1` in its environment.

To let Jarvis start this stack itself, add to `~/.config/personal-assistant/config.toml`:

```toml
[console.services.wellbeing]
argv = ["/path/to/project-wellbeing/scripts/jarvis-up.sh", "up", "--host", "127.0.0.1"]
port_fixed = true
daemonizes = true
```
