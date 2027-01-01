import type { InboxRow } from "../inbox.js";

export function orderInbox(rows: readonly InboxRow[]): InboxRow[] {
  return [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.repoId.localeCompare(b.repoId) || b.prNumber - a.prNumber);
}
