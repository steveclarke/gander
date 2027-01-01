import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { TestInfo } from "@playwright/test";
import { SERVICE_VERSION, type ClaimScope, type OpenTarget } from "@gander/shared";
import type { AppSettings } from "../../src/settings.js";
import { DEFAULT_APP_SETTINGS } from "../../src/settings.js";
import { openEndpoint } from "../../src/main/open-endpoint.mjs";
import { buildServer } from "../../../service/src/server.js";
import { openStorage, type Storage } from "../../../service/src/storage.js";
import type { FastifyInstance } from "fastify";
import { GanderApplication } from "./application.js";
import { GithubServer, type PullRequestFixture } from "./github-server.js";
import {
  amendPullRequest,
  createRepositoryFixture,
  removeRepositoryFixture,
  type RepositoryFixture,
} from "./repository.js";

const run = promisify(execFile);

type ListHook = (requestCount: number) => Promise<void> | void;

function stringEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

export class GanderWorld {
  readonly root: string;
  readonly configPath: string;
  readonly userDataPath: string;
  readonly socketPath: string;
  readonly clonesPath: string;
  readonly github: GithubServer;
  readonly serviceUrl: string;
  readonly serviceToken = "e2e-service-token";

  private service: FastifyInstance;
  private serviceRunning = true;
  private readonly storage: Storage;
  private readonly testInfo: TestInfo;
  private readonly repositories: RepositoryFixture[] = [];
  private readonly applications: GanderApplication[] = [];
  private settings: AppSettings = DEFAULT_APP_SETTINGS;

  private constructor(options: {
    root: string;
    github: GithubServer;
    service: FastifyInstance;
    serviceUrl: string;
    storage: Storage;
    testInfo: TestInfo;
  }) {
    this.root = options.root;
    this.configPath = join(options.root, "config.json");
    this.userDataPath = join(options.root, "user-data");
    this.socketPath = openEndpoint(options.root);
    this.clonesPath = join(this.userDataPath, "clones");
    this.github = options.github;
    this.service = options.service;
    this.serviceUrl = options.serviceUrl;
    this.storage = options.storage;
    this.testInfo = options.testInfo;
  }

  static async create(testInfo: TestInfo): Promise<GanderWorld> {
    const root = await mkdtemp(join(tmpdir(), "gander-e2e-"));
    await mkdir(join(root, "user-data"), { recursive: true });
    await writeFile(join(root, "empty-gitconfig"), "", "utf8");
    const storage = openStorage(join(root, "service.db"));
    const service = buildServer({ storage, token: "e2e-service-token", version: SERVICE_VERSION });
    const serviceUrl = await service.listen({ host: "127.0.0.1", port: 0 });
    const github = await GithubServer.start();
    const world = new GanderWorld({ root, github, service, serviceUrl, storage, testInfo });
    await world.writeConfig();
    return world;
  }

  async addRepository(options: {
    repoId: string;
    title?: string;
    featureFiles?: Record<string, string | Uint8Array>;
    baseFiles?: Record<string, string | Uint8Array>;
    onList?: ListHook;
  }): Promise<RepositoryFixture> {
    const repository = await createRepositoryFixture(options);
    this.repositories.push(repository);
    await repository.checkout.git(["remote", "add", "origin", repository.url]);
    await repository.checkout.git(["update-ref", "refs/remotes/origin/main", repository.baseSha]);
    await repository.checkout.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const pullRequest: PullRequestFixture = {
      number: repository.number,
      title: repository.title,
      baseSha: repository.baseSha,
      headSha: repository.headSha,
    };
    this.github.register(repository.repoId, [pullRequest], options.onList);
    await this.writeConfig();
    await this.verifyGitRedirect(repository);
    return repository;
  }

  async addLocalRepository(options: { repoId: string; title?: string }): Promise<RepositoryFixture> {
    const repository = await this.addRepository(options);
    const worktreePath = join(this.root, "local-worktree");
    await repository.checkout.git(["worktree", "add", worktreePath, "feature"]);
    repository.worktreePath = worktreePath;
    const excludes = join(this.root, "git-excludes");
    await writeFile(excludes, "ignored.log\n", "utf8");
    await repository.checkout.git(["config", "core.excludesFile", excludes]);
    await writeFile(join(worktreePath, "a.rb"), "class A\n  def changed_locally; end\nend\n", "utf8");
    await unlink(join(worktreePath, "unchanged.txt"));
    await writeFile(join(worktreePath, "untracked.txt"), "new\n", "utf8");
    await writeFile(join(worktreePath, "ignored.log"), "ignore me\n", "utf8");
    return repository;
  }

  async rewritePullRequest(repository: RepositoryFixture, files: Record<string, string | Uint8Array>): Promise<void> {
    await amendPullRequest(repository, files);
    this.github.updatePullRequest(repository.repoId, {
      number: repository.number,
      title: repository.title,
      baseSha: repository.baseSha,
      headSha: repository.headSha,
    });
  }

  delayInboxReads(milliseconds: number): void {
    // Register the delay before restarting the scratch server.
    this.inboxReadDelay = milliseconds;
  }

  private inboxReadDelay = 0;
  private serviceDelay = 0;
  beforeFinishWrite?: () => void | Promise<void>;
  private gitRemoteDelay = 0;
  private largeHistoryRepo: string | null = null;
  private timingMode: "speed" | "legacy" | null = null;

  seedLargeReviewHistory(repoId: string): void {
    this.largeHistoryRepo = repoId;
    for (let number = 100; number < 420; number++) {
      this.storage.putFileStates(repoId, number, Array.from({ length: 240 }, (_, index) => ({
        path: `packages/application/src/history-${number}/nested/folder-${index}/reviewed-file.ts`, checked: true as const,
        baseHash: "a".repeat(64), headHash: "b".repeat(64), baseContent: "old\n", headContent: "new\n", machine: "fixture-reviewer",
      })));
    }
  }

  async useRealNetworkDelays(version?: string): Promise<void> {
    this.timingMode = version === "0.11.2" ? "legacy" : "speed";
    this.github.graphqlDelay = 550;
    this.github.restDelay = 1050;
    this.serviceDelay = 220;
    this.gitRemoteDelay = 1100;
    await this.restartService({ version });
  }

  async stopService(): Promise<void> {
    if (!this.serviceRunning) return;
    await this.service.close();
    this.serviceRunning = false;
  }

  async startService(options: { version?: string; token?: string; claimScope?: ClaimScope } = {}): Promise<void> {
    if (this.serviceRunning) throw new Error("The E2E service is already running");
    this.service = buildServer({
      storage: this.storage,
      token: options.token ?? this.serviceToken,
      version: options.version ?? SERVICE_VERSION,
      ...(options.claimScope ? { claimScope: options.claimScope } : {}),
    });
    this.service.addHook("preHandler", async request => {
      if (request.method === "PUT" && request.url.endsWith("/finish")) await this.beforeFinishWrite?.();
    });
    if (this.serviceDelay) this.service.addHook("preHandler", async request => {
      const largeHistory = this.largeHistoryRepo && decodeURIComponent(request.url) === `/api/reviews/${this.largeHistoryRepo}`;
      await new Promise(resolve => setTimeout(resolve, largeHistory ? 3100 : this.serviceDelay));
    });
    if (this.inboxReadDelay) this.service.addHook("preHandler", async request => {
      if (request.url === "/api/inbox") await new Promise(resolve => setTimeout(resolve, this.inboxReadDelay));
    });
    const port = Number(new URL(this.serviceUrl).port);
    await this.service.listen({ host: "127.0.0.1", port });
    this.serviceRunning = true;
  }

  async restartService(options: { version?: string; token?: string; claimScope?: ClaimScope } = {}): Promise<void> {
    await this.stopService();
    await this.startService(options);
  }

  uncheckFileInService(repository: RepositoryFixture, path: string): void {
    this.storage.putFileState(repository.repoId, repository.number, { path, checked: false });
  }

  async launch(options: { connectionFromEnvironment?: boolean; repositoryCredentials?: Record<string, string>; target?: OpenTarget } = {}): Promise<GanderApplication> {
    const env = this.childEnvironment(options.connectionFromEnvironment ?? true);
    if (options.repositoryCredentials) {
      delete env.GANDER_GITHUB_TOKEN;
      delete env.GH_TOKEN;
      delete env.GITHUB_TOKEN;
      env.HOME = this.root;
      env.GH_CONFIG_DIR = join(this.root, "gh-config");
      if (process.platform !== "win32") env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
      const credentials = join(this.root, "git-credentials");
      await writeFile(credentials, Object.entries(options.repositoryCredentials).map(([repo, token]) =>
        `https://reviewer:${token}@github.com/${repo}.git`).join("\n") + "\n", { mode: 0o600 });
      const index = Number(env.GIT_CONFIG_COUNT);
      env.GIT_CONFIG_COUNT = String(index + 2);
      env[`GIT_CONFIG_KEY_${index}`] = "credential.useHttpPath";
      env[`GIT_CONFIG_VALUE_${index}`] = "true";
      env[`GIT_CONFIG_KEY_${index + 1}`] = "credential.helper";
      env[`GIT_CONFIG_VALUE_${index + 1}`] = `store --file="${credentials.replaceAll("\\", "/")}"`;
    }
    const application = new GanderApplication(
      env,
      this.userDataPath,
      this.testInfo,
      options.target,
    );
    this.applications.push(application);
    return application.launch();
  }

  /**
   * Runs the real `bin/gander`. By default from a folder outside any repository; pass the
   * repository's own checkout to have the app register it from there, as an agent's would.
   */
  async runCli(repository: RepositoryFixture, checkout = join(this.root, "cli-checkout"), prNumber: number | null = repository.number): Promise<string> {
    const args = ["--repo", repository.repoId, ...(prNumber === null ? [] : ["--pr", String(prNumber)])];
    const realCli = resolve(import.meta.dirname, "../../../../bin/gander");
    if (process.platform === "win32") {
      await mkdir(checkout, { recursive: true });
      const { stdout } = await run(process.execPath, [realCli + ".mjs", ...args], {
        cwd: checkout,
        env: { ...process.env, GANDER_APP_SOCKET: this.socketPath },
      });
      return stdout.trim();
    }

    const bin = join(checkout, "bin");
    await mkdir(bin, { recursive: true });
    await symlink(realCli, join(bin, "gander"));
    await symlink(realCli + ".mjs", join(bin, "gander.mjs"));
    await writeFile(join(checkout, ".env"), `GANDER_APP_SOCKET=${this.socketPath}\n`, "utf8");
    const { stdout } = await run(join(bin, "gander"), args, { cwd: checkout, env: stringEnvironment(process.env) });
    return stdout.trim();
  }

  async dispose(): Promise<void> {
    const failed = this.testInfo.status !== this.testInfo.expectedStatus;
    for (const application of [...this.applications].reverse()) await application.close(failed);
    await this.github.close();
    if (this.serviceRunning) await this.service.close();
    this.storage.close();
    for (const repository of [...this.repositories].reverse()) {
      await removeRepositoryFixture(repository);
    }
    await rm(this.root, { recursive: true, force: true });
  }

  private childEnvironment(connectionFromEnvironment = true): Record<string, string> {
    const environment = stringEnvironment(process.env);
    delete environment.ELECTRON_RUN_AS_NODE;
    delete environment.ELECTRON_RENDERER_URL;
    Object.assign(environment, {
      GANDER_CONFIG: this.configPath,
      GANDER_GITHUB_API_URL: this.github.url,
      GANDER_GITHUB_TOKEN: this.github.token,
      GANDER_APP_SOCKET: this.socketPath,
      GANDER_E2E_GIT_REMOTE_DELAY_MS: String(this.gitRemoteDelay),
      ...(this.gitRemoteDelay ? { GANDER_TRACE_FINISH: "1" } : {}),
      ...(this.timingMode ? { GANDER_E2E_TIMING: this.timingMode } : {}),
      GIT_CONFIG_GLOBAL: join(this.root, "empty-gitconfig"),
      GIT_CONFIG_SYSTEM: join(this.root, "empty-gitconfig"),
      GIT_CONFIG_COUNT: String(this.repositories.length),
    });
    if (connectionFromEnvironment) {
      environment.GANDER_SERVICE_URL = this.serviceUrl;
      environment.GANDER_TOKEN = this.serviceToken;
    } else {
      delete environment.GANDER_SERVICE_URL;
      delete environment.GANDER_TOKEN;
    }
    // Hidden is the routine mode: the renderer still paints for Playwright, but the suite
    // cannot cover the reviewer's desktop. Opt into a visible window only while debugging.
    if (environment.GANDER_E2E_HEADFUL === "1") delete environment.GANDER_E2E;
    else environment.GANDER_E2E = "1";
    this.repositories.forEach((repository, index) => {
      environment[`GIT_CONFIG_KEY_${index}`] = `url.${pathToFileURL(repository.checkout.dir).href}.insteadOf`;
      environment[`GIT_CONFIG_VALUE_${index}`] = repository.url;
    });
    return environment;
  }

  private async writeConfig(): Promise<void> {
    await writeFile(this.configPath, JSON.stringify({
      serviceUrl: this.serviceUrl,
      serviceToken: this.serviceToken,
      settings: this.settings,
      repos: this.repositories.map((repository) => ({
        repoId: repository.repoId,
        url: repository.url,
        localPath: repository.checkout.dir,
      })),
    }, null, 2), { mode: 0o600 });
  }

  private async verifyGitRedirect(repository: RepositoryFixture): Promise<void> {
    const { stdout } = await run("git", ["ls-remote", repository.url, "refs/pull/1/head"], {
      env: this.childEnvironment(),
    });
    if (!stdout.includes(repository.headSha)) {
      throw new Error(`Git redirect did not expose ${repository.repoId}'s pull request ref`);
    }
  }
}
