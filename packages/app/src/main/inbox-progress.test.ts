import { describe, expect, it } from "vitest";
import type { InboxEntry } from "@gander/shared";
import { InboxGithubPrSchema } from "./github.js";
import { pullRequestLabel, reviewProgress } from "./inbox-progress.js";

const head = "a".repeat(40), base = "b".repeat(40), at = "2026-01-01T00:00:00Z";
const file = { path: "file.ts", baseHash: "base", headHash: "head" };
const checked = { ...file, checked: true, checkedAt: at, machine: "test" };
const pr = InboxGithubPrSchema.parse({ id: "fixture", number: 1, title: "Example", headRefOid: head, baseRefOid: base, headRefName: "feature", baseRefName: "main", state: "OPEN", isDraft: false, updatedAt: at, createdAt: at, changedFiles: 1, author: null, assignees: { nodes: [] } });
const review: InboxEntry = { repoId: "example/project", prNumber: 1, reviewVersion: 0, files: [], addressedNoteIds: [], inProgressNoteIds: [], waitingNoteIds: [], handoffState: { revision: 0, handoff: null }, finish: null };
const handedOff = { ...review, handoffState: { revision: 1, handoff: { revision: 1, headSha: head, by: "builder", message: null, at } } };
const opinions = (...states: string[]) => ({ ...pr, latestOpinionatedReviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: states.map(state => ({ state })) } });

describe("pull request facts", () => {
  it("shows one factual label with draft, changes requested, approval and active handoff precedence", () => {
    expect(pullRequestLabel(pr, review)).toBeNull();
    expect(pullRequestLabel(opinions("APPROVED"), handedOff)).toBe("Approved");
    expect(pullRequestLabel(opinions("APPROVED", "CHANGES_REQUESTED"), review)).toBe("Changes requested");
    expect(pullRequestLabel({ ...opinions("CHANGES_REQUESTED"), isDraft: true }, handedOff)).toBe("Draft");
    expect(pullRequestLabel(pr, handedOff)).toBe("Ready for review");
    expect(pullRequestLabel({ ...pr, headRefOid: base }, handedOff)).toBeNull();
    expect(pullRequestLabel(pr, { ...review, handoffState: { revision: 2, handoff: null } })).toBeNull();
  });

  it("counts matching ticks and shows the finished mark only for confirmed matching content", () => {
    expect(reviewProgress(pr, review, undefined, true)).toEqual({ done: 0, total: 1, finished: false });
    const ticked = { ...review, files: [checked] };
    expect(reviewProgress(pr, ticked, [file], true)).toEqual({ done: 1, total: 1, finished: false });
    const finished = { ...ticked, finish: { headSha: head, baseSha: base, handoffRevision: null, at, files: [file] } };
    expect(reviewProgress(pr, finished, [file], true)).toEqual({ done: 1, total: 1, finished: true });
    expect(reviewProgress(pr, finished, [{ ...file, headHash: "changed" }], true)).toEqual({ done: 0, total: 1, finished: false });
    expect(reviewProgress(pr, { ...finished, addressedNoteIds: [1] }, [file], true).finished).toBe(false);
    expect(reviewProgress(pr, ticked, [file], false).finished).toBe(true);
    const handedOffAgain = { ...finished, handoffState: handedOff.handoffState };
    expect(pullRequestLabel(pr, handedOffAgain)).toBe("Ready for review");
    expect(reviewProgress(pr, handedOffAgain, [file], true)).toEqual({ done: 1, total: 1, finished: false });
    const finishedAgain = { ...handedOffAgain, finish: { ...finished.finish, handoffRevision: 1 } };
    expect(pullRequestLabel(pr, finishedAgain)).toBeNull();
    expect(reviewProgress(pr, finishedAgain, [file], true)).toEqual({ done: 1, total: 1, finished: true });
  });
});
