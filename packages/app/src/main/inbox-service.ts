import { InboxResponseSchema, type InboxEntry, type InboxRequest } from "@gander/shared";
import { createServiceClient } from "./service-client.js";
import type { InboxKey } from "../inbox.js";

export interface InboxConnection { url: string; token: string }
export interface InboxRead { entry: InboxEntry; supportsFinish: boolean; observedAt: number }

export async function mapWorkers<T, R>(items: readonly T[], count: number, action: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(count, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await action(items[index]!);
    }
  }));
  return results;
}

export const inboxKey = ({ repoId, prNumber }: InboxKey): string => `${repoId}#${prNumber}`;

function requestFor(keys: readonly InboxKey[]): InboxRequest {
  const repositories = new Map<string, number[]>();
  for (const key of keys) {
    const numbers = repositories.get(key.repoId) ?? [];
    numbers.push(key.prNumber);
    repositories.set(key.repoId, numbers);
  }
  return { repositories: [...repositories].map(([repoId, prNumbers]) => ({ repoId, prNumbers })) };
}

export async function readInbox(connection: InboxConnection, keys: readonly InboxKey[]): Promise<Map<string, InboxRead>> {
  const client = createServiceClient(() => connection);
  const status = await client.status();
  if (status.state === "unreachable" || status.state === "incompatible") throw new Error(status.reason);
  const supportsFinish = Number(status.serviceVersion.match(/^0\.11\.(\d+)/)?.[1]) >= 3;
  const results = new Map<string, InboxRead>();
  if (!supportsFinish) {
    const request = requestFor(keys);
    const reviews = await mapWorkers(request.repositories, 4, async ({ repoId }) => client.listReviews(repoId));
    const files = new Map(reviews.flat().map(review => [inboxKey(review), review.files]));
    await mapWorkers(keys, 4, async key => {
      const notes = await client.listNotes(key.repoId, key.prNumber);
      const entry: InboxEntry = {
        ...key, files: files.get(inboxKey(key)) ?? [], reviewVersion: 0,
        handoffState: { revision: 0, handoff: null }, finish: null,
        addressedNoteIds: notes.filter(n => n.state === "addressed").map(n => n.id),
        inProgressNoteIds: notes.filter(n => n.state === "in_progress" && n.inProgressNote === null).map(n => n.id),
        waitingNoteIds: notes.filter(n => n.state === "in_progress" && n.inProgressNote !== null).map(n => n.id),
      };
      results.set(inboxKey(key), { entry, supportsFinish, observedAt: Date.now() });
    });
    return results;
  }
  let cursor = 0;
  while (cursor < keys.length) {
    const batch: InboxKey[] = [];
    const repositories = new Set<string>();
    while (cursor < keys.length && batch.length < 500) {
      const key = keys[cursor]!;
      if (!repositories.has(key.repoId) && repositories.size === 50) break;
      repositories.add(key.repoId);
      batch.push(key);
      cursor++;
    }
    const res = await fetch(`${connection.url}/api/inbox`, {
      method: "POST", headers: { Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(requestFor(batch)), signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Inbox read failed (HTTP ${res.status})`);
    const { entries } = InboxResponseSchema.parse(await res.json());
    const expected = new Set(batch.map(inboxKey));
    for (const entry of entries) {
      if (!expected.delete(inboxKey(entry))) throw new Error("Inbox returned an unexpected or duplicate review");
      results.set(inboxKey(entry), { entry, supportsFinish, observedAt: Date.now() });
    }
    if (expected.size) throw new Error("Inbox response omitted requested reviews");
  }
  return results;
}
