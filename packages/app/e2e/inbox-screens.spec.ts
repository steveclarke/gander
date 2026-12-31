import type { Page, TestInfo } from "@playwright/test";
import type { GanderApi } from "../src/api.js";
import type { RepositoryFixture } from "./fixtures/repository.js";
import { test, expect } from "./fixtures/test.js";

const firstTitle = "feat: Add a detailed review of the new account preferences and preserve the previous settings when a connection is interrupted";
const firstLine = "const firstChangedLine = " + JSON.stringify("A".repeat(130)) + ";";
const source = Array.from({ length: 60 }, (_, n) => `// unchanged context ${n}`).join("\n");
const changedSource = source.replace("// unchanged context 23", firstLine);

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
    const repo = await world.addRepository({ repoId: `example/project-${String(index).padStart(2,"0")}`, title: index === 0 ? firstTitle : `Review account preferences in project ${index}`,
      baseFiles: { "0-long.ts": source }, featureFiles: { "0-long.ts": changedSource } });
    repositories.push(repo);
    world.github.updatePullRequest(repo.repoId, { number: 1, title: repo.title, headSha: repo.headSha, baseSha: repo.baseSha, requestedReviewers: index === 11 ? [] : ["e2e-reviewer"], updatedAt: `2026-01-${String(index + 1).padStart(2,"0")}T00:00:00Z`, checks: index === 1 ? "FAILURE" : "SUCCESS" });
    for (let number = 2; number <= (index < 4 ? 4 : 3); number++) {
      await repo.checkout.git(["update-ref", `refs/pull/${number}/head`, repo.headSha]);
      world.github.addPullRequest(repo.repoId, { number, title: `A complete pull request title for project ${index} and change ${number} with enough words to wrap in the queue`, headSha: repo.headSha, baseSha: repo.baseSha, draft: number === 3, checks: "PENDING", requestedReviewers: index !== 11 && number !== 3 ? ["e2e-reviewer"] : [], updatedAt: `2026-03-${String(index + 1).padStart(2,"0")}T00:00:00Z`, user: index === 0 && number === 2 ? { login: "fixture-bot", type: "Bot" } : undefined, stack: index === 0 && number !== 3 ? { id: 15, size: 2, position: number === 2 ? 1 : 2 } : undefined });
    }
  }
  const first = repositories[0]!;
  const headers = { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" };
  const handoff = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(first.repoId)}/1/handoff`, { method: "PUT", headers, body: JSON.stringify({ expectedRevision: 0, headSha: first.headSha, by: "fixture-agent", message: "Ready for review" }) });
  expect(handoff.status).toBe(200);
  const { page } = await world.launch();
  await page.setViewportSize({ width: 1400, height: 1360 });
  await expect(page.locator(".context-title")).toContainText(firstTitle);
  await firstChangeVisible(page);
  await expect.poll(async () => (await readSnapshot(page)).rows.length, { timeout: 60_000 }).toBe(40);
  const before = await positions(page);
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
  for (const theme of ["Gander Dark", "Gander Light"] as const) {
    await page.getByRole("button", { name: "Editor settings" }).click();
    await page.getByLabel("Color theme").selectOption(theme);
    await expect.poll(() => page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.getSettings()).workbench.colorTheme)).toBe(theme);
    await page.getByRole("button", { name: "Close settings" }).click();
    for (const width of [1400, 1920]) {
      await page.setViewportSize({ width, height: width === 1400 ? 1360 : 1200 });
      await firstChangeVisible(page);
      const columns = await page.locator(".view-line").filter({ hasText: "firstChangedLine" }).first().evaluate(element => {
        const text = element.querySelector("span span") ?? element;
        const styles = getComputedStyle(text);
        const canvas = document.createElement("canvas").getContext("2d")!;
        canvas.font = `${styles.fontSize} ${styles.fontFamily}`;
        const right = element.closest(".monaco-editor")!.getBoundingClientRect().right - 10;
        return Math.floor((right - text.getBoundingClientRect().left) / canvas.measureText("A").width);
      });
      expect(columns, `${theme} at ${width}px`).toBeGreaterThanOrEqual(100);
      await testInfo.attach(`${theme}-${width}-columns`, { body: String(columns), contentType: "text/plain" });
      await assertTitles(page);
      await page.screenshot({ path: testInfo.outputPath(`${theme}-${width}-compact.png`) });
      await page.keyboard.press("q");
      await assertTitles(page);
      await page.screenshot({ path: testInfo.outputPath(`${theme}-${width}-full.png`) });
      await page.keyboard.press("q");
    }
  }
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
  const started = Date.now();
  await check.focus();
  await page.keyboard.press("f");
  await expect(page.locator(".context-title")).toContainText(repositories[1]!.title);
  await firstChangeVisible(page);
  const response = await fetch(`${world.serviceUrl}/api/inbox`, { method: "POST", headers, body: JSON.stringify({ repositories: [{ repoId: first.repoId, prNumbers: [1] }] }) });
  const { entries } = await response.json() as { entries: Array<{ finish: { headSha: string; handoffRevision: number } | null }> };
  expect(entries[0]?.finish).toMatchObject({ headSha: first.headSha, handoffRevision: 1 });
  const timings = [Date.now() - started];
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
    await page.keyboard.press("f");
    await expect(page.locator(".inbox-row.selected")).not.toHaveAttribute("data-inbox-key", selected!);
    await firstChangeVisible(page);
    timings.push(Date.now() - start);
  }
  const sorted = [...timings].sort((a,b) => a-b);
  await testInfo.attach("finish-timing", { body: JSON.stringify({ timings, p95: sorted[18] }), contentType: "application/json" });
  expect(sorted[18]).toBeLessThanOrEqual(1000);

});
