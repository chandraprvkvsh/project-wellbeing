import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, query } from "@/server/db";
import { resetPersonalData } from "../helpers/reset";
import * as contextList from "@/app/api/context/route";
import * as contextDoc from "@/app/api/context/[slug]/route";
import * as versionsList from "@/app/api/context/[slug]/versions/route";
import * as versionOne from "@/app/api/context/[slug]/versions/[version]/route";
import * as restore from "@/app/api/context/[slug]/restore/route";
import * as diff from "@/app/api/context/[slug]/diff/route";
import * as candidatesList from "@/app/api/context/candidates/route";
import * as candidateOne from "@/app/api/context/candidates/[id]/route";
import * as candidatesCommit from "@/app/api/context/candidates/commit/route";
import * as profile from "@/app/api/context/profile/route";
import * as advice from "@/app/api/preferences/advice/route";
import * as memories from "@/app/api/memories/route";
import * as memoryOne from "@/app/api/memories/[id]/route";
import * as memorySupersede from "@/app/api/memories/[id]/supersede/route";
import * as memoryConfirm from "@/app/api/memories/[id]/confirm/route";
import * as memoryEvents from "@/app/api/memories/[id]/events/route";
import * as memoryReindex from "@/app/api/memories/reindex/route";

const url = (p: string) => `http://localhost:3000${p}`;
const req = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(url(p), { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
const ctx = <P extends Record<string, string>>(p: P) => ({ params: Promise.resolve(p) });
const json = async (r: Response) => ({ status: r.status, body: r.status === 204 ? null : await r.json() });

beforeAll(resetPersonalData);
afterAll(() => closePool());

describe("context routes", () => {
  it("GET /api/context lists 20 docs", async () => {
    const r = await json(await contextList.GET(req("GET", "/api/context")));
    expect(r.status).toBe(200);
    expect(r.body.docs).toHaveLength(20);
    expect(r.body.docs[0]).toMatchObject({ slug: "about-me", version: 1 });
  });
  it("PUT/GET a doc, versions, diff, restore", async () => {
    const put = await json(await contextDoc.PUT(req("PUT", "/api/context/goals", { content: "# Goals\n\n- Run a marathon\n", changeSummary: "add goal" }), ctx({ slug: "goals" })));
    expect(put.status).toBe(200);
    expect(put.body.version).toBe(2);
    await contextDoc.PUT(req("PUT", "/api/context/goals", { content: "# Goals\n\n- Run a marathon\n- Learn Spanish\n" }), ctx({ slug: "goals" }));
    const get = await json(await contextDoc.GET(req("GET", "/api/context/goals"), ctx({ slug: "goals" })));
    expect(get.body.doc.version).toBe(3);
    expect(get.body.versions).toHaveLength(3);
    expect((await json(await versionsList.GET(req("GET", "/x"), ctx({ slug: "goals" })))).body.versions).toHaveLength(3);
    const v1 = await json(await versionOne.GET(req("GET", "/x"), ctx({ slug: "goals", version: "2" })));
    expect(v1.body.content).toContain("marathon");
    const d = await json(await diff.GET(req("GET", "/api/context/goals/diff?from=2&to=3"), ctx({ slug: "goals" })));
    expect(d.body.parts.some((p: { added?: boolean; value: string }) => p.added && p.value.includes("Spanish"))).toBe(true);
    const rs = await json(await restore.POST(req("POST", "/x", { version: 2 }), ctx({ slug: "goals" })));
    expect(rs.body.version).toBe(4);
    expect(rs.body.content).not.toContain("Spanish");
  });
  it("validates: unknown slug 404, bad body 422, bad version 400, cross-origin write 403", async () => {
    expect((await json(await contextDoc.GET(req("GET", "/x"), ctx({ slug: "nope" })))).status).toBe(404);
    expect((await json(await contextDoc.PUT(req("PUT", "/x", { wrong: 1 }), ctx({ slug: "goals" })))).status).toBe(422);
    expect((await json(await versionOne.GET(req("GET", "/x"), ctx({ slug: "goals", version: "abc" })))).status).toBe(400);
    expect((await json(await versionOne.GET(req("GET", "/x"), ctx({ slug: "goals", version: "99" })))).status).toBe(404);
    const evil = await json(await contextDoc.PUT(req("PUT", "/x", { content: "x" }, { origin: "https://evil.example", host: "localhost:3000" }), ctx({ slug: "goals" })));
    expect(evil.status).toBe(403);
  });
  it("candidates review flow + profile empty state", async () => {
    const batch = randomUUID();
    await query(`INSERT INTO context_candidates (batch_id, category, statement, kind, confidence, permanence) VALUES ($1,'health','User sleeps badly during release crunches.','FACT',0.8,'medium_term'), ($1,'health','User may be prone to burnout.','HYPOTHESIS',0.4,'medium_term')`, [batch]);
    const list = await json(await candidatesList.GET(req("GET", `/api/context/candidates?batchId=${batch}`)));
    expect(list.body.candidates).toHaveLength(2);
    const [a, b] = list.body.candidates;
    const ok = await json(await candidateOne.PATCH(req("PATCH", "/x", { status: "approved" }), ctx({ id: a.id })));
    expect(ok.body.status).toBe("approved");
    await candidateOne.PATCH(req("PATCH", "/x", { status: "rejected" }), ctx({ id: b.id }));
    const commit = await json(await candidatesCommit.POST(req("POST", "/x", { batchId: batch })));
    expect(commit.body).toMatchObject({ committed: 1, memories: 1 });
    expect(commit.body.docs[0].slug).toBe("health");
    const prof = await json(await profile.GET(req("GET", "/x")));
    expect(prof.body).toEqual({ profile: null });
  });
  it("advice preferences GET/PUT", async () => {
    expect((await json(await advice.GET(req("GET", "/x")))).body.length).toBe("balanced");
    const put = await json(await advice.PUT(req("PUT", "/x", { length: "concise", horizon: "long_term" })));
    expect(put.body).toMatchObject({ length: "concise", horizon: "long_term" });
    expect((await json(await advice.PUT(req("PUT", "/x", { length: "enormous" })))).status).toBe(422);
  });
});

describe("memory routes", () => {
  it("POST → PATCH → supersede → events → confirm/DELETE", async () => {
    const created = await json(await memories.POST(req("POST", "/api/memories", { content: "User lives in Leeds.", kind: "FACT", importance: 0.7 })));
    expect(created.status).toBe(200);
    const id = created.body.id as string;
    const patched = await json(await memoryOne.PATCH(req("PATCH", "/x", { importance: 0.9, status: "disabled" }), ctx({ id })));
    expect(patched.body).toMatchObject({ importance: 0.9, status: "disabled" });
    await memoryOne.PATCH(req("PATCH", "/x", { status: "active" }), ctx({ id }));
    const sup = await json(await memorySupersede.POST(req("POST", "/x", { content: "User moved to Shelbyville." }), ctx({ id })));
    expect(sup.body.old.status).toBe("superseded");
    expect(sup.body.new.content).toContain("Shelbyville");
    const list = await json(await memories.GET(req("GET", "/api/memories?q=Shelbyville")));
    expect(list.body.memories).toHaveLength(1);
    const ev = await json(await memoryEvents.GET(req("GET", "/x"), ctx({ id })));
    expect(ev.body.events.map((e: { eventType: string }) => e.eventType)).toContain("superseded");
    const cand = await json(await memories.POST(req("POST", "/x", { content: "User enjoys pottery." })));
    expect((await json(await memoryConfirm.POST(req("POST", "/x"), ctx({ id: cand.body.id })))).body.userConfirmed).toBe(true);
    expect((await json(await memoryOne.DELETE(req("DELETE", "/x"), ctx({ id: cand.body.id })))).status).toBe(204);
    expect((await json(await memoryEvents.GET(req("GET", "/x"), ctx({ id: cand.body.id })))).status).toBe(404);
    expect((await json(await memoryOne.PATCH(req("PATCH", "/x", { importance: 5 }), ctx({ id })))).status).toBe(422);
    expect((await json(await memoryOne.PATCH(req("PATCH", "/x", {}), ctx({ id: "not-a-uuid" })))).status).toBe(422);
  });
  it("POST /api/memories/reindex", async () => {
    const r = await json(await memoryReindex.POST(req("POST", "/x")));
    expect(r.body).toHaveProperty("reindexed");
  });
});
