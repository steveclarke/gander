import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homedir, tmpdir } from "node:os";
import { mkdtempSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { GithubAccountMismatchError } from "./github-viewed-queue.js";
import { GithubServer } from "../../e2e/fixtures/github-server.js";
import { join } from "node:path";
import { createGithubTokenResolver, GithubApiError, getGithubAccount, isPullRequestOpen, isRetryableGithubError, listOpenPrs, resolveGithubToken, setFileViewed } from "./github.js";

const ghPr = {
  node_id: "PR_kwDOExample",
  number: 987, title: "Late-fee automation", body: "Adds calculator", draft: true,
  base: { ref: "main", sha: "aaa111" }, head: { ref: "feature", sha: "bbb222" },
};

const user = (login: string, type = "User") => ({
  node_id: `account-${login}`,
  login,
  type,
  avatar_url: `https://avatars.githubusercontent.com/${login}`,
});

describe("listOpenPrs", () => {
  const originalApiUrl = process.env.GANDER_GITHUB_API_URL;
  beforeEach(() => { delete process.env.GANDER_GITHUB_API_URL; });
  afterEach(() => {
    if (originalApiUrl === undefined) delete process.env.GANDER_GITHUB_API_URL;
    else process.env.GANDER_GITHUB_API_URL = originalApiUrl;
  });

  it("maps the GitHub REST shape to PrSummary", async () => {
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.github.com/repos/acme/atlas/pulls?state=open&per_page=100&page=1");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok");
      return new Response(JSON.stringify([ghPr]), { status: 200 });
    }) as typeof fetch;

    const prs = await listOpenPrs("acme/atlas", "tok", fakeFetch);
    expect(prs).toEqual([{ githubId: "PR_kwDOExample", number: 987, title: "Late-fee automation", body: "Adds calculator", draft: true, baseRef: "main", baseSha: "aaa111", headRef: "feature", headSha: "bbb222", owner: null, stack: null }]);
  });

  it("surfaces API errors loudly with status and body", async () => {
    const fakeFetch = (async () => new Response("rate limited", { status: 403 })) as typeof fetch;
    await expect(listOpenPrs("acme/atlas", "tok", fakeFetch)).rejects.toThrow(/403.*rate limited/s);
  });

  it("uses the configured API base for a local GitHub fake", async () => {
    process.env.GANDER_GITHUB_API_URL = "http://127.0.0.1:43123/";
    const fakeFetch = (async (url: RequestInfo | URL) => {
      expect(String(url)).toBe("http://127.0.0.1:43123/repos/acme/atlas/pulls?state=open&per_page=100&page=1");
      return new Response(JSON.stringify([ghPr]), { status: 200 });
    }) as typeof fetch;
    await listOpenPrs("acme/atlas", "local-token", fakeFetch);
  });

  it("treats null body as empty string", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify([{ ...ghPr, body: null }]), { status: 200 })) as typeof fetch;
    const prs = await listOpenPrs("acme/atlas", "tok", fakeFetch);
    expect(prs[0]?.body).toBe("");
  });

  it("pages through all open PRs when a repo has more than one page", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ ...ghPr, number: i + 1 }));
    const shortPage = [{ ...ghPr, number: 101 }];
    const requestedUrls: string[] = [];
    const fakeFetch = (async (url: RequestInfo | URL) => {
      requestedUrls.push(String(url));
      const page = requestedUrls.length;
      return new Response(JSON.stringify(page === 1 ? fullPage : shortPage), { status: 200 });
    }) as typeof fetch;

    const prs = await listOpenPrs("acme/atlas", "tok", fakeFetch);

    expect(prs).toHaveLength(101);
    expect(prs.map((p) => p.number)).toEqual([...fullPage.map((p) => p.number), 101]);
    expect(requestedUrls).toEqual([
      "https://api.github.com/repos/acme/atlas/pulls?state=open&per_page=100&page=1",
      "https://api.github.com/repos/acme/atlas/pulls?state=open&per_page=100&page=2",
    ]);
  });

  it("uses the first assignee or the author and looks up distinct human owners together", async () => {
    const author = user("paper-lantern");
    const assignee = user("mara-vale");
    const bot = user("build-owl[bot]", "Bot");
    const authorOnly = { ...ghPr, user: author, assignees: [] };
    const assigned = { ...ghPr, user: author, assignees: [assignee, user("second-assignee")] };
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("/pulls?")) {
        return Response.json([assigned, authorOnly, { ...ghPr, user: bot }, assigned]);
      }
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { nodes: [
        { login: assignee.login, name: "Mara Vale" },
        { login: author.login, name: null },
      ] } });
    }) as typeof fetch;
    const requests: { query: string; variables: unknown }[] = [];

    const result = await listOpenPrs("acme/atlas", "profile-cache-token", fakeFetch);
    const mara = { name: "Mara Vale", login: assignee.login, avatarUrl: assignee.avatar_url, isBot: false };
    expect(result.map((pr) => pr.owner)).toEqual([
      mara,
      { name: "paper-lantern", login: author.login, avatarUrl: author.avatar_url, isBot: false },
      { name: "build-owl[bot]", login: bot.login, avatarUrl: bot.avatar_url, isBot: true },
      mara,
    ]);
    expect(requests).toEqual([{
      query: expect.stringContaining("nodes(ids: $ids)"),
      variables: { ids: [assignee.node_id, author.node_id] },
    }]);

    const cached = await listOpenPrs("acme/other", "profile-cache-token", fakeFetch);
    expect(cached).toEqual(result);
    expect(requests).toHaveLength(1);
  });

  it("keeps the list readable and pauses name lookups after a GitHub error", async () => {
    const author = user("paper-lantern");
    let lookups = 0;
    const fakeFetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/pulls?")) return Response.json([{ ...ghPr, user: author }]);
      lookups += 1;
      if (lookups === 1) return Response.json({ errors: [{ message: "Profile access denied" }] });
      return Response.json({ data: { nodes: [{ name: "Linden Park" }] } });
    }) as typeof fetch;

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const [pr] = await listOpenPrs("acme/atlas", "profile-backoff-token", fakeFetch);
      expect(pr?.owner).toEqual({
        name: author.login, login: author.login, avatarUrl: author.avatar_url, isBot: false,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("acme/atlas"), expect.objectContaining({
        message: expect.stringContaining("Profile access denied"),
      }));

      clock.mockReturnValue(1_000 + 2 * 60_000);
      const [duringBackoff] = await listOpenPrs("acme/other", "profile-backoff-token", fakeFetch);
      expect(duringBackoff?.owner).toEqual(pr?.owner);
      expect(lookups).toBe(1);

      clock.mockReturnValue(1_000 + 3 * 60_000);
      const [afterBackoff] = await listOpenPrs("acme/other", "profile-backoff-token", fakeFetch);
      expect(afterBackoff?.owner?.name).toBe("Linden Park");
      expect(lookups).toBe(2);
    } finally {
      clock.mockRestore();
      warn.mockRestore();
    }
  });

  it("issues exactly one request when the first page is already short and there are no profiles to look up", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify([ghPr]), { status: 200 });
    }) as typeof fetch;

    const prs = await listOpenPrs("acme/atlas", "tok", fakeFetch);

    expect(prs).toHaveLength(1);
    expect(calls).toBe(1);
  });
});

describe("setFileViewed", () => {
  const originalApiUrl = process.env.GANDER_GITHUB_API_URL;
  beforeEach(() => { delete process.env.GANDER_GITHUB_API_URL; });
  afterEach(() => {
    if (originalApiUrl === undefined) delete process.env.GANDER_GITHUB_API_URL;
    else process.env.GANDER_GITHUB_API_URL = originalApiUrl;
  });

  it.each([
    [true, "markFileAsViewed", "MarkFileAsViewedInput"],
    [false, "unmarkFileAsViewed", "UnmarkFileAsViewedInput"],
  ])("mirrors viewed=%s through %s", async (viewed, mutation, inputType) => {
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.github.com/graphql");
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok");
      const body = JSON.parse(String(init?.body)) as { query: string; variables: unknown };
      expect(body.query).toContain(`${mutation}(input: $input)`);
      expect(body.query).toContain(`$input: ${inputType}!`);
      expect(body.variables).toEqual({ input: { pullRequestId: "PR_123", path: "src/a.ts" } });
      return new Response(JSON.stringify({ data: { [mutation]: { clientMutationId: null } } }), { status: 200 });
    }) as typeof fetch;

    await setFileViewed("PR_123", "src/a.ts", viewed, "tok", fakeFetch);
  });

  it("surfaces GraphQL errors even when the HTTP request succeeds", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({
      errors: [{ message: "Resource not accessible by integration" }],
    }), { status: 200 })) as typeof fetch;

    await expect(setFileViewed("PR_123", "src/a.ts", true, "tok", fakeFetch)).rejects.toThrow(
      /Resource not accessible by integration/,
    );
  });

  it("surfaces HTTP errors with the response body", async () => {
    const fakeFetch = (async () => new Response("Bad credentials", { status: 401 })) as typeof fetch;
    await expect(setFileViewed("PR_123", "src/a.ts", true, "tok", fakeFetch)).rejects.toThrow(
      /401.*Bad credentials/s,
    );
  });

  it("redacts the credential from response errors and malformed JSON", async () => {
    const token = "fixture-secret";
    const refused = (async () => new Response(`Rejected ${token}`, { status: 401 })) as typeof fetch;
    const malformed = (async () => new Response(token, { status: 200 })) as typeof fetch;
    await expect(setFileViewed("PR_123", "a.ts", true, token, refused)).rejects.toThrow(/Rejected \[redacted\]/);
    await expect(setFileViewed("PR_123", "a.ts", true, token, malformed)).rejects.toThrow(/^GitHub returned invalid JSON$/);
  });

  it("classifies rate limits and server errors for retry but not authentication failures", async () => {
    const rateLimited = setFileViewed("PR_123", "src/a.ts", true, "tok", (async () =>
      new Response("slow down", { status: 429 })) as typeof fetch);
    await expect(rateLimited).rejects.toSatisfy(isRetryableGithubError);

    const unauthorized = setFileViewed("PR_123", "src/a.ts", true, "tok", (async () =>
      new Response("Bad credentials", { status: 401 })) as typeof fetch);
    await expect(unauthorized).rejects.not.toSatisfy(isRetryableGithubError);

    const rateLimited403 = setFileViewed("PR_123", "src/a.ts", true, "tok", (async () =>
      new Response("API rate limit exceeded", { status: 403 })) as typeof fetch);
    await expect(rateLimited403).rejects.toSatisfy(isRetryableGithubError);

    const badGateway = setFileViewed("PR_123", "src/a.ts", true, "tok", (async () =>
      new Response("Bad gateway", { status: 502 })) as typeof fetch);
    await expect(badGateway).rejects.toSatisfy(isRetryableGithubError);
  });

  it("retries GitHub's own GraphQL server faults but not refusals", async () => {
    const graphqlError = (message: string) => (async () =>
      new Response(JSON.stringify({ errors: [{ message }] }), { status: 200 })) as typeof fetch;

    await expect(setFileViewed("PR_123", "src/a.ts", true, "tok",
      graphqlError("Something went wrong while executing your query. Please include `ABCD:1234` when reporting this issue.")))
      .rejects.toSatisfy(isRetryableGithubError);
    await expect(setFileViewed("PR_123", "src/a.ts", true, "tok", graphqlError("Resource not accessible by integration")))
      .rejects.not.toSatisfy(isRetryableGithubError);
  });
});

describe("isPullRequestOpen", () => {
  const stateFetch = (node: unknown) => (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { query: string; variables: unknown };
    expect(body.query).toContain("... on PullRequest { state }");
    expect(body.variables).toEqual({ id: "PR_123" });
    return new Response(JSON.stringify({ data: { node } }), { status: 200 });
  }) as typeof fetch;

  it.each([
    [{ state: "OPEN" }, true],
    [{ state: "CLOSED" }, false],
    [{ state: "MERGED" }, false],
    [null, false],
  ])("reads %j as open=%s", async (node, open) => {
    expect(await isPullRequestOpen("PR_123", "tok", stateFetch(node))).toBe(open);
  });

  it("throws rather than guessing when GitHub cannot answer", async () => {
    await expect(isPullRequestOpen("PR_123", "tok", (async () =>
      new Response("Bad gateway", { status: 502 })) as typeof fetch)).rejects.toThrow(/502/);
  });
});

describe("getGithubAccount", () => {
  it("loads the account identity without retaining the token", async () => {
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.github.com/user");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok");
      return new Response(JSON.stringify({ login: "octocat" }), { status: 200 });
    }) as typeof fetch;

    await expect(getGithubAccount("tok", fakeFetch)).resolves.toEqual({
      apiUrl: "https://api.github.com",
      login: "octocat",
    });
  });
});

describe("resolveGithubToken", () => {
  const originalToken = process.env.GANDER_GITHUB_TOKEN;
  beforeEach(() => { delete process.env.GANDER_GITHUB_TOKEN; });
  afterEach(() => {
    if (originalToken === undefined) delete process.env.GANDER_GITHUB_TOKEN;
    else process.env.GANDER_GITHUB_TOKEN = originalToken;
  });

  it("selects credentials for each repository and skips a rejected helper token", async () => {
    const attempted: string[] = [];
    const execute = async (file: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv; input?: string }) => {
      if (options?.input) return { stdout: "username=reviewer\npassword=stale\n" };
      return { stdout: options?.env?.GH_REPO === "alpha/project" ? "alpha-token" : "beta-token" };
    };
    for (const repo of ["alpha/project", "beta/project"]) {
      const { token } = await resolveGithubToken(repo, undefined, execute, async (candidate: string) => {
        attempted.push(candidate);
        return candidate === `${repo.split("/")[0]}-token`;
      });
      expect(token).toBe(`${repo.split("/")[0]}-token`);
    }
    expect(attempted).toEqual(["stale", "alpha-token", "stale", "beta-token"]);
  });

  it("reads the remembered Git source again when the helper switches between valid accounts", async () => {
    let helperToken = "first-token";
    const execute = vi.fn(async (_file: string, _args: readonly string[], options?: { input?: string }) => {
      if (options?.input) return { stdout: `username=reviewer\npassword=${helperToken}\n` };
      throw new Error("gh unavailable");
    });
    const credentials = createGithubTokenResolver(execute);
    const attempts: string[] = [];
    const accounts = new Map([["first-token", "first-account"], ["second-token", "second-account"]]);
    const access = async (token: string) => {
      attempts.push(token);
      const account = accounts.get(token);
      if (!account) throw new GithubApiError("Repository forbidden", false, true);
      return account;
    };
    expect(await credentials.run("alpha/project", "stale-settings", access)).toBe("first-account");
    expect(attempts).toEqual(["stale-settings", "first-token"]);
    helperToken = "second-token";
    // Both tokens remain valid. Only re-reading Git can discover the account switch.
    expect(await credentials.run("alpha/project", "stale-settings", access)).toBe("second-account");
    expect(attempts).toEqual(["stale-settings", "first-token", "second-token"]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === "win32")("reads the remembered gh source again and forgets it on refusal", async () => {
    let ghToken = "first-token";
    let gitToken: string | undefined;
    const execute = vi.fn(async (_file: string, _args: readonly string[], options?: { input?: string }) => {
      if (options?.input) {
        if (gitToken) return { stdout: `username=reviewer\npassword=${gitToken}\n` };
        throw new Error("Git helper unavailable");
      }
      return { stdout: ghToken };
    });
    const credentials = createGithubTokenResolver(execute);
    const access = async (token: string) => {
      if (token === "refused-token") throw new GithubApiError("Repository forbidden", false, true);
      return token;
    };
    expect(await credentials.run("alpha/project", undefined, access)).toBe("first-token");
    ghToken = "second-token";
    expect(await credentials.run("alpha/project", undefined, access)).toBe("second-token");
    expect(execute).toHaveBeenCalledTimes(3);
    ghToken = "refused-token";
    gitToken = "git-token";
    expect(await credentials.run("alpha/project", undefined, access)).toBe("git-token");
    gitToken = "new-git-token";
    expect(await credentials.run("alpha/project", undefined, access)).toBe("new-git-token");
    expect(execute).toHaveBeenCalledTimes(6);
  });

  it("preserves an account mismatch when no credential for that account is available", async () => {
    const credentials = createGithubTokenResolver(async () => ({ stdout: "wrong-account-token" }));
    await expect(credentials.run("alpha/project", "other-settings-token", async () => {
      throw new GithubAccountMismatchError("Waiting for original account");
    })).rejects.toBeInstanceOf(GithubAccountMismatchError);
  });

  it("reports a timeout as retryable if no other credential answers", async () => {
    const credentials = createGithubTokenResolver(async (_file, _args, options) => {
      if (options?.input) throw new GithubApiError("Credential command timed out", true);
      throw new Error("gh unavailable");
    });
    const result = credentials.run("alpha/project", undefined, async () => "ok");
    await expect(result).rejects.toThrow(/sign-in did not answer for alpha\/project/);
    await expect(result).rejects.toSatisfy(isRetryableGithubError);
  });

  it("does not fall through an explicit environment override", async () => {
    process.env.GANDER_GITHUB_TOKEN = "env-tok";
    const execute = vi.fn(async () => ({ stdout: "other-token" }));
    const credentials = createGithubTokenResolver(execute);
    await expect(credentials.run("alpha/project", "settings-tok", async () => {
      throw new GithubApiError("Repository forbidden", false, true);
    })).rejects.toThrow(/alpha\/project.*Repository forbidden/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("uses real Git owner-specific credential usernames and scoped GitHub access", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gander-credentials-"));
    const config = join(dir, "gitconfig");
    const store = join(dir, "credentials");
    writeFileSync(store, "https://alpha-account:alpha-fixture@github.com\nhttps://beta-account:beta-fixture@github.com\n", { mode: 0o600 });
    writeFileSync(config, `[credential]\n  helper = store --file=\"${store.replaceAll("\\", "/")}\"\n  useHttpPath = false\n[credential "https://github.com/alpha"]\n  username = alpha-account\n[credential "https://github.com/beta"]\n  username = beta-account\n[credential "https://github.com/missing"]\n  username = missing-account\n`);
    const emptyConfig = join(dir, "empty");
    writeFileSync(emptyConfig, "");
    const github = await GithubServer.start();
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    vi.stubEnv("GIT_CONFIG_SYSTEM", emptyConfig);
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    vi.stubEnv("GANDER_GITHUB_API_URL", github.url);
    if (process.platform !== "win32") vi.stubEnv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    // Only run real Git, with the invented credentials above. Never invoke a developer's gh login.
    const fallbackRepos: string[] = [];
    let wrongOwnerCredentialReturned = false;
    const execute = (file: string, args: readonly string[], options?: { env: NodeJS.ProcessEnv; input?: string }) => {
      if (!options?.input) {
        if (options?.env.GH_REPO === "unconfigured/project") {
          fallbackRepos.push(options.env.GH_REPO);
          return Promise.resolve({ stdout: "unconfigured-fixture" });
        }
        return Promise.reject(new Error("gh unavailable in fixture"));
      }
      expect(options.env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(options.env.GCM_INTERACTIVE).toBe("never");
      return new Promise<{ stdout: string }>((resolve, reject) => {
        const child = execFile(file, args, { env: options.env, timeout: 5000 }, (error, stdout) => {
          if (error) reject(new Error("Credential helper failed"));
          else {
            if (options.env.GH_REPO === "unconfigured/project") {
              wrongOwnerCredentialReturned = /password=(?:alpha|beta)-fixture/.test(stdout);
            }
            resolve({ stdout });
          }
        });
        child.stdin?.end(options.input);
      });
    };
    const credentials = createGithubTokenResolver(execute);
    try {
      for (const [repo, token] of [["alpha/project", "alpha-fixture"], ["beta/project", "beta-fixture"], ["alpha/another", "alpha-fixture"]] as const) {
        github.register(repo, [{ number: 1, title: repo, baseSha: "a", headSha: "b" }]);
        github.requireToken(repo, token);
        const prs = await credentials.run(repo, "stale-settings", (candidate) => listOpenPrs(repo, candidate));
        expect(prs.map((pr) => pr.title)).toEqual([repo]);
        await credentials.run(repo, "stale-settings", (candidate) => setFileViewed(prs[0]!.githubId, "a.ts", true, candidate));
        expect(github.isViewed(repo, "a.ts")).toBe(true);
      }
      github.register("unconfigured/project", [{ number: 1, title: "Unconfigured owner", baseSha: "a", headSha: "b" }]);
      github.requireToken("unconfigured/project", "unconfigured-fixture");
      const unconfigured = await credentials.run("unconfigured/project", undefined, (token) => listOpenPrs("unconfigured/project", token));
      expect(unconfigured.map((pr) => pr.title)).toEqual(["Unconfigured owner"]);
      expect(wrongOwnerCredentialReturned).toBe(true);
      expect(fallbackRepos).toEqual(["unconfigured/project"]);
      const started = Date.now();
      await expect(credentials.run("missing/project", undefined, (token) => listOpenPrs("missing/project", token)))
        .rejects.toThrow(/No GitHub token with access to missing\/project/);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      vi.unstubAllEnvs();
      await github.close();
    }
  }, 15000);

  it("prefers the explicit environment token without consulting gh", async () => {
    process.env.GANDER_GITHUB_TOKEN = "env-tok";
    expect((await resolveGithubToken("alpha/project", undefined, async () => { throw new Error("gh must not run"); })).token).toBe("env-tok");
  });

  it.skipIf(process.platform === "win32")("returns the trimmed output of `gh auth token` when it succeeds", async () => {
    const fakeExecFile = async (file: string, args: readonly string[], options?: { input?: string }) => {
      if (options?.input) throw new Error("No Git credential helper");
      expect(file).toBe("gh");
      expect(args).toEqual(["auth", "token"]);
      return { stdout: "gh-tok\n" };
    };
    expect((await resolveGithubToken("alpha/project", undefined, fakeExecFile)).token).toBe("gh-tok");
  });

  it("prefers a configured token over spawning gh", async () => {
    const fakeExecFile = async () => { throw new Error("gh must not run"); };
    expect((await resolveGithubToken("alpha/project", "config-tok", fakeExecFile)).token).toBe("config-tok");
  });

  it.skipIf(process.platform === "win32")("finds gh in Homebrew when PATH does not have it", async () => {
    // What a GUI launch looks like: PATH is /usr/bin:/bin, so the bare name resolves to
    // nothing while the binary is sitting in Homebrew's directory.
    const tried: string[] = [];
    const fakeExecFile = async (file: string) => {
      tried.push(file);
      if (file !== "/opt/homebrew/bin/gh") throw new Error("command not found");
      return { stdout: "brew-tok\n" };
    };
    expect((await resolveGithubToken("alpha/project", undefined, fakeExecFile)).token).toBe("brew-tok");
    expect(tried).toEqual(["git", "gh", join(homedir(), ".local", "share", "mise", "shims", "gh"), "/opt/homebrew/bin/gh"]);
  });

  it.skipIf(process.platform === "win32")("finds gh in the mise shim directory when nothing else has it", async () => {
    // A version-manager install: no package manager put a binary anywhere on the list,
    // and the GUI launch's PATH cannot see the shim directory either.
    const shim = join(homedir(), ".local", "share", "mise", "shims", "gh");
    const fakeExecFile = async (file: string) => {
      if (file !== shim) throw new Error("command not found");
      return { stdout: "mise-tok\n" };
    };
    expect((await resolveGithubToken("alpha/project", undefined, fakeExecFile)).token).toBe("mise-tok");
  });

  it("says where to put a token when there is none anywhere", async () => {
    const fakeExecFile = async () => { throw new Error("gh not found"); };
    await expect(resolveGithubToken("alpha/project", undefined, fakeExecFile)).rejects.toThrow(
      /Settings.*Connection.*gh auth login/s,
    );
  });
});
