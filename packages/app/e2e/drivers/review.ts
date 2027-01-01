import { expect, type Locator, type Page } from "@playwright/test";
import { WorkbenchDriver } from "./workbench.js";

export class ReviewDriver {
  readonly workbench: WorkbenchDriver;

  constructor(private readonly page: Page) {
    this.workbench = new WorkbenchDriver(page);
  }

  pullRequest(title: string): Locator {
    return this.page.locator(".pull-row").filter({ hasText: title });
  }

  file(path: string): Locator {
    const name = path.split("/").at(-1) ?? path;
    return this.page.locator(".review-view .tnode").filter({
      has: this.page.locator(`.fname:text-is("${name.replaceAll('"', '\\"')}")`),
    });
  }

  async open(title: string): Promise<void> {
    await this.workbench.openPullRequests();
    await this.pullRequest(title).click();
    await expect(this.page.locator(".top-bar .command")).toContainText(title);
    await expect(this.page.locator(".review-view .tnode").first()).toBeVisible();
    await expect(this.page.getByText("Checking for newer commits…")).toHaveCount(0);
  }

  async selectFile(path: string): Promise<void> {
    await this.file(path).click();
  }

  async checkFile(path: string): Promise<void> {
    if (!await this.page.locator(".review-view").isVisible()) await this.page.locator('.rail-action[data-view="review"]').click();
    const checkbox = this.file(path).getByRole("checkbox");
    await checkbox.click();
    await expect(checkbox).toHaveAttribute("aria-checked", "true");
  }

  async fetchOrigin(): Promise<void> {
    if (await this.page.locator(".pulls-view").isVisible()) await this.page.getByRole("button", { name: "Check for changes now" }).click();
    else await this.page.getByRole("button", { name: "Fetch origin" }).click();
  }

  async addNote(text: string): Promise<void> {
    await this.page.locator(".filehead").getByRole("button", { name: "Add note (N)" }).click();
    await expect(this.page.getByRole("complementary", { name: "Notes" })).toBeVisible();
    const input = this.page.getByPlaceholder("What needs answering or changing here?");
    await input.fill(text);
    await input.press("Enter");
    await expect(input).toHaveCount(0);
  }

  async openNotes(): Promise<void> {
    const heading = this.page.getByRole("heading", { name: "Notes", exact: true });
    if (!await heading.isVisible()) await this.page.getByRole("button", { name: "Notes", exact: true }).click();
    await expect(heading).toBeVisible();
  }

  async expectProgress(done: number, total: number): Promise<void> {
    const progress = this.page.locator(".finish-bar .count");
    if (done === total) await expect(progress).toContainText(/Both files reviewed|All \d+ files reviewed|The one file is reviewed|You finished this review/);
    else await expect(progress).toContainText(`${done} of ${total} file`);
  }
}
