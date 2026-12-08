# Project Wellbeing

**A local-first, self-hosted web-research advisor with skills. Bring your own model and keep control of your data.**

Project Wellbeing is a single-user advisor for thinking through decisions and everyday life. Its core is simple: for a question, it searches the internet (web research with cited sources) and applies reviewed, general **skills** (short procedures for decisions, work, health questions, relationships, money and checking a claim). It is not a RAG system: the default answer path does not search a document library and does not compute embeddings (context documents and memories you add are matched with plain keyword search). Around that core it offers chat, editable context documents and optional reviewed memories, and an **optional private-documents library** (document retrieval) that is empty and off by default. It ships with no model, no provider, no profile and no content: you choose the model (a local Ollama model or a hosted endpoint), and you supply any context.

It is a personal advisor tool, not medical, mental-health, legal or financial advice or care. Model answers and citations can be wrong. Review important claims and decisions yourself.

## Why Project Wellbeing

- **Web research plus skills by default.** Web research is on by default and, for the Ollama, OpenRouter and compatible-endpoint adapters, runs through the SearXNG service in the standard Compose stack (the OpenAI adapter uses hosted search). Answers cite the sources they used. Turn it off with `WEB_SEARCH_ENABLED=false` for a fully offline install.
- **Local-first.** Everything runs in Docker Compose on your machine: the Next.js app, SearXNG and PostgreSQL. The web port binds to loopback by default. Search queries do leave your machine (see [Provider transfers](#optional-features-and-provider-transfers)).
- **Bring your own model, no default.** Adapters for Ollama, the OpenAI Responses API, OpenRouter and any generic OpenAI-compatible Chat Completions endpoint. No model ID is supplied; until you configure one, AI stays unavailable on purpose.
- **Nothing downloaded or indexed on startup.** The optional documents library and its manifest are empty and off. No models, books or documents are fetched or ingested unless you do it.
- **Your context, your choice.** Twenty context topics start empty. Nothing about any person is built in.
- **Opt-in connection test.** The **Test connection** button sends one small fixed request (no personal data). The test runs only when you click it: nothing is sent to the provider when the setup guide or Settings opens.
- **Optional encrypted vault.** A separate, password-locked Compose stack keeps application data under gocryptfs-encrypted storage at rest while locked (Linux with `/dev/fuse`).
- **Answer link filter, as a heuristic.** Links and images in saved answers are checked against the private text the model saw, to reduce accidental leakage through URLs. It is a heuristic, not data-loss prevention (see below).
- **Explicit disclosure of what leaves your machine.** With a hosted provider, your messages, selected context, memory and tool results are sent to that endpoint. See [Provider transfers](#optional-features-and-provider-transfers).

## Features

- Streaming conversations with cited evidence, saved history, feedback and debugging controls.
- Twenty initially empty context topics; editable Markdown, version history, narrative extraction with review, and profile summaries generated from content you provide.
- Memory review, corrections, rejection and supersession. Automatic memory saving is disabled by default.
- General guidance procedures for decisions, work, habits, health, relationships and money. These describe how to handle a topic; they contain no user's biography, conditions or preferences. Advice preferences begin balanced and can be changed in Settings.
- Web research (on by default) using SearXNG, or the OpenAI/OpenRouter hosted search, with minimized queries, cross-checked sources and citations.
- Dormant, experimental private-documents library code (off by default, `openai` adapter only, no page of the interface uses it in this build; it is reachable only through the API routes under `/api/knowledge`, which answer HTTP 409 with the code `library_disabled` and do no work unless the library is enabled, and it is not part of the supported product) for permitted PDF, EPUB, DOCX, HTML, Markdown and text files, with search, indexing, source inspection and folder watching. It is empty until you add documents, and neither it nor embeddings are used unless you enable them.
- Export, import, backup and reset controls. Exports and ordinary backups contain sensitive readable data; store them privately.
- A standard Docker deployment and a separate optional password-locked encrypted-vault deployment.
- Provider adapters: Ollama (native API), OpenAI Responses, OpenRouter, and generic OpenAI-compatible Chat Completions.
- Hardening defaults in the standard stack: `cap_drop: ALL`, `no-new-privileges`, content logging off, tracing and Next.js telemetry disabled.

There is no microphone/transcription integration. The model-facing tools do not provide a shell or arbitrary filesystem access.

## Architecture

```text
Browser (localhost:3000)
   |
   v
Next.js app (TypeScript) ---- provider adapter ----> Ollama (local)
   |        |                  (you choose one)      OpenAI Responses
   |        |                                        OpenRouter
   |        |                                        OpenAI-compatible endpoint
   |        +--(default: web research)--> SearXNG --> search engines
   |        |   (OpenAI / OpenRouter adapters use their hosted search)
   |        +--(skills/*.md, loaded by the domain router; no index)
   v
PostgreSQL                 app_data / app_knowledge volumes
(context, memory, history; (uploads, exports, backups; optional
 optional document library  documents, off by default)
 and embeddings, off by default)
```

Core answer path: question analysis, then skills for the matching domain plus cited web research. Context documents and memories are used only if you have added them. The document library and embeddings are not touched unless you turn them on.

The optional secure stack replaces this with an nginx ingress, a vault container (gocryptfs over `/dev/fuse`, PostgreSQL, the app) on an internal network, a local Ollama service, and SearXNG. An optional overlay adds a dedicated inference relay for hosted models. See [Optional encrypted local vault](#optional-encrypted-local-vault).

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
machine to two build workers; leaving it unset preserves Next's defaults. Use
`thermal-run --` around resource-intensive commands where the local thermal policy
requires it. On macOS, start Docker Desktop before Compose; the native app uses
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

## Optional features and provider transfers

Web research is on by default; embeddings, the private-documents library (RAG) and folder watching are off by default. The knowledge manifest is empty; no documents are downloaded or ingested on startup. Adding sources, enabling indexing or watcher processing is an explicit choice. With the library off the model is not offered the library tools and no embedding call is made.

- **Web research (default on):** `WEB_SEARCH_ENABLED` defaults to `true` and the standard stack starts SearXNG with `docker compose up -d --build`; Settings has a web search switch. Set `WEB_SEARCH_ENABLED=false` to turn research off. Installations that already saved Settings keep their stored choice. Ollama and compatible mode send queries through SearXNG to third-party search engines. The OpenAI adapter instead uses hosted Responses web search; OpenRouter uses its hosted web/Exa plugin. Those providers can process query/context data under their own policies. Query minimization is heuristic and cannot guarantee anonymity. Research may rely on snippets; full-page reading requires the optional configured reader, which the standard stack does not include. Network and DNS operators can observe traffic. Disable research for topics that must stay offline.
- **Private-documents library (embeddings/RAG), dormant and off by default, with no user interface in this build:** supported only by the `openai` adapter. Set `OPENAI_EMBEDDING_MODEL` to a model that can return **1536 dimensions**, `EMBEDDINGS_ENABLED=true` and `RAG_ENABLED=true`, then enable retrieval in Settings. The database schema is fixed at 1536 dimensions. Embedding your context, messages or documents sends text to the configured embeddings endpoint. Reindex if you change the embedding model. Do not enable this expecting local-only processing unless the configured endpoint actually runs locally.
- **Documents:** upload material you have permission to process. Files and indexes are stored in this installation. `USER_PRIVATE` is an application visibility label, not encryption or a promise of no provider transfer. There are no bundled books or automatic catalog regeneration. The empty manifest can be replaced with your chosen sources in the persistent knowledge directory; see [knowledge instructions](knowledge/README.md).
- **Folder watching:** set `KNOWLEDGE_WATCH=true` only after you decide to automatically index new or changed documents in the configured knowledge source folder. The default Docker setup uses a named knowledge volume, not a bind mount of a host folder.
- **Cost estimates:** token counts and optional estimates are approximate. Configure prices for your selected provider before relying on estimates; none are supplied.

Existing installations may have persisted Settings values. Changing environment defaults does not overwrite user-selected values already stored in the database.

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

## Security and privacy limits

- This is a single-user application, not a multi-tenant service. Standard mode uses a fixed local user identity and needs an authentication layer before any remote access.
- Standard named volumes store readable data. Docker administrators, host administrators and backups may access it. Secure mode protects stored ciphertext while locked; an unlocked runtime, compromised host or modified app can expose plaintext.
- Export/import and reset controls are powerful. Downloaded export ZIPs contain private content and require their own encryption. Review imports and never upload exports to public issues or commits.
- Model output, stored text, document content and web pages are treated as untrusted. Output sanitization, origin checks, SSRF defenses and citation checks reduce risk but do not prove prompt-injection immunity. Clicking links can reveal network metadata; inspect destinations.
- API keys stay in server configuration, and secret stripping covers exports. No filter can guarantee removal of every secret from arbitrary prose. Keep credentials out of conversations and documents.
- No-content logging and disabled tracing reduce routine exposure; runtime logs, failure messages, debugging views and backups can still be sensitive.
- Locking or deleting app data does not revoke or delete provider-side records. Review your provider's terms and retention settings independently.

Do not publish `.env`, data volumes, uploads, exports, backups, logs, source documents or browser test artifacts. `.gitignore` and `.dockerignore` exclude these locations; they are guardrails, not an audit substitute.

### Answer link filter

Link filter (heuristic, not data-loss prevention):

Before an answer is saved, `http(s)` and `mailto:` destinations and image URLs are checked against the private text the model saw (your message, memories, context, your documents).

**What it does**

- Remote images are always removed.
- A link is replaced by its plain label when its destination carries a copied private phrase, email address, phone/ID-like number or credential-like token. Matching happens after Unicode folding, percent/entity decoding and punycode decoding.
- A cited source whose address merely echoes three words of your question (or digits that also appear in your private text) is also shown as plain text rather than a link, as a precaution.
- The browser renders the answer after turning `[K1]` into `[K1](cite:K1)`, so the filter checks that exact string too. After removing links it parses its own output again, as stored and as rendered. If any remote image or private-data destination is still found (for example a link whose neighbouring text assembles a new autolink once a link is replaced by its label), it fails closed.
- An answer with no link, image or definition is returned unchanged unless one of the parser-work caps below trips (the browser would parse it too). It is never rejected only because the private context is too large to scan.

**Failing closed** means all links are removed and the whole answer is shown as plain code. It also happens for oversized or degenerate answers. Before parsing, one linear scan bounds the Markdown parser's work. An answer fails closed when it has:

- more than 60,000 characters or 2,000 lines;
- a bracketed span (link text, image alt text, reference, definition or footnote label) longer than 2,048 characters, or a `[` that stays open for more than 2,048 characters;
- more than 800 `[` or 800 `]`;
- more than 2,500 `*`, `_` or `~`;
- more than 10,000 backslashes;
- more than 1,000 `<`, or more than 300 `<!` / `<?` (comments, declarations);
- more than 1,000 `&`;
- more than 2,000 `|`;
- more than 4,000 backticks;
- more than 1,500 `@`, `www.`, `http` or `://` starts;
- list markers indented more than 48 columns;
- more than 8 quote or list markers chained on one line, or more than 1,500 per answer (a spaced rule such as `- - -` is not counted);
- more than 500 `.`, `+`, `-` or `!` characters inside one unbroken run of address characters;
- more than 500 links, images or definitions;
- about 256 KB of destinations to inspect.

Matching private text against destinations uses a hashed multi-pattern index with a fixed work budget; exceeding the budget also fails closed.

**How the caps were chosen and tested.** The caps were set from timings of the parser on repeated shapes (long dashes, table borders, code, LaTeX and ordinary lists stay below them); lines of dashes or asterisks are not limited. They are not a wall-clock limit: there is no timeout and the parser runs synchronously, so the bound is the caps plus the regression and fuzz tests (`tests/unit/citation-parser-bounds.test.ts`, `tests/unit/citation-fixpoint.test.ts`, which render with the real Markdown component and time both the filter and the renderer), not a proof for every possible input. Renderer timing was measured with `react-dom/server` in Node, not in a browser.

**Known limits**

- It does not catch re-encodings such as base64, homoglyphs, reordered or paraphrased text, or a secret split across several parameters.
- Text streamed before the final answer is not filtered and not size-capped. While streaming, a link is live and the browser parses every update, so a degenerate repeating model output can slow the tab (the final answer is then replaced by the filtered text).
- Text in scripts written without spaces (for example Chinese, Japanese or Thai) is not covered, because phrase matching needs three space-separated words.
- Two-word names are not covered.
- Short labelled secrets (under 5 characters, such as a 4-digit PIN) are not covered.
- A single sensitive word is not covered.

## Status and limits

This is early software (version 0.1.0). Be clear about what has and has not been exercised:

- **Exercised live (synthetic data only):** the `remote` adapter against one OpenAI-compatible endpoint with about a dozen questions across money, habits, sleep, relationships, health-adjacent, crisis, prompt-injection and privacy cases; web research through SearXNG with real citations on some questions; wrong-key, endpoint-down, hanging-model and search-down failure modes; no key or endpoint appeared in logs, responses or the database.
- **Not exercised:** Ollama, OpenAI and OpenRouter against real services, the full Playwright suite (one spec was run), FUSE unlock/lock in the secure vault, GPU inference, and the full secure image build.
- **Web research depends on public search engines.** SearXNG queries Google, Bing, DuckDuckGo, Brave and others from your own IP. They throttle or challenge automated traffic, so some questions end with "research unavailable" and answers can take minutes with a slow model. Searches run at most two at a time to reduce this. A health or mental-health message then gets a fixed reply with emergency and crisis pointers, and a money or legal message gets a plain refusal instead of an unverified answer. Pointing SearXNG at a search backend you control or pay for is the reliable fix.
- **Mostly offline tests.** Tests with fake HTTP servers verify protocol handling, not real model quality. Do not infer that unlisted live providers, GPU inference or browser flows work.
- The secure stack needs Linux Docker Engine with `/dev/fuse` and privileged FUSE-related capabilities; it is not claimed to work on every host.
- Single-user, no application login in standard mode.
- Model answers are not professional advice.

## Development and verification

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

## Troubleshooting

- **AI not configured:** fill the selected provider's model field and required endpoint/credential values, recreate `app`, and test the connection. Blank fields intentionally keep AI unavailable.
- **Web research times out or says it was unavailable:** each research step must finish within `LOCAL_RESEARCH_TIMEOUT_MS` (default 180000, i.e. three minutes; maximum 1800000). A model that needs minutes per turn, as large local models often do, can exceed it; raise it in `.env` and recreate `app`. If the deadline is not the cause, the public search engines behind SearXNG may be throttling or returning off-topic pages (the app discards results it judges irrelevant rather than citing them); try again later or point SearXNG at a search backend you control.
- **Ollama unreachable:** verify the model is installed and the URL is reachable from the app container. A host-loopback listener may need a deliberately restricted network configuration for Docker access.
- **Unsupported model features:** choose a model/server with streaming, tools and JSON support. For Responses compatibility failures, use the Chat Completions adapter when appropriate.
- **Database errors:** inspect container health with `docker compose ps`. Keep the configured password consistent with the existing PostgreSQL volume; do not reset a volume to fix a configuration mistake.
- **Context/output limit:** reduce the request or configure limits supported by your endpoint. No stored hardware profile determines safe limits for you.
- **No knowledge results:** the document library has no interface in this build and is off by default; web research and skills are the supported way to get sourced answers. Check sources, indexing state, embeddings dimensions and Settings rather than expecting a bundled corpus.
- **Secure stack cannot mount:** confirm Linux `/dev/fuse` and the required container permissions. Do not weaken unrelated host security controls to bypass an unexplained failure.

## Contributing

Contributions are welcome: bug reports, documentation fixes, provider-adapter improvements, tests and security hardening.

- Keep changes small and focused, matching existing conventions.
- Add or update tests with the change; for a bug, a failing test first is ideal.
- Run `npm run typecheck`, `npm run test:offline` and `npm run test:public` before proposing a change, and report what you actually ran.
- Use only synthetic data in tests, fixtures and issues. Never post `.env` contents, exports, backups, logs or personal documents.
- Do not post exploit details or anything that exposes someone's data in a public issue. Use GitHub's private vulnerability reporting (the repository's Security tab) for security-sensitive problems.

## License

MIT. See [LICENSE](LICENSE).

## Name and affiliation

Project Wellbeing is an independent open-source project. It is not affiliated with, endorsed by or sponsored by any company or organization that uses a similar name. All trademarks belong to their owners.
