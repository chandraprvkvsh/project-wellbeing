# Setup and configuration

[Back to the README](../README.md)

## Requirements

The standard installation needs Docker Engine or Docker Desktop with the Docker Compose plugin and sufficient space for Node dependencies, PostgreSQL and your runtime data. A local model also needs its own inference runtime and resources; no particular hardware or model size is assumed. Container builds fetch packages from npm and base images from their registries. No installation command downloads and executes a remote setup script.

For local inference, separately install and run Ollama, obtain a model you choose, and confirm that it supports chat, tools and structured JSON. Project Wellbeing does not select or download a model automatically in the standard stack. For hosted inference, obtain your own endpoint, model ID and API credential. Your provider's capabilities, availability, retention and costs are your responsibility.

## Quick start (Docker + Ollama, local mode)

This path **does not encrypt application data at rest** and has no application login. It binds the web port to loopback for one trusted user. Do not expose it to a LAN, tunnel or public network without adding and testing authentication and TLS.

1. Obtain the source (for example by cloning or downloading the repository archive) and open its directory.
2. Install and start Ollama on the host and pull a model you choose that supports chat, tools and structured JSON.
3. Copy `.env.example` to `.env`. Keep `.env` private; it is excluded from Git and image build contexts.
4. Set `PW_DB_PASSWORD` to a unique, URL-safe database password, for example a locally generated hexadecimal value. It is embedded in the database connection URL, so avoid URL-reserved characters. Set the Ollama fields below. There is no usable model default.
5. Build and start:

   ```sh
   docker compose up -d --build
   ```

6. Open `http://localhost:3000` (or your configured `APP_PORT`). Check the setup guide and use **Test connection** after configuring a model. Add context only if you want it; all documents start empty.

`./start.sh`, `start.cmd` and `start.ps1` wrap the same Compose startup. Stop with `docker compose stop` or the corresponding stop wrapper. This retains named volumes. Recreate the app after changing `.env`:

```sh
docker compose up -d --build app
```

Changing `PW_DB_PASSWORD` after the database volume has been initialized does not change PostgreSQL's stored password; manage credential rotation deliberately. Do not delete volumes as a troubleshooting step.

### Local Ollama mode

Set:

```dotenv
AI_PROVIDER=ollama
OLLAMA_MODEL=
OLLAMA_BASE_URL=http://host.docker.internal:11434
OLLAMA_NUM_CTX=4096
```

Fill `OLLAMA_MODEL` with an actual installed model tag; the blank above is intentional. Choose a context limit your model and machine support. The native adapter uses Ollama's `/api/chat`, schema-constrained JSON and tools. It has bounded requests and does not fall back to a cloud provider. Web research uses the SearXNG service in the standard stack. In this mode embeddings and the optional documents library are unavailable; context and memory can still use lexical retrieval.

The default URL reaches an Ollama service on the Docker host. Docker networking must permit that connection: a service bound only to host loopback may not be reachable on Linux. Configure a private, firewall-restricted interface deliberately; never expose an unauthenticated Ollama port publicly. The native adapter accepts only its approved local HTTP hostnames (`localhost`, `127.0.0.1`, IPv6 loopback, `ollama`, `host.docker.internal`) with no URL credentials or extra path. Other authenticated model servers can use the compatible API mode below. A `localhost` URL inside a container refers to that container, not the host.

## Production host runtime on Linux and macOS

Use Node 22 or newer for the native launcher (the portable CI uses Node 22).
The web app can run on the host while PostgreSQL and search run in Docker. This
also supports a LAN model exposed through a fixed loopback TCP forwarder, without
relaxing the provider's existing HTTP URL checks. Keep `.env` private and configure
the model explicitly; no credentials belong in Git.

If Ollama runs on the same machine, set `OLLAMA_BASE_URL=http://127.0.0.1:11434` in `.env`.
The `host.docker.internal` value from `.env.example` is for the app running in Docker
and usually does not resolve on a Linux host.

```sh
docker compose -f docker-compose.yml -f compose.host.yml up -d db searxng
npm ci --ignore-scripts --no-audit --no-fund
PW_BUILD_CPUS=2 npm run build
npm run start:native
```

The supporting ports are loopback-only: PostgreSQL `5433`, search `8888`, and the
app `3000` (or `APP_PORT`). The native launcher derives the database connection
from `PW_DB_PASSWORD`, applies migrations, and starts production Next on
`127.0.0.1`. Explicit `DATABASE_URL` and `SEARXNG_URL` settings take precedence.
Build limits are opt-in and OS-independent: `PW_BUILD_CPUS=2` bounds a constrained
machine to two build workers; leaving it unset preserves Next's defaults. On macOS, start Docker Desktop before Compose; the native app uses
the same loopback ports and literal private configuration. Existing `npm run start`,
Docker, local Ollama and optional encrypted-vault workflows remain available.

## Other providers

### Generic OpenAI-compatible Chat Completions mode

Use this for a user-selected hosted service or a local server implementing `/chat/completions`:

```dotenv
AI_PROVIDER=remote
REMOTE_BASE_URL=https://llm.example/v1
REMOTE_MODEL=
REMOTE_API_KEY=
```

The URL is illustrative, not a live service. Fill all three fields with your own endpoint, exact advertised model ID and credential. For an unauthenticated local endpoint, use an explicit non-secret placeholder if its API expects a bearer value. Hosted endpoints require HTTPS; HTTP is allowed only for local hostnames. Embedded URL credentials, queries and fragments are rejected. The adapter sends ordinary Chat Completions requests with bounded output and validates JSON locally; tool calling and streaming must be supported by the endpoint. It does not send provider-specific reasoning options or hosted search plugins, so web research for this adapter always goes through the SearXNG service that the standard Compose stack starts (`SEARXNG_URL` defaults to `http://searxng:8080`; no extra setup beyond `docker compose up`). Context and memory retrieval remain lexical; embeddings and the documents library are disabled in this mode.

**Hosted inference transfers your messages, selected context, memory and tool results to that endpoint.** Local storage and optional vault encryption do not prevent the provider or its gateway from processing or retaining requests.

### OpenAI Responses and OpenRouter

`AI_PROVIDER=openai` uses the **Responses API**, not generic Chat Completions. Configure `OPENAI_API_KEY`, `OPENAI_MODEL`, and optionally `OPENAI_BASE_URL`. Structured outputs and Responses reasoning settings must be supported by the endpoint. No model ID is supplied by default. Optional `OPENAI_UTILITY_MODEL` and utility reasoning settings can select a separate model for extraction and summarization.

`AI_PROVIDER=openrouter` uses the OpenRouter adapter. Configure `OPENROUTER_API_KEY` and `OPENROUTER_MODEL`; optionally set `OPENROUTER_UTILITY_MODEL`. This mode sends data to OpenRouter and its selected upstream provider. There is no default free model or cost promise. The standard deployment passes only the fields listed in `docker-compose.yml`; add explicit environment mappings there for advanced adapter options you choose to use (this includes the two `*_UTILITY_MODEL` variables, which are not mapped by default).

These two adapters have provider-specific protocol features. A server that merely advertises OpenAI compatibility should use `remote` unless it supports the required Responses features.

## Optional encrypted local vault

The separate secure stack supports local inference or the explicit hosted overlay below and provides a password-locked vault, session/origin checks, a lock control and inference cleanup. It requires **Linux Docker Engine with `/dev/fuse`**. The container uses gocryptfs, PostgreSQL and privileged FUSE-related capabilities (`SYS_ADMIN`, device access and an unconfined AppArmor profile). This is a security trade-off, not a general-purpose sandbox. It is not the standard Compose deployment and is not claimed to work on every Docker Desktop host.

Set an actual `LOCAL_MODEL` and matching `LOCAL_NUM_CTX` in `.env`. Before the first run, explicitly download your chosen model into the secure stack's dedicated model volume:

```sh
docker compose -f compose.secure.yml --profile setup run --rm --no-deps model-pull
```

This command contacts the model registry. It is never run by `start-secure.sh`. Then start the secure stack:

```sh
./start-secure.sh
```

Open `http://localhost:3010` (or `SECURE_PORT`) and create a strong vault password. The optional `--gpu` flag uses the generic NVIDIA Compose overlay and requires a properly configured NVIDIA Container Toolkit; no GPU or performance profile is presumed. Stop with:

```sh
docker compose -f compose.secure.yml stop
```

The launcher above selects local Ollama. The encrypted hosted overlay below preserves the vault while explicitly opting into external inference; changing `AI_PROVIDER` alone does not switch the secure stack. The secure stack uses its explicit environment configuration (no `.env` file is loaded into its services) and an internal network. Its search service has external connectivity. Web search is on by default in the secure stack too: search queries leave the vault network and reach public search engines through the search container (the queries are reduced to a general public question first, but they are still sent out). To turn it off, set `WEB_SEARCH_ENABLED=false` in the environment before starting the stack, or switch it off in Settings. Embeddings, RAG and folder watching are fixed off in the secure stack.

The `secure_vault` named volume stores ciphertext. The database, context, logs and application data are opened under the private mounted runtime while unlocked. Locking closes the private runtime and unmounts it; it cannot erase previously exported files, downloaded browser content, provider copies or host-level snapshots. Model weights live in a separate non-encrypted volume. Keep backups of ciphertext and verify restoration privately before relying on them. Losing the vault password can make the data unrecoverable.

### Encrypted vault with a compatible hosted API

This preserves the same vault/password/lock mechanism while giving only a dedicated inference relay access to the hosted model. Use a Compose version supporting `!override`. Set `REMOTE_MODEL` in `.env` to your own model ID and `REMOTE_ENV_FILE` to an owner-readable private file (for example `.env.inference`, which is ignored). That file contains only:

```dotenv
REMOTE_BASE_URL=https://llm.example/v1
REMOTE_API_KEY=
```

Replace the illustrative URL and blank key. Secure relay mode requires an authenticated HTTPS endpoint with a base path ending in `/v1`, including vendor prefixes where applicable. Restrict the connection file to its owner and ensure container UID 1000 can read it. Never include it in the image, an export or version control. No `LOCAL_MODEL` is required for hosted mode:

```sh
docker compose -f compose.secure.yml -f compose.secure.api.yml up -d --build
```

The vault remains on the internal `private` network. The relay alone receives the connection secret and joins inference egress; it allows only model discovery and Chat Completions, pins the operator-selected model, rejects redirects and bounds requests/output. Ollama and model downloading are excluded from this launch. Do not combine this overlay with the local or GPU overlay. To stop, use the same two `-f` files with `stop`.

Messages and selected private context still leave the unlocked vault for that provider. The relay restricts destinations and access; it does not anonymize inference content or override provider retention. This mode uses the generic compatible adapter and SearXNG research. It does not enable document embeddings/RAG.

## Troubleshooting

- **AI not configured:** fill the selected provider's model field and required endpoint/credential values, recreate `app`, and test the connection. Blank fields intentionally keep AI unavailable.
- **Web research times out or says it was unavailable:** each research step must finish within `LOCAL_RESEARCH_TIMEOUT_MS` (default 180000, i.e. three minutes; maximum 1800000). A model that needs minutes per turn, as large local models often do, can exceed it; raise it in `.env` and recreate `app`. If the deadline is not the cause, the public search engines behind SearXNG may be throttling or returning off-topic pages (the app discards results it judges irrelevant rather than citing them); try again later or point SearXNG at a search backend you control.
- **Ollama unreachable:** verify the model is installed and the URL is reachable from the app container. A host-loopback listener may need a deliberately restricted network configuration for Docker access.
- **Unsupported model features:** choose a model/server with streaming, tools and JSON support. For Responses compatibility failures, use the Chat Completions adapter when appropriate.
- **Database errors:** inspect container health with `docker compose ps`. Keep the configured password consistent with the existing PostgreSQL volume; do not reset a volume to fix a configuration mistake.
- **Context/output limit:** reduce the request or configure limits supported by your endpoint. No stored hardware profile determines safe limits for you.
- **No knowledge results:** the document library has no interface in this build and is off by default; web research and skills are the supported way to get sourced answers. Check sources, indexing state, embeddings dimensions and Settings rather than expecting a bundled corpus.
- **Secure stack cannot mount:** confirm Linux `/dev/fuse` and the required container permissions. Do not weaken unrelated host security controls to bypass an unexplained failure.
