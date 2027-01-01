import type { InboxRow } from "../../inbox.js";

/** The words a person reads for what the review server and GitHub report. */
export type SectionId = "needs" | "waiting" | "drafts" | "finished";
export const SECTIONS: { id: SectionId; title: string }[] = [
  { id: "needs", title: "Needs you" },
  { id: "waiting", title: "Waiting" },
  { id: "drafts", title: "Drafts" },
  // Still open on GitHub, so they count in the total; this says why they are not waiting.
  { id: "finished", title: "Reviewed by you" },
];

export function stillOpen(row: InboxRow): boolean {
  return row.reason !== "Merged" && row.reason !== "Closed";
}

export function sectionOf(row: InboxRow): SectionId {
  if (row.needsYou) return "needs";
  if (row.reason === "Draft") return "drafts";
  if (row.reason === "Reviewed" || !stillOpen(row)) return "finished";
  return "waiting";
}

const WORDS: Record<InboxRow["reason"], string> = {
  "Note answered": "Your note was answered",
  "Agent handed off": "Agent says it's finished",
  "Changed since your review": "Changed since you reviewed it",
  "Review requested": "You were asked to review it",
  "Waiting for current handoff": "Agent is still working on it",
  "Handoff withdrawn": "Agent took it back to work on",
  "Note in progress": "Your note is being worked on",
  "Review in progress": "Ready for you to finish",
  Waiting: "No review asked for yet",
  Draft: "Draft",
  Reviewed: "You finished this review",
  Merged: "Merged",
  Closed: "Closed",
  "Source unavailable": "Could not be checked",
  Refreshing: "Checking…",
};

export function reasonFor(row: InboxRow): string {
  if (row.github.error) return "GitHub could not be reached";
  if (row.service.error) return "Review server could not be reached";
  if (row.content.error) return "Its changes could not be read";
  return WORDS[row.reason];
}

/** When the reviewer pressed Finish, for a review that is finished. */
export const finishedAt = (row: InboxRow | null): string | null => row?.reason === "Reviewed" ? row.review?.finish?.at ?? null : null;
export const clock = (at: string): string => new Date(at).toLocaleString("en-US", { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" });

export const shortRepo = (repoId: string): string => repoId.split("/").at(-1) ?? repoId;
export function ownerName(row: Pick<InboxRow, "pr" | "viewer">, viewer: string | null | undefined): string {
  const owner = row.pr.owner;
  if (!owner) return "Unknown";
  const login = row.viewer ?? viewer;
  return login && owner.login.toLowerCase() === login.toLowerCase() ? "You" : owner.name;
}

export function age(at: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000));
  if (minutes < 60) return minutes < 2 ? "just now" : `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export function matchesWords(row: InboxRow, viewer: string | null | undefined, query: string): boolean {
  const text = `${row.pr.title} ${row.repoId} #${row.prNumber} ${ownerName(row, viewer)} ${row.pr.owner?.login ?? ""} ${reasonFor(row)}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => text.includes(word));
}

/** Title cut into matched and unmatched runs, so the picker can show why a row is there. */
export function highlight(title: string, query: string): { text: string; matched: boolean }[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const marks = new Array<boolean>(title.length).fill(false);
  const lower = title.toLowerCase();
  for (const word of words) for (let at = lower.indexOf(word); at !== -1; at = lower.indexOf(word, at + word.length)) marks.fill(true, at, at + word.length);
  const runs: { text: string; matched: boolean }[] = [];
  [...title].forEach((char, index) => {
    const matched = marks[index] ?? false;
    const last = runs.at(-1);
    if (last && last.matched === matched) last.text += char; else runs.push({ text: char, matched });
  });
  return runs;
}
