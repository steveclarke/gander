import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./fixtures/test.js";
import { ReviewDriver } from "./drivers/review.js";

test("decodes both sides of a changed image through blob URLs", async ({ world }) => {
  const resources = resolve(import.meta.dirname, "../resources");
  const repository = await world.addRepository({
    repoId: "acme/images",
    baseFiles: { "preview.png": await readFile(resolve(resources, "icon.png")) },
    featureFiles: { "preview.png": await readFile(resolve(resources, "icon-dev.png")) },
  });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);

  await review.open(repository.title);
  await review.selectFile("preview.png");
  const images = app.page.locator(".image-diff img");
  await expect(images).toHaveCount(2);
  await expect.poll(async () => images.evaluateAll((elements) => elements.every((element) => {
    const image = element as HTMLImageElement;
    return image.complete && image.naturalWidth > 0 && image.naturalHeight > 0;
  }))).toBe(true);
  await expect.poll(async () => images.evaluateAll((elements) => elements.every((element) => (
    (element as HTMLImageElement).src.startsWith("blob:")
  )))).toBe(true);
});


test("a prepared image waits for the first live verification and loads at the identical revision", async ({ world }) => {
  const resources = resolve(import.meta.dirname, "../resources");
  const first = await world.addRepository({ repoId: "acme/first" });
  const image = await world.addRepository({ repoId: "acme/prepared-image", title: "Prepared image", baseFiles: { "0-preview.png": await readFile(resolve(resources, "icon.png")) }, featureFiles: { "0-preview.png": await readFile(resolve(resources, "icon-dev.png")) } });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  await review.open(first.title);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  world.github.beforeDetails = repoId => repoId === image.repoId ? held : undefined;
  try {
    await review.workbench.openPullRequests();
    await review.pullRequest(image.title).click();
    await expect(review.file("0-preview.png")).toBeVisible();
    await review.selectFile("0-preview.png");
    await expect(app.page.getByText("Loading image preview…")).toBeVisible();
    await expect(app.page.getByText("Image preview failed:")).toHaveCount(0);
    release();
    const images = app.page.locator(".image-diff img");
    await expect(images).toHaveCount(2);
    await expect.poll(() => images.evaluateAll(elements => elements.every(element => (element as HTMLImageElement).naturalWidth > 0))).toBe(true);
  } finally { release(); }
});
