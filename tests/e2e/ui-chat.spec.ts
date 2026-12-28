import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { mockAnswer, skipSetupGuide, sse, UUIDS } from "./ui-helpers";

const box = (page: Page) => page.getByRole("textbox", { name: "Your message" });

test.beforeEach(async ({ page }) => {
  await skipSetupGuide(page);
});

test("what you type is kept as a draft across a reload, per conversation", async ({ page }) => {
  await page.goto("/");
  await box(page).fill("A thought I haven't finished yet");
  await page.waitForTimeout(600);
  await page.reload();
  await expect(box(page)).toHaveValue("A thought I haven't finished yet");
  await box(page).fill("");
  await page.waitForTimeout(600);
  await page.reload();
  await expect(box(page)).toHaveValue("");
});

test("“/” jumps to the message box and Esc leaves it", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("home-screen").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("/");
  await expect(box(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(box(page)).not.toBeFocused();
});

test("a huge paste offers to turn it into life context — and does so without losing the text", async ({ page }) => {
  await page.goto("/");
  const long = "I grew up in a small town and always wanted to build things. ".repeat(120); // ≈ 7.3k chars
  await box(page).fill(long);
  await box(page).evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData("text", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, long);
  const banner = page.getByRole("status").filter({ hasText: "That’s a long paste" });
  await expect(banner).toBeVisible();
  await banner.getByRole("button", { name: "Build my context from this" }).click();
  await expect(page).toHaveURL(/\/context\/build/);
  const narrative = page.getByRole("textbox", { name: "Your narrative" });
  await expect(narrative).not.toHaveValue("");
  expect((await narrative.inputValue()).length).toBeGreaterThan(6000);
  // clean up so other tests start fresh
  await page.evaluate(() => localStorage.removeItem("pw.context.draft"));
});

test("sending is blocked past the server's size limit, with a clear explanation", async ({ page }) => {
  await page.goto("/");
  await box(page).fill("x".repeat(30_500));
  await expect(page.getByText(/Too long to send in one message/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
});

test("going offline shows a calm banner and disables sending; coming back clears it", async ({ page, context }) => {
  await page.goto("/");
  await box(page).fill("hello");
  await context.setOffline(true);
  await expect(page.getByText(/You’re offline/).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
  await context.setOffline(false);
  await expect(page.getByText(/You’re offline/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
});

test("dropping a file on the chat asks before adding it to your knowledge", async ({ page }) => {
  await page.goto("/");
  await box(page).evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(["hello"], "notes.txt", { type: "text/plain" }));
    for (const type of ["dragenter", "drop"]) el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  const dlg = page.getByRole("dialog", { name: "Add to your knowledge?" });
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText("notes.txt");
  await expect(dlg).toContainText("private");
  await dlg.getByRole("button", { name: "Cancel" }).click();
  await expect(dlg).toBeHidden();
});

test("an unsupported dropped file is refused with an explanation", async ({ page }) => {
  await page.goto("/");
  await box(page).evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(["MZ"], "setup.exe", { type: "application/octet-stream" }));
    for (const type of ["dragenter", "drop"]) el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect(page.getByText(/isn’t a supported type/)).toBeVisible();
});

test("long answers: scrolling up releases the view, a “Jump to latest” pill appears and returns you", async ({ page }) => {
  const text = Array.from({ length: 70 }, (_, i) => `Paragraph ${i + 1}. ${"Thinking carefully about this matters. ".repeat(6)}`).join("\n\n");
  await page.route("**/api/chat", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: mockAnswer(text) }));
  await page.goto("/");
  await box(page).fill("Tell me something long");
  await box(page).press("Enter");
  const scroller = page.locator("div.overflow-y-auto").filter({ has: page.getByTestId("assistant-message") }).first();
  await expect(page.getByTestId("assistant-message")).toContainText("Paragraph 70");
  // anchored to the end while it streamed in
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(120);
  await scroller.evaluate((el) => el.scrollTo({ top: 0 }));
  const pill = page.getByTestId("jump-latest");
  await expect(pill).toBeVisible();
  await pill.click();
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), { timeout: 5000 }).toBeLessThan(120);
  await expect(pill).toBeHidden();
});

test("when the connection drops mid-answer, the partial answer stays and says what is safe", async ({ page }) => {
  // a tiny SSE server that sends a few events and then kills the socket
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", "access-control-allow-origin": "*", "cache-control": "no-cache" });
    res.write(sse([
      { type: "meta", conversationId: UUIDS.uuid(9101), userMessageId: UUIDS.uuid(9102), assistantMessageId: UUIDS.uuid(9103), requestId: "x" },
      { type: "status", stage: "generating" },
      { type: "delta", text: "Here is the first half of my answer, and then " },
    ]));
    setTimeout(() => req.socket.destroy(), 250);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  await page.route("**/api/chat", (route) => route.continue({ url: `http://127.0.0.1:${port}/` }));
  try {
    await page.goto("/");
    await box(page).fill("Tell me something");
    await box(page).press("Enter");
    await expect(page.getByText("Connection lost — the answer so far is saved.")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("assistant-message")).toContainText("Here is the first half of my answer");
    await expect(page.getByRole("button", { name: "Reload saved answer" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Regenerate" }).first()).toBeVisible();
  } finally {
    server.close();
  }
});

test("a real question via ?ask= streams an answer, can be renamed inline, and its last message can be edited and re-sent", async ({ page }) => {
  await page.goto("/?ask=" + encodeURIComponent("Reply with exactly one word: pong"));
  const reply = page.getByTestId("assistant-message").first();
  await expect(reply).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("button", { name: "Stop generating" })).toBeHidden({ timeout: 150_000 });
  await expect(reply).toContainText(/pong/i);
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}/);
  expect(page.url()).not.toContain("ask=");

  // inline rename
  await page.getByRole("button", { name: /^Rename conversation/ }).click();
  const title = page.getByRole("textbox", { name: "Conversation title" }).first();
  const newTitle = `Ping test ${Date.now().toString(36)}`;
  await title.fill(newTitle);
  await title.press("Enter");
  await expect(page.getByRole("link", { name: newTitle })).toBeVisible();
  await expect(page).toHaveTitle(new RegExp(newTitle));

  // edit & resend puts the text back in the composer
  await page.getByRole("button", { name: "Edit and resend" }).click();
  await expect(box(page)).toHaveValue("Reply with exactly one word: pong");
  await expect(box(page)).toBeFocused();
});

test("deep research shows a calm four-step progress, tied to what the tool reports", async ({ page }) => {
  const done = { type: "done", message: { id: UUIDS.uuid(9203), conversationId: UUIDS.uuid(9201), role: "assistant", content: "Here is what I found.", status: "complete", createdAt: new Date().toISOString(), metadata: {} } };
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", "access-control-allow-origin": "*", "cache-control": "no-cache" });
    res.write(sse([
      { type: "meta", conversationId: UUIDS.uuid(9201), userMessageId: UUIDS.uuid(9202), assistantMessageId: UUIDS.uuid(9203), requestId: "x" },
      { type: "tool", tool: { id: "t1", name: "research_web", status: "running", summary: "Cross-checking 14 sources…" } },
    ]));
    setTimeout(() => { res.write(sse([{ type: "delta", text: "Here is what I found." }, { type: "tool", tool: { id: "t1", name: "research_web", status: "ok", summary: "14 claims from 6 sources" } }, done])); res.end(); }, 3500);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  await page.route("**/api/chat", (route) => route.continue({ url: `http://127.0.0.1:${port}/` }));
  try {
    await page.goto("/");
    await box(page).fill("What changed recently?");
    await box(page).press("Enter");
    const stepper = page.getByTestId("research-stepper");
    await expect(stepper).toBeVisible();
    await expect(stepper.locator("li[aria-current='step']")).toContainText(/Cross-checking/);
    await expect(stepper).toContainText("Cross-checking 14 sources…");
    await expect(page.getByTestId("assistant-message")).toContainText("Here is what I found.", { timeout: 10_000 });
    await expect(stepper).toBeHidden(); // gone once the answer is complete
  } finally {
    server.close();
  }
});

test("citation chips preview the source on hover and focus, and open the full passage on click", async ({ page }) => {
  const evidence = { id: "chunk-1", label: "K1", type: "BOOK", source: { title: "Sample Notes", author: "Morgan Demoson", chapter: "Book 2" }, content: "This synthetic field note describes how a team records observations before choosing its next experiment.", relevance: 0.9, authority: 0.9, recency: 0.5, personalRelevance: 0, confidence: 0.9 };
  const text = "The Stoics separate what is up to us from what is not [K1].";
  const body = sse([
    { type: "meta", conversationId: UUIDS.uuid(9301), userMessageId: UUIDS.uuid(9302), assistantMessageId: UUIDS.uuid(9303), requestId: "x" },
    { type: "evidence", items: [evidence] },
    { type: "delta", text },
    { type: "done", message: { id: UUIDS.uuid(9303), conversationId: UUIDS.uuid(9301), role: "assistant", content: text, status: "complete", createdAt: new Date().toISOString(), metadata: { evidence: [evidence] } } },
  ]);
  await page.route("**/api/chat", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body }));
  await page.goto("/");
  await box(page).fill("What do the Stoics say?");
  await box(page).press("Enter");
  const chip = page.getByRole("button", { name: /Source K1: Sample Notes/ });
  await expect(chip).toBeVisible();
  await chip.hover();
  const tip = page.getByRole("tooltip");
  await expect(tip).toBeVisible();
  await expect(tip).toContainText("Sample Notes");
  await expect(tip).toContainText("Morgan Demoson");
  await expect(tip).toContainText("This synthetic field note");
  await page.mouse.move(5, 5);
  await expect(tip).toBeHidden();
  await chip.focus(); // keyboard users get the same preview
  await expect(tip).toBeVisible();
  await chip.press("Enter");
  await expect(page.getByRole("dialog").filter({ hasText: "Sample Notes" }).first()).toBeVisible();
});

test("a message sent from another tab appears when you come back to this one", async ({ page, request }) => {
  const first = await request.post("/api/chat", { data: { message: "Reply with exactly one word: alpha", overrides: { webSearch: false, rag: false, personalContext: false } }, timeout: 180_000 });
  const convId = /"conversationId":"([0-9a-f-]{36})"/.exec(await first.text())?.[1];
  expect(convId).toBeTruthy();
  await page.goto(`/c/${convId}`);
  await expect(page.getByTestId("assistant-message")).toHaveCount(1, { timeout: 30_000 });
  // "another tab" talks to the same conversation
  await request.post("/api/chat", { data: { conversationId: convId, message: "Reply with exactly one word: beta", overrides: { webSearch: false, rag: false, personalContext: false } }, timeout: 180_000 });
  await page.waitForTimeout(4500); // the focus-refresh is rate-limited to once per few seconds
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("assistant-message")).toHaveCount(2, { timeout: 15_000 });
  await expect(page.getByText("Reply with exactly one word: beta")).toBeVisible();
});

test.describe("chat contract with the server", () => {
  test("every send carries a timezone and a clientMessageId; a retry of the same text after a failed attempt reuses the id", async ({ page }) => {
    const bodies: Array<{ clientMessageId?: string; timezone?: string; message: string }> = [];
    let calls = 0;
    await page.route("**/api/chat", (route) => {
      bodies.push(route.request().postDataJSON());
      calls++;
      if (calls === 1) return route.abort("failed"); // the network drops before the server acknowledges anything
      return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: mockAnswer("Fine.") });
    });
    await page.goto("/");
    await box(page).fill("Does retry keep the same id?");
    await box(page).press("Enter");
    await expect(page.getByText(/Can’t reach the local server|Your conversation and data are safe/).first()).toBeVisible();
    await box(page).fill("Does retry keep the same id?");
    await box(page).press("Enter");
    await expect(page.getByTestId("assistant-message").last()).toContainText("Fine.");
    expect(bodies).toHaveLength(2);
    expect(bodies[0].clientMessageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(bodies[1].clientMessageId).toBe(bodies[0].clientMessageId); // same text, previous attempt never acknowledged → same id
    expect(bodies[0].timezone).toBe(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone));
    // a different message gets a fresh id
    await box(page).fill("A new question");
    await box(page).press("Enter");
    await expect.poll(() => bodies.length).toBe(3);
    expect(bodies[2].clientMessageId).not.toBe(bodies[0].clientMessageId);
  });

  test("the audited final text from `done` replaces what was streamed (fabricated citations never linger)", async ({ page }) => {
    const id = UUIDS.uuid(9401);
    const body = sse([
      { type: "meta", conversationId: id, userMessageId: UUIDS.uuid(9402), assistantMessageId: UUIDS.uuid(9403), requestId: "x" },
      { type: "delta", text: "Habits form through repetition [K9]. " },
      { type: "delta", text: "Cues matter." },
      { type: "warning", code: "citation_removed", message: "Removed 1 citation that did not match any retrieved source." },
      { type: "done", message: { id: UUIDS.uuid(9403), conversationId: id, role: "assistant", content: "Habits form through repetition. Cues matter.", status: "complete", createdAt: new Date().toISOString(), metadata: { citationCheck: { valid: [], invalid: ["K9"], removedLinks: [] } } } },
    ]);
    await page.route("**/api/chat", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body }));
    await page.goto("/");
    await box(page).fill("How do habits form?");
    await box(page).press("Enter");
    const reply = page.getByTestId("assistant-message");
    await expect(reply).toContainText("Habits form through repetition. Cues matter.");
    await expect(reply).not.toContainText("[K9]");
    await expect(reply.getByRole("button", { name: /Source K9/ })).toHaveCount(0);
    await expect(page.getByText("Removed 1 citation that did not match any retrieved source.")).toBeVisible();
  });

  test("a cut-off answer offers Continue, which asks the model to carry on", async ({ page }) => {
    const id = UUIDS.uuid(9501);
    const first = sse([
      { type: "meta", conversationId: id, userMessageId: UUIDS.uuid(9502), assistantMessageId: UUIDS.uuid(9503), requestId: "x" },
      { type: "delta", text: "This is a very long answer that" },
      { type: "done", message: { id: UUIDS.uuid(9503), conversationId: id, role: "assistant", content: "This is a very long answer that", status: "complete", createdAt: new Date().toISOString(), metadata: { truncated: true } } },
    ]);
    const sent: string[] = [];
    await page.route("**/api/chat", (route) => {
      const b = route.request().postDataJSON() as { message: string };
      sent.push(b.message);
      return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: sent.length === 1 ? first : mockAnswer(" ends here.", { convId: id }) });
    });
    await page.goto("/");
    await box(page).fill("Write something long");
    await box(page).press("Enter");
    const notice = page.getByTestId("truncated-notice");
    await expect(notice).toContainText("cut off");
    await notice.getByRole("button", { name: "Continue" }).click();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toMatch(/continue/i);
  });

  test("a duplicate-send conflict is handled quietly, and other server errors are shown verbatim", async ({ page }) => {
    let n = 0;
    await page.route("**/api/chat", (route) => {
      n++;
      if (n === 1) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "conflict", message: "That message was already sent." } }) });
      return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: sse([{ type: "meta", conversationId: UUIDS.uuid(9601), userMessageId: UUIDS.uuid(9602), assistantMessageId: UUIDS.uuid(9603), requestId: "x" }, { type: "error", code: "context_too_large", message: "That conversation has grown too long for the model. Start a new chat to continue." }]) });
    });
    await page.goto("/");
    await box(page).fill("First");
    await box(page).press("Enter");
    await expect(page.getByRole("status").filter({ hasText: "That message was already sent." }).first()).toBeVisible();
    await expect(page.getByTestId("assistant-message")).toHaveCount(0); // no stray error bubble
    await box(page).fill("Second");
    await box(page).press("Enter");
    await expect(page.getByTestId("assistant-message")).toContainText("That conversation has grown too long for the model. Start a new chat to continue.");
  });
});
