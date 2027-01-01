import { test, expect } from "./fixtures/test.js";

test("opens and reviews pull requests under each repository's own GitHub account", async ({ world }) => {
  const first = await world.addRepository({ repoId: "alpha/atlas", title: "Atlas change" });
  const second = await world.addRepository({ repoId: "beta/beacon", title: "Beacon change" });
  const accounts = [
    { repository: first, token: "alpha-fixture", login: "atlas-reviewer" },
    { repository: second, token: "beta-fixture", login: "beacon-reviewer" },
  ];
  for (const { repository, token, login } of accounts) {
    world.github.requireToken(repository.repoId, token, login);
    world.github.register(repository.repoId, [{ number: repository.number, title: repository.title,
      baseSha: repository.baseSha, headSha: repository.headSha, requestedReviewers: [login] }]);
  }
  const app = await world.launch({ repositoryCredentials: Object.fromEntries(accounts.map(({ repository, token }) => [repository.repoId, token])) });
  const page = app.page;
  for (const { repository } of accounts) {
    const row = page.locator(".pull-row").filter({ hasText: repository.title });
    await expect(row).toContainText("You were asked to review it");
    await row.click();
    await expect(page.locator(".top-bar .command")).toContainText(repository.title);
    const file = page.locator('.review-view .tnode[title="a.rb"]');
    await expect(file).toBeVisible();
    await expect(page.getByText("Checking for newer commits…")).toHaveCount(0);
    await file.getByRole("checkbox").click();
    await expect(file.getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
    // The fake GitHub rejects a mutation unless it uses the repository's assigned token.
    await expect.poll(() => world.github.isViewed(repository.repoId, "a.rb")).toBe(true);
    await page.getByRole("button", { name: /Pull Requests \(Q\)/ }).click();
  }
});
