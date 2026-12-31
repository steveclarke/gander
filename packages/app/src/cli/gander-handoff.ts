import { parseArgs, promisify } from "node:util";
import { execFile } from "node:child_process";
import { HandoffStateSchema, InboxResponseSchema, PutHandoffSchema, RepoIdSchema, PrNumberSchema, type HandoffState } from "@gander/shared";
import { readConfig, serverConnection } from "../main/config.js";
import { checkServiceStatus } from "../main/connection.js";
import { resolveGithubToken } from "../main/github.js";

class CommandError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}
const fail = (code: number, message: string): never => { throw new CommandError(code, message); };

async function main() {
  let args;
  try {
    args = parseArgs({ options: {
      repo: { type: "string" }, pr: { type: "string" }, head: { type: "string" }, by: { type: "string" },
      message: { type: "string" }, again: { type: "boolean" }, show: { type: "boolean" }, withdraw: { type: "boolean" },
    } }).values;
  } catch { return fail(2, "Invalid arguments"); }
  const repo = RepoIdSchema.safeParse(args.repo?.trim());
  const pr = PrNumberSchema.safeParse(Number(args.pr?.trim()));
  if (!repo.success || !pr.success || (args.show && args.withdraw)) return fail(2, "Supply --repo owner/name and --pr N, with one action");
  const readOnly = args.show || args.withdraw;
  if (readOnly && (args.head !== undefined || args.by !== undefined || args.message !== undefined || args.again)) return fail(2, "Show and withdraw take only repo and PR");
  const input = PutHandoffSchema.safeParse({ expectedRevision: 0, headSha: args.head?.trim(), by: args.by?.trim(), message: args.message?.trim() ?? null });
  if (!readOnly && !input.success) return fail(2, "Supply a full lowercase --head SHA, --by and optional --message");
  let cfg;
  try { cfg = readConfig(); } catch { return fail(3, "Unable to read Gander config; check GANDER_CONFIG and the configuration schema"); }
  const matches = cfg.repos.filter(entry => entry.repoId.toLowerCase() === repo.data.toLowerCase());
  if (matches.length > 1) return fail(3, "Ambiguous repository registration");
  const repoId = matches[0]?.repoId ?? repo.data;
  const server = cfg.servers.find(entry => entry.id === matches[0]?.serverId);
  if (!server && (!process.env.GANDER_SERVICE_URL || !process.env.GANDER_TOKEN)) return fail(3, "Repository has no assigned server");
  const { url, token } = serverConnection(server);
  const base = url.replace(/\/+$/, "");
  let parsedUrl: URL;
  try { parsedUrl = new URL(base); } catch { return fail(3, "Invalid service URL"); }
  if (!/^https?:$/.test(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) return fail(3, "Service URL must be HTTP(S), without embedded credentials, query or fragment");
  console.log(`Server: ${server?.name ?? "Explicit override"} (${base})`);
  const status = await checkServiceStatus(base);
  if (status.state === "unreachable") return fail(1, status.reason);
  if (status.state === "incompatible" || Number(status.serviceVersion.match(/^0\.11\.(\d+)/)?.[1] ?? -1) < 3) return fail(3, "Service does not support handoff contract 0.11.3");
  async function request(method: string, path: string, body?: unknown) {
    const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    if (res.status === 409) return fail(4, "Handoff revision conflict");
    if (!res.ok) return fail(1, `Service returned HTTP ${res.status} on ${method} ${path}`);
    return res.json();
  }
  async function read() {
    const result = InboxResponseSchema.parse(await request("POST", "/api/inbox", { repositories: [{ repoId, prNumbers: [pr.data] }] }));
    const entry = result.entries[0];
    if (result.entries.length !== 1 || entry?.repoId !== repoId || entry.prNumber !== pr.data) return fail(1, "Unexpected inbox response");
    return entry;
  }
  const initial = await read();
  const current = initial.handoffState;
  function print(state: HandoffState, consumed = false) {
    console.log(`${repoId}#${pr.data} ${state.handoff ? `head ${state.handoff.headSha}, confirmed revision ${state.revision}, consumed: ${consumed}` : `${state.revision === 0 ? "no handoff" : "withdrawn"}, revision ${state.revision}`}`);
  }
  if (args.show) { print(current, initial.finish?.handoffRevision === current.revision); return; }
  if (args.withdraw && current.revision === 0) return fail(4, "No handoff to withdraw");
  const desired = input.success ? input.data : null;
  if (!args.withdraw && desired) {
    let stdout = "";
    try {
      await resolveGithubToken(cfg.githubToken, undefined, repoId, async (githubToken) => {
        try {
          ({ stdout } = await promisify(execFile)("gh", ["pr", "view", String(pr.data), "-R", repoId, "--json", "state,isDraft,headRefOid"], { env: { ...process.env, GH_TOKEN: githubToken, GH_REPO: repoId, GH_PROMPT_DISABLED: "1" }, timeout: 15000 }));
          return true;
        } catch { return false; }
      });
    } catch { return fail(1, `Unable to verify pull request for ${repoId}. Configure Git credentials, a Settings token, or sign in with gh.`); }
    const remote = JSON.parse(stdout);
    if (remote.state !== "OPEN" || remote.isDraft !== false || remote.headRefOid !== desired.headSha) return fail(2, "Pull request is closed, draft, or its current head differs from --head");
    if (!args.again && current.handoff?.headSha === desired.headSha && current.handoff.by === desired.by && current.handoff.message === desired.message) {
      print(current, initial.finish?.handoffRevision === current.revision); return;
    }
  }
  const path = `/api/reviews/${encodeURIComponent(repoId)}/${pr.data}/handoff`;
  const matchesWrite = (state: HandoffState) => state.revision === current.revision + 1 && (args.withdraw ? state.handoff === null : state.handoff?.revision === state.revision && state.handoff?.headSha === desired?.headSha && state.handoff?.by === desired?.by && state.handoff?.message === desired?.message);
  let saved;
  let consumed = false;
  try {
    saved = HandoffStateSchema.parse(args.withdraw ? await request("DELETE", `${path}?expectedRevision=${current.revision}`) : await request("PUT", path, { ...desired, expectedRevision: current.revision }));
  } catch (error) {
    if (error instanceof CommandError) throw error;
    try { const observed = await read(); saved = observed.handoffState; consumed = observed.finish?.handoffRevision === saved.revision; } catch { return fail(1, "Handoff write outcome uncertain; read-back failed"); }
    if (!matchesWrite(saved)) return fail(4, "Handoff write outcome uncertain or conflicting");
  }
  if (!matchesWrite(saved)) return fail(4, "Unexpected handoff write response");
  print(saved, consumed);
}

main().catch(error => {
  console.error(error instanceof CommandError ? error.message : "Handoff failed: " + (error instanceof Error ? error.name : "unknown error"));
  process.exitCode = error instanceof CommandError ? error.code : 1;
});
