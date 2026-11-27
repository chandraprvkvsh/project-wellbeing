import { expect, test } from "@playwright/test";
import { answerText, chat, pollUntil } from "./helpers";

// These tests run against the REAL running stack (docker compose up) with the real OpenAI API.
const RUN = Date.now().toString(36);

test.describe.configure({ mode: "serial" });

test("startup: health, DB, pgvector, migrations, UI loads", async ({ page, request }) => {
  const h = await (await request.get("/api/health")).json();
  expect(h).toMatchObject({ status: "ok", db: true, pgvector: true, openaiConfigured: true });
  expect(h.migrations).toBeGreaterThanOrEqual(2);
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Your message" })).toBeVisible();
  await expect(page.getByText(/PROJECT WELLBEING/i).first()).toBeVisible();
});

test("API keys are never exposed to the browser", async ({ page, request }) => {
  const html = await (await request.get("/")).text();
  expect(html).not.toMatch(/(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{20,}/);
  const settings = JSON.stringify(await (await request.get("/api/settings")).json());
  expect(settings).not.toMatch(/sk-|api_?key/i);
  // also scan every JS chunk the page loads
  const bodies: string[] = [];
  page.on("response", async (r) => {
    if (r.url().includes("/_next/static") && r.url().endsWith(".js")) bodies.push(await r.text().catch(() => ""));
  });
  await page.goto("/settings");
  await page.waitForLoadState("networkidle");
  // key VALUES and server-side reads must never reach the browser (naming the variable in setup help text is fine)
  expect(bodies.join("\n")).not.toMatch(/(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{20,}|process\.env\.OPENAI_API_KEY/);
});

let conversationId = "";
test("chat: send via UI, stream, persist, reload, resume", async ({ page }) => {
  await page.goto("/");
  const box = page.getByRole("textbox", { name: "Your message" });
  await box.fill(`Reply in one short sentence: what is one benefit of a morning walk? (run ${RUN})`);
  await box.press("Enter");
  const reply = page.getByTestId("assistant-message").first();
  await expect(reply).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("button", { name: "Stop generating" })).toBeHidden({ timeout: 120_000 });
  await expect(reply).not.toHaveText("", { timeout: 10_000 });
  await page.waitForURL(/\/c\/[0-9a-f-]{36}/, { timeout: 30_000 });
  conversationId = page.url().split("/c/")[1].split(/[?#]/)[0];
  const textBefore = (await reply.innerText()).trim();
  await page.reload();
  await expect(page.getByTestId("assistant-message").first()).toContainText(textBefore.slice(0, 25), { timeout: 30_000 });
  // follow-up in the same conversation
  await page.getByRole("textbox", { name: "Your message" }).fill("Thanks. Now give one benefit of an evening walk.");
  await page.getByRole("textbox", { name: "Your message" }).press("Enter");
  await expect(page.getByTestId("assistant-message")).toHaveCount(2, { timeout: 120_000 });
});

test("chat history: conversation listed, searchable, renameable, starrable, deletable (API)", async ({ request }) => {
  const list = await (await request.get("/api/conversations")).json();
  expect(list.conversations.some((c: { id: string }) => c.id === conversationId)).toBe(true);
  const renamed = await (await request.patch(`/api/conversations/${conversationId}`, { data: { title: `Walks ${RUN}`, starred: true } })).json();
  expect(renamed).toMatchObject({ title: `Walks ${RUN}`, starred: true });
  const found = await (await request.get(`/api/conversations?q=${encodeURIComponent("Walks " + RUN)}`)).json();
  expect(found.conversations.length).toBeGreaterThan(0);
  const detail = await (await request.get(`/api/conversations/${conversationId}`)).json();
  expect(detail.messages.filter((m: { role: string }) => m.role === "assistant").length).toBe(2);
  const tmp = await (await request.post("/api/conversations", { data: { title: "to delete" } })).json();
  expect((await request.delete(`/api/conversations/${tmp.id}`)).status()).toBe(204);
});

test("life context: create, edit, version, retrieve", async ({ request }) => {
  const before = await (await request.get("/api/context/career")).json();
  const content = `# Career\n\nI am a primary-school teacher (marker ${RUN}). My goal is to open a small bakery within three years. I have about six months of expenses saved.\n`;
  const saved = await (await request.put("/api/context/career", { data: { content, changeSummary: "e2e" } })).json();
  expect(saved.version).toBeGreaterThan(before.doc.version);
  const edited = await (await request.put("/api/context/career", { data: { content: content + "\nI prefer roles with strong mentorship.\n" } })).json();
  expect(edited.version).toBe(saved.version + 1);
  const vs = await (await request.get("/api/context/career")).json();
  expect(vs.versions.length).toBeGreaterThanOrEqual(2);
  const diff = await (await request.get(`/api/context/career/diff?from=${saved.version}&to=${edited.version}`)).json();
  expect(diff.parts.some((p: { added?: boolean }) => p.added)).toBe(true);
  const restored = await (await request.post("/api/context/career/restore", { data: { version: saved.version } })).json();
  expect(restored.version).toBe(edited.version + 1);
  expect(restored.content).toContain("small bakery");
});

test("personal context is used for related questions and NOT for unrelated ones", async ({ request }) => {
  const career = await chat(request, { message: "I'm considering whether to leave my job to open a bakery. What should I weigh?" });
  const careerEv = career.find((e) => e.type === "evidence");
  expect(careerEv && careerEv.type === "evidence" && careerEv.items.some((i) => i.type === "PERSONAL_CONTEXT")).toBe(true);
  const txt = answerText(career).toLowerCase();
  expect(txt).toMatch(/savings|six months|small bakery|bakery|teacher|primary-school/);

  const generic = await chat(request, { message: "What is the capital of France?" });
  const gEv = generic.find((e) => e.type === "evidence");
  const personal = gEv && gEv.type === "evidence" ? gEv.items.filter((i) => ["PERSONAL_CONTEXT", "MEMORY"].includes(i.type) && i.source.contextSlug !== "preferences") : [];
  expect(personal).toHaveLength(0);
  expect(answerText(generic)).toMatch(/Paris/);
});

test("memory: create, retrieve, supersede", async ({ request }) => {
  const m = await (await request.post("/api/memories", { data: { content: `I live in Lisbon (e2e ${RUN}).`, kind: "FACT", domain: "identity" } })).json();
  expect(m.status).toBe("active");
  const sup = await (await request.post(`/api/memories/${m.id}/supersede`, { data: { content: `I now live in Berlin (e2e ${RUN}).` } })).json();
  expect(sup.old.status).toBe("superseded");
  expect(sup.old.supersededBy).toBe(sup.new.id);
  const active = await (await request.get(`/api/memories?q=${encodeURIComponent(RUN)}`)).json();
  const contents = active.memories.map((x: { content: string }) => x.content).join("|");
  expect(contents).toContain("Berlin");
  expect(contents).not.toContain("Lisbon");
  const events = await (await request.get(`/api/memories/${m.id}/events`)).json();
  expect(events.events.length).toBeGreaterThan(0);
});

test("correction in chat supersedes the old memory", async ({ request }) => {
  const a = await chat(request, { message: `Remember that my favourite hobby is pottery. (e2e ${RUN})` });
  expect(a.some((e) => e.type === "done")).toBe(true);
  const b = await chat(request, { message: `That's no longer true — my favourite hobby is now rock climbing, not pottery. (e2e ${RUN})` });
  expect(b.some((e) => e.type === "done")).toBe(true);
  const all = await (await request.get("/api/memories?status=all&q=hobby")).json();
  const active = all.memories.filter((x: { status: string; content: string }) => x.status === "active" && /hobby/i.test(x.content));
  expect(active.map((x: { content: string }) => x.content).join("|")).not.toMatch(/pottery/i);
});

test("RAG: upload → ingest → chunks+embeddings → hybrid search → cited answer", async ({ request }) => {
  const secretFact = `The Zorblax Protocol ${RUN} requires a team to hold a retrospective every nine days and to rename the backlog after a fruit.`;
  const doc = `# Field Notes on the Zorblax Protocol\n\n## Overview\n\n${secretFact}\n\n## History\n\nThe protocol was invented by a fictional team of lighthouse keepers to reduce burnout.\n`;
  const up = await request.post("/api/knowledge/upload", { multipart: { file: { name: `zorblax-${RUN}.md`, mimeType: "text/markdown", buffer: Buffer.from(doc) }, category: "notes" } });
  expect(up.ok(), await up.text()).toBe(true);
  const { source } = await up.json();
  expect(source.visibility).toBe("USER_PRIVATE");
  try {
    const done = await pollUntil(async () => {
      const d = await (await request.get(`/api/knowledge/sources/${source.id}`)).json();
      return d.source.ingestionStatus === "ingested" ? d : d.source.ingestionStatus === "failed" ? Promise.reject(new Error(d.source.lastError)) : null;
    });
    expect(done.source.chunkCount).toBeGreaterThan(0);
    expect(done.source.embeddedChunkCount).toBe(done.source.chunkCount);
    const search = await (await request.get(`/api/knowledge/search?q=${encodeURIComponent(`how often does the Zorblax Protocol ${RUN} hold a retrospective`)}`)).json();
    const top = search.hits[0];
    expect(top.sourceId).toBe(source.id);
    expect(top.lexicalScore !== null || top.vectorScore !== null).toBe(true);
    const events = await chat(request, { message: `According to my uploaded field notes, how often does the Zorblax Protocol ${RUN} require a retrospective?` });
    const ev = events.find((e) => e.type === "evidence");
    expect(ev && ev.type === "evidence" && ev.items.some((i) => i.type === "USER_DOCUMENT" && i.source.sourceId === source.id)).toBe(true);
    const text = answerText(events);
    expect(text).toMatch(/nine|9/i);
    expect(text).toMatch(/\[U\d+\]/);
    const chunk = await (await request.get(`/api/knowledge/chunks/${top.chunkId}`)).json();
    expect(chunk.content).toContain("Zorblax");
  } finally {
    // always clean up, even when an assertion above fails (a leftover near-duplicate would outrank the next run's upload)
    await request.delete(`/api/knowledge/sources/${source.id}?hard=true`);
  }
});


test("RAG over an explicitly uploaded synthetic public source produces valid citations", async ({ request }) => {
  const doc = `# Synthetic Survey ${RUN}\n\nThe invented Marigold survey ${RUN} visits station seven every twelve days. The team records its observations in a blue notebook and checks each sample before publishing results. `.repeat(12);
  const up = await request.post("/api/knowledge/upload", { multipart: { file: { name: `survey-${RUN}.md`, mimeType: "text/markdown", buffer: Buffer.from(doc) }, visibility: "PUBLIC", category: "notes" } });
  expect(up.ok(), await up.text()).toBe(true);
  const { source } = await up.json();
  try {
    await pollUntil(async () => (await (await request.get(`/api/knowledge/sources/${source.id}`)).json()).source.ingestionStatus === "ingested" || null);
    const events = await chat(request, { message: `According to the Marigold survey ${RUN}, how often does the team visit station seven?`, overrides: { webSearch: false } });
    const ev = events.find(e => e.type === "evidence");
    const labels = new Set(ev && ev.type === "evidence" ? ev.items.map(item => item.label) : []);
    const cited = [...answerText(events).matchAll(/\[(K\d+)\]/g)].map(m => m[1]);
    expect(cited.length).toBeGreaterThan(0);
    for (const label of cited) expect(labels.has(label)).toBe(true);
  } finally { await request.delete(`/api/knowledge/sources/${source.id}?hard=true`); }
});

test("web search: tool executes and sources appear", async ({ request }) => {
  const events = await chat(request, { message: "Search the web: what is the latest stable version of Node.js right now? One sentence.", overrides: { webSearch: true } });
  const web = events.filter((e) => e.type === "web_source");
  expect(web.length).toBeGreaterThan(0);
  const done = events.find((e) => e.type === "done");
  expect(done && done.type === "done" && (done.message.metadata.webSources?.length ?? 0)).toBeGreaterThan(0);
});

test("graceful: invalid input is rejected cleanly", async ({ request }) => {
  expect((await request.post("/api/chat", { data: {} })).status()).toBe(422);
  expect([400, 404]).toContain((await request.get("/api/conversations/not-a-uuid")).status());
  expect((await request.put("/api/context/not-a-slug", { data: { content: "x" } })).status()).toBeGreaterThanOrEqual(400);
});

test("export: succeeds and excludes secrets; import is idempotent", async ({ request }) => {
  const res = await request.get("/api/export");
  expect(res.ok()).toBe(true);
  expect(res.headers()["content-type"]).toContain("zip");
  const buf = await res.body();
  expect(buf.subarray(0, 2).toString()).toBe("PK");
  expect(buf.includes(Buffer.from("sk-proj-"))).toBe(false);
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files);
  for (const dir of ["conversations/", "context/", "memories/", "settings/", "knowledge-manifest/", "metadata/"]) {
    expect(names.some((n) => n.startsWith(dir)), `missing ${dir}`).toBe(true);
  }
  const imp = async () => (await request.post("/api/import", { multipart: { file: { name: "x.zip", mimeType: "application/zip", buffer: buf } }, timeout: 180_000 })).json();
  await imp();
  const c1 = (await (await request.get("/api/data/stats")).json());
  await imp();
  const c2 = (await (await request.get("/api/data/stats")).json());
  expect(c2.conversations).toBe(c1.conversations);
  expect(c2.memories).toBe(c1.memories);
});

test("UI pages render: context, build-context, knowledge, memories, settings", async ({ page }) => {
  for (const [path, text] of [["/context", /Life Context/i], ["/context/build", /Tell me about yourself/i], ["/knowledge", /Guidance and web research/i], ["/memories", /Memories/i], ["/settings", /Settings/i]] as const) {
    await page.goto(path);
    await expect(page.getByText(text).first()).toBeVisible({ timeout: 20_000 });
  }
});
