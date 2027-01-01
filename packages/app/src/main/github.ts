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

interface RestInboxPage { etag: string; prs: GhPr[] }
interface RestInboxBudget { remaining: number; resetAt: number; retryAt: number; pages: Map<string, RestInboxPage> }
const restInboxBudgets = new Map<string, RestInboxBudget>();

function restInboxBudget(apiUrl: string, token: string): RestInboxBudget {
  const key = `${apiUrl}|${createHash("sha256").update(token).digest("hex")}`;
  const state = restInboxBudgets.get(key) ?? { remaining: Infinity, resetAt: 0, retryAt: 0, pages: new Map() };
  restInboxBudgets.set(key, state);
  return state;
}

export async function listOpenPrs(repoId: string, token: string, fetchImpl: typeof fetch = fetch, conditional = false): Promise<PrSummary[]> {
  const headers = githubHeaders(token);
  const apiUrl = githubApiUrl();
  const budget = conditional ? restInboxBudget(apiUrl, token) : null;
  const all: GhPr[] = [];
  let page = 1;
  for (;;) {
    const url = `${apiUrl}/repos/${repoId}/pulls?state=open&per_page=${PER_PAGE}&page=${page}`;
    const previous = budget?.pages.get(url);
    if (budget && (Date.now() < budget.retryAt || budget.remaining < 1 && Date.now() < budget.resetAt)) {
      throw new Error("GitHub REST rate limit: try again after the server reset.");
    }
    const res = await fetchImpl(url, {
      headers: previous ? { ...headers, "If-None-Match": previous.etag } : headers,
      ...(conditional ? { signal: AbortSignal.timeout(15_000) } : {}),
    });
    if (budget) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      const reset = res.headers.get("x-ratelimit-reset");
      if (remaining !== null) budget.remaining = Number(remaining);
      if (reset !== null) budget.resetAt = Number(reset) * 1000;
      const retryAfter = res.headers.get("retry-after");
      if (retryAfter !== null) budget.retryAt = /^\d+$/.test(retryAfter)
        ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
    }
    let prs: GhPr[];
    if (res.status === 304 && previous) prs = previous.prs;
    else {
      if (!res.ok) {
        const detail = (await res.text()).split(token).join("[redacted]");
        throw new GithubApiError(`GitHub API ${res.status} for ${repoId}: ${detail}`, retryableHttpError(res.status, detail), credentialRejected(res.status, detail));
      }
      prs = await githubJson<GhPr[]>(res);
      const etag = res.headers.get("etag");
      if (etag) budget?.pages.set(url, { etag, prs });
      else budget?.pages.delete(url);
    }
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

const inboxPageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const inboxRequests = z.object({
  pageInfo: inboxPageInfo,
  nodes: z.array(z.object({ requestedReviewer: z.object({ login: z.string().optional() }).nullable() })),
});
export const InboxGithubPrSchema = z.object({
  id: z.string(), number: z.number().int(), title: z.string(),
  headRefOid: z.string(), baseRefOid: z.string(), headRefName: z.string(), baseRefName: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]), isDraft: z.boolean(), updatedAt: z.string(),
  author: z.object({ login: z.string(), __typename: z.string() }).nullable(),
  assignees: z.object({ nodes: z.array(z.object({ login: z.string(), name: z.string().nullable(), avatarUrl: z.string() })) }),
  reviewRequests: inboxRequests,
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({
    oid: z.string(), statusCheckRollup: z.object({ state: z.string() }).nullish(),
    status: z.object({ state: z.string(), contexts: z.array(z.object({ state: z.string() })) }).nullish(),
  }) })) }).default({ nodes: [] }),
});
const inboxPrPage = z.object({ pullRequests: z.object({
  pageInfo: inboxPageInfo, nodes: z.array(InboxGithubPrSchema),
}) });
const inboxRate = z.object({ cost: z.number(), remaining: z.number(), resetAt: z.string() });

export type GithubInboxPr = z.infer<typeof InboxGithubPrSchema>;
export type GithubInboxRate = z.infer<typeof inboxRate>;
export interface GithubInboxListing {
  viewer: string | null;
  repositories: Record<string, { prs: GithubInboxPr[]; observedAt: number } | { error: string; credentialRejected?: boolean }>;
  rate: GithubInboxRate | null;
}

function inboxGraphqlError(errors: Array<{ message: string }>, token: string) {
  const detail = errors.map(error => error.message.split(token).join("[redacted]")).join("\n");
  return new GithubApiError(detail, retryableGraphqlError(detail), !retryableGraphqlError(detail) && /forbidden|resource not accessible|bad credentials|could not resolve|not authorized/i.test(detail));
}

const inboxFields = `id number title headRefOid baseRefOid headRefName baseRefName state isDraft updatedAt
  author { login __typename }
  assignees(first: 1) { nodes { login name avatarUrl } }
  reviewRequests(first: 20) { pageInfo { hasNextPage endCursor } nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
`;
const inboxCommitFields = (checks: string) => checks ? `commits(last: 1) { nodes { commit { oid ${checks} } } }` : "";

interface InboxRateState {
  rate: GithubInboxRate | null;
  retryAt: number;
  failures: number;
  rollupDenied?: boolean;
  statusDenied?: boolean;
}
const inboxRateStates = new Map<string, InboxRateState>();

function inboxRateState(token: string): InboxRateState {
  const key = `${githubApiUrl()}|${createHash("sha256").update(token).digest("hex")}`;
  const state = inboxRateStates.get(key) ?? { rate: null, retryAt: 0, failures: 0 };
  inboxRateStates.set(key, state);
  return state;
}

function requireInboxBudget(state: InboxRateState, estimatedCost: number) {
  if (Date.now() < state.retryAt) throw new Error(`GitHub retry available at ${new Date(state.retryAt).toISOString()}`);
  if (state.rate && Date.parse(state.rate.resetAt) > Date.now() && state.rate.remaining - estimatedCost < 200)
    throw new Error(`GitHub rate limit reserve reached until ${state.rate.resetAt}`);
}

function recordInboxRate(state: InboxRateState, data: InboxGraphqlData | undefined) {
  const rate = inboxRate.safeParse(data?.rateLimit);
  if (rate.success) state.rate = rate.data;
}

interface InboxGraphqlData {
  viewer?: { login: string };
  rateLimit?: unknown;
  [alias: string]: unknown;
}

/** Variables preserve the exact registered repository spelling in result keys. */
export function inboxListingQuery(repoIds: readonly string[], cursor: string | null = null, checks = "statusCheckRollup { state }") {
  const variables: Record<string, unknown> = { cursor };
  const declarations = ["$cursor: String"];
  const selections = repoIds.map((repoId, i) => {
    const [owner, name] = repoId.split("/");
    variables[`owner${i}`] = owner;
    variables[`name${i}`] = name;
    declarations.push(`$owner${i}: String!, $name${i}: String!`);
    return `r${i}: repository(owner: $owner${i}, name: $name${i}) {
      pullRequests(first: 100, states: OPEN, after: $cursor) {
        totalCount pageInfo { hasNextPage endCursor } nodes { ${inboxFields} ${inboxCommitFields(checks)} }
      }
    }`;
  });
  return { query: `query InboxListing(${declarations.join(", ")}) {
    viewer { login } ${selections.join("\n")} rateLimit { cost remaining resetAt }
  }`, variables };
}

async function inboxGraphql(query: string, variables: Record<string, unknown>, token: string, fetchImpl: typeof fetch) {
  const res = await fetchImpl(`${githubApiUrl()}/graphql`, {
    method: "POST", headers: { ...githubHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const detail = (await res.text()).split(token).join("[redacted]");
    const state = inboxRateState(token);
    if (res.status === 403 || res.status === 429) {
      const retryAfter = res.headers.get("retry-after");
      const reset = res.headers.get("x-ratelimit-reset");
      const retryTime = retryAfter === null ? 0 : /^\d+$/.test(retryAfter)
        ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
      const resetTime = res.headers.get("x-ratelimit-remaining") === "0" && reset ? Number(reset) * 1000 : 0;
      state.retryAt = Math.max(state.retryAt, retryTime || 0, resetTime || 0);
    }
    throw new GithubApiError(`GitHub API ${res.status}: ${detail}`, retryableHttpError(res.status, detail), credentialRejected(res.status, detail));
  }
  return await res.json() as { data?: InboxGraphqlData; errors?: Array<{ message: string; path?: string[] }> };
}

// Fine-grained credentials can reject the aggregate checks field. Keep that
// capability decision scoped to the credential, while continuing to read PRs.
async function inboxRequest(token: string, fetchImpl: typeof fetch, build: (checks: string) => { query: string; variables: Record<string, unknown> }) {
  const state = inboxRateState(token);
  let mode = state.rollupDenied ? state.statusDenied ? "none" : "status" : "rollup";
  for (;;) {
    const checks = mode === "rollup" ? "statusCheckRollup { state }" : mode === "status" ? "status { state contexts { state } }" : "";
    const { query, variables } = build(checks);
    const response = await inboxGraphql(query, variables, token, fetchImpl);
    if (mode === "none") return response;
    const field = mode === "rollup" ? "statusCheckRollup" : "status";
    const checkErrors = response.errors?.filter(error => error.path?.includes(field) || error.path?.includes("commits") || error.message.includes(field));
    if (!checkErrors?.length) return response;
    const denied = checkErrors.some(error => /forbidden|accessible|permission|not authorized|doesn't exist/i.test(error.message));
    if (mode === "rollup") {
      if (denied) state.rollupDenied = true;
      mode = state.statusDenied ? "none" : "status";
    } else {
      if (denied) state.statusDenied = true;
      mode = "none";
    }
  }
}

const workflowRunSchema = z.object({
  workflow_id: z.number(), event: z.string(), run_number: z.number(), run_attempt: z.number(),
  status: z.string(), conclusion: z.string().nullable(),
});
type WorkflowRun = z.infer<typeof workflowRunSchema>;

interface CheckCache { statusesDenied?: boolean; actionsDenied?: boolean; green: Set<string>; pending: Map<string, Promise<string | null>> }
const fallbackCheckCaches = new Map<string, CheckCache>();
let activeCheckReads = 0;
const checkWaiters: Array<() => void> = [];
async function checkRead<T>(operation: () => Promise<T>): Promise<T> {
  if (activeCheckReads >= 4) await new Promise<void>(resolve => checkWaiters.push(resolve));
  else activeCheckReads++;
  try { return await operation(); }
  finally {
    const next = checkWaiters.shift();
    if (next) next();
    else activeCheckReads--;
  }
}

function combinedChecks(states: string[]): string | null {
  if (states.some(state => ["ERROR", "FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(state))) return "FAILURE";
  if (states.some(state => ["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"].includes(state))) return "PENDING";
  if (states.length && states.every(state => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(state))) return "SUCCESS";
  return null;
}

function fallbackCheckCache(repoId: string, token: string): CheckCache {
  const key = JSON.stringify([githubApiUrl(), createHash("sha256").update(token).digest("hex"), repoId]);
  const cache = fallbackCheckCaches.get(key) ?? { green: new Set<string>(), pending: new Map<string, Promise<string | null>>() };
  fallbackCheckCaches.set(key, cache);
  return cache;
}

export async function enrichInboxChecks(repoId: string, prs: GithubInboxPr[], token: string, fetchImpl: typeof fetch = fetch, force = false) {
  if (!inboxRateState(token).rollupDenied) return [];
  const cache = fallbackCheckCache(repoId, token);
  async function read<T>(path: string, permission: "statusesDenied" | "actionsDenied", schema: z.ZodType<T>): Promise<T | undefined> {
    if (cache[permission]) return undefined;
    try {
      return await checkRead(async () => {
        if (cache[permission]) return undefined;
        const response = await fetchImpl(`${githubApiUrl()}/repos/${repoId}/${path}`, { headers: githubHeaders(token), signal: AbortSignal.timeout(15_000) });
        if (!response.ok) {
          const detail = await response.text();
          if (response.status === 403 && !retryableHttpError(response.status, detail)) cache[permission] = true;
          return undefined;
        }
        const parsed = schema.safeParse(await response.json());
        return parsed.success ? parsed.data : undefined;
      });
    } catch { return undefined; }
  }
  async function readHead(pr: GithubInboxPr): Promise<string | null> {
    const oid = pr.headRefOid;
    const commit = pr.commits.nodes.find(node => node.commit.oid === oid)?.commit;
    if (commit?.status?.contexts.length && commit.status.state.toUpperCase() !== "SUCCESS") cache.green.delete(oid);
    if (!force && cache.green.has(oid)) return "SUCCESS";
    cache.green.delete(oid);
    const sha = encodeURIComponent(oid);
    const status = commit?.status === undefined ? await read(`commits/${sha}/status`, "statusesDenied", z.object({ state: z.string(), total_count: z.number() })) : commit.status;
    const states: string[] = [];
    if (status && ("total_count" in status ? status.total_count > 0 : status.contexts.length > 0)) states.push(status.state.toUpperCase());
    let actionsComplete = true;
    const latest = new Map<string, WorkflowRun>();
    for (let page = 1; ; page++) {
      const runs = await read(`actions/runs?head_sha=${sha}&per_page=100&page=${page}`, "actionsDenied", z.object({ workflow_runs: z.array(workflowRunSchema) }));
      if (!runs) { actionsComplete = !!cache.actionsDenied; break; }
      for (const run of runs.workflow_runs) {
        const key = JSON.stringify([run.workflow_id, run.event]);
        const previous = latest.get(key);
        if (!previous || run.run_number > previous.run_number || run.run_number === previous.run_number && run.run_attempt > previous.run_attempt) latest.set(key, run);
      }
      if (runs.workflow_runs.length < 100) break;
    }
    states.push(...[...latest.values()].map(run => run.status === "completed" ? (run.conclusion ?? "unknown").toUpperCase() : "PENDING"));
    const result = combinedChecks(states);
    if (result === "SUCCESS" && actionsComplete && (status !== undefined || cache.statusesDenied)) {
      cache.green.add(oid);
      if (cache.green.size > 200) cache.green.delete(cache.green.values().next().value!);
    }
    return result;
  }
  async function enrich(pr: GithubInboxPr) {
    const oid = pr.headRefOid;
    const previous = cache.pending.get(oid);
    if (previous && !force) return { prNumber: pr.number, headSha: oid, checks: await previous };
    // A forced read must observe GitHub after an existing read, not reuse its result.
    const pending = previous ? previous.then(() => readHead(pr), () => readHead(pr)) : readHead(pr);
    cache.pending.set(oid, pending);
    try { return { prNumber: pr.number, headSha: oid, checks: await pending }; }
    finally { if (cache.pending.get(oid) === pending) cache.pending.delete(oid); }
  }
  // Probe each permission before queueing the remaining heads, so a refusal is
  // only asked once. All repositories share the four-request concurrency limit.
  const first = prs[0] ? [await enrich(prs[0])] : [];
  return first.concat(await Promise.all(prs.slice(1).map(enrich)));
}

export async function listInboxPrs(repoIds: readonly string[], token: string, fetchImpl: typeof fetch = fetch, force = false): Promise<GithubInboxListing> {
  const state = inboxRateState(token);
  const listing: GithubInboxListing = { viewer: null, repositories: {}, rate: state.rate };
  function recordRate(data: InboxGraphqlData | undefined) {
    const rate = inboxRate.safeParse(data?.rateLimit);
    if (rate.success) { listing.rate = rate.data; state.rate = rate.data; }
    listing.viewer = data?.viewer?.login ?? listing.viewer;
  }
  function requireBudget(cost = 1) { requireInboxBudget(state, cost); }
  async function requestPage(ids: readonly string[], cursor: string | null = null) {
    requireBudget(ids.length * 3);
    const response = await inboxRequest(token, fetchImpl, checks => inboxListingQuery(ids, cursor, checks));
    recordRate(response.data);
    state.failures = 0;
    return response;
  }
  function readPage(response: Awaited<ReturnType<typeof requestPage>>, alias: string) {
    const errors = response.errors?.filter(e => !e.path || e.path[0] === alias);
    if (errors?.length) throw inboxGraphqlError(errors, token);
    return inboxPrPage.parse(response.data?.[alias]).pullRequests;
  }
  async function completeRequests(pr: GithubInboxPr) {
    while (pr.reviewRequests.pageInfo.hasNextPage) {
      requireBudget();
      const response = await inboxGraphql(`query InboxReviewRequests($id: ID!, $cursor: String) {
        node(id: $id) { ... on PullRequest { reviewRequests(first: 20, after: $cursor) {
          pageInfo { hasNextPage endCursor } nodes { requestedReviewer { ... on User { login } ... on Team { slug } } }
        } } } rateLimit { cost remaining resetAt }
      }`, { id: pr.id, cursor: pr.reviewRequests.pageInfo.endCursor }, token, fetchImpl);
      recordRate(response.data);
      if (response.errors?.length) throw inboxGraphqlError(response.errors, token);
      const page = z.object({ reviewRequests: inboxRequests }).parse(response.data?.node).reviewRequests;
      pr.reviewRequests.nodes.push(...page.nodes);
      pr.reviewRequests.pageInfo = page.pageInfo;
    }
  }
  for (let start = 0; start < repoIds.length; start += 12) {
    const batch = repoIds.slice(start, start + 12);
    try {
      const response = await requestPage(batch);
      for (const [index, repoId] of batch.entries()) {
        try {
          let page = readPage(response, `r${index}`);
          const prs = new Map(page.nodes.map(pr => [pr.id, pr]));
          while (page.pageInfo.hasNextPage) {
            page = readPage(await requestPage([repoId], page.pageInfo.endCursor), "r0");
            for (const pr of page.nodes) prs.set(pr.id, pr);
          }
          for (const pr of prs.values()) await completeRequests(pr);
          if (state.rollupDenied && !force) {
            const cache = fallbackCheckCache(repoId, token);
            for (const pr of prs.values()) {
              const commit = pr.commits.nodes.find(node => node.commit.oid === pr.headRefOid)?.commit;
              if (commit?.status?.contexts.length && commit.status.state.toUpperCase() !== "SUCCESS") cache.green.delete(pr.headRefOid);
              if (cache.green.has(pr.headRefOid)) pr.commits.nodes = [{ commit: { ...pr.commits.nodes[0]?.commit, oid: pr.headRefOid, statusCheckRollup: { state: "SUCCESS" } } }];
            }
          }
          listing.repositories[repoId] = { prs: [...prs.values()], observedAt: Date.now() };
        } catch (error) {
          listing.repositories[repoId] = { error: String(error), credentialRejected: error instanceof GithubApiError && error.credentialRejected };
        }
      }
    } catch (error) {
      if (isRetryableGithubError(error) || error instanceof TypeError) {
        state.failures++;
        const delay = Math.min(300_000, 5_000 * 2 ** Math.min(state.failures, 6));
        state.retryAt = Math.max(state.retryAt, Date.now() + Math.min(300_000, delay * (0.8 + Math.random() * 0.4)));
      }
      for (const repoId of batch) listing.repositories[repoId] = { error: String(error), credentialRejected: error instanceof GithubApiError && error.credentialRejected };
    }
  }
  return listing;
}

export async function getInboxPr(repoId: string, number: number, token: string, fetchImpl: typeof fetch = fetch): Promise<{ viewer: string; pr: GithubInboxPr }> {
  const [owner, name] = repoId.split("/");
  const rateState = inboxRateState(token);
  requireInboxBudget(rateState, 1);
  const response = await inboxRequest(token, fetchImpl, checks => ({ query: `query InboxCandidate($owner: String!, $name: String!, $number: Int!) {
    viewer { login }
    repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${inboxFields} ${inboxCommitFields(checks)} } }
    rateLimit { cost remaining resetAt }
  }`, variables: { owner, name, number } }));
  recordInboxRate(rateState, response.data);
  if (response.errors?.length) throw inboxGraphqlError(response.errors, token);
  const parsed = z.object({ viewer: z.object({ login: z.string() }), repository: z.object({ pullRequest: InboxGithubPrSchema }) }).parse(response.data);
  const pr = parsed.repository.pullRequest;
  while (pr.reviewRequests.pageInfo.hasNextPage) {
    requireInboxBudget(rateState, 1);
    const response = await inboxGraphql(`query InboxReviewRequests($id: ID!, $cursor: String) {
      node(id: $id) { ... on PullRequest { reviewRequests(first: 20, after: $cursor) {
        pageInfo { hasNextPage endCursor } nodes { requestedReviewer { ... on User { login } ... on Team { slug } } }
      } } } rateLimit { cost remaining resetAt }
    }`, { id: pr.id, cursor: pr.reviewRequests.pageInfo.endCursor }, token, fetchImpl);
    recordInboxRate(rateState, response.data);
    if (response.errors?.length) throw inboxGraphqlError(response.errors, token);
    const page = z.object({ reviewRequests: inboxRequests }).parse(response.data?.node).reviewRequests;
    pr.reviewRequests.nodes.push(...page.nodes);
    pr.reviewRequests.pageInfo = page.pageInfo;
  }
  return { viewer: parsed.viewer.login, pr };
}

export type InboxCredential = <T>(repoId: string, operation: (token: string) => Promise<T>) => Promise<T>;
export type InboxRepositoryListing = { prs: GithubInboxPr[]; observedAt: number; viewer: string; token: string } | { error: string };

export async function listInboxByCredential(repoIds: readonly string[], withToken: InboxCredential, force = false): Promise<Record<string, InboxRepositoryListing>> {
  type Request = { repoId: string; resolve: (source: InboxRepositoryListing) => void; reject: (error: unknown) => void };
  const groups = new Map<string, Request[]>();
  let unresolved = repoIds.length;
  let waiting = 0;
  function flush() {
    if (waiting !== unresolved || !waiting) return;
    const batch = [...groups];
    groups.clear();
    waiting = 0;
    for (const [token, requests] of batch) {
      void listInboxPrs(requests.map(request => request.repoId), token, fetch, force).then(listing => {
        for (const request of requests) {
          const source = listing.repositories[request.repoId];
          if (source && "prs" in source && listing.viewer) {
            request.resolve({ ...source, viewer: listing.viewer, token });
          } else {
            const message = source && "error" in source ? source.error : "Missing GitHub response";
            request.reject(new GithubApiError(message, false, !!(source && "error" in source && source.credentialRejected)));
          }
        }
      }, error => requests.forEach(request => request.reject(error)));
    }
  }
  const results = await Promise.all(repoIds.map(async repoId => {
    let result: InboxRepositoryListing;
    try {
      result = await withToken(repoId, token => new Promise<InboxRepositoryListing>((resolve, reject) => {
        const requests = groups.get(token) ?? [];
        requests.push({ repoId, resolve, reject });
        groups.set(token, requests);
        waiting++;
        flush();
      }));
    } catch (error) { result = { error: String(error) }; }
    finally { unresolved--; flush(); }
    return [repoId, result] as const;
  }));
  return Object.fromEntries(results);
}
