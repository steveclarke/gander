import type { ChangedFile } from "@gander/shared";
import type { GitEngine } from "./git.js";
import type { GithubInboxPr } from "./github.js";

/** Preparing immutable git objects and reading hashes has no authored-state side effects. */
export async function inboxContent(git: GitEngine, repoId: string, url: string, pr: GithubInboxPr): Promise<ChangedFile[]> {
  const clone = await git.ensureClone(repoId, url);
  await git.fetchPr(clone, pr.number, pr.baseRefName, { headSha: pr.headRefOid, baseSha: pr.baseRefOid });
  const mergeBase = await git.mergeBase(clone, pr.baseRefOid, pr.headRefOid);
  const changed = await git.diffFiles(clone, mergeBase, pr.headRefOid);
  const files: ChangedFile[] = [];
  for (const { path, basePath, status } of changed) {
    const [base, head] = await Promise.all([
      git.showFile(clone, mergeBase, basePath),
      git.showFile(clone, pr.headRefOid, path),
    ]);
    files.push({ path, status, ...(path === basePath ? {} : { basePath }),
      baseHash: base.hash, headHash: head.hash, baseContent: base.content, headContent: head.content });
  }
  return files;
}
