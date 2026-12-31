import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../../../service/src/server.js";
import { openStorage } from "../../../service/src/storage.js";
import { DEFAULT_APP_SETTINGS } from "../settings.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const command = join(root, "bin/gander-handoff");
const head = "a".repeat(40);
const repoId = "Example/Project";
const target = ["--repo", "example/project", "--pr", "7"];
let dir: string;
let storage: ReturnType<typeof openStorage>;
let server: ReturnType<typeof buildServer>;
let url: string;
let configPath: string;
let env: NodeJS.ProcessEnv;
let delayWrite: "confirm" | "conflict" | null;

describe.skipIf(process.platform === "win32")("POSIX headless command", () => {

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gander-handoff-cli-"));
  storage = openStorage(join(dir, "review.db"));
  server = buildServer({ storage, token: "test-token", version: "0.11.3" });
  delayWrite = null;
  server.addHook("onSend", async (req, _reply, payload) => {
    if (delayWrite && req.method === "PUT" && req.url.endsWith("/handoff")) {
      if (delayWrite === "conflict") storage.withdrawHandoff(repoId, 7, 1);
      await new Promise(resolve => setTimeout(resolve, 5500));
    }
    return payload;
  });
  url = await server.listen({ host: "127.0.0.1", port: 0 });
  configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ settings: DEFAULT_APP_SETTINGS, servers: [{ id: "test", name: "Fixture server", url, token: "test-token" }], repos: [{ repoId, url: "https://github.com/example/project", localPath: dir, serverId: "test" }] }));
  writeFileSync(join(dir, ".env"), "GANDER_SERVICE_URL=http://127.0.0.1:1\nGANDER_TOKEN=wrong\n");
  // GitHub is a subprocess boundary. The service and SQLite are real.
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env node
console.log(JSON.stringify({state: 'OPEN', isDraft: false, headRefOid: '${head}'}));
`, { mode: 0o755 });
  env = { ...process.env, GANDER_CONFIG: configPath, PATH: `${dir}:${process.env.PATH}`, GANDER_GITHUB_TOKEN: "fixture-token" };
  delete env.GANDER_SERVICE_URL;
  delete env.GANDER_TOKEN;
});
afterEach(async () => { await server.close(); storage.close(); });

async function run(args: string[]) {
  try {
    const result = await promisify(execFile)(command, args, { cwd: dir, env });
    return { code: 0, ...result };
  } catch (error) {
    return error as { code: number; stdout: string; stderr: string };
  }
}
const read = () => storage.getInbox({ repositories: [{ repoId, prNumbers: [7] }] }).entries[0]!;

it("uses remembered config and exact head from source, then shows and withdraws", async () => {
  const before = readFileSync(configPath, "utf8");
  const put = await run([...target, "--head", head, "--by", " Builder "]);
  expect(put.code, put.stderr).toBe(0);
  expect(put.stdout).toContain(`Fixture server (${url})`);
  expect(put.stdout).toContain(`${repoId}#7 head ${head}, confirmed revision 1`);
  expect(read().handoffState.handoff).toMatchObject({ headSha: head, by: "Builder" });
  console.log(put.stdout.trim());
  expect((await run([...target, "--head", head, "--by", "Builder"])).code).toBe(0);
  expect(read().handoffState.revision).toBe(1);
  expect((await run([...target, "--head", "b".repeat(40), "--by", "Builder"])).code).toBe(2);
  expect((await run([...target, "--show"])).stdout).toContain("confirmed revision 1");
  const withdrawal = await run([...target, "--withdraw"]);
  expect(withdrawal.code, withdrawal.stderr).toBe(0);
  expect(withdrawal.stdout).toContain("withdrawn, revision 2");
  expect(read().handoffState).toEqual({ revision: 2, handoff: null });
  expect(readFileSync(configPath, "utf8")).toBe(before);
}, 30000);

it("requires assigned server or explicit overrides", async () => {
  const unassigned = ["--repo", "other/project", "--pr", "7", "--show"];
  expect((await run(unassigned)).code).toBe(3);
  env.GANDER_SERVICE_URL = url;
  env.GANDER_TOKEN = "test-token";
  const shown = await run(unassigned);
  expect(shown.code, shown.stderr).toBe(0);
  expect(shown.stdout).toContain(`Explicit override (${url})`);
  expect(shown.stdout).toContain("no handoff, revision 0");
}, 15000);

it.each(["confirm", "conflict"] as const)("re-reads after a real write timeout (%s)", async mode => {
  delayWrite = mode;
  const result = await run([...target, "--head", head, "--by", "Builder"]);
  expect(result.code, result.stderr).toBe(mode === "confirm" ? 0 : 4);
  expect(read().handoffState.revision).toBe(mode === "confirm" ? 1 : 2);
  if (mode === "confirm") expect(result.stdout).toContain("confirmed revision 1");
  else expect(result.stderr).toContain("uncertain or conflicting");
}, 20000);
});
