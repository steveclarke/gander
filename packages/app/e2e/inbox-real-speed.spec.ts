import { writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { ReviewDriver } from "./drivers/review.js";
import { test, expect } from "./fixtures/test.js";
import type { GanderApi } from "../src/api.js";

const source = Array.from({ length: 60 }, (_, n) => `// unchanged context ${n}`).join("\n");
const changed = (index: number) => source.replace("// unchanged context 23", `const firstChangedLine${index} = true;`);
const trace = (stage: string, data: object = {}) => console.log("FINISH_TRACE", JSON.stringify({ at: Date.now(), stage, ...data }));
const p95 = (samples: number[]) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1]!;
const median = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  return (sorted[Math.floor(middle)]! + sorted[Math.ceil(middle)]!) / 2;
};

async function firstChange(page: Page, index: number) {
  await expect.poll(() => page.evaluate(index => [...document.querySelectorAll(".view-line")].some(element => {
    if (!new RegExp(`firstChangedLine${index}\\b`).test(element.textContent ?? "")) return false;
    if (element.closest<HTMLElement>(".editor")?.style.opacity === "0") return false;
    const viewport = element.closest(".monaco-editor")?.getBoundingClientRect();
    const line = element.getBoundingClientRect();
    return !!viewport && line.top >= viewport.top && line.bottom <= viewport.bottom && line.height > 0;
  }), index), { intervals: [10, 20, 50], timeout: 30_000 }).toBe(true);
}

// Observe both surfaces from the same renderer clock. Sequential Playwright
// requests after the editor appears include transport/scheduling time in the list
// result, even when the list was already painted before the editor.
async function launchMilestones(page: Page, started: number) {
  return page.evaluate(started => new Promise<{ firstChange: number; list: number }>((resolve, reject) => {
    let firstChange: number | undefined;
    let list: number | undefined;
    const deadline = Date.now() + 30_000;
    const observe = () => {
      const now = Date.now();
      if (list === undefined && document.querySelectorAll(".pull-row").length === 40) list = now - started;
      if (firstChange === undefined && [...document.querySelectorAll(".view-line")].some(element => {
        if (!element.textContent?.includes("firstChangedLine0")) return false;
        if (element.closest<HTMLElement>(".editor")?.style.opacity === "0") return false;
        const viewport = element.closest(".monaco-editor")?.getBoundingClientRect();
        const line = element.getBoundingClientRect();
        return !!viewport && line.top >= viewport.top && line.bottom <= viewport.bottom && line.height > 0;
      })) firstChange = now - started;
      if (firstChange !== undefined && list !== undefined) resolve({ firstChange, list });
      else if (now >= deadline) reject(new Error("The first review or the full inbox never appeared."));
      else setTimeout(observe, 10);
    };
    observe();
  }), started);
}

type InsideTiming = {
  launch: { firstChange: number | null; list: number | null };
  action: { kind: "click" | "finish"; key: string; start: number; firstChange: number | null; unlock: number | null } | null;
};
const readTiming = (page: Page) => page.evaluate(() => (window as unknown as { ganderE2eTiming(): InsideTiming }).ganderE2eTiming());
async function insideLaunch(page: Page) {
  let result: InsideTiming["launch"];
  await expect.poll(async () => {
    result = (await readTiming(page)).launch;
    return result.firstChange !== null && result.list !== null;
  }, { intervals: [10, 20, 50], timeout: 30_000 }).toBe(true);
  return { firstChange: result!.firstChange!, list: result!.list! };
}
async function insideAction(page: Page, kind: "click" | "finish", key: string, paint: boolean, unlock: boolean) {
  let result: InsideTiming["action"];
  await expect.poll(async () => {
    result = (await readTiming(page)).action;
    return result?.kind === kind && result.key === key && (!paint || result.firstChange !== null) && (!unlock || result.unlock !== null);
  }, { intervals: [10, 20, 50], timeout: 30_000 }).toBe(true);
  return result!;
}

async function traceFirstPreparedClick(page: Page): Promise<void> {
  page.on("console", message => { if (message.text().startsWith("FINISH_TRACE")) console.log(message.text()); });
  await page.evaluate(() => {
    const browserWindow: Window = window;
    const tracing = window as unknown as { ganderTraceFinish: boolean; stopPreparedTrace: () => void };
    const timeout = browserWindow.setTimeout.bind(browserWindow);
    const frame = browserWindow.requestAnimationFrame.bind(browserWindow);
    tracing.ganderTraceFinish = true;
    browserWindow.setTimeout = (callback: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof callback !== "function" || (delay ?? 0) > 250) return timeout(callback, delay, ...args);
      const start = performance.now(), stack = new Error().stack;
      return timeout((...values: unknown[]) => {
        const elapsed = performance.now() - start;
        if (elapsed > 250) console.log("FINISH_TRACE", JSON.stringify({ at: Date.now(), stage: "renderer.timer-wait", elapsed, delay, stack }));
        callback(...values);
      }, delay, ...args);
    };
    browserWindow.requestAnimationFrame = callback => {
      const start = performance.now(), stack = new Error().stack;
      return frame(time => {
        const elapsed = performance.now() - start;
        if (elapsed > 200) console.log("FINISH_TRACE", JSON.stringify({ at: Date.now(), stage: "renderer.frame-wait", elapsed, stack }));
        callback(time);
      });
    };
    tracing.stopPreparedTrace = () => {
      tracing.ganderTraceFinish = false;
      browserWindow.setTimeout = timeout;
      browserWindow.requestAnimationFrame = frame;
    };
  });
}

test("real network inbox launch, prepared clicks, revisits and Finish", async ({ world }, testInfo) => {
  test.setTimeout(600_000);
  const titles: string[] = [];
  for (let index = 0; index < 12; index++) {
    const title = `Review project ${index}`;
    titles.push(title);
    const extra = index === 1 ? Object.fromEntries(Array.from({ length: 29 }, (_, i) => [`nested/folder-${i}/file.ts`, "const value = 1;\n"])) : {};
    const firstPath = index === 1 ? "0-first/0-first.ts" : "0-first.ts";
    const repository = await world.addRepository({ repoId: `example/speed-${index}`, title, baseFiles: { [firstPath]: source, ...extra }, featureFiles: { [firstPath]: changed(index), ...Object.fromEntries(Object.keys(extra).map(path => [path, "const value = 2;\n"])) } });
    world.github.updatePullRequest(repository.repoId, { number: 1, title, headSha: repository.headSha, baseSha: repository.baseSha, requestedReviewers: ["e2e-reviewer"], updatedAt: `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00Z` });
    for (let number = 2; number <= (index < 4 ? 4 : 3); number++) {
      await repository.checkout.git(["update-ref", `refs/pull/${number}/head`, repository.headSha]);
      world.github.addPullRequest(repository.repoId, { number, title: `${title} change ${number}`, headSha: repository.headSha, baseSha: repository.baseSha, requestedReviewers: ["e2e-reviewer"], updatedAt: `2026-03-${String(index + 1).padStart(2, "0")}T00:00:00Z` });
    }
  }
  await world.useRealNetworkDelays();
  let started = Date.now();
  trace("speed.launch.start");
  let app = await world.launch();
  let page = app.page;
  // Inside timings exclude Playwright attachment, input transport and screenshot-tracing overhead; outside elapsed times remain alongside them.
  await expect(page.locator(".pull-row")).toHaveCount(40, { timeout: 30_000 });
  await expect(page.locator(".top-bar .command")).toContainText("No pull request open");
  const coldOutside = Date.now() - started;
  let coldList = 0;
  await expect.poll(async () => { coldList = (await readTiming(page)).launch.list ?? 0; return coldList; }).toBeGreaterThan(0);
  const launch: number[] = [];
  const list = [coldList];
  const outside = { launch: [] as number[], list: [coldOutside], files: [] as number[], unlock: [] as number[], revisitFiles: [] as number[], revisitUnlock: [] as number[], finish: [] as number[] };
  trace("speed.launch.list", { ms: list[0], outsideMs: outside.list[0] });
  expect(await page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.length)).toBe(40);
  const files: number[] = [], unlock: number[] = [], revisitFiles: number[] = [], revisitUnlock: number[] = [], finish: number[] = [];
  const open = async (index: number, timings: number[], unlocks: number[], number = 1) => {
    await expect.poll(() => app.prepared(`example/speed-${index}`, number), { timeout: 60_000 }).toBe(true);
    await new ReviewDriver(page).workbench.openPullRequests();
    const key = JSON.stringify([`example/speed-${index}`, number]);
    const row = page.locator(`.pull-row[data-inbox-key='${key}']`);
    const traceClick = timings === files && files.length === 0;
    if (traceClick) await traceFirstPreparedClick(page);
    started = Date.now();
    trace("speed.click.start", { index, number });
    await row.click();
    await expect.poll(() => page.locator(".top-bar .command").getAttribute("data-inbox-key"), { intervals: [10, 20, 50] }).toBe(key);
    await firstChange(page, index);
    const outsidePaint = Date.now() - started;
    await expect.poll(() => page.getByRole("button", { name: "Add note (N)" }).isEnabled(), { intervals: [10, 20, 50], timeout: 30_000 }).toBe(true);
    const outsideUnlock = Date.now() - started;
    const timing = await insideAction(page, "click", key, true, true);
    if (traceClick) await page.evaluate(() => (window as unknown as { stopPreparedTrace: () => void }).stopPreparedTrace());
    timings.push(timing.firstChange!);
    unlocks.push(timing.unlock!);
    if (timings === files) { outside.files.push(outsidePaint); outside.unlock.push(outsideUnlock); }
    if (timings === revisitFiles) { outside.revisitFiles.push(outsidePaint); outside.revisitUnlock.push(outsideUnlock); }
    trace("speed.click.firstChange", { index, ms: timing.firstChange, outsideMs: outsidePaint, insideStartedAt: timing.start });
    trace("speed.click.unlocked", { index, ms: timing.unlock, outsideMs: outsideUnlock });
  };
  const selections = [...Array.from({ length: 11 }, (_, i) => [i + 1, 1] as const), ...Array.from({ length: 9 }, (_, i) => [i, 2] as const)];
  for (const [index, number] of selections) await open(index, files, unlock, number);
  for (const [index, number] of selections) await open(index, revisitFiles, revisitUnlock, number);
  await open(0, [], []);
  for (let index = 0; index < 12; index++) {
    for (let number = 1; number <= (index < 4 ? 4 : 3); number++) {
      await expect.poll(() => app.prepared(`example/speed-${index}`, number), { timeout: 60_000 }).toBe(true);
    }
  }
  const residentMb = await app.residentMemoryMb();
  trace("speed.resident", { residentMb });
  // The scratch clone and saved list now exist, as on a reviewer's next launch.
  for (let run = 1; run < 20; run++) {
    await app.close(false);
    started = Date.now();
    trace("speed.launch.start", { run });
    app = await world.launch();
    page = app.page;
    const outsideMilestones = await launchMilestones(page, started);
    const milestones = await insideLaunch(page);
    launch.push(milestones.firstChange);
    list.push(milestones.list);
    outside.launch.push(outsideMilestones.firstChange);
    outside.list.push(outsideMilestones.list);
    trace("speed.launch.firstChange", { run, ms: milestones.firstChange, outsideMs: outsideMilestones.firstChange });
    trace("speed.launch.list", { run, ms: milestones.list, outsideMs: outsideMilestones.list });
    const count = await page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.length);
    expect(count).toBe(40);
  }
  const finishedKeys = new Set<string>();
  for (let run = 0; run < 20; run++) {
    await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled({ timeout: 30_000 });
    const selected = (await page.locator(".top-bar .command").getAttribute("data-inbox-key"))!;
    expect(finishedKeys.has(selected)).toBe(false);
    finishedKeys.add(selected);
    const checks = page.locator(".tnode [role=checkbox]");
    for (let index = 0; index < await checks.count(); index++) {
      const checkbox = checks.nth(index);
      if (await checkbox.getAttribute("aria-checked") !== "true") await checkbox.click();
      await expect(checkbox).toHaveAttribute("aria-checked", "true");
    }
    await expect(page.getByRole("button", { name: "Finish", exact: true })).toBeEnabled();
    started = Date.now();
    trace("speed.finish.start", { run });
    await page.keyboard.press("f");
    const focused = page.locator(".pull-row:focus");
    await expect(focused).toBeVisible();
    outside.finish.push(Date.now() - started);
    const timing = await insideAction(page, "finish", selected, true, false);
    finish.push(timing.firstChange!);
    trace("speed.finish.list", { run, ms: finish.at(-1), outsideMs: outside.finish.at(-1), insideStartedAt: timing.start });
    await expect(page.locator(".top-bar .command")).toContainText("No pull request open");
    if (run === 19) break;
    const key = (await focused.getAttribute("data-inbox-key"))!;
    const [repoId] = JSON.parse(key) as [string, number];
    await focused.click();
    await firstChange(page, Number(repoId.split("-").at(-1)));
    const opening = await insideAction(page, "click", key, true, true);
    expect(opening.firstChange).toBeLessThanOrEqual(200);
  }
  const response = await fetch(`${world.serviceUrl}/api/inbox`, { method: "POST", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ repositories: Array.from({ length: 12 }, (_, index) => ({ repoId: `example/speed-${index}`, prNumbers: index < 4 ? [1, 2, 3, 4] : [1, 2, 3] })) }) });
  const { entries } = await response.json() as { entries: Array<{ finish: unknown }> };
  expect(entries.filter(entry => entry.finish)).toHaveLength(20);
  const samples = { launch, list, files, unlock, revisitFiles, revisitUnlock, finish };
  const results = Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, p95(values)]));
  const launchMedian = median(launch), launchMax = Math.max(...launch);
  await writeFile(testInfo.outputPath("real-speed.json"), JSON.stringify({ samples, outside, p95: results, launchMedian, launchMax, outsideP95: Object.fromEntries(Object.entries(outside).map(([key, values]) => [key, p95(values)])), residentMb }, null, 2));
  trace("speed.summary", { ...results, launchMedian, launchMax, residentMb, outsideP95: Object.fromEntries(Object.entries(outside).map(([key, values]) => [key, p95(values)])) });
  // A cold launch also prepares the first review without a saved list.
  expect(coldList).toBeLessThanOrEqual(3000);
  expect(residentMb).toBeLessThanOrEqual(1000);
  // With 19 starts, nearest-rank p95 is the single slowest start. Check the
  // typical start more strictly and give every start an absolute ceiling.
  expect.soft(launchMedian).toBeLessThanOrEqual(1500);
  expect.soft(launchMax).toBeLessThanOrEqual(3000);
  expect.soft(results.list).toBeLessThanOrEqual(results.launch! + 100);
  expect.soft(p95(list.slice(1).map((time, index) => time - launch[index]!))).toBeLessThanOrEqual(100);
  expect.soft(results.files).toBeLessThanOrEqual(200);
  expect.soft(results.revisitFiles).toBeLessThanOrEqual(200);
  expect.soft(results.unlock).toBeLessThanOrEqual(1500);
  expect.soft(results.revisitUnlock).toBeLessThanOrEqual(1500);
  expect.soft(results.finish).toBeLessThanOrEqual(1000);
});

function gate() {
  let release!: () => void;
  let entered!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { entered = resolve; });
  return { release, arrived, hold: () => { entered(); return wait; } };
}

for (const action of ["switch", "move focus", "back to review", "quick file", "refuse", "refuse after explorer", "refuse after filter", "refuse after quick file", "refuse after switch", "quit"] as const) {
  test(`an optimistic Finish survives ${action} while its write is held`, async ({ world }) => {
    const repositories = [];
    for (let index = 0; index < 3; index++) {
      const repo = await world.addRepository({ repoId: `example/finish-${index}`, title: `Finish ${index}` });
      repositories.push(repo);
      world.github.updatePullRequest(repo.repoId, { number: 1, title: repo.title, headSha: repo.headSha, baseSha: repo.baseSha, requestedReviewers: ["e2e-reviewer"], createdAt: `2026-01-0${3 - index}T00:00:00Z`, updatedAt: `2026-01-0${index + 1}T00:00:00Z` });
    }
    const first = repositories[0]!, second = repositories[1]!, third = repositories[2]!;
    const held = gate();
    const selection = gate();
    world.beforeFinishWrite = held.hold;
    await world.restartService();
    const app = await world.launch();
    const page = app.page;
    const review = new ReviewDriver(page);
    await review.open(first.title);
    for (const path of ["a.rb", "b.rb"]) await review.checkFile(path);
    const entry = async () => {
      const response = await fetch(`${world.serviceUrl}/api/inbox`, { method: "POST", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ repositories: [{ repoId: first.repoId, prNumbers: [1] }] }) });
      const { entries } = await response.json();
      return entries[0];
    };
    try {
      await page.keyboard.press("f");
      await held.arrived;
      await expect(page.locator(".pulls-view")).toBeVisible();
      await expect(review.pullRequest(second.title)).toBeFocused();
      expect((await entry()).finish).toBeNull();
      if (action === "switch") await review.open(third.title);
      if (action === "move focus") {
        await page.keyboard.press("ArrowDown");
        await expect(review.pullRequest(third.title)).toBeFocused();
      }
      if (action === "back to review") {
        await page.getByRole("button", { name: /Back to finish-0/ }).click();
        await expect(page.locator(".review-view")).toBeVisible();
      } else if (action === "quick file" || action === "refuse after quick file") {
        await page.keyboard.press(process.platform === "darwin" ? "Meta+p" : "Control+p");
        const picker = page.getByRole("combobox", { name: "Search files in this pull request" });
        await picker.fill("b.rb");
        await picker.press("Enter");
        await expect(page.locator(".filehead")).toContainText("b.rb");
      }
      if (action === "refuse after switch") {
        world.github.beforeDetails = repoId => repoId === third.repoId ? selection.hold() : undefined;
        await review.workbench.openPullRequests();
        await review.pullRequest(third.title).click();
        await selection.arrived;
        await expect(page.locator(".top-bar .command")).toContainText(third.title);
      }
      if (action === "refuse after explorer") {
        await page.locator('.rail-action[data-view="explorer"]').click();
        await expect(page.locator('.local-view[aria-label="Explorer"]')).toBeVisible();
      } else if (action === "refuse after filter") {
        await page.getByRole("textbox", { name: "Filter pull requests" }).fill(third.title);
        await expect(page.locator(".pull-row")).toHaveCount(1);
      }
      if (action.startsWith("refuse")) world.uncheckFileInService(first, "a.rb");
      if (action === "quit") await app.requestQuit();
      expect(page.isClosed()).toBe(false);
      held.release();
      if (action === "refuse") {
        await expect(page.locator(".top-bar .command")).toContainText(first.title);
        await expect(page.locator(".error-banner")).toContainText(`${first.repoId}#1`);
        await expect(page.locator(".review-view")).toBeVisible();
        expect((await entry()).finish).toBeNull();
      } else if (action === "refuse after explorer" || action === "refuse after filter") {
        await expect(page.locator(".error-banner")).toContainText(`${first.repoId}#1`);
        if (action === "refuse after explorer") await expect(page.locator('.local-view[aria-label="Explorer"]')).toBeVisible();
        else {
          await expect(page.getByRole("textbox", { name: "Filter pull requests" })).toHaveValue(third.title);
          await expect(page.locator(".pull-row")).toHaveCount(1);
        }
        await expect(page.locator(".review-view")).toBeHidden();
        const retained = await entry();
        expect(retained.finish).toBeNull();
        expect(retained.files.find((file: { path: string; checked: boolean }) => file.path === "b.rb").checked).toBe(true);
      } else if (action === "refuse after quick file") {
        await expect(page.locator(".error-banner")).toContainText(`${first.repoId}#1`);
        await expect(page.locator(".top-bar .command")).toContainText(first.title);
        await expect(page.locator(".filehead")).toContainText("b.rb");
        expect((await entry()).finish).toBeNull();
      } else if (action === "refuse after switch") {
        await expect(page.locator(".error-banner")).toBeVisible();
        await expect(page.locator(".top-bar .command")).toContainText(third.title);
        await expect(page.locator(".error-banner")).toContainText(`${first.repoId}#1`);
        await expect(page.getByText("Checking commits…")).toBeVisible();
        expect((await entry()).finish).toBeNull();
        selection.release();
        await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
        await review.checkFile("a.rb");
        await expect(page.locator(".top-bar .command")).toContainText(third.title);
      } else {
        await expect.poll(async () => (await entry()).finish?.headSha).toBe(first.headSha);
        if (action === "switch") await expect(page.locator(".top-bar .command")).toContainText(third.title);
        else if (action === "move focus") {
          await expect(page.locator(".top-bar .command")).toContainText("No pull request open");
          await expect(review.pullRequest(third.title)).toBeFocused();
        } else if (action === "back to review" || action === "quick file") {
          await expect(page.locator(".top-bar .command")).toContainText(first.title);
          await expect(page.getByRole("button", { name: "Reopen", exact: true })).toBeVisible();
          if (action === "quick file") await expect(page.locator(".filehead")).toContainText("b.rb");
        } else await expect.poll(() => page.isClosed()).toBe(true);
      }
    } finally { held.release(); selection.release(); }
  });
}


test("legacy work service opens a prepared PR without downloading its large review history", async ({ world }, testInfo) => {
  test.setTimeout(180_000);
  const first = await world.addRepository({ repoId: "example/first-review", title: "First review" });
  const large = await world.addRepository({ repoId: "example/large-history", title: "Large work review" });
  for (const [index, repo] of [first, large].entries()) {
    world.github.updatePullRequest(repo.repoId, { number: 1, title: repo.title, headSha: repo.headSha, baseSha: repo.baseSha, requestedReviewers: ["e2e-reviewer"], createdAt: `2026-01-0${3 - index}T00:00:00Z`, updatedAt: `2026-01-0${index + 1}T00:00:00Z` });
  }
  for (let number = 2; number < 40; number++) {
    await first.checkout.git(["update-ref", `refs/pull/${number}/head`, first.headSha]);
    world.github.addPullRequest(first.repoId, { number, title: `Additional review ${number}`, headSha: first.headSha, baseSha: first.baseSha, requestedReviewers: ["e2e-reviewer"], updatedAt: "2026-03-01T00:00:00Z" });
  }
  world.seedLargeReviewHistory(large.repoId);
  await world.useRealNetworkDelays("0.11.2");
  const app = await world.launch();
  const page = app.page;
  const review = new ReviewDriver(page);
  await expect(page.locator(".pull-row")).toHaveCount(40, { timeout: 30_000 });
  await expect.poll(() => app.prepared(large.repoId, 1), { timeout: 30_000 }).toBe(true);
  const samples: number[] = [], outsideSamples: number[] = [];
  for (let run = 0; run < 3; run++) {
    await review.open(first.title);
    await review.workbench.openPullRequests();
    const row = review.pullRequest(large.title);
    const started = Date.now();
    await row.click();
    await expect.poll(() => page.getByRole("button", { name: "Add note (N)" }).isEnabled(), { intervals: [10, 20, 50], timeout: 30_000 }).toBe(true);
    outsideSamples.push(Date.now() - started);
    const timing = await insideAction(page, "click", JSON.stringify([large.repoId, 1]), false, true);
    samples.push(timing.unlock!);
  }
  const residentMb = await app.residentMemoryMb();
  const unlockMedian = median(samples), unlockMax = Math.max(...samples);
  trace("legacy.summary", { samples, outsideSamples, p95: p95(samples), unlockMedian, unlockMax, outsideP95: p95(outsideSamples), residentMb });
  await writeFile(testInfo.outputPath("legacy-speed.json"), JSON.stringify({ samples, outsideSamples, p95: p95(samples), unlockMedian, unlockMax, outsideP95: p95(outsideSamples), residentMb }, null, 2));
  expect.soft(unlockMedian).toBeLessThanOrEqual(1500);
  expect.soft(unlockMax).toBeLessThanOrEqual(2500);
});
