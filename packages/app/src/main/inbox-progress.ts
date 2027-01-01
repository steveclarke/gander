import type { ChangedFile, InboxEntry } from "@gander/shared";
import type { InboxRow, PullRequestLabel } from "../inbox.js";
import type { GithubInboxPr } from "./github.js";

type FileIdentity = Pick<ChangedFile, "path" | "baseHash" | "headHash">;
const matches = (a: FileIdentity, b: FileIdentity): boolean => a.path === b.path && a.baseHash === b.baseHash && a.headHash === b.headHash;

export function activeHandoff(headSha: string, review: InboxEntry | null): boolean {
  const handoff = review?.handoffState.handoff;
  return !!handoff && handoff.headSha === headSha && review?.finish?.handoffRevision !== handoff.revision;
}

export function pullRequestLabel(pr: GithubInboxPr, review: InboxEntry | null): PullRequestLabel | null {
  if (pr.isDraft) return "Draft";
  const opinions = pr.latestOpinionatedReviews?.nodes ?? [];
  if (opinions.some(opinion => opinion.state === "CHANGES_REQUESTED")) return "Changes requested";
  if (opinions.some(opinion => opinion.state === "APPROVED")) return "Approved";
  if (activeHandoff(pr.headRefOid, review)) return "Ready for review";
  return null;
}

export function reviewProgress(pr: GithubInboxPr, review: InboxEntry | null, files: readonly FileIdentity[] | undefined, supportsFinish: boolean, legacyFinished = false): InboxRow["progress"] {
  const total = files?.length ?? pr.changedFiles ?? null;
  const done = files?.filter(file => review?.files.some(saved => saved.checked && matches(file, saved))).length ?? 0;
  const finish = review?.finish;
  const finished = !!files && !!review && !activeHandoff(pr.headRefOid, review) && !review.addressedNoteIds.length && done === total && (supportsFinish
    ? !!finish && files.length === finish.files.length && files.every(file => finish.files.some(saved => matches(file, saved)))
    : (files.length > 0 || legacyFinished));
  return { done, total, finished };
}
