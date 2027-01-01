import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "./fixtures/test.js";
import { LocalViewerDriver } from "./drivers/local-viewer.js";
import { WorkbenchDriver } from "./drivers/workbench.js";
import type { GanderApi } from "../src/api.js";

test("shows live local changes without pull-request review controls", async ({ world }) => {
  const repository = await world.addLocalRepository({ repoId: "acme/local-view" });
  const app = await world.launch();
  const local = new LocalViewerDriver(app.page);

  await local.openWorktree("feature", 4);
  await local.expectReadOnlyReviewSurface();
  await writeFile(join(repository.worktreePath!, "later.txt"), "arrived later\n", "utf8");
  await local.expectChanges(5);
});

test("names and opens the review on a worktree branch", async ({ world }) => {
  const repository = await world.addLocalRepository({ repoId: "example/branch-review", title: "Review the worktree branch" });
  const { page } = await world.launch();
  await expect(page.locator(".pull-row").filter({ hasText: repository.title })).toBeVisible();
  await new WorkbenchDriver(page).selectWorktree("feature");
  await page.locator('.local-view[aria-label="Explorer"] .project').click();
  const menu = page.getByRole("menu", { name: "Projects" });
  const linked = menu.getByRole("menuitem", { name: /#1 Review the worktree branch/ });
  await expect(linked).toContainText("feature");
  await linked.click();
  await expect(page.locator(".top-bar .command")).toContainText(repository.title);
  await expect(page.locator(".review-view .tnode").first()).toBeVisible();
});

test("the project menu discovers new and deleted Git worktrees without reading pull requests", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "example/live-checkouts" });
  const { page } = await world.launch();
  await expect(page.locator(".pull-row").filter({ hasText: repository.title })).toBeVisible();
  const restReads = world.github.requestsFor(repository.repoId);
  const inboxReads = world.github.inboxListRequests;
  const workbench = new WorkbenchDriver(page);
  const project = page.locator('.local-view[aria-label="Explorer"] .project');
  const menu = page.getByRole("menu", { name: "Projects" });
  const later = join(repository.checkout.dir, "..", "new-checkout");
  await workbench.selectWorktree("main");

  await repository.checkout.git(["worktree", "add", "-b", "added-later", later, "main"]);
  await project.click();
  await expect(menu.getByRole("menuitemradio", { name: "added-later", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await repository.checkout.git(["worktree", "remove", later]);
  await project.click();
  await expect(menu.getByRole("menuitemradio", { name: "main", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitemradio", { name: "added-later", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await repository.checkout.git(["worktree", "add", later, "added-later"]);
  await workbench.selectWorktree("added-later");
  await repository.checkout.git(["worktree", "remove", later]);
  await expect(page.locator('.local-view[aria-label="Explorer"]')).toContainText("This checkout is no longer available. Choose another checkout from Projects.");
  await expect(page.locator(".error-banner")).toContainText("This checkout is gone");
  await workbench.selectWorktree("main");
  await expect(page.locator('.local-view[aria-label="Explorer"] .tnode').first()).toBeVisible();
  expect(world.github.requestsFor(repository.repoId)).toBe(restReads);
  expect(world.github.inboxListRequests).toBe(inboxReads);
});

test("offers locating and removing a repository whose checkout is missing", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "example/missing-checkout", title: "Review without a checkout" });
  const moved = `${repository.checkout.dir}-moved`;
  await rename(repository.checkout.dir, moved);
  try {
    const { page } = await world.launch();
    await page.locator('.rail-action[data-view="explorer"]').click();
    const project = page.locator('.local-view[aria-label="Explorer"] .project');
    await expect(project).toContainText("missing-checkout");
    await project.click();
    await expect(page.getByRole("menuitem", { name: "Git could not list the checkouts" })).toBeDisabled();
    await expect(page.getByRole("menuitem", { name: "Locate Checkout…" })).toBeVisible();
    await page.getByRole("menuitem", { name: "Remove Repository…" }).click();
    await page.getByRole("dialog", { name: "Remove repository?" }).getByRole("button", { name: "Remove", exact: true }).click();
    await expect.poll(() => page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.listRepos()).length)).toBe(0);
    await expect(project).toContainText("Open Repository");
  } finally { await rename(moved, repository.checkout.dir); }
});
