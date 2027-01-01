import type { InboxRow } from "../inbox.js";

const rank = ["Note answered", "Agent handed off", "Changed since your review", "Review requested", "Review in progress"];

function groupRank(row: InboxRow): number {
  if (row.needsYou) return rank.indexOf(row.reason);
  if (row.reason === "Draft") return 6;
  if (["Reviewed", "Merged", "Closed"].includes(row.reason)) return 7;
  return 5;
}

function time(row: InboxRow): string {
  return row.reason === "Agent handed off" ? row.review?.handoffState.handoff?.at ?? row.updatedAt : row.updatedAt;
}

function compare(a: InboxRow, b: InboxRow): number {
  return groupRank(a) - groupRank(b) || time(a).localeCompare(time(b))
    || a.repoId.toLowerCase().localeCompare(b.repoId.toLowerCase()) || a.prNumber - b.prNumber;
}

export function orderInbox(rows: readonly InboxRow[]): InboxRow[] {
  const groups = new Map<string, InboxRow[]>();
  for (const row of rows) {
    const id = row.needsYou && row.pr.stack ? `${row.repoId}:stack:${row.pr.stack.id}` : `${row.repoId}#${row.prNumber}`;
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  return [...groups.values()].map(group => group.sort(compare))
    .sort((a, b) => compare(a[0]!, b[0]!))
    .flatMap(group => group.sort((a, b) => (a.pr.stack?.position ?? 0) - (b.pr.stack?.position ?? 0)));
}
