import { execFile } from "node:child_process";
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
  nodes: z.array(z.object({ login: z.string().optional(), name: z.string().nullish() }).nullable()),
});
const OWNER_LOOKUP_LIMIT = 100;

async function lookupOwnerNames(
  owners: (GhActor | null)[], repoId: string, token: string, fetchImpl: typeof fetch,
): Promise<Map<string, string>> {
  const ids = [...new Set(owners.flatMap((owner) => owner?.type === "User" ? [owner.node_id] : []))];
  const names = new Map<string, string>();
  const signal = AbortSignal.timeout(5_000);
  try {
    for (let start = 0; start < ids.length; start += OWNER_LOOKUP_LIMIT) {
      const data = await graphql<unknown>(
        "query PullRequestOwnerNames($ids: [ID!]!) { nodes(ids: $ids) { ... on User { login name } } }",
        { ids: ids.slice(start, start + OWNER_LOOKUP_LIMIT) },
        token, fetchImpl, signal,
      );
      for (const node of ownerNamesResponse.parse(data).nodes) {
        const name = node?.name?.trim();
        if (node?.login && name) names.set(node.login.toLowerCase(), name);
      }
    }
  } catch (error) {
    // The REST list already has usable identities. Preserve them and record the GitHub error.
    console.warn(`Could not look up GitHub owner names for ${repoId}. Showing logins where names are unavailable.`, error);
  }
  return names;
}

export async function listOpenPrs(repoId: string, token: string, fetchImpl: typeof fetch = fetch): Promise<PrSummary[]> {
  const headers = githubHeaders(token);
  const apiUrl = githubApiUrl();
  const all: GhPr[] = [];
  let page = 1;
  for (;;) {
    const res = await fetchImpl(`${apiUrl}/repos/${repoId}/pulls?state=open&per_page=${PER_PAGE}&page=${page}`, { headers });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${repoId}: ${await res.text()}`);
    const prs = (await res.json()) as GhPr[];
    all.push(...prs);
    if (prs.length < PER_PAGE) break;
    page += 1;
  }
  const owners = all.map((pr) => pr.assignees?.[0] ?? pr.user ?? null);
  const names = await lookupOwnerNames(owners, repoId, token, fetchImpl);
  return all.map((p, index) => {
    const owner = owners[index];
    return {
      githubId: p.node_id, number: p.number, title: p.title, body: p.body ?? "", draft: p.draft,
      baseRef: p.base.ref, baseSha: p.base.sha, headRef: p.head.ref, headSha: p.head.sha,
      stack: p.stack ?? null,
      owner: owner ? {
        name: names.get(owner.login.toLowerCase()) ?? owner.login,
        avatarUrl: owner.avatar_url || null,
        isBot: owner.type === "Bot" || owner.login.endsWith("[bot]"),
      } : null,
    };
  });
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
