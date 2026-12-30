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
  return page.evaluate(() => [".pull-section", ".files-section", ".work-surface"].map((selector) => {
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
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.open(second.title);
  await expect(review.file("second.txt")).toBeVisible();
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
  await expect(page.locator(".pull-section header > span")).toHaveText("3");
  expect(await row.boundingBox()).toEqual(box);

  // Dismissing the error while the click is in flight leaves the same hit target.
  await banner.getByRole("button", { name: "Dismiss" }).evaluate((element: HTMLButtonElement) => element.click());
  await expect(banner).toHaveCount(0);
  expect(await layout(page)).toEqual(initial);
  await page.mouse.up();
  await expect(page.locator(".context-title")).toContainText(first.title);
  await expect(row).toHaveAttribute("aria-selected", "true");
  expect(await layout(page)).toEqual(initial);
  await page.mouse.move(box.x + box.width + 30, box.y);
  await expect(review.pullRequest("Newly opened review")).toBeVisible();
});

test("selects immediately, shows cached files while refreshing, and keeps the latest click", async ({ world }, testInfo) => {
  const { first, second } = await twoPullRequests(world);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await review.workbench.openPullRequests();
  const firstRow = review.pullRequest(first.title);
  const secondRow = review.pullRequest(second.title);
  await expect(firstRow).toBeVisible();
  const firstGate = deferred();
  const repeatGate = deferred();
  let gate = firstGate;
  world.github.beforeDetails = (_repo, number) => number === first.number ? gate.wait : undefined;
  const listCalls = world.github.requestsFor(first.repoId);
  try {
    const unselectedBackground = await firstRow.evaluate((row) => getComputedStyle(row).backgroundColor);
    const selectedMs = await timeFromClick(firstRow, '.sw-item[aria-selected="true"]');
    expect(selectedMs).toBeLessThan(100);
    expect(await firstRow.evaluate((row) => getComputedStyle(row).backgroundColor)).not.toBe(unselectedBackground);
    await expect.poll(() => world.github.detailRequestsFor(first.repoId, first.number)).toBe(1);
    await secondRow.click();
    await expect(review.file("second.txt")).toBeVisible();
    await expect(page.getByRole("button", { name: "Fetch origin" })).toBeEnabled();
    firstGate.release();
    // The superseded request has finished in main, but must never replace the visible review.
    await expect.poll(() => page.evaluate(async ({ repoId, number }) => {
      const api = (window as unknown as { gander: GanderApi }).gander;
      return (await api.cachedPr(repoId, number))?.pr.number;
    }, { repoId: first.repoId, number: first.number })).toBe(first.number);
    await expect(page.locator(".context-title")).toContainText(second.title);
    await expect(secondRow).toHaveAttribute("aria-selected", "true");

    // Open the first review authoritatively, then leave and return with GitHub held.
    await firstRow.click();
    await expect(review.file("a.rb")).toBeVisible();
    await expect(page.getByText("Opening #1…")).toHaveCount(0);
    await secondRow.click();
    await expect(review.file("second.txt")).toBeVisible();
    await expect(page.getByText("Opening #2…")).toHaveCount(0);

    world.uncheckFileInService(first, "a.rb");
    gate = repeatGate;
    const cachedMs = await timeFromClick(firstRow, '.tnode .fname', 'a.rb');
    expect(cachedMs).toBeLessThan(200);
    await expect(page.getByText("Opening #1…")).toBeVisible();
    const checkbox = review.file("a.rb").getByRole("checkbox");
    await checkbox.click();
    await expect(page.locator(".error-banner")).toContainText("showing cached service data");
    await expect(checkbox).toHaveAttribute("aria-checked", "false");
    repeatGate.release();
    await expect(page.getByText("Opening #1…")).toHaveCount(0);
    await review.checkFile("a.rb");
    expect(world.github.requestsFor(first.repoId)).toBe(listCalls);
    await testInfo.attach("switch timings", { body: JSON.stringify({ selectedMs, cachedMs }), contentType: "application/json" });
  } finally {
    firstGate.release();
    repeatGate.release();
  }
});

test("keeps separate drafts across cached failures, modes, and command-line targets", async ({ world }) => {
  const { first, second } = await twoPullRequests(world);
  const otherRepo = await world.addRepository({ repoId: "acme/other-draft", title: "Other repository review" });
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  const addNote = page.locator(".context-toolbar").getByRole("button", { name: "Add note (N)" });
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
  const title = page.locator(".context-title");
  try {
    await row.click();
    await expect(row).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Opening #2…")).toBeVisible();
    await expect(title).toContainText(second.title);
    await expect(composer).toHaveCount(0);

    failing.release();
    await expect(page.locator(".error-banner")).toContainText("failed after displaying");
    await expect(title).toContainText(second.title);
    await expect(composer).toHaveCount(0);

    world.github.beforeDetails = undefined;
    await firstRow.click();
    await expect(title).toContainText(first.title);
    await expect(draft).toHaveValue(text);
    await expect(composer).toContainText("a.rb:1");

    await row.click();
    await expect(title).toContainText(second.title);
    await addNote.click();
    await expect(draft).toHaveValue("");
    await expect(composer).toContainText("second.txt:1");
    const otherText = "An independent draft on the second review";
    await draft.fill(otherText);

    await firstRow.click();
    await expect(title).toContainText(first.title);
    await expect(draft).toHaveValue(text);

    await world.runCli(otherRepo);
    await expect(title).toContainText(otherRepo.title);
    await expect(composer).toHaveCount(0);
    await world.runCli(first, join(world.root, "cli-return"));
    await expect(title).toContainText(first.title);
    await expect(draft).toHaveValue(text);
    await expect(composer).toContainText("a.rb:1");

    await page.getByRole("button", { name: "Explorer", exact: true }).click();
    await expect(page.getByRole("button", { name: "Refresh local changes" })).toBeEnabled();
    await expect(composer).toHaveCount(0);
    await review.workbench.openPullRequests();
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
    expect(saved).toMatchObject({ path: "a.rb", line: 1 });

    await row.click();
    await expect(draft).toHaveValue(otherText);
    await composer.getByRole("button", { name: "Cancel" }).click();
    await expect(composer).toHaveCount(0);
    await firstRow.click();
    await expect(title).toContainText(first.title);
    await expect(composer).toHaveCount(0);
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
    await expect(page.getByText("Opening #1…")).toHaveCount(0);
    const count = world.github.detailRequestsFor(pr.repoId, pr.number);
    if (closedAs === "merged") {
      await world.rewritePullRequest(pr, { "a.rb": "class A\n  def final_revision; end\nend\n" });
      await pr.checkout.git(["merge", "--ff-only", "feature"]);
    }
    await pr.checkout.git(["update-ref", "-d", "refs/pull/1/head"]);
    world.github.updatePullRequest(pr.repoId, {
      number: pr.number, title: pr.title, baseSha: await pr.checkout.git(["rev-parse", "main"]), headSha: pr.headSha, closedAs,
    });
    for (let poll = 1; poll <= 2; poll++) {
      await page.evaluate(() => window.dispatchEvent(new Event("test:review-poll")));
      await expect.poll(() => world.github.detailRequestsFor(pr.repoId, pr.number)).toBe(count + poll);
      await expect(page.locator(".context-toolbar")).toContainText(closedAs === "merged" ? "Merged" : "Closed");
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
