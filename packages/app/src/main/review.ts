import { finishTrace } from "./finish-trace.js";
import { mapWorkers } from "./worker-pool.js";
import type { FinishInboxRequest } from "../inbox.js";
import type { InboxEntry } from "@gander/shared";
import type { ChangedFile, FileCheckoff, NewNote, PrFile, PrListItem, PrSummary, PrView, ReviewState, UpdateNote, PutFileState } from "@gander/shared";
import { readReviewFiles, type PreparedInboxContent } from "./inbox-content.js";
import type { PullRequestDetails } from "./github.js";
import type { GitEngine, KnownShas } from "./git.js";
import { CheckConflictError, ServiceConnectionError, type ServiceClient } from "./service-client.js";
import { OUTDATED_TERMINAL_DIFF, STALE_SERVICE_DATA_WRITE_ERROR } from "../service-errors.js";
import type { ImagePreview, ImageSide } from "../image-preview.js";

export interface ReviewerDeps {
  git: GitEngine;
  service: ServiceClient;
  listPrs(repoId: string): Promise<PrSummary[]>;
  getPr(repoId: string, prNumber: number): Promise<PullRequestDetails>;
  enqueueFilesViewed(pullRequestId: string, paths: string[], viewed: boolean, repoId: string): void | Promise<void>;
  repoUrl(repoId: string): string;
  machine: string;
}
export interface Reviewer {
  finishReview(request: FinishInboxRequest): Promise<InboxEntry | null>;
  reopenReview(repoId: string, prNumber: number, expectedReviewVersion: number): Promise<InboxEntry>;
  listPrsWithProgress(repoId: string): Promise<PrListItem[]>;
  cachedPr(repoId: string, prNumber: number): PrView | null;
  retainedTerminalPr(repoId: string, pr: PrSummary, closedAs: "merged" | "closed"): Promise<PrView>;
  openPr(repoId: string, prNumber: number): Promise<PrView>;
  openVerifiedPr(repoId: string, prNumber: number, revision: KnownShas, prepared?: PreparedInboxContent, summary?: PrSummary, stackPrs?: PrSummary[]): Promise<PrView>;
  refreshPr(repoId: string, prNumber: number): Promise<PrView>;
  setChecked(repoId: string, prNumber: number, path: string, checked: boolean, displayed?: PrFile[]): Promise<CheckoffResult>;
  setCheckedMany(repoId: string, prNumber: number, paths: string[], checked: boolean, displayed?: PrFile[]): Promise<CheckoffResult>;
  captureNote(repoId: string, prNumber: number, target: Pick<NewNote, "path" | "line">): Omit<NewNote, "text">;
  addNote(repoId: string, prNumber: number, input: NewNote, beforeSend?: () => void): Promise<PrView>;
  updateNote(repoId: string, prNumber: number, id: number, input: UpdateNote): Promise<PrView>;
  deleteNote(repoId: string, prNumber: number, id: number): Promise<PrView>;
  /** The file as it stood when the reviewer last checked it — the base for the delta view. */
  reviewedSnapshot(repoId: string, prNumber: number, path: string, displayed?: FileCheckoff): Promise<string | null>;
  imagePreview(repoId: string, prNumber: number, path: string, displayed?: Pick<ChangedFile, "baseHash" | "headHash">): Promise<ImagePreview>;
}

export interface CheckoffResult {
  view: PrView;
  /** Gander is authoritative, so a GitHub failure is returned beside the saved view. */
  githubError: string | null;
  checkoffError?: string;
}

interface CacheEntry {
  view: PrView;
  headSha: string;
  baseSha: string;
  clone: string;
  mergeBase: string;
  /** False after a service failure until an authoritative read replaces service-owned state. */
  serviceStateFresh: boolean;
}

function pullRequestRefs(pr: PrSummary): [head: string, base: string] {
  return [`refs/pull/${pr.number}/head`, `refs/heads/${pr.baseRef}`];
}

export function createReviewer(deps: ReviewerDeps): Reviewer {
  const cache = new Map<string, CacheEntry>();
  const selectedTerminal = new Set<string>();
  const listedPrs = new Map<string, PrSummary[]>();
  const writeGenerations = new Map<string, number>();
  const loading = new Map<string, Promise<PrView>>();
  const key = (repoId: string, prNumber: number): string => `${repoId}#${prNumber}`;

  async function probeService(): Promise<void> {
    const status = await deps.service.status();
    if (status.state === "unreachable" || status.state === "incompatible") {
      throw new ServiceConnectionError(status.reason);
    }
  }

  async function useCachedViewOnConnectionFailure(
    repoId: string,
    prNumber: number,
    load: () => Promise<PrView>,
  ): Promise<PrView> {
    try {
      return await load();
    } catch (err) {
      const cached = cache.get(key(repoId, prNumber));
      if (err instanceof ServiceConnectionError && cached) {
        cached.serviceStateFresh = false;
        return { ...cached.view, serviceStateFresh: false };
      }
      throw err;
    }
  }

  function sameCheckoff(left: FileCheckoff | null | undefined, right: FileCheckoff | null | undefined): boolean {
    if (!left || !right) return !left && !right;
    return left.path === right.path && left.checked === right.checked &&
      left.baseHash === right.baseHash && left.headHash === right.headHash &&
      left.checkedAt === right.checkedAt && left.machine === right.machine;
  }

  /** Re-derives checked/changedSince for the already-fetched `files` against the latest service state, without re-reading any blobs. */
  function applyServiceState(files: PrFile[], state: { files: FileCheckoff[] }, retainBasis = false): PrFile[] {
    const byPath = new Map<string, FileCheckoff>(state.files.map((f) => [f.path, f]));
    return files.map((file) => {
      const stored = byPath.get(file.path);
      // A snapshot exists once the file has ever been checked (or un-checked from
      // checked), because the service retains the prior base/head hashes as the
      // delta base even on a bare uncheck — see storage.ts's putFileState. Absence
      // of a snapshot means "never reviewed", not "unchanged". A real (non-null)
      // hash is stored for binary files too (git.ts hashes raw bytes, not decoded
      // text), so this check works the same for binary and text files.
      const hasSnapshot = stored !== undefined && (stored.baseHash !== null || stored.headHash !== null);
      const hashesMatch = hasSnapshot && stored.baseHash === file.baseHash && stored.headHash === file.headHash;
      const changedSince = hasSnapshot && !hashesMatch;
      const checked = stored?.checked === true && hashesMatch;
      const prior = file.checkoff;
      const basisChanged = !sameCheckoff(prior, stored);
      // A retained or conflicted diff has not been recomputed against a newer
      // snapshot. Show the newer state, but do not grant permission to replace it.
      const checkoffStale = retainBasis && changedSince && (file.checkoffStale || basisChanged);
      const checkoffBasisVerified = changedSince && !basisChanged && !checkoffStale && file.checkoffBasisVerified;
      return { ...file, checked, changedSince, checkoffStale, checkoffBasisVerified, checkoff: checkoffStale ? prior ?? null : stored ?? null };
    });
  }

  async function verifyRemoteRefs(repoId: string, clone: string, refs: readonly string[]): Promise<ReadonlyMap<string, string> | null> {
    try {
      return await deps.git.remoteRefs(clone, refs);
    } catch {
      console.warn(`Could not verify Git remote refs for ${repoId}.`);
      return null;
    }
  }

  async function computeFiles(
    repoId: string,
    pr: PrSummary,
    clone: string,
    base: string,
    head: string,
    mergeBase: string,
    knownState?: ReviewState,
    readRemoteRefs?: () => Promise<ReadonlyMap<string, string> | null>,
    preparedFiles?: ChangedFile[],
  ): Promise<PrFile[]> {
    const prNumber = pr.number;
    const state = knownState ?? await deps.service.getReview(repoId, prNumber);
    const changed = preparedFiles ?? await readReviewFiles(deps.git, clone, mergeBase, head, key(repoId, prNumber), "review");
    if (preparedFiles) finishTrace("review.prepared", key(repoId, prNumber), { files: preparedFiles.length });
    const raw: PrFile[] = changed.map(file => ({ ...file, checked: false, changedSince: false }));
    const files = applyServiceState(raw, state);
    const changedPaths = new Set(files.filter((file) => file.changedSince).map((file) => file.path));
    const candidates = state.files.filter((file) => file.checked && changedPaths.has(file.path));
    if (candidates.length === 0 || !await deps.service.supportsConditionalUncheck()) return files;

    // GitHub's PR listing can lag behind the Git remote. A hash mismatch alone
    // cannot distinguish a changed file from a checkoff against a newer diff.
    const [headRef, baseRef] = pullRequestRefs(pr);
    const remote = await (readRemoteRefs?.() ?? verifyRemoteRefs(repoId, clone, [headRef, baseRef]));
    if (remote?.get(headRef) !== head || remote?.get(baseRef) !== base) return files;

    const current = new Map(state.files.map((file) => [file.path, file]));
    for (const expected of candidates) {
      const saved = await deps.service.uncheckChangedFile(repoId, prNumber, { ...expected, checked: true });
      if (saved) current.set(expected.path, saved);
      else current.delete(expected.path);
    }
    const reconciled = applyServiceState(raw, { files: [...current.values()] });
    const original = new Map(state.files.map(file => [file.path, file]));
    return reconciled.map(file => {
      const before = original.get(file.path);
      const after = file.checkoff;
      // The remote matched the displayed revision after we read the original
      // row. A successful uncheck changes only its checked flag; a conflict
      // that returns a newer snapshot cannot inherit that verification.
      const verified = file.changedSince && before && after &&
        sameCheckoff({ ...before, checked: after.checked }, after);
      return { ...file, checkoffBasisVerified: Boolean(verified) };
    });
  }

  async function recordContext(repoId: string, pr: PrSummary, stackPrs?: PrSummary[]): Promise<void> {
    const write = (p: PrSummary): Promise<void> => deps.service.setPrContext(repoId, p.number, {
      headRef: p.headRef,
      title: p.title,
      headSha: p.headSha,
      stackId: p.stack?.id ?? null,
      stackSize: p.stack?.size ?? null,
      stackPosition: p.stack?.position ?? null,
    });

    // Every member of the stack is recorded, not just the one being opened. An agent
    // stands on one branch of a stack and asks about it; if only the reviewed pull
    // request were known, that lookup would come back empty and the agent would be left
    // guessing pull request numbers to find the notes.
    // The remembered list is for display. Another machine may already have
    // recorded a newer sibling head since that list was loaded.
    const siblings = pr.stack === null ? [] : (stackPrs ?? await deps.listPrs(repoId))
      .filter((p) => p.stack?.id === pr.stack?.id && p.number !== pr.number);
    await Promise.all([write(pr), ...siblings.map(write)]);
  }

  async function closedMergeBaseChanged(entry: CacheEntry, pr: PrSummary): Promise<boolean> {
    if (entry.headSha !== pr.headSha || entry.view.pr.baseRef !== pr.baseRef) return true;
    if (entry.baseSha === pr.baseSha) return false;
    try {
      let mergeBase: string;
      try {
        mergeBase = await deps.git.mergeBase(entry.clone, pr.baseSha, pr.headSha);
      } catch {
        await deps.git.fetchCommit(entry.clone, pr.baseSha);
        mergeBase = await deps.git.mergeBase(entry.clone, pr.baseSha, pr.headSha);
      }
      return mergeBase !== entry.mergeBase;
    } catch (error) {
      // A historical base commit may be unavailable after a PR closes. Keep
      // the retained diff readable; a mismatched newer checkoff is guarded per file.
      console.warn(`Could not determine the recorded merge base for PR #${pr.number}: ${(error as Error).message}`);
      return false;
    }
  }

  /** Explicitly selected terminal PRs retain the session's displayed blobs. Their live
   * metadata must never pass those blobs off as the final head or base. */
  async function retainedTerminalPr(repoId: string, pr: PrSummary, closedAs: "merged" | "closed"): Promise<PrView> {
    const id = key(repoId, pr.number);
    selectedTerminal.add(id);
    // An earlier refresh must not publish an open view after this live terminal read.
    writeGenerations.set(id, (writeGenerations.get(id) ?? 0) + 1);
    const cached = cache.get(id);
    if (!cached) return { pr, files: [], notes: [], closedAs, serviceStateFresh: false };
    cached.serviceStateFresh = false;
    const diffOutdated = await closedMergeBaseChanged(cached, pr);
    // The title is live metadata; the refs and file contents still describe the saved diff.
    cached.view = { ...cached.view, pr: { ...cached.view.pr, title: pr.title }, closedAs, diffOutdated };
    return { ...cached.view, serviceStateFresh: false };
  }

  async function loadPr(repoId: string, prNumber: number, probe: boolean, verified?: KnownShas, prepared?: PreparedInboxContent, verifiedSummary?: PrSummary, stackPrs?: PrSummary[]): Promise<PrView> {
    const id = key(repoId, prNumber);
    const cached = cache.get(id);
    const generation = writeGenerations.get(id) ?? 0;
    finishTrace("open.github.start", id);
    const details: PullRequestDetails = verifiedSummary ? { pr: verifiedSummary } : await deps.getPr(repoId, prNumber);
    finishTrace("open.github.end", id);
    const { closedAs } = details;
    if (verified && (closedAs || details.pr.headSha !== verified.headSha || details.pr.baseSha !== verified.baseSha)) {
      throw new Error("The pull request changed during verification. Try again.");
    }
    if (closedAs) {
      if (selectedTerminal.has(id)) return retainedTerminalPr(repoId, details.pr, closedAs);
      if (!cached) throw new Error(`PR #${prNumber} on ${repoId} was ${closedAs}`);
      // A merge can remove the branch and must not replace the diff with the
      // now-empty comparison against the updated base. Keep reading authored state.
      // Compare against the SHA that supplied the displayed blobs. The earlier
      // GitHub response may have been behind the Git ref we actually fetched.
      const diffOutdated = await closedMergeBaseChanged(cached, details.pr);
      cached.view = { ...cached.view, pr: { ...cached.view.pr, title: details.pr.title }, closedAs, diffOutdated };
      const [state, notes] = await readAuthoredState();
      const view = { ...cached.view, notes, files: applyServiceState(cached.view.files, state, true) };
      if (generation !== (writeGenerations.get(id) ?? 0)) return loadPr(repoId, prNumber, probe, verified, prepared);
      cache.set(id, { ...cached, view, serviceStateFresh: true });
      return view;
    }

    // Reuse display metadata from the list when the detail response omits it.
    const listed = listedPrs.get(repoId)?.find((item) => item.number === prNumber);
    const pr = {
      ...details.pr,
      stack: details.pr.stack,
      owner: listed?.owner?.login === details.pr.owner?.login ? listed?.owner ?? null : details.pr.owner,
    };
    // A rejected context write must not leave a Git fetch running after the open returns.
    finishTrace("open.context+git.start", id);
    const ready = verified && prepared?.repoId === repoId && prepared.headSha === verified.headSha && prepared.baseSha === verified.baseSha ? prepared : undefined;
    const revisionRead = ready ? Promise.resolve({ clone: ready.clone, base: ready.baseSha, head: ready.headSha, mergeBase: ready.mergeBase }) : resolveRevision(pr);
    const authored = verifiedSummary ? readAuthoredState() : undefined;
    // The verified inbox summary already includes the live PR read. Context and
    // authored-state reads are independent of its immutable Git objects.
    const [revision, context, authoredResult] = await Promise.allSettled([revisionRead, recordContext(repoId, pr, stackPrs), authored]);
    if (revision.status === "rejected") throw revision.reason;
    if (context.status === "rejected") throw context.reason;
    finishTrace("open.context+git.end", id);
    if (authoredResult.status === "rejected") throw authoredResult.reason;
    const [state, notes] = authoredResult.value ?? await readAuthoredState();
    const { clone, base, head, mergeBase } = revision.value;
    const files = cached?.headSha === head && cached.mergeBase === mergeBase && cached.view.pr.baseRef === pr.baseRef
      ? applyServiceState(cached.view.files, state)
      : await computeFiles(repoId, pr, clone, base, head, mergeBase, state, undefined, ready?.files);
    const view = { pr: { ...pr, baseSha: base }, files, notes, reviewHeadSha: head };
    if (generation !== (writeGenerations.get(id) ?? 0)) return loadPr(repoId, prNumber, probe, verified, prepared);
    selectedTerminal.delete(id);
    cache.set(id, { view, clone, headSha: head, baseSha: base, mergeBase, serviceStateFresh: true });
    return view;

    async function resolveRevision(pr: PrSummary) {
      finishTrace("open.git.start", id);
      const clone = await deps.git.ensureClone(repoId, deps.repoUrl(repoId));
      await deps.git.fetchPr(clone, prNumber, pr.baseRef, { headSha: pr.headSha, baseSha: pr.baseSha });
      // The inbox has verified this exact pair independently. The base branch can
      // advance between verification and this read, even when the old commit is present.
      const [base, head] = verified ? [verified.baseSha, verified.headSha] : await Promise.all([
        deps.git.resolveRef(clone, `refs/gander/base/${pr.baseRef}`),
        deps.git.resolveRef(clone, `refs/gander/pr/${prNumber}`),
      ]);
      const mergeBase = await deps.git.mergeBase(clone, base, head);
      finishTrace("open.git.end", id);
      return { clone, base, head, mergeBase };
    }

    async function readAuthoredState() {
      finishTrace("open.service.start", id);
      if (probe) await probeService();
      return Promise.all([
        deps.service.getReview(repoId, prNumber),
        deps.service.listNotes(repoId, prNumber),
      ]).finally(() => finishTrace("open.service.end", id));
    }
  }

  function openReview(repoId: string, prNumber: number, probe: boolean): Promise<PrView> {
    const id = key(repoId, prNumber);
    const pending = loading.get(id);
    if (pending) return pending;
    const request = useCachedViewOnConnectionFailure(repoId, prNumber, () => loadPr(repoId, prNumber, probe))
      .finally(() => { loading.delete(id); });
    loading.set(id, request);
    return request;
  }

  async function applyChecked(repoId: string, prNumber: number, paths: string[], checked: boolean, displayed?: PrFile[]): Promise<CheckoffResult> {
    const entry = requireWritable(repoId, prNumber, { usesDiff: true });
    const { view } = entry;
    const files = paths.map((path) => {
      const file = (displayed ?? view.files).find((candidate) => candidate.path === path);
      if (!file) throw new Error(`${path} is not part of PR #${prNumber}`);
      return file;
    });
    if (files.some(file => file.checkoffStale)) {
      throw new Error("The review changed elsewhere. Reload the diff before changing these checkoffs.");
    }
    if (checked && files.some(file => file.changedSince) && !view.closedAs) {
      // The precondition protects the checkoff row, but a lagging listing can
      // pair a newer snapshot with an obsolete diff. Verify before replacing it.
      const [headRef, baseRef] = pullRequestRefs(view.pr);
      const remote = await verifyRemoteRefs(repoId, entry.clone, [headRef, baseRef]);
      const refsKnown = remote?.has(headRef) && remote.has(baseRef);
      if (!refsKnown && (remote !== null || files.some(file => file.changedSince && !file.checkoffBasisVerified))) {
        throw new Error("Could not verify Git refs. Reload the diff before replacing a different review snapshot.");
      }
      let current = view;
      if (remote && refsKnown && (remote.get(headRef) !== entry.headSha || remote.get(baseRef) !== entry.baseSha)) {
        // Fetch the actual refs instead of trusting a possibly lagging GitHub
        // listing. A new base tip often leaves the selected file's diff intact.
        // Let an earlier refresh finish before fetching; an old in-flight
        // answer must not be mistaken for the refresh of these newly read refs.
        await loading.get(key(repoId, prNumber));
        await deps.git.fetchPr(entry.clone, prNumber, view.pr.baseRef);
        current = await openReview(repoId, prNumber, true);
      }
      const matchesDisplayed = files.every(file => current.files.some(candidate =>
        candidate.path === file.path && candidate.baseHash === file.baseHash && candidate.headHash === file.headHash
          && !candidate.checkoffStale));
      if (current.diffOutdated || current.serviceStateFresh === false || !matchesDisplayed) {
        throw new Error("The displayed diff may be outdated. Reload the diff before checking these files.");
      }
    }
    const inputs: PutFileState[] = files.map((file) => checked ? {
      checked: true, path: file.path,
      baseHash: file.baseHash, headHash: file.headHash,
      baseContent: file.baseContent, headContent: file.headContent, machine: deps.machine, expected: file.checkoff ?? null,
    } : { checked: false, path: file.path });
    const id = key(repoId, prNumber);
    const savedPaths: string[] = [];
    function applySaved(states: Map<string, FileCheckoff | null>, retainBasis = false) {
      writeGenerations.set(id, (writeGenerations.get(id) ?? 0) + 1);
      const latest = cache.get(id) ?? entry;
      latest.view.files = latest.view.files.map(file => {
        if (!states.has(file.path)) return file;
        const state = states.get(file.path);
        return applyServiceState([file], { files: state ? [state] : [] }, retainBasis)[0]!;
      });
    }
    let checkoffError: string | undefined;
    try {
      await writeServiceState(requireWritable(repoId, prNumber, { usesDiff: true }), () => deps.service.putFileStates(repoId, prNumber, inputs, (saved) => {
        applySaved(new Map(saved.map(state => [state.path, state])));
        savedPaths.push(...saved.map(state => state.path));
      }));
    } catch (error) {
      if (!(error instanceof CheckConflictError)) throw error;
      applySaved(new Map([[error.path, error.current]]), true);
      checkoffError = error.message;
    }
    const latestView = (cache.get(id) ?? entry).view;
    if (latestView.closedAs || savedPaths.length === 0) return { view: latestView, githubError: null, checkoffError };

    let githubError: string | null = null;
    try {
      await deps.enqueueFilesViewed(latestView.pr.githubId, savedPaths, checked, repoId);
    } catch (error) {
      const saved = savedPaths.length === 1 ? savedPaths[0]! : `${savedPaths.length} files`;
      githubError = `${saved} saved as ${checked ? "reviewed" : "unreviewed"} in Gander, but its GitHub Viewed update could not be queued: ${(error as Error).message}`;
    }
    return { view: latestView, githubError, checkoffError };
  }

  function requireWritable(repoId: string, prNumber: number, { usesDiff = false } = {}): CacheEntry {
    const entry = cache.get(key(repoId, prNumber));
    if (!entry) throw new Error(`PR #${prNumber} on ${repoId} must be opened first`);
    if (usesDiff && entry.view.diffOutdated) throw new Error(OUTDATED_TERMINAL_DIFF);
    if (!entry.serviceStateFresh) {
      throw new ServiceConnectionError(STALE_SERVICE_DATA_WRITE_ERROR);
    }
    return entry;
  }

  async function writeServiceState<T>(entry: CacheEntry, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (err) {
      if (err instanceof ServiceConnectionError) entry.serviceStateFresh = false;
      throw err;
    }
  }

  return {
    reopenReview(repoId, prNumber, expectedReviewVersion) {
      const entry = requireWritable(repoId, prNumber, { usesDiff: true });
      if (entry.view.closedAs) throw new Error("This pull request is closed.");
      return writeServiceState(entry, () => deps.service.reopenReview(repoId, prNumber, expectedReviewVersion));
    },
    async finishReview(request) {
      const { repoId, prNumber } = request.key;
      const cached = cache.get(key(repoId, prNumber));
      if (cached?.view.closedAs) return null;
      const entry = requireWritable(repoId, prNumber, { usesDiff: true });
      const changed = () => new Error("The review changed. Reload it and confirm the remaining files or notes before finishing.");
      if (entry.view.closedAs) return null;
      if (entry.headSha !== request.headSha || entry.baseSha !== request.baseSha) throw changed();
      const generation = writeGenerations.get(key(repoId, prNumber));
      const traceKey = key(repoId, prNumber);
      const displayed = request.files;
      if (displayed.length !== entry.view.files.length || new Set(displayed.map(file => file.path)).size !== displayed.length ||
        displayed.some(file => !file.checked || file.checkoffStale || !entry.view.files.some(current => current.path === file.path && current.baseHash === file.baseHash && current.headHash === file.headHash))) throw changed();
      const [headRef, baseRef] = pullRequestRefs(entry.view.pr);
      finishTrace("finish.github.start", traceKey);
      finishTrace("finish.service.start", traceKey);
      const githubRead = (async () => {
        const details = await deps.getPr(repoId, prNumber);
        finishTrace("finish.github.end", traceKey);
        if (details.closedAs) return { details, remote: null };
        if (details.pr.headSha !== request.headSha || details.pr.baseSha !== request.baseSha || details.pr.baseRef !== entry.view.pr.baseRef) throw changed();
        finishTrace("finish.git.start", traceKey);
        const remote = await verifyRemoteRefs(repoId, entry.clone, [headRef, baseRef]);
        finishTrace("finish.git.end", traceKey);
        return { details, remote };
      })();
      const stateRead = (async () => {
        const status = await deps.service.status();
        if (status.state === "unreachable" || status.state === "incompatible") throw new ServiceConnectionError(status.reason);
        const supportsFinish = Number(status.serviceVersion.match(/^0\.11\.(\d+)/)?.[1]) >= 3;
        const inbox = supportsFinish ? (await deps.service.getInbox([{ repoId, prNumbers: [prNumber] }]))[0] : null;
        const state = inbox ?? (supportsFinish ? null : await deps.service.getReview(repoId, prNumber));
        const notes = await deps.service.listNotes(repoId, prNumber);
        return { inbox, state, notes };
      })();
      const [{ details, remote }, { inbox, state, notes }] = await Promise.all([githubRead, stateRead]);
      if (details.closedAs) throw new Error(`This pull request was ${details.closedAs} while finishing. Refresh the review.`);
      if (!remote || remote.get(headRef) !== request.headSha || remote.get(baseRef) !== request.baseSha) throw changed();
      if (!state || state.repoId !== repoId || state.prNumber !== prNumber) throw changed();
      if (displayed.some(file => !state.files.some(saved => saved.checked && saved.path === file.path && saved.baseHash === file.baseHash && saved.headHash === file.headHash && sameCheckoff(saved, file.checkoff)))) throw changed();
      if (generation !== writeGenerations.get(key(repoId, prNumber))) throw changed();
      if (notes.some(note => note.state === "addressed") || notes.length !== request.notes.length ||
        notes.some(note => !request.notes.some(displayed => JSON.stringify(displayed) === JSON.stringify(note)))) throw changed();
      finishTrace("finish.service.end", traceKey);
      if (!inbox) return null;
      // The checkoff acknowledgement can reach the window before its inbox poll.
      // A later counter is safe only if the service entry still matches the exact
      // files, notes and handoff that the reviewer was looking at.
      if (inbox.reviewVersion < request.reviewVersion || inbox.handoffState.revision !== request.handoffRevision || inbox.addressedNoteIds.length) throw changed();
      finishTrace("finish.write.start", traceKey);
      const result = await writeServiceState(entry, () => deps.service.finishReview(repoId, prNumber, {
        expectedReviewVersion: inbox.reviewVersion, headSha: request.headSha, baseSha: request.baseSha,
        paths: displayed.map(file => file.path),
      }));
      finishTrace("finish.write.end", traceKey);
      if (result.repoId !== repoId || result.prNumber !== prNumber || result.finish?.headSha !== request.headSha || result.finish.baseSha !== request.baseSha) throw new Error("The service did not confirm completion of the displayed review.");
      return result;
    },
    async listPrsWithProgress(repoId) {
      await probeService();
      const [prs, reviews] = await Promise.all([
        deps.listPrs(repoId),
        deps.service.listReviews(repoId),
      ]);
      listedPrs.set(repoId, prs);
      const states = new Map(reviews.map((review) => [review.prNumber, review]));
      const started = prs.filter((pr) => states.get(pr.number)?.files.some(
        (file) => file.baseHash !== null || file.headHash !== null,
      ));
      const progress = new Map<number, { done: number; total: number }>();

      if (started.length > 0) {
        const clone = await deps.git.ensureClone(repoId, deps.repoUrl(repoId));
        // Pull request rows are a repository-level view. Fetch all reviewed heads in one
        // operation instead of opening each pull request (and fetching it) in series.
        await deps.git.fetchPrs(clone, started.map(({ number, baseRef, headSha, baseSha }) => ({ number, baseRef, headSha, baseSha })));
        // Only a file eligible for reconciliation needs this lookup. Share it across
        // the listing, including any failure, so further rows add no network calls.
        let remoteRefs: Promise<ReadonlyMap<string, string> | null> | undefined;
        const readRemoteRefs = () => remoteRefs ??= verifyRemoteRefs(repoId, clone, [...new Set(started.flatMap(pullRequestRefs))]);
        await mapWorkers(started, 2, async pr => {
          const head = await deps.git.resolveRef(clone, `refs/gander/pr/${pr.number}`);
          const base = await deps.git.resolveRef(clone, `refs/gander/base/${pr.baseRef}`);
          const mergeBase = await deps.git.mergeBase(clone, base, head);
          const files = await computeFiles(repoId, pr, clone, base, head, mergeBase, states.get(pr.number), readRemoteRefs);
          progress.set(pr.number, { done: files.filter((file) => file.checked).length, total: files.length });
        });
      }

      return prs.map((pr) => ({ ...pr, reviewProgress: progress.get(pr.number) ?? null }));
    },
    retainedTerminalPr,
    cachedPr(repoId, prNumber) {
      const entry = cache.get(key(repoId, prNumber));
      return entry ? { ...entry.view, serviceStateFresh: false } : null;
    },
    openPr(repoId, prNumber) {
      const entry = cache.get(key(repoId, prNumber));
      if (entry) entry.serviceStateFresh = false;
      return openReview(repoId, prNumber, false);
    },
    async openVerifiedPr(repoId, prNumber, revision, prepared, summary, stackPrs) {
      const id = key(repoId, prNumber);
      let pending = loading.get(id);
      while (pending) {
        await pending;
        // The verified summary and stack belonged to the request before the wait.
        // Re-read them live when this request finally owns the load.
        summary = undefined;
        stackPrs = undefined;
        pending = loading.get(id);
      }
      const request = loadPr(repoId, prNumber, false, revision, prepared, summary, stackPrs).finally(() => {
        if (loading.get(id) === request) loading.delete(id);
      });
      loading.set(id, request);
      return request;
    },
    refreshPr: (repoId, prNumber) => openReview(repoId, prNumber, true),
    captureNote(repoId, prNumber, target) {
      const entry = requireWritable(repoId, prNumber, { usesDiff: true });
      const { view } = entry;
      const file = target.path === null ? undefined : view.files.find((candidate) => candidate.path === target.path);
      const lines = file?.headContent?.split("\n") ?? [];
      const sourceContext = target.line === null || target.line > lines.length
        ? null
        : {
            startLine: Math.max(1, target.line - 2),
            lines: lines.slice(Math.max(0, target.line - 3), target.line + 2),
          };
      return { ...target, headSha: entry.headSha, sourceContext };
    },
    async addNote(repoId, prNumber, input, beforeSend) {
      const entry = requireWritable(repoId, prNumber, { usesDiff: true });
      const note = await writeServiceState(entry, () => deps.service.addNote(repoId, prNumber, input, beforeSend));
      // A refresh can replace the view while the note is being saved.
      const { view } = cache.get(key(repoId, prNumber)) ?? entry;
      if (!view.notes.some(({ id }) => id === note.id)) view.notes = [...view.notes, note];
      return view;
    },
    async reviewedSnapshot(repoId, prNumber, path, displayed) {
      // The snapshot stores decoded text (or null for binary data), while its hashes
      // describe raw Git bytes. The checkoff's timestamp identifies the saved copy,
      // including re-checks of identical content. An uncheck retains that copy.
      const verifySnapshot = async () => {
        if (!displayed) return;
        const state = await deps.service.getReview(repoId, prNumber);
        const current = state.files.find(file => file.path === path);
        if (!current || !sameCheckoff({ ...displayed, checked: current.checked }, current)) {
          throw new Error("The saved snapshot does not match the displayed review. Refresh the review before comparing it.");
        }
      };
      await verifySnapshot();
      const content = (await deps.service.getSnapshot(repoId, prNumber, path)).headContent;
      await verifySnapshot();
      return content;
    },
    async updateNote(repoId, prNumber, id, input) {
      const entry = requireWritable(repoId, prNumber);
      const note = await writeServiceState(entry, () => deps.service.updateNote(repoId, prNumber, id, input));
      entry.view.notes = entry.view.notes.map((candidate) => candidate.id === id ? note : candidate);
      return entry.view;
    },
    async imagePreview(repoId, prNumber, path, displayed) {
      const entry = cache.get(key(repoId, prNumber));
      if (!entry) throw new Error(`PR #${prNumber} on ${repoId} must be opened first`);
      const file = entry.view.files.find((candidate) => candidate.path === path);
      if (!file) throw new Error(`${path} is not part of PR #${prNumber}`);
      if (displayed && (displayed.baseHash !== file.baseHash || displayed.headHash !== file.headHash)) {
        throw new Error("The image has changed since the displayed review. Refresh the review before comparing it.");
      }
      // Each side reads the path that revision actually knows: a rename's base blob lives
      // under its old name. showImage resolves a size before anything else and raises on a
      // path the revision does not hold, so passing the new path here would fail outright.
      const side = (hash: string | null, rev: string, at: string): Promise<ImageSide> => hash === null
        ? Promise.resolve({ kind: "absent" })
        : deps.git.showImage(entry.clone, rev, at);
      const [base, head] = await Promise.all([
        side(file.baseHash, entry.mergeBase, file.basePath ?? path),
        side(file.headHash, entry.headSha, path),
      ]);
      return { base, head };
    },
    async deleteNote(repoId, prNumber, id) {
      const entry = requireWritable(repoId, prNumber);
      const { view } = entry;
      await writeServiceState(entry, () => deps.service.deleteNote(repoId, prNumber, id));
      view.notes = view.notes.filter((q) => q.id !== id);
      return view;
    },
    setChecked: (repoId, prNumber, path, checked, displayed) => applyChecked(repoId, prNumber, [path], checked, displayed),
    setCheckedMany: (repoId, prNumber, paths, checked, displayed) => applyChecked(repoId, prNumber, paths, checked, displayed),
  };
}
