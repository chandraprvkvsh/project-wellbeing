# Project Wellbeing

**A local-first, self-hosted advisor for everyday decisions: web research with citations, using your own model.**

![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue) ![Version: 0.1.0](https://img.shields.io/badge/version-0.1.0-informational) ![Status: early](https://img.shields.io/badge/status-early-orange)

It is a web-research advisor with skills: ask about an everyday decision and it searches the web, applies a short procedure for that kind of decision and cites its sources.

> [!IMPORTANT]
> **This is not a medical, mental-health or therapy product, and not legal or financial advice.** Model answers and citations can be wrong. In an emergency, contact your local emergency number or a crisis line. Read [Safety and limits](#safety-and-limits).

## Contents

- [Why](#why)
- [Features](#features)
- [Quick start](#quick-start)
- [Bring your own model](#bring-your-own-model)
- [Connect to Jarvis](#connect-to-jarvis)
- [Sibling apps](#sibling-apps)
- [Connect from your own script](#connect-from-your-own-script)
- [Folder map](#folder-map)
- [Privacy](#privacy)
- [Safety and limits](#safety-and-limits)
- [Contributing](#contributing)
- [Security](#security)
- [Licence](#licence)

## Why

- You run it on your own computer and choose the model.
- Researched answers come with sources you can check.
- You can edit the context documents it uses, and export or back up your data.

## Features

- Cited web research through SearXNG or your provider's hosted search (on by default, can be turned off).
- General skills for decisions, work, habits, health, relationships, money and checking a claim.
- Streaming chat, editable context documents, optional reviewed memories, export and backup.
- Optional password-locked encrypted vault (Linux).
- An optional private-documents library: experimental, empty, off by default, with no interface in this build.

It is single-user and ships with no model, provider, profile or content. More: [features and architecture](docs/FEATURES.md).

## Quick start

You need Docker with the Compose plugin, and a model server or provider account. The model must support chat, tools and structured JSON.

```sh
cp .env.example .env
```

In `.env`, set `PW_DB_PASSWORD` to a long random value (for example from `openssl rand -hex 24`) and choose a model (below). Then:

```sh
docker compose up -d --build
curl -s http://localhost:3000/api/health   # expect "status":"ok"
```

Open `http://localhost:3000` and press **Test connection**. The test sends one small fixed request and runs only when you click it: nothing is sent to the provider when the setup guide or Settings opens.

Stop with `docker compose stop` (your data is kept).

## Bring your own model

For Ollama on the same machine:

```dotenv
AI_PROVIDER=ollama
OLLAMA_MODEL=your-model-id
OLLAMA_BASE_URL=http://host.docker.internal:11434
```

On Linux, the container cannot reach an Ollama that listens only on `127.0.0.1`. Use a private, firewalled address that Docker can reach (never a public one), or [run the web app on the host](docs/SETUP.md#production-host-runtime-on-linux-and-macos).

For any OpenAI-compatible server:

```dotenv
AI_PROVIDER=remote
REMOTE_BASE_URL=https://llm.example/v1   # replace with yours
REMOTE_MODEL=your-model-id
REMOTE_API_KEY=your-key
```

`openai` and `openrouter` adapters also exist. See [setup](docs/SETUP.md) for those, the encrypted vault and troubleshooting.

## Connect to Jarvis

[Jarvis](https://github.com/chandraprvkvsh/jarvis-personal-assistant-linux) is a local voice and chat assistant that asks before it changes anything that matters. **Project Wellbeing connects to Jarvis on Linux and macOS:** ask it a question from Jarvis. On Linux you get a cited
answer and Jarvis can draw on your saved memories and context.

Start Wellbeing (quick start above), then:

```sh
git clone https://github.com/chandraprvkvsh/jarvis-personal-assistant-linux.git
cd jarvis-personal-assistant-linux
./install.sh --no-voice        # or --native-audio for voice
export PATH="$HOME/.local/share/personal-assistant/venv/bin:$PATH"
pa setup
pa advice setup                # whether health and relationship details may be used
```

Add to `~/.config/personal-assistant/config.toml`:

```toml
[ports]
wellbeing = 3000
```

Then `PA_WELLBEING_QUICK=1 pa serve` (short spoken answers) and, in a second terminal, `pa open` and `pa status`.
Try "ask Wellbeing how to compare two job offers"; say "deep research on ..." for the long version. For an always-on,
unencrypted background copy that uses Jarvis's default port, see [docs/JARVIS.md](docs/JARVIS.md).

How it works, to build on it: Jarvis posts to `/api/chat` and reads `/api/health`, `/api/memories`, `/api/context` and
`/api/search` on this computer only ([docs/API.md](docs/API.md)). Checked by matching Jarvis's requests against this
app's input rules; a live end-to-end run is still to be done.

**Jarvis for macOS** ([repository](https://github.com/chandraprvkvsh/jarvis-personal-assistant-macos)) also connects, through a small local bridge:

```sh
# in the project-wellbeing folder, after setting .env
docker compose -p project-wellbeing-jarvis up -d --build

# in the jarvis-personal-assistant-macos folder, in a second Terminal window (leave it running)
python3 Tools/wellbeing_bridge/bridge.py
```

Then ask Jarvis "is Wellbeing running". The bridge listens on `127.0.0.1:8770`, both sides prove a shared secret, and
Jarvis's questions never go to web search.

**Letting answers use your stored data (optional).** This works when both apps use the same model server and it runs
on this Mac. Ollama is shown.

1. Jarvis (`~/.config/local-llm/local-llm.env`): `LOCAL_LLM_BASE_URL=http://127.0.0.1:11434/v1`.
2. This app (`.env`): `AI_PROVIDER=ollama`, `OLLAMA_BASE_URL=http://host.docker.internal:11434` and
   `OLLAMA_MODEL`. Inside Docker, `host.docker.internal` is the name for this Mac. For another OpenAI-compatible server,
   such as LM Studio, use `AI_PROVIDER=remote`, `REMOTE_BASE_URL=http://host.docker.internal:1234/v1`, `REMOTE_MODEL` and
   `REMOTE_API_KEY` (any word if the server has no key), and port 1234 in step 1 too. After a change, run the
   `docker compose` command again.
3. In the Jarvis folder, stop the bridge (Ctrl+C) and start it with the address **as Jarvis has it**, not as Wellbeing has it:

   ```sh
   python3 Tools/wellbeing_bridge/bridge.py --model-url http://127.0.0.1:11434/v1
   ```

   The scheme, host and port must match step 1 exactly: `localhost` and `127.0.0.1` count as different.
4. In **Advice setup**, general, health and relationship details must all be allowed. For a model on this Mac they are
   allowed until you save another choice.

A model on another computer is not supported here: Project Wellbeing accepts plain `http` only for a model on this
computer, and an HTTPS setup to a private-network address has not been tested. If Wellbeing uses a different or a hosted
model, leave `--model-url` out; stored data is then not used.

## Sibling apps

| Project | Role |
| --- | --- |
| [Momentum](https://github.com/chandraprvkvsh/momentum) | notes to confirmed goals, tasks and reminders (pre-alpha) |
| [Vitalis](https://github.com/chandraprvkvsh/vitalis) | personal health record (pre-alpha) |

Each app keeps its own data and works on its own; they can share one model server. Momentum and Vitalis both default to
port 8765, so give one of them `--port`. Setup: [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md).

## Connect from your own script

Any script or assistant on the same computer can use the HTTP API at `http://localhost:3000`:

```sh
curl -sN http://localhost:3000/api/chat -H 'Content-Type: application/json' \
  -d '{"message":"How to compare two job offers?","overrides":{"webSearch":false}}'
```

No API key is needed. Rules and endpoints: [docs/API.md](docs/API.md).

## Folder map

| Path | What is in it |
| --- | --- |
| `src/app/` | pages and API routes |
| `src/components/`, `src/lib/` | browser interface |
| `src/server/` | orchestrator, model adapters, research, memory, database |
| `skills/`, `prompts/` | guidance procedures and model instructions |
| `migrations/`, `scripts/` | database schema and tools |
| `docker/`, `compose*.yml` | containers, including the encrypted vault |
| `tests/` | unit, integration, security and browser tests |

## Privacy

- App data stays in Docker volumes on your machine. Use disk encryption to protect it.
- With web research on, search queries reach public search engines or your provider's hosted search. `WEB_SEARCH_ENABLED=false` turns it off.
- With a hosted model, your messages, selected context, memory and tool results are sent to that provider.
- Building the stack downloads images and npm packages.

## Safety and limits

- The web port listens on loopback only. Do not expose it to a LAN, tunnel or public network.
- Self-harm and medical-emergency wording is matched by a keyword pattern that adds emergency pointers. It can miss things. In an emergency, contact your local emergency number or a crisis line.
- A filter removes links and images that appear to carry your private text.
- Several providers and the encrypted vault have not been exercised live.

Details, including what was and was not tested: [safety, privacy and limits](docs/SECURITY-AND-PRIVACY.md).

## Contributing

Bug reports, fixes and tests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and [development](docs/DEVELOPMENT.md).

## Security

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE) © 2026 Chandra Prakash.

Project Wellbeing is an independent open-source project, not affiliated with or endorsed by any company or organization that uses a similar name.
