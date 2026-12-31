import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PrSummary } from "@gander/shared";
import { z } from "zod";
import type { GithubAccount } from "./github-viewed-queue.js";
import { windowsToolPaths } from "./windows-tools.js";

type ExecFileFn = (file: string, args: readonly string[]) => Promise<{ stdout: string }>;

const execFileAsync = promisify(execFile);
const runGhAuthToken: ExecFileFn = (file, args) => execFileAsync(file, args, { windowsHide: true });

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
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "GithubApiError";
  }
}

export function isRetryableGithubError(error: unknown): boolean {
  return error instanceof GithubApiError && error.retryable;
}

const retryableHttpError = (status: number, detail: string): boolean =>
  status === 408 || status === 429 || status >= 500
  || (status === 403 && /rate.?limit|secondary rate|abuse/i.test(detail));

// GitHub reports its own server faults inside a 200 GraphQL response, most often as
// "Something went wrong while executing your query". They clear on retry like a 5xx.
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
    throw new GithubApiError(`Could not reach GitHub: ${(error as Error).message}`, true);
  }
  if (!res.ok) {
    const detail = await res.text();
    throw new GithubApiError(`GitHub API ${res.status}: ${detail}`, retryableHttpError(res.status, detail));
  }
  const body = (await res.json()) as GraphqlResponse & { data?: T };
  if (body.errors?.length) {
    const detail = body.errors.map((error) => typeof error.message === "string" ? error.message : "Unknown GraphQL error").join("; ");
    throw new GithubApiError(`GitHub GraphQL: ${detail}`, retryableGraphqlError(detail));
  }
  return body.data as T;
}

export async function getGithubAccount(token: string, fetchImpl: typeof fetch = fetch): Promise<GithubAccount> {
  let res: Response;
  try {
    res = await fetchImpl(`${githubApiUrl()}/user`, { headers: githubHeaders(token) });
  } catch (error) {
    throw new GithubApiError(`Could not reach GitHub: ${(error as Error).message}`, true);
  }
  if (!res.ok) {
    const detail = await res.text();
    throw new GithubApiError(`GitHub API ${res.status}: ${detail}`, retryableHttpError(res.status, detail));
  }
  const body = (await res.json()) as { login?: unknown };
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

export async function listOpenPrs(repoId: string, token: string, fetchImpl: typeof fetch = fetch, conditional = false, includeOwnerNames = true): Promise<PrSummary[]> {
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
      if (!res.ok) throw new Error(`GitHub API ${res.status} for ${repoId}: ${await res.text()}`);
      prs = await res.json() as GhPr[];
      const etag = res.headers.get("etag");
      if (etag) budget?.pages.set(url, { etag, prs });
      else budget?.pages.delete(url);
    }
    all.push(...prs);
    if (prs.length < PER_PAGE) break;
    page += 1;
  }
  const owners = all.map((pr) => pr.assignees?.[0] ?? pr.user ?? null);
  const names = includeOwnerNames ? await lookupOwnerNames(owners, repoId, apiUrl, token, fetchImpl) : new Map<string, string>();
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
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${repoId}#${number}: ${await res.text()}`);
  const body = (await res.json()) as GhPr & { state: "open" | "closed"; merged: boolean };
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

/**
 * Where `gh` is, for an app that was not started from a shell.
 *
 * A GUI launch inherits `PATH=/usr/bin:/bin:/usr/sbin:/sbin` — none of the places a
 * package manager installs to — so looking the binary up on PATH finds nothing on a
 * machine where the reviewer's own terminal runs `gh` perfectly well.
 *
 * The mise shim comes last: a version manager's `gh` is the reviewer's chosen one, but
 * the shim re-execs through mise, so it is the slowest of these to answer and only worth
 * reaching when no package manager put a binary anywhere.
 */
const GH_PATHS = [
  "gh",
  "/opt/homebrew/bin/gh",
  "/usr/local/bin/gh",
  "/home/linuxbrew/.linuxbrew/bin/gh",
  join(homedir(), ".local", "share", "mise", "shims", "gh"),
];

/** Whether a token GitHub will accept, and who it belongs to — for the settings pane. */
export async function checkGithubToken(token: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; login: string } | { ok: false; reason: string }> {
  const apiUrl = githubApiUrl();
  let res: Response;
  try {
    res = await fetchImpl(`${apiUrl}/user`, {
      headers: { Authorization: `Bearer ${token.trim()}`, Accept: "application/vnd.github+json" },
    });
  } catch (err) {
    return { ok: false, reason: `Could not reach GitHub: ${(err as Error).message}` };
  }
  if (res.status === 401) return { ok: false, reason: "GitHub rejected that token." };
  if (!res.ok) return { ok: false, reason: `GitHub answered ${res.status}` };
  const body = (await res.json()) as { login?: unknown };
  return { ok: true, login: typeof body.login === "string" ? body.login : "an account" };
}

export async function resolveGithubToken(configToken?: string, execFileImpl: ExecFileFn = runGhAuthToken): Promise<string> {
  // An explicit process override must win in automation, where consulting a developer's
  // gh session would make a local fake depend on credentials it neither needs nor should see.
  if (process.env.GANDER_GITHUB_TOKEN) return process.env.GANDER_GITHUB_TOKEN;
  // The configured token first among the real sources: someone who has entered one has
  // said which credential to use, and spawning a process to second-guess that is slower
  // and less predictable.
  if (configToken) return configToken;
  const ghPaths = process.platform === "win32" ? windowsToolPaths("gh") : GH_PATHS;
  for (const gh of ghPaths) {
    try {
      const { stdout } = await execFileImpl(gh, ["auth", "token"]);
      if (stdout.trim()) return stdout.trim();
    } catch { /* not there, or not logged in — try the next */ }
  }
  throw new Error("No GitHub token. Add one in Settings → Connection, or log in with `gh auth login` and restart Gander.");
}

const inboxPageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const inboxRequests = z.object({
  pageInfo: inboxPageInfo,
  nodes: z.array(z.object({ requestedReviewer: z.object({ login: z.string().optional() }).nullable() })),
});
export const InboxGithubPrSchema = z.object({
  id: z.string(), number: z.number().int(), title: z.string(), body: z.string().optional(),
  headRefOid: z.string(), baseRefOid: z.string(), headRefName: z.string(), baseRefName: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]), isDraft: z.boolean(), updatedAt: z.string(),
  author: z.object({ login: z.string(), __typename: z.string(), name: z.string().nullable().optional(), avatarUrl: z.string().optional() }).nullable(),
  assignees: z.object({ nodes: z.array(z.object({ login: z.string(), name: z.string().nullable(), avatarUrl: z.string() })) }),
  reviewRequests: inboxRequests,
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({
    oid: z.string(), statusCheckRollup: z.object({ state: z.string() }).nullable(),
  }) })) }),
});
const inboxPrPage = z.object({ pullRequests: z.object({
  pageInfo: inboxPageInfo, nodes: z.array(InboxGithubPrSchema),
}) });
const inboxRate = z.object({ cost: z.number(), remaining: z.number(), resetAt: z.string() });

export type GithubInboxPr = z.infer<typeof InboxGithubPrSchema>;
export type GithubInboxRate = z.infer<typeof inboxRate>;
export interface GithubInboxListing {
  viewer: string | null;
  repositories: Record<string, { prs: GithubInboxPr[]; observedAt: number } | { error: string }>;
  rate: GithubInboxRate | null;
}

const inboxFields = `id number title body headRefOid baseRefOid headRefName baseRefName state isDraft updatedAt
  author { login __typename avatarUrl ... on User { name } }
  assignees(first: 1) { nodes { login name avatarUrl } }
  reviewRequests(first: 20) { pageInfo { hasNextPage endCursor } nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }`;

interface InboxRateState {
  rate: GithubInboxRate | null;
  retryAt: number;
  failures: number;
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
export function inboxListingQuery(repoIds: readonly string[], cursor: string | null = null) {
  const variables: Record<string, unknown> = { cursor };
  const declarations = ["$cursor: String"];
  const selections = repoIds.map((repoId, i) => {
    const [owner, name] = repoId.split("/");
    variables[`owner${i}`] = owner;
    variables[`name${i}`] = name;
    declarations.push(`$owner${i}: String!, $name${i}: String!`);
    return `r${i}: repository(owner: $owner${i}, name: $name${i}) {
      pullRequests(first: 100, states: OPEN, after: $cursor) {
        totalCount pageInfo { hasNextPage endCursor } nodes { ${inboxFields} }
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
    const detail = await res.text();
    const state = inboxRateState(token);
    if (res.status === 403 || res.status === 429) {
      const retryAfter = res.headers.get("retry-after");
      const reset = res.headers.get("x-ratelimit-reset");
      const retryTime = retryAfter === null ? 0 : /^\d+$/.test(retryAfter)
        ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
      const resetTime = res.headers.get("x-ratelimit-remaining") === "0" && reset ? Number(reset) * 1000 : 0;
      state.retryAt = Math.max(state.retryAt, retryTime || 0, resetTime || 0);
    }
    throw new GithubApiError(`GitHub API ${res.status}: ${detail}`, retryableHttpError(res.status, detail));
  }
  return await res.json() as { data?: InboxGraphqlData; errors?: Array<{ message: string; path?: string[] }> };
}

export async function listInboxPrs(repoIds: readonly string[], token: string, fetchImpl: typeof fetch = fetch): Promise<GithubInboxListing> {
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
    const { query, variables } = inboxListingQuery(ids, cursor);
    const response = await inboxGraphql(query, variables, token, fetchImpl);
    recordRate(response.data);
    state.failures = 0;
    return response;
  }
  function readPage(response: Awaited<ReturnType<typeof requestPage>>, alias: string) {
    const errors = response.errors?.filter(e => !e.path || e.path[0] === alias);
    if (errors?.length) throw new Error(errors.map(e => e.message).join("\n"));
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
      if (response.errors?.length) throw new Error(response.errors.map(e => e.message).join("\n"));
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
          listing.repositories[repoId] = { prs: [...prs.values()], observedAt: Date.now() };
        } catch (error) {
          listing.repositories[repoId] = { error: String(error) };
        }
      }
    } catch (error) {
      if (isRetryableGithubError(error) || error instanceof TypeError) {
        state.failures++;
        const delay = Math.min(300_000, 5_000 * 2 ** Math.min(state.failures, 6));
        state.retryAt = Math.max(state.retryAt, Date.now() + Math.min(300_000, delay * (0.8 + Math.random() * 0.4)));
      }
      for (const repoId of batch) listing.repositories[repoId] = { error: String(error) };
    }
  }
  return listing;
}

export async function getInboxPr(repoId: string, number: number, token: string, fetchImpl: typeof fetch = fetch): Promise<{ viewer: string; pr: GithubInboxPr }> {
  const [owner, name] = repoId.split("/");
  const rateState = inboxRateState(token);
  requireInboxBudget(rateState, 1);
  const response = await inboxGraphql(`query InboxCandidate($owner: String!, $name: String!, $number: Int!) {
    viewer { login }
    repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${inboxFields} } }
    rateLimit { cost remaining resetAt }
  }`, { owner, name, number }, token, fetchImpl);
  recordInboxRate(rateState, response.data);
  if (response.errors?.length) throw new Error(response.errors.map(e => e.message).join("\n"));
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
    if (response.errors?.length) throw new Error(response.errors.map(e => e.message).join("\n"));
    const page = z.object({ reviewRequests: inboxRequests }).parse(response.data?.node).reviewRequests;
    pr.reviewRequests.nodes.push(...page.nodes);
    pr.reviewRequests.pageInfo = page.pageInfo;
  }
  return { viewer: parsed.viewer.login, pr };
}
