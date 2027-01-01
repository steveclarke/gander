import { test, expect } from "./fixtures/test.js";
import type { GanderApi } from "../src/api.js";
import { ReviewDriver } from "./drivers/review.js";

test("persists a file checkoff across an app restart", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/checkoffs" });
  const app = await world.launch();
  let review = new ReviewDriver(app.page);

  await review.open(repository.title);
  await review.expectProgress(0, 2);
  await review.checkFile("a.rb");
  await review.expectProgress(1, 2);

  await app.restart();
  review = new ReviewDriver(app.page);
  await review.open(repository.title);
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
  await review.expectProgress(1, 2);
});

test("updates the local checkoff immediately and mirrors it to GitHub in the background", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/viewed-mirror" });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  await review.open(repository.title);

  const paused = world.github.pauseViewedMutations();
  try {
    await app.page.getByRole("button", { name: "Mark reviewed" }).click();
    await paused.entered;
    await expect(app.page.getByRole("button", { name: "Reviewed", exact: true })).toBeVisible();
    expect(world.github.isViewed(repository.repoId, "a.rb")).toBe(false);
  } finally {
    paused.release();
  }
  await expect.poll(() => world.github.isViewed(repository.repoId, "a.rb")).toBe(true);

  await app.page.getByRole("button", { name: "Reviewed", exact: true }).click();
  await expect.poll(() => world.github.isViewed(repository.repoId, "a.rb")).toBe(false);
});


test("reviews repositories with independent credentials from a desktop environment", async ({ world }) => {
  const first = await world.addRepository({ repoId: "alpha/alpha-project", title: "Alpha change" });
  const second = await world.addRepository({ repoId: "beta/beta-project", title: "Beta change" });
  world.github.requireToken(first.repoId, "alpha-fixture");
  world.github.requireToken(second.repoId, "beta-fixture");
  const app = await world.launch({ repositoryCredentials: { [first.repoId]: "alpha-fixture", [second.repoId]: "beta-fixture" } });
  const review = new ReviewDriver(app.page);
  for (const repository of [first, second]) {
    await review.workbench.selectRepository(repository.repoId);
    // Repository selection finishes by opening its local checkout. Wait for that
    // operation before switching to Pull Requests, which would otherwise race it.
    await expect(app.page.locator('.local-view[aria-label="Explorer"] .project strong')).toHaveText(repository.repoId.split("/")[1]!);
    await expect(app.page.getByRole("complementary", { name: "Explorer" })).toBeVisible();
    await expect(app.page.getByRole("button", { name: "Refresh local changes" })).toBeEnabled();
    await review.open(repository.title);
    await review.selectFile("a.rb");
    await review.addNote(`Review ${repository.title}`);
    await review.checkFile("a.rb");
    await expect.poll(() => world.github.isViewed(repository.repoId, "a.rb")).toBe(true);
  }
  await app.restart();
  const reopened = new ReviewDriver(app.page);
  for (const repository of [first, second]) {
    await reopened.workbench.selectRepository(repository.repoId);
    await expect(app.page.locator('.local-view[aria-label="Explorer"] .project strong')).toHaveText(repository.repoId.split("/")[1]!);
    await expect(app.page.getByRole("complementary", { name: "Explorer" })).toBeVisible();
    await expect(app.page.getByRole("button", { name: "Refresh local changes" })).toBeEnabled();
    await reopened.open(repository.title);
    await reopened.expectProgress(1, 2);
    await reopened.openNotes();
    await expect(app.page.getByRole("listitem").filter({ hasText: `Review ${repository.title}` })).toBeVisible();
  }
});


for (const heldRefresh of [false, true]) {
  test(`queues the next tick when the Settings token is saved or cleared (refresh held: ${heldRefresh})`, async ({ world }) => {
    const repository = await world.addRepository({ repoId: "alpha/checkoffs" });
    world.github.requireToken(repository.repoId, "git-fixture", "git-reviewer");
    const app = await world.launch({ repositoryCredentials: { [repository.repoId]: "git-fixture" } });
    const review = new ReviewDriver(app.page);
    await review.open(repository.title);

    // Settings uses this same preload IPC call. Keep the review open throughout,
    // optionally holding its previously authorized refresh across the change.
    async function changeSignIn(token: string, fixtureToken: string, login: string) {
      let release = () => {};
      let entered = false;
      if (heldRefresh) {
        const gate = new Promise<void>((resolve) => { release = resolve; });
        world.github.beforeDetails = () => { entered = true; return gate; };
      }
      try {
        if (heldRefresh) {
          await review.fetchOrigin();
          await expect.poll(() => entered).toBe(true);
        }
        world.github.requireToken(repository.repoId, fixtureToken, login);
        const result = await app.page.evaluate((value) =>
          (window as unknown as { gander: GanderApi }).gander.setGithubToken(value), token);
        expect(result).toEqual({ ok: true, login: token ? login : "" });
      } finally {
        world.github.beforeDetails = undefined;
        release();
      }
      if (heldRefresh) await expect(app.page.getByRole("button", { name: "Fetch origin" })).toBeEnabled();
    }

    await changeSignIn("settings-fixture", "settings-fixture", "settings-reviewer");
    await review.checkFile("a.rb");
    await expect.poll(() => world.github.isViewed(repository.repoId, "a.rb")).toBe(true);

    await changeSignIn("", "git-fixture", "git-reviewer");
    await review.checkFile("b.rb");
    await expect.poll(() => world.github.isViewed(repository.repoId, "b.rb")).toBe(true);
    await review.expectProgress(2, 2);
  });
}
