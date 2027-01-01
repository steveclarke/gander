import type { Locator, Page } from "@playwright/test";
import type { GanderApi } from "../src/api.js";
import type { RepositoryFixture } from "./fixtures/repository.js";
import type { GanderWorld } from "./fixtures/world.js";
import { ReviewDriver } from "./drivers/review.js";
import { test, expect } from "./fixtures/test.js";

const controls = ["Finish", "Notes", "Inbox Q", "Project picker", "Mark reviewed"] as const;

test("a computed diff is uncovered in the same turn as its changed lines", async ({ world }) => {
  const first = await world.addRepository({ repoId: "example/first", title: "First review" });
  const second = await world.addRepository({ repoId: "example/second", title: "Second review", baseFiles: { "0-first.ts": "const value = 1;\n" }, featureFiles: { "0-first.ts": "const uniqueChangedValue = 2;\n" } });
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await review.workbench.openPullRequests();
  const renders: Array<{ width: number; height: number }> = [];
  page.on("console", message => {
    const line = message.text();
    if (!line.startsWith("FINISH_TRACE ")) return;
    const event = JSON.parse(line.slice("FINISH_TRACE ".length));
    if (event.stage === "renderer.render") renders.push(event);
  });
  await page.evaluate(() => {
    (window as unknown as { ganderTraceFinish: boolean }).ganderTraceFinish = true;
    const result = new Promise<string>(resolve => {
      const observer = new MutationObserver(() => {
        const editor = document.querySelector<HTMLElement>(".editor:has(.monaco-diff-editor)");
        if (!editor?.querySelector(".modified-in-monaco-diff-editor .line-insert") || !editor.textContent?.includes("uniqueChangedValue")) return;
        observer.disconnect();
        queueMicrotask(() => resolve(editor.style.opacity));
      });
      observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
    });
    (window as unknown as { diffPaint: Promise<string> }).diffPaint = result;
  });
  await review.pullRequest(second.title).click();
  expect(await page.evaluate(() => (window as unknown as { diffPaint: Promise<string> }).diffPaint)).not.toBe("0");
  expect(renders.length).toBeGreaterThan(0);
  for (const render of renders) {
    expect(render.width).toBeGreaterThan(0);
    expect(render.height).toBeGreaterThan(0);
  }
});

test("the file remains readable if the diff worker never answers", async ({ world }) => {
  const repo = await world.addRepository({ repoId: "example/held-diff", baseFiles: { "0-first.ts": "const value = 1;\n" }, featureFiles: { "0-first.ts": "const readableValue = 2;\n" } });
  const { page } = await world.launch();
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { method?: string } | null)?.method === "$computeDiff") {
        document.documentElement.dataset.diffHeld = "true";
        return;
      }
      Reflect.apply(post, this, [message, ...args]);
    };
  });
  await new ReviewDriver(page).open(repo.title);
  await expect(page.locator("html")).toHaveAttribute("data-diff-held", "true");
  const editor = page.locator(".editor:has(.monaco-diff-editor)");
  await expect(editor.locator(".modified-in-monaco-diff-editor .view-line").filter({ hasText: "readableValue" })).toBeVisible();
  await expect.poll(() => editor.evaluate(element => getComputedStyle(element).opacity)).toBe("1");
  await expect(editor.locator(".modified-in-monaco-diff-editor .line-insert")).toHaveCount(0);
});

for (const control of controls) for (const activation of ["Space", "Enter", "mouse"] as const) {
  test(`${control} respects ${activation} activation and review checkoffs`, async ({ world }) => {
    await world.addRepository({ repoId: "acme/control-focus", title: "Control focus review" });
    const { page } = await world.launch();
    const review = new ReviewDriver(page);
    await review.open("Control focus review");
    await review.selectFile("a.rb");
    const check = review.file("a.rb").getByRole("checkbox");
    let button: Locator;
    switch (control) {
      case "Finish":
        await review.checkFile("a.rb");
        await review.checkFile("b.rb");
        button = page.getByRole("button", { name: "Finish, Back to List" });
        break;
      case "Notes": button = page.getByRole("button", { name: "Notes", exact: true }); break;
      case "Inbox Q": button = page.locator('.rail-action[data-view="pulls"]'); break;
      case "Project picker": button = page.locator('.top-bar .command'); break;
      case "Mark reviewed": button = page.locator(".filehead .check"); break;
    }
    await expect(button).toBeEnabled();
    if (activation === "mouse") await button.click();
    else { await button.focus(); await page.keyboard.press(activation); }
    switch (control) {
      case "Finish": await expect(page.locator(".pulls-view")).toBeVisible(); break;
      case "Notes": await expect(page.getByRole("heading", { name: "Notes", exact: true })).toBeVisible(); break;
      case "Inbox Q": await expect(page.locator(".pulls-view")).toBeVisible(); break;
      case "Project picker": await expect(page.getByRole("dialog", { name: "Switch pull request" })).toBeVisible(); break;
      case "Mark reviewed": await expect(check).toHaveAttribute("aria-checked", "true"); break;
    }
    const checked = control === "Finish" || control === "Mark reviewed";
    if (control === "Finish") await review.open("Control focus review");
    if (control === "Inbox Q") await page.keyboard.press("q");
    if (control === "Project picker") await page.keyboard.press("Escape");
    await expect(check).toHaveAttribute("aria-checked", String(checked));
    if (activation === "mouse" && control === "Mark reviewed") {
      await expect(button).not.toBeFocused();
      await page.keyboard.press("Space");
      await expect(check).toHaveAttribute("aria-checked", String(!checked));
    }
  });
}

test("a mouse choice in the quick-file menu does not restore a focused review button", async ({ world }) => {
  const repo = await world.addRepository({ repoId: "acme/quick-file-focus" });
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(repo.title);
  const notes = page.getByRole("button", { name: "Notes", exact: true });
  await notes.focus();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+p" : "Control+p");
  const input = page.getByRole("combobox", { name: "Search files in this pull request" });
  await input.fill("b.rb");
  await page.getByRole("dialog", { name: "Quick file jump" }).getByRole("option").click();
  await expect(review.file("b.rb")).toHaveClass(/sel/);
  await expect(notes).not.toBeFocused();
  await page.keyboard.press("Space");
  await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
});

async function seedNote(world: GanderWorld, repo: RepositoryFixture, path: string, line: number, addressed = false) {
  const url = `${world.serviceUrl}/api/reviews/${encodeURIComponent(repo.repoId)}/${repo.number}/notes`;
  const headers = { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" };
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ path, line, text: "Check this explicit location", headSha: repo.headSha, sourceContext: null }) });
  expect(response.status).toBe(201);
  if (addressed) {
    const note = await response.json() as { id: number };
    expect((await fetch(`${url}/${note.id}`, { method: "PATCH", headers, body: JSON.stringify({ state: "addressed" }) })).status).toBe(200);
  }
}

test("the explicit note location on a different file wins over the initial change reveal", async ({ world }) => {
  const lines = Array.from({ length: 100 }, (_, index) => `// line ${index + 1}`).join("\n") + "\n";
  const repo = await world.addRepository({ repoId: "acme/explicit-note", baseFiles: { "target.ts": lines }, featureFiles: { "target.ts": lines.replace("// line 2\n", "// first change\n").replace("// line 80\n", "// explicit note target\n") } });
  await seedNote(world, repo, "target.ts", 80);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(repo.title);
  await review.selectFile("a.rb");
  await review.openNotes();
  await page.getByRole("button", { name: "target.ts:80" }).click();
  await expect(review.file("target.ts")).toHaveClass(/sel/);
  // A changed-line marker proves Monaco has published its asynchronous diff.
  await expect(page.locator(".modified-in-monaco-diff-editor .line-insert").first()).toBeVisible();
  await page.locator(".filehead").getByRole("button", { name: "Add note (N)" }).click();
  await expect(page.getByRole("form", { name: "New note" })).toContainText("target.ts:80");
});

// Hold Monaco's real worker request instead of guessing how long diff computation takes.
// The released message still runs against the actual Git-derived models.
async function holdDiff(page: Page) {
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    const state = { held: 0, received: 0, release: () => {} };
    const send: (() => void)[] = [];
    Worker.prototype.postMessage = function (this: Worker, message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
      const request = message as { method?: string; req?: string } | null;
      if (request?.method !== "$computeDiff") { Reflect.apply(post, this, [message, transfer]); return; }
      state.held++;
      send.push(() => {
        const reply = (event: MessageEvent) => {
          if (event.data?.seq !== request.req) return;
          state.received++;
          this.removeEventListener("message", reply);
        };
        this.addEventListener("message", reply);
        Reflect.apply(post, this, [message, transfer]);
      });
    };
    state.release = () => { Worker.prototype.postMessage = post; send.splice(0).forEach(action => action()); };
    (window as unknown as { ganderHeldDiff: typeof state }).ganderHeldDiff = state;
  });
  return {
    entered: () => expect.poll(() => page.evaluate(() => (window as unknown as { ganderHeldDiff: { held: number } }).ganderHeldDiff.held)).toBeGreaterThan(0),
    release: () => page.evaluate(() => (window as unknown as { ganderHeldDiff: { release(): void } }).ganderHeldDiff.release()),
    settled: () => expect.poll(() => page.evaluate(() => {
      const state = (window as unknown as { ganderHeldDiff: { held: number; received: number } }).ganderHeldDiff;
      return state.held > 0 && state.held === state.received;
    })).toBe(true),
  };
}

test("a quick-file jump and cursor movement before Monaco finishes keep the reader's line", async ({ world }) => {
  const lines = Array.from({ length: 100 }, (_, index) => `// line ${index + 1}`).join("\n") + "\n";
  const repo = await world.addRepository({ repoId: "acme/reader-movement", baseFiles: { "target.ts": lines }, featureFiles: { "target.ts": lines.replace("// line 2\n", "// first change\n").replace("// line 24\n", "// second change\n") } });
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(repo.title);
  await expect(page.locator(".modified-in-monaco-diff-editor .line-insert").first()).toBeVisible();
  const held = await holdDiff(page);
  try {
    await page.keyboard.press(process.platform === "darwin" ? "Meta+p" : "Control+p");
    const input = page.getByRole("combobox", { name: "Search files in this pull request" });
    await input.fill("target.ts");
    await input.press("Enter");
    await held.entered();
    await page.locator(".modified-in-monaco-diff-editor .view-line").filter({ hasText: /line\s+23\s*$/ }).click();
    await held.release();
    await held.settled();
    await expect(page.locator(".modified-in-monaco-diff-editor .line-insert").first()).toBeVisible();
    await page.getByRole("button", { name: "Add note (N)" }).click();
    await expect(page.getByRole("form", { name: "New note" })).toContainText("target.ts:23");
  } finally { await held.release(); }
});

test("scrolling before Monaco finishes preserves the reading location", async ({ world }) => {
  const lines = Array.from({ length: 240 }, (_, index) => `// line ${index + 1}\n`).join("");
  const modified = lines.replace("// line 2\n", "// first change\n").replace(/\/\/ line ((?:[2-9][0-9]|1[0-7][0-9]))\n/g, "// changed line $1\n");
  const repo = await world.addRepository({ repoId: "acme/reader-scroll", baseFiles: { "target.ts": lines }, featureFiles: { "target.ts": modified } });
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(repo.title);
  await expect(page.locator(".modified-in-monaco-diff-editor .line-insert").first()).toBeVisible();
  const held = await holdDiff(page);
  try {
    await review.selectFile("target.ts");
    await held.entered();
    const editor = page.locator(".modified-in-monaco-diff-editor");
    const visibleLines = () => editor.locator(".view-line").evaluateAll(elements => elements.filter(element => {
      const rect = element.getBoundingClientRect();
      const viewport = element.closest(".monaco-editor")!.getBoundingClientRect();
      return rect.top >= viewport.top && rect.bottom <= viewport.bottom;
    }).map(element => element.textContent?.replace(/\s+/g, " ").trim() ?? ""));
    const before = await visibleLines();
    await editor.hover();
    await page.mouse.wheel(0, 1000);
    let last = before.join("\n");
    await expect.poll(async () => {
      const current = (await visibleLines()).join("\n");
      const stable = current !== before.join("\n") && current === last;
      last = current;
      return stable;
    }).toBe(true);
    const after = await visibleLines();
    const anchor = after[0];
    expect(anchor).toBeDefined();
    const location = editor.locator(".view-line").filter({ hasText: new RegExp(anchor!.replaceAll(" ", "\\s+") + "$") });
    await held.release();
    await held.settled();
    await expect(editor.locator(".line-insert").first()).toBeVisible();
    await expect(location).toBeVisible();
    await page.getByRole("button", { name: "Add note (N)" }).click();
    await expect(page.getByRole("form", { name: "New note" })).toContainText("target.ts:1");
  } finally { await held.release(); }
});

test("a command-line target wins while the previous file's diff is pending", async ({ world }) => {
  const lines = Array.from({ length: 100 }, (_, index) => `// line ${index + 1}\n`).join("");
  const first = await world.addRepository({ repoId: "acme/previous-cli", title: "Previous review", baseFiles: { "z-target.ts": lines }, featureFiles: { "z-target.ts": lines.replace("// line 2\n", "// old target\n") } });
  const destination = await world.addRepository({ repoId: "acme/new-cli", title: "Command-line target", featureFiles: { "0-cli.ts": "// command-line change\n" } });
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await expect(page.locator(".modified-in-monaco-diff-editor .line-insert").first()).toBeVisible();
  const held = await holdDiff(page);
  try {
    await review.selectFile("z-target.ts");
    await held.entered();
    await world.runCli(destination);
    await expect(page.locator(".top-bar .command")).toContainText(destination.title);
    await expect(page.locator(".filehead .path")).toContainText("0-cli.ts");
    await held.release();
    // The old worker can be disposed when the command opens another repository.
    // The new target must remain selected when any held work is released.
    await expect(page.locator(".modified-in-monaco-diff-editor .line-insert").first()).toBeVisible();
    await page.getByRole("button", { name: "Add note (N)" }).click();
    await expect(page.getByRole("form", { name: "New note" })).toContainText("0-cli.ts:1");
  } finally { await held.release(); }
});

const footerCases = [
  { state: "closed answered", label: null, enabled: false, action: "stay", next: true },
  { state: "answered", label: null, enabled: false, action: "stay", next: false },
  { state: "unsaved draft", label: "Finish, Back to List", enabled: false, action: "stay", next: false },
  { state: "already finished", label: "Open Next", enabled: true, action: "next", next: true },
  { state: "nothing left", label: "Back to List", enabled: true, action: "finish", next: false },
  { state: "all checked", label: "Finish, Back to List", enabled: true, action: "finish", next: false },
  { state: "source down", label: null, enabled: false, action: "stay", next: false },
  { state: "still opening", label: "Finish, Back to List", enabled: false, action: "stay", next: false },
  { state: "remaining files", label: null, enabled: false, action: "stay", next: false },
] as const;
for (const row of footerCases) for (const activation of ["click", "f"] as const) {
  test(`footer ${row.state}: ${activation} agrees with label, enabled state and action`, async ({ world }) => {
    const first = await world.addRepository({ repoId: "acme/footer-current", title: "Current footer review" });
    const next = row.next ? await world.addRepository({ repoId: "acme/footer-next", title: "Next footer review" }) : null;
    if (next) world.github.updatePullRequest(next.repoId, { ...next, requestedReviewers: ["e2e-reviewer"] });
    if (["answered", "closed answered", "source down"].includes(row.state)) await seedNote(world, first, "a.rb", 2, true);
    const { page } = await world.launch();
    const review = new ReviewDriver(page);
    await review.open(first.title);
    const footer = page.locator(".finish-bar");
    const drawer = page.getByRole("complementary", { name: "Notes" });
    if (["all checked", "already finished", "nothing left", "still opening", "unsaved draft"].includes(row.state)) {
      await review.checkFile("a.rb");
      await review.checkFile("b.rb");
    }
    let release: () => void = () => {};
    try {
      if (row.state === "closed answered") {
        world.github.updatePullRequest(first.repoId, { ...first, closedAs: "merged" });
        await review.fetchOrigin();
        await expect(page.locator(".review-view")).toContainText("Merged");
      } else if (row.state === "unsaved draft") {
        await page.getByRole("button", { name: "Add note (N)" }).click();
        await page.getByRole("textbox", { name: "Note text" }).fill("Unsaved draft");
        await drawer.getByRole("button", { name: "Close notes" }).click();
      } else if (row.state === "already finished" || row.state === "nothing left") {
        await footer.getByRole("button", { name: next ? "Finish and Open Next" : "Finish, Back to List" }).click();
        if (next) await expect(page.locator(".top-bar .command")).toContainText(next.title);
        else await expect(page.locator(".pulls-view")).toBeVisible();
        await review.open(first.title);
      } else if (row.state === "source down") {
        await world.stopService();
        await review.fetchOrigin();
        await expect(page.locator("footer").getByRole("status")).toContainText(/unreachable|unavailable/i);
      } else if (row.state === "still opening") {
        const held = new Promise<void>(resolve => { release = resolve; });
        world.github.beforeDetails = (_repo, number) => number === first.number ? held : undefined;
        await review.workbench.openPullRequests();
        await review.pullRequest(first.title).click();
        await expect(page.getByText("Checking for newer commits…")).toBeVisible();
      }
      const button = row.label === null ? footer.getByRole("button") : footer.getByRole("button", { name: row.label, exact: true });
      if (row.label === null) await expect(button).toHaveCount(0);
      else if (row.enabled) await expect(button).toBeEnabled(); else await expect(button).toBeDisabled();
      if (activation === "click" && row.enabled) await button.click();
      else if (activation === "f") { await review.file("a.rb").getByRole("checkbox").focus(); await page.keyboard.press("f"); }
      if (row.action === "next") {
        await expect(page.locator(".top-bar .command")).toContainText(next!.title);
        await expect(drawer).toHaveCount(0);
      } else if (row.action === "finish") {
        await expect(page.locator(".pulls-view")).toBeVisible();
        const snapshot = await page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot());
        expect(snapshot.rows.find(candidate => candidate.repoId === first.repoId)?.review?.finish).not.toBeNull();
      } else {
        await expect(page.locator(".top-bar .command")).toContainText(first.title);
        await expect(drawer).toHaveCount(0);
        if (row.label !== null) await expect(button).toBeDisabled();
      }
    } finally { release(); }
  });
}
