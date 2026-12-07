import { test, expect } from "./fixtures/test.js";
import { ReviewDriver } from "./drivers/review.js";

test("keeps cached reads, rejects offline writes, and refreshes authoritatively after recovery", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/service-recovery" });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  const status = app.page.locator("footer").getByRole("status");
  const error = app.page.locator(".error-banner");

  await review.open(repository.title);
  await review.checkFile("a.rb");
  await world.stopService();
  world.uncheckFileInService(repository, "a.rb");

  await app.page.getByRole("button", { name: "Refresh pull requests" }).click();
  await expect(status).toContainText("Service unreachable · showing cached review");
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");

  await review.file("b.rb").getByRole("checkbox").click();
  await expect(error).toContainText("This change was not saved and will not be retried.");
  await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");

  await world.startService();
  await review.file("b.rb").getByRole("checkbox").click();
  await expect(error).toContainText("showing cached service data");
  await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");

  await review.fetchOrigin();
  await expect(status).toContainText("Service connected");
  await expect(error).toHaveCount(0);
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
  await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");

  await review.file("b.rb").getByRole("checkbox").click();
  await expect(review.file("b.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
});

test("refreshes pull requests after an outage when a checked file has changed", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/service-recovery" });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  const refreshList = app.page.getByRole("button", { name: "Refresh pull requests" });
  const listError = app.page.getByText("Could not list pull requests.", { exact: false });

  await review.open(repository.title);
  await review.checkFile("a.rb");
  await world.stopService();
  await refreshList.click();
  await expect(listError).toBeVisible();

  await world.rewritePullRequest(repository, { "a.rb": "class A\n  def changed; end\nend\n" });
  await world.startService();
  await refreshList.click();
  await expect(review.pullRequest(repository.title)).toBeVisible();
  await expect(listError).toHaveCount(0);

  await review.fetchOrigin();
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
  await review.checkFile("a.rb");
});

test("reconnects the open review and pull request list on the health poll", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/automatic-recovery" });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  const status = app.page.locator("footer").getByRole("status");
  const listError = app.page.getByText("Could not list pull requests.", { exact: false });

  await review.open(repository.title);
  await review.checkFile("a.rb");
  await world.stopService();
  await app.page.getByRole("button", { name: "Refresh pull requests" }).click();
  await expect(listError).toBeVisible();
  await expect(status).toContainText("Service unreachable · showing cached review");
  world.uncheckFileInService(repository, "a.rb");

  await world.startService();
  await expect(review.pullRequest(repository.title)).toBeVisible({ timeout: 25_000 });
  await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
  await expect(status).toContainText("Service connected");
  await review.checkFile("b.rb");
});
