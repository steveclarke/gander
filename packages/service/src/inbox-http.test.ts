import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

// The same wire assertions run against either a disposable standalone service or
// a server supplied by another implementation's integration test.
let baseUrl: string;
let token: string;
let close: (() => Promise<void>) | undefined;
let repoId: string;
let path: string;
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const handoff = { expectedRevision: 0, headSha, by: "Builder", message: null };
const file = { checked: true, path: " literal filename ", baseHash: "base", headHash: "head", baseContent: "original", headContent: "changed", machine: "fixture" };

beforeAll(async () => {
  if (process.env.GANDER_CONTRACT_URL || process.env.GANDER_CONTRACT_TOKEN) {
    if (!process.env.GANDER_CONTRACT_URL || !process.env.GANDER_CONTRACT_TOKEN) throw new Error("Both GANDER_CONTRACT_URL and GANDER_CONTRACT_TOKEN are required");
    baseUrl = process.env.GANDER_CONTRACT_URL.replace(/\/+$/, "");
    token = process.env.GANDER_CONTRACT_TOKEN;
    return;
  }
  // Use variable imports so a copy of these wire tests does not need the standalone
  // implementation installed when the external endpoint is provided.
  const storageModule = "./storage.js";
  const serverModule = "./server.js";
  const { openStorage } = await import(storageModule) as typeof import("./storage.js");
  const { buildServer } = await import(serverModule) as typeof import("./server.js");
  const storage = openStorage(join(mkdtempSync(join(tmpdir(), "gander-wire-")), "review.db"));
  token = "fixture-token";
  const server = buildServer({ storage, token, version: "0.11.4", claimScope: ["other-owner"] });
  baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
  close = async () => { await server.close(); storage.close(); };
});
afterAll(async () => { await close?.(); });
beforeEach(() => {
  repoId = `example/project-${randomUUID()}`;
  path = `/api/reviews/${encodeURIComponent(repoId)}/7`;
});

async function request(method: string, path: string, payload?: unknown, credential = token) {
  const res = await fetch(`${baseUrl}${path}`, { method, headers: { Authorization: `Bearer ${credential}`, ...(payload === undefined ? {} : { "Content-Type": "application/json" }) }, body: payload === undefined ? undefined : JSON.stringify(payload) });
  return { status: res.status, headers: res.headers, body: res.status === 204 ? null : await res.json() };
}
async function read() {
  const result = await request("POST", "/api/inbox", { repositories: [{ repoId, prNumbers: [7] }] });
  expect(result.status).toBe(200);
  return result.body.entries[0];
}

it("returns sorted absent entries and requires a valid credential", async () => {
  const payload = { repositories: [{ repoId: "z-other/project", prNumbers: [2, 1] }, { repoId, prNumbers: [7] }] };
  const result = await request("POST", "/api/inbox", payload);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.body.entries.map((entry: { repoId: string; prNumber: number }) => [entry.repoId, entry.prNumber])).toEqual([[repoId, 7], ["z-other/project", 1], ["z-other/project", 2]]);
  expect(result.body.entries[0]).toEqual({ repoId, prNumber: 7, files: [], addressedNoteIds: [], inProgressNoteIds: [], waitingNoteIds: [], handoffState: { revision: 0, handoff: null }, finish: null, reviewVersion: 0 });
  expect((await request("POST", "/api/inbox", payload, "invalid-token")).status).toBe(401);
});

it("rejects invalid and duplicate input", async () => {
  const invalid = [
    { repositories: [{ repoId, prNumbers: [7, 7] }] },
    { repositories: [{ repoId, prNumbers: [7] }, { repoId, prNumbers: [8] }] },
    { repositories: [{ repoId: "bad /repo", prNumbers: [7] }] },
    { repositories: [{ repoId, prNumbers: [Number.MAX_SAFE_INTEGER + 1] }] },
    { repositories: [{ repoId, prNumbers: [] }] },
    { repositories: [{ repoId, prNumbers: Array.from({ length: 501 }, (_, i) => i + 1) }] },
    { repositories: [{ repoId, prNumbers: [7] }], extra: true },
  ];
  for (const input of invalid) expect((await request("POST", "/api/inbox", input)).status).toBe(400);
  for (const input of [{ by: " leading" }, { by: "trailing " }, { message: "a\nb" }, { headSha: "A".repeat(40) }, { extra: true }, { expectedRevision: Number.MAX_SAFE_INTEGER + 1 }]) {
    expect((await request("PUT", `${path}/handoff`, { ...handoff, ...input })).status).toBe(400);
  }
  expect((await read()).reviewVersion).toBe(0);
});

it("accepts unclaimed HTTP repos, serializes competing writes and preserves withdrawal tombstones", async () => {
  const initial = await request("DELETE", `${path}/handoff?expectedRevision=0`);
  expect(initial.status).toBe(409);
  expect(initial.body.current).toEqual({ revision: 0, handoff: null });
  const two = await Promise.all([request("PUT", `${path}/handoff`, handoff), request("PUT", `${path}/handoff`, { ...handoff, by: "Second" })]);
  expect(two.map(result => result.status).sort()).toEqual([200, 409]);
  const first = two.find(result => result.status === 200)!.body;
  expect(first).toMatchObject({ revision: 1, handoff: { revision: 1, headSha, message: null, at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*\.\d{3}Z$/) } });
  expect(two.find(result => result.status === 409)!.body.current).toEqual(first);
  const replace = await request("PUT", `/api/reviews/${repoId}/7/handoff`, { ...handoff, expectedRevision: 1, by: "Replacement" });
  expect(replace.status).toBe(200);
  expect(replace.body.revision).toBe(2);
  const withdraw = await request("DELETE", `${path}/handoff?expectedRevision=2`);
  expect(withdraw.body).toEqual({ revision: 3, handoff: null });
  const stale = await request("PUT", `${path}/handoff`, { ...handoff, expectedRevision: 2 });
  expect(stale.status).toBe(409);
  expect(stale.body.current).toEqual(withdraw.body);
  expect((await request("DELETE", `${path}/handoff?expectedRevision=3`)).body).toEqual({ revision: 4, handoff: null });
  expect(await read()).toMatchObject({ reviewVersion: 4, handoffState: { revision: 4, handoff: null } });
});

it("preserves old response shapes and guards Finish against intervening file and note writes", async () => {
  await request("PUT", `${path}/handoff`, handoff);
  const written = await request("PUT", `${path}/files/bulk`, { files: [file, { ...file, path: "second" }] });
  expect(written.status).toBe(200);
  const entry = await read();
  expect(entry).toMatchObject({ reviewVersion: 2, finish: null });
  expect((await request("GET", path)).body).toEqual({ repoId, prNumber: 7, files: entry.files });
  expect((await request("GET", `${path}/snapshot?path=${encodeURIComponent(file.path)}`)).body).toEqual({ baseContent: file.baseContent, headContent: file.headContent });
  const created = await request("POST", `${path}/notes`, { path: null, line: null, text: "Question", headSha: null, sourceContext: null });
  expect(created.status).toBe(201);
  const notePath = `${path}/notes/${created.body.id}`;
  expect((await request("PATCH", notePath, { state: "addressed" })).status).toBe(200);
  const finish = { expectedReviewVersion: 4, headSha, baseSha, paths: [file.path, "second"] };
  expect((await request("PUT", `${path}/finish`, finish)).status).toBe(409);
  expect((await request("PATCH", notePath, { state: "resolved" })).status).toBe(200);
  expect((await request("PUT", `${path}/finish`, finish)).status).toBe(409);
  const newer = { ...finish, expectedReviewVersion: 5 };
  expect((await request("PUT", `${path}/finish`, { ...newer, paths: [file.path, file.path] })).status).toBe(400);
  expect((await request("PUT", `${path}/finish`, { ...newer, paths: ["missing"] })).status).toBe(409);
  const saved = await request("PUT", `${path}/finish`, newer);
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ reviewVersion: 6, finish: { headSha, baseSha, handoffRevision: 1, files: [{ path: file.path, baseHash: "base", headHash: "head" }, { path: "second", baseHash: "base", headHash: "head" }] } });
  expect(await read()).toEqual(saved.body);
  await request("PUT", `${path}/handoff`, { ...handoff, expectedRevision: 1 });
  expect(await read()).toMatchObject({ handoffState: { revision: 2 }, finish: { handoffRevision: 1 } });
  expect((await request("PUT", `${path}/finish`, { ...newer, expectedReviewVersion: 7, headSha: baseSha, paths: [] })).body.finish.handoffRevision).toBeNull();
});


it("reopens the latest Finish, restores its predecessor and preserves current ticks and notes", async () => {
  const reopen = (version: number) => request("DELETE", `${path}/finish?expectedReviewVersion=${version}`);
  const finish = (version: number, head: string) => request("PUT", `${path}/finish`, { expectedReviewVersion: version, headSha: head, baseSha, paths: [file.path] });
  const empty = await read();
  expect(await reopen(0)).toMatchObject({ status: 409, body: { current: empty } });
  for (const query of ["", "?expectedReviewVersion=-1", "?expectedReviewVersion=0&expectedReviewVersion=0", "?expectedReviewVersion=0&extra=1"]) {
    expect((await request("DELETE", `${path}/finish${query}`)).status).toBe(400);
  }
  await request("PUT", `${path}/files`, file);
  const first = await finish(1, headSha);
  expect(first.status).toBe(200);
  const second = await finish(2, baseSha);
  expect(second.status).toBe(200);
  const note = await request("POST", `${path}/notes`, { path: file.path, line: null, text: "Question", headSha: null, sourceContext: null });
  const notePath = `${path}/notes/${note.body.id}`;
  await request("PATCH", notePath, { state: "addressed" });
  await request("PUT", `${path}/files`, file);
  const current = await read();
  expect(current.addressedNoteIds).toEqual([note.body.id]);
  expect(current.reviewVersion).toBe(6);
  expect(await reopen(3)).toMatchObject({ status: 409, body: { current } });
  expect(await read()).toEqual(current);
  const restored = await reopen(6);
  expect(restored.status).toBe(200);
  expect(restored.body).toEqual({ ...current, reviewVersion: 7, finish: first.body.finish });
  expect(await read()).toEqual(restored.body);
  const cleared = await reopen(7);
  expect(cleared.status).toBe(200);
  expect(cleared.body).toEqual({ ...restored.body, reviewVersion: 8, finish: null });
  expect(await reopen(8)).toMatchObject({ status: 409, body: { current: cleared.body } });
  expect(await read()).toEqual(cleared.body);
});
