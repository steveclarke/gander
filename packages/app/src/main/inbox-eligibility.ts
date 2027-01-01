import type { ChangedFile, InboxEntry } from "@gander/shared";

export type InboxReason = "Note answered" | "Agent handed off" | "Changed since your review" | "Review requested"
  | "Merged" | "Closed" | "Draft" | "Waiting for current handoff" | "Handoff withdrawn"
  | "Review in progress" | "Reviewed" | "Note in progress" | "Waiting" | "Source unavailable" | "Refreshing";

export interface Eligibility {
  needsYou: boolean | null;
  reason: InboxReason;
}

export interface InboxFacts {
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  headSha: string;
  author: string | null;
  viewer: string;
  requestedReviewers: readonly string[];
  checks?: string | null;
  review: InboxEntry;
  supportsFinish: boolean;
  files: readonly Pick<ChangedFile, "path" | "baseHash" | "headHash">[];
}

function matches(a: InboxFacts["files"][number], b: InboxFacts["files"][number]): boolean {
  return a.path === b.path && a.baseHash === b.baseHash && a.headHash === b.headHash;
}

export function deriveInboxEntry(facts: InboxFacts | null, previous?: Eligibility): Eligibility {
  const result = (needsYou: boolean | null, reason: InboxReason): Eligibility => ({ needsYou, reason });
  if (!facts) return previous ?? result(null, "Source unavailable");
  const { review, files } = facts;
  const own = facts.author?.toLowerCase() === facts.viewer.toLowerCase();
  const requested = !own && facts.requestedReviewers.some(login => login.toLowerCase() === facts.viewer.toLowerCase());
  const { handoff, revision } = review.handoffState;
  const outdated = handoff !== null && handoff.headSha !== facts.headSha;
  const withdrawn = handoff === null && revision > 0;
  const active = handoff !== null && !outdated && review.finish?.handoffRevision !== handoff.revision;
  const working = review.inProgressNoteIds.length > 0;
  const checked = files.length > 0 && files.every(file => review.files.some(saved => saved.checked && matches(file, saved)));
  const sameManifest = review.finish !== null && files.length === review.finish.files.length
    && files.every(file => review.finish!.files.some(saved => matches(file, saved)));
  const changed = review.finish ? !sameManifest
    : files.some(file => review.files.some(saved => saved.path === file.path && (saved.baseHash !== null || saved.headHash !== null) && !matches(file, saved)));
  const complete = facts.supportsFinish ? sameManifest && (checked || files.length === 0) : checked;
  if (facts.state === "MERGED") return result(false, "Merged");
  if (facts.state === "CLOSED") return result(false, "Closed");
  if (facts.draft) return result(false, "Draft");
  if (own && outdated) return result(false, "Waiting for current handoff");
  if (own && withdrawn) return result(false, "Handoff withdrawn");
  if (review.addressedNoteIds.length) return result(true, "Note answered");
  if (active && working && !changed) return result(false, "Note in progress");
  if (active && !working) return result(true, "Agent handed off");
  if (changed) return result(true, "Changed since your review");
  if (requested && !complete && !working) return result(true, "Review requested");
  if (complete) return result(false, "Reviewed");
  if (checked && !review.finish && !working) return result(false, "Review in progress");
  if (working) return result(false, "Note in progress");
  return result(false, "Waiting");
}
