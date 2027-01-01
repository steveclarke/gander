import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GanderApi } from "../src/api.js";
import { SERVICE_VERSION } from "@gander/shared";
import { test, expect } from "./fixtures/test.js";
import { buildServer } from "../../service/src/server.js";
import { openStorage } from "../../service/src/storage.js";
import { SettingsDriver } from "./drivers/settings.js";
import { ReviewDriver } from "./drivers/review.js";

test("two repositories keep separate servers through reviews, settings and restart", async ({ world }, testInfo) => {
  const personal = await world.addRepository({ repoId: "example/atlas", title: "Personal example" });
  const team = await world.addRepository({ repoId: "acme/harbor", title: "Team example" });
  const storage = openStorage(join(world.root, "second-service.db"));
  const service = buildServer({ storage, token: "second-token", version: SERVICE_VERSION });
  const secondUrl = await service.listen({ host: "127.0.0.1", port: 0 });
  try {
    const config = JSON.parse(await readFile(world.configPath, "utf8"));
    delete config.serviceUrl; delete config.serviceToken;
    config.servers = [
      { id: "personal", name: "Personal", url: world.serviceUrl, token: world.serviceToken },
      { id: "team", name: "Team", url: secondUrl, token: "second-token" },
    ];
    config.repos[0].serverId = "personal"; config.repos[1].serverId = "team";
    config.settings.workbench.colorTheme = "Gander Light";
    await writeFile(world.configPath, JSON.stringify(config), { mode: 0o600 });
    const app = await world.launch({ connectionFromEnvironment: false });
    let review = new ReviewDriver(app.page);
    await review.workbench.selectRepository(personal.repoId);
    await expect(app.page.getByRole("button", { name: "Refresh local changes", exact: true })).toBeEnabled();
    await review.open(personal.title); await review.checkFile("a.rb");
    await review.workbench.selectRepository(team.repoId);
    await expect(app.page.getByRole("button", { name: "Refresh local changes", exact: true })).toBeEnabled();
    await review.open(team.title); await review.expectProgress(0, 2);
    await review.checkFile("b.rb");
    await review.addNote("QA example: check this change.");
    expect(storage.getReview(team.repoId, 1).files.map((file) => file.path)).toEqual(["b.rb"]);
    expect(storage.getReview(personal.repoId, 1).files).toEqual([]);
    const response = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(team.repoId)}/1`, { headers: { Authorization: `Bearer ${world.serviceToken}` } });
    expect((await response.json()).files).toEqual([]);
    await review.openNotes();
    const reviewImage = testInfo.outputPath("team-review.png");
    await app.page.screenshot({ path: reviewImage });
    await testInfo.attach("team-review", { path: reviewImage, contentType: "image/png" });
    const settings = new SettingsDriver(app.page);
    await settings.open(); await settings.openConnectionCategory();
    await expect(app.page.locator(".connection-status")).toHaveText(["Connected", "Connected"]);
    await expect(settings.repository(personal.repoId)).toContainText("Notes save to Personal");
    await expect(settings.repository(team.repoId)).toContainText("Notes save to Team");
    await app.page.setViewportSize({ width: 1360, height: 1000 });
    const serversImage = testInfo.outputPath("servers.png");
    await app.page.screenshot({ path: serversImage });
    await testInfo.attach("servers", { path: serversImage, contentType: "image/png" });
    await app.restart();
    review = new ReviewDriver(app.page);
    await review.workbench.selectRepository(personal.repoId);
    await expect(app.page.getByRole("button", { name: "Refresh local changes", exact: true })).toBeEnabled();
    await review.open(personal.title); await review.expectProgress(1, 2);
    await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
    await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
    await review.workbench.selectRepository(team.repoId);
    await expect(app.page.getByRole("button", { name: "Refresh local changes", exact: true })).toBeEnabled();
    await review.open(team.title); await review.expectProgress(1, 2);
    await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
    await review.openNotes(); await expect(app.page.locator(".note-item")).toContainText("QA example");
    const oldView = await app.page.evaluate(async (repoId) => (window as unknown as { gander: GanderApi }).gander.openInboxPr({ repoId, prNumber: 1 }), team.repoId);
    const originalNote = storage.listNotes(team.repoId, 1)[0]!;
    const created = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(team.repoId)}/1/notes`, {
      method: "POST", headers: { Authorization: `Bearer ${world.serviceToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "a.rb", line: null, text: "QA note on the other server", headSha: null, sourceContext: null }),
    });
    expect(created.status).toBe(201);
    const otherNote = await created.json();
    expect(otherNote.id).toBe(originalNote.id);
    const changedSettings = new SettingsDriver(app.page);
    await changedSettings.open(); await changedSettings.openConnectionCategory();
    await changedSettings.changeServer(team.repoId, "Personal");
    await expect(app.page.locator(".notice")).toContainText("Server changed");
    await app.page.getByRole("button", { name: "Close settings", exact: true }).click();
    await review.openNotes();
    await expect(app.page.locator(".note-item")).toContainText("QA note on the other server");
    const refusal = await app.page.evaluate(async (args) => {
      try {
        await (window as unknown as { gander: GanderApi }).gander.updateNote(args.repoId, 1, args.id, { text: "Stale edit" }, args.sessionId);
        return "accepted";
      } catch (error) { return String(error); }
    }, { repoId: team.repoId, id: originalNote.id, sessionId: oldView.reviewSessionId });
    expect(refusal).toContain("review server changed");
    const readBack = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(team.repoId)}/1/notes`, { headers: { Authorization: `Bearer ${world.serviceToken}` } });
    expect((await readBack.json())[0].text).toBe("QA note on the other server");
  } finally { await service.close(); storage.close(); }
});

for (const openReview of [false, true]) {
  test(`server reassignment clears held rows when the destination is unreachable (open review: ${openReview})`, async ({ world }) => {
    const repo = await world.addRepository({ repoId: "acme/server-reassignment" });
    const storage = openStorage(join(world.root, "origin-service.db"));
    const origin = buildServer({ storage, token: "origin-token", version: SERVICE_VERSION });
    const originUrl = await origin.listen({ host: "127.0.0.1", port: 0 });
    try {
      const config = JSON.parse(await readFile(world.configPath, "utf8"));
      delete config.serviceUrl; delete config.serviceToken;
      config.servers = [
        { id: "origin", name: "Original", url: originUrl, token: "origin-token" },
        { id: "destination", name: "Destination", url: world.serviceUrl, token: world.serviceToken },
      ];
      config.repos[0].serverId = "origin";
      await writeFile(world.configPath, JSON.stringify(config), { mode: 0o600 });

      const { page } = await world.launch({ connectionFromEnvironment: false });
      const review = new ReviewDriver(page);
      const row = review.pullRequest(repo.title);
      const refresh = page.getByRole("button", { name: "Check for changes now" });
      await review.workbench.openPullRequests();
      await expect(row).toBeVisible();
      if (openReview) {
        await review.open(repo.title);
        await review.checkFile("a.rb");
      } else {
        // Seed the original server through the real IPC without opening a renderer review.
        await page.evaluate(async ({ repoId, number }) => {
          const api = (window as unknown as { gander: GanderApi }).gander;
          const view = await api.openInboxPr({ repoId, prNumber: number });
          await api.setChecked(repoId, number, "a.rb", true, view.reviewSessionId);
        }, { repoId: repo.repoId, number: repo.number });
        await refresh.click();
      }
      await expect.poll(async () => page.evaluate(async repoId => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.find(row => row.repoId === repoId)?.review?.files.filter(file => file.checked).length, repo.repoId)).toBe(1);
      await review.workbench.openPullRequests();
      await row.hover();
      await world.stopService();
      await page.evaluate((repoId) =>
        (window as unknown as { gander: GanderApi }).gander.setRepoServer(repoId, "destination"), repo.repoId);
      await expect.poll(() => page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.some(row => !!row.service.error))).toBe(true);
      await expect.poll(async () => page.evaluate(async repoId => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.find(row => row.repoId === repoId)?.review?.files.filter(file => file.checked).length ?? 0, repo.repoId)).toBe(0);
      await expect(page.getByText("Loading pull requests…")).toHaveCount(0);
      await expect(page.locator(".target-status")).toHaveCount(0);

      await world.startService();
      // Trigger the normal health/focus refresh without moving the pointer off the sidebar.
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await review.workbench.openPullRequests();
      await expect(row).toBeVisible();
      await expect.poll(async () => page.evaluate(async repoId => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.find(row => row.repoId === repoId)?.review?.files.length, repo.repoId)).toBe(0);
      await expect.poll(() => page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.inboxSnapshot()).rows.some(row => !!row.service.error))).toBe(false);
    } finally {
      await origin.close();
      storage.close();
    }
  });
}

test("adds a tested server while existing repositories keep their migrated server", async ({ world }) => {
  const repo = await world.addRepository({ repoId: "acme/atlas" });
  const app = await world.launch({ connectionFromEnvironment: false });
  const settings = new SettingsDriver(app.page);
  await settings.open(); await settings.openConnectionCategory();
  await app.page.getByRole("button", { name: "Add server", exact: true }).click();
  await app.page.getByLabel("Name", { exact: true }).fill("Second server");
  await app.page.getByLabel("Service URL", { exact: true }).fill(world.serviceUrl);
  await app.page.locator("#connection-token").fill("wrong-token");
  await app.page.getByRole("button", { name: "Save server", exact: true }).click();
  await expect(app.page.locator(".server-form").getByRole("status")).toContainText("rejected that token");
  await app.page.locator("#connection-token").fill(world.serviceToken);
  await app.page.getByRole("button", { name: "Save server", exact: true }).click();
  await expect(app.page.locator(".server-row")).toHaveCount(2);
  await expect(settings.repository(repo.repoId)).toContainText("Notes save to Review server");
  await expect(app.page.getByText("Defaults by owner")).toHaveCount(0);
  await app.restart();
  const restarted = new SettingsDriver(app.page);
  await restarted.open(); await restarted.openConnectionCategory();
  await expect(app.page.locator(".server-row")).toHaveCount(2);
  await expect(restarted.repository(repo.repoId)).toContainText("Notes save to Review server");
});

test("keeps a local checkout readable through review server changes and Finish and Next", async ({ world }) => {
  const repo = await world.addLocalRepository({ repoId: "example/checkout-review", title: "Review beside the checkout" });
  const next = await world.addRepository({ repoId: "example/next-review", title: "Read the next review" });
  world.github.updatePullRequest(next.repoId, { ...next, requestedReviewers: ["e2e-reviewer"] });
  const storage = openStorage(join(world.root, "checkout-origin.db"));
  const service = buildServer({ storage, token: "origin-token", version: SERVICE_VERSION });
  const originUrl = await service.listen({ host: "127.0.0.1", port: 0 });
  try {
    const config = JSON.parse(await readFile(world.configPath, "utf8"));
    delete config.serviceUrl; delete config.serviceToken;
    config.servers = [
      { id: "origin", name: "Original", url: originUrl, token: "origin-token" },
      { id: "destination", name: "Replacement", url: world.serviceUrl, token: world.serviceToken },
    ];
    for (const entry of config.repos) entry.serverId = "origin";
    await writeFile(world.configPath, JSON.stringify(config), { mode: 0o600 });
    const { page } = await world.launch({ connectionFromEnvironment: false });
    const review = new ReviewDriver(page);
    await review.workbench.selectRepository(repo.repoId);
    await review.workbench.selectWorktree("feature");
    const explorer = page.locator('.local-view[aria-label="Explorer"]');
    await explorer.locator(".tnode").filter({ hasText: "a.rb" }).click();
    await expect(page.locator(".editor-area .view-lines")).toContainText("changed_locally");
    await review.open(repo.title);
    await page.evaluate(async repoId => (window as unknown as { gander: GanderApi }).gander.setRepoServer(repoId, "destination"), repo.repoId);
    await expect(page.locator("footer")).toContainText("Notes save to Replacement");
    await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
    await review.checkFile("a.rb");
    await review.checkFile("b.rb");
    await page.getByRole("button", { name: "Finish and Open Next" }).click();
    await expect(page.locator(".top-bar .command")).toContainText(next.title);
    await expect(page.getByRole("button", { name: "Add note (N)" })).toBeEnabled();
    await page.locator('.rail-action[data-view="explorer"]').click();
    await expect(explorer.locator(".project strong")).toHaveText("checkout-review");
    await expect(explorer.locator(".project")).toContainText("feature");
    await explorer.locator(".tnode").filter({ hasText: "untracked.txt" }).click();
    await expect(page.locator(".editor-area .view-lines")).toContainText("new");
    await expect(page.locator(".error-banner")).toHaveCount(0);
  } finally {
    await service.close();
    storage.close();
  }
});

for (const inFlight of [false, true]) {
  test(inFlight ? "an in-flight note stays on its original server" : "a draft returns only with its original server", async ({ world }) => {
    const repo = await world.addRepository({ repoId: "acme/draft-route" });
    const storage = openStorage(join(world.root, "draft-origin.db"));
    const service = buildServer({ storage, token: "origin-token", version: SERVICE_VERSION });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const requestArrived = new Promise<void>((resolve) => { entered = resolve; });
    if (inFlight) service.addHook("preHandler", async (request) => {
      if (request.method === "POST" && request.url.endsWith("/notes")) {
        entered();
        await gate;
      }
    });
    const originUrl = await service.listen({ host: "127.0.0.1", port: 0 });
    try {
      const config = JSON.parse(await readFile(world.configPath, "utf8"));
      delete config.serviceUrl; delete config.serviceToken;
      config.servers = [
        { id: "origin", name: "Original", url: originUrl, token: "origin-token" },
        { id: "destination", name: "Replacement", url: world.serviceUrl, token: world.serviceToken },
      ];
      config.repos[0].serverId = "origin";
      await writeFile(world.configPath, JSON.stringify(config), { mode: 0o600 });

      const { page } = await world.launch({ connectionFromEnvironment: false });
      const review = new ReviewDriver(page);
      await review.open(repo.title);
      await review.selectFile("a.rb");
      await page.getByRole("button", { name: "Add note (N)" }).click();
      const composer = page.getByRole("form", { name: "New note" });
      const draft = composer.getByRole("textbox", { name: "Note text" });
      const text = "This note belongs to the original server";
      await draft.fill(text);

      async function route(serverId: string, name: string): Promise<void> {
        await page.evaluate(({ repoId, serverId }) =>
          (window as unknown as { gander: GanderApi }).gander.setRepoServer(repoId, serverId), { repoId: repo.repoId, serverId });
        await expect(page.locator("footer")).toContainText(`Notes save to ${name}`);
        await expect(page.getByRole("button", { name: "Fetch origin" })).toBeEnabled();
      }

      const unusedOriginDraft = inFlight ? null : await page.evaluate(async ({ repoId, number }) => {
        const api = (window as unknown as { gander: GanderApi }).gander;
        const view = (await api.cachedPr(repoId, number))!;
        return api.captureNoteDraft(repoId, number, { path: "a.rb", line: 1 }, view.reviewHeadSha!, view.reviewSessionId);
      }, { repoId: repo.repoId, number: repo.number });

      if (inFlight) {
        await composer.getByRole("button", { name: "Save" }).click();
        await requestArrived;
      }
      await route("destination", "Replacement");
      await expect(composer).toHaveCount(0);
      if (unusedOriginDraft) {
        const refusal = await page.evaluate(async ({ repoId, number, id }) => {
          const api = (window as unknown as { gander: GanderApi }).gander;
          const view = (await api.cachedPr(repoId, number))!;
          try {
            await api.saveNoteDraft(id, "Must never reach the replacement server", view.reviewSessionId);
            return "accepted";
          } catch (error) { return String(error); }
        }, { repoId: repo.repoId, number: repo.number, id: unusedOriginDraft });
        expect(refusal).toContain("review server changed");
      }
      release();
      if (inFlight) await expect.poll(() => storage.listNotes(repo.repoId, 1).map((note) => note.text)).toEqual([text]);
      const response = await fetch(`${world.serviceUrl}/api/reviews/${encodeURIComponent(repo.repoId)}/1/notes`,
        { headers: { Authorization: `Bearer ${world.serviceToken}` } });
      expect(await response.json()).toEqual([]);

      await route("origin", "Original");
      if (inFlight) {
        await review.openNotes();
        await expect(page.getByRole("listitem").filter({ hasText: text })).toBeVisible();
        await expect(composer).toHaveCount(0);
        expect(storage.listNotes(repo.repoId, 1)).toHaveLength(1);
      } else {
        await expect(draft).toHaveValue(text);
        await expect(composer).toContainText("a.rb:2");
        expect(storage.listNotes(repo.repoId, 1)).toEqual([]);
      }
    } finally {
      release();
      await service.close();
      storage.close();
    }
  });
}
