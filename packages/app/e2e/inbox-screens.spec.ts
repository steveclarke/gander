import { writeFile } from "node:fs/promises";
import type { Page, TestInfo } from "@playwright/test";
import type { GanderApi } from "../src/api.js";
import type { RepositoryFixture } from "./fixtures/repository.js";
import { test, expect } from "./fixtures/test.js";

const firstTitle = "feat: Add a detailed review of the new account preferences and preserve the previous settings when a connection is interrupted, then restore the selected file and reading position when the application reconnects";
const draftTitle = "A complete pull request title for project 0 and change 3 " + "with enough detail to explain every step of the proposed account settings workflow and its review requirements ".repeat(4);
const firstLine = "const firstChangedLine = " + JSON.stringify("A".repeat(130)) + ";";
const source = Array.from({ length: 60 }, (_, n) => `// unchanged context ${n}`).join("\n");
const changedSource = source.replace("// unchanged context 23", firstLine);
const nestedPaths = Array.from({ length: 27 }, (_, i) => `00-application/${["accounts", "billing", "preferences", "reporting", "security", "notifications"][i % 6]}/components/${i % 2 ? "shared" : "details"}/${["account-preferences-panel", "payment-summary-widget", "notification-schedule-editor", "report-export-controls", "access-policy-review", "email-delivery-settings"][i % 6]}-${i + 1}.ts`);


const readSnapshot = (page: Page) => page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot());
const refresh = (page: Page) => page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.refreshInbox());

async function firstChangeVisible(page: Page) {
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll(".view-line")].some(element => {
    if (!element.textContent?.includes("firstChangedLine")) return false;
    const viewport = element.closest(".monaco-editor")?.getBoundingClientRect();
    const line = element.getBoundingClientRect();
    return !!viewport && line.top >= viewport.top && line.bottom <= viewport.bottom && line.height > 0;
  }))).toBe(true);
}

function positions(page: Page) {
  return page.evaluate(() => [".inbox-row.selected", ".tnode.cur", ".editor"].map(selector => {
    const rect = document.querySelector(selector)?.getBoundingClientRect();
    return rect && [rect.x, rect.y, rect.width, rect.height];
  }));
}

async function assertTitles(page: Page) {
  expect(await page.locator(".row-title").evaluateAll(titles => titles.every(title => {
    const box = title.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(title);
    return [...range.getClientRects()].every(rect => rect.left >= box.left - 1 && rect.right <= box.right + 1 && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1);
  }))).toBe(true);
}

async function assertHeaderTitle(page: Page) {
  expect(await page.locator(".review-title").evaluate(title => {
    const bounds = title.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(title);
    return [...range.getClientRects()].every(rect => rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1 && rect.right <= bounds.right + 1);
  })).toBe(true);
}

async function captureState(page: Page, testInfo: TestInfo, state: string) {
  for (const width of [1400, 1920]) {
    await page.setViewportSize({ width, height: width === 1400 ? 1360 : 1200 });
    await page.screenshot({ path: testInfo.outputPath(`${state}-${width}.png`) });
  }
  await page.setViewportSize({ width: 1400, height: 1360 });
}

test("opens the cross-project inbox, keeps reading anchored, and finishes against the review service", async ({ world }, testInfo) => {
  test.setTimeout(180_000);
  const repositories: RepositoryFixture[] = [];
  for (let index = 0; index < 12; index++) {
    const nested = index === 1 ? nestedPaths : [];
    const longPath = index === 1 ? "00-application/accounts/components/details/0-long.ts" : "0-long.ts";
    const repo = await world.addRepository({ repoId: `example/project-${String(index).padStart(2,"0")}`, title: index === 0 ? firstTitle : `Review account preferences in project ${index}`,
      baseFiles: { [longPath]: source, ...Object.fromEntries(nested.map(path => [path, "export const value = 1;\n"])) }, featureFiles: { [longPath]: changedSource, ...Object.fromEntries(nested.map(path => [path, "export const value = 2;\n"])) } });
    repositories.push(repo);
    world.github.updatePullRequest(repo.repoId, { number: 1, title: repo.title, headSha: repo.headSha, baseSha: repo.baseSha, requestedReviewers: index === 11 ? [] : ["e2e-reviewer"], updatedAt: `2026-01-${String(index + 1).padStart(2,"0")}T00:00:00Z`, checks: index === 1 ? "FAILURE" : "SUCCESS" });
    for (let number = 2; number <= (index < 4 ? 4 : 3); number++) {
      await repo.checkout.git(["update-ref", `refs/pull/${number}/head`, repo.headSha]);
      world.github.addPullRequest(repo.repoId, { number, title: index === 0 && number === 3 ? draftTitle : `A complete pull request title for project ${index} and change ${number} with enough words to wrap in the queue`, headSha: repo.headSha, baseSha: repo.baseSha, draft: number === 3, checks: "PENDING", requestedReviewers: index !== 11 && number !== 3 ? ["e2e-reviewer"] : [], updatedAt: `2026-03-${String(index + 1).padStart(2,"0")}T00:00:00Z`, user: index === 0 && number === 2 ? { login: "fixture-bot", type: "Bot" } : undefined, stack: index === 0 && number !== 3 ? { id: 15, size: 2, position: number === 2 ? 1 : 2 } : undefined });
    }
  }
  const first = repositories[0]!;
  const headers = { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" };
  const handoff = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(first.repoId)}/1/handoff`, { method: "PUT", headers, body: JSON.stringify({ expectedRevision: 0, headSha: first.headSha, by: "fixture-agent", message: "Ready for review" }) });
  expect(handoff.status).toBe(200);
  const { page } = await world.launch();
  if (process.env.GANDER_TRACE_FINISH === "1") {
    page.on("console", message => { if (message.text().startsWith("FINISH_TRACE")) console.log(message.text()); });
    await page.evaluate(() => { (window as unknown as { ganderTraceFinish: boolean }).ganderTraceFinish = true; });
  }
  await page.setViewportSize({ width: 1400, height: 1360 });
  await expect(page.locator(".context-title")).toContainText(firstTitle);
  await expect(page.locator(".review-owner")).toHaveText("Mira Quill");
  await expect(page.locator(".review-meta")).toContainText("Checks passed");
  await firstChangeVisible(page);
  await expect.poll(async () => (await readSnapshot(page)).rows.length, { timeout: 60_000 }).toBe(40);
  await expect.poll(async () => (await readSnapshot(page)).rows.filter(row => row.pr.stack?.id === 15).length).toBe(2);
  const before = await positions(page);
  await captureState(page, testInfo, "review");
  const row = page.locator(".inbox-row.selected");
  await row.hover();
  await refresh(page);
  expect(await positions(page)).toEqual(before);
  world.github.unavailableRepositories.add(first.repoId);
  await refresh(page);
  expect(await positions(page)).toEqual(before);
  world.github.unavailableRepositories.delete(first.repoId);
  await refresh(page);
  expect(await positions(page)).toEqual(before);
  await world.stopService();
  await refresh(page);
  expect(await positions(page)).toEqual(before);
  await world.startService();
  await refresh(page);
  expect(await positions(page)).toEqual(before);
  await page.mouse.move(700, 450);
  await page.keyboard.press("q");
  await expect(page.locator(".inbox-row")).toHaveCount(40);
  await firstChangeVisible(page);
  await page.keyboard.press("q");
  await firstChangeVisible(page);
  const columnResults: Record<string, number> = {};
  for (const theme of ["Gander Dark", "Gander Light"] as const) {
    await page.getByRole("button", { name: "Editor settings" }).click();
    await page.getByLabel("Color theme").selectOption(theme);
    await expect.poll(() => page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.getSettings()).workbench.colorTheme)).toBe(theme);
    await page.getByRole("button", { name: "Close settings" }).click();
    for (const width of [1400, 1920]) {
      await page.setViewportSize({ width, height: width === 1400 ? 1360 : 1200 });
      await firstChangeVisible(page);
      await expect(page.locator(".right-files")).toHaveCSS("width", width === 1400 ? "140px" : "286px");
      const columns = await page.locator(".view-line").filter({ hasText: "firstChangedLine" }).first().evaluate(element => {
        const text = element.querySelector("span span") ?? element;
        const styles = getComputedStyle(text);
        const canvas = document.createElement("canvas").getContext("2d")!;
        canvas.font = `${styles.fontSize} ${styles.fontFamily}`;
        const right = element.closest(".monaco-editor")!.getBoundingClientRect().right - 10;
        return Math.floor((right - text.getBoundingClientRect().left) / canvas.measureText("A").width);
      });
      expect(columns, `${theme} at ${width}px`).toBeGreaterThanOrEqual(100);
      columnResults[`${theme}-${width}`] = columns;
      await assertTitles(page);
      await page.screenshot({ path: testInfo.outputPath(`${theme}-${width}-compact.png`) });
      await page.keyboard.press("q");
      await assertTitles(page);
      await assertHeaderTitle(page);
      await page.screenshot({ path: testInfo.outputPath(`${theme}-${width}-full.png`) });
      await page.keyboard.press("q");
    }
  }
  await writeFile(testInfo.outputPath("columns.json"), JSON.stringify(columnResults, null, 2));
  await captureState(page, testInfo, "compact");
  await captureState(page, testInfo, "long-title");
  await page.keyboard.press("q");
  await captureState(page, testInfo, "queue");
  const stack = page.getByRole("group", { name: "Stack of 2 pull requests" });
  await expect(stack.getByRole("option")).toHaveCount(2);
  expect(await stack.getByRole("option").evaluateAll(rows => rows.map(row => JSON.parse((row as HTMLElement).dataset.inboxKey!)[1]))).toEqual([2, 4]);
  await page.locator(`[data-inbox-key='${JSON.stringify([first.repoId, 2])}']`).click();
  await expect(page.locator(".context-title")).toContainText("project 0 and change 2");
  await captureState(page, testInfo, "bot");
  await captureState(page, testInfo, "stack");
  await page.keyboard.press("q");
  await page.locator(`[data-inbox-key='${JSON.stringify([first.repoId, 3])}']`).click();
  await expect(page.locator(".context-title")).toContainText("project 0 and change 3");
  await captureState(page, testInfo, "draft");
  await page.locator(".review-title").click();
  await expect(page.locator("#full-pr-title")).toBeVisible();
  await expect(page.locator("#full-pr-title")).toHaveText(draftTitle.trim());
  await page.keyboard.press("Escape");
  await page.keyboard.press("q");
  await page.locator(`[data-inbox-key='${JSON.stringify([repositories[1]!.repoId, 1])}']`).click();
  await expect(page.locator(".context-title")).toContainText(repositories[1]!.title);
  await captureState(page, testInfo, "failed");
  await captureState(page, testInfo, "project");
  await expect(page.locator(".review-footer")).toContainText("0/30 files reviewed");
  await page.setViewportSize({ width: 1400, height: 1360 });
  const visibleTreeFiles = await page.locator(".right-files .tree.root").evaluate(tree => {
    const viewport = tree.getBoundingClientRect();
    return Array.from(tree.querySelectorAll(".tnode:not(.isdir)")).filter(file => {
      const box = file.getBoundingClientRect();
      return box.top >= viewport.top && box.bottom <= viewport.bottom;
    }).length;
  });
  expect(visibleTreeFiles).toBeGreaterThanOrEqual(20);
  await writeFile(testInfo.outputPath("tree-visible-files.json"), JSON.stringify({ visibleTreeFiles }, null, 2));
  await captureState(page, testInfo, "nested-tree");
  await page.keyboard.press("q");
  await page.locator(`[data-inbox-key='${JSON.stringify([first.repoId, 1])}']`).click();
  await expect(page.locator(".context-title")).toContainText(firstTitle);
  await page.getByRole("button", {name: "Add note (N)"}).click();
  const composer = page.getByRole("form", {name: "New note"});
  await composer.getByRole("textbox", {name: "Note text"}).fill("Fixture note: confirm persistence when the connection is interrupted.");
  await composer.getByRole("button", {name: "Save"}).click();
  await expect(composer).toHaveCount(0);
  await captureState(page, testInfo, "notes");
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await page.keyboard.press("p");
  await expect(page.locator("#target-picker")).toBeVisible();
  await captureState(page, testInfo, "project-picker");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1400, height: 1360 });
  for (const name of ["a.rb", "b.rb"]) {
    const other = page.locator(".tnode").filter({ has: page.locator(`.fname:text-is("${name}")`) }).getByRole("checkbox");
    await other.click();
    await expect(other).toHaveAttribute("aria-checked", "true");
  }
  const check = page.locator(".tnode").filter({ hasText: "0-long.ts" }).getByRole("checkbox");
  await check.click();
  await expect(check).toHaveAttribute("aria-checked", "true");
  // An intervening write from another client must not be overwritten by Finish.
  world.uncheckFileInService(first, "0-long.ts");
  await check.focus();
  await page.keyboard.press("f");
  await expect(page.locator(".context-title")).toContainText(firstTitle);
  await expect(check).toHaveAttribute("aria-checked", "false");
  await check.click();
  await expect(check).toHaveAttribute("aria-checked", "true");
  await captureState(page, testInfo, "checked");
  const started = Date.now();
  if (process.env.GANDER_TRACE_FINISH === "1") console.log("FINISH_TRACE", JSON.stringify({ at: started, stage: "test.start", key: `${first.repoId}#1` }));
  await check.focus();
  await page.keyboard.press("f");
  await expect(page.locator(".context-title")).toContainText(repositories[1]!.title);
  await firstChangeVisible(page);
  const response = await fetch(`${world.serviceUrl}/api/inbox`, { method: "POST", headers, body: JSON.stringify({ repositories: [{ repoId: first.repoId, prNumbers: [1] }] }) });
  const { entries } = await response.json() as { entries: Array<{ finish: { headSha: string; handoffRevision: number } | null }> };
  expect(entries[0]?.finish).toMatchObject({ headSha: first.headSha, handoffRevision: 1 });
  const timings = [Date.now() - started];
  if (process.env.GANDER_TRACE_FINISH === "1") console.log("FINISH_TRACE", JSON.stringify({ at: Date.now(), stage: "test.end", duration: timings[0] }));
  // The same PR is handed back on a new head. A session-local completion marker from
  // the earlier attempt must neither disable Finish nor skip the new record.
  await world.rewritePullRequest(first, { "0-long.ts": changedSource.replace("AAA", "CCC") });
  const nextHandoff = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(first.repoId)}/1/handoff`, { method: "PUT", headers, body: JSON.stringify({ expectedRevision: 1, headSha: first.headSha, by: "fixture-agent", message: "Revised and ready" }) });
  expect(nextHandoff.status).toBe(200);
  await refresh(page);
  await page.keyboard.press("q");
  await page.locator(`[data-inbox-key='${JSON.stringify([first.repoId, 1])}']`).click();
  await expect(page.locator(".context-title")).toContainText(firstTitle);
  await expect(check).toHaveAttribute("aria-checked", "false");
  await check.click();
  await expect(check).toHaveAttribute("aria-checked", "true");
  await check.focus();
  await page.keyboard.press("f");
  await expect(page.locator(".context-title")).toContainText(repositories[1]!.title);
  const secondFinishResponse = await fetch(`${world.serviceUrl}/api/inbox`, { method: "POST", headers, body: JSON.stringify({ repositories: [{ repoId: first.repoId, prNumbers: [1] }] }) });
  const secondFinish = await secondFinishResponse.json() as { entries: Array<{ finish: { headSha: string; handoffRevision: number } | null }> };
  expect(secondFinish.entries[0]?.finish).toMatchObject({ headSha: first.headSha, handoffRevision: 2 });

  await captureState(page, testInfo, "next");
  for (let run = 1; run < 20; run++) {
    const selected = await page.locator(".inbox-row.selected").getAttribute("data-inbox-key");
    const checks = page.locator(".tnode [role=checkbox]");
    for (let index = 0; index < await checks.count(); index++) {
      const checkbox = checks.nth(index);
      if (await checkbox.getAttribute("aria-checked") !== "true") await checkbox.click();
      await expect(checkbox).toHaveAttribute("aria-checked", "true");
    }
    await checks.last().focus();
    const start = Date.now();
    if (process.env.GANDER_TRACE_FINISH === "1") console.log("FINISH_TRACE", JSON.stringify({ at: start, stage: "test.start", key: selected }));
    await page.keyboard.press("f");
    await expect(page.locator(".inbox-row.selected")).not.toHaveAttribute("data-inbox-key", selected!);
    await firstChangeVisible(page);
    timings.push(Date.now() - start);
    if (process.env.GANDER_TRACE_FINISH === "1") console.log("FINISH_TRACE", JSON.stringify({ at: Date.now(), stage: "test.end", duration: timings.at(-1) }));
  }
  const sorted = [...timings].sort((a,b) => a-b);
  await writeFile(testInfo.outputPath("finish-timing.json"), JSON.stringify({ timings, p95: sorted[18] }, null, 2));
  expect(sorted[18]).toBeLessThanOrEqual(1000);
  // Closure must update the lifecycle badge without displacing the selected row or diff.
  const selected = page.locator(".inbox-row.selected");
  const [activeRepoId, activeNumber] = JSON.parse((await selected.getAttribute("data-inbox-key"))!) as [string, number];
  const active = (await readSnapshot(page)).rows.find(row => row.repoId === activeRepoId && row.prNumber === activeNumber)!;
  await selected.hover();
  const closing = await positions(page);
  world.github.updatePullRequest(activeRepoId, { number: activeNumber, title: active.pr.title, headSha: active.pr.headSha, baseSha: active.pr.baseSha, closedAs: "merged" });
  await page.getByRole("button", { name: "Fetch origin" }).evaluate((button: HTMLElement) => button.click());
  await expect(page.locator(".review-meta")).toContainText("Merged");
  await refresh(page);
  expect(await positions(page)).toEqual(closing);
  await firstChangeVisible(page);
  await captureState(page, testInfo, "merged");
  await page.mouse.move(700, 450);
  await page.keyboard.press("q");
  await page.locator(`[data-inbox-key='${JSON.stringify([first.repoId, 1])}']`).click();
  await expect(page.locator(".context-title")).toContainText(firstTitle);
  await world.rewritePullRequest(first, { "0-long.ts": changedSource.replace("AAA", "BBB") });
  await page.getByRole("button", { name: "Fetch origin" }).click();
  await expect(page.getByText("Changed since your review", {exact: false}).first()).toBeVisible();
  await captureState(page, testInfo, "changed");
  await page.keyboard.press("p");
  await page.locator(".picker-row").filter({ hasText: repositories[11]!.repoId }).click();
  await page.keyboard.press("p");
  await page.getByRole("button", { name: "Leave review" }).click();
  await page.keyboard.press("q");
  await expect(page.getByText("No reviews need you")).toBeVisible();
  await captureState(page, testInfo, "empty");
  // A deliberate width overrides the adaptive default even when the window grows.
  await page.keyboard.press("q");
  await page.locator(`[data-inbox-key='${JSON.stringify([repositories[11]!.repoId, 1])}']`).click();
  await expect(page.locator(".right-files")).toHaveCSS("width", "140px");
  const splitter = await page.getByRole("separator").last().boundingBox();
  if (!splitter) throw new Error("Missing right tree resize handle");
  const x = splitter.x + splitter.width / 2, y = splitter.y + splitter.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 70, y, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator(".right-files")).toHaveCSS("width", "210px");
  await page.setViewportSize({ width: 1920, height: 1200 });
  await expect(page.locator(".right-files")).toHaveCSS("width", "210px");



});


test("zero-file Finish on an older service lasts only for the app session", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "example/zero-file", title: "No changed files" });
  await repository.checkout.git(["update-ref", "refs/pull/1/head", repository.baseSha]);
  world.github.updatePullRequest(repository.repoId, { number: 1, title: repository.title, headSha: repository.baseSha, baseSha: repository.baseSha, requestedReviewers: ["e2e-reviewer"] });
  await world.restartService({ version: "0.11.2" });
  const app = await world.launch();
  await expect(app.page.locator(".context-title")).toContainText(repository.title);
  await expect(app.page.locator(".review-footer")).toContainText("0/0 files reviewed");
  await app.page.keyboard.press("f");
  await expect(app.page.locator(".review-footer")).toContainText("Review finished");
  await expect.poll(async () => (await readSnapshot(app.page)).rows[0]?.needsYou).toBe(false);
  await app.restart();
  await expect(app.page.locator(".context-title")).toContainText(repository.title);
  await expect.poll(async () => (await readSnapshot(app.page)).rows[0]?.needsYou).toBe(true);
});
