import { expect, type Page } from "@playwright/test";

export class WorkbenchDriver {
  constructor(readonly page: Page) {}

  async openPullRequests(): Promise<void> {
    const button = this.page.locator('.rail-action[data-view="pulls"]');
    await expect(button).toBeEnabled();
    if (!await this.page.locator(".pulls-view").isVisible()) await button.click();
    await expect(this.page.locator(".pulls-view")).toBeVisible();
  }

  async selectWorktree(branch: string): Promise<void> {
    // The project menu discovers worktrees after opening.
    await this.openExplorer();
    const trigger = this.page.locator('.local-view[aria-label="Explorer"] .project');
    await expect(trigger).not.toContainText("Open Repository");
    await trigger.click();
    await this.page.getByRole("menuitemradio", { name: branch, exact: true }).click();
    await expect(trigger).toContainText(branch);
  }

  async selectRepository(repoId: string): Promise<void> {
    await this.openExplorer();
    const trigger = this.page.locator('.local-view[aria-label="Explorer"] .project');
    await trigger.click();
    const name = repoId.split("/").at(-1) ?? repoId;
    await this.page.getByRole("menuitemradio", { name, exact: true }).click();
    await expect(trigger).toContainText(name);
  }

  private async openExplorer(): Promise<void> {
    const explorer = this.page.locator('.rail-action[data-view="explorer"]');
    if (!await this.page.locator('.local-view[aria-label="Explorer"]').isVisible()) await explorer.click();
    await expect(this.page.locator('.local-view[aria-label="Explorer"]')).toBeVisible();
  }
}
