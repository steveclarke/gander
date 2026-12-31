import { writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { ReviewDriver } from "./drivers/review.js";
import { test, expect } from "./fixtures/test.js";
import type { GanderApi } from "../src/api.js";

const source = Array.from({ length: 60 }, (_, n) => `// unchanged context ${n}`).join("\n");
const changed = (index: number) => source.replace("// unchanged context 23", `const firstChangedLine${index} = true;`);
const trace = (stage: string, data: object = {}) => console.log("FINISH_TRACE", JSON.stringify({ at: Date.now(), stage, ...data }));
const p95 = (samples: number[]) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1]!;

async function firstChange(page: Page, index: number) {
  await expect.poll(() => page.evaluate(index => [...document.querySelectorAll(".view-line")].some(element => {
    if (!new RegExp(`firstChangedLine${index}\\b`).test(element.textContent ?? "")) return false;
    const viewport = element.closest(".monaco-editor")?.getBoundingClientRect();
    const line = element.getBoundingClientRect();
    return !!viewport && line.top >= viewport.top && line.bottom <= viewport.bottom && line.height > 0;
  }), index), { intervals: [10, 20, 50], timeout: 30_000 }).toBe(true);
}

test("real network inbox launch, prepared clicks, revisits and Finish", async ({ world }, testInfo) => {
  test.setTimeout(600_000);
  const titles: string[] = [];
  for (let index = 0; index < 12; index++) {
    const title = `Review project ${index}`;
    titles.push(title);
    const extra = index === 1 ? Object.fromEntries(Array.from({ length: 29 }, (_, i) => [`nested/folder-${i}/file.ts`, "const value = 1;\n"])) : {};
    const repository = await world.addRepository({ repoId: `example/speed-${index}`, title, baseFiles: { "0-first.ts": source, ...extra }, featureFiles: { "0-first.ts": changed(index), ...Object.fromEntries(Object.keys(extra).map(path => [path, "const value = 2;\n"])) } });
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
  await expect(page.locator(".context-title")).toContainText(titles[0]!);
  await firstChange(page, 0);
  const launch = [Date.now() - started];
  trace("speed.launch.firstChange", { ms: launch[0] });
  await expect.poll(() => page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.length), { timeout: 60_000 }).toBe(40);
  await expect.poll(() => page.locator(".inbox-row").count(), { intervals: [10, 20, 50] }).toBe(40);
  const list = [Date.now() - started];
  trace("speed.launch.list", { ms: list[0] });
  const files: number[] = [], unlock: number[] = [], revisitFiles: number[] = [], revisitUnlock: number[] = [], finish: number[] = [];
  const open = async (index: number, timings: number[], unlocks: number[], number = 1) => {
    await expect.poll(() => app.prepared(`example/speed-${index}`, number), { timeout: 60_000 }).toBe(true);
    await new ReviewDriver(page).workbench.openPullRequests();
    const row = page.locator(`[data-inbox-key='${JSON.stringify([`example/speed-${index}`, number])}']`);
    started = Date.now();
    trace("speed.click.start", { index, number });
    await row.click();
    await expect.poll(() => row.getAttribute("aria-selected"), { intervals: [10, 20, 50] }).toBe("true");
    await firstChange(page, index);
    timings.push(Date.now() - started);
    trace("speed.click.firstChange", { index, ms: timings.at(-1) });
    await expect.poll(() => page.getByRole("button", { name: "Add note (N)" }).isEnabled(), { intervals: [10, 20, 50], timeout: 30_000 }).toBe(true);
    unlocks.push(Date.now() - started);
    trace("speed.click.unlocked", { index, ms: unlocks.at(-1) });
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
    await firstChange(page, 0);
    launch.push(Date.now() - started);
    trace("speed.launch.firstChange", { run, ms: launch.at(-1) });
    const count = await page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.length);
    expect(count).toBe(40);
    await expect.poll(() => page.locator(".inbox-row").count(), { intervals: [10, 20, 50] }).toBe(40);
    list.push(Date.now() - started);
  }
  await expect.poll(() => app.prepared("example/speed-1", 1), { timeout: 60_000 }).toBe(true);
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
  for (const path of ["0-first.ts", "a.rb", "b.rb"]) await new ReviewDriver(page).checkFile(path);
  await expect(page.locator(".review-footer button")).toBeEnabled();
  started = Date.now();
  trace("speed.finish.start");
  await page.keyboard.press("f");
  await firstChange(page, 1);
  finish.push(Date.now() - started);
  trace("speed.finish.firstChange", { ms: finish[0] });
  for (let run = 1; run < 20; run++) {
    await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled({ timeout: 30_000 });
    const selected = await page.locator(".inbox-row.selected").getAttribute("data-inbox-key");
    const checks = page.locator(".tnode [role=checkbox]");
    for (let index = 0; index < await checks.count(); index++) {
      const checkbox = checks.nth(index);
      if (await checkbox.getAttribute("aria-checked") !== "true") await checkbox.click();
      await expect(checkbox).toHaveAttribute("aria-checked", "true");
    }
    await expect(page.locator(".review-footer button")).toBeEnabled();
    started = Date.now();
    trace("speed.finish.start", { run });
    await page.keyboard.press("f");
    await expect.poll(() => page.locator(".inbox-row.selected").getAttribute("data-inbox-key"), { intervals: [10, 20, 50] }).not.toBe(selected);
    const next = JSON.parse((await page.locator(".inbox-row.selected").getAttribute("data-inbox-key"))!) as [string, number];
    await firstChange(page, Number(next[0].split("-").at(-1)));
    finish.push(Date.now() - started);
    trace("speed.finish.firstChange", { run, ms: finish.at(-1) });
  }
  await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled({ timeout: 30_000 });
  const response = await fetch(`${world.serviceUrl}/api/inbox`, { method: "POST", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ repositories: Array.from({ length: 12 }, (_, index) => ({ repoId: `example/speed-${index}`, prNumbers: index < 4 ? [1, 2, 3, 4] : [1, 2, 3] })) }) });
  const { entries } = await response.json() as { entries: Array<{ finish: unknown }> };
  expect(entries.filter(entry => entry.finish)).toHaveLength(20);
  const samples = { launch, list, files, unlock, revisitFiles, revisitUnlock, finish };
  const results = Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, p95(values)]));
  await writeFile(testInfo.outputPath("real-speed.json"), JSON.stringify({ samples, p95: results, residentMb }, null, 2));
  trace("speed.summary", { ...results, residentMb });
  expect(launch[0]).toBeLessThanOrEqual(2000);
  expect(residentMb).toBeLessThanOrEqual(1000);
  expect.soft(results.launch).toBeLessThanOrEqual(2000);
  expect.soft(results.list).toBeLessThanOrEqual(results.launch! + 100);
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

for (const action of ["switch", "refuse", "quit"] as const) {
  test(`an optimistic Finish survives ${action} while its write is held`, async ({ world }) => {
    const repositories = [];
    for (let index = 0; index < 3; index++) {
      const repo = await world.addRepository({ repoId: `example/finish-${index}`, title: `Finish ${index}` });
      repositories.push(repo);
      world.github.updatePullRequest(repo.repoId, { number: 1, title: repo.title, headSha: repo.headSha, baseSha: repo.baseSha, requestedReviewers: ["e2e-reviewer"], updatedAt: `2026-01-0${index + 1}T00:00:00Z` });
    }
    const first = repositories[0]!, second = repositories[1]!, third = repositories[2]!;
    const held = gate();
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
      await expect(page.locator(".context-title")).toContainText(second.title);
      await expect(page.getByRole("button", { name: "Add note (N)" })).toBeDisabled();
      expect((await entry()).finish).toBeNull();
      if (action === "switch") await review.open(third.title);
      if (action === "refuse") world.uncheckFileInService(first, "a.rb");
      if (action === "quit") await app.requestQuit();
      expect(page.isClosed()).toBe(false);
      held.release();
      if (action === "refuse") {
        await expect(page.locator(".context-title")).toContainText(first.title);
        await expect(page.locator(".error-banner")).toBeVisible();
        expect((await entry()).finish).toBeNull();
      } else {
        await expect.poll(async () => (await entry()).finish?.headSha).toBe(first.headSha);
        if (action === "switch") await expect(page.locator(".context-title")).toContainText(third.title);
        else await expect.poll(() => page.isClosed()).toBe(true);
      }
    } finally { held.release(); }
  });
}
