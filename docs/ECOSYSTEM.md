# The ecosystem: Momentum, Vitalis, Project Wellbeing

Three small apps that run on your own computer, with your own model.

| App | What it is for | Address | Data |
| --- | --- | --- | --- |
| Momentum | notes to goals, tasks and reminders that you confirm | `http://127.0.0.1:8765` | SQLite, `~/.local/share/momentum/app.db` |
| Vitalis | a personal health record (not medical advice) | `http://127.0.0.1:8766` | SQLite, `~/.local/share/vitalis/app.db` |
| Project Wellbeing | cited web research for everyday decisions (not professional advice) | `http://localhost:3000` | PostgreSQL in Docker |

## How they connect

```mermaid
flowchart TD
    you([You, in a browser])
    j[Jarvis: optional]
    m[Momentum :8765]
    v[Vitalis :8766]
    w[Project Wellbeing :3000]
    model[(Your OpenAI-compatible model server)]
    web[(Public search engines)]
    you --> m
    you --> v
    you --> w
    j -.-> m
    j -.-> v
    j -.-> w
    m --> model
    v --> model
    w --> model
    w --> web
```

Solid lines need no extra software. Dotted lines need Jarvis ([Linux](https://github.com/chandraprvkvsh/jarvis-personal-assistant-linux) and [macOS](https://github.com/chandraprvkvsh/jarvis-personal-assistant-macos)): see
[Connect Jarvis](#connect-jarvis-optional). Each of the three apps keeps its own data and works on its own.

## Set up from zero (Linux)

Linux is the tested platform for Momentum and Vitalis. Each step is separate: you can install only the apps you want.

### 1. Install the tools

- Python 3.11 or newer, with `venv` (needed for Momentum and Vitalis only).
- Git, to get the code.
- Docker with the Compose plugin (Project Wellbeing only).

### 2. Start a model server

Use any server with an OpenAI-compatible API. One common choice is [Ollama](https://ollama.com): install it, then pull
a model you choose. Its API base is `http://127.0.0.1:11434/v1`. Project Wellbeing also needs the model to support
tools and structured JSON. Momentum and Vitalis start without a model, but cannot turn notes into proposals.

### 3. Get the code

Put the repositories side by side. Clone only the ones you want:

```sh
git clone https://github.com/chandraprvkvsh/momentum.git
git clone https://github.com/chandraprvkvsh/vitalis.git
git clone https://github.com/chandraprvkvsh/project-wellbeing.git
```

Run the commands below from the folder that holds them.

### 4. Momentum

```sh
cd momentum
python3 -m venv .venv && . .venv/bin/activate
pip install -e .
export LLM_BASE_URL=http://127.0.0.1:11434/v1
export LLM_MODEL=your-model-id
momentum doctor
momentum serve --port 8765
```

Open `http://127.0.0.1:8765`. Leave this terminal running.

### 5. Vitalis (in a new terminal)

```sh
cd vitalis
python3 -m venv .venv && . .venv/bin/activate
pip install -e .
export LLM_BASE_URL=http://127.0.0.1:11434/v1
export LLM_MODEL=your-model-id
vitalis doctor
vitalis serve --port 8766
```

Open `http://127.0.0.1:8766`.

### 6. Project Wellbeing (in a new terminal)

```sh
cd project-wellbeing
cp .env.example .env
```

Edit `.env`. Set `PW_DB_PASSWORD` to a long random value (letters and digits, for example from `openssl rand -hex 24`).
Then set the model:

```dotenv
AI_PROVIDER=ollama
OLLAMA_MODEL=your-model-id
OLLAMA_BASE_URL=http://host.docker.internal:11434
```

```sh
docker compose up -d --build
```

Open `http://localhost:3000` and press **Test connection**.

On Linux, the container cannot reach a model server that listens only on `127.0.0.1`. Either make Ollama listen on a
private, firewalled address that Docker can reach (never a public one), or run the web app on the host: see
"Production host runtime" in [SETUP.md](SETUP.md). For the host option, set
`OLLAMA_BASE_URL=http://127.0.0.1:11434` in `.env`.

For another OpenAI-compatible server, use `AI_PROVIDER=remote` with `REMOTE_BASE_URL`, `REMOTE_MODEL` and
`REMOTE_API_KEY`. Plain HTTP is allowed only for local host names.

### 7. Check

```sh
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8765/
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8766/
curl -s http://localhost:3000/api/health
```

Expect `200`, `200` and `"status":"ok"`.

### Stop

Press Ctrl+C in the Momentum and Vitalis terminals. For Wellbeing run `docker compose stop` (your data is kept).

## Connect Jarvis (optional)

Jarvis is a voice and desktop front end, released separately for [Linux](https://github.com/chandraprvkvsh/jarvis-personal-assistant-linux) and [macOS](https://github.com/chandraprvkvsh/jarvis-personal-assistant-macos). The steps below were checked against its code. All three apps work
without Jarvis.

| App | Jarvis for Linux | Jarvis for Mac |
| --- | --- | --- |
| Momentum | connects, port 8765 | connects through a helper on port 8775 |
| Vitalis | connects, port 8766 | uses its own Vitalis Mac app; use this project in the browser |
| Project Wellbeing | connects, port 3000 | connects through a bridge on port 8770 |

### Linux

There is no token or password to set up. Jarvis reads the Momentum and Vitalis database files read-only and makes
changes through their local web forms.

1. Install Jarvis as its README says. Then, from the folder that holds `momentum` and `vitalis`, install both into
   Jarvis's own Python environment:

   ```sh
   ~/.local/share/personal-assistant/venv/bin/python -m pip install -e ./momentum -e ./vitalis
   ```

   If that says there is no pip, use
   `uv pip install --python ~/.local/share/personal-assistant/venv/bin/python -e ./momentum -e ./vitalis`.
2. Put the model settings in `~/.config/momentum/llm.env` and `~/.config/vitalis/llm.env` (`KEY=VALUE` lines, mode
   0600), so the apps find them however they are started.
3. Start the apps:

   ```sh
   pa console up planner      # Momentum on 8765
   pa console up reminders    # Momentum's reminder clock
   pa console up vitalis      # Vitalis on 8766
   ```

   If you already run them yourself on ports 8765 and 8766 as the same user, Jarvis finds them. Skip this step.
4. For Project Wellbeing, start it as in step 6 above. Jarvis does not look on port 3000 by default, so add this to
   `~/.config/personal-assistant/config.toml` and restart Jarvis:

   ```toml
   [ports]
   wellbeing = 3000
   ```

5. Run `pa status` and `pa doctor`.

To use other ports, set `momentum = ...` or `vitalis = ...` in the same `[ports]` table, or the environment variables
`PA_PORT_MOMENTUM`, `PA_PORT_VITALIS` and `PA_PORT_WELLBEING`.

Run `pa advice setup` to choose whether health and relationship details may be used. For short spoken answers from Wellbeing, start Jarvis with `PA_WELLBEING_QUICK=1`.

### Mac

- **Momentum:** clone it next to the Jarvis folder with its Git history (not a ZIP), then run
  `python3 Tools/momentum_bridge/service.py install` in the Jarvis folder. It installs one fixed Momentum version, listens
  on `127.0.0.1:8775` and creates its own token in `~/.config/momentum/jarvis.token`. It also **replaces**
  `~/.config/momentum/llm.env` with the model settings of Jarvis.
- **Vitalis:** the Mac version of Jarvis works with the Mac app in its own repository (`Packages/vitalis-mac`), which keeps
  its own log.
- **Project Wellbeing:**

  ```sh
  # in the project-wellbeing folder, after setting .env
  docker compose -p project-wellbeing-jarvis up -d --build

  # in the jarvis-personal-assistant-macos folder, in a second Terminal window (leave it running)
  python3 Tools/wellbeing_bridge/bridge.py
  ```

  Then ask Jarvis "is Wellbeing running". The bridge listens on `127.0.0.1:8770`, both sides prove a shared secret, and
  Jarvis's questions never go to web search. To let answers use your stored data, add `--model-url <the model address
  Wellbeing uses>` and allow that host in Jarvis's advice settings.

## Privacy

All three keep data on your computer. If your model server is remote, your text is sent to it. Project Wellbeing also
sends search queries to public search engines unless you set `WEB_SEARCH_ENABLED=false`.

## Connecting your own assistant

Each README has a "Connect from your own script" section. Wellbeing's rules and endpoints are in [API.md](API.md).

## What was checked

On Linux, Momentum and Vitalis were installed and started and the Linux Jarvis code read and wrote both (before the
latest app update). Wellbeing's link was checked by matching Jarvis's requests against its input rules. The Docker steps,
everything on a Mac, and use with a live model have not been run here.
