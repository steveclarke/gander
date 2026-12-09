import { connect } from "node:net";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenTarget } from "@gander/shared";
import { startOpenServer } from "./open-socket.js";
import { openEndpoint } from "./open-endpoint.mjs";
import { assertRepositoryRegistered } from "./repository-registration.js";

let dir: string;
let socketPath: string;
let stop: () => void;
let delivered: OpenTarget[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gander-sock-"));
  socketPath = openEndpoint(process.platform === "win32" ? join(dir, "Gander") : dir);
  delivered = [];
  stop = await startOpenServer({
    socketPath,
    onTarget: (target) => {
      assertRepositoryRegistered([{ repoId: "acme/atlas", url: "u", localPath: "/tmp/atlas" }], target.repoId);
      delivered.push(target);
    },
  });
});
afterEach(() => { stop(); rmSync(dir, { recursive: true, force: true }); });

/** A real client over the real socket — the same round trip bin/gander makes. */
function send(argv: string[], endpoint = socketPath): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint, () => socket.write(`${JSON.stringify({ argv })}\n`));
    let out = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { out += chunk; });
    socket.on("end", () => resolve(JSON.parse(out)));
    socket.on("error", reject);
  });
}

describe("open server", () => {
  it("derives a different Windows pipe for each profile and ignores path casing and separators", () => {
    const endpoint = openEndpoint("C:\\Users\\Reviewer\\AppData\\Roaming\\Gander", "win32");
    expect(endpoint).toMatch(/^\\\\\.\\pipe\\gander-[0-9a-f]{64}$/);
    expect(openEndpoint("c:/users/reviewer/appdata/roaming/gander", "win32")).toBe(endpoint);
    expect(openEndpoint("c:/users/another/appdata/roaming/gander", "win32")).not.toBe(endpoint);
  });

  it("delivers a repository and pull request", async () => {
    const reply = await send(["--repo", "acme/atlas", "--pr", "42"]);
    expect(reply).toEqual({ ok: true, target: { repoId: "acme/atlas", prNumber: 42 } });
    expect(delivered).toEqual([{ repoId: "acme/atlas", prNumber: 42 }]);
  });

  it("delivers a repository on its own", async () => {
    await send(["--repo", "acme/atlas"]);
    expect(delivered).toEqual([{ repoId: "acme/atlas", prNumber: null }]);
  });

  it("answers with the reason when the arguments name nothing", async () => {
    expect(await send([])).toEqual({ error: "no repository named: pass --repo owner/name" });
    expect(delivered).toEqual([]);
  });

  it("answers with the reason when the arguments are malformed", async () => {
    expect(await send(["--repo", "atlas"])).toMatchObject({ error: expect.stringContaining("owner/name") });
    expect(delivered).toEqual([]);
  });

  it("refuses a repository that has not been opened from disk", async () => {
    expect(await send(["--repo", "acme/unknown"])).toEqual({
      error: "acme/unknown is not registered. Open one of its checkout folders first.",
    });
    expect(delivered).toEqual([]);
  });

  it("answers with the reason when the request is not a request", async () => {
    const reply = await new Promise((resolve, reject) => {
      const socket = connect(socketPath, () => socket.write("not json\n"));
      let out = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => { out += chunk; });
      socket.on("end", () => resolve(JSON.parse(out)));
      socket.on("error", reject);
    });
    expect(reply).toHaveProperty("error");
    expect(delivered).toEqual([]);
  });

  it.skipIf(process.platform !== "win32").each([undefined, ""])("the Windows CLI finds its default pipe with override %j", async (override) => {
    const env: NodeJS.ProcessEnv = { ...process.env, APPDATA: dir };
    if (override === undefined) delete env.GANDER_APP_SOCKET;
    else env.GANDER_APP_SOCKET = override;
    const cli = fileURLToPath(new URL("../../../../bin/gander.mjs", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "--repo", "acme/atlas", "--pr", "42"], { env });
    expect(stdout.trim()).toBe("Opened acme/atlas#42");
    expect(delivered).toEqual([{ repoId: "acme/atlas", prNumber: 42 }]);
  });

  it.skipIf(process.platform === "win32")("takes over a socket file a crashed run left behind", async () => {
    const stale = join(dir, "stale.sock");
    writeFileSync(stale, "");
    const second = await startOpenServer({ socketPath: stale, onTarget: (t) => { delivered.push(t); } });
    try {
      await send(["--repo", "acme/atlas"], stale);
      expect(delivered).toEqual([{ repoId: "acme/atlas", prNumber: null }]);
    } finally {
      second();
    }
  });

  it("refuses to take the socket from a copy that is still running", async () => {
    await expect(startOpenServer({ socketPath, onTarget: () => {} })).rejects.toThrow(/already listening/);
    await send(["--repo", "acme/atlas"]);
    expect(delivered).toHaveLength(1);
  });
});
