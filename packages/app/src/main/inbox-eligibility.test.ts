import { describe, expect, it } from "vitest";
import type { InboxEntry } from "@gander/shared";
import { deriveInboxEntry, type InboxFacts, type InboxReason } from "./inbox-eligibility.js";

const sha = "a".repeat(40);
const oldSha = "b".repeat(40);
const at = "2026-01-01T00:00:00.000Z";
const file = { path: "file.ts", baseHash: "base", headHash: "head" };
const checked = { ...file, checked: true, checkedAt: at, machine: "test" };
const changed = { ...file, headHash: "changed" };
const handoff = { revision: 1, headSha: sha, by: "builder", message: null, at };
const review: InboxEntry = {
  repoId: "example/project", prNumber: 1, reviewVersion: 0, files: [],
  addressedNoteIds: [], inProgressNoteIds: [], waitingNoteIds: [],
  handoffState: { revision: 0, handoff: null }, finish: null,
};
const handedOff = { revision: 1, handoff };
const outdated = { revision: 1, handoff: { ...handoff, headSha: oldSha } };
const withdrawn = { revision: 2, handoff: null };
const base: InboxFacts = {
  state: "OPEN", draft: false, headSha: sha, author: "teammate", viewer: "reviewer",
  requestedReviewers: [], files: [file], review, supportsFinish: true,
};
function facts(pr: Partial<InboxFacts> = {}, state: Partial<InboxEntry> = {}): InboxFacts {
  return { ...base, ...pr, review: { ...review, ...state } };
}
const request = { requestedReviewers: ["REVIEWER"] };
const own = { author: "Reviewer" };

describe("review inbox ordered eligibility", () => {
  const cases: Array<[string, InboxFacts, boolean, InboxReason]> = [
    ["merged", facts({ state: "MERGED" }, { handoffState: handedOff }), false, "Merged"],
    ["closed", facts({ state: "CLOSED" }), false, "Closed"],
    ["draft", facts({ draft: true }, { addressedNoteIds: [1] }), false, "Draft"],
    ["own pull request with stale handoff", facts(own, { handoffState: outdated, addressedNoteIds: [1] }), false, "Waiting for current handoff"],
    ["own withdrawn handoff", facts(own, { handoffState: withdrawn }), false, "Handoff withdrawn"],
    ["answered note", facts({}, { addressedNoteIds: [1], handoffState: handedOff }), true, "Note answered"],
    ["waiting note with handoff", facts({}, { handoffState: handedOff, waitingNoteIds: [1] }), true, "Agent handed off"],
    ["working note holds handoff", facts({}, { handoffState: handedOff, inProgressNoteIds: [1] }), false, "Note in progress"],
    ["current handoff", facts(own, { handoffState: handedOff }), true, "Agent handed off"],
    ["changed snapshot", facts({ files: [changed] }, { files: [checked] }), true, "Changed since your review"],
    ["working note and changed snapshot", facts({ files: [changed] }, { handoffState: handedOff, inProgressNoteIds: [1], files: [checked] }), true, "Changed since your review"],
    ["teammate request with failed check", facts({ ...request, checks: "FAILURE" }), true, "Review requested"],
    ["teammate request with stale handoff", facts(request, { handoffState: outdated }), true, "Review requested"],
    ["teammate request with withdrawn handoff", facts(request, { handoffState: withdrawn }), true, "Review requested"],
    ["direct request with pending check", facts({ ...request, checks: "PENDING" }), true, "Review requested"],
    ["checked content without Finish", facts(request, { files: [checked] }), true, "Review requested"],
    ["manually reviewed content without Finish", facts({}, { files: [checked] }), false, "Review in progress"],
    ["legacy service complete checked content", facts({ ...request, supportsFinish: false }, { files: [checked] }), false, "Reviewed"],
    ["legacy service incomplete checked content", facts({ ...request, supportsFinish: false, files: [file, { ...file, path: "other.ts" }] }, { files: [checked] }), true, "Review requested"],
    ["working note", facts(request, { inProgressNoteIds: [1] }), false, "Note in progress"],
    ["otherwise waiting", facts(), false, "Waiting"],
    ["last tick does not consume handoff", facts(own, { files: [checked], handoffState: handedOff }), true, "Agent handed off"],
    ["own review request ignored", facts({ ...own, ...request }), false, "Waiting"],
    ["manual uncheck does not make a content change", facts({}, { files: [{ ...checked, checked: false }] }), false, "Waiting"],
    ["bare uncheck has no snapshot", facts({}, { files: [{ ...checked, checked: false, baseHash: null, headHash: null }] }), false, "Waiting"],
  ];
  it.each(cases)("%s", (_name, input, needsYou, reason) => {
    expect(deriveInboxEntry(input)).toEqual({ needsYou, reason });
  });

  const finish = { headSha: sha, baseSha: oldSha, handoffRevision: 1, at, files: [file] };
  it.each([
    ["rebase identical hashes", [file], false, "Reviewed"],
    ["changed path", [changed], true, "Changed since your review"],
    ["missing path", [], true, "Changed since your review"],
    ["new path", [file, { ...file, path: "new.ts" }], true, "Changed since your review"],
  ] as const)("%s after Finish", (_name, files, needsYou, reason) => {
    expect(deriveInboxEntry(facts({ files }, { finish, files: [checked], handoffState: handedOff }))).toEqual({ needsYou, reason });
  });
  it("GitHub down with cached facts", () => {
    const previous = deriveInboxEntry(facts(request));
    expect(deriveInboxEntry(null, previous)).toEqual(previous);
  });
  it("unknown with no cached facts", () => {
    expect(deriveInboxEntry(null)).toEqual({ needsYou: null, reason: "Source unavailable" });
  });
});
