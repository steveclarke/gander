import { test, expect } from "./fixtures/test.js";
import { McpDriver } from "./drivers/mcp.js";
import { ReviewDriver } from "./drivers/review.js";

test("keeps the code and target visible while composing a note", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/inline-note-composer" });
  const otherRepository = await world.addRepository({ repoId: "acme/other-review", title: "Another project review" });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);

  await review.open(repository.title);
  await review.selectFile("a.rb");
  await app.page.getByRole("button", { name: "Add note (N)" }).click();

  const drawer = app.page.getByRole("complementary", { name: "Notes" });
  const composer = drawer.getByRole("form", { name: "New note" });
  const input = composer.getByRole("textbox", { name: "Note text" });
  await expect(drawer).toBeVisible();
  await expect(composer).toContainText("a.rb:2");
  await expect(app.page.locator(".monaco-editor:visible").first()).toBeVisible();
  await expect(app.page.getByRole("dialog")).toHaveCount(0);
  await drawer.getByRole("button", { name: "Dock notes below the diff" }).click();

  await input.fill("Preserve this unfinished thought");
  await drawer.getByRole("button", { name: "Close notes" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(app.page.locator(".monaco-editor:visible").first()).toBeVisible();

  await review.openNotes();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Preserve this unfinished thought");

  await review.workbench.selectRepository(otherRepository.repoId);
  await expect(app.page.locator('.local-view[aria-label="Explorer"] .project strong')).toHaveText("other-review");
  await review.open(otherRepository.title);
  await expect(composer).toHaveCount(0);
});

test("carries a reviewer note through MCP addressing and reviewer resolution", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/note-lifecycle" });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  const agent = await new McpDriver(world.serviceUrl, world.serviceToken).connect();

  try {
    await review.open(repository.title);
    await review.selectFile("a.rb");
    await review.addNote("Explain why this branch is necessary");
    await review.openNotes();

    const note = app.page.getByRole("listitem").filter({ hasText: "Explain why this branch is necessary" });
    await expect(note.locator(".note-number")).toHaveText("#1");
    await expect(note.getByRole("combobox", { name: "Status for note" })).toHaveValue("open");

    const pickedUp = await agent.notes(repository.repoId, "feature");
    expect(pickedUp.noteCounts).toEqual({ open: 1, in_progress: 0, addressed: 0, resolved: 0 });
    expect(pickedUp.notes).toHaveLength(1);
    expect(pickedUp.notes[0]!.number).toBe(1);
    expect(pickedUp.notes[0]!.sourceContext?.lines).toContain("class A");

    await agent.markInProgress(pickedUp.notes[0]!.id, "Need the reviewer to choose the intended behavior");
    await review.fetchOrigin();
    await expect(note.getByRole("combobox", { name: "Status for note" })).toHaveValue("in_progress");
    await expect(note.getByRole("region", { name: "Waiting on reviewer" })).toContainText("choose the intended behavior");
    expect((await agent.notes(repository.repoId, "feature", pickedUp.lastNoteId!)).notes).toEqual([]);

    await agent.markAddressed(pickedUp.notes[0]!.id, "The reviewer confirmed the branch is required");

    await review.fetchOrigin();
    await expect(note.getByRole("combobox", { name: "Status for note" })).toHaveValue("addressed");
    await expect(note.getByRole("region", { name: "Agent update" })).toContainText("The reviewer confirmed the branch is required");
    await expect(note.getByRole("region", { name: "Waiting on reviewer" })).toHaveCount(0);

    const noteFilter = app.page.getByRole("combobox", { name: "Filter notes by status" });
    await noteFilter.selectOption("addressed");
    await expect(note).toBeVisible();

    await app.page.getByRole("button", { name: "Mark reviewed" }).click();
    await review.fetchOrigin();
    await expect(note.getByRole("combobox", { name: "Status for note" })).toHaveValue("addressed");
    await note.getByRole("combobox", { name: "Status for note" }).selectOption("resolved");
    await noteFilter.selectOption("resolved");
    await expect(note.getByRole("combobox", { name: "Status for note" })).toHaveValue("resolved");

    const completed = await agent.notes(repository.repoId, "feature");
    expect(completed.noteCounts).toEqual({ open: 0, in_progress: 0, addressed: 0, resolved: 1 });
  } finally {
    await agent.close();
  }
});

test("lets the reviewer edit a note and change its status", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/edit-note" });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  const agent = await new McpDriver(world.serviceUrl, world.serviceToken).connect();

  try {
    await review.open(repository.title);
    await review.selectFile("a.rb");
    await review.addNote("Original wording");
    await review.openNotes();

    const note = app.page.getByRole("list", { name: "Review notes" }).getByRole("listitem");
    await expect(note).toContainText("Original wording");
    await note.getByRole("button", { name: "Edit note" }).click();
    const editor = note.getByRole("textbox", { name: "Edit note" });
    await expect(editor).toBeFocused();
    await editor.fill("Updated wording");
    await note.getByRole("button", { name: "Save" }).click();
    await expect(note).toContainText("Updated wording");

    const status = note.getByRole("combobox", { name: "Status for note" });
    await status.focus();
    const statusStyle = await status.evaluate((control) => {
      const pill = control.closest("label");
      if (!pill) throw new Error("status control is missing its pill");
      const controlStyle = getComputedStyle(control);
      const pillStyle = getComputedStyle(pill);
      return {
        height: pill.getBoundingClientRect().height,
        controlOutline: controlStyle.outlineStyle,
        pillOutline: pillStyle.outlineStyle,
        textTransform: controlStyle.textTransform,
      };
    });
    expect(statusStyle).toMatchObject({ controlOutline: "none", pillOutline: "solid", textTransform: "none" });
    expect(statusStyle.height).toBeGreaterThanOrEqual(22);
    await status.selectOption("resolved");
    await expect(status).toHaveValue("resolved");

    const saved = await agent.notes(repository.repoId, "feature");
    expect(saved.noteCounts).toEqual({ open: 0, in_progress: 0, addressed: 0, resolved: 1 });
    expect(saved.notes[0]).toMatchObject({ text: "Updated wording", state: "resolved" });
  } finally {
    await agent.close();
  }
});

test("expands and collapses all notes from either dock", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "acme/note-disclosure" });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);
  await review.open(repository.title);
  await review.addNote("QA: first disclosure note");
  await app.page.getByRole("complementary", { name: "Notes" }).getByRole("button", { name: "Add note (N)" }).click();
  const input = app.page.getByPlaceholder("What needs answering or changing here?");
  await input.fill("QA: second disclosure note");
  await input.press("Enter");
  await expect(input).toHaveCount(0);
  await review.openNotes();
  const drawer = app.page.getByRole("complementary", { name: "Notes" });
  const bodies = drawer.locator("[data-note-body]");
  await expect(bodies).toHaveCount(2);
  for (const dock of ["right", "bottom"]) {
    if (dock === "bottom") await drawer.getByRole("button", { name: "Dock notes below the diff" }).click();
    await drawer.getByRole("button", { name: "Collapse all notes" }).click();
    for (const body of await bodies.all()) await expect(body).toBeHidden();
    const expand = drawer.getByRole("button", { name: "Expand all notes" });
    await expand.focus();
    await expand.press("Enter");
    for (const body of await bodies.all()) await expect(body).toBeVisible();
  }
});

test("keeps note controls fixed and reveals a note's reviewed file in the tree", async ({ world }) => {
  const repository = await world.addRepository({
    repoId: "acme/note-navigation",
    baseFiles: { "src/nested.ts": "const value = 'old';\n" },
    featureFiles: { "src/nested.ts": "const value = 'new';\n" },
  });
  const app = await world.launch();
  const review = new ReviewDriver(app.page);

  await review.open(repository.title);
  await review.selectFile("src/nested.ts");
  await review.addNote("Keep this file easy to find");
  await review.checkFile("src/nested.ts");

  const fileDisplay = app.page.getByRole("toolbar", { name: "Review file display" });
  await fileDisplay.getByRole("button", { name: "Hide reviewed files" }).click();
  await expect(review.file("src/nested.ts")).toHaveCount(0);

  await review.openNotes();
  const drawer = app.page.getByRole("complementary", { name: "Notes" });
  const header = drawer.locator("header");
  const noteList = drawer.getByRole("list", { name: "Review notes" });
  await drawer.evaluate((element) => {
    element.style.height = "80px";
    element.style.alignSelf = "flex-start";
  });
  const headerTop = await header.evaluate((element) => element.getBoundingClientRect().top);
  await noteList.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  expect(await noteList.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await header.evaluate((element) => element.getBoundingClientRect().top)).toBe(headerTop);

  await drawer.getByRole("button", { name: "nested.ts" }).click();
  const revealed = review.file("src/nested.ts");
  await expect(fileDisplay.getByRole("button", { name: "Hide reviewed files" })).toHaveAttribute("aria-pressed", "false");
  await expect(revealed).toBeVisible();
  await expect(revealed).toHaveClass(/sel/);
  await expect(revealed).toHaveClass(/cur/);
});

test("a draft keeps its captured line and source after the head advances", async ({ world }) => {
  const repo = await world.addRepository({ repoId: "acme/draft-revision" });
  const originalHead = repo.headSha;
  const { page } = await world.launch();
  const review = new ReviewDriver(page);
  const agent = await new McpDriver(world.serviceUrl, world.serviceToken).connect();
  try {
    await review.open(repo.title);
    await review.selectFile("a.rb");
    const headLines = page.locator(".modified-in-monaco-diff-editor .view-line");
    await headLines.filter({ hasText: "def go" }).click();
    const addNote = page.locator(".review-editor").getByRole("button", { name: "Add note (N)" });
    await addNote.click();
    const composer = page.getByRole("form", { name: "New note" });
    const text = "Why does this class need this change?";
    await composer.getByRole("textbox", { name: "Note text" }).fill(text);
    await expect(composer).toContainText("a.rb:2");

    await world.rewritePullRequest(repo, { "a.rb": "# inserted above\n# another line\nclass A\n  def go; end\nend\n" });
    await review.fetchOrigin();
    await expect(page.locator(".monaco-diff-editor")).toContainText("inserted above");
    await composer.getByRole("button", { name: "Save" }).click();
    const note = page.getByRole("listitem").filter({ hasText: text });
    await expect(note.locator(".source-context .target")).toContainText("def go");
    await expect(note.getByText("Earlier revision")).toHaveAttribute("title", /captured line may have moved/i);
    await headLines.filter({ hasText: "inserted above" }).click();
    await note.getByRole("button", { name: "a.rb:2" }).click();
    await addNote.click();
    await expect(composer).toContainText("a.rb:2");
    await composer.getByRole("button", { name: "Cancel" }).click();
    const result = await agent.notes(repo.repoId, "feature");
    expect(result.notes[0]).toMatchObject({
      text, file: "a.rb", line: 2, capturedAtSha: originalHead, lineMayHaveMoved: true,
      sourceContext: { startLine: 1, lines: ["class A", "  def go; end", "end", ""] },
    });
  } finally {
    await agent.close();
  }
});
