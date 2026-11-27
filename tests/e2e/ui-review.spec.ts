import { expect, test } from "@playwright/test";
import { skipSetupGuide } from "./ui-helpers";

// These specs assume a fresh install (empty checklist, no stale memories): start from a clean personal-data slate.
// (Public knowledge is kept; E2E runs against your live stack, so only run it when you are happy to wipe personal data.)
test.beforeAll(async ({ request }) => {
  const r = await request.post("/api/data/reset", { data: { confirm: "DELETE ALL PERSONAL DATA" } });
  if (!r.ok()) throw new Error(`reset failed: ${r.status()}`);
});

test.beforeEach(async ({ page }) => {
  await skipSetupGuide(page);
});

const candidate = {
  id: "00000000-0000-4000-8000-0000000000c1",
  type: "semantic",
  kind: "FACT",
  domain: "health",
  content: "User was recently told by their doctor that they have high blood pressure.",
  confidence: 0.82,
  importance: 0.7,
  permanence: "long_term",
  status: "candidate",
  userConfirmed: false,
  supersededBy: null,
  sourceConversationId: null,
  expiresAt: null,
  occurredAt: null,
  lastObservedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

test("the sidebar badge and ?tab=candidate lead straight to what needs review", async ({ page }) => {
  await page.route("**/api/system/status", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.inbox = { memoryCandidates: 1, contextCandidates: 0, contextBatchId: null };
    await route.fulfill({ response: res, json: body });
  });
  await page.route("**/api/memories?**", (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({ json: { memories: url.searchParams.get("status") === "candidate" ? [candidate] : [] } });
  });
  await page.goto("/");
  const link = page.getByRole("link", { name: /Memories/ }).first();
  await expect(link).toContainText("1");
  await expect(link.getByText("1 to review")).toBeAttached(); // screen-reader text
  await link.click();
  await expect(page).toHaveURL(/\/memories\?tab=candidate/);
  await expect(page.getByRole("tab", { name: /Needs review/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText(candidate.content)).toBeVisible();
  await expect(page.getByText(/Nothing here is used until you say/)).toBeVisible();
});

test("rejecting is instant but undoable — the server is only told after the undo window", async ({ page }) => {
  let posts = 0;
  await page.route("**/api/memories?**", (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({ json: { memories: url.searchParams.get("status") === "candidate" && posts === 0 ? [candidate] : [] } });
  });
  await page.route(`**/api/memories/${candidate.id}/reject`, (route) => {
    posts++;
    return route.fulfill({ json: { ...candidate, status: "rejected" } });
  });
  await page.goto("/memories?tab=candidate");
  const card = page.getByText(candidate.content);
  await expect(card).toBeVisible();

  // 1) reject → card disappears at once → Undo → card is back and the server heard nothing
  await page.getByRole("button", { name: "Reject" }).click();
  await expect(card).toBeHidden();
  await page.getByRole("status").filter({ hasText: "Rejected" }).getByRole("button", { name: "Undo" }).click();
  await expect(card).toBeVisible();
  await page.waitForTimeout(1500);
  expect(posts).toBe(0);

  // 2) reject and let the window lapse → exactly one call is made
  await page.getByRole("button", { name: "Reject" }).click();
  await expect(card).toBeHidden();
  await expect.poll(() => posts, { timeout: 12_000 }).toBe(1);
});

test("memories that state different numbers for the same thing are flagged as a suggestion, with an undoable fix", async ({ page, request }) => {
  const tag = `zq${Date.now().toString(36)}`; // unique so other memories can't pair with these
  const a = await (await request.post("/api/memories", { data: { content: `User has 5 months of savings ${tag} for the bakery plan.`, kind: "FACT", domain: "finance" } })).json();
  const b = await (await request.post("/api/memories", { data: { content: `User has eight months of savings ${tag} for the bakery plan.`, kind: "FACT", domain: "finance" } })).json();
  const mine = async () => ((await (await request.get(`/api/memories?status=active&q=${tag}`)).json()).memories as Array<{ id: string }>).map((m) => m.id).sort();
  try {
    await page.goto("/memories");
    const section = page.getByRole("region", { name: /These may conflict/ });
    await expect(section).toBeVisible();
    await expect(section).toContainText("a suggestion, not a verdict");
    const mineCard = section.locator("div.rounded-xl").filter({ hasText: tag });
    await expect(mineCard).toContainText("5");
    // keep one → the OTHER is disabled, but only after the undo window
    await mineCard.getByRole("button", { name: "Keep this one" }).first().click();
    const toast = page.getByRole("status").filter({ hasText: "Memory disabled" });
    await expect(toast).toBeVisible();
    await toast.getByRole("button", { name: "Undo" }).click();
    await page.waitForTimeout(1200);
    expect(await mine()).toEqual([a.id, b.id].sort()); // undone → both still active
    // now do it for real
    await page.reload();
    await mineCard.getByRole("button", { name: "Keep this one" }).first().click();
    await expect.poll(async () => (await mine()).length, { timeout: 12_000 }).toBe(1);
  } finally {
    await request.delete(`/api/memories/${a.id}`);
    await request.delete(`/api/memories/${b.id}`);
  }
});
