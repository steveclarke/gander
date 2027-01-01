import { mapWorkers } from "./worker-pool.js";
import { InboxEntrySchema, InboxRequestSchema, InboxResponseSchema, type InboxEntry, type InboxRequest, type PutFinish } from "@gander/shared";
import { checkoffBatches } from "./checkoff-batches.js";
import { z } from "zod";
import { describeNetworkError } from "./network-error.js";
import { CheckConflictSchema, CheckoffConflictSchema, FileCheckoffSchema, NoteSchema, ReviewStateSchema, unreachableReason, type ConditionalUncheck, type FileCheckoff, type NewNote, type PrContext, type PutFileState, type Note, type ReviewState, type UpdateNote } from "@gander/shared";
import { checkServiceStatus, type ServiceStatus } from "./connection.js";
import { STALE_SERVICE_DATA_WRITE_ERROR, UNSAVED_CHANGE } from "../service-errors.js";

export class ServiceConnectionError extends Error {}
export class CheckConflictError extends Error {
  constructor(readonly path: string, readonly current: FileCheckoff | null, readonly saved = 0) {
    super(`Review state for ${path} changed elsewhere. Newer review state is shown. ${saved ? `Saved ${saved} earlier checkoffs. ` : ""}The conflicting batch was not saved.`);
  }
}

export interface ServiceClient {
  finishReview(repoId: string, prNumber: number, input: PutFinish): Promise<InboxEntry>;
  reopenReview(repoId: string, prNumber: number, expectedReviewVersion: number): Promise<InboxEntry>;
  getInbox(repositories: InboxRequest["repositories"], bulk?: boolean): Promise<InboxEntry[]>;
  getReview(repoId: string, prNumber: number): Promise<ReviewState>;
  listReviews(repoId: string): Promise<ReviewState[]>;
  putFileState(repoId: string, prNumber: number, input: PutFileState): Promise<FileCheckoff>;
  supportsConditionalUncheck(): Promise<boolean>;
  uncheckChangedFile(repoId: string, prNumber: number, expected: ConditionalUncheck): Promise<FileCheckoff | null>;
  putFileStates(repoId: string, prNumber: number, inputs: PutFileState[], onSaved?: (files: FileCheckoff[]) => void): Promise<FileCheckoff[]>;
  listNotes(repoId: string, prNumber: number): Promise<Note[]>;
  addNote(repoId: string, prNumber: number, input: NewNote, beforeSend?: () => void): Promise<Note>;
  updateNote(repoId: string, prNumber: number, id: number, input: UpdateNote): Promise<Note>;
  deleteNote(repoId: string, prNumber: number, id: number): Promise<void>;
  setPrContext(repoId: string, prNumber: number, context: PrContext): Promise<void>;
  getSnapshot(repoId: string, prNumber: number, path: string): Promise<{ baseContent: string | null; headContent: string | null }>;
  /** Reachability and API compatibility. Never throws — connection failure is a status. */
  status(): Promise<ServiceStatus>;
}

const SnapshotSchema = z.object({
  baseContent: z.string().nullable(),
  headContent: z.string().nullable(),
});

/**
 * Where to reach the service, read on every request rather than captured once: the
 * reviewer can enter or change the connection in settings while the app is running, and
 * a client built at startup would go on talking to the old address until a restart.
 */
export type Connection = () => { url: string; token: string };

/**
 * What a failed request means, in a sentence a reader can act on.
 *
 * The reviewer is mid-review, not debugging: a status code, a method, a URL and a JSON
 * body is a wall of text that says nothing about what to do. A 404 in particular is worth
 * naming, because on a route this app knows exists it means the service is older than the
 * app rather than anything being missing.
 */
async function describeFailure(res: Response, method: string, baseUrl: string, path: string): Promise<string> {
  const body = (await res.text().catch(() => "")).trim();
  // Fastify reports its own errors as JSON; anything else is shown as it came.
  let detail = body;
  let missingRoute = false;
  try {
    const parsed = JSON.parse(body) as { statusCode?: unknown; message?: unknown; error?: unknown };
    if (typeof parsed.message === "string") detail = parsed.message;
    else if (typeof parsed.error === "string") detail = parsed.error;
    // A Fastify routing 404 means the connected service predates this app. Handlers also
    // use 404 for missing review resources, and those must retain their own explanation.
    missingRoute = parsed.statusCode === 404
      && parsed.error === "Not Found"
      && typeof parsed.message === "string"
      && /^Route \S+:.+ not found$/.test(parsed.message);
  } catch { /* not JSON */ }

  if (res.status === 404 && missingRoute) {
    return `The review service at ${baseUrl} does not have ${method} ${path}. It is older than this app — update the service, or point this app at one that matches.`;
  }
  if (res.status === 401 || res.status === 403) {
    return `The review service at ${baseUrl} rejected this app's token. Check it in Settings → Connection.`;
  }
  if (res.status >= 500) {
    return `The review service failed on ${method} ${path}${detail === "" ? "" : `: ${detail}`}. Its log will say why.`;
  }
  return `The review service refused ${method} ${path}${detail === "" ? "" : `: ${detail}`}.`;
}

export function createServiceClient(connection: Connection): ServiceClient {
  let checkedConnection: { url: string; status: ServiceStatus } | null = null;
  let recoveryGeneration = 0;
  let pendingStatus: { url: string; result: Promise<ServiceStatus> } | null = null;
  const reviewsReadSinceRecovery = new Set<string>();
  const reviewKey = (repoId: string, prNumber: number): string => `${repoId}#${prNumber}`;

  function recordStatus(url: string, status: ServiceStatus): ServiceStatus {
    const previous = checkedConnection;
    const changed = previous !== null && previous.url !== url;
    if (changed || status.state === "unreachable" || status.state === "incompatible") {
      if (changed || previous === null || previous.status.state === "connected" || previous.status.state === "newer") {
        recoveryGeneration++;
      }
      reviewsReadSinceRecovery.clear();
    }
    checkedConnection = { url, status };
    return { ...status, recoveryGeneration };
  }

  async function serviceStatus(): Promise<ServiceStatus> {
    const { url } = connection();
    if (pendingStatus?.url === url) return pendingStatus.result;
    const result = checkServiceStatus(url).then(status => recordStatus(url, status)).finally(() => {
      if (pendingStatus?.result === result) pendingStatus = null;
    });
    pendingStatus = { url, result };
    return result;
  }

  async function ensureCompatible(baseUrl: string, method: string): Promise<Extract<ServiceStatus, { state: "connected" | "newer" }>> {
    const cached = checkedConnection?.url === baseUrl ? checkedConnection.status : null;
    // A later explicit action is a new connection attempt, not a retry of the failed
    // write. Re-probing here is what lets the app recover as soon as the service returns.
    const status = cached?.state === "connected" || cached?.state === "newer"
      ? cached
      : await serviceStatus();
    if (status.state === "unreachable" || status.state === "incompatible") {
      const consequence = method === "GET" ? "" : ` ${UNSAVED_CHANGE}`;
      throw new ServiceConnectionError(status.reason + consequence);
    }
    return status;
  }

  const req = async (
    method: string,
    path: string,
    body?: unknown,
    options: {
      allowBeforeRecoveryRead?: boolean;
      readOnly?: boolean;
      beforeSend?: () => void;
      reviewKey?: string;
      onConflict?: (body: unknown) => unknown;
      onNotFound?: () => unknown;
    } = {},
  ): Promise<unknown> => {
    const { url: baseUrl, token } = connection();
    if (baseUrl === "") throw new Error("No Gander service configured — set the service URL and token in Settings");
    const readOnly = method === "GET" || options.readOnly;
    await ensureCompatible(baseUrl, readOnly ? "GET" : method);
    if (!readOnly && recoveryGeneration > 0 && !options.allowBeforeRecoveryRead
      && (options.reviewKey === undefined || !reviewsReadSinceRecovery.has(options.reviewKey))) {
      throw new ServiceConnectionError(STALE_SERVICE_DATA_WRITE_ERROR);
    }
    // Content-Type only when something is being sent. Declaring JSON and sending nothing
    // is a 400 from Fastify — "Body cannot be empty when content-type is set" — which is
    // how every body-less DELETE failed.
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    options.beforeSend?.();
    let res: Response;
    try {
      res = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), ...(options.readOnly ? { signal: AbortSignal.timeout(15_000) } : {}) });
    } catch (err) {
      const detail = describeNetworkError(err);
      recordStatus(baseUrl, { state: "unreachable", reason: unreachableReason(baseUrl, detail) });
      const consequence = readOnly ? "" : ` ${UNSAVED_CHANGE}`;
      throw new ServiceConnectionError(`Gander service unreachable at ${baseUrl}: ${detail}.${consequence}`);
    }
    if (res.status === 409 && options.onConflict) return options.onConflict(await res.json());
    if (res.status === 404 && options.onNotFound) {
      if (checkedConnection?.url === baseUrl) checkedConnection = null;
      return options.onNotFound();
    }
    if (!res.ok) throw new Error(await describeFailure(res, method, baseUrl, path));
    // 204 has no body — reading it as JSON would throw on a successful delete.
    if (res.status === 204) return undefined;
    return res.json();
  };
  // Cross-machine review state is the product's core promise: a version-skewed or
  // corrupted service response must fail loudly here, not get cast past the zod schemas
  // that already exist and flow into the hash comparison in review.ts as if it were valid.
  function validate<T>(schema: z.ZodType<T>, path: string, data: unknown): T {
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      const problem = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new Error(`Gander service at ${connection().url}${path} returned data that failed validation: ${problem}`);
    }
    return parsed.data;
  }
  const enc = encodeURIComponent;
  const reviewPath = (repoId: string, prNumber: number): string => `/api/reviews/${enc(repoId)}/${prNumber}`;
  function compatibleInput(input: PutFileState, version: string): PutFileState {
    if (!input.checked || Number(version.match(/^0\.11\.(\d+)/)?.[1]) >= 2) return input;
    const { expected: _expected, ...legacy } = input;
    return legacy;
  }
  function rejectConflict(path: string, body: unknown): never {
    const conflict = validate(CheckConflictSchema, path, body);
    throw new CheckConflictError(conflict.path, conflict.current);
  }
  return {
    finishReview: async (repoId, prNumber, input) => {
      const path = `${reviewPath(repoId, prNumber)}/finish`;
      return validate(InboxEntrySchema, path, await req("PUT", path, input, {
        // The reviewVersion precondition makes this request safe after a fresh inbox read.
        allowBeforeRecoveryRead: true,
      }));
    },
    reopenReview: async (repoId, prNumber, expectedReviewVersion) => {
      const status = await ensureCompatible(connection().url, "DELETE");
      if (Number(status.serviceVersion.match(/^0\.11\.(\d+)/)?.[1]) < 4 || !/^0\.11\./.test(status.serviceVersion)) {
        throw new Error("This review server does not support Reopen. Update it to 0.11.4 or later.");
      }
      const path = `${reviewPath(repoId, prNumber)}/finish?expectedReviewVersion=${expectedReviewVersion}`;
      return validate(InboxEntrySchema, path, await req("DELETE", path, undefined, { allowBeforeRecoveryRead: true }));
    },
    getInbox: async (repositories, bulk = false) => {
      const path = "/api/inbox";
      const request = InboxRequestSchema.parse({ repositories });
      const status = await ensureCompatible(connection().url, "GET");
      if (Number(status.serviceVersion.match(/^0\.11\.(\d+)/)?.[1]) >= 3) {
        return validate(InboxResponseSchema, path, await req("POST", path, request, { readOnly: true })).entries;
      }
      // A single PR can have thousands of unrelated historical checkoffs in its
      // repository. Only use the bulk route for a group large enough to save RTTs.
      const bulkRepos = new Set(bulk ? request.repositories.filter(repo => repo.prNumbers.length >= 16).map(repo => repo.repoId) : []);
      const reviews = await mapWorkers(request.repositories.filter(repo => bulkRepos.has(repo.repoId)), 2, async ({ repoId, prNumbers }) => {
        const path = `/api/reviews/${enc(repoId)}`;
        const wanted = new Set(prNumbers);
        return validate(ReviewStateSchema.array(), path, await req("GET", path)).filter(review => wanted.has(review.prNumber));
      });
      const byKey = new Map(reviews.flat().map(review => [reviewKey(review.repoId, review.prNumber), review.files]));
      return mapWorkers(request.repositories.flatMap(({ repoId, prNumbers }) => prNumbers.map(prNumber => ({ repoId, prNumber }))), 4, async key => {
        const path = `${reviewPath(key.repoId, key.prNumber)}/notes`;
        const [files, notes] = await Promise.all([
          bulkRepos.has(key.repoId) ? Promise.resolve(byKey.get(reviewKey(key.repoId, key.prNumber)) ?? []) :
            req("GET", reviewPath(key.repoId, key.prNumber)).then(data => validate(ReviewStateSchema, reviewPath(key.repoId, key.prNumber), data).files),
          req("GET", path).then(data => validate(NoteSchema.array(), path, data)),
        ]);
        return {
          ...key, files, reviewVersion: 0,
          handoffState: { revision: 0, handoff: null }, finish: null,
          addressedNoteIds: notes.filter(note => note.state === "addressed").map(note => note.id),
          inProgressNoteIds: notes.filter(note => note.state === "in_progress" && note.inProgressNote === null).map(note => note.id),
          waitingNoteIds: notes.filter(note => note.state === "in_progress" && note.inProgressNote !== null).map(note => note.id),
        };
      });
    },
    getReview: async (repoId, prNumber) => {
      const path = reviewPath(repoId, prNumber);
      await ensureCompatible(connection().url, "GET");
      const generation = recoveryGeneration;
      const review = validate(ReviewStateSchema, path, await req("GET", path));
      if (generation === recoveryGeneration) reviewsReadSinceRecovery.add(reviewKey(repoId, prNumber));
      return review;
    },
    listReviews: async (repoId) => {
      const path = `/api/reviews/${enc(repoId)}`;
      return validate(ReviewStateSchema.array(), path, await req("GET", path));
    },
    putFileState: async (repoId, prNumber, input) => {
      const path = `${reviewPath(repoId, prNumber)}/files`;
      const status = await ensureCompatible(connection().url, "PUT");
      return validate(FileCheckoffSchema, path, await req("PUT", path, compatibleInput(input, status.serviceVersion), {
        reviewKey: reviewKey(repoId, prNumber), onConflict: body => rejectConflict(path, body),
      }));
    },
    supportsConditionalUncheck: async () => {
      const status = await ensureCompatible(connection().url, "GET");
      const patch = status.serviceVersion.match(/^0\.11\.(\d+)/)?.[1];
      return Number(patch) >= 1;
    },
    uncheckChangedFile: async (repoId, prNumber, expected) => {
      const path = `${reviewPath(repoId, prNumber)}/files`;
      const current = await req("PATCH", path, expected, {
        // The precondition protects this write even when the PR list cannot unlock
        // ordinary writes from an old view after a service recovery.
        allowBeforeRecoveryRead: true,
        onConflict: (body) => validate(CheckoffConflictSchema, path, body).current,
        // A service may have rolled back since the health check. Render from the
        // state already read and let the next request probe the service again.
        onNotFound: () => expected,
      });
      const file = validate(FileCheckoffSchema.nullable(), path, current);
      if (file && file.path !== expected.path) throw new Error("The review service returned a checkoff for a different file.");
      return file;
    },
    putFileStates: async (repoId, prNumber, inputs, onSaved) => {
      if (inputs.length === 0) return [];
      const status = await ensureCompatible(connection().url, "PUT");
      const batches = checkoffBatches(inputs.map(input => compatibleInput(input, status.serviceVersion)));
      const legacy = /^0\.9\./.test(status.serviceVersion);
      const results: FileCheckoff[] = [];
      const path = `${reviewPath(repoId, prNumber)}/files`;
      try {
        for (const batch of batches) {
          if (legacy) {
            for (const input of batch) {
              const saved = validate(FileCheckoffSchema, path, await req("PUT", path, input, { reviewKey: reviewKey(repoId, prNumber) }));
              results.push(saved);
              onSaved?.([saved]);
            }
          } else {
            const saved = validate(FileCheckoffSchema.array(), `${path}/bulk`, await req("PUT", `${path}/bulk`, { files: batch }, { reviewKey: reviewKey(repoId, prNumber), onConflict: body => rejectConflict(`${path}/bulk`, body) }));
            if (saved.length !== batch.length || saved.some((file, index) => file.path !== batch[index]!.path || file.checked !== batch[index]!.checked)) {
              throw new Error("The review service returned mismatched bulk checkoffs. Refresh the review before continuing.");
            }
            results.push(...saved);
            onSaved?.(saved);
          }
        }
      } catch (cause) {
        if (cause instanceof CheckConflictError) throw new CheckConflictError(cause.path, cause.current, results.length);
        if (!(cause instanceof Error) || results.length === 0) throw cause;
        const detail = cause.message.replace(` ${UNSAVED_CHANGE}`, "");
        const message = `Saved ${results.length} of ${inputs.length} checkoffs. The remaining ${inputs.length - results.length} were not confirmed and will not be retried. ${detail}`;
        if (cause instanceof ServiceConnectionError) throw new ServiceConnectionError(message, { cause });
        throw new Error(message, { cause });
      }
      return results;
    },
    listNotes: async (repoId, prNumber) => {
      const path = `${reviewPath(repoId, prNumber)}/notes`;
      return validate(NoteSchema.array(), path, await req("GET", path));
    },
    addNote: async (repoId, prNumber, input, beforeSend) => {
      const path = `${reviewPath(repoId, prNumber)}/notes`;
      return validate(NoteSchema, path, await req("POST", path, input, { reviewKey: reviewKey(repoId, prNumber), beforeSend }));
    },
    updateNote: async (repoId, prNumber, id, input) => {
      const path = `${reviewPath(repoId, prNumber)}/notes/${id}`;
      return validate(NoteSchema, path, await req("PATCH", path, input, { reviewKey: reviewKey(repoId, prNumber) }));
    },
    deleteNote: async (repoId, prNumber, id) => {
      await req("DELETE", `${reviewPath(repoId, prNumber)}/notes/${id}`, undefined, { reviewKey: reviewKey(repoId, prNumber) });
    },
    status: serviceStatus,
    getSnapshot: async (repoId, prNumber, path) => {
      const url = `${reviewPath(repoId, prNumber)}/snapshot?path=${enc(path)}`;
      return validate(SnapshotSchema, url, await req("GET", url));
    },
    setPrContext: async (repoId, prNumber, context) => {
      // Refresh records derived GitHub context before reading authored review state. It
      // never copies cached authored data, so it is safe on the recovery path.
      await req("PUT", `${reviewPath(repoId, prNumber)}/context`, context, { allowBeforeRecoveryRead: true });
    },
  };
}
