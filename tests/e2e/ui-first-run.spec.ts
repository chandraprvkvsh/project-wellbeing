import { expect, test } from "@playwright/test";
import type { SystemStatusDTO } from "../../src/shared/api";

test.describe.configure({ mode: "serial" });

// leave the app in the "setup done" state other specs expect
test.afterAll(async ({ request }) => {
  await request.post("/api/system/setup", { data: { completed: true } });
});

// These specs assume a fresh install (empty checklist, no stale memories): start from a clean personal-data slate.
// (Public knowledge is kept; E2E runs against your live stack, so only run it when you are happy to wipe personal data.)
test.beforeAll(async ({ request }) => {
  const r = await request.post("/api/data/reset", { data: { confirm: "DELETE ALL PERSONAL DATA" } });
  if (!r.ok()) throw new Error(`reset failed: ${r.status()}`);
});

test.beforeEach(async ({ page, request }) => {
  await request.post("/api/system/setup", { data: { completed: false } });
  // a fresh browser: nothing remembered about the guide
  await page.addInitScript(() => {
    try {
      if (!sessionStorage.getItem("__pw_e2e_seeded")) {
        sessionStorage.setItem("__pw_e2e_seeded", "1");
        for (const k of ["pw.setup.dismissed", "pw.setup.step", "pw.checklist.hidden"]) localStorage.removeItem(k);
      }
    } catch {
      /* ignore */
    }
  });
});

test("the welcome guide opens by itself on first run and tests the key only on request", async ({ page }) => {
  await page.goto("/");
  const dlg = page.getByRole("dialog", { name: "Welcome to Project Wellbeing" });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByText("First, a quick check")).toBeVisible();
  await expect(dlg.getByText("Private database")).toBeVisible();
  // nothing is sent to the provider until the user asks for the test
  await expect(dlg.getByText(/Connected\./)).toHaveCount(0);
  await dlg.getByRole("button", { name: "Test connection" }).click();
  await expect(dlg.getByText(/Connected\./)).toBeVisible({ timeout: 30_000 });
  // focus lands on the dialog (not an arbitrary button) and stays inside it
  await page.keyboard.press("Tab");
  expect(await dlg.evaluate((el) => el.contains(document.activeElement))).toBe(true);
});

test("a failing connection test explains what to do in plain language", async ({ page }) => {
  await page.route("**/api/system/test-openai", (route) =>
    route.fulfill({ json: { ok: false, model: "gpt-x", latencyMs: null, reason: "invalid_key", message: "OpenAI rejected the API key. Check OPENAI_API_KEY in your .env file for typos or extra spaces, then restart the app." } }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByText(/OpenAI rejected the API key/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Test again" })).toBeVisible();
});

test("walk through all four steps, finish, and it never reopens by itself", async ({ page, request }) => {
  await page.route("**/api/system/test-openai", (route) => route.fulfill({ json: { ok: true, model: "m", latencyMs: 5, reason: "ok", message: "Connected. m answered in 5 ms." } }));
  await page.goto("/");
  const dlg = page.getByRole("dialog", { name: "Welcome to Project Wellbeing" });
  await dlg.getByRole("button", { name: /Looks good/ }).click();
  await expect(dlg.getByText("Tell me about yourself").first()).toBeVisible();
  await dlg.getByRole("button", { name: "Next" }).click();
  await expect(dlg.getByRole("heading", { name: "Guidance skills and web research" })).toBeVisible();
  await dlg.getByRole("button", { name: "Next" }).click();
  await expect(dlg.getByRole("heading", { name: "Try asking something" })).toBeVisible();
  await dlg.getByRole("button", { name: /Finish setup/ }).click();
  await expect(dlg).toBeHidden();
  const status = (await (await request.get("/api/system/status")).json()) as SystemStatusDTO;
  expect(status.setup.completed).toBe(true);
  await page.reload();
  await expect(page.getByTestId("home-screen")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Welcome to Project Wellbeing" })).toHaveCount(0);
});

test("“Not now” hides it, the checklist keeps guiding, and Settings reopens the guide", async ({ page }) => {
  await page.goto("/");
  const dlg = page.getByRole("dialog", { name: "Welcome to Project Wellbeing" });
  await expect(dlg).toBeVisible();
  await dlg.getByRole("button", { name: "Not now" }).click();
  await expect(dlg).toBeHidden();
  await page.reload();
  await expect(page.getByTestId("home-screen")).toBeVisible();
  await expect(dlg).toHaveCount(0); // dismissed → no nagging
  await expect(page.getByRole("heading", { name: /Getting started/ })).toBeVisible();
  await page.goto("/settings");
  await page.getByRole("button", { name: "Open guide" }).click();
  await expect(page.getByRole("dialog", { name: "Welcome to Project Wellbeing" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Welcome to Project Wellbeing" })).toHaveCount(0);
});

test("home suggestions and checklist reflect what the app actually knows", async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem("pw.setup.dismissed", "1"));
  const status = (await (await request.get("/api/system/status")).json()) as SystemStatusDTO;
  await page.goto("/");
  await expect(page.getByTestId("home-screen")).toBeVisible();
  const suggestions = page.getByLabel("Suggestions");
  if (status.context.docsWithContent === 0) {
    await expect(suggestions.getByRole("link", { name: /Build your life context/ })).toBeVisible();
    await expect(page.getByText("not built yet")).toBeVisible();
  } else {
    await expect(suggestions.getByRole("button", { name: "What should I focus on this week?" })).toBeVisible();
  }
  if (status.openai.configured) await expect(page.getByLabel("Sources in use")).toContainText("Your context");
});
