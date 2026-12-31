import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "./fixtures/test.js";
import { ReviewDriver } from "./drivers/review.js";
import type { GithubActorFixture } from "./fixtures/github-server.js";

test("shows owner identities on standalone and stacked pull requests at both sidebar widths", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "paper-kite/field-guide" });
  for (let number = 2; number <= 6; number++) await repository.checkout.git(["update-ref", `refs/pull/${number}/head`, repository.headSha]);
  const avatarHost = "https://avatars.githubusercontent.com";
  const author: GithubActorFixture = {
    login: "mara-vale", name: "Mara Vale", avatarUrl: avatarHost + "/fixture-mara",
  };
  const assignee: GithubActorFixture = {
    login: "devon-reed", name: "Devon Reed", avatarUrl: avatarHost + "/fixture-devon",
  };
  const longName = "Alexandra Montgomery-Winterbourne";
  const longTitle = "Preserve annotations when accepting a revised navigation outline";
  const refs = { baseSha: repository.baseSha, headSha: repository.headSha, requestedReviewers: [] };
  const stack = { id: 1, size: 2 };
  const config = JSON.parse(await readFile(world.configPath, "utf8"));
  config.settings.workbench.colorTheme = "Gander Light";
  await writeFile(world.configPath, JSON.stringify(config));

  world.github.register(repository.repoId, [
    { ...refs, number: 1, title: "Keep search results in order", user: author },
    { ...refs, number: 2, title: "Add keyboard shortcuts", user: author, assignees: [assignee] },
    { ...refs, number: 3, title: "Update search dependencies", user: { login: "build-owl[bot]", type: "Bot" } },
    { ...refs, number: 4, title: longTitle, user: {
      login: "alexandra-mw", name: longName, avatarUrl: avatarHost + "/fixture-broken",
    } },
    { ...refs, number: 5, title: "Index recent files", user: assignee, stack: { ...stack, position: 1 } },
    { ...refs, number: 6, title: "Show recent files in search", user: author, stack: { ...stack, position: 2 } },
  ]);
  const { page } = await world.launch();
  await page.route(avatarHost + "/fixture-*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/fixture-broken") return route.abort();
    const mara = path === "/fixture-mara";
    const background = mara ? "#e0a171" : "#7eb2a7";
    const foreground = mara ? "#683a3a" : "#254e61";
    const avatar = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
      <path fill="${background}" d="M0 0h40v40H0z"/>
      <circle cx="20" cy="15" r="8" fill="${foreground}"/>
      <circle cx="20" cy="38" r="15" fill="${foreground}"/>
    </svg>`;
    await route.fulfill({ contentType: "image/svg+xml", body: avatar });
  });
  await page.reload();
  const review = new ReviewDriver(page);
  await review.workbench.openPullRequests();

  const list = page.getByRole("listbox", { name: "Open pull requests" });
  const row = (title: string) => list.getByRole("option").filter({ hasText: title });
  const authorRow = row("Keep search results in order");
  await expect(authorRow.getByText("Mara Vale", { exact: true })).toBeVisible();
  await expect(authorRow.locator(".pr-owner-name")).toHaveAttribute("title", "mara-vale");
  await expect(authorRow).toHaveAccessibleName(/Keep search results in order.*Mara Vale/);
  await expect(authorRow.locator("img.loaded")).toHaveJSProperty("naturalWidth", 40);
  const assignedRow = row("Add keyboard shortcuts");
  await expect(assignedRow.getByText("Devon Reed", { exact: true })).toBeVisible();
  await expect(assignedRow.getByText("Mara Vale", { exact: true })).toHaveCount(0);
  await expect(row("Update search dependencies").getByText("build-owl[bot]", { exact: true })).toBeVisible();
  const longRow = row(longTitle);
  await expect(longRow.getByText(longName, { exact: true })).toBeVisible();
  await expect(longRow.locator(".pr-avatar")).toHaveText("AM");
  await expect(longRow.locator("img")).toHaveCount(0);
  const stackGroup = list.getByRole("group", { name: "Stack of 2 pull requests" });
  const stackedRow = stackGroup.getByRole("option").filter({ hasText: "Index recent files" });
  const stackedOwner = stackedRow.getByText("Devon Reed", { exact: true });
  await expect(stackedOwner).toBeVisible();
  await expect(stackedRow.locator(".pr-owner-name")).toHaveAttribute("title", "devon-reed");
  await expect(stackedRow).toHaveAccessibleName(/Index recent files.*Devon Reed/);
  await expect(stackGroup.getByRole("option").filter({ hasText: "Show recent files in search" }))
    .toContainText("Mara Vale");

  const sidebar = page.locator(".review-inbox");
  const screenshotDir = process.env.GANDER_PR_OWNERS_SCREENSHOTS;
  await expect(sidebar).toHaveCSS("width", "410px");
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "default.png") });

  const splitter = await page.getByRole("separator", { name: "", exact: true }).first().boundingBox();
  if (!splitter) throw new Error("Sidebar splitter is outside the window");
  const x = splitter.x + splitter.width / 2;
  const y = splitter.y + splitter.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y, { steps: 5 });
  await page.mouse.up();

  await expect(sidebar).toHaveCSS("width", "340px");
  const sizes = await list.getByRole("option").evaluateAll((rows) => rows.map((element) => ({
    row: element.clientWidth, contents: element.scrollWidth,
  })));
  expect(sizes.every(({ row, contents }) => row === contents)).toBe(true);
  const titleWraps = await longRow.locator(".row-title").evaluate(element => element.scrollWidth === element.clientWidth && element.getBoundingClientRect().height >= 24);
  expect(titleWraps).toBe(true);
  await page.mouse.move(splitter.x + 48, splitter.y);
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "narrow.png") });

  await review.open("Index recent files");
  await review.checkFile("a.rb");
  await review.expectProgress(1, 2);
  await expect(stackedOwner).toBeVisible();
  expect(await stackedOwner.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(30);
  expect(await stackedRow.evaluate((element) => element.scrollWidth)).toBe(
    await stackedRow.evaluate((element) => element.clientWidth),
  );
});
