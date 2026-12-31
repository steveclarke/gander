import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";

export interface GithubActorFixture {
  login: string;
  name?: string;
  avatarUrl?: string;
  type?: "User" | "Bot";
}

const defaultAuthor: GithubActorFixture = { login: "maple-quill", name: "Mira Quill" };

function restActor(actor: GithubActorFixture) {
  return {
    node_id: actor.login,
    login: actor.login,
    avatar_url: actor.avatarUrl ?? "",
    type: actor.type ?? "User",
  };
}

export interface PullRequestFixture {
  number: number;
  title: string;
  baseSha: string;
  headSha: string;
  baseRef?: string;
  headRef?: string;
  closedAs?: "merged" | "closed";
  draft?: boolean;
  updatedAt?: string;
  requestedReviewers?: string[];
  checks?: string | null;
  user?: GithubActorFixture;
  assignees?: GithubActorFixture[];
  stack?: { id: number; size: number; position: number };
}

type ListHook = (requestCount: number) => Promise<void> | void;

interface RepositoryResponse {
  pullRequests: PullRequestFixture[];
  viewedFiles: Set<string>;
  onList?: ListHook;
  requestCount: number;
  detailsCount: Map<number, number>;
}

/** Local HTTP boundary for the GitHub endpoints Gander uses in these scenarios. */
export class GithubServer {
  readonly token = "e2e-github-token";
  readonly server: FastifyInstance;
  url = "";
  private readonly repositories = new Map<string, RepositoryResponse>();
  graphqlDelay = 0;
  restDelay = 0;
  beforeInboxList?: () => void | Promise<void>;
  beforeInboxCandidate?: () => void | Promise<void>;
  inboxListRequests = 0;
  inboxCandidateRequests = 0;
  conditionalListRequests = 0;
  unavailableRepositories = new Set<string>();
  beforeDetails?: (repoId: string, number: number) => void | Promise<void>;
  private viewedMutationGate: Promise<void> | null = null;
  private releaseViewedMutation: (() => void) | null = null;
  private viewedMutationEntered: (() => void) | null = null;

  private constructor() {
    this.server = Fastify({ logger: false });
    this.server.addHook("preHandler", async request => {
      const delay = request.url === "/graphql" ? this.graphqlDelay : this.restDelay;
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    });
    this.server.post<{ Body: { query?: string; variables?: { ids?: string[]; input?: { pullRequestId?: string; path?: string }; [key: string]: unknown } } }>(
      "/graphql",
      async (request, reply) => {
        if (request.headers.authorization !== `Bearer ${this.token}`) {
          return reply.code(401).send({ message: "Bad credentials" });
        }
        const variables = request.body.variables ?? {};
        const rateLimit = { cost: 36, remaining: 4000, resetAt: "2026-12-31T00:00:00.000Z" };
        const viewer = { login: "e2e-reviewer" };
        if (request.body.query?.includes("query InboxListing")) {
          this.inboxListRequests++;
          // Capture responses before the gate so a late response can represent older facts.
          const data: Record<string, unknown> = { viewer, rateLimit };
          const errors: Array<{ message: string; path: string[] }> = [];
          const offset = Number(variables.cursor ?? 0);
          for (let index = 0; typeof variables[`owner${index}`] === "string"; index++) {
            const repoId = `${variables[`owner${index}`]}/${variables[`name${index}`]}`;
            const alias = `r${index}`;
            const repo = this.repositories.get(repoId);
            if (!repo || this.unavailableRepositories.has(repoId)) {
              errors.push({ message: "Repository unavailable", path: [alias] });
              data[alias] = null;
              continue;
            }
            const prs = repo.pullRequests.filter(pr => !pr.closedAs);
            data[alias] = { pullRequests: {
              totalCount: prs.length, pageInfo: { hasNextPage: prs.length > offset + 100, endCursor: String(offset + 100) },
              nodes: prs.slice(offset, offset + 100).map(pr => this.graphqlPr(repoId, pr)),
            } };
          }
          await this.beforeInboxList?.();
          return { data, errors };
        }
        if (request.body.query?.includes("query InboxCandidate")) {
          this.inboxCandidateRequests++;
          await this.beforeInboxCandidate?.();
          const repoId = `${variables.owner}/${variables.name}`;
          const number = Number(variables.number);
          const repo = this.repositories.get(repoId);
          if (repo) repo.detailsCount.set(number, (repo.detailsCount.get(number) ?? 0) + 1);
          await this.beforeDetails?.(repoId, number);
          const pr = this.repositories.get(repoId)?.pullRequests.find(pr => pr.number === variables.number);
          if (!pr || this.unavailableRepositories.has(repoId)) return { errors: [{ message: "Pull request unavailable" }] };
          return { data: { viewer, rateLimit, repository: { pullRequest: this.graphqlPr(repoId, pr) } } };
        }
        if (request.body.query?.includes("query InboxReviewRequests")) {
          for (const [repoId, repo] of this.repositories) {
            const pr = repo.pullRequests.find(pr => this.pullRequestId(repoId, pr.number) === variables.id);
            if (pr) return { data: { rateLimit, node: { reviewRequests: this.graphqlRequests(pr, Number(variables.cursor ?? 0)) } } };
          }
          return { errors: [{ message: "Pull request unavailable" }] };
        }
        if (request.body.query?.includes("query PullRequestOwnerNames")) {
          const actors = [...this.repositories.values()].flatMap(({ pullRequests }) =>
            pullRequests.flatMap((pr) => [pr.user ?? defaultAuthor, ...(pr.assignees ?? [])]));
          return { data: { nodes: (request.body.variables?.ids ?? []).map((id) => {
            const actor = actors.find(({ login }) => login === id);
            return actor ? { login: actor.login, name: actor.name ?? null } : null;
          }) } };
        }
        const input = request.body.variables?.input;
        const match = [...this.repositories.entries()].find(([repoId, repository]) =>
          repository.pullRequests.some((pullRequest) => this.pullRequestId(repoId, pullRequest.number) === input?.pullRequestId));
        if (!match || !input?.path) return reply.code(200).send({ errors: [{ message: "Pull request or path not found" }] });
        const [, repository] = match;
        this.viewedMutationEntered?.();
        await this.viewedMutationGate;
        if (request.body.query?.includes("unmarkFileAsViewed")) repository.viewedFiles.delete(input.path);
        else if (request.body.query?.includes("markFileAsViewed")) repository.viewedFiles.add(input.path);
        else return reply.code(200).send({ errors: [{ message: "Unknown mutation" }] });
        return { data: { mirror: { clientMutationId: null } } };
      },
    );
  }

  static async start(): Promise<GithubServer> {
    const github = new GithubServer();
    github.server.get("/user", async (request, reply) => {
      if (request.headers.authorization !== `Bearer ${github.token}`) {
        return reply.code(401).send({ message: "Bad credentials" });
      }
      return { login: "e2e-reviewer" };
    });
    github.server.get<{ Params: { owner: string; repo: string }; Querystring: { page?: string } }>(
      "/repos/:owner/:repo/pulls",
      async (request, reply) => {
        if (request.headers.authorization !== `Bearer ${github.token}`) {
          return reply.code(401).send({ message: "Bad credentials" });
        }
        const repoId = `${request.params.owner}/${request.params.repo}`;
        const repository = github.repositories.get(repoId);
        if (!repository) return reply.code(404).send({ message: "Not Found" });
        repository.requestCount += 1;
        await repository.onList?.(repository.requestCount);
        if (request.query.page && request.query.page !== "1") return [];
        const rows = repository.pullRequests.filter(pullRequest => !pullRequest.closedAs)
          .map(pullRequest => github.restPullRequest(repoId, pullRequest));
        const etag = '"' + createHash("sha256").update(JSON.stringify(rows)).digest("hex") + '"';
        reply.header("etag", etag).header("x-ratelimit-remaining", "4000").header("x-ratelimit-reset", String(Math.floor(Date.now() / 1000) + 3600));
        if (request.headers["if-none-match"] === etag) {
          github.conditionalListRequests++;
          return reply.code(304).send();
        }
        return rows;
      },
    );
    github.server.get<{ Params: { owner: string; repo: string; number: string } }>(
      "/repos/:owner/:repo/pulls/:number",
      async (request, reply) => {
        if (request.headers.authorization !== `Bearer ${github.token}`) {
          return reply.code(401).send({ message: "Bad credentials" });
        }
        const repoId = `${request.params.owner}/${request.params.repo}`;
        const number = Number(request.params.number);
        const repository = github.repositories.get(repoId);
        if (!repository) return reply.code(404).send({ message: "Not Found" });
        repository.detailsCount.set(number, (repository.detailsCount.get(number) ?? 0) + 1);
        await github.beforeDetails?.(repoId, number);
        const pullRequest = repository.pullRequests.find((candidate) => candidate.number === number);
        if (!pullRequest) return reply.code(404).send({ message: "Not Found" });
        return {
          ...github.restPullRequest(repoId, pullRequest),
          state: pullRequest.closedAs ? "closed" : "open",
          merged: pullRequest.closedAs === "merged",
        };
      },
    );
    github.url = await github.server.listen({ host: "127.0.0.1", port: 0 });
    return github;
  }

  register(repoId: string, pullRequests: PullRequestFixture[], onList?: ListHook): void {
    this.repositories.set(repoId, { pullRequests, viewedFiles: new Set(), onList, requestCount: 0, detailsCount: new Map() });
  }

  addPullRequest(repoId: string, pullRequest: PullRequestFixture): void {
    const repository = this.repositories.get(repoId);
    if (!repository) throw new Error(`${repoId} is not registered with the GitHub fixture`);
    repository.pullRequests.unshift(pullRequest);
  }

  detailRequestsFor(repoId: string, number: number): number {
    return this.repositories.get(repoId)?.detailsCount.get(number) ?? 0;
  }

  updatePullRequest(repoId: string, pullRequest: PullRequestFixture): void {
    const repository = this.repositories.get(repoId);
    if (!repository) throw new Error(`${repoId} is not registered with the GitHub fixture`);
    const index = repository.pullRequests.findIndex((candidate) => candidate.number === pullRequest.number);
    if (index < 0) throw new Error(`${repoId}#${pullRequest.number} is not registered with the GitHub fixture`);
    repository.pullRequests[index] = pullRequest;
  }

  requestsFor(repoId: string): number {
    return this.repositories.get(repoId)?.requestCount ?? 0;
  }

  isViewed(repoId: string, path: string): boolean {
    return this.repositories.get(repoId)?.viewedFiles.has(path) ?? false;
  }

  pauseViewedMutations(): { entered: Promise<void>; release(): void } {
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    this.viewedMutationGate = new Promise<void>((resolve) => { release = resolve; });
    this.viewedMutationEntered = entered;
    this.releaseViewedMutation = release;
    return {
      entered: enteredPromise,
      release: () => {
        this.releaseViewedMutation?.();
        this.viewedMutationGate = null;
        this.releaseViewedMutation = null;
        this.viewedMutationEntered = null;
      },
    };
  }

  private graphqlRequests(pr: PullRequestFixture, offset = 0) {
    const logins = pr.requestedReviewers ?? [];
    return {
      pageInfo: { hasNextPage: logins.length > offset + 20, endCursor: String(offset + 20) },
      nodes: logins.slice(offset, offset + 20).map(login => ({ requestedReviewer: { login } })),
    };
  }

  private graphqlPr(repoId: string, pr: PullRequestFixture) {
    const author = pr.user ?? defaultAuthor;
    return {
      id: this.pullRequestId(repoId, pr.number), number: pr.number, title: pr.title,
      headRefOid: pr.headSha, baseRefOid: pr.baseSha, headRefName: pr.headRef ?? "feature", baseRefName: pr.baseRef ?? "main",
      state: pr.closedAs === "merged" ? "MERGED" : pr.closedAs === "closed" ? "CLOSED" : "OPEN",
      isDraft: pr.draft ?? false, updatedAt: pr.updatedAt ?? "2026-01-01T00:00:00.000Z",
      author: { login: author.login, __typename: author.type ?? "User", name: author.name ?? null, avatarUrl: author.avatarUrl ?? "" },
      assignees: { nodes: (pr.assignees ?? []).map(actor => ({ login: actor.login, name: actor.name ?? null, avatarUrl: actor.avatarUrl ?? "" })) },
      reviewRequests: this.graphqlRequests(pr),
      commits: { nodes: [{ commit: { oid: pr.headSha, statusCheckRollup: pr.checks ? { state: pr.checks } : null } }] },
    };
  }

  private restPullRequest(repoId: string, pullRequest: PullRequestFixture) {
    return {
      node_id: this.pullRequestId(repoId, pullRequest.number),
      number: pullRequest.number,
      title: pullRequest.title,
      body: "",
      draft: pullRequest.draft ?? false,
      user: restActor(pullRequest.user ?? defaultAuthor),
      assignees: (pullRequest.assignees ?? []).map(restActor),
      stack: pullRequest.stack,
      base: { ref: pullRequest.baseRef ?? "main", sha: pullRequest.baseSha },
      head: { ref: pullRequest.headRef ?? "feature", sha: pullRequest.headSha },
    };
  }

  private pullRequestId(repoId: string, number: number): string {
    return `PR_${repoId.replaceAll("/", "_")}_${number}`;
  }

  async close(): Promise<void> {
    await this.server.close();
  }
}
