import { type InboxEntry, type InboxRequest } from "@gander/shared";
export { mapWorkers } from "./worker-pool.js";
import { createServiceClient, type ServiceClient } from "./service-client.js";
import type { InboxKey } from "../inbox.js";

export interface InboxConnection { url: string; token: string }
export interface InboxRead { entry: InboxEntry; supportsFinish: boolean; observedAt: number }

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

export async function readInbox(connection: InboxConnection, keys: readonly InboxKey[], client: ServiceClient = createServiceClient(() => connection), bulk = false): Promise<Map<string, InboxRead>> {
  const status = await client.status();
  if (status.state === "unreachable" || status.state === "incompatible") throw new Error(status.reason);
  const supportsFinish = Number(status.serviceVersion.match(/^0\.11\.(\d+)/)?.[1]) >= 3;
  const results = new Map<string, InboxRead>();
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
    const entries = await client.getInbox(requestFor(batch).repositories, bulk);
    const expected = new Set(batch.map(inboxKey));
    for (const entry of entries) {
      if (!expected.delete(inboxKey(entry))) throw new Error("Inbox returned an unexpected or duplicate review");
      results.set(inboxKey(entry), { entry, supportsFinish, observedAt: Date.now() });
    }
    if (expected.size) throw new Error("Inbox response omitted requested reviews");
  }
  return results;
}
