import { join } from "node:path";
import { test, expect } from "./fixtures/test.js";
import { ReviewDriver } from "./drivers/review.js";
import { WorkbenchDriver } from "./drivers/workbench.js";
import { McpDriver } from "./drivers/mcp.js";

test("explicit file navigation switches the editor and folding or ticking leaves it alone", async ({ world }) => {
  test.setTimeout(120_000);
  const first = await world.addRepository({ repoId: "example/review-navigation", title: "Review the navigation path", featureFiles: { "folder/feature.ts": "export const added = true;\n" } });
  const second = await world.addRepository({ repoId: "example/other-navigation", title: "Compare another review" });
  const checkout = await world.addLocalRepository({ repoId: "example/local-navigation" });
  const app = await world.launch();
  let page = app.page;
  const review = new ReviewDriver(page);
  const workbench = new WorkbenchDriver(page);
  await review.open(first.title);
  await review.selectFile("b.rb");
  await review.addNote("Read this note");
  await review.selectFile("a.rb");
  await review.addNote("Read this answer");
  const agent = await new McpDriver(world.serviceUrl, world.serviceToken).connect();
  try {
    const notes = await agent.notes(first.repoId, "feature");
    await agent.markAddressed(notes.notes.find(note => note.file === "a.rb")!.id, "The answer is here");
  } finally { await agent.close(); }
  await review.fetchOrigin();

  for (const view of ["explorer", "changes"]) {
    await page.locator(`.rail-action[data-view="${view}"]`).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to Right Side" }).click();
  }
  await workbench.selectRepository(checkout.repoId);
  await workbench.selectWorktree("feature");

  const localStrip = () => page.locator(".local-strip");
  const editorFile = () => page.locator(".editor-area .review-editor .filehead");
  const localPanel = (view: "explorer" | "changes") => page.locator(`.local-view[aria-label="${view === "explorer" ? "Explorer" : "Current Diff"}"]`);
  async function localRow(view: "explorer" | "changes") {
    if (!await localPanel(view).isVisible()) await page.locator(`.rail-action[data-view="${view}"]`).click();
    const row = localPanel(view).locator('.tnode:not(.isdir)').filter({ hasText: "a.rb" });
    await expect(row).toBeVisible();
    return row;
  }
  async function openLocal() {
    await (await localRow("explorer")).click();
    await expect(localStrip()).toContainText("local-navigation");
    await expect(page.locator(".editor-area .view-lines")).toContainText("changed_locally");
  }
  async function expectReview(path: string, title = first.title) {
    await expect(localStrip()).toHaveCount(0);
    await expect(page.locator(".top-bar .command")).toContainText(title);
    await expect(editorFile()).toContainText(path);
  }

  const reviewDoors = [
    { name: "pointer file", action: async () => review.file("b.rb").click(), path: "b.rb" },
    { name: "Enter file", action: async () => { await review.file("a.rb").focus(); await page.keyboard.press("Enter"); }, path: "a.rb" },
    { name: "Space file", action: async () => { await review.file("b.rb").focus(); await page.keyboard.press("Space"); }, path: "b.rb" },
    { name: "next file", before: "a.rb", action: async () => page.keyboard.press("j"), path: "b.rb" },
    { name: "previous file", before: "b.rb", action: async () => page.keyboard.press("k"), path: "a.rb" },
    { name: "next unreviewed", before: "a.rb", action: async () => page.keyboard.press("Shift+J"), path: "b.rb" },
    { name: "previous unreviewed", before: "b.rb", action: async () => page.keyboard.press("Shift+K"), path: "a.rb" },
    { name: "quick open", action: async () => {
      await page.keyboard.press(process.platform === "darwin" ? "Meta+p" : "Control+p");
      await page.getByRole("combobox", { name: "Search files in this pull request" }).fill("b.rb");
      await page.getByRole("dialog", { name: "Quick file jump" }).getByRole("option").click();
    }, path: "b.rb" },
    { name: "answer", action: async () => page.locator(".review-view .answer button").filter({ hasText: "Read this answer" }).click(), path: "a.rb" },
    { name: "note location", action: async () => {
      await page.keyboard.press("Shift+N");
      await page.getByRole("listitem").filter({ hasText: "Read this note" }).locator("[data-note-location]").click();
    }, path: "b.rb" },
  ];
  for (const entry of reviewDoors) await test.step(entry.name, async () => {
    if (entry.before) await review.selectFile(entry.before);
    await openLocal();
    await page.locator(".editor-area .view-line").first().click();
    await entry.action();
    await expectReview(entry.path);
  });

  await test.step("fold and tick while looking at a local file", async () => {
    await openLocal();
    await page.locator(".review-view .tnode.isdir").filter({ hasText: "folder" }).first().click();
    await expect(localStrip()).toBeVisible();
    const check = review.file("a.rb").getByRole("checkbox");
    await expect(check).toHaveAttribute("aria-checked", "false");
    await check.click();
    await expect(check).toHaveAttribute("aria-checked", "true");
    await expect(localStrip()).toBeVisible();
    await check.click();
    await expect(check).toHaveAttribute("aria-checked", "false");
    await expect(localStrip()).toBeVisible();
  });

  await test.step("opening a folded folder arrives at its file before Space ticks it", async () => {
    const folder = page.locator(".review-view .tnode.isdir").filter({ hasText: "folder" }).first();
    const child = review.file("folder/feature.ts");
    const check = child.getByRole("checkbox");
    for (const fromLocal of [false, true]) {
      await review.selectFile("a.rb");
      if (fromLocal) await openLocal();
      if (await child.isVisible()) await folder.click();
      else { await folder.click(); await folder.click(); }
      await expect(child).toHaveCount(0);
      await page.keyboard.press("o");
      await expectReview("folder/feature.ts");
      await page.keyboard.press("Space");
      await expect(check).toHaveAttribute("aria-checked", "true");
      await expect(review.file("a.rb").getByRole("checkbox")).toHaveAttribute("aria-checked", "false");
      await page.keyboard.press("Space");
      await expect(check).toHaveAttribute("aria-checked", "false");
    }
  });

  await test.step("next and previous unreviewed return from local reading even with one file left", async () => {
    await review.checkFile("b.rb");
    await review.checkFile("folder/feature.ts");
    await review.selectFile("a.rb");
    const check = review.file("a.rb").getByRole("checkbox");
    for (const key of ["Shift+J", "Shift+K"]) {
      await openLocal();
      await page.locator(".editor-area .view-line").first().click();
      await page.keyboard.press(key);
      await expectReview("a.rb");
      await expect(check).toHaveAttribute("aria-checked", "false");
    }
    await review.checkFile("a.rb");
    await openLocal();
    await page.locator(".editor-area .view-line").first().click();
    for (const key of ["Shift+J", "Shift+K"]) {
      await page.keyboard.press(key);
      await expect(localStrip()).toBeVisible();
    }
    for (const path of ["a.rb", "b.rb", "folder/feature.ts"]) {
      const tick = review.file(path).getByRole("checkbox");
      await expect(tick).toHaveAttribute("aria-checked", "true");
      await tick.click();
      await expect(tick).toHaveAttribute("aria-checked", "false");
    }
    await review.selectFile("b.rb");
  });

  await test.step("list row, Back, Forward and CLI", async () => {
    await openLocal();
    await review.open(second.title);
    await expectReview("a.rb", second.title);
    await openLocal();
    await page.getByRole("button", { name: /Back to review-navigation/ }).click();
    await expectReview("b.rb");
    await openLocal();
    await page.getByRole("button", { name: /Forward to other-navigation/ }).click();
    await expectReview("a.rb", second.title);
    await openLocal();
    await world.runCli(first, join(world.root, "navigation-cli"));
    await expectReview("b.rb");
  });

  for (const view of ["explorer", "changes"] as const) {
    for (const activation of ["pointer", "Enter", "Space"] as const) await test.step(`${view} ${activation}`, async () => {
      await review.selectFile("a.rb");
      await expectReview("a.rb");
      const row = await localRow(view);
      await expect(localStrip()).toHaveCount(0);
      if (activation === "pointer") await row.click();
      else { await row.focus(); await page.keyboard.press(activation); }
      await expect(localStrip()).toContainText("local-navigation");
      await expect(page.locator(".editor-area .view-lines").last()).toContainText("changed_locally");
    });
  }

  await test.step("restart restores the open review after reading a local file", async () => {
    await openLocal();
    await app.restart();
    page = app.page;
    await expectReview("a.rb");
  });
});
