import { test, expect } from "./fixtures/test.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WorkbenchDriver } from "./drivers/workbench.js";

test("opens a named repository and pull request through bin/gander", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/cli-open", title: "Opened from the CLI" });
  const app = await world.launch();

  await expect(world.runCli(repository)).resolves.toBe(`Opened ${repository.repoId}#${repository.number}`);
  await expect(app.page.locator(".top-bar .command")).toContainText(repository.title);
  await expect(app.page.locator(".top-bar .command")).toContainText(`#${repository.number}`);
  expect(await app.isVisible()).toBe(false);
});

for (const firstLaunch of [false, true]) {
  for (const hasCheckout of [true, false]) {
    test(`repository-only CLI opens ${hasCheckout ? "its checkout" : "its filtered list"} (${firstLaunch ? "first launch" : "running app"})`, async ({ world }) => {
      const other = await world.addRepository({ repoId: "example/atlas-extra", title: "Unrelated pull request" });
      const repository = await world.addRepository({ repoId: "example/atlas", title: "Named repository review" });
      if (!hasCheckout) {
        const config = JSON.parse(await readFile(world.configPath, "utf8"));
        config.repos.find((repo: { repoId: string }) => repo.repoId === repository.repoId).localPath = join(world.root, "no-local-checkout");
        await writeFile(world.configPath, JSON.stringify(config), { mode: 0o600 });
      }
      const app = await world.launch(firstLaunch ? { target: { repoId: repository.repoId, prNumber: null } } : {});
      const { page } = app;
      if (!firstLaunch && !hasCheckout) {
        await new WorkbenchDriver(page).selectRepository(other.repoId);
        await expect(page.locator('.local-view[aria-label="Explorer"] .tnode').filter({ hasText: "a.rb" })).toBeVisible();
      }
      if (!firstLaunch) await expect(world.runCli(repository, join(world.root, "repo-cli"), null)).resolves.toBe(`Opened ${repository.repoId}`);
      if (hasCheckout) {
        await expect(page.getByRole("complementary", { name: "Explorer" })).toBeVisible();
        await expect(page.locator('.local-view[aria-label="Explorer"] .project strong')).toHaveText("atlas");
        await expect(page.locator(".local-strip")).toContainText("Your copy of atlas");
        await expect(page.locator('.local-view[aria-label="Explorer"] .tnode').filter({ hasText: "a.rb" })).toBeVisible();
      } else {
        await expect(page.getByRole("textbox", { name: "Filter pull requests" })).toHaveValue(repository.repoId);
        await expect(page.locator(".pull-row")).toHaveCount(1);
        await expect(page.locator(".pull-row")).toContainText(repository.title);
        if (!firstLaunch) {
          await page.locator('.rail-action[data-view="explorer"]').click();
          const explorer = page.locator('.local-view[aria-label="Explorer"]');
          await expect(explorer.locator(".project strong")).toHaveText("atlas-extra");
          await explorer.locator(".tnode").filter({ hasText: "a.rb" }).click();
          await expect(page.locator(".editor-area .view-lines")).toContainText("class A");
        }
      }
      await expect(page.locator(".top-bar .command")).toContainText("No pull request open");
    });
  }
}
