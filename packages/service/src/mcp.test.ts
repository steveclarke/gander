import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ClaimScope } from "@gander/shared";
import { openStorage, type Storage } from "./storage.js";
import { buildServer } from "./server.js";

// A real MCP client over a real HTTP listener: server.inject cannot drive the streaming
// transport, and the failure this catches — a request that hangs because Fastify already
// consumed the body — only happens over a real socket.

let dir: string;
let storage: Storage;
let server: FastifyInstance;
let baseUrl: string;

async function connect(token = "test-token"): Promise<Client> {
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

// The SDK's CallToolResult content is a wide union; every assertion here is about the
// text block a tool returns, so narrow once instead of at each call site.
const textOf = (result: { content?: unknown }): string => {
  const [first] = (result.content ?? []) as Array<{ type: string; text?: string }>;
  return first?.text ?? "";
};

async function listen(coverage: { claimScope?: ClaimScope; otherServer?: string | null } = {}): Promise<void> {
  server = buildServer({ storage, token: "test-token", version: "0.1.0", ...coverage });
  await server.listen({ port: 0, host: "127.0.0.1" });
  const addr = server.addresses()[0]!;
  baseUrl = `http://127.0.0.1:${addr.port}`;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gander-mcp-"));
  storage = openStorage(join(dir, "t.db"));
  await listen();
});
afterEach(async () => {
  await server.close();
  storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("MCP endpoint", () => {
  it("offers the note workflow tools", async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["get_review_inbox", "get_review_notes", "handoff_review", "mark_note_addressed", "mark_note_in_progress", "reopen_note", "resolve_note", "withdraw_review_handoff"]);
    await client.close();
  });

  it.each(["open", "in_progress", "addressed", "resolved"] as const)(
    "resolves and reopens a %s note by global id without losing authored content",
    async (state) => {
      const other = storage.addNote("acme/other", 8, { path: null, line: null, text: "Unrelated", headSha: null, sourceContext: null });
      const note = storage.addNote("acme/atlas", 7, {
        path: "a.ts", line: 2, text: "Why this choice?", headSha: "captured-sha",
        sourceContext: { startLine: 1, lines: ["before", "selected", "after"] },
      });
      expect(note.id).not.toBe(note.number);
      storage.markNoteAddressed(note.id, { summary: "The reviewer chose A", commitRef: "abc123" });
      storage.updateNote("acme/atlas", 7, note.id, { state });
      if (state === "in_progress") storage.markNoteInProgress(note.id, { note: "Decision needed" });
      const before = storage.getNote(note.id)!;
      const client = await connect();
      for (const [tool, target, verb] of [
        ["reopen_note", "open", "reopened"],
        ["resolve_note", "resolved", "resolved"],
        ["resolve_note", "resolved", "resolved"],
        ["reopen_note", "open", "reopened"],
        ["reopen_note", "open", "reopened"],
      ] as const) {
        // Restore the original state to cover resolve from every state as well.
        if (tool === "resolve_note" && storage.getNote(note.id)?.state === "open") {
          storage.updateNote("acme/atlas", 7, note.id, { state });
        }
        const result = await client.callTool({ name: tool, arguments: { id: note.id } });
        expect(result.isError).not.toBe(true);
        expect(textOf(result as { content?: unknown })).toBe(`Note ${note.number} ${verb}.`);
        expect(storage.getNote(note.id)).toEqual({ ...before, state: target, inProgressNote: null });
      }
      expect(storage.getNote(other.id)).toEqual(other);
      expect(storage.getReview("acme/atlas", 7).files).toEqual([]);
      await client.close();
    },
  );

  it.each(["resolve_note", "reopen_note"])("%s reports missing ids and rejects invalid ids", async (name) => {
    const client = await connect();
    const missing = await client.callTool({ name, arguments: { id: 999 } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing as { content?: unknown })).toBe("Note id 999 does not exist.");
    for (const id of [0, -1, 1.5, "1"]) {
      expect((await client.callTool({ name, arguments: { id } })).isError).toBe(true);
    }
    await client.close();
  });

  it("returns the reviewer's open notes for a branch", async () => {
    storage.setPrContext("acme/atlas", 7, { headRef: "feat/thing", title: "Feature", headSha: "sha-1", stackId: null, stackSize: null, stackPosition: null });
    storage.addNote("acme/atlas", 7, { path: "a.rb", line: 12, text: "Why the retry here?", headSha: null, sourceContext: null });

    const client = await connect();
    const result = await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", branch: "feat/thing" },
    });
    const payload = JSON.parse(textOf(result as { content?: unknown })) as { prNumber: number; branch: string; title: string; stack: unknown; notes: Array<{ file: string; line: number; text: string }> };
    expect(payload.prNumber).toBe(7);
    // The agent must be able to tell which pull request — and which checkout — this is.
    expect(payload.branch).toBe("feat/thing");
    expect(payload.title).toBe("Feature");
    expect(payload.notes).toEqual([{
      id: expect.any(Number), number: 1, file: "a.rb", line: 12, text: "Why the retry here?", state: "open",
      capturedAtSha: null, sourceContext: null, lineMayHaveMoved: false,
    }]);
    await client.close();
  });

  it("hides addressed notes unless they are asked for", async () => {
    storage.setPrContext("acme/atlas", 7, { headRef: "feat/thing", title: "Feature", headSha: "sha-1", stackId: null, stackSize: null, stackPosition: null });
    const done = storage.addNote("acme/atlas", 7, { path: "a.rb", line: null, text: "handled", headSha: null, sourceContext: null });
    storage.addNote("acme/atlas", 7, { path: "b.rb", line: null, text: "still open", headSha: null, sourceContext: null });
    storage.markNoteInProgress(done.id, { note: null });
    storage.markNoteAddressed(done.id, { commitRef: "abc", summary: null });

    const client = await connect();
    const openOnly = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", branch: "feat/thing" },
    })) as { content?: unknown })) as {
      noteCounts: { open: number; in_progress: number; addressed: number; resolved: number };
      notes: unknown[];
    };
    expect(openOnly.notes).toHaveLength(1);
    expect(openOnly.noteCounts).toEqual({ open: 1, in_progress: 0, addressed: 1, resolved: 0 });

    const both = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", branch: "feat/thing", includeAddressed: true },
    })) as { content?: unknown })) as { notes: unknown[] };
    expect(both.notes).toHaveLength(2);
    await client.close();
  });

  it("explains when resolved notes are hidden and returns them when asked", async () => {
    storage.setPrContext("acme/atlas", 7, { headRef: "feat/thing", title: "Feature", headSha: "sha-1", stackId: null, stackSize: null, stackPosition: null });
    const resolved = storage.addNote("acme/atlas", 7, { path: "a.rb", line: null, text: "handled", headSha: null, sourceContext: null });
    storage.markNoteInProgress(resolved.id, { note: null });
    storage.markNoteAddressed(resolved.id, { commitRef: "abc1234", summary: "Dropped the retry" });
    storage.putFileState("acme/atlas", 7, {
      checked: true, path: "a.rb", baseHash: "base", headHash: "head",
      baseContent: "before", headContent: "after", machine: "studio",
    });

    const client = await connect();
    const openOnly = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", branch: "feat/thing" },
    })) as { content?: unknown })) as {
      noteCounts: { open: number; in_progress: number; addressed: number; resolved: number };
      message: string;
      notes: unknown[];
    };
    expect(openOnly.notes).toEqual([]);
    expect(openOnly.noteCounts).toEqual({ open: 0, in_progress: 0, addressed: 0, resolved: 1 });
    expect(openOnly.message).toBe("No open or in-progress notes returned. 1 resolved note is hidden; pass includeResolved: true to retrieve it.");

    const withResolved = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", branch: "feat/thing", includeResolved: true },
    })) as { content?: unknown })) as { notes: Array<Record<string, unknown>> };
    expect(withResolved.notes).toEqual([{
      id: resolved.id, number: resolved.number, file: "a.rb", line: null, text: "handled", state: "resolved",
      commitRef: "abc1234", summary: "Dropped the retry", capturedAtSha: null, sourceContext: null, lineMayHaveMoved: false,
    }]);
    await client.close();
  });

  it("marks an open note addressed without claiming it first", async () => {
    storage.setPrContext("acme/atlas", 7, { headRef: "feat/thing", title: "Feature", headSha: "sha-1", stackId: null, stackSize: null, stackPosition: null });
    const q = storage.addNote("acme/atlas", 7, { path: "a.rb", line: null, text: "Why?", headSha: null, sourceContext: null });

    const client = await connect();
    const result = await client.callTool({
      name: "mark_note_addressed",
      arguments: { id: q.id, commitRef: "abc1234", summary: "Dropped the retry" },
    });
    expect(textOf(result as { content?: unknown })).toBe("Note 1 marked addressed.");
    expect(storage.listNotes("acme/atlas", 7)[0]).toMatchObject({
      state: "addressed", commitRef: "abc1234", summary: "Dropped the retry",
    });
    await client.close();
  });

  it("updates an addressed note's outcome until the reviewer resolves it", async () => {
    const note = storage.addNote("acme/atlas", 7, { path: "a.rb", line: null, text: "Why?", headSha: null, sourceContext: null });
    storage.markNoteAddressed(note.id, { commitRef: "abc1234", summary: "Dropped the retry" });

    const client = await connect();
    const result = await client.callTool({
      name: "mark_note_addressed",
      arguments: { id: note.id, commitRef: "def5678", summary: "Restored the retry with a limit" },
    });

    expect(result.isError).not.toBe(true);
    expect(textOf(result as { content?: unknown })).toBe("Note 1 marked addressed.");
    expect(storage.getNote(note.id)).toMatchObject({
      state: "addressed",
      commitRef: "def5678",
      summary: "Restored the retry with a limit",
    });
    await client.close();
  });

  it("claims a note, exposes a reviewer blocker, and addresses a question without a commit", async () => {
    storage.setPrContext("acme/atlas", 7, { headRef: "feat/thing", title: "Feature", headSha: "sha-1", stackId: null, stackSize: null, stackPosition: null });
    const q = storage.addNote("acme/atlas", 7, {
      path: "a.rb", line: 2, text: "Which behavior?", headSha: "sha-1",
      sourceContext: { startLine: 1, lines: ["one", "two", "three"] },
    });

    const client = await connect();
    const progress = await client.callTool({
      name: "mark_note_in_progress",
      arguments: { id: q.id, note: "Need the reviewer to choose A or B" },
    });
    expect(textOf(progress as { content?: unknown })).toBe("Note 1 marked in progress.");
    const claimed = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes", arguments: { repo: "acme/atlas", branch: "feat/thing" },
    })) as { content?: unknown })) as { noteCounts: Record<string, number>; notes: Array<Record<string, unknown>> };
    expect(claimed.noteCounts).toEqual({ open: 0, in_progress: 1, addressed: 0, resolved: 0 });
    expect(claimed.notes[0]).toMatchObject({
      id: q.id,
      number: 1,
      state: "in_progress",
      inProgressNote: "Need the reviewer to choose A or B",
      sourceContext: { startLine: 1, lines: ["one", "two", "three"] },
    });

    await client.callTool({
      name: "mark_note_addressed",
      arguments: { id: q.id, summary: "The reviewer chose A." },
    });
    expect(storage.listNotes("acme/atlas", 7)[0]).toMatchObject({
      state: "addressed", commitRef: null, summary: "The reviewer chose A.", inProgressNote: null,
    });
    await client.close();
  });

  it("returns only notes after the last-seen id", async () => {
    storage.setPrContext("acme/atlas", 7, { headRef: "feat/thing", title: "Feature", headSha: "sha-1", stackId: null, stackSize: null, stackPosition: null });
    const first = storage.addNote("acme/atlas", 7, { path: "a.rb", line: 1, text: "First", headSha: null, sourceContext: null });
    const second = storage.addNote("acme/atlas", 7, { path: "a.rb", line: 2, text: "Second", headSha: null, sourceContext: null });

    const client = await connect();
    const incremental = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes", arguments: { repo: "acme/atlas", branch: "feat/thing", since: first.id },
    })) as { content?: unknown })) as { lastNoteId: number; notes: Array<{ id: number }> };
    expect(incremental.lastNoteId).toBe(second.id);
    expect(incremental.notes.map((note) => note.id)).toEqual([second.id]);

    const none = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes", arguments: { repo: "acme/atlas", branch: "feat/thing", since: second.id },
    })) as { content?: unknown })) as { message: string; notes: unknown[] };
    expect(none.notes).toEqual([]);
    expect(none.message).toBe(`No new open or in-progress notes after cursor id ${second.id}.`);
    await client.close();
  });

  it("distinguishes missing and resolved notes when addressing fails", async () => {
    const resolved = storage.addNote("acme/atlas", 7, { path: "resolved.rb", line: null, text: "Resolve me", headSha: null, sourceContext: null });
    storage.markNoteAddressed(resolved.id, { commitRef: null, summary: "Done" });
    storage.putFileState("acme/atlas", 7, {
      checked: true, path: "resolved.rb", baseHash: "b", headHash: "h",
      baseContent: "old", headContent: "new", machine: "test",
    });

    const client = await connect();
    for (const [id, message] of [
      [999, "Note id 999 does not exist."],
      [resolved.id, `Note ${resolved.number} is already resolved.`],
    ] as const) {
      const result = await client.callTool({ name: "mark_note_addressed", arguments: { id, summary: "Nothing to change" } });
      expect(result.isError).toBe(true);
      expect(textOf(result as { content?: unknown })).toBe(message);
    }
    await client.close();
  });

  it("says so plainly when the branch was never reviewed in Gander", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", branch: "never-opened" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result as { content?: unknown })).toContain("has to be opened in Gander once");
    await client.close();
  });

  it("cannot be reached without the bearer token", async () => {
    await expect(connect("wrong-token")).rejects.toThrow();
  });

  it("reports the stack position so an agent knows a sibling exists", async () => {
    storage.setPrContext("acme/atlas", 7, {
      headRef: "feat/backend", title: "Feature backend", headSha: "sha-1",
      stackId: 99, stackSize: 2, stackPosition: 1,
    });
    const client = await connect();
    const payload = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", prNumber: 7 },
    })) as { content?: unknown })) as { stack: { position: number; size: number; members: unknown[] } };
    expect(payload.stack).toMatchObject({ position: 1, size: 2 });
    await client.close();
  });

  it("names the sibling holding the notes when the agent's own branch has none", async () => {
    // The reviewer read the backend branch and left a note there; the agent is
    // standing on the frontend branch of the same stack.
    storage.setPrContext("acme/atlas", 7, {
      headRef: "feat/backend", title: "Backend", headSha: "sha-1", stackId: 99, stackSize: 2, stackPosition: 1,
    });
    storage.setPrContext("acme/atlas", 8, {
      headRef: "feat/frontend", title: "Frontend", headSha: "sha-2", stackId: 99, stackSize: 2, stackPosition: 2,
    });
    storage.addNote("acme/atlas", 7, { path: "a.rb", line: 12, text: "Why?", headSha: "sha-1", sourceContext: null });

    const client = await connect();
    const text = textOf((await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", branch: "feat/frontend" },
    })) as { content?: unknown });

    // It must not have to guess pull request numbers to find them.
    expect(text).toContain("#7");
    expect(text).toContain("feat/backend");
    expect(text).toContain("1 open");
    await client.close();
  });

  it("stays quiet about siblings when the branch has its own notes", async () => {
    storage.setPrContext("acme/atlas", 7, {
      headRef: "feat/backend", title: "Backend", headSha: "sha-1", stackId: 99, stackSize: 2, stackPosition: 1,
    });
    storage.setPrContext("acme/atlas", 8, {
      headRef: "feat/frontend", title: "Frontend", headSha: "sha-2", stackId: 99, stackSize: 2, stackPosition: 2,
    });
    storage.addNote("acme/atlas", 7, { path: "a.rb", line: 1, text: "on backend", headSha: null, sourceContext: null });
    storage.addNote("acme/atlas", 8, { path: "b.ts", line: 1, text: "on frontend", headSha: null, sourceContext: null });

    const client = await connect();
    const text = textOf((await client.callTool({
      name: "get_review_notes",
      arguments: { repo: "acme/atlas", branch: "feat/frontend" },
    })) as { content?: unknown });
    expect(text).toContain("on frontend");
    expect(text).not.toContain("Call this tool again");
    await client.close();
  });

  it("flags a note whose line predates the commits now on the branch", async () => {
    storage.setPrContext("acme/atlas", 7, {
      headRef: "feat/thing", title: "Feature", headSha: "sha-1", stackId: null, stackSize: null, stackPosition: null,
    });
    storage.addNote("acme/atlas", 7, { path: "a.rb", line: 12, text: "captured at sha-1", headSha: "sha-1", sourceContext: null });

    const client = await connect();
    const stillCurrent = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes", arguments: { repo: "acme/atlas", prNumber: 7 },
    })) as { content?: unknown })) as { notes: Array<{ lineMayHaveMoved: boolean }> };
    expect(stillCurrent.notes[0]!.lineMayHaveMoved).toBe(false);

    // The branch moves: the reviewer's line number is now only where it used to be.
    storage.setPrContext("acme/atlas", 7, {
      headRef: "feat/thing", title: "Feature", headSha: "sha-2", stackId: null, stackSize: null, stackPosition: null,
    });
    const moved = JSON.parse(textOf((await client.callTool({
      name: "get_review_notes", arguments: { repo: "acme/atlas", prNumber: 7 },
    })) as { content?: unknown })) as { headSha: string; notes: Array<{ capturedAtSha: string; lineMayHaveMoved: boolean }> };
    expect(moved.headSha).toBe("sha-2");
    expect(moved.notes[0]).toMatchObject({ capturedAtSha: "sha-1", lineMayHaveMoved: true });
    await client.close();
  });

  describe("on a server that covers only some owners", () => {
    const notes = async (repo: string) => {
      const client = await connect();
      const result = await client.callTool({ name: "get_review_notes", arguments: { repo, prNumber: 7 } });
      await client.close();
      return { isError: result.isError === true, text: textOf(result as { content?: unknown }) };
    };
    const restart = async (coverage: { claimScope: ClaimScope; otherServer?: string | null }) => {
      await server.close();
      await listen(coverage);
    };

    it("names the server that reviews a repository it does not cover, instead of reporting no notes", async () => {
      await restart({ claimScope: ["acme"], otherServer: "the team server" });
      expect(await notes("other/harbor")).toEqual({
        isError: true,
        text: "other/harbor is not reviewed on this server; its reviews live on the team server (use its Gander tools).",
      });
    });

    it("says only that it is not reviewed here when no other server is configured", async () => {
      await restart({ claimScope: ["acme"] });
      expect(await notes("other/harbor")).toEqual({ isError: true, text: "other/harbor is not reviewed on this server." });
    });

    it("still answers for covered repositories, and for ones the reviewer chose to keep here", async () => {
      await restart({ claimScope: ["Acme"], otherServer: "the team server" });
      expect((await notes("acme/atlas")).text).toContain("No notes exist for this pull request.");
      storage.addNote("other/harbor", 3, { path: null, line: null, text: "Kept here", headSha: null, sourceContext: null });
      const kept = await notes("other/harbor");
      expect(kept.isError).toBe(false);
      expect(kept.text).not.toContain("not reviewed on this server");
    });
  });
});
