import type { InboxEntry, PrSummary, PrView } from "@gander/shared";
import type { InboxKey, InboxPreview, InboxRefresh } from "../inbox.js";
import { createInboxCache, type InboxDeps } from "./inbox-cache.js";
import type { PreparedInboxContent } from "./inbox-content.js";
import type { KnownShas } from "./git.js";
import { inboxKey } from "./inbox-service.js";

export interface InboxCandidateOptions {
  scope?: string;
  after?: InboxKey;
}

type Preview = (preview: InboxPreview) => void;

export class Inbox {
  readonly #opening = new Map<string, Promise<PrView | null>>();
  readonly #cache: ReturnType<typeof createInboxCache>;
  constructor(private readonly deps: InboxDeps & { open(key: InboxKey, revision: KnownShas, prepared?: PreparedInboxContent, summary?: PrSummary, viewer?: string, stackPrs?: PrSummary[], credentialIdentity?: string): Promise<PrView>; terminal?(key: InboxKey, pr: PrSummary, closedAs: "merged" | "closed"): Promise<PrView> }) {
    this.#cache = createInboxCache(deps);
  }

  snapshot() { return this.#cache.snapshot(); }
  hydrate() { return this.#cache.hydrate(); }
  refresh(kind?: InboxRefresh) { return this.#cache.refresh(kind); }
  invalidate() { this.#cache.invalidate(); }
  applyEntry(entry: InboxEntry) { this.#cache.applyEntry(entry); }
  applyLegacyFinish(key: InboxKey, headSha: string, baseSha: string) { this.#cache.applyLegacyFinish(key, headSha, baseSha); }
  prepareAfter(scope: string | undefined, key: InboxKey) { this.#cache.prepareAfter(scope, key); }

  async #open(key: InboxKey, eligibleOnly: boolean, approved?: Promise<unknown>): Promise<PrView | null> {
    const credentialIdentity = this.deps.credentialIdentity();
    const verified = await this.#cache.verify(key, eligibleOnly);
    if (!verified) return null;
    // Opening records context and can reconcile stale ticks. The next candidate may
    // be read and checked speculatively, but these writes wait for Finish to commit.
    if (approved) await approved;
    if (verified.closedAs) return this.deps.terminal?.(key, verified.summary, verified.closedAs) ?? null;
    if (credentialIdentity !== this.deps.credentialIdentity()) return null;
    const view = await this.deps.open(key, { headSha: verified.summary.headSha, baseSha: verified.summary.baseSha }, verified.prepared, verified.summary, verified.viewer, verified.stackPrs, credentialIdentity);
    if (view.serviceStateFresh === false || view.pr.headSha !== verified.summary.headSha || view.pr.baseSha !== verified.summary.baseSha || view.reviewHeadSha !== verified.summary.headSha)
      throw new Error("The pull request changed during verification. Try again.");
    if (eligibleOnly && view.pr.draft) return null;
    return view;
  }

  async #showPreview(key: InboxKey, preview: Preview | undefined, active: () => boolean) {
    if (!preview) return;
    try {
      const view = await this.#cache.preview(key);
      if (view && active()) preview({ key, view });
    } catch (error) { console.warn("Could not prepare inbox preview", String(error)); }
  }

  async openPr(key: InboxKey, preview?: Preview): Promise<PrView> {
    const identity = JSON.stringify([key.repoId, key.prNumber, this.deps.connection(key.repoId), this.deps.credentialIdentity()]);
    let pending = this.#opening.get(identity);
    if (!pending) {
      pending = this.#open(key, false).finally(() => this.#opening.delete(identity));
      this.#opening.set(identity, pending);
    }
    let active = true;
    void this.#showPreview(key, preview, () => active);
    const view = await pending.finally(() => { active = false; });
    if (!view) throw new Error("This pull request could not be verified.");
    return view;
  }

  async openNamedCandidate(key: InboxKey, preview: Preview | undefined, approved: Promise<unknown>): Promise<{ key: InboxKey; view: PrView }> {
    let active = true;
    void this.#showPreview(key, preview, () => active);
    const view = await this.#open(key, true, approved).finally(() => { active = false; });
    if (!view) throw new Error("The named next pull request no longer needs review. Choose another from the list.");
    return { key, view };
  }

  async openCandidate({ scope, after }: InboxCandidateOptions = {}, preview?: Preview, approved?: Promise<unknown>): Promise<{ key: InboxKey; view: PrView } | null> {
    let publications = 0;
    let finished = false;
    let lastError: unknown;
    let wake = () => {};
    const unsubscribe = this.#cache.subscribe(() => { publications++; wake(); });
    const refreshing = this.#cache.refreshCurrent().catch(error => {
      lastError = error;
      console.warn("Inbox refresh failed", String(error));
      return this.snapshot();
    }).finally(() => { finished = true; wake(); });
    const tried = new Set(after ? [inboxKey(after)] : []);
    const tryCandidates = async () => {
      const observed = publications;
      const keys = await this.#cache.candidateKeys(scope, after);
      for (const key of keys) {
        if (publications !== observed) break;
        const id = inboxKey(key);
        if (tried.has(id)) continue;
        tried.add(id);
        try {
          let active = true;
          void this.#showPreview(key, preview, () => active);
          const view = await this.#open(key, true, approved).finally(() => { active = false; });
          if (view) return { key, view };
        } catch (error) {
          if (approved) await approved;
          lastError = error;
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
        if (finished) {
          if (lastError) throw lastError;
          return null;
        }
        if (observed === publications) await new Promise<void>(resolve => { wake = resolve; });
      }
    } finally {
      unsubscribe();
      void refreshing;
    }
  }
}
