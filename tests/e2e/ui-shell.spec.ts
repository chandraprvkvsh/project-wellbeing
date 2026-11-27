import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { skipSetupGuide } from "./ui-helpers";

test.beforeEach(async ({ page }) => {
  await skipSetupGuide(page);
});

test.describe("settings", () => {
  test("sections are reachable from a sticky nav and the page is searchable", async ({ page }) => {
    await page.goto("/settings");
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await nav.getByRole("link", { name: "Privacy & data" }).click();
    await expect(page).toHaveURL(/#privacy$/);
    await expect(page.getByRole("heading", { name: "Privacy & data" })).toBeInViewport();
    await expect(page.getByTestId("privacy-card")).toContainText("Hosted inference sends messages and selected context");
    await expect(page.getByTestId("privacy-card")).toContainText("Microphone input is unavailable");

    await page.getByRole("searchbox", { name: "Search settings" }).fill("research depth");
    await expect(page.getByText("Research depth").first()).toBeVisible();
    await expect(page.getByText("Show sources under answers")).toHaveCount(0);
    await page.getByRole("searchbox", { name: "Search settings" }).fill("zzzzqq");
    await expect(page.getByText(/No settings match/)).toBeVisible();
    await page.getByRole("searchbox", { name: "Search settings" }).fill("");
    await expect(page.getByText("Show sources under answers")).toBeVisible();
  });

  test("destructive actions spell out exactly what will be erased and need the typed phrase", async ({ page }) => {
    await page.goto("/settings#privacy");
    await page.getByRole("button", { name: /Delete everything/ }).click();
    const dlg = page.getByRole("dialog", { name: "Delete all personal data?" });
    await expect(dlg).toContainText("This will permanently erase");
    await expect(dlg).toContainText("conversation");
    const go = dlg.getByRole("button", { name: "Delete permanently" });
    await expect(go).toBeDisabled();
    await dlg.getByRole("textbox").fill("delete all personal data"); // wrong case
    await expect(go).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dlg).toBeHidden();
  });
});

test("⌘/Ctrl+K runs actions, not just navigation", async ({ page, request }) => {
  const original = ((await (await request.get("/api/settings")).json()) as { theme: string }).theme;
  await page.goto("/");
  const before = await page.evaluate(() => document.documentElement.classList.contains("dark"));
  await page.keyboard.press("Control+k");
  const input = page.getByRole("textbox", { name: /Search conversations, memories/ });
  await expect(input).toBeFocused();
  await input.fill("theme");
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(!before);
  // put the saved preference back exactly as it was (not just the look of it)
  await request.put("/api/settings", { data: { theme: original } });
});

test.describe("mobile", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the sidebar is a drawer that traps focus, closes with Esc and gives focus back", async ({ page }) => {
    await page.goto("/");
    const opener = page.getByRole("button", { name: "Open menu" });
    await opener.click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer).toBeVisible();
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      expect(await drawer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test("the life-context panel is a drawer", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Life context" }).click();
    await expect(page.getByRole("dialog", { name: "Life Context" })).toBeVisible();
  });
});

for (const [name, path] of [["home", "/"], ["context", "/context"], ["build", "/context/build"], ["knowledge", "/knowledge"], ["memories", "/memories"], ["settings", "/settings"]] as const) {
  test(`no horizontal scroll at 320px and no accessibility violations (light + dark): ${name}`, async ({ page }) => {
    for (const theme of ["light", "dark"] as const) {
      await page.addInitScript((t) => localStorage.setItem("pw-theme", t), theme);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: 320, height: 700 });
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${theme}: sideways overflow`).toBeLessThanOrEqual(0);
      await page.setViewportSize({ width: 1280, height: 800 });
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "best-practice"]).analyze();
      expect(r.violations.map((v) => `${v.id}: ${v.nodes[0]?.target.join(" ")}`), `${theme} axe`).toEqual([]);
    }
  });
}
