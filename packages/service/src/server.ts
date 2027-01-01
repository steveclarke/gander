import { CheckConflict, InboxConflict } from "./storage.js";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import type { ZodError } from "zod";
import { type ClaimScope, claimsRemote, InboxRequestSchema, PutHandoffSchema, PutFinishSchema, ReopenFinishSchema, RepoIdSchema, PrNumberSchema, RevisionSchema, ConditionalUncheckSchema, NewNoteSchema, PrContextSchema, PutFileStateSchema, PutFileStatesSchema, UpdateNoteSchema } from "@gander/shared";
import { handleMcpRequest } from "./mcp.js";
import type { Storage } from "./storage.js";

// A checkoff carries both diff sides. Generated text files such as lockfiles can
// exceed Fastify's 1 MiB default even though either revision is ordinary review
// content. Keep the larger bound on this route instead of every authenticated write.
const FILE_SNAPSHOT_BODY_LIMIT = 16 * 1024 * 1024;

/** Sends a 400 and returns undefined when the segment is not a positive integer. */
function positiveInt(name: string, raw: string, reply: FastifyReply): number | undefined {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    reply.code(400).send({ error: `${name} must be a positive integer, got ${JSON.stringify(raw)}` });
    return undefined;
  }
  return n;
}

/** Reports every failing field, so a rejected body says which parts were wrong. */
function badRequest(reply: FastifyReply, error: ZodError): FastifyReply {
  return reply.code(400).send({ error: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
}

export function buildServer(opts: {
  storage: Storage;
  token: string;
  version: string;
  /** Which repositories this service says it covers. Defaults to every repository. */
  claimScope?: ClaimScope;
  /** Where repositories outside the claim scope are reviewed, named to agents that ask here. */
  otherServer?: string | null;
  /** Called for each route as it is registered. The contract snapshot reads the route table this way. */
  onRoute?: (method: string, path: string) => void;
}): FastifyInstance {
  const app = Fastify({ logger: false, rewriteUrl: req => {
    // Proxies may decode an escaped repository slash before forwarding the request.
    return (req.url ?? "").replace(/^\/api\/reviews\/([^/%?]+)\/([^/?]+)\/(\d+)(?=\/|\?|$)/, (_match, owner, name, pr) => `/api/reviews/${encodeURIComponent(`${owner}/${name}`)}/${pr}`);
  } });

  // Added before any route, because the hook only sees registrations that follow it.
  if (opts.onRoute) {
    const report = opts.onRoute;
    app.addHook("onRoute", (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      // HEAD is generated for every GET; it is not a separate promise to anyone.
      for (const method of methods) if (method !== "HEAD") report(method, route.path);
    });
  }

  app.get("/healthz", async () => ({ ok: true, version: opts.version }));

  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/") && !req.url.startsWith("/mcp")) return;
    if (req.headers.authorization !== `Bearer ${opts.token}`) {
      await reply.code(401).send({ error: "missing or invalid bearer token" });
    }
  });

  // The app asks every configured server this when a repository is first opened, so one
  // that covers it can be chosen without asking the reviewer. Answers for a malformed or
  // non-GitHub remote are "no", never an error: the app then asks the reviewer instead.
  app.get<{ Querystring: { remote?: string } }>("/api/repositories/claim", async (req, reply) => {
    const remote = req.query.remote;
    if (typeof remote !== "string" || remote.trim() === "") return reply.code(400).send({ error: "remote is required" });
    return { claimed: claimsRemote(opts.claimScope ?? "everything", remote.trim()) };
  });

  app.get<{ Params: { repoId: string; prNumber: string } }>(
    "/api/reviews/:repoId/:prNumber",
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      return opts.storage.getReview(req.params.repoId, prNumber);
    },
  );

  app.get<{ Params: { repoId: string } }>(
    "/api/reviews/:repoId",
    async (req) => opts.storage.listReviews(req.params.repoId),
  );

  app.put<{ Params: { repoId: string; prNumber: string } }>(
    "/api/reviews/:repoId/:prNumber/files",
    { bodyLimit: FILE_SNAPSHOT_BODY_LIMIT },
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      const parsed = PutFileStateSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      try {
        return opts.storage.putFileState(req.params.repoId, prNumber, parsed.data);
      } catch (error) {
        if (error instanceof CheckConflict) return reply.code(409).send({ error: error.message, path: error.path, current: error.current });
        throw error;
      }
    },
  );

  app.put<{ Params: { repoId: string; prNumber: string } }>(
    "/api/reviews/:repoId/:prNumber/files/bulk",
    { bodyLimit: FILE_SNAPSHOT_BODY_LIMIT },
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      const parsed = PutFileStatesSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      try {
        return opts.storage.putFileStates(req.params.repoId, prNumber, parsed.data.files);
      } catch (error) {
        if (error instanceof CheckConflict) return reply.code(409).send({ error: error.message, path: error.path, current: error.current });
        throw error;
      }
    },
  );

  app.patch<{ Params: { repoId: string; prNumber: string } }>(
    "/api/reviews/:repoId/:prNumber/files",
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      const parsed = ConditionalUncheckSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      const result = opts.storage.uncheckIfCurrent(req.params.repoId, prNumber, parsed.data);
      if (!result.applied) return reply.code(409).send({ error: "Checkoff no longer matches", current: result.current });
      return result.current;
    },
  );

  app.get<{ Params: { repoId: string; prNumber: string }; Querystring: { path?: string } }>(
    "/api/reviews/:repoId/:prNumber/snapshot",
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      const path = req.query.path;
      // A path is a query parameter, not a route segment: file paths contain slashes.
      if (typeof path !== "string" || path.length === 0) {
        return reply.code(400).send({ error: "path query parameter is required" });
      }
      const snapshot = opts.storage.getSnapshot(req.params.repoId, prNumber, path);
      // Null means the file was never reviewed — an ordinary state, not an error.
      return snapshot ?? { baseContent: null, headContent: null };
    },
  );

  app.put<{ Params: { repoId: string; prNumber: string } }>(
    "/api/reviews/:repoId/:prNumber/context",
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      const parsed = PrContextSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      opts.storage.setPrContext(req.params.repoId, prNumber, parsed.data);
      return reply.code(204).send();
    },
  );

  app.get<{ Params: { repoId: string; prNumber: string } }>(
    "/api/reviews/:repoId/:prNumber/notes",
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      return opts.storage.listNotes(req.params.repoId, prNumber);
    },
  );

  app.post<{ Params: { repoId: string; prNumber: string } }>(
    "/api/reviews/:repoId/:prNumber/notes",
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      const parsed = NewNoteSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      return reply.code(201).send(opts.storage.addNote(req.params.repoId, prNumber, parsed.data));
    },
  );

  app.delete<{ Params: { repoId: string; prNumber: string; id: string } }>(
    "/api/reviews/:repoId/:prNumber/notes/:id",
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      const id = positiveInt("id", req.params.id, reply);
      if (id === undefined) return;
      if (!opts.storage.deleteNote(req.params.repoId, prNumber, id)) {
        return reply.code(404).send({ error: `no note ${id} on ${req.params.repoId}#${prNumber}` });
      }
      return reply.code(204).send();
    },
  );

  app.patch<{ Params: { repoId: string; prNumber: string; id: string } }>(
    "/api/reviews/:repoId/:prNumber/notes/:id",
    async (req, reply) => {
      const prNumber = positiveInt("prNumber", req.params.prNumber, reply);
      if (prNumber === undefined) return;
      const id = positiveInt("id", req.params.id, reply);
      if (id === undefined) return;
      const parsed = UpdateNoteSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      const note = opts.storage.updateNote(req.params.repoId, prNumber, id, parsed.data);
      if (!note) return reply.code(404).send({ error: `no note ${id} on ${req.params.repoId}#${prNumber}` });
      return note;
    },
  );

  app.post("/api/inbox", async (req, reply) => {
    const parsed = InboxRequestSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    reply.header("Cache-Control", "no-store");
    return opts.storage.getInbox(parsed.data);
  });

  for (const [method, suffix] of [
    ["PUT", "handoff"],
    ["DELETE", "handoff"],
    ["PUT", "finish"],
    ["DELETE", "finish"],
  ] as const) {
    app.route<{ Params: { repoId: string; prNumber: string }; Querystring: Record<string, unknown> }>({
      method, url: `/api/reviews/:repoId/:prNumber/${suffix}`,
      handler: async (req, reply) => {
        const repo = RepoIdSchema.safeParse(req.params.repoId);
        const pr = PrNumberSchema.safeParse(Number(req.params.prNumber));
        if (!repo.success || !pr.success) return reply.code(400).send({ error: "Invalid repository or pull request number" });
        try {
          if (method === "DELETE") {
            const key = suffix === "finish" ? "expectedReviewVersion" : "expectedRevision";
            const raw = req.query[key];
            if (Object.keys(req.query).length !== 1 || typeof raw !== "string" || !/^\d+$/.test(raw) || req.body !== undefined) return reply.code(400).send({ error: `${key} is required` });
            if (suffix === "finish") {
              const parsed = ReopenFinishSchema.safeParse({ expectedReviewVersion: Number(raw) });
              if (!parsed.success) return badRequest(reply, parsed.error);
              return opts.storage.reopenReview(repo.data, pr.data, parsed.data.expectedReviewVersion);
            }
            const parsed = RevisionSchema.safeParse(Number(raw));
            if (!parsed.success) return badRequest(reply, parsed.error);
            return opts.storage.withdrawHandoff(repo.data, pr.data, parsed.data);
          }
          if (suffix === "handoff") {
            const parsed = PutHandoffSchema.safeParse(req.body);
            if (!parsed.success) return badRequest(reply, parsed.error);
            return opts.storage.putHandoff(repo.data, pr.data, parsed.data);
          }
          const parsed = PutFinishSchema.safeParse(req.body);
          if (!parsed.success) return badRequest(reply, parsed.error);
          return opts.storage.finishReview(repo.data, pr.data, parsed.data);
        } catch (error) {
          if (error instanceof InboxConflict) return reply.code(409).send({ error: error.message, current: error.current });
          throw error;
        }
      },
    });
  }

  // Agents reach the same notes the app writes, over MCP. Same bearer token as
  // /api — one credential per install, not two.
  app.all("/mcp", async (req, reply) => {
    const coverage = { claimScope: opts.claimScope ?? "everything", otherServer: opts.otherServer ?? null };
    await handleMcpRequest(opts.storage, opts.version, coverage, req.raw, reply.raw, req.body);
    // The transport writes and ends the raw response itself; telling Fastify the reply
    // is already sent stops it appending a second one.
    reply.hijack();
  });

  return app;
}
