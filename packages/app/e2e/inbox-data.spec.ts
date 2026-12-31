import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GanderApi } from "../src/api.js";
import { expect, test } from "./fixtures/test.js";

const git = promisify(execFile);

test("warm scratch launch verifies and prepares a candidate while the global list is delayed", async ({ world }) => {
  const repository = await world.addRepository({ repoId: "example/atlas" });
  world.github.updatePullRequest(repository.repoId, {
    number: repository.number, title: repository.title, headSha: repository.headSha,
    baseSha: repository.baseSha, requestedReviewers: ["e2e-reviewer"],
  });
  await world.restartService({ version: "0.11.2" });
  const app = await world.launch();
  const first = await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.refreshInbox());
  expect(first.rows[0]?.needsYou).toBe(true);
  const clone = join(world.clonesPath, "example__atlas.git");
  await expect.poll(async () => {
    try { return (await git("git", ["-C", clone, "rev-parse", "refs/gander/pr/1"])).stdout.trim(); }
    catch { return null; }
  }).toBe(repository.headSha);
  await app.close(false);

  let listFinished = false;
  world.github.beforeInboxList = async () => {
    await new Promise(resolve => setTimeout(resolve, 8_000));
    listFinished = true;
  };
  const started = performance.now();
  await app.launch();
  const candidate = await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.openInboxCandidate());
  const elapsed = performance.now() - started;
  expect(candidate?.key).toEqual({ repoId: repository.repoId, prNumber: repository.number });
  expect(candidate?.view.files[0]?.headContent).toBeTruthy();
  expect(world.github.inboxCandidateRequests).toBeGreaterThan(0);
  expect(listFinished).toBe(false);
  console.log(`Process launch to verified first diff ready: ${elapsed.toFixed(0)} ms, global listing delayed 8000 ms`);
  expect(elapsed).toBeLessThan(5_000);
});
