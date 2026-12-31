import type { InboxEntry, PrSummary, PrView } from "@gander/shared";
import type { InboxKey, InboxRefresh } from "../inbox.js";
import { createInboxCache, type InboxDeps } from "./inbox-cache.js";
import type { KnownShas } from "./git.js";
import { inboxKey } from "./inbox-service.js";

export interface InboxCandidateOptions {
  scope?: string;
  after?: InboxKey;
}

export class Inbox {
  readonly #opening = new Map<string, Promise<PrView | null>>();
  readonly #cache: ReturnType<typeof createInboxCache>;
  constructor(private readonly deps: InboxDeps & { open(key: InboxKey, revision: KnownShas): Promise<PrView>; terminal?(key: InboxKey, pr: PrSummary, closedAs: "merged" | "closed"): PrView }) {
    this.#cache = createInboxCache(deps);
  }

  snapshot() { return this.#cache.snapshot(); }
  refresh(kind?: InboxRefresh) { return this.#cache.refresh(kind); }
  invalidate() { this.#cache.invalidate(); }
  applyEntry(entry: InboxEntry) { this.#cache.applyEntry(entry); }
  applyLegacyFinish(key: InboxKey, headSha: string, baseSha: string) { this.#cache.applyLegacyFinish(key, headSha, baseSha); }

  async #open(key: InboxKey, eligibleOnly: boolean): Promise<PrView | null> {
    const verified = await this.#cache.verify(key, eligibleOnly);
    if (!verified) return null;
    if (verified.pr.state !== "OPEN") return this.deps.terminal?.(key, verified.summary, verified.pr.state === "MERGED" ? "merged" : "closed") ?? null;
    const view = await this.deps.open(key, { headSha: verified.pr.headRefOid, baseSha: verified.pr.baseRefOid });
    if (view.serviceStateFresh === false || view.pr.headSha !== verified.pr.headRefOid || view.pr.baseSha !== verified.pr.baseRefOid || view.reviewHeadSha !== verified.pr.headRefOid)
      throw new Error("The pull request changed during verification. Try again.");
    if (eligibleOnly && view.pr.draft) return null;
    return view;
  }

  async openPr(key: InboxKey): Promise<PrView> {
    const identity = JSON.stringify([key.repoId, key.prNumber, this.deps.connection(key.repoId), await this.deps.token()]);
    let pending = this.#opening.get(identity);
    if (!pending) {
      pending = this.#open(key, false).finally(() => this.#opening.delete(identity));
      this.#opening.set(identity, pending);
    }
    const view = await pending;
    if (!view) throw new Error("This pull request could not be verified.");
    return view;
  }

  async openCandidate({ scope, after }: InboxCandidateOptions = {}): Promise<{ key: InboxKey; view: PrView } | null> {
    let publications = 0;
    let finished = false;
    let wake = () => {};
    const unsubscribe = this.#cache.subscribe(() => { publications++; wake(); });
    const refreshing = this.#cache.refreshCurrent().catch(error => {
      console.warn("Inbox refresh failed", String(error));
      return this.snapshot();
    }).finally(() => { finished = true; wake(); });
    const tried = new Set(after ? [inboxKey(after)] : []);
    const tryCandidates = async () => {
      const observed = publications;
      const keys = await this.#cache.candidateKeys(scope);
      const rows = this.snapshot().rows;
      const previous = after && rows.find(row => inboxKey(row) === inboxKey(after));
      if (previous?.pr.stack) {
        const stack = previous.pr.stack;
        const next = rows.filter(row => row.repoId === previous.repoId && (!scope || row.repoId === scope) && row.needsYou && row.pr.stack?.id === stack.id
          && row.pr.stack.position > stack.position).sort((a, b) => a.pr.stack!.position - b.pr.stack!.position);
        keys.unshift(...next.map(({ repoId, prNumber }) => ({ repoId, prNumber })));
      }
      for (const key of keys) {
        if (publications !== observed) break;
        const id = inboxKey(key);
        if (tried.has(id)) continue;
        tried.add(id);
        try {
          const view = await this.#open(key, true);
          if (view) return { key, view };
        } catch (error) {
          console.warn("Candidate verification failed", String(error));
        }
      }
      return null;
    };
    try {
      for (;;) {
        const observed = publications;
        const candidate = await tryCandidates();
        if (candidate) return candidate;
        if (observed !== publications) continue;
        if (finished) return null;
        if (observed === publications) await new Promise<void>(resolve => { wake = resolve; });
      }
    } finally {
      unsubscribe();
      void refreshing;
    }
  }
}
