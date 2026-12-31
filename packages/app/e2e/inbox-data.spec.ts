import { execFile } from "node:child_process";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { GanderApi } from "../src/api.js";
import { expect, test } from "./fixtures/test.js";

const git = promisify(execFile);

test("warm scratch launch verifies and prepares a candidate while the global list is delayed", async ({ world }) => {
  test.setTimeout(120_000);
  const runs = Number(process.env.GANDER_INBOX_TIMING_RUNS ?? 1);
  const repository = await world.addRepository({ repoId: "example/atlas" });
  const second = await world.addRepository({ repoId: "example/birch" });
  for (let i = 0; i < 10; i++) await world.addRepository({ repoId: `example/project-${i}` });
  world.github.updatePullRequest(second.repoId, {
    number: second.number, title: second.title, headSha: second.headSha,
    baseSha: second.baseSha, requestedReviewers: ["e2e-reviewer"],
  });
  world.github.updatePullRequest(repository.repoId, {
    number: repository.number, title: repository.title, headSha: repository.headSha,
    baseSha: repository.baseSha, requestedReviewers: ["e2e-reviewer"],
  });
  world.delayInboxReads(100);
  await world.restartService();
  world.github.beforeInboxCandidate = () => new Promise(resolve => setTimeout(resolve, 100));
  const app = await world.launch();
  const first = await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.refreshInbox());
  expect(first.rows[0]?.needsYou).toBe(true);
  for (const repo of [repository, second]) {
    const clone = join(world.clonesPath, repo.repoId.replace("/", "__") + ".git");
    await expect.poll(async () => {
      try {
        await git("git", ["-C", clone, "cat-file", "-e", `${repo.baseSha}^{commit}`]);
        return (await git("git", ["-C", clone, "rev-parse", `${repo.headSha}^{commit}`])).stdout.trim();
      }
      catch { return null; }
    }).toBe(repo.headSha);
  }
  await app.close(false);
  // An upgrade also has the previous format, which saved facts and candidate keys
  // but did not yet persist the derived row list.
  const cachePath = join(world.userDataPath, "inbox-candidates.json");
  const cached = JSON.parse(await readFile(cachePath, "utf8"));
  delete cached.rows;
  await writeFile(cachePath, JSON.stringify(cached));

  const timings: number[] = [];
  for (let run = 0; run < runs; run++) {
    const obsolete = runs > 1 && run >= Math.ceil(runs / 2);
    if (obsolete) world.github.updatePullRequest(repository.repoId, {
      number: repository.number, title: repository.title, headSha: repository.headSha,
      baseSha: repository.baseSha, draft: true, requestedReviewers: ["e2e-reviewer"],
    });
    const expected = obsolete ? second : repository;
    let listFinished = false;
    world.github.beforeInboxList = async () => {
      await new Promise(resolve => setTimeout(resolve, 8_000));
      listFinished = true;
    };
    const priorListRequests = world.github.inboxListRequests;
    const started = performance.now();
    await app.launch();
    const saved = await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot());
    expect(saved.rows.length).toBe(12);
    expect(saved.refreshing).toBe(true);
    const candidate = await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.openInboxCandidate());
    const elapsed = performance.now() - started;
    expect(candidate?.key).toEqual({ repoId: expected.repoId, prNumber: expected.number });
    expect(candidate?.view.files[0]?.headContent).toBeTruthy();
    expect(world.github.inboxCandidateRequests).toBeGreaterThan(0);
    expect(world.github.inboxListRequests).toBeGreaterThan(priorListRequests);
    expect(listFinished).toBe(false);
    expect(elapsed).toBeLessThan(5_000);
    timings.push(elapsed);
    await app.close(false);
  }
  const sorted = timings.toSorted((a, b) => a - b);
  console.log(`Process launch to verified first diff ready, ${runs} runs, 12 repositories, 100 ms simulated targeted RTT, global listing delayed 8000 ms: p95 ${sorted[Math.ceil(runs * 0.95) - 1]!.toFixed(0)} ms, max ${sorted.at(-1)!.toFixed(0)} ms`);
});
