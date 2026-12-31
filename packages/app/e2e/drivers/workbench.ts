import { expect, type Page } from "@playwright/test";

export class WorkbenchDriver {
  constructor(readonly page: Page) {}

  async openPullRequests(): Promise<void> {
    const button = this.page.getByRole("button", { name: "Pull Requests", exact: true });
    await expect(button).toBeEnabled();
    if (!await this.page.locator(".review-inbox").isVisible()) await button.click();
    await expect(this.page.locator(".review-inbox")).toBeVisible();
    if (await button.getAttribute("aria-expanded") !== "true") await button.click();
    await expect(this.page.locator(".review-inbox.expanded")).toBeVisible();
  }

  async selectWorktree(branch: string): Promise<void> {
    // Explorer becomes available once startup has loaded the repository's worktrees.
    await expect(this.page.getByRole("button", { name: "Explorer", exact: true })).toBeEnabled();
    const trigger = this.page.locator('button[aria-controls="target-picker"]');
    await trigger.click();
    await this.page.locator(".worktree-row").filter({ hasText: branch }).click();
    await expect(trigger).toContainText(branch);
    await expect(this.page.locator(".context-title span")).toHaveText(branch);
  }

  async selectRepository(repoId: string): Promise<void> {
    const trigger = this.page.locator('button[aria-controls="target-picker"]');
    await trigger.click();
    await this.page.locator(".picker-row").filter({ hasText: repoId }).click();
    await expect(trigger).toContainText(repoId.split("/").at(-1) ?? repoId);
    if (await this.page.locator(".review-inbox").isVisible()) {
      await trigger.click();
      const local = this.page.getByRole("button", { name: "Open project workspace" });
      if (await local.isVisible()) await local.click();
      else { await trigger.click(); await this.page.getByRole("button", { name: "Explorer", exact: true }).click(); }
    }
  }
}
