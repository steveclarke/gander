import type { InboxEntry, PrSummary, PrView } from "@gander/shared";
import type { InboxKey, InboxPreview, InboxRefresh } from "../inbox.js";
import { createInboxCache, type InboxDeps } from "./inbox-cache.js";
import type { PreparedInboxContent } from "./inbox-content.js";
import type { KnownShas } from "./git.js";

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
  prepareReview(key: InboxKey) { return this.#cache.prepareReview(key); }

  async #open(key: InboxKey, approved?: Promise<unknown>): Promise<PrView | null> {
    const credentialIdentity = this.deps.credentialIdentity();
    const verified = await this.#cache.verify(key);
    if (!verified) return null;
    // Opening records context and can reconcile stale ticks. The next candidate may
    // be read and checked speculatively, but these writes wait for Finish to commit.
    if (approved) await approved;
    if (verified.closedAs) return this.deps.terminal?.(key, verified.summary, verified.closedAs) ?? null;
    if (credentialIdentity !== this.deps.credentialIdentity()) return null;
    const view = await this.deps.open(key, { headSha: verified.summary.headSha, baseSha: verified.summary.baseSha }, verified.prepared, verified.summary, verified.viewer, verified.stackPrs, credentialIdentity);
    if (view.serviceStateFresh === false || view.pr.headSha !== verified.summary.headSha || view.pr.baseSha !== verified.summary.baseSha || view.reviewHeadSha !== verified.summary.headSha)
      throw new Error("The pull request changed during verification. Try again.");
    return view;
  }

  async #showPreview(key: InboxKey, preview: Preview | undefined, active: () => boolean) {
    if (!preview) return;
    try {
      const view = await this.#cache.preview(key);
      if (view && active()) preview({ key, view });
    } catch (error) { console.warn("Could not prepare inbox preview", String(error)); }
  }

  async openPr(key: InboxKey, preview?: Preview, approved?: Promise<unknown>): Promise<PrView> {
    let active = true;
    void this.#showPreview(key, preview, () => active);
    const identity = JSON.stringify([key.repoId, key.prNumber, this.deps.connection(key.repoId), this.deps.credentialIdentity()]);
    let pending = approved ? this.#open(key, approved) : this.#opening.get(identity);
    if (!pending) {
      pending = this.#open(key).finally(() => this.#opening.delete(identity));
      this.#opening.set(identity, pending);
    }
    const view = await pending.finally(() => { active = false; });
    if (!view) throw new Error("This pull request could not be verified.");
    return view;
  }

}
