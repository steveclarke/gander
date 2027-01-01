import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { GanderApi } from "../src/api.js";
import { ReviewDriver } from "./drivers/review.js";
import { test, expect } from "./fixtures/test.js";
import type { GanderWorld } from "./fixtures/world.js";

async function twoPullRequests(world: GanderWorld) {
  const first = await world.addRepository({ repoId: "acme/switching", title: "First review" });
  const { checkout } = first;
  await checkout.git(["checkout", "-b", "second", "main"]);
  await writeFile(join(checkout.dir, "second.txt"), "Unique to the second review\n");
  await checkout.git(["add", "second.txt"]);
  await checkout.git(["commit", "-m", "Second review"]);
  const headSha = await checkout.git(["rev-parse", "HEAD"]);
  await checkout.git(["update-ref", "refs/pull/2/head", headSha]);
  await checkout.git(["checkout", "main"]);
  const second = { number: 2, title: "Second review", baseSha: first.baseSha, headSha, headRef: "second" };
  world.github.addPullRequest(first.repoId, second);
  return { first, second };
}

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function layout(page: Page) {
  return page.evaluate(() => [".pulls-view", ".review-view", ".editor-area"].map((selector) => {
    const rect = document.querySelector(selector)!.getBoundingClientRect();
    return [rect.x, rect.y, rect.width, rect.height];
  }));
}

async function timeFromClick(row: Locator, selector: string, text?: string): Promise<number> {
  return row.evaluate((element, { selector, text }) => {
    const start = performance.now();
    (element as HTMLElement).click();
    return new Promise<number>((resolve) => {
      const observer = new MutationObserver(() => {
        if (![...document.querySelectorAll(selector)].some((node) => text === undefined || node.textContent?.trim() === text)) return;
        observer.disconnect();
        resolve(performance.now() - start);
      });
      observer.observe(document.body, { attributes: true, childList: true, subtree: true });
      setTimeout(() => { observer.disconnect(); resolve(Infinity); }, 2_000);
    });
  }, { selector, text });
}

test("a banner and a focus refresh leave the PR under the pointer", async ({ world }) => {
  test.setTimeout(75_000);
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(second.title);
  await expect(review.file("second.txt")).toBeVisible();
  await review.workbench.openPullRequests();
  const initial = await layout(page);

  world.github.beforeDetails = (_repo, number) => {
    if (number === second.number) throw new Error("Fixture GitHub outage");
  };
  await review.fetchOrigin();
  const banner = page.locator(".error-banner");
  await expect(banner).toContainText("Fixture GitHub outage");
  expect(await layout(page)).toEqual(initial);
  world.github.beforeDetails = undefined;

  const row = review.pullRequest(first.title);
  await row.hover();
  const box = (await row.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // A newer PR appears at the top while the window's focus refresh is in flight.
  world.github.addPullRequest(first.repoId, {
    number: 3, title: "Newly opened review", baseSha: first.baseSha, headSha: first.headSha,
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(async () => (await page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.refreshInbox())).rows.length, { timeout: 40_000, intervals: [1000] }).toBe(3);
  expect(await row.boundingBox()).toEqual(box);

  // Dismissing the error while the click is in flight leaves the same hit target.
  await banner.getByRole("button", { name: "Dismiss" }).evaluate((element: HTMLButtonElement) => element.click());
  await expect(banner).toHaveCount(0);
  expect(await layout(page)).toEqual(initial);
  await page.mouse.up();
  await expect(page.locator(".top-bar .command")).toContainText(first.title);
  await expect(row).toHaveAttribute("aria-current", "true");
  await page.mouse.move(box.x + box.width + 30, box.y);
  await review.workbench.openPullRequests();
  await expect(review.pullRequest("Newly opened review")).toBeVisible();
});

test("selects immediately, shows cached files while refreshing, and keeps the latest click", async ({ world }, testInfo) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(second.title);
  await review.workbench.openPullRequests();
  const firstRow = review.pullRequest(first.title);
  const secondRow = review.pullRequest(second.title);
  const firstGate = deferred();
  const repeatGate = deferred();
  let gate = firstGate;
  world.github.beforeDetails = (_repo, number) => number === first.number ? gate.wait : undefined;
  const listCalls = world.github.requestsFor(first.repoId);
  const detailsCalls = world.github.detailRequestsFor(first.repoId, first.number);
  try {
    const unselectedBackground = await firstRow.evaluate(row => getComputedStyle(row).backgroundColor);
    const selectedMs = await timeFromClick(firstRow, `.top-bar .command[data-inbox-key='${JSON.stringify([first.repoId, first.number])}']`);
    expect(selectedMs).toBeLessThan(100);
    expect(await firstRow.evaluate(row => getComputedStyle(row).backgroundColor)).not.toBe(unselectedBackground);
    await expect.poll(() => world.github.detailRequestsFor(first.repoId, first.number)).toBe(detailsCalls + 1);
    await expect(page.getByText("Checking for newer commits…")).toBeVisible();
    await expect(page.locator(".top-bar .command")).toContainText(first.title);
    await expect(review.file("second.txt")).toHaveCount(0);
    await review.workbench.openPullRequests();
    await secondRow.click();
    await expect(review.file("second.txt")).toBeVisible();
    await expect(page.getByText("Checking for newer commits…")).toHaveCount(0);
    firstGate.release();
    await expect.poll(() => page.evaluate(async ({ repoId, number }) => {
      const api = (window as unknown as { gander: GanderApi }).gander;
      return (await api.cachedPr(repoId, number))?.pr.number;
    }, { repoId: first.repoId, number: first.number })).toBe(first.number);
    await expect(page.locator(".top-bar .command")).toContainText(second.title);
    await review.open(first.title);
    await expect(review.file("a.rb")).toBeVisible();
    await review.checkFile("a.rb");
    await review.checkFile("b.rb");
    await review.open(second.title);
    world.uncheckFileInService(first, "a.rb");
    gate = repeatGate;
    await review.workbench.openPullRequests();
    const cachedMs = await timeFromClick(firstRow, '.tnode .fname', 'a.rb');
    expect(cachedMs).toBeLessThan(200);
    await expect(page.getByText("Checking for newer commits…")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add note (N)" })).toBeDisabled();
    const checkbox = review.file("a.rb").getByRole("checkbox");
    await expect(checkbox).toHaveAttribute("aria-checked", "true");
    await checkbox.focus();
    await page.keyboard.press("f");
    await expect(page.locator(".top-bar .command")).toContainText(first.title);
    await expect(page.locator(".finish-bar button").first()).toBeDisabled();
    await checkbox.click();
    await expect(page.locator(".error-banner")).toContainText("showing cached service data");
    await expect(checkbox).toHaveAttribute("aria-checked", "true");
    const response = await fetch(`${world.serviceUrl}/api/inbox`, { method: "POST", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ repositories: [{ repoId: first.repoId, prNumbers: [first.number] }] }) });
    const { entries } = await response.json();
    expect(entries[0].finish).toBeNull();
    await review.workbench.openPullRequests();
    const rows = () => page.locator(".pull-row").evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect();
      return [element.getAttribute("data-inbox-key"), rect.x, rect.y, rect.width, rect.height];
    }));
    const before = await rows();
    repeatGate.release();
    await expect(page.getByText("Checking for newer commits…")).toHaveCount(0);
    await expect(page.locator(".pulls-view")).toBeVisible();
    expect(await rows()).toEqual(before);
    await expect(review.file("a.rb").getByRole("checkbox", { includeHidden: true })).toHaveAttribute("aria-checked", "false");
    await review.checkFile("a.rb");
    expect(world.github.requestsFor(first.repoId)).toBe(listCalls);
    await testInfo.attach("switch timings", { body: JSON.stringify({ selectedMs, cachedMs }), contentType: "application/json" });
  } finally {
    firstGate.release();
    repeatGate.release();
  }
});

test("a held open cannot close a full inbox reopened by the reviewer", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(second.title);
  const gate = deferred();
  world.github.beforeDetails = (_repo, number) => number === first.number ? gate.wait : undefined;
  try {
    await review.workbench.openPullRequests();
    await review.pullRequest(first.title).click();
    await expect(page.getByText("Checking for newer commits…")).toBeVisible();
    await review.workbench.openPullRequests();
    await review.pullRequest(second.title).hover();
    const rows = () => page.locator(".pull-row").evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect();
      return [element.getAttribute("data-inbox-key"), rect.x, rect.y, rect.width, rect.height];
    }));
    const before = await rows();
    gate.release();
    await expect(page.getByText("Checking for newer commits…")).toHaveCount(0);
    await expect(page.locator(".pulls-view")).toBeVisible();
    expect(await rows()).toEqual(before);
  } finally { gate.release(); }
});

test("a held Finish cannot close a full inbox reopened by the reviewer", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await review.checkFile("a.rb");
  await review.checkFile("b.rb");
  const gate = deferred();
  const details = world.github.detailRequestsFor(first.repoId, first.number);
  world.github.beforeDetails = (_repo, number) => number === first.number ? gate.wait : undefined;
  try {
    await review.workbench.openPullRequests();
    await page.getByRole("button", { name: "Finish, Back to List" }).click();
    await expect.poll(() => world.github.detailRequestsFor(first.repoId, first.number)).toBeGreaterThan(details);
    await review.workbench.openPullRequests();
    await review.pullRequest(second.title).hover();
    const rows = () => page.locator(".pull-row").evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect();
      return [element.getAttribute("data-inbox-key"), rect.x, rect.y, rect.width, rect.height];
    }));
    const before = await rows();
    gate.release();
    await expect(page.locator(".finish-bar")).toHaveCount(0);
    await expect(page.locator(".pulls-view")).toBeVisible();
    expect(await rows()).toEqual(before);
  } finally { gate.release(); }
});

test("keeps separate drafts across cached failures, modes, and command-line targets", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const otherRepo = await world.addRepository({ repoId: "acme/other-draft", title: "Other repository review" });
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  const addNote = page.locator(".filehead").getByRole("button", { name: "Add note (N)" });
  await review.open(second.title);
  await expect(addNote).toBeEnabled();
  await review.open(first.title);
  await review.selectFile("a.rb");
  await addNote.click();
  const composer = page.getByRole("form", { name: "New note" });
  const draft = composer.getByRole("textbox", { name: "Note text" });
  const text = "A draft on the first review";
  await draft.fill(text);

  const failing = deferred();
  world.github.beforeDetails = async (_repo, number) => {
    if (number !== second.number) return;
    await failing.wait;
    throw new Error("Fixture failed after displaying the cached second review");
  };
  const row = review.pullRequest(second.title);
  const firstRow = review.pullRequest(first.title);
  const title = page.locator(".top-bar .command");
  try {
    await review.workbench.openPullRequests();
    await row.click();
    await expect(page.getByText("Checking for newer commits…")).toBeVisible();
    await expect(title).toContainText(second.title);
    await expect(composer).toHaveCount(0);

    failing.release();
    await expect(page.locator(".error-banner")).toContainText("failed after displaying");
    await expect(title).toContainText(second.title);
    await expect(composer).toHaveCount(0);

    world.github.beforeDetails = undefined;
    await review.workbench.openPullRequests();
    await firstRow.click();
    await expect(title).toContainText(first.title);
    await expect(draft).toHaveValue(text);
    await expect(composer).toContainText("a.rb:2");

    await review.workbench.openPullRequests();
    await row.click();
    await expect(title).toContainText(second.title);
    await addNote.click();
    await expect(draft).toHaveValue("");
    await expect(composer).toContainText("second.txt:1");
    const otherText = "An independent draft on the second review";
    await draft.fill(otherText);

    await review.workbench.openPullRequests();
    await firstRow.click();
    await expect(title).toContainText(first.title);
    await expect(draft).toHaveValue(text);

    await world.runCli(otherRepo);
    await expect(title).toContainText(otherRepo.title);
    await expect(composer).toHaveCount(0);
    await world.runCli(first, join(world.root, "cli-return"));
    await expect(title).toContainText(first.title);
    await expect(draft).toHaveValue(text);
    await expect(composer).toContainText("a.rb:2");

    await page.locator('.rail-action[data-view="explorer"]').click();
    await expect(page.getByRole("button", { name: "Refresh local changes" })).toBeEnabled();
    await page.locator('.local-view[aria-label="Explorer"] .tnode:not(.isdir)').first().click();
    await expect(composer).toHaveCount(0);
    await review.open(first.title);
    await expect(title).toContainText(first.title);
    await expect(draft).toHaveValue(text);

    await expect(composer.getByRole("button", { name: "Save" })).toBeEnabled();
    await world.stopService();
    await composer.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".error-banner")).toContainText("not saved");
    await expect(draft).toHaveValue(text);
    await world.startService();
    await review.fetchOrigin();
    await expect(page.getByRole("button", { name: "Fetch origin" })).toBeEnabled();
    await expect(composer.getByRole("button", { name: "Save" })).toBeEnabled();
    await composer.getByRole("button", { name: "Save" }).click();
    await expect(composer).toHaveCount(0);
    await expect(page.getByRole("listitem").filter({ hasText: text })).toBeVisible();
    const saved = await page.evaluate(async ({ repoId, number, text }) => {
      const api = (window as unknown as { gander: GanderApi }).gander;
      return (await api.cachedPr(repoId, number))?.notes.find((note) => note.text === text);
    }, { repoId: first.repoId, number: first.number, text });
    expect(saved).toMatchObject({ path: "a.rb", line: 2 });

    await review.workbench.openPullRequests();
    await row.click();
    await expect(draft).toHaveValue(otherText);
    await composer.getByRole("button", { name: "Cancel" }).click();
    await expect(composer).toHaveCount(0);
    await review.workbench.openPullRequests();
    await firstRow.click();
    await expect(title).toContainText(first.title);
    await expect(composer).toHaveCount(0);
    await review.workbench.openPullRequests();
    await row.click();
    await expect(title).toContainText(second.title);
    await expect(composer).toHaveCount(0);
  } finally {
    failing.release();
  }
});

for (const closedAs of ["merged", "closed"] as const) {
  test(`keeps a ${closedAs} review readable through two polls`, async ({ world }) => {
    const pr = await world.addRepository({ repoId: "acme/terminal-review" });
    const { page } = await world.launch();
    await page.addInitScript(() => {
      const browserWindow: Window = window;
      const setInterval = browserWindow.setInterval.bind(window);
      browserWindow.setInterval = (handler, delay, ...args) => {
        if (typeof handler === "function" && delay === 30_000) {
          window.addEventListener("test:review-poll", () => handler(...args));
          return 0;
        }
        return setInterval(handler, delay, ...args);
      };
    });
    await page.reload();
    const review = new ReviewDriver(page);
    await review.open(pr.title);
    await expect(page.getByText("Checking for newer commits…")).toHaveCount(0);
    const count = world.github.detailRequestsFor(pr.repoId, pr.number);
    if (closedAs === "merged") {
      await world.rewritePullRequest(pr, { "a.rb": "class A\n  def final_revision; end\nend\n" });
      await pr.checkout.git(["merge", "--ff-only", "feature"]);
    }
    await pr.checkout.git(["update-ref", "-d", "refs/pull/1/head"]);
    world.github.updatePullRequest(pr.repoId, {
      number: pr.number, title: pr.title, baseSha: await pr.checkout.git(["rev-parse", "main"]), headSha: pr.headSha, closedAs,
    });
    await page.locator(".top-bar").hover();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (let poll = 1; poll <= 2; poll++) {
      await page.evaluate(() => window.dispatchEvent(new Event("test:review-poll")));
      await expect.poll(() => world.github.detailRequestsFor(pr.repoId, pr.number)).toBe(count + poll);
      await expect(page.locator(".review-view")).toContainText(closedAs === "merged" ? "Merged" : "Closed");
      await expect(review.file("a.rb")).toBeVisible();
      await expect(page.locator(".monaco-diff-editor")).toBeVisible();
      await expect(page.locator(".error-banner")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Fetch origin" })).toBeEnabled();
    }
    if (closedAs === "merged") {
      const reason = "The final head or base branch differs from the displayed diff.";
      await expect(page.locator("footer")).toContainText(reason);
      await expect(page.getByRole("button", { name: "Add note (N)" })).toBeDisabled();
      const checkbox = review.file("a.rb").getByRole("checkbox");
      await checkbox.click();
      await expect(page.locator(".error-banner")).toContainText(reason);
      await expect(checkbox).toHaveAttribute("aria-checked", "false");
    } else {
      // A terminal review of the final commit can still record a local checkoff.
      await review.checkFile("a.rb");
    }
  });
}


test("inbox keyboard focus opens rows without mutating the active review", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await review.workbench.openPullRequests();
  const row = review.pullRequest(second.title);
  await row.focus();
  for (const key of ["m", "c", "J", "K", "f"]) await page.keyboard.press(key);
  await expect(review.file("a.rb").getByRole("checkbox", { includeHidden: true })).toHaveAttribute("aria-checked", "false");
  await expect(page.locator(".top-bar .command")).toContainText(first.title);
  await row.press("Space");
  await expect(page.locator(".top-bar .command")).toContainText(second.title);
  await expect(page.getByText("Checking for newer commits…")).toHaveCount(0);
  await review.workbench.openPullRequests();
  await review.pullRequest(first.title).press("Enter");
  await expect(page.locator(".top-bar .command")).toContainText(first.title);
  await expect(page.getByText("Checking for newer commits…")).toHaveCount(0);
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
});

test("opens terminal pull requests read only, including those without a saved diff", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  world.github.updatePullRequest(first.repoId, { ...first, closedAs: "merged" });
  world.github.updatePullRequest(first.repoId, { ...second, closedAs: "closed" });
  await review.open(first.title);
  await expect(page.locator(".review-view .facts")).toContainText("Merged");
  await expect(page.locator("footer")).toContainText("Merged. Showing the saved diff, read only.");
  await expect(review.file("a.rb")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeDisabled();
  await review.workbench.openPullRequests();
  await review.pullRequest(second.title).click();
  await expect(page.getByText("Closed pull request", { exact: true })).toBeVisible();
  await expect(page.locator("footer")).toContainText("Closed. Read only.");
  await expect(page.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", /pull\/2$/);
  await expect(page.locator(".error-banner")).toHaveCount(0);
});

test("Since uses the saved content of the current PR even when the file path is identical", async ({ world }) => {
  const first = await world.addRepository({ repoId: "acme/same-path", title: "First snapshot", featureFiles: { "a.rb": "first_saved\n" } });
  const { checkout } = first;
  await checkout.git(["checkout", "-b", "second", "main"]);
  await writeFile(join(checkout.dir, "a.rb"), "second_saved\n");
  await checkout.git(["add", "a.rb"]);
  await checkout.git(["commit", "-m", "Second snapshot"]);
  const second = { ...first, number: 2, title: "Second snapshot", headSha: await checkout.git(["rev-parse", "HEAD"]), headRef: "second" };
  await checkout.git(["update-ref", "refs/pull/2/head", second.headSha]);
  await checkout.git(["checkout", "main"]);
  world.github.addPullRequest(first.repoId, second);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await review.checkFile("a.rb");
  await review.open(second.title);
  await review.checkFile("a.rb");
  await world.rewritePullRequest(first, { "a.rb": "first_current\n" });
  await checkout.git(["checkout", "second"]);
  await writeFile(join(checkout.dir, "a.rb"), "second_current\n");
  await checkout.git(["add", "a.rb"]);
  await checkout.git(["commit", "-m", "Second current"]);
  second.headSha = await checkout.git(["rev-parse", "HEAD"]);
  await checkout.git(["update-ref", "refs/pull/2/head", second.headSha]);
  await checkout.git(["checkout", "main"]);
  world.github.updatePullRequest(first.repoId, second);
  await review.fetchOrigin();
  const since = page.getByRole("tab", { name: "Only what changed since you reviewed it (D)" });
  await expect(since).toBeVisible();
  await review.open(first.title);
  await review.selectFile("a.rb");
  await since.click();
  const original = page.locator(".original-in-monaco-diff-editor .view-lines");
  await expect(original).toContainText("first_saved");
  await world.runCli(second);
  await expect(page.locator(".top-bar .command")).toContainText(second.title);
  await expect(since).toHaveAttribute("aria-selected", "true");
  await expect(original).toContainText("second_saved");
  await expect(original).not.toContainText("first_saved");
});

test("selecting a merged PR after another commit shows its saved diff with the live title and warning", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await review.selectFile("a.rb");
  await review.checkFile("a.rb");
  await review.open(second.title);

  await world.rewritePullRequest(first, { "a.rb": "class A\n  def final_revision; end\nend\n" });
  await first.checkout.git(["merge", "--ff-only", "feature"]);
  await first.checkout.git(["update-ref", "-d", "refs/pull/1/head"]);
  const liveTitle = "Final merged review";
  world.github.updatePullRequest(first.repoId, { ...first, title: liveTitle,
    baseSha: await first.checkout.git(["rev-parse", "main"]), closedAs: "merged" });
  await review.workbench.openPullRequests();
  await review.pullRequest(first.title).click();
  await expect(page.locator(".review-view .facts")).toContainText("Merged");
  await expect(page.locator("footer")).toContainText("The final head or base branch differs from the displayed diff.");
  await expect(page.locator(".top-bar .command")).toContainText(liveTitle);
  await review.selectFile("a.rb");
  await expect(page.locator(".modified-in-monaco-diff-editor")).toContainText("def go");
  await expect(page.locator(".modified-in-monaco-diff-editor")).not.toContainText("final_revision");
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeDisabled();
  await expect(page.locator(".error-banner")).toHaveCount(0);
  const checkbox = review.file("a.rb").getByRole("checkbox");
  await checkbox.click();
  await expect(checkbox).toHaveAttribute("aria-checked", "true");
  await review.fetchOrigin();
  await expect(page.locator("footer")).toContainText("The final head or base branch differs from the displayed diff.");
});

test("a selected closed PR retains its verified merge base and refreshes to the live review if reopened", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await review.open(second.title);
  await writeFile(join(first.checkout.dir, "unchanged.txt"), "Unrelated base advance\n");
  await first.checkout.git(["add", "unchanged.txt"]);
  await first.checkout.git(["commit", "-m", "Advance only the base"]);
  const baseSha = await first.checkout.git(["rev-parse", "main"]);
  world.github.updatePullRequest(first.repoId, { ...first, baseSha, closedAs: "closed" });
  await review.open(first.title);
  await expect(page.locator(".review-view .facts")).toContainText("Closed");
  await expect(page.locator("footer")).toContainText("Closed. Showing the saved diff, read only.");
  await expect(page.locator("footer")).not.toContainText("The final head or base branch differs from the displayed diff.");
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeDisabled();

  await world.rewritePullRequest(first, { "a.rb": "class A\n  def reopened_revision; end\nend\n" });
  world.github.updatePullRequest(first.repoId, { ...first, baseSha, title: "Reopened live review" });
  await review.fetchOrigin();
  await expect(page.locator(".top-bar .command")).toContainText("Reopened live review");
  await expect(page.locator(".review-view .facts")).not.toContainText("Closed");
  await expect(page.locator("footer")).not.toContainText("The final head or base branch differs from the displayed diff.");
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
  await review.selectFile("a.rb");
  await expect(page.locator(".modified-in-monaco-diff-editor")).toContainText("reopened_revision");
});

test("a saved click preview remains visibly unverified until the live check succeeds", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await review.open(second.title);
  await world.rewritePullRequest(first, { "a.rb": "class A\n  def live_revision; end\nend\n" });
  const failed = deferred();
  world.github.beforeDetails = async (_repo, number) => {
    if (number !== first.number) return;
    await failed.wait;
    throw new Error("Could not verify the current commits");
  };
  try {
    await review.workbench.openPullRequests();
    await review.pullRequest(first.title).click();
    await expect(page.locator("footer")).toContainText("Showing saved diff while checking live commits.");
    await expect(page.locator(".modified-in-monaco-diff-editor")).toContainText("def go");
    failed.release();
    await expect(page.locator(".error-banner")).toContainText("Could not verify the current commits");
    await expect(page.locator("footer")).toContainText("Showing saved diff; refresh to verify live commits.");
    await expect(page.getByRole("button", { name: "Add note (N)" })).toBeDisabled();
    world.github.beforeDetails = undefined;
    await review.open(first.title);
    await expect(page.locator(".modified-in-monaco-diff-editor")).toContainText("live_revision");
    await expect(page.locator("footer")).not.toContainText("Showing saved diff");
    await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
  } finally { failed.release(); }
});
