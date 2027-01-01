import { createServiceClient } from "../src/main/service-client.js";
import type { Page } from "@playwright/test";
import type { GanderApi } from "../src/api.js";
import { test, expect } from "./fixtures/test.js";
import { ReviewDriver } from "./drivers/review.js";

async function controlRecoveryPolls(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const browserWindow: Window = window;
    const setInterval = browserWindow.setInterval.bind(window);
    browserWindow.setInterval = (handler, delay, ...args) => {
      if (typeof handler === "function" && (delay === 15_000 || delay === 30_000)) {
        // Keep Chromium's rendering clock running while the test controls the workbench polls.
        if (delay === 15_000) window.addEventListener("test:service-health", () => handler(...args));
        return 0;
      }
      return setInterval(handler, delay, ...args);
    };
  });
  await page.reload();
}

async function pollServiceHealth(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event("test:service-health")));
}

async function expectListError(page: Page, expected: boolean): Promise<void> {
  await expect.poll(() => page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.some(row => !!row.service.error))).toBe(expected);
}

test("keeps sidebar rows stationary through an outage and recovery", async ({ world }, testInfo) => {
  const repository = await world.addRepository({ repoId: "acme/layout-recovery" });
  const app = await world.launch();
  await controlRecoveryPolls(app.page);
  const review = new ReviewDriver(app.page);
  const checkbox = review.file("b.rb").getByRole("checkbox");
  await review.open(repository.title);
  const before = { checkbox: await checkbox.boundingBox() };
  expect(before.checkbox).not.toBeNull();

  await world.stopService();
  await review.fetchOrigin();
  await expectListError(app.page, true);
  const offline = { checkbox: await checkbox.boundingBox() };
  console.log("Sidebar positions before/offline:", JSON.stringify({ before, offline }));
  expect(offline).toEqual(before);
  await app.page.locator(".review-view").screenshot({ path: testInfo.outputPath("sidebar-offline.png") });

  await checkbox.hover();
  await world.startService();
  await pollServiceHealth(app.page);
  await expectListError(app.page, false);
  const recovered = { checkbox: await checkbox.boundingBox() };
  console.log("Sidebar positions recovered:", JSON.stringify(recovered));
  expect(recovered).toEqual(before);
  await app.page.locator(".review-view").screenshot({ path: testInfo.outputPath("sidebar-recovered.png") });
});

test("keeps the files stationary when recovery adds a pull request", async ({ world }) => {
  test.setTimeout(75_000);
  const repository = await world.addRepository({ repoId: "acme/recovered-list" });
  const { page } = await world.launch();
  await controlRecoveryPolls(page);
  const review = new ReviewDriver(page);
  await review.open(repository.title);
  const checkbox = review.file("b.rb").getByRole("checkbox");
  const before = await checkbox.boundingBox();
  await world.stopService();
  await review.fetchOrigin();
  await expectListError(page, true);
  await checkbox.hover();

  world.github.addPullRequest(repository.repoId, {
    number: 2, title: "New review", baseSha: repository.baseSha, headSha: repository.headSha,
  });
  await world.startService();
  await pollServiceHealth(page);
  await expectListError(page, false);
  await expect.poll(async () => (await page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.refreshInbox())).rows.length, { timeout: 40_000, intervals: [1000] }).toBe(2);
  expect(await checkbox.boundingBox()).toEqual(before);
  await expect(review.pullRequest("New review")).toBeHidden();
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
  await review.checkFile("b.rb");
  await review.expectProgress(1, 2);
  expect(await checkbox.boundingBox()).toEqual(before);

  await review.fetchOrigin();
  await review.workbench.openPullRequests();
  await expect(review.pullRequest("New review")).toBeVisible();
});

test("keeps both repositories in the global inbox when a checkout changes during an outage", async ({ world }) => {
  const first = await world.addRepository({ repoId: "acme/first", title: "First review" });
  const second = await world.addRepository({ repoId: "acme/second", title: "Second review" });
  const { page } = await world.launch();
  await controlRecoveryPolls(page);
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await world.stopService();
  await review.fetchOrigin();
  await expectListError(page, true);
  await review.workbench.selectRepository(second.repoId);
  await expect(page.getByRole("button", { name: "Refresh local changes" })).toBeEnabled();
  await review.workbench.openPullRequests();
  await expectListError(page, true);
  await expect(review.pullRequest(first.title)).toBeVisible();
  await world.startService();
  await pollServiceHealth(page);
  await expect(review.pullRequest(second.title)).toBeVisible();
});

test("keeps a failed first repository listing separate from a successful one", async ({ world }) => {
  const first = await world.addRepository({ repoId: "example/first-list", title: "First repository review" });
  const second = await world.addRepository({ repoId: "example/second-list", title: "Second repository review" });
  world.github.unavailableRepositories.add(second.repoId);
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  await expect(review.pullRequest(first.title)).toBeVisible();
  const problem = page.locator(".pulls-view .problem p").filter({ hasText: "GitHub did not answer for second-list." });
  await expect(problem).toBeVisible();
  await expect(problem).toHaveAttribute("title", /Repository unavailable/);
  const firstRead = await page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot());
  expect(firstRead.rows.map(row => [row.repoId, row.pr.title])).toEqual([[first.repoId, first.title]]);
  await expect(review.pullRequest(second.title)).toHaveCount(0);
  world.github.unavailableRepositories.delete(second.repoId);
  await page.getByRole("button", { name: "Check for changes now" }).click();
  await page.locator(".top-bar").hover();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(review.pullRequest(second.title)).toBeVisible();
});

test("keeps cached reads, rejects offline writes, and refreshes authoritatively after recovery", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/service-recovery" });
  const app = await world.launch();
  await controlRecoveryPolls(app.page);
  const review = new ReviewDriver(app.page);
  const status = app.page.locator("footer").getByRole("status");
  const error = app.page.locator(".error-banner");

  await review.open(repository.title);
  await review.checkFile("a.rb");
  await world.stopService();
  world.uncheckFileInService(repository, "a.rb");

  await review.fetchOrigin();
  await expect(status).toContainText("Service unreachable · showing cached review");
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");

  await review.file("b.rb").getByRole("checkbox").click();
  await expect(error).toContainText("This change was not saved and will not be retried.");
  await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");

  await world.startService();
  await review.fetchOrigin();
  await expect(status).toContainText("Service connected");
  await expect(error).toHaveCount(0);
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
  await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");

  await review.file("b.rb").getByRole("checkbox").click();
  await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
});

test("refreshes pull requests after an outage when a checked file has changed", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/service-recovery" });
  const app = await world.launch();
  await controlRecoveryPolls(app.page);
  const review = new ReviewDriver(app.page);

  await review.open(repository.title);
  await review.checkFile("a.rb");
  await world.stopService();
  await review.fetchOrigin();
  await expectListError(app.page, true);

  await world.rewritePullRequest(repository, { "a.rb": "class A\n  def changed; end\nend\n" });
  await world.startService();
  await review.fetchOrigin();
  await expect(review.pullRequest(repository.title)).toHaveCount(1);
  await expectListError(app.page, false);

  await review.fetchOrigin();
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
  await review.checkFile("a.rb");
});

test("reconnects the open review and pull request list on the health poll", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/automatic-recovery" });
  const app = await world.launch();
  await controlRecoveryPolls(app.page);
  const review = new ReviewDriver(app.page);
  const status = app.page.locator("footer").getByRole("status");
  const error = app.page.locator(".error-banner");
  const check = review.file("b.rb").getByRole("checkbox");

  await review.open(repository.title);
  await review.checkFile("a.rb");
  await world.stopService();
  await review.fetchOrigin();
  await expectListError(app.page, true);
  await expect(status).toContainText("Service unreachable · showing cached review");
  world.uncheckFileInService(repository, "a.rb");

  await check.click();
  await expect(error).toContainText("This change was not saved and will not be retried.");
  await check.click();
  await expect(error).toContainText("showing cached service data");
  await world.startService();
  await pollServiceHealth(app.page);
  await expect(review.pullRequest(repository.title)).toHaveCount(1);
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
  await expect(status).toContainText("Service connected");
  await expectListError(app.page, false);
  await expect(error).toHaveCount(0);
  await expect(check).toHaveAttribute("aria-checked", "false");
  await review.checkFile("b.rb");
});

test("recovers a renderer that did not observe the shared client's outage", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/missed-outage" });
  const app = await world.launch();
  await controlRecoveryPolls(app.page);
  const review = new ReviewDriver(app.page);
  const status = app.page.locator("footer").getByRole("status");
  const check = review.file("a.rb").getByRole("checkbox");

  await review.open(repository.title);
  await review.checkFile("a.rb");
  await expect(status).toContainText("Service connected");
  await world.stopService();
  // Exercise the same main-process client from outside this renderer's store,
  // as a health poll or list request from another window would.
  await expect(app.page.evaluate(
    (repoId) => (window as unknown as { gander: GanderApi }).gander.serviceStatus(repoId),
    repository.repoId,
  )).resolves.toMatchObject({ state: "unreachable" });
  await expect(status).toContainText("Service connected");
  world.uncheckFileInService(repository, "a.rb");

  await world.startService();
  await pollServiceHealth(app.page);
  await expect(check).toHaveAttribute("aria-checked", "false");
  await review.checkFile("b.rb");
});

test("a stale window shows a checkoff saved by another client without overwriting it", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/conditional-check" });
  const app = await world.launch();
  await controlRecoveryPolls(app.page);
  const review = new ReviewDriver(app.page);
  await review.open(repository.title);
  const displayed = await app.page.evaluate(
    ({ repoId, number }) => (window as unknown as { gander: GanderApi }).gander.cachedPr(repoId, number),
    { repoId: repository.repoId, number: repository.number },
  );
  const file = displayed!.files.find(file => file.path === "a.rb")!;
  const other = createServiceClient(() => ({ url: world.serviceUrl, token: world.serviceToken }));
  const saved = await other.putFileState(repository.repoId, repository.number, {
    checked: true, path: file.path, baseHash: file.baseHash, headHash: file.headHash,
    baseContent: file.baseContent, headContent: file.headContent, machine: "other-client", expected: null,
  });
  const checkbox = review.file("a.rb").getByRole("checkbox");
  await expect(checkbox).toHaveAttribute("aria-checked", "false");
  await checkbox.click();
  await expect(app.page.locator(".error-banner")).toContainText("changed elsewhere");
  await expect(checkbox).toHaveAttribute("aria-checked", "true");
  expect((await other.getReview(repository.repoId, repository.number)).files).toEqual([saved]);
});
