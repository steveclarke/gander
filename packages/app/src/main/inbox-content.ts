import { finishTrace } from "./finish-trace.js";
import type { ChangedFile } from "@gander/shared";
import type { GitEngine, KnownShas } from "./git.js";
import type { GithubInboxPr } from "./github.js";

/** Only immutable Git-derived data is prepared ahead of reviewing a candidate. */
export type InboxRevision = Pick<GithubInboxPr, "number" | "headRefOid" | "baseRefOid" | "baseRefName">;

export interface PreparedInboxContent extends KnownShas {
  repoId: string;
  clone: string;
  mergeBase: string;
  files: ChangedFile[];
}

export async function readReviewFiles(git: GitEngine, clone: string, mergeBase: string, head: string, key: string, stage: "content" | "review"): Promise<ChangedFile[]> {
  finishTrace(`${stage}.diff.start`, key);
  const changed = await git.diffFiles(clone, mergeBase, head);
  finishTrace(`${stage}.diff.end`, key, { files: changed.length });
  finishTrace(`${stage}.blobs.start`, key);
  const files: ChangedFile[] = [];
  for (const { path, basePath, status } of changed) {
    // A renamed file's original side is at its old path in the merge base.
    const [base, current] = await Promise.all([
      git.showFile(clone, mergeBase, basePath),
      git.showFile(clone, head, path),
    ]);
    files.push({ path, status, ...(path === basePath ? {} : { basePath }),
      baseHash: base.hash, headHash: current.hash, baseContent: base.content, headContent: current.content });
  }
  finishTrace(`${stage}.blobs.end`, key);
  return files;
}

/** Preparing immutable git objects and reading hashes has no authored-state side effects. */
export async function inboxContent(git: GitEngine, repoId: string, url: string, pr: InboxRevision): Promise<PreparedInboxContent> {
  const key = `${repoId}#${pr.number}`;
  const headSha = pr.headRefOid;
  const baseSha = pr.baseRefOid;
  finishTrace("content.git.start", key);
  const clone = await git.ensureClone(repoId, url);
  // Immutable objects can already be in the clone through another PR or branch.
  let mergeBase: string;
  try { mergeBase = await git.mergeBase(clone, baseSha, headSha); }
  catch {
    await git.fetchPr(clone, pr.number, pr.baseRefName, { headSha, baseSha });
    mergeBase = await git.mergeBase(clone, baseSha, headSha);
  }
  finishTrace("content.git.end", key);
  return { repoId, clone, mergeBase, headSha, baseSha, files: await readReviewFiles(git, clone, mergeBase, headSha, key, "content") };
}
