import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { getGithubAccount, isPullRequestOpen, isRetryableGithubError, listOpenPrs, resolveGithubToken, setFileViewed } from "./github.js";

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

  it("prefers the explicit environment token without consulting gh", async () => {
    process.env.GANDER_GITHUB_TOKEN = "env-tok";
    expect(await resolveGithubToken(undefined, async () => { throw new Error("gh must not run"); })).toBe("env-tok");
  });

  it.skipIf(process.platform === "win32")("returns the trimmed output of `gh auth token` when it succeeds", async () => {
    const fakeExecFile = async (file: string, args: readonly string[]) => {
      expect(file).toBe("gh");
      expect(args).toEqual(["auth", "token"]);
      return { stdout: "gh-tok\n" };
    };
    expect(await resolveGithubToken(undefined, fakeExecFile)).toBe("gh-tok");
  });

  it("prefers a configured token over spawning gh", async () => {
    const fakeExecFile = async () => { throw new Error("gh must not run"); };
    expect(await resolveGithubToken("config-tok", fakeExecFile)).toBe("config-tok");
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
    expect(await resolveGithubToken(undefined, fakeExecFile)).toBe("brew-tok");
    expect(tried).toEqual(["gh", "/opt/homebrew/bin/gh"]);
  });

  it.skipIf(process.platform === "win32")("finds gh in the mise shim directory when nothing else has it", async () => {
    // A version-manager install: no package manager put a binary anywhere on the list,
    // and the GUI launch's PATH cannot see the shim directory either.
    const shim = join(homedir(), ".local", "share", "mise", "shims", "gh");
    const fakeExecFile = async (file: string) => {
      if (file !== shim) throw new Error("command not found");
      return { stdout: "mise-tok\n" };
    };
    expect(await resolveGithubToken(undefined, fakeExecFile)).toBe("mise-tok");
  });

  it("says where to put a token when there is none anywhere", async () => {
    const fakeExecFile = async () => { throw new Error("gh not found"); };
    await expect(resolveGithubToken(undefined, fakeExecFile)).rejects.toThrow(
      /Settings.*Connection.*gh auth login/s,
    );
  });
});
