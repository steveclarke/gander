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
  const owners = ["alpha", "cedar", "maple"];
  const repository = await world.addRepository({ repoId: "alpha/atlas" });
  const second = await world.addRepository({ repoId: "cedar/birch" });
  const repositories = [repository, second];
  for (let i = 0; i < 10; i++) repositories.push(await world.addRepository({ repoId: `${owners[i % 3]}/project-${i}` }));
  const restricted = process.env.GANDER_INBOX_TIMING_BASELINE !== "1";
  const credentials: Record<string, string> = {};
  for (const [index, repo] of repositories.entries()) {
    const owner = repo.repoId.split("/")[0]!;
    const token = `fixture-${owner}`;
    if (restricted) {
      credentials[repo.repoId] = token;
      world.github.requireToken(repo.repoId, token);
      world.github.rollupDeniedTokens.add(token);
    }
    // Forty open pull requests; the two newest have local Git objects.
    const count = index < 4 ? 4 : 3;
    world.github.register(repo.repoId, Array.from({ length: count }, (_, number) => ({
      number: number + 1, title: number === 0 ? repo.title : `Example ${number + 1}`,
      headSha: number === 0 ? repo.headSha : (index * 100 + number).toString(16).padStart(40, "0"),
      baseSha: repo.baseSha, requestedReviewers: [], checks: "SUCCESS", status: "SUCCESS", action: "success",
    })));
  }
  world.github.updatePullRequest(second.repoId, {
    number: second.number, title: second.title, headSha: second.headSha,
    baseSha: second.baseSha, createdAt: "2026-01-02T00:00:00Z", requestedReviewers: ["e2e-reviewer"], status: "SUCCESS", action: "success",
  });
  world.github.updatePullRequest(repository.repoId, {
    number: repository.number, title: repository.title, headSha: repository.headSha,
    baseSha: repository.baseSha, createdAt: "2026-01-03T00:00:00Z", requestedReviewers: ["e2e-reviewer"], status: "SUCCESS", action: "success",
  });
  world.delayInboxReads(100);
  await world.restartService();
  world.github.beforeInboxCandidate = () => new Promise(resolve => setTimeout(resolve, 100));
  const app = await world.launch(restricted ? { repositoryCredentials: credentials } : {});
  const refreshStarted = performance.now();
  const first = await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.refreshInbox());
  expect(first.rows[0]?.repoId).toBe(repository.repoId);
  expect(first.rows).toHaveLength(40);
  const initialRefresh = performance.now() - refreshStarted;
  if (restricted) await expect.poll(async () => (await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot())).rows.every(row => row.checks === "SUCCESS")).toBe(true);
  await expect.poll(async () => (await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot())).rows.every(row => row.pr.owner?.name === "Mira Quill")).toBe(true);
  const initialRequests = world.github.githubRequests;
  if (restricted) {
    expect(world.github.inboxListRequests).toBe(6);
    expect(world.github.checkRequests).toBe(40);
  }
  const forceStarted = performance.now();
  await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.refreshInbox("force"));
  const forceRefresh = performance.now() - forceStarted;
  if (restricted) {
    await expect.poll(() => world.github.conditionalListRequests).toBe(12);
    expect(world.github.inboxListRequests).toBe(9);
    await expect.poll(async () => (await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot())).rows.every(row => row.checks === "SUCCESS")).toBe(true);
    await expect.poll(() => world.github.checkRequests).toBe(80);
  }
  console.log(`40 PRs, three owners: first refresh ${initialRefresh.toFixed(0)} ms, ${initialRequests} GitHub total requests; forced refresh ${forceRefresh.toFixed(0)} ms, ${world.github.githubRequests - initialRequests} total requests`);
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
    let listFinished = false;
    world.github.beforeInboxList = async () => {
      await new Promise(resolve => setTimeout(resolve, 8_000));
      listFinished = true;
    };
    const priorListRequests = world.github.inboxListRequests;
    const started = performance.now();
    await app.launch();
    const saved = await app.page.evaluate(() => (window as unknown as { gander: GanderApi }).gander.inboxSnapshot());
    expect(saved.rows.length).toBe(40);
    expect(saved.refreshing).toBe(true);
    const view = await app.page.evaluate(key => (window as unknown as { gander: GanderApi }).gander.openInboxPr(key), { repoId: repository.repoId, prNumber: repository.number });
    const elapsed = performance.now() - started;
    expect(view.pr.number).toBe(repository.number);
    expect(view.pr.draft).toBe(obsolete);
    expect(view.files[0]?.headContent).toBeTruthy();
    expect(world.github.inboxListRequests).toBeGreaterThan(priorListRequests);
    expect(listFinished).toBe(false);
    expect(elapsed).toBeLessThan(5_000);
    timings.push(elapsed);
    await app.close(false);
  }
  const sorted = timings.toSorted((a, b) => a - b);
  console.log(`Process launch to verified first diff ready, ${runs} runs, 12 repositories, 100 ms simulated targeted RTT, global listing delayed 8000 ms: p95 ${sorted[Math.ceil(runs * 0.95) - 1]!.toFixed(0)} ms, max ${sorted.at(-1)!.toFixed(0)} ms`);
});
