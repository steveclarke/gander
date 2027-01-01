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
