import { readFile, writeFile } from "node:fs/promises";
import type { Page, TestInfo } from "@playwright/test";
import type { GanderApi } from "../src/api.js";
import type { InboxEntry } from "@gander/shared";
import { ReviewDriver } from "./drivers/review.js";
import { McpDriver } from "./drivers/mcp.js";
import { test, expect } from "./fixtures/test.js";

const snapshot = (page: Page) => page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot());
const refresh = (page: Page) => page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.refreshInbox("force"));
const row = (page: Page, repoId: string, number = 1) => page.locator(`.pull-row[data-inbox-key='${JSON.stringify([repoId, number])}']`);
const top = (page: Page) => page.locator(".top-bar .command");
const list = (page: Page) => page.locator(".pulls-view");
const files = (page: Page) => page.locator(".review-view");
const capture = (page: Page, info: TestInfo, name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) });
const source = Array.from({ length: 90 }, (_, i) => `// unchanged context ${i}`).join("\n");

test("plain pull request list shows facts, progress and newest creation first", async ({ world }, info) => {
  const fixtures = [
    { title: "Refresh search results", requestedReviewers: ["e2e-reviewer"], label: null },
    { title: "Improve the checkout menu", opinionatedReviews: ["CHANGES_REQUESTED"], label: "Changes requested" },
    { title: "Update repository settings", opinionatedReviews: ["APPROVED"], label: "Approved" },
    { title: "Add file history", draft: true, label: "Draft" },
    { title: "Normalize review metadata", label: "Ready for review" },
    { title: "Tidy the command palette", label: null },
  ];
  const repositories = [];
  for (const [index, fixture] of fixtures.entries()) {
    const repo = await world.addRepository({ repoId: `example/project-${index}`, title: fixture.title });
    repositories.push(repo);
    world.github.updatePullRequest(repo.repoId, { ...repo, ...fixture, number: 1, createdAt: `2026-01-0${6 - index}T00:00:00Z`, updatedAt: `2026-02-0${index + 1}T00:00:00Z`, user: { login: ["mira", "rafael", "sam", "alex", "lena", "tariq"][index]!, name: ["Mira Quill", "Rafael Chen", "Sam Patel", "Alex Brooks", "Lena Moss", "Tariq Reed"][index]! }, checks: index === 1 ? "FAILURE" : null });
  }
  const handoff = repositories[4]!;
  const response = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(handoff.repoId)}/1/handoff`, { method: "PUT", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ expectedRevision: 0, headSha: handoff.headSha, by: "fixture-agent", message: null }) });
  expect(response.ok).toBe(true);
  const app = await world.launch();
  const page = app.page;
  await expect(page.locator(".pull-row")).toHaveCount(fixtures.length);
  await expect(page.locator(".pull-row .title")).toHaveText(fixtures.map(fixture => fixture.title));
  await expect(top(page)).toContainText("6 open");
  for (const [index, fixture] of fixtures.entries()) {
    const pull = row(page, repositories[index]!.repoId);
    if (fixture.label) await expect(pull.locator(".row-label")).toHaveText(fixture.label);
    else await expect(pull.locator(".row-label")).toHaveCount(0);
    await expect(pull.locator(".progress")).toHaveText("0/2");
  }
  await page.keyboard.press("Control+e");
  await expect(page.getByRole("option").locator(".title")).toHaveText(fixtures.map(fixture => fixture.title));
  await page.keyboard.press("Escape");
  const review = new ReviewDriver(page);
  await review.open(fixtures[0]!.title);
  await review.checkFile("a.rb");
  await review.workbench.openPullRequests();
  await refresh(page);
  await page.locator(".top-bar .command").hover();
  await expect.poll(async () => (await snapshot(page)).rows[0]?.progress.done).toBe(1);
  await review.open(fixtures[0]!.title);
  await review.checkFile("b.rb");
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(row(page, repositories[1]!.repoId)).toBeFocused();
  await expect(top(page)).toContainText("No pull request open");
  await expect(row(page, repositories[0]!.repoId).getByRole("img", { name: "Review finished" })).toBeVisible();
  for (const theme of ["Gander Dark", "Gander Light"]) {
    await page.getByRole("button", { name: "Editor settings" }).click();
    await page.getByLabel("Color theme").selectOption(theme);
    await page.getByRole("button", { name: "Close settings" }).click();
    for (const width of [1400, 1261]) {
      await page.setViewportSize({ width, height: 900 });
      await capture(page, info, `plain-${width}-${theme === "Gander Dark" ? "dark" : "light"}`);
    }
  }
});

test("pull request numbers use only the accent and semibold weight in every theme and row state", async ({ world }, info) => {
  const first = await world.addRepository({ repoId: "example/atlas", title: "Review search behavior" });
  const second = await world.addRepository({ repoId: "example/beacon", title: "Review checkout behavior" });
  const third = await world.addRepository({ repoId: "example/cedar", title: "Review notification behavior" });
  const app = await world.launch();
  const page = app.page;
  const review = new ReviewDriver(page);
  const checkNumber = async (scope: ReturnType<Page["locator"]>) => {
    const number = scope.locator(".pull-request-number");
    await expect(number).toHaveText("#1");
    const style = await number.evaluate(el => {
      const computed = getComputedStyle(el);
      const parent = getComputedStyle(el.parentElement!);
      const reference = document.createElement("span");
      reference.style.color = "var(--accent)";
      el.append(reference);
      const accent = getComputedStyle(reference).color;
      reference.remove();
      return { color: computed.color, accent, weight: computed.fontWeight, size: computed.fontSize, parentSize: parent.fontSize, parentColor: parent.color };
    });
    expect(style.color).toBe(style.accent);
    expect(style.weight).toBe("600");
    expect(style.size).toBe(style.parentSize);
    expect(style.parentColor).not.toBe(style.accent);
  };
  await review.open(first.title);
  for (const theme of ["Catppuccin Mocha", "Gander Dark", "Gander Light"]) {
    await page.getByRole("button", { name: "Editor settings" }).click();
    await page.getByLabel("Color theme").selectOption(theme);
    await page.getByRole("button", { name: "Close settings" }).click();
    await checkNumber(top(page));
    await review.workbench.openPullRequests();
    const selected = row(page, first.repoId), hovered = row(page, second.repoId), focused = row(page, third.repoId);
    await expect(selected).toHaveClass(/selected/);
    const heights = await page.locator(".pull-row").evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
    await hovered.hover();
    await focused.focus();
    await expect(focused).toBeFocused();
    for (const item of [selected, hovered, focused]) await checkNumber(item);
    expect(await page.locator(".pull-row").evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height))).toEqual(heights);
    await capture(page, info, `number-list-${theme.replaceAll(" ", "-")}`);
    await page.keyboard.press("Control+e");
    const options = page.getByRole("option");
    await expect(options).toHaveCount(3);
    await options.nth(1).hover();
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
    await checkNumber(options.nth(1));
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(2)).toHaveAttribute("aria-selected", "true");
    await checkNumber(options.nth(2));
    await capture(page, info, `number-picker-${theme.replaceAll(" ", "-")}`);
    await page.keyboard.press("Escape");
    await page.keyboard.press("q");
  }
});

test("reviews forty pull requests across twelve repositories in the workbench", async ({ world }, info) => {
  test.setTimeout(180_000);
  const repositories = [];
  for (let i = 0; i < 12; i++) {
    const path = "0-first.ts";
    const nested = i === 1 ? Object.fromEntries(Array.from({ length: 27 }, (_, n) => [`src/folder-${n % 6}/components/feature-${n}.ts`, "export const value = 1;\n"])) : {};
    const repository = await world.addRepository({ repoId: `example/project-${i}`, title: `Review preference changes in project ${i}`,
      baseFiles: { [path]: source, ...nested }, featureFiles: { [path]: source.replace("// unchanged context 23", `const changedPreference${i} = true;`), ...Object.fromEntries(Object.keys(nested).map(path => [path, "export const value = 2;\n"])) } });
    repositories.push(repository);
    const pr = { number: 1, title: repository.title, headSha: repository.headSha, baseSha: repository.baseSha,
      requestedReviewers: i < 4 ? ["e2e-reviewer"] : [], checks: i === 1 ? "FAILURE" : "SUCCESS", updatedAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z` };
    world.github.updatePullRequest(repository.repoId, pr);
    for (let number = 2; number <= (i < 4 ? 4 : 3); number++) {
      await repository.checkout.git(["update-ref", `refs/pull/${number}/head`, repository.headSha]);
      world.github.addPullRequest(repository.repoId, { ...pr, number, title: `Project ${i} change ${number}`, requestedReviewers: [], draft: number === 3 });
    }
  }
  const first = repositories[0]!, second = repositories[1]!;
  const app = await world.launch();
  let page = app.page;
  await expect(page.locator(".pull-row")).toHaveCount(40, { timeout: 60_000 });
  await expect(top(page)).toContainText("No pull request open");
  await expect(top(page)).toContainText("40 open");
  await expect(files(page)).toBeHidden();
  const scroller = page.locator(".pulls-view .list");
  await row(page, second.repoId).scrollIntoViewIfNeeded();
  const savedScroll = await scroller.evaluate(element => element.scrollTop);
  const clicked = (await row(page, second.repoId).boundingBox())!;
  await page.mouse.click(clicked.x + clicked.width / 2, clicked.y + clicked.height / 2);
  await expect(files(page)).toBeVisible();
  await page.keyboard.press("q");
  await expect(list(page)).toBeVisible();
  await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBe(savedScroll);
  const filter = page.getByRole("textbox", { name: "Filter pull requests" });
  await filter.fill("project-0");
  await expect(page.locator(".pull-row")).toHaveCount(4);
  await row(page, first.repoId).click();
  await expect(files(page)).toBeVisible();
  await expect(list(page)).toBeHidden();
  await expect(top(page)).toContainText(first.title);
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
  const selectedFile = files(page).locator('.tnode[title="b.rb"]');
  await selectedFile.click();
  await expect(selectedFile).toHaveClass(/sel/);
  await page.keyboard.press("q");
  await expect(list(page)).toBeVisible();
  await expect(filter).toHaveValue("project-0");
  await expect(page.locator(".pull-row")).toHaveCount(4);
  await page.keyboard.press("q");
  await expect(files(page)).toBeVisible();
  await expect(selectedFile).toHaveClass(/sel/);
  await page.keyboard.press("Control+e");
  const picker = page.getByRole("combobox", { name: "Search pull requests" });
  await picker.fill(second.title);
  await page.getByRole("option").filter({ has: page.locator(".title").filter({ hasText: new RegExp(`^${second.title}$`) }) }).click();
  await expect(top(page)).toHaveAttribute("data-inbox-key", JSON.stringify([second.repoId, second.number]));
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
  await expect(files(page).locator(".facts")).toContainText("Checks failed");
  await expect(page.locator(".finish-bar .count")).toContainText("0/30 files reviewed");
  await page.getByRole("button", { name: /Back to project-0/ }).click();
  await expect(top(page)).toContainText(first.title);
  await expect(selectedFile).toHaveClass(/sel/);

  await page.getByRole("button", { name: "Add note (N)" }).click();
  await page.getByRole("textbox", { name: "Note text" }).fill("A draft kept across a restart");
  await app.restart();
  page = app.page;
  await expect(top(page)).toContainText(first.title);
  await expect(files(page).locator('.tnode[title="b.rb"]')).toHaveClass(/sel/);
  await expect(page.getByRole("textbox", { name: "Note text" })).toHaveValue("A draft kept across a restart");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Note text" })).toHaveCount(0);

  await page.getByRole("button", { name: "Move or change Review Files" }).click();
  await page.getByRole("menuitem", { name: "Move to Right Side" }).click();
  await expect(page.locator('[data-host="review"]')).toHaveClass(/right/);
  await app.restart();
  page = app.page;
  await expect(page.locator('[data-host="review"]')).toHaveClass(/right/);
  await page.getByRole("button", { name: "Move or change Review Files" }).click();
  await page.getByRole("menuitem", { name: "Reset Panel Layout" }).click();
  await expect(page.locator('[data-host="review"]')).toHaveClass(/left/);

  for (const theme of ["Gander Dark", "Gander Light"]) {
    await page.getByRole("button", { name: "Editor settings" }).click();
    await page.getByLabel("Color theme").selectOption(theme);
    await page.getByRole("button", { name: "Close settings" }).click();
    for (const width of [1400, 2560]) {
      await page.setViewportSize({ width, height: 900 });
      await capture(page, info, `${theme}-${width}-review`);
      await page.keyboard.press("q");
      await capture(page, info, `${theme}-${width}-list`);
      await page.keyboard.press("q");
    }
  }

  await page.keyboard.press("q");
  await expect(list(page)).toBeVisible();
  await page.getByRole("textbox", { name: "Filter pull requests" }).fill("");
  const firstRow = row(page, first.repoId);
  await firstRow.hover();
  await firstRow.focus();
  const before = await firstRow.boundingBox();
  world.github.unavailableRepositories.add(first.repoId);
  await refresh(page);
  expect(await firstRow.boundingBox()).toEqual(before);
  world.github.unavailableRepositories.delete(first.repoId);
  await refresh(page);
  expect(await firstRow.boundingBox()).toEqual(before);
  await world.stopService();
  await refresh(page);
  expect(await firstRow.boundingBox()).toEqual(before);
  await world.startService();
  await refresh(page);
  expect(await firstRow.boundingBox()).toEqual(before);
  expect((await snapshot(page)).rows).toHaveLength(40);
});

test("accepts answers explicitly and reopens the exact completed review", async ({ world }) => {
  const first = await world.addRepository({ repoId: "example/first", title: "First named review" });
  const second = await world.addRepository({ repoId: "example/second", title: "Second named review" });
  for (const repository of [first, second]) world.github.updatePullRequest(repository.repoId, { number: repository.number, title: repository.title,
    headSha: repository.headSha, baseSha: repository.baseSha, requestedReviewers: ["e2e-reviewer"] });
  const app = await world.launch();
  const page = app.page;
  const review = new ReviewDriver(page);
  await review.open(first.title);
  await review.selectFile("a.rb");
  await review.addNote("Explain the changed branch");
  const agent = await new McpDriver(world.serviceUrl, world.serviceToken).connect();
  try {
    const notes = await agent.notes(first.repoId, "feature");
    await agent.markAddressed(notes.notes[0]!.id, "The branch is needed for the fixture");
    await review.fetchOrigin();
    const answer = files(page).getByRole("checkbox", { name: "Accept answer" });
    await expect(answer).toBeVisible();
    await review.checkFile("a.rb");
    await review.checkFile("b.rb");
    await expect(answer).toHaveAttribute("aria-checked", "false");
    await expect(page.getByRole("button", { name: "Finish", exact: true })).toHaveCount(0);
    await answer.click();
    await expect(page.getByRole("checkbox", { name: "Answer accepted" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("button", { name: "Finish", exact: true })).toBeEnabled();
    const entry = async () => {
      const response = await fetch(`${world.serviceUrl}/api/inbox`, { method: "POST", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ repositories: [{ repoId: first.repoId, prNumbers: [first.number] }] }) });
      expect(response.ok).toBe(true);
      const { entries } = await response.json() as { entries: InboxEntry[] };
      return entries[0];
    };
    // The displayed ticks must be confirmed by the service, even when they changed elsewhere.
    world.uncheckFileInService(first, "a.rb");
    await page.getByRole("button", { name: "Finish", exact: true }).click();
    await expect(top(page)).toContainText(first.title);
    await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
    expect((await entry())?.finish).toBeNull();
    await review.checkFile("a.rb");
    await page.getByRole("button", { name: "Finish", exact: true }).click();
    await expect(list(page)).toBeVisible();
    await expect(row(page, second.repoId)).toBeFocused();
    await expect.poll(async () => (await entry())?.finish?.headSha).toBe(first.headSha);
    await review.open(first.title);
    await page.getByRole("button", { name: "Reopen", exact: true }).click();
    await expect.poll(async () => (await entry())?.finish).toBeNull();
    await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
    expect((await agent.notes(first.repoId, "feature")).noteCounts.resolved).toBe(1);
  } finally { await agent.close(); }
});

test("a new handoff on a finished review restores Finish without discarding ticks", async ({ world }) => {
  const repo = await world.addRepository({ repoId: "example/new-handoff", title: "Review another handoff" });
  const app = await world.launch();
  const page = app.page;
  const review = new ReviewDriver(page);
  await review.open(repo.title);
  await review.checkFile("a.rb");
  await review.checkFile("b.rb");
  const finish = () => page.getByRole("button", { name: "Finish", exact: true });
  await finish().click();
  await expect(top(page)).toContainText("No pull request open");
  await expect(row(page, repo.repoId).getByRole("img", { name: "Review finished" })).toBeVisible();
  const response = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(repo.repoId)}/1/handoff`, { method: "PUT", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ expectedRevision: 0, headSha: repo.headSha, by: "fixture-agent", message: null }) });
  expect(response.ok).toBe(true);
  // Open before a bulk refresh can read the new handoff.
  await review.open(repo.title);
  await expect(finish()).toBeEnabled();
  await expect(page.locator(".finish-bar .count")).toContainText("2/2 files reviewed");
  await review.workbench.openPullRequests();
  await page.locator(".top-bar .command").focus();
  await page.mouse.move(1000, 100);
  await refresh(page);
  await expect(row(page, repo.repoId).locator(".row-label")).toHaveText("Ready for review");
  await expect(row(page, repo.repoId).locator(".progress")).toHaveText("2/2");
  await expect(row(page, repo.repoId).getByRole("img", { name: "Review finished" })).toHaveCount(0);
  await review.open(repo.title);
  await expect(finish()).toBeEnabled();
  await finish().click();
  await expect(top(page)).toContainText("No pull request open");
  await expect(row(page, repo.repoId).getByRole("img", { name: "Review finished" })).toBeVisible();
  await expect(row(page, repo.repoId).locator(".row-label")).toBeHidden();
  await page.locator(".top-bar .command").focus();
  await page.mouse.move(1000, 100);
  await expect(row(page, repo.repoId).locator(".row-label")).toHaveCount(0);
});

test("Finish keeps a handoff-filtered row and the focused following row in place", async ({ world }) => {
  const first = await world.addRepository({ repoId: "example/filtered-first", title: "First active handoff" });
  const next = await world.addRepository({ repoId: "example/filtered-next", title: "Next active handoff" });
  for (const repo of [first, next]) {
    const response = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(repo.repoId)}/1/handoff`, { method: "PUT", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ expectedRevision: 0, headSha: repo.headSha, by: "fixture-agent", message: null }) });
    expect(response.ok).toBe(true);
  }
  const app = await world.launch();
  const page = app.page;
  const review = new ReviewDriver(page);
  await page.getByRole("textbox", { name: "Filter pull requests" }).fill("Ready for review");
  await expect(page.locator(".pull-row")).toHaveCount(2);
  await review.open(first.title);
  await review.checkFile("a.rb");
  await review.checkFile("b.rb");
  await review.workbench.openPullRequests();
  const following = row(page, next.repoId);
  await following.hover();
  const before = await following.boundingBox();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(top(page)).toContainText("No pull request open");
  await expect(following).toBeFocused();
  await expect(row(page, first.repoId).getByRole("img", { name: "Review finished" })).toBeVisible();
  await expect(row(page, first.repoId).locator(".row-label")).toBeHidden();
  expect(await following.boundingBox()).toEqual(before);
  await page.locator(".top-bar .command").focus();
  await page.mouse.move(1000, 100);
  await expect(row(page, first.repoId)).toHaveCount(0);
  await expect(following).toBeVisible();
});

test("zero-file Finish against an older service lasts only for the running session", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "example/zero-file", title: "No changed files" });
  await repository.checkout.git(["update-ref", "refs/pull/1/head", repository.baseSha]);
  world.github.updatePullRequest(repository.repoId, { number: 1, title: repository.title, headSha: repository.baseSha, baseSha: repository.baseSha, requestedReviewers: ["e2e-reviewer"] });
  await world.restartService({ version: "0.11.2" });
  const app = await world.launch();
  let page = app.page;
  await row(page, repository.repoId).click();
  await expect(top(page)).toContainText(repository.title);
  await expect(page.getByRole("button", { name: "Finish", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(list(page)).toBeVisible();
  await expect.poll(async () => (await snapshot(page)).rows[0]?.progress.finished).toBe(true);
  expect(await page.getByRole("button", { name: "Reopen", exact: true }).count()).toBe(0);
  await app.restart();
  page = app.page;
  await expect(list(page)).toBeVisible();
  await expect.poll(async () => (await snapshot(page)).rows[0]?.progress.finished).toBe(false);
});

test("resumes the same line and unfolded diff context after switching reviews and restarting", async ({ world }) => {
  const path = "long-review.ts";
  const original = Array.from({ length: 160 }, (_, index) => `// original line ${index + 1}`).join("\n");
  const changed = original.replace("// original line 26", "// changed line 26").replace("// original line 126", "// changed line 126");
  const first = await world.addRepository({ repoId: "example/reading-place", title: "Read a long diff", baseFiles: { [path]: original }, featureFiles: { [path]: changed } });
  const second = await world.addRepository({ repoId: "example/other-reading-place", title: "Another review to read" });
  const app = await world.launch();
  let page = app.page;
  let review = new ReviewDriver(page);
  await review.open(first.title);
  await review.selectFile(path);
  const hidden = () => page.locator(".monaco-diff-editor .modified .diff-hidden-lines .center");
  await expect.poll(() => hidden().count()).toBeGreaterThan(1);
  const before = await hidden().count();
  await hidden().first().click();
  await expect.poll(() => hidden().count()).toBeLessThan(before);
  const remaining = await hidden().count();
  await page.locator(".monaco-diff-editor .modified .view-line").filter({ hasText: "changed line 26" }).click();
  await page.locator(".filehead").getByRole("button", { name: "Add note (N)" }).click();
  await expect(page.getByRole("form", { name: "New note" })).toContainText(`${path}:26`);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Close notes" }).click();
  await review.open(second.title);
  await page.getByRole("button", { name: /Back to reading-place/ }).click();
  await expect(review.file(path)).toHaveClass(/sel/);
  await expect(hidden()).toHaveCount(remaining);
  await page.locator(".filehead").getByRole("button", { name: "Add note (N)" }).click();
  await expect(page.getByRole("form", { name: "New note" })).toContainText(`${path}:26`);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Close notes" }).click();
  await app.restart();
  page = app.page;
  review = new ReviewDriver(page);
  await expect(top(page)).toContainText(first.title);
  await expect(review.file(path)).toHaveClass(/sel/);
  await expect(hidden()).toHaveCount(remaining);
  await page.locator(".filehead").getByRole("button", { name: "Add note (N)" }).click();
  await expect(page.getByRole("form", { name: "New note" })).toContainText(`${path}:26`);
});

for (const closedAs of ["merged", "closed"] as const) {
  test(`returns to the list when the last review was ${closedAs} while Gander was closed`, async ({ world }) => {
    const first = await world.addRepository({ repoId: "example/last-review", title: "Last open review" });
    const next = await world.addRepository({ repoId: "example/still-open", title: "Review still open" });
    const app = await world.launch();
    await new ReviewDriver(app.page).open(first.title);
    await app.close(false);
    world.github.updatePullRequest(first.repoId, { number: first.number, title: first.title, headSha: first.headSha, baseSha: first.baseSha, closedAs });
    await app.launch();
    await expect(top(app.page)).toContainText("No pull request open");
    await expect(row(app.page, next.repoId)).toBeVisible();
    await expect(app.page.locator(".review-editor")).toHaveCount(0);
  });
}

for (const anotherRepository of [true, false]) {
  test(`returns to the list when the saved repository was removed with ${anotherRepository ? "another repository" : "no repositories"} left`, async ({ world }) => {
    const first = await world.addRepository({ repoId: "example/removed-review", title: "Previously open review" });
    const next = anotherRepository ? await world.addRepository({ repoId: "example/remaining-review", title: "Remaining review" }) : null;
    const app = await world.launch();
    await new ReviewDriver(app.page).open(first.title);
    await app.close(false);
    const config = JSON.parse(await readFile(world.configPath, "utf8"));
    config.repos = config.repos.filter((repo: { repoId: string }) => repo.repoId !== first.repoId);
    await writeFile(world.configPath, JSON.stringify(config), { mode: 0o600 });
    await app.launch();
    await expect(top(app.page)).toContainText("No pull request open");
    await expect(list(app.page)).toBeVisible();
    await expect(app.page.locator(".review-editor")).toHaveCount(0);
    if (next) await expect(row(app.page, next.repoId)).toBeVisible();
    else await expect(app.page.locator(".pull-row")).toHaveCount(0);
  });
}

for (const recovery of ["open", "merged"] as const) {
  test(`keeps the saved review through an offline restore when GitHub returns ${recovery}`, async ({ world }) => {
    const first = await world.addRepository({ repoId: "example/offline-restore", title: "Saved review" });
    const next = await world.addRepository({ repoId: "example/next-review", title: "Still to review" });
    const app = await world.launch();
    await new ReviewDriver(app.page).open(first.title);
    await app.close(false);
    world.github.unavailableRepositories.add(first.repoId);
    world.github.beforeDetails = repoId => { if (repoId === first.repoId) throw new Error("GitHub unavailable"); };
    await app.launch();
    await expect(top(app.page)).toContainText(first.title);
    await expect(app.page.locator(".error-banner")).toContainText(/GitHub|500/i);
    await expect.poll(async () => (await snapshot(app.page)).repositories[first.repoId]?.error).toBeTruthy();
    await expect(top(app.page)).toContainText(first.title);
    if (recovery === "open") {
      await app.page.getByRole("button", { name: "Editor settings" }).click();
      await expect(app.page.getByRole("button", { name: "Close settings" })).toBeVisible();
    } else {
      world.github.updatePullRequest(first.repoId, { number: first.number, title: first.title, headSha: first.headSha, baseSha: first.baseSha, closedAs: "merged" });
    }
    world.github.unavailableRepositories.delete(first.repoId);
    world.github.beforeDetails = undefined;
    await refresh(app.page);
    if (recovery === "open") {
      await expect(files(app.page).getByRole("button", { name: "Fetch origin" })).toBeEnabled();
      await expect(new ReviewDriver(app.page).file("a.rb").getByRole("checkbox")).toBeEnabled();
      await expect(app.page.getByRole("button", { name: "Close settings" })).toBeVisible();
      await expect(top(app.page)).toContainText(first.title);
    } else {
      await expect(top(app.page)).toContainText("No pull request open");
      await expect(row(app.page, next.repoId)).toBeVisible();
    }
  });
}

test("a live terminal answer to the startup restore cannot replace a later explicit choice", async ({ world }) => {
  const first = await world.addRepository({ repoId: "example/startup-old", title: "Previous review" });
  const next = await world.addRepository({ repoId: "example/startup-choice", title: "Chosen review" });
  const app = await world.launch();
  await new ReviewDriver(app.page).open(first.title);
  await app.close(false);
  world.github.updatePullRequest(first.repoId, { number: first.number, title: first.title, headSha: first.headSha, baseSha: first.baseSha, closedAs: "merged" });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  world.github.beforeDetails = repoId => repoId === first.repoId ? pending : undefined;
  world.github.beforeInboxList = () => pending;
  try {
    await app.launch();
    await expect(top(app.page)).toContainText(first.title);
    await new ReviewDriver(app.page).open(next.title);
    release();
    await expect(top(app.page)).toContainText(next.title);
    await expect(app.page.locator(".review-view .tnode").first()).toBeVisible();
    await expect.poll(async () => {
      const inbox = await snapshot(app.page);
      const previous = inbox.rows.find(row => row.repoId === first.repoId);
      return !inbox.refreshing && (!previous || previous.state === "MERGED");
    }).toBe(true);
    await expect(top(app.page)).toContainText(next.title);
  } finally { release(); }
});
