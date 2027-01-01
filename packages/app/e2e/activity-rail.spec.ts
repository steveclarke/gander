import { test, expect } from "./fixtures/test.js";

test("opens Pull Requests on launch and after using another view", async ({ world }) => {
  const title = "Startup review";
  await world.addLocalRepository({ repoId: "acme/startup", title });
  const app = await world.launch();

  async function expectPullRequests(): Promise<void> {
    await expect(app.page.locator(".pulls-view")).toBeVisible();
    await expect(app.page.locator(".pull-row").filter({ hasText: title })).toBeVisible();
  }

  await expectPullRequests();
  for (const name of ["explorer", "changes"]) {
    const button = app.page.locator(`.rail-action[data-view="${name}"]`);
    await button.click();
    await expect(button).toHaveClass(/active/);
    await app.restart();
    await expectPullRequests();
  }
});

test("reorders workspace views by dragging and remembers the order", async ({ world }) => {
  await world.addLocalRepository({ repoId: "acme/activity-rail" });
  const app = await world.launch();
  await app.page.locator('.rail-action[data-view="explorer"]').click();
  const rail = app.page.getByRole("navigation", { name: "Views on the left" });
  const activityLabels = async (): Promise<string[]> => rail.locator(".rail-action").evaluateAll((buttons) => (
    buttons.map((button) => button.getAttribute("data-view") ?? "settings")
  ));

  await expect.poll(activityLabels).toEqual(["pulls", "review", "explorer", "changes", "settings"]);

  const pulls = rail.locator('[data-view="pulls"]');
  const explorer = rail.locator('[data-view="explorer"]');
  await pulls.dragTo(explorer, { targetPosition: { x: 24, y: 36 } });
  await expect.poll(activityLabels).toEqual(["review", "explorer", "pulls", "changes", "settings"]);

  await app.restart();
  await app.page.locator('.rail-action[data-view="explorer"]').click();
  const restoredRail = app.page.getByRole("navigation", { name: "Views on the left" });
  const restoredLabels = async (): Promise<string[]> => restoredRail.locator(".rail-action").evaluateAll((buttons) => (
    buttons.map((button) => button.getAttribute("data-view") ?? "settings")
  ));
  await expect.poll(restoredLabels).toEqual(["review", "explorer", "pulls", "changes", "settings"]);

  const restoredPulls = restoredRail.locator('[data-view="pulls"]');
  await restoredPulls.focus();
  await restoredPulls.press("Alt+ArrowDown");
  await expect.poll(restoredLabels).toEqual(["review", "explorer", "changes", "pulls", "settings"]);
  await expect(restoredPulls).toBeFocused();
});

test("moves a panel across the workbench and remembers its floating placement", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "example/movable-list" });
  const app = await world.launch();
  let page = app.page;
  await page.locator(".pull-row").filter({ hasText: repository.title }).click();
  await expect(page.locator(".review-view")).toBeVisible();
  const list = () => page.locator('[data-host="pulls"]');
  const icon = () => page.locator('.rail-action[data-view="pulls"]');
  const start = (await icon().boundingBox())!;
  const width = await page.evaluate(() => innerWidth);
  const dragToRight = async (cancel: boolean) => {
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(width / 2, 300, { steps: 5 });
    await page.mouse.move(width - 80, 300, { steps: 10 });
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
  };
  await dragToRight(true);
  await expect(icon()).toBeAttached();
  await expect(page.locator('.rail.left [data-view="pulls"]')).toHaveCount(1);
  await dragToRight(false);
  await expect(list()).toHaveClass(/right/);
  await expect(list()).toBeVisible();
  await expect(page.locator(".review-view")).toBeVisible();
  await icon().click({ button: "right" });
  await page.getByRole("menuitemradio", { name: "Show Only While in Use" }).click();
  await expect(list()).toHaveClass(/floating/);
  await page.locator(".filehead .path").click();
  await expect(list()).toBeHidden();
  await app.restart();
  page = app.page;
  await expect(page.locator('.rail.right [data-view="pulls"]')).toHaveCount(1);
  await expect(list()).toBeHidden();
  await page.keyboard.press("q");
  await expect(list()).toHaveClass(/floating/);
  await icon().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reset Panel Layout" }).click();
  await expect(page.locator('.rail.left [data-view="pulls"]')).toHaveCount(1);
  await expect(page.locator(".review-view")).toBeVisible();
});
