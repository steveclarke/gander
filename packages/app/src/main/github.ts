import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { PrSummary } from "@gander/shared";
import { z } from "zod";
import { GithubAccountMismatchError, type GithubAccount } from "./github-viewed-queue.js";
import { windowsToolPaths } from "./windows-tools.js";

interface CredentialOptions { env: NodeJS.ProcessEnv; input?: string }
type ExecFileFn = (file: string, args: readonly string[], options?: CredentialOptions) => Promise<{ stdout: string }>;

const runCredential: ExecFileFn = (file, args, options) => new Promise((resolve, reject) => {
  const child = execFile(file, args, { windowsHide: true, timeout: 5000, env: options?.env }, (error, stdout) => {
    if (error?.killed) reject(new GithubApiError("GitHub sign-in command did not answer", true));
    else if (error) reject(new Error("Credential command failed"));
    else resolve({ stdout });
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(options?.input);
});

interface GhActor {
  node_id: string;
  login: string;
  avatar_url: string;
  type: string;
}

interface GhPr {
  user: GhActor | null;
  assignees: GhActor[];
  node_id: string;
  number: number; title: string; body: string | null; draft: boolean;
  base: { ref: string; sha: string }; head: { ref: string; sha: string };
  // Present since GitHub shipped stacked pull requests; absent on a standalone one.
  stack?: { id: number; size: number; position: number } | null;
}

export interface PullRequestDetails {
  pr: PrSummary;
  closedAs?: "merged" | "closed";
}

const PER_PAGE = 100;
const DEFAULT_API_URL = "https://api.github.com";

export const githubApiUrl = (): string => (process.env.GANDER_GITHUB_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, "");

function githubHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
}

interface GraphqlResponse {
  errors?: Array<{ message?: unknown }>;
}

export class GithubApiError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly credentialRejected = false) {
    super(message);
    this.name = "GithubApiError";
  }
}

async function githubJson<T>(response: Response): Promise<T> {
  try { return await response.json() as T; }
  catch { throw new GithubApiError("GitHub returned invalid JSON", false); }
}

export function isRetryableGithubError(error: unknown): boolean {
  return error instanceof GithubApiError && error.retryable;
}

const retryableHttpError = (status: number, detail: string): boolean =>
  status === 408 || status === 429 || status >= 500
  || (status === 403 && /rate.?limit|secondary rate|abuse/i.test(detail));

// GitHub reports its own server faults inside a 200 GraphQL response, most often as
// "Something went wrong while executing your query". They clear on retry like a 5xx.
const credentialRejected = (status: number, detail: string): boolean =>
  [401, 403, 404].includes(status) && !retryableHttpError(status, detail);

const retryableGraphqlError = (detail: string): boolean =>
  /something went wrong|internal|timeout|timed out|temporar|rate.?limit|try again/i.test(detail);

async function graphql<T>(query: string, variables: Record<string, unknown>, token: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(`${githubApiUrl()}/graphql`, {
      method: "POST",
      signal,
      headers: { ...githubHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
  } catch (error) {
    throw new GithubApiError(`Could not reach GitHub: ${(error as Error).message.split(token).join("[redacted]")}`, true);
  }
  if (!res.ok) {
    const detail = (await res.text()).split(token).join("[redacted]");
    throw new GithubApiError(`GitHub API ${res.status}: ${detail}`, retryableHttpError(res.status, detail), credentialRejected(res.status, detail));
  }
  const body = await githubJson<GraphqlResponse & { data?: T }>(res);
  if (body.errors?.length) {
    const detail = body.errors.map((error) => typeof error.message === "string" ? error.message.split(token).join("[redacted]") : "Unknown GraphQL error").join("; ");
    throw new GithubApiError(`GitHub GraphQL: ${detail}`, retryableGraphqlError(detail), !retryableGraphqlError(detail) && /forbidden|resource not accessible|bad credentials|could not resolve|not authorized/i.test(detail));
  }
  return body.data as T;
}

export async function getGithubAccount(token: string, fetchImpl: typeof fetch = fetch): Promise<GithubAccount> {
  let res: Response;
  try {
    res = await fetchImpl(`${githubApiUrl()}/user`, { headers: githubHeaders(token) });
  } catch (error) {
    throw new GithubApiError(`Could not reach GitHub: ${(error as Error).message.split(token).join("[redacted]")}`, true);
  }
  if (!res.ok) {
    const detail = (await res.text()).split(token).join("[redacted]");
    throw new GithubApiError(`GitHub API ${res.status}: ${detail}`, retryableHttpError(res.status, detail), credentialRejected(res.status, detail));
  }
  const body = await githubJson<{ login?: unknown }>(res);
  if (typeof body.login !== "string" || body.login === "") {
    throw new GithubApiError("GitHub's user response did not contain a login", false);
  }
  return { apiUrl: githubApiUrl(), login: body.login };
}

/** Mirror one Gander checkoff to the authenticated reviewer's GitHub Viewed state. */
export async function setFileViewed(
  pullRequestId: string,
  path: string,
  viewed: boolean,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const mutation = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  const input = viewed ? "MarkFileAsViewedInput" : "UnmarkFileAsViewedInput";
  await graphql(
    `mutation MirrorFileViewed($input: ${input}!) { ${mutation}(input: $input) { clientMutationId } }`,
    { input: { pullRequestId, path } },
    token,
    fetchImpl,
  );
}

/** Whether a pull request is still open. A deleted one counts as closed: it cannot take marks either. */
export async function isPullRequestOpen(pullRequestId: string, token: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const data = await graphql<{ node: { state?: unknown } | null }>(
    "query PullRequestState($id: ID!) { node(id: $id) { ... on PullRequest { state } } }",
    { id: pullRequestId },
    token,
    fetchImpl,
  );
  return data.node?.state === "OPEN";
}

const ownerNamesResponse = z.object({
  nodes: z.array(z.object({ name: z.string().nullish() }).nullable()),
});
const OWNER_LOOKUP_LIMIT = 100;
const OWNER_LOOKUP_COOLDOWN_MS = 3 * 60_000;

interface OwnerNameCache {
  names: Map<string, string | null>;
  pending?: Promise<void>;
  retryAfter: number;
}

// Keep profiles and backoff scoped to the API and credential that can see them.
const ownerNameCaches = new Map<string, OwnerNameCache>();

async function fetchOwnerNames(
  ids: string[], cache: OwnerNameCache, repoId: string, token: string, fetchImpl: typeof fetch,
): Promise<void> {
  const signal = AbortSignal.timeout(5_000);
  try {
    for (let start = 0; start < ids.length; start += OWNER_LOOKUP_LIMIT) {
      const batch = ids.slice(start, start + OWNER_LOOKUP_LIMIT);
      const data = await graphql<unknown>(
        "query PullRequestOwnerNames($ids: [ID!]!) { nodes(ids: $ids) { ... on User { name } } }",
        { ids: batch },
        token, fetchImpl, signal,
      );
      const { nodes } = ownerNamesResponse.parse(data);
      if (nodes.length !== batch.length) throw new Error("GitHub returned an incomplete owner name response");
      // GitHub returns a node or null for each requested ID, in request order.
      batch.forEach((id, index) => cache.names.set(id, nodes[index]?.name?.trim() || null));
    }
  } catch (error) {
    cache.retryAfter = Date.now() + OWNER_LOOKUP_COOLDOWN_MS;
    console.warn(`Could not look up GitHub owner names for ${repoId}. Showing logins where names are unavailable.`, error);
  }
}

async function lookupOwnerNames(
  owners: (GhActor | null)[], repoId: string, apiUrl: string, token: string, fetchImpl: typeof fetch,
): Promise<OwnerNameCache["names"]> {
  const key = `${apiUrl}|${createHash("sha256").update(token).digest("hex")}`;
  const cache: OwnerNameCache = ownerNameCaches.get(key) ?? { names: new Map(), retryAfter: 0 };
  ownerNameCaches.set(key, cache);
  const ids = [...new Set(owners.flatMap((owner) => owner?.type === "User" && owner.node_id ? [owner.node_id] : []))];
  for (;;) {
    const missing = ids.filter((id) => !cache.names.has(id));
    if (missing.length === 0 || Date.now() < cache.retryAfter) return cache.names;
    cache.pending ??= fetchOwnerNames(missing, cache, repoId, token, fetchImpl).finally(() => {
      cache.pending = undefined;
    });
    await cache.pending;
  }
}

export async function listOpenPrs(repoId: string, token: string, fetchImpl: typeof fetch = fetch): Promise<PrSummary[]> {
  const headers = githubHeaders(token);
  const apiUrl = githubApiUrl();
  const all: GhPr[] = [];
  let page = 1;
  for (;;) {
    const res = await fetchImpl(`${apiUrl}/repos/${repoId}/pulls?state=open&per_page=${PER_PAGE}&page=${page}`, { headers });
    if (!res.ok) {
      const detail = (await res.text()).split(token).join("[redacted]");
      throw new GithubApiError(`GitHub API ${res.status} for ${repoId}: ${detail}`, retryableHttpError(res.status, detail), credentialRejected(res.status, detail));
    }
    const prs = await githubJson<GhPr[]>(res);
    all.push(...prs);
    if (prs.length < PER_PAGE) break;
    page += 1;
  }
  const owners = all.map((pr) => pr.assignees?.[0] ?? pr.user ?? null);
  const names = await lookupOwnerNames(owners, repoId, apiUrl, token, fetchImpl);
  return all.map((p, index) => {
    const owner = owners[index];
    return {
      githubId: p.node_id, number: p.number, title: p.title, body: p.body ?? "", draft: p.draft,
      baseRef: p.base.ref, baseSha: p.base.sha, headRef: p.head.ref, headSha: p.head.sha,
      stack: p.stack ?? null,
      owner: owner ? {
        name: names.get(owner.node_id) ?? owner.login,
        login: owner.login,
        avatarUrl: owner.avatar_url || null,
        isBot: owner.type === "Bot" || owner.login.endsWith("[bot]"),
      } : null,
    };
  });

}

export async function getPullRequest(repoId: string, number: number, token: string, fetchImpl: typeof fetch = fetch): Promise<PullRequestDetails> {
  const res = await fetchImpl(`${githubApiUrl()}/repos/${repoId}/pulls/${number}`, { headers: githubHeaders(token) });
  if (!res.ok) {
    const detail = (await res.text()).split(token).join("[redacted]");
    throw new GithubApiError(`GitHub API ${res.status} for ${repoId}#${number}: ${detail}`, retryableHttpError(res.status, detail), credentialRejected(res.status, detail));
  }
  const body = await githubJson<GhPr & { state: "open" | "closed"; merged: boolean }>(res);
  const { node_id, title, draft, base, head, stack } = body;
  const actor = body.assignees?.[0] ?? body.user;
  const pr: PrSummary = {
    githubId: node_id, number, title, body: body.body ?? "", draft,
    baseRef: base.ref, baseSha: base.sha, headRef: head.ref, headSha: head.sha, stack: stack ?? null,
    owner: actor ? {
      name: actor.login,
      login: actor.login,
      avatarUrl: actor.avatar_url || null,
      isBot: actor.type === "Bot" || actor.login.endsWith("[bot]"),
    } : null,
  };
  return body.state === "closed" ? { pr, closedAs: body.merged ? "merged" : "closed" } : { pr };
}

// A desktop launch may lack the user's package-manager directories. Keep the
// version-manager shim ahead of package-manager binaries, including for Git helpers.
const SHIM_DIR = join(homedir(), ".local", "share", "mise", "shims");
const TOOL_DIRS = [SHIM_DIR, "/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"];
const GH_PATHS = ["gh", ...TOOL_DIRS.map((dir) => join(dir, "gh"))];

export async function pullRequestRepository(id: string, token: string): Promise<string | null> {
  const data = await graphql<{ node: { repository?: { nameWithOwner: string } } | null }>(
    "query PullRequestRepository($id: ID!) { node(id: $id) { ... on PullRequest { repository { nameWithOwner } } } }",
    { id }, token, fetch,
  );
  return data.node?.repository?.nameWithOwner ?? null;
}

/** Whether a token GitHub will accept, and who it belongs to — for the settings pane. */
export async function checkGithubToken(token: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; login: string } | { ok: false; reason: string }> {
  const apiUrl = githubApiUrl();
  let res: Response;
  try {
    res = await fetchImpl(`${apiUrl}/user`, {
      headers: { Authorization: `Bearer ${token.trim()}`, Accept: "application/vnd.github+json" },
    });
  } catch (err) {
    return { ok: false, reason: `Could not reach GitHub: ${(err as Error).message.split(token.trim()).join("[redacted]")}` };
  }
  if (res.status === 401) return { ok: false, reason: "GitHub rejected that token." };
  if (!res.ok) return { ok: false, reason: `GitHub answered ${res.status}` };
  const body = await githubJson<{ login?: unknown }>(res);
  return { ok: true, login: typeof body.login === "string" ? body.login : "an account" };
}

type CredentialSource = "environment" | "settings" | "git" | `gh:${string}`;
interface ResolvedCredential { token: string; source: CredentialSource }

export async function resolveGithubToken(
  repoId: string,
  configToken?: string,
  execute: ExecFileFn = runCredential,
  accepts: (token: string) => Promise<boolean> = async () => true,
  preferred?: CredentialSource,
): Promise<ResolvedCredential> {
  const tried = new Set<string>();
  let timedOut = false;
  async function tryToken(token: string): Promise<boolean> {
    if (tried.has(token)) return false;
    tried.add(token);
    return accepts(token);
  }
  const explicit = process.env.GANDER_GITHUB_TOKEN;
  const message = `No GitHub token with access to ${repoId}. Configure Git credentials, add a token in Settings → Connection, or sign in with gh auth login.`;
  if (explicit) {
    if (await tryToken(explicit)) return { token: explicit, source: "environment" };
    throw new Error(message);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "", GH_PROMPT_DISABLED: "1", GH_REPO: repoId };
  // Git credential helpers run child commands in this same environment.
  if (process.platform !== "win32") {
    const path = (env.PATH ?? "").split(delimiter).filter(Boolean);
    const systemOnly = path.every((dir) => ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].includes(dir));
    env.PATH = (systemOnly ? [...TOOL_DIRS, ...path] : [...path, ...TOOL_DIRS]).join(delimiter);
  }
  const sources: Array<{ source: CredentialSource; read: () => Promise<string | undefined> }> = [];
  if (configToken) sources.push({ source: "settings", read: async () => configToken });
  const git = process.platform === "win32" ? windowsToolPaths("git")[0] : "git";
  if (git) sources.push({
    source: "git",
    read: async () => {
      const { stdout } = await execute(git, ["-c", "credential.interactive=false", "-c", "core.askPass=", "credential", "fill"], {
        env, input: `protocol=https\nhost=github.com\npath=${repoId}.git\n\n`,
      });
      return stdout.split(/\r?\n/).find((line) => line.startsWith("password="))?.slice(9);
    },
  });
  const ghPaths = process.platform === "win32" ? windowsToolPaths("gh", env) : GH_PATHS;
  for (const gh of ghPaths) sources.push({
    source: `gh:${gh}`,
    read: async () => (await execute(gh, ["auth", "token"], { env })).stdout.trim(),
  });
  // A successful source is an ordering hint, not a remembered credential. Git and
  // gh sign-ins can change without restarting Gander, so read the source again.
  const preferredIndex = sources.findIndex(({ source }) => source === preferred);
  if (preferredIndex > 0) sources.unshift(sources.splice(preferredIndex, 1)[0]!);
  for (const { source, read } of sources) {
    let token: string | undefined;
    try { token = await read(); }
    catch (error) { timedOut ||= isRetryableGithubError(error); }
    if (token && await tryToken(token)) return { token, source };
  }
  if (timedOut) throw new GithubApiError(`GitHub sign-in did not answer for ${repoId}. Retry when the credential helper is available.`, true);
  throw new Error(message);
}

/** Prefer the last successful source for a repository and account, without retaining its token. */
export function createGithubTokenResolver(execute: ExecFileFn = runCredential) {
  const preferred = new Map<string, { configHash?: string; source: CredentialSource }>();
  return {
    clear: () => preferred.clear(),
    async run<T>(repoId: string, configToken: string | undefined, operation: (token: string) => Promise<T>, account?: GithubAccount): Promise<T> {
      const key = JSON.stringify([repoId, account?.apiUrl, account?.login]);
      const previous = preferred.get(key);
      const configHash = configToken ? createHash("sha256").update(configToken).digest("hex") : undefined;
      let result: T;
      let rejection: GithubApiError | undefined;
      let mismatch: GithubAccountMismatchError | undefined;
      try {
        const { source } = await resolveGithubToken(repoId, configToken, execute, async (candidate) => {
          try {
            result = await operation(candidate);
            return true;
          } catch (error) {
            if (error instanceof GithubAccountMismatchError) mismatch = error;
            else if (error instanceof GithubApiError && error.credentialRejected) rejection = error;
            else throw error;
            if (preferred.get(key) === previous) preferred.delete(key);
            return false;
          }
        }, previous?.configHash === configHash ? previous?.source : undefined);
        preferred.set(key, { configHash, source });
      } catch (error) {
        if (preferred.get(key) === previous) preferred.delete(key);
        if (mismatch && !(error instanceof GithubApiError) && !rejection) throw mismatch;
        if (rejection && !(error instanceof GithubApiError)) {
          throw new Error(`${(error as Error).message} ${rejection.message}`);
        }
        throw error;
      }
      return result!;
    },
  };
}
