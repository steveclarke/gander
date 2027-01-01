import { test, expect } from "./fixtures/test.js";
import { ReviewDriver } from "./drivers/review.js";

test("review file toolbar controls folder disclosure and remaining files", async ({ world }) => {
  const repository = await world.addRepository({
    repoId: "acme/review-toolbar",
    baseFiles: {
      "docs/guide.md": "old guide\n",
      "src/nested/worker.ts": "old worker\n",
      "src/main.ts": "old main\n",
      "README.md": "old readme\n",
    },
    featureFiles: {
      "docs/guide.md": "new guide\n",
      "src/nested/worker.ts": "new worker\n",
      "src/main.ts": "new main\n",
      "README.md": "new readme\n",
    },
  });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);

  await review.open(repository.title);
  const toolbar = app.page.locator(".review-view .panel-head");
  await expect(toolbar.getByRole("button")).toHaveCount(5);
  await expect(toolbar).toBeVisible();
  const progress = app.page.locator(".finish-bar .count");
  await expect(progress).toContainText("0 of 6 files reviewed");

  await toolbar.getByRole("button", { name: "Fold all folders" }).click();
  await expect(review.file("src/main.ts")).toHaveCount(0);
  await toolbar.getByRole("button", { name: "Unfold all folders" }).click();
  await expect(review.file("src/main.ts")).toBeVisible();

  // A reviewed top-level file cannot be hidden by folding a parent folder. This is the
  // important behavior: Remaining filters files, rather than merely collapsing directories.
  await review.checkFile("a.rb");
  await review.file("src/main.ts").getByRole("checkbox").click();
  const partialDirectory = review.file("src").getByRole("checkbox");
  await expect(partialDirectory).toHaveAttribute("aria-checked", "mixed");
  const warningColor = await app.page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--warning)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  expect(await partialDirectory.evaluate((element) => getComputedStyle(element).color)).toBe(warningColor);

  const reviewedVisibility = toolbar.getByRole("button", { name: /^(Hide|Show) reviewed files$/ });
  await expect(reviewedVisibility).toHaveAttribute("aria-label", "Hide reviewed files");
  await reviewedVisibility.click();
  await expect(reviewedVisibility).toHaveAttribute("aria-pressed", "true");
  await expect(reviewedVisibility).toHaveAttribute("aria-label", "Show reviewed files");
  await expect(progress).toContainText("2 of 6 files reviewed");
  await expect(review.file("a.rb")).toHaveCount(0);
  await expect(review.file("src/main.ts")).toHaveCount(0);

  await reviewedVisibility.click();
  await expect(reviewedVisibility).toHaveAttribute("aria-pressed", "false");
  await expect(review.file("a.rb")).toBeVisible();
  await expect(review.file("src/main.ts")).toBeVisible();
});

test("collapses folders whose files are fully reviewed", async ({ world }) => {
  const repository = await world.addRepository({
    repoId: "acme/collapse-reviewed-folders",
    baseFiles: {
      "docs/guide.md": "old guide\n",
      "src/main.ts": "old main\n",
    },
    featureFiles: {
      "docs/guide.md": "new guide\n",
      "src/main.ts": "new main\n",
    },
  });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);

  await review.open(repository.title);
  const toolbar = app.page.locator(".review-view .panel-head");
  const collapseReviewed = toolbar.getByRole("button", { name: "Fold finished folders" });
  await expect(collapseReviewed).toBeDisabled();

  await review.file("docs").getByRole("checkbox").click();
  await expect(collapseReviewed).toBeEnabled();
  await collapseReviewed.click();

  await expect(review.file("docs")).toBeVisible();
  await expect(review.file("docs/guide.md")).toHaveCount(0);
  await expect(review.file("src/main.ts")).toBeVisible();
});

test("keeps review actions inside the minimum-width sidebar", async ({ world }) => {
  const repository = await world.addRepository({
    repoId: "acme/narrow-review-toolbar",
    baseFiles: {
      "docs/guide.md": "old guide\n",
      "src/main.ts": "old main\n",
    },
    featureFiles: {
      "docs/guide.md": "new guide\n",
      "src/main.ts": "new main\n",
    },
  });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  await review.open(repository.title);
  const header = app.page.locator(".review-view .panel-head");
  const toolbar = header;
  await expect(toolbar.getByRole("button", { name: "Hide reviewed files" })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Move or change Review Files" })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Fold all folders" })).toBeVisible();
  expect(await header.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

  const sidebar = app.page.locator('[data-host="review"]');
  for (const width of [240, 250, 264, 280, 360, 520]) {
    await sidebar.evaluate((element, value) => { element.style.width = `${value}px`; }, width);
    expect(await header.evaluate((element) => element.scrollWidth <= element.clientWidth), `${width}px`).toBe(true);
  }
  await sidebar.evaluate((element) => { element.style.width = "240px"; });
  await toolbar.getByRole("button", { name: "Fold all folders" }).click();
  await expect(review.file("src/main.ts")).toHaveCount(0);

  await toolbar.getByRole("button", { name: "Unfold all folders" }).click();
  await expect(review.file("src/main.ts")).toBeVisible();
});
