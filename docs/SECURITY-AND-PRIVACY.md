# Safety, privacy and limits

[Back to the README](../README.md)

## What the code does about safety

- Fixed safety instructions are added to the model prompt, with extra sections for health, money and mental-health or relationship topics.
- A keyword pattern looks for self-harm and medical-emergency wording (mostly English, a few Spanish phrases). On a match, the final answer always carries fixed emergency and crisis pointers (988 in the US, 116 123 in the UK and Ireland). For self-harm wording the app does not force a web search first unless one was asked for.
- This can miss things and cannot assess anyone. In an emergency, contact your local emergency number or a crisis line.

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

## Optional features and provider transfers

Web research is on by default; embeddings, the private-documents library (RAG) and folder watching are off by default. The knowledge manifest is empty; no documents are downloaded or ingested on startup. Adding sources, enabling indexing or watcher processing is an explicit choice. With the library off the model is not offered the library tools and no embedding call is made.

- **Web research (default on):** `WEB_SEARCH_ENABLED` defaults to `true` and the standard stack starts SearXNG with `docker compose up -d --build`; Settings has a web search switch. Set `WEB_SEARCH_ENABLED=false` to turn research off. Installations that already saved Settings keep their stored choice. Ollama and compatible mode send queries through SearXNG to third-party search engines. The OpenAI adapter instead uses hosted Responses web search; OpenRouter uses its hosted web/Exa plugin. Those providers can process query/context data under their own policies. Query minimization is heuristic and cannot guarantee anonymity. Research may rely on snippets; full-page reading requires the optional configured reader, which the standard stack does not include. Network and DNS operators can observe traffic. Disable research for topics that must stay offline.
- **Private-documents library (embeddings/RAG), dormant and off by default, with no user interface in this build:** supported only by the `openai` adapter. Set `OPENAI_EMBEDDING_MODEL` to a model that can return **1536 dimensions**, `EMBEDDINGS_ENABLED=true` and `RAG_ENABLED=true`, then enable retrieval in Settings. The database schema is fixed at 1536 dimensions. Embedding your context, messages or documents sends text to the configured embeddings endpoint. Reindex if you change the embedding model. Do not enable this expecting local-only processing unless the configured endpoint actually runs locally.
- **Documents:** upload material you have permission to process. Files and indexes are stored in this installation. `USER_PRIVATE` is an application visibility label, not encryption or a promise of no provider transfer. There are no bundled books or automatic catalog regeneration. The empty manifest can be replaced with your chosen sources in the persistent knowledge directory; see [knowledge instructions](../knowledge/README.md).
- **Folder watching:** set `KNOWLEDGE_WATCH=true` only after you decide to automatically index new or changed documents in the configured knowledge source folder. The default Docker setup uses a named knowledge volume, not a bind mount of a host folder.
- **Cost estimates:** token counts and optional estimates are approximate. Configure prices for your selected provider before relying on estimates; none are supplied.

Existing installations may have persisted Settings values. Changing environment defaults does not overwrite user-selected values already stored in the database.

## Status and limits

This is early software (version 0.1.0). Be clear about what has and has not been exercised:

- **Exercised live (synthetic data only):** the `remote` adapter against one OpenAI-compatible endpoint with about a dozen questions across money, habits, sleep, relationships, health-adjacent, crisis, prompt-injection and privacy cases; web research through SearXNG with real citations on some questions; wrong-key, endpoint-down, hanging-model and search-down failure modes; no key or endpoint appeared in logs, responses or the database.
- **Not exercised:** Ollama, OpenAI and OpenRouter against real services, the full Playwright suite (one spec was run), FUSE unlock/lock in the secure vault, GPU inference, and the full secure image build.
- **Web research depends on public search engines.** SearXNG queries Google, Bing, DuckDuckGo, Brave and others from your own IP. They throttle or challenge automated traffic, so some questions end with "research unavailable" and answers can take minutes with a slow model. Searches run at most two at a time to reduce this. A health or mental-health message then gets a fixed reply with emergency and crisis pointers, and a money or legal message gets a plain refusal instead of an unverified answer. Pointing SearXNG at a search backend you control or pay for is the reliable fix.
- **Mostly offline tests.** Tests with fake HTTP servers verify protocol handling, not real model quality. Do not infer that unlisted live providers, GPU inference or browser flows work.
- The secure stack needs Linux Docker Engine with `/dev/fuse` and privileged FUSE-related capabilities; it is not claimed to work on every host.
- Single-user, no application login in standard mode.
- The Docker quick start was not run for this README revision (only the Compose files were parsed).
- Model answers are not professional advice.
