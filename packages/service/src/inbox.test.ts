import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SERVICE_VERSION } from "@gander/shared";
import { openStorage } from "./storage.js";
import { buildServer } from "./server.js";

const repoId = "example/project";
const prNumber = 7;
const path = `/api/reviews/${encodeURIComponent(repoId)}/${prNumber}`;
const auth = { authorization: "Bearer test-token" };
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const handoff = { expectedRevision: 0, headSha, by: "Builder", message: null };
let storage: ReturnType<typeof openStorage>;
let server: ReturnType<typeof buildServer>;
let url: string;

beforeEach(async () => {
  storage = openStorage(join(mkdtempSync(join(tmpdir(), "gander-inbox-")), "review.db"));
  server = buildServer({ storage, token: "test-token", version: SERVICE_VERSION, claimScope: ["example"] });
  url = await server.listen({ host: "127.0.0.1", port: 0 });
});
afterEach(async () => { await server.close(); storage.close(); });

const inbox = () => storage.getInbox({ repositories: [{ repoId, prNumbers: [prNumber] }] }).entries[0]!;
const send = (method: "PUT" | "POST" | "DELETE" | "GET" | "PATCH", url: string, payload?: object) => server.inject({ method, url, headers: auth, ...(payload ? { payload } : {}) });

it("reads absent and multi-repo entries in sorted order without creating reviews", async () => {
  const data = { repositories: [{ repoId: "other/project", prNumbers: [2, 1] }, { repoId, prNumbers: [prNumber] }] };
  const res = await send("POST", "/api/inbox", data);
  expect(res.statusCode).toBe(200);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.json().entries.map((entry: any) => [entry.repoId, entry.prNumber])).toEqual([[repoId, prNumber], ["other/project", 1], ["other/project", 2]]);
  expect(res.json().entries[0]).toEqual({ repoId, prNumber, files: [], addressedNoteIds: [], inProgressNoteIds: [], waitingNoteIds: [], handoffState: { revision: 0, handoff: null }, finish: null, reviewVersion: 0 });
  expect(storage.hasRepository(repoId)).toBe(false);
  expect((await server.inject({ method: "POST", url: "/api/inbox", payload: data })).statusCode).toBe(401);
});

it("shares handoffs between HTTP and MCP, rejecting stale writers and retaining withdrawal revisions", async () => {
  expect((await send("DELETE", `${path}/handoff?expectedRevision=0`)).statusCode).toBe(409);
  const first = await send("PUT", `${path}/handoff`, handoff);
  expect(first.statusCode).toBe(200);
  expect(first.json()).toEqual({ revision: 1, handoff: { revision: 1, headSha, by: "Builder", message: null, at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*\.\d{3}Z$/) } });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: auth } }));
  try {
    const read = await client.callTool({ name: "get_review_inbox", arguments: { repositories: [{ repoId, prNumbers: [prNumber] }] } });
    expect(read.structuredContent).toEqual({ entries: [inbox()] });
    const second = await client.callTool({ name: "handoff_review", arguments: { repoId, prNumber, ...handoff, expectedRevision: 1, by: "Second" } });
    expect(second.structuredContent).toEqual(inbox().handoffState);
    expect(inbox().handoffState.revision).toBe(2);
    const conflict = await client.callTool({ name: "withdraw_review_handoff", arguments: { repoId, prNumber, expectedRevision: 1 } });
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent).toEqual({ error: expect.any(String), current: inbox().handoffState });
    expect((await send("DELETE", `/api/reviews/${repoId}/${prNumber}/handoff?expectedRevision=2`)).json()).toEqual({ revision: 3, handoff: null });
    const stale = await send("PUT", `${path}/handoff`, { ...handoff, expectedRevision: 2 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().current).toEqual({ revision: 3, handoff: null });
    expect((await send("DELETE", `${path}/handoff?expectedRevision=3`)).json()).toEqual({ revision: 4, handoff: null });
    expect(inbox().reviewVersion).toBe(4);
  } finally { await client.close(); }
});

it("returns JSON validation errors from MCP and rejects duplicate keys", async () => {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: auth } }));
  try {
    const arguments_ = { repositories: [{ repoId, prNumbers: [7, 7] }] };
    const http = await send("POST", "/api/inbox", arguments_);
    const result = await client.callTool({ name: "get_review_inbox", arguments: arguments_ });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(http.json());
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(http.json()) }]);
    const invalid = await client.callTool({ name: "handoff_review", arguments: { repoId, prNumber, ...handoff, extra: true } });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ error: expect.any(String) });
    expect(inbox().reviewVersion).toBe(0);
  } finally { await client.close(); }
});

it("keeps HTTP coverage unrestricted and MCP coverage scoped", async () => {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: auth } }));
  try {
    const args = { repoId: "other/project", prNumber, ...handoff };
    const result = await client.callTool({ name: "handoff_review", arguments: args });
    expect(result.isError).toBe(true);
    expect((await send("PUT", "/api/reviews/other%2Fproject/7/handoff", handoff)).statusCode).toBe(200);
    expect((await client.callTool({ name: "handoff_review", arguments: { ...args, expectedRevision: 1 } })).isError).not.toBe(true);
  } finally { await client.close(); }
});

it.each([{ by: " leading" }, { by: "trailing " }, { message: "a\nb" }, { headSha: "A".repeat(40) }, { extra: true }, { expectedRevision: Number.MAX_SAFE_INTEGER + 1 }])("rejects malformed handoff %j", async invalid => {
  expect((await send("PUT", `${path}/handoff`, { ...handoff, ...invalid })).statusCode).toBe(400);
  expect(inbox().reviewVersion).toBe(0);
});
it.each([
  [{ repoId, prNumbers: [1, 1] }],
  [{ repoId, prNumbers: [1] }, { repoId, prNumbers: [2] }],
  [{ repoId: "bad /repo", prNumbers: [1] }],
  [{ repoId, prNumbers: [0] }],
  [{ repoId, prNumbers: [] }],
].map(repositories => ({ repositories })))("rejects invalid inbox keys %j", async ({ repositories }) => {
  expect((await send("POST", "/api/inbox", { repositories })).statusCode).toBe(400);
});

it("increments reviewVersion for successful mutations and consumes only the matching handoff on Finish", async () => {
  await send("PUT", `${path}/handoff`, handoff);
  const note = { path: null, line: null, text: "Question", headSha: null, sourceContext: null };
  const active = storage.addNote(repoId, prNumber, note);
  const waiting = storage.addNote(repoId, prNumber, note);
  const answered = storage.addNote(repoId, prNumber, note);
  storage.markNoteInProgress(active.id, { note: null });
  storage.markNoteInProgress(waiting.id, { note: "Decision" });
  storage.markNoteAddressed(answered.id, { summary: "Answer", commitRef: null });
  expect(inbox()).toMatchObject({ reviewVersion: 7, inProgressNoteIds: [active.id], waitingNoteIds: [waiting.id], addressedNoteIds: [answered.id] });
  const file = { checked: true, path: " leading path ", baseHash: "b", headHash: "h", baseContent: "old", headContent: "new", machine: "test" };
  const check = await send("PUT", `${path}/files/bulk`, { files: [file, { ...file, path: "other" }] });
  expect(check.statusCode).toBe(200);
  expect(inbox()).toMatchObject({ reviewVersion: 8, finish: null });
  const finish = { expectedReviewVersion: 8, headSha, baseSha, paths: [file.path] };
  expect((await send("PUT", `${path}/finish`, finish)).statusCode).toBe(409);
  storage.setNoteState(answered.id, "resolved");
  expect((await send("PUT", `${path}/finish`, finish)).statusCode).toBe(409);
  expect((await send("PUT", `${path}/finish`, { ...finish, expectedReviewVersion: 9, paths: ["missing"] })).statusCode).toBe(409);
  expect((await send("PUT", `${path}/finish`, { ...finish, expectedReviewVersion: 9, paths: [file.path, file.path] })).statusCode).toBe(400);
  const saved = await send("PUT", `${path}/finish`, { ...finish, expectedReviewVersion: 9 });
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({ reviewVersion: 10, finish: { headSha, baseSha, handoffRevision: 1, files: [{ path: file.path, baseHash: "b", headHash: "h" }] } });
  expect(storage.getSnapshot(repoId, prNumber, file.path)).toEqual({ baseContent: "old", headContent: "new" });
  await send("PUT", `${path}/handoff`, { ...handoff, expectedRevision: 1 });
  expect(inbox().finish?.handoffRevision).toBe(1);
  expect(inbox().handoffState.revision).toBe(2);
  expect((await send("PUT", `${path}/finish`, { ...finish, expectedReviewVersion: 11, headSha: baseSha, paths: [] })).json().finish.handoffRevision).toBeNull();
  expect((await send("GET", path)).json()).toEqual({ repoId, prNumber, files: inbox().files });
  expect(inbox().reviewVersion).toBe(12);
});
