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
    await expect(page.getByRole("menuitem", { name: "Locate Checkout…" })).toBeVisible();
    await page.getByRole("menuitem", { name: "Remove Repository…" }).click();
    await page.getByRole("dialog", { name: "Remove repository?" }).getByRole("button", { name: "Remove", exact: true }).click();
    await expect.poll(() => page.evaluate(async () => (await (window as unknown as { gander: GanderApi }).gander.listRepos()).length)).toBe(0);
    await expect(project).toContainText("Open Repository");
  } finally { await rename(moved, repository.checkout.dir); }
});
