import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { CallToolRequestSchema, isJSONRPCRequest, isJSONRPCResultResponse } from "@modelcontextprotocol/sdk/types.js";
import { type ClaimScope, claimsRepoId, InboxRequestSchema, HandoffReviewSchema, WithdrawHandoffSchema } from "@gander/shared";
import { InboxConflict, type Storage } from "./storage.js";

/** Which repositories this service covers, and where the rest are reviewed. */
export interface Coverage {
  claimScope: ClaimScope;
  otherServer: string | null;
}

/**
 * Agents read notes and record work outcomes. Explicit reviewer direction also lets
 * them resolve or reopen notes. Git and gh remain the tools for reading code;
 * MCP carries review notes and their durable state, without touching checkoffs.
 */
export function buildMcpServer(storage: Storage, version: string, coverage: Coverage): McpServer {
  const server = new McpServer({ name: "gander", version });

  /**
   * "No notes" from a server that doesn't cover the repository reads to an agent as a clean
   * review. Say where its reviews are instead, unless the reviewer chose this server for it
   * anyway and something is stored here.
   */
  function reviewedElsewhere(repo: string): string | null {
    if (claimsRepoId(coverage.claimScope, repo) || storage.hasRepository(repo)) return null;
    return coverage.otherServer === null
      ? `${repo} is not reviewed on this server.`
      : `${repo} is not reviewed on this server; its reviews live on ${coverage.otherServer} (use its Gander tools).`;
  }

  /** Agents know their own repository and branch; the pull request number they usually don't. */
  function resolvePr(repo: string, prNumber?: number, branch?: string): number | string {
    if (prNumber !== undefined) return prNumber;
    if (branch === undefined) return "Pass either prNumber or branch.";
    const found = storage.findPrByHeadRef(repo, branch);
    if (found === null) {
      return `No review in Gander for branch ${branch} on ${repo}. The pull request has to be opened in Gander once before its notes can be read.`;
    }
    return found;
  }

  server.registerTool(
    "get_review_notes",
    {
      title: "Get review notes",
      description:
        "Notes the reviewer has left on a pull request, with the file and line each one is about. " +
        "Each note has a pull-request-scoped number for discussion and a global id for tool calls. " +
        "Derive repo and branch from the working directory. Returns open and in-progress notes by default — those are the ones still needing work. " +
        "The response always counts open, in-progress, addressed, and resolved notes so hidden states are visible. " +
        "The response names the branch, title, and stack position of the pull request the notes belong to: check it matches the checkout being worked in, " +
        "because a stacked pull request's sibling is a different branch with different notes.",
      inputSchema: {
        repo: z.string().describe('Repository as "owner/name", e.g. "acme/atlas".'),
        branch: z.string().optional().describe("The working branch. Use this when the pull request number is unknown."),
        prNumber: z.number().int().positive().optional().describe("Pull request number, if known."),
        includeAddressed: z.boolean().optional().describe("Also return notes already marked addressed. Defaults to false."),
        includeResolved: z.boolean().optional().describe("Also return notes the reviewer has resolved. Defaults to false."),
        since: z.number().int().nonnegative().optional().describe("Return only notes with an id greater than this last-seen note id."),
      },
    },
    async ({ repo, branch, prNumber, includeAddressed, includeResolved, since }) => {
      const notHere = reviewedElsewhere(repo);
      if (notHere !== null) return { content: [{ type: "text", text: notHere }], isError: true };

      const resolved = resolvePr(repo, prNumber, branch);
      if (typeof resolved === "string") return { content: [{ type: "text", text: resolved }], isError: true };

      const context = storage.getPrContext(repo, resolved);
      const members = context?.stackId == null ? [] : storage.listStackMembers(repo, context.stackId);
      const wanted = new Set(["open", "in_progress"]);
      if (includeAddressed === true) wanted.add("addressed");
      if (includeResolved === true) wanted.add("resolved");
      const allNotes = storage.listNotes(repo, resolved);
      const noteCounts: Record<"open" | "in_progress" | "addressed" | "resolved", number> = { open: 0, in_progress: 0, addressed: 0, resolved: 0 };
      for (const note of allNotes) noteCounts[note.state] += 1;
      const notes = allNotes
        .filter((q) => wanted.has(q.state) && (since === undefined || q.id > since))
        .map((q) => ({
          id: q.id,
          number: q.number,
          file: q.path,
          line: q.line,
          text: q.text,
          state: q.state,
          ...(q.state === "in_progress" ? { inProgressNote: q.inProgressNote } : {}),
          ...(q.state === "addressed" || q.state === "resolved" ? { commitRef: q.commitRef, summary: q.summary } : {}),
          capturedAtSha: q.headSha,
          sourceContext: q.sourceContext,
          // The branch may have moved since the reviewer read it, in which case the line
          // number is the one they saw, not necessarily the one there now.
          lineMayHaveMoved: q.headSha !== null && context !== null && q.headSha !== context.headSha,
        }));

      const hiddenStates = (["addressed", "resolved"] as const)
        .filter((state) => !wanted.has(state) && noteCounts[state] > 0);
      const wantedLabels = [...wanted].map((state) => state.replace("_", "-"));
      const wantedLabel = wantedLabels.length === 1
        ? wantedLabels[0]!
        : `${wantedLabels.slice(0, -1).join(", ")}${wantedLabels.length > 2 ? "," : ""} or ${wantedLabels.at(-1)}`;
      let message: string;
      if (notes.length === 0 && hiddenStates.length > 0) {
        const includeFlag = { addressed: "includeAddressed", resolved: "includeResolved" } as const;
        const hiddenCount = hiddenStates.reduce((total, state) => total + noteCounts[state], 0);
        const hidden = hiddenStates
          .map((state) => `${noteCounts[state]} ${state} note${noteCounts[state] === 1 ? "" : "s"}`)
          .join(" and ");
        const flags = hiddenStates.map((state) => `${includeFlag[state]}: true`).join(" and ");
        message = `No ${wantedLabel} notes returned. ${hidden} ${hiddenCount === 1 ? "is" : "are"} hidden; pass ${flags} to retrieve ${hiddenCount === 1 ? "it" : "them"}.`;
      } else if (notes.length === 0 && allNotes.length === 0) {
        message = "No notes exist for this pull request.";
      } else if (notes.length === 0 && since !== undefined) {
        message = `No new ${wantedLabel} notes after cursor id ${since}.`;
      } else {
        message = `Returned ${notes.length} of ${allNotes.length} note${allNotes.length === 1 ? "" : "s"} on this pull request.`;
      }

      const payload = {
        repo,
        prNumber: resolved,
        // Everything an agent needs to say — and check — which pull request it is on.
        branch: context?.headRef ?? null,
        title: context?.title ?? null,
        headSha: context?.headSha ?? null,
        lastNoteId: allNotes.at(-1)?.id ?? null,
        noteCounts,
        message,
        stack: context?.stackSize == null || context.stackPosition == null
          ? null
          : {
              position: context.stackPosition,
              size: context.stackSize,
              // Named so an agent that asked about its own branch can see where the rest
              // of the reviewer's notes are, instead of guessing pull request numbers.
              members: members.map((m) => ({
                prNumber: m.prNumber, branch: m.headRef, title: m.title,
                position: m.position, openNotes: m.openNotes,
              })),
            },
        notes,
      };

      // A stacked pull request splits one piece of work across branches, and the reviewer
      // reads whichever branch holds the code. Saying nothing here is what sent an agent
      // hunting through pull request numbers by hand.
      const elsewhere = members.filter((m) => m.prNumber !== resolved && m.openNotes > 0);
      const hint = notes.length === 0 && elsewhere.length > 0
        ? `\n\nNo open notes on this pull request, but this stack has some on: ${
            elsewhere.map((m) => `#${m.prNumber} (${m.headRef ?? "unknown branch"}, ${m.openNotes} open)`).join(", ")
          }. Call this tool again with that prNumber to read them.`
        : "";

      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) + hint }] };
    },
  );

  server.registerTool(
    "mark_note_in_progress",
    {
      title: "Mark a review note in progress",
      description:
        "Claim a note when work starts. Pass note when work is waiting on a reviewer decision; omit it while work is active.",
      inputSchema: {
        id: z.number().int().positive().describe("Global note id from get_review_notes. Use its number when discussing the note with the reviewer."),
        note: z.string().min(1).optional().describe("Why this work is waiting on the reviewer."),
      },
    },
    async ({ id, note }) => {
      const marked = storage.markNoteInProgress(id, { note: note ?? null });
      if (marked === null) {
        const existing = storage.getNote(id);
        return {
          content: [{
            type: "text",
            text: existing === null ? `Note id ${id} does not exist.` : `Note ${existing.number} is already ${existing.state}.`,
          }],
          isError: true,
        };
      }
      return { content: [{ type: "text", text: `Note ${marked.number} marked in progress.` }] };
    },
  );

  server.registerTool(
    "mark_note_addressed",
    {
      title: "Mark a review note addressed",
      description:
        "Record the outcome after an open or in-progress note has been acted on, or correct the outcome while it remains addressed. A code change can name its commit; an answered question has no commit. " +
        "This records completed work, not reviewer acceptance. Use resolve_note only when the reviewer explicitly asks to resolve it.",
      inputSchema: {
        id: z.number().int().positive().describe("Global note id from get_review_notes. Use its number when discussing the note with the reviewer."),
        commitRef: z.string().min(1).optional().describe("Commit that addressed it, when the outcome changed code."),
        summary: z.string().min(1).describe("One line recording the outcome."),
      },
    },
    async ({ id, commitRef, summary }) => {
      const marked = storage.markNoteAddressed(id, { commitRef: commitRef ?? null, summary: summary ?? null });
      if (marked === null) {
        const existing = storage.getNote(id);
        const message = existing === null
          ? `Note id ${id} does not exist.`
          : `Note ${existing.number} is already ${existing.state}.`;
        return {
          content: [{ type: "text", text: message }],
          isError: true,
        };
      }
      return { content: [{ type: "text", text: `Note ${marked.number} marked addressed.` }] };
    },
  );

  for (const [name, state, title, description] of [
    ["resolve_note", "resolved", "Resolve a review note",
      "Resolve a note only when the reviewer explicitly asks. Addressed means work completed; resolved means the reviewer has accepted or closed it. Checking a file leaves its notes in their current states."],
    ["reopen_note", "open", "Reopen a review note",
      "Reopen a note only when the reviewer explicitly asks, returning it to open for further work."],
  ] as const) {
    server.registerTool(name, {
      title,
      description: description + " Accepts any current state; repeating the action succeeds. Preserves text, captured context, and outcome; clears the in-progress note. Does not change file checkoffs.",
      inputSchema: {
        id: z.number().int().positive().describe("Global note id from get_review_notes, not its pull-request-scoped number."),
      },
    }, async ({ id }) => {
      const updated = storage.setNoteState(id, state);
      if (updated === null) {
        return { content: [{ type: "text", text: `Note id ${id} does not exist.` }], isError: true };
      }
      return { content: [{ type: "text", text: `Note ${updated.number} ${state === "open" ? "reopened" : "resolved"}.` }] };
    });
  }

  function jsonResult(payload: Record<string, unknown>, isError = false) {
    return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload, ...(isError ? { isError: true } : {}) };
  }
  function inboxAction(repos: string[], action: () => Record<string, unknown>) {
    for (const repo of repos) {
      const error = reviewedElsewhere(repo);
      if (error) return jsonResult({ error }, true);
    }
    try { return jsonResult(action()); }
    catch (error) {
      if (error instanceof InboxConflict) return jsonResult({ error: error.message, current: error.current }, true);
      throw error;
    }
  }
  server.registerTool("get_review_inbox", {
    description: "Read batched review inbox entries, including handoff and Finish state.",
    inputSchema: InboxRequestSchema,
  }, async input => inboxAction(input.repositories.map(repo => repo.repoId), () => storage.getInbox(input)));
  server.registerTool("handoff_review", {
    description: "Record readiness for the exact verified current open, non-draft pull request head.",
    inputSchema: HandoffReviewSchema,
  }, async ({ repoId, prNumber, ...input }) => inboxAction([repoId], () => storage.putHandoff(repoId, prNumber, input)));
  server.registerTool("withdraw_review_handoff", {
    description: "Retract readiness using the current handoff revision.",
    inputSchema: WithdrawHandoffSchema,
  }, async ({ repoId, prNumber, expectedRevision }) => inboxAction([repoId], () => storage.withdrawHandoff(repoId, prNumber, expectedRevision)));

  return server;
}

/**
 * One transport per request, with no session id. Agents connect, ask, and disconnect;
 * nothing here is worth keeping between calls, and statelessness means a restarted
 * service never leaves an agent holding a session it cannot use.
 */
export async function handleMcpRequest(
  storage: Storage,
  version: string,
  coverage: Coverage,
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  body: unknown,
): Promise<void> {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  // The SDK validates input before calling the tool and otherwise returns a plain
  // text error. Preserve its validation and transport behavior while giving the new
  // tools the same JSON error envelope as their HTTP counterparts.
  if (isJSONRPCRequest(body)) {
    const call = CallToolRequestSchema.safeParse(body);
    const schemas = { get_review_inbox: InboxRequestSchema, handoff_review: HandoffReviewSchema, withdraw_review_handoff: WithdrawHandoffSchema };
    if (call.success && Object.hasOwn(schemas, call.data.params.name)) {
      const schema = schemas[call.data.params.name as keyof typeof schemas];
      const parsed = schema.safeParse(call.data.params.arguments ?? {});
      const send = transport.send.bind(transport);
      transport.send = (message, options) => {
        if (isJSONRPCResultResponse(message) && message.id === body.id && message.result.isError === true && message.result.structuredContent === undefined) {
          const error = parsed.success ? "Review inbox tool failed" : parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ");
          const payload = { error };
          return send({ ...message, result: { ...message.result, content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload } }, options);
        }
        return send(message, options);
      };
    }
  }
  res.on("close", () => void transport.close());
  const server = buildMcpServer(storage, version, coverage);
  await server.connect(transport);
  // Fastify has already read and parsed the body; handing it over here stops the
  // transport waiting forever on a stream that will never emit again.
  await transport.handleRequest(req, res, body);
}
