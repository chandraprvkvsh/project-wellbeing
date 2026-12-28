# Features and architecture

[Back to the README](../README.md)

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

The optional secure stack replaces this with an nginx ingress, a vault container (gocryptfs over `/dev/fuse`, PostgreSQL, the app) on an internal network, a local Ollama service, and SearXNG. An optional overlay adds a dedicated inference relay for hosted models. See [Optional encrypted local vault](SETUP.md#optional-encrypted-local-vault).

## Where the code lives

| Path | What is in it |
| --- | --- |
| `src/app/` | pages and API routes (`src/app/api/`) |
| `src/components/, src/lib/` | browser interface |
| `src/server/` | orchestrator, model adapters, research, memory, database |
| `src/shared/` | types shared by browser and server |
| `skills/` | guidance procedures |
| `prompts/` | text given to the model |
| `migrations/` | database schema |
| `scripts/` | setup, backup, export, native launcher |
| `docker/, compose*.yml` | container setup, including the encrypted vault |
| `knowledge/` | optional documents library (empty) |
| `tests/` | unit, integration, security and browser tests |
