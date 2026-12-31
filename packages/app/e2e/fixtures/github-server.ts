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
  private readonly repositoryTokens = new Map<string, string>();
  private readonly tokenAccounts = new Map<string, string>();
  private readonly repositories = new Map<string, RepositoryResponse>();
  beforeDetails?: (repoId: string, number: number) => void | Promise<void>;
  private viewedMutationGate: Promise<void> | null = null;
  private releaseViewedMutation: (() => void) | null = null;
  private viewedMutationEntered: (() => void) | null = null;

  private constructor() {
    this.server = Fastify({ logger: false });
    this.server.post<{ Body: { query?: string; variables?: { id?: string; ids?: string[]; input?: { pullRequestId?: string; path?: string } } } }>(
      "/graphql",
      async (request, reply) => {
        if (!this.accepts(request.headers.authorization)) {
          return reply.code(401).send({ message: "Bad credentials" });
        }
        if (request.body.query?.includes("query PullRequestOwnerNames")) {
          const actors = [...this.repositories.values()].flatMap(({ pullRequests }) =>
            pullRequests.flatMap((pr) => [pr.user ?? defaultAuthor, ...(pr.assignees ?? [])]));
          return { data: { nodes: (request.body.variables?.ids ?? []).map((id) => {
            const actor = actors.find(({ login }) => login === id);
            return actor ? { login: actor.login, name: actor.name ?? null } : null;
          }) } };
        }
        if (request.body.query?.includes("query PullRequestRepository") || request.body.query?.includes("query PullRequestState")) {
          const match = [...this.repositories.entries()].find(([repoId, repository]) =>
            this.accepts(request.headers.authorization, repoId) && repository.pullRequests.some((pr) =>
              this.pullRequestId(repoId, pr.number) === request.body.variables?.id));
          const pr = match?.[1].pullRequests.find((candidate) => this.pullRequestId(match[0], candidate.number) === request.body.variables?.id);
          return { data: { node: match && pr ? { repository: { nameWithOwner: match[0] }, state: pr.closedAs?.toUpperCase() ?? "OPEN" } : null } };
        }
        const input = request.body.variables?.input;
        const match = [...this.repositories.entries()].find(([repoId, repository]) =>
          repository.pullRequests.some((pullRequest) => this.pullRequestId(repoId, pullRequest.number) === input?.pullRequestId));
        if (!match || !input?.path) return reply.code(200).send({ errors: [{ message: "Pull request or path not found" }] });
        const [repoId, repository] = match;
        if (!this.accepts(request.headers.authorization, repoId)) return reply.code(403).send({ message: "Repository forbidden" });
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
      if (!github.accepts(request.headers.authorization)) {
        return reply.code(401).send({ message: "Bad credentials" });
      }
      return { login: github.tokenAccounts.get(request.headers.authorization?.slice(7) ?? "") ?? "e2e-reviewer" };
    });
    github.server.get<{ Params: { owner: string; repo: string }; Querystring: { page?: string } }>(
      "/repos/:owner/:repo/pulls",
      async (request, reply) => {
        const repoId = `${request.params.owner}/${request.params.repo}`;
        if (!github.accepts(request.headers.authorization, repoId)) {
          return reply.code(403).send({ message: "Repository forbidden" });
        }
        const repository = github.repositories.get(repoId);
        if (!repository) return reply.code(404).send({ message: "Not Found" });
        repository.requestCount += 1;
        await repository.onList?.(repository.requestCount);
        if (request.query.page && request.query.page !== "1") return [];
        return repository.pullRequests.filter((pullRequest) => !pullRequest.closedAs)
          .map((pullRequest) => github.restPullRequest(repoId, pullRequest));
      },
    );
    github.server.get<{ Params: { owner: string; repo: string; number: string } }>(
      "/repos/:owner/:repo/pulls/:number",
      async (request, reply) => {
        const repoId = `${request.params.owner}/${request.params.repo}`;
        if (!github.accepts(request.headers.authorization, repoId)) {
          return reply.code(403).send({ message: "Repository forbidden" });
        }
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

  requireToken(repoId: string, token: string, login = "e2e-reviewer"): void {
    this.repositoryTokens.set(repoId, token);
    this.tokenAccounts.set(token, login);
  }

  private accepts(authorization: string | undefined, repoId?: string): boolean {
    if (repoId) return authorization === `Bearer ${this.repositoryTokens.get(repoId) ?? this.token}`;
    return [this.token, ...this.repositoryTokens.values()].some((token) => authorization === `Bearer ${token}`);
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

  private restPullRequest(repoId: string, pullRequest: PullRequestFixture) {
    return {
      node_id: this.pullRequestId(repoId, pullRequest.number),
      number: pullRequest.number,
      title: pullRequest.title,
      body: "",
      draft: false,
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
