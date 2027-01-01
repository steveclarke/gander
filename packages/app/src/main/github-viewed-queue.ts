import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export interface GithubAccount {
  apiUrl: string;
  login: string;
}

/** The original account is unavailable; preserve its mark until the reviewer signs in again. */
export class GithubAccountMismatchError extends Error {}

export interface GithubViewedSyncStatus {
  pending: number;
  failed: number;
  message: string | null;
}

const AccountSchema = z.object({ apiUrl: z.string().url(), login: z.string().min(1) }).strict();
const JobSchema = z.object({
  account: AccountSchema,
  repoId: z.string().min(1).optional(),
  pullRequestId: z.string().min(1),
  path: z.string().min(1),
  viewed: z.boolean(),
  revision: z.number().int().positive(),
  // Absent from queues written before jobs expired. Such a job is never newer than its
  // first scheduled attempt, so that stands in for when it was queued.
  createdAt: z.number().int().nonnegative().optional(),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.number().int().nonnegative(),
  state: z.enum(["pending", "waiting_account", "failed"]),
  error: z.string().nullable(),
}).strict();
const QueueFileSchema = z.object({ version: z.literal(1), jobs: z.array(JobSchema) }).strict();
type Job = z.infer<typeof JobSchema> & { createdAt: number };

/**
 * How long a mark keeps being retried. GitHub's Viewed state is a convenience mirror of
 * the Gander review, which is already saved; a week-old mark GitHub still refuses is not
 * worth a permanent warning.
 */
const ACCOUNT_WAIT_MS = 60 * 60 * 1000;
export const MAX_JOB_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface GithubViewedQueue {
  enqueue(account: GithubAccount, pullRequestId: string, paths: string[], viewed: boolean, repoId: string): void;
  /** A successful review operation has confirmed this repository and account. */
  wakeAccount(account: GithubAccount, repoId: string): void;
  start(): void;
  stop(): void;
  retryFailed(): void;
  /** Forget the failed marks. The Gander review keeps them; only the GitHub mirror is dropped. */
  dismissFailed(): void;
  status(): GithubViewedSyncStatus;
}

interface QueueDeps {
  path: string;
  resolveRepository?(job: Pick<Job, "account" | "pullRequestId">): Promise<string>;
  send(job: Pick<Job, "account" | "repoId" | "pullRequestId" | "path" | "viewed">): Promise<void>;
  /** Whether the pull request can still take Viewed marks: false once it is closed or merged. */
  pullRequestOpen(job: Pick<Job, "account" | "repoId" | "pullRequestId">): Promise<boolean>;
  retryable(error: unknown): boolean;
  onStatus(status: GithubViewedSyncStatus): void;
  now?: () => number;
  retryDelay?: (attempts: number) => number;
}

const sameAccount = (left: GithubAccount, right: GithubAccount): boolean =>
  left.apiUrl === right.apiUrl && left.login === right.login;
const sameTarget = (left: Job, account: GithubAccount, pullRequestId: string, path: string): boolean =>
  sameAccount(left.account, account) && left.pullRequestId === pullRequestId && left.path === path;
const sameRepositoryAccount = (left: Job, right: Pick<Job, "repoId" | "account" | "pullRequestId">): boolean =>
  sameAccount(left.account, right.account) && (right.repoId ? left.repoId === right.repoId
    : !left.repoId && left.pullRequestId === right.pullRequestId);

function loadJobs(path: string): Job[] {
  if (!existsSync(path)) return [];
  const parsed = QueueFileSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".") || "queue"}: ${issue.message}`).join(", ");
    throw new Error(`Invalid GitHub Viewed queue at ${path}: ${detail}`);
  }
  return parsed.data.jobs.map((job) => ({ ...job, createdAt: job.createdAt ?? job.nextAttemptAt }));
}

function saveJobs(path: string, jobs: Job[]): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, jobs }, null, 2) + "\n", { mode: 0o600 });
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function createGithubViewedQueue(deps: QueueDeps): GithubViewedQueue {
  const now = deps.now ?? Date.now;
  const retryDelay = deps.retryDelay ?? ((attempts: number) => Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 300_000));
  let jobs = loadJobs(deps.path);
  let revision = jobs.reduce((largest, job) => Math.max(largest, job.revision), 0);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let stopped = true;

  function status(): GithubViewedSyncStatus {
    const pending = jobs.filter((job) => job.state !== "failed").length;
    const failures = jobs.filter((job) => job.state === "failed");
    const first = failures[0];
    return {
      pending,
      failed: failures.length,
      message: first
        ? `GitHub Viewed sync failed for ${first.path}: ${first.error ?? "Unknown error"}. The Gander review is saved.`
        : null,
    };
  }

  function publish(): void {
    deps.onStatus(status());
  }

  function persist(): void {
    saveJobs(deps.path, jobs);
    publish();
  }

  function expireWaiting(): boolean {
    const previousCount = jobs.length;
    jobs = jobs.filter((job) => job.state !== "waiting_account" || now() - job.createdAt <= MAX_JOB_AGE_MS);
    return jobs.length !== previousCount;
  }

  function wakeWaiting(account: GithubAccount, repoId: string): boolean {
    let changed = expireWaiting();
    for (const job of jobs) {
      if (job.state !== "waiting_account" || job.repoId !== repoId || !sameAccount(job.account, account)) continue;
      job.state = "pending";
      job.attempts = 0;
      job.nextAttemptAt = now();
      job.error = null;
      changed = true;
    }
    return changed;
  }

  function resetDeferred(): void {
    expireWaiting();
    for (const job of jobs) {
      if (job.state === "pending") continue;
      job.state = "pending";
      job.attempts = 0;
      job.nextAttemptAt = now();
      job.error = null;
    }
  }

  // A failure is the moment to ask whether the mark is still worth sending. Not knowing
  // (GitHub unreachable) keeps the job: dropping it is only for a definite answer.
  async function abandoned(job: Job): Promise<boolean> {
    if (now() - job.createdAt > MAX_JOB_AGE_MS) return true;
    try {
      return !(await deps.pullRequestOpen(job));
    } catch {
      return false;
    }
  }

  function schedule(delay = 0): void {
    if (stopped) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void drain();
    }, delay);
  }

  async function drain(): Promise<void> {
    if (stopped || running) return;
    running = true;
    let scheduleAfter: number | null = null;
    try {
      if (expireWaiting()) persist();
      if (!jobs.some((job) => job.state !== "failed")) {
        publish();
        return;
      }
      const candidates = jobs.filter((job) => job.state !== "failed")
        .sort((left, right) => left.nextAttemptAt - right.nextAttemptAt);
      const job = candidates[0];
      if (!job) return;
      const wait = job.nextAttemptAt - now();
      if (wait > 0) {
        scheduleAfter = wait;
        return;
      }

      const snapshot = { ...job, account: { ...job.account } };
      try {
        if (!snapshot.repoId && deps.resolveRepository) {
          snapshot.repoId = await deps.resolveRepository(snapshot);
          const current = jobs.find((candidate) => candidate.revision === snapshot.revision);
          if (!current) { scheduleAfter = 0; return; }
          current.repoId = snapshot.repoId;
          persist();
        }
        await deps.send(snapshot);
        jobs = jobs.filter((candidate) => !(sameTarget(candidate, snapshot.account, snapshot.pullRequestId, snapshot.path)
          && candidate.revision === snapshot.revision));
        persist();
        scheduleAfter = 0;
      } catch (error) {
        if (error instanceof GithubAccountMismatchError) {
          // One unavailable account defers every pending mark for the same repository
          // and account until the next round, including new toggles saved in flight.
          const nextAttemptAt = now() + ACCOUNT_WAIT_MS;
          for (const candidate of jobs) {
            if (candidate.state === "failed" || !sameRepositoryAccount(candidate, snapshot)) continue;
            candidate.state = "waiting_account";
            candidate.error = null;
            candidate.nextAttemptAt = nextAttemptAt;
          }
          expireWaiting();
          persist();
          scheduleAfter = 0;
          return;
        }
        const drop = await abandoned(snapshot);
        const current = jobs.find((candidate) => sameTarget(candidate, snapshot.account, snapshot.pullRequestId, snapshot.path));
        if (!current || current.revision !== snapshot.revision) {
          scheduleAfter = 0;
          return;
        }
        if (drop) {
          jobs = jobs.filter((candidate) => candidate !== current);
          persist();
          scheduleAfter = 0;
          return;
        }
        current.attempts += 1;
        current.error = (error as Error).message;
        if (deps.retryable(error)) {
          current.nextAttemptAt = now() + retryDelay(current.attempts);
          scheduleAfter = 0;
        } else {
          current.state = "failed";
          scheduleAfter = 0;
        }
        persist();
      }
    } finally {
      running = false;
      if (scheduleAfter !== null) schedule(scheduleAfter);
    }
  }

  return {
    enqueue(account, pullRequestId, paths, viewed, repoId) {
      wakeWaiting(account, repoId);
      for (const path of paths) {
        jobs = jobs.filter((job) => !sameTarget(job, account, pullRequestId, path));
        jobs.push({
          account: { ...account }, repoId, pullRequestId, path, viewed,
          revision: ++revision, createdAt: now(), attempts: 0,
          nextAttemptAt: now(), state: "pending", error: null,
        });
      }
      persist();
      schedule();
    },
    wakeAccount(account, repoId) {
      if (wakeWaiting(account, repoId)) {
        persist();
        schedule();
      }
    },
    start() {
      stopped = false;
      // Each launch gives failed marks and account-waiting marks another try,
      // since the outage or sign-in behind them may have changed.
      if (jobs.some((job) => job.state !== "pending")) {
        resetDeferred();
        persist();
      } else {
        publish();
      }
      schedule();
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    retryFailed() {
      resetDeferred();
      persist();
      schedule();
    },
    dismissFailed() {
      jobs = jobs.filter((job) => job.state !== "failed");
      persist();
    },
    status,
  };
}
