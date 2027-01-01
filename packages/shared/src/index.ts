import { z } from "zod";

/** The service API version this workspace implements and the desktop app understands. */
/**
 * The version of the wire contract between the app and the service, checked when the app
 * connects.
 *
 * **Bump this in the same change that alters the contract** — a route added or removed, a
 * field a response gains that the app relies on, a payload shape the service starts
 * requiring. It is the only thing that lets a running app tell a service that is behind it
 * from one that is level with it. Leaving it alone means a stale service answers "the
 * version you wanted", and the mismatch surfaces later as a 404 in the middle of a review.
 *
 * Not the app's release version: releases happen far more often than the contract moves.
 */
export const SERVICE_VERSION = "0.11.4";

export const FileStatusSchema = z.enum(["A", "M", "D", "R"]);
export type FileStatus = z.infer<typeof FileStatusSchema>;

export const FileCheckoffSchema = z.object({
  path: z.string().min(1),
  checked: z.boolean(),
  baseHash: z.string().nullable(),
  headHash: z.string().nullable(),
  checkedAt: z.string().nullable(),
  machine: z.string().nullable(),
});
export type FileCheckoff = z.infer<typeof FileCheckoffSchema>;

export const RepoIdSchema = z.string().regex(/^[^/\s\u0000-\u001f\u007f-\u009f]+\/[^/\s\u0000-\u001f\u007f-\u009f]+(?![\s\S])/);
export const PrNumberSchema = z.number().int().positive();
export const RevisionSchema = z.number().int().nonnegative();
export const HeadShaSchema = z.string().regex(/^[0-9a-f]{40}(?![\s\S])/);
const attribution = /^[^\s\u0000-\u001f\u007f-\u009f](?:[^\u0000-\u001f\u007f-\u009f]*[^\s\u0000-\u001f\u007f-\u009f])?(?![\s\S])/;
export const PutHandoffSchema = z.strictObject({
  expectedRevision: RevisionSchema,
  headSha: HeadShaSchema,
  by: z.string().min(1).max(128).regex(attribution),
  message: z.string().min(1).max(280).regex(attribution).nullable(),
});
export type PutHandoff = z.infer<typeof PutHandoffSchema>;
export const HandoffSchema = PutHandoffSchema.omit({ expectedRevision: true }).extend({
  revision: RevisionSchema, at: z.iso.datetime({ precision: 3 }),
});
export const HandoffStateSchema = z.strictObject({ revision: RevisionSchema, handoff: HandoffSchema.nullable() });
export type HandoffState = z.infer<typeof HandoffStateSchema>;
export const FinishSchema = z.strictObject({
  headSha: HeadShaSchema, baseSha: HeadShaSchema, handoffRevision: RevisionSchema.nullable(),
  at: z.iso.datetime({ precision: 3 }),
  files: z.array(FileCheckoffSchema.pick({ path: true, baseHash: true, headHash: true })),
});
export type Finish = z.infer<typeof FinishSchema>;
export const PutFinishSchema = z.strictObject({
  expectedReviewVersion: RevisionSchema, headSha: HeadShaSchema, baseSha: HeadShaSchema,
  paths: z.array(FileCheckoffSchema.shape.path).max(10000),
}).refine(({ paths }) => new Set(paths).size === paths.length, "Duplicate Finish paths");
export type PutFinish = z.infer<typeof PutFinishSchema>;
export const ReopenFinishSchema = z.strictObject({ expectedReviewVersion: RevisionSchema });
export const InboxRequestSchema = z.strictObject({ repositories: z.array(z.strictObject({
  repoId: RepoIdSchema, prNumbers: z.array(PrNumberSchema).min(1).max(500),
})).min(1).max(50) }).refine(({ repositories }) =>
  repositories.reduce((n, repo) => n + repo.prNumbers.length, 0) <= 500 &&
  new Set(repositories.map(repo => repo.repoId)).size === repositories.length &&
  repositories.every(repo => new Set(repo.prNumbers).size === repo.prNumbers.length),
  "Duplicate repository or PR number, or more than 500 PR numbers");
export type InboxRequest = z.infer<typeof InboxRequestSchema>;
export const InboxEntrySchema = z.strictObject({
  repoId: RepoIdSchema, prNumber: PrNumberSchema, files: z.array(FileCheckoffSchema),
  addressedNoteIds: z.array(PrNumberSchema), inProgressNoteIds: z.array(PrNumberSchema), waitingNoteIds: z.array(PrNumberSchema),
  handoffState: HandoffStateSchema, finish: FinishSchema.nullable(), reviewVersion: RevisionSchema,
});
export type InboxEntry = z.infer<typeof InboxEntrySchema>;
export const InboxResponseSchema = z.strictObject({ entries: z.array(InboxEntrySchema) });
export const HandoffReviewSchema = PutHandoffSchema.extend({ repoId: RepoIdSchema, prNumber: PrNumberSchema });
export const WithdrawHandoffSchema = z.strictObject({ repoId: RepoIdSchema, prNumber: PrNumberSchema, expectedRevision: RevisionSchema });

export const ConditionalUncheckSchema = FileCheckoffSchema.extend({
  checked: z.literal(true),
});
export type ConditionalUncheck = z.infer<typeof ConditionalUncheckSchema>;

export const CheckoffConflictSchema = z.object({
  error: z.string(),
  current: FileCheckoffSchema.nullable(),
});

export const CheckConflictSchema = CheckoffConflictSchema.extend({ path: z.string().min(1) });

export const ReviewStateSchema = z.object({
  repoId: z.string().regex(/^[^/]+\/[^/]+$/),
  prNumber: z.number().int().positive(),
  files: z.array(FileCheckoffSchema),
});
export type ReviewState = z.infer<typeof ReviewStateSchema>;

export const PutFileStateSchema = z.discriminatedUnion("checked", [
  z.object({
    checked: z.literal(true),
    path: z.string().min(1),
    baseHash: z.string().nullable(),
    headHash: z.string().nullable(),
    baseContent: z.string().nullable(),
    headContent: z.string().nullable(),
    machine: z.string().min(1),
    expected: FileCheckoffSchema.nullable().optional(),
  }),
  z.object({ checked: z.literal(false), path: z.string().min(1) }),
]);
export type PutFileState = z.infer<typeof PutFileStateSchema>;
export const PutFileStatesSchema = z.object({ files: z.array(PutFileStateSchema).min(1).max(500) });

export const NoteStateSchema = z.enum(["open", "in_progress", "addressed", "resolved"]);
export type NoteState = z.infer<typeof NoteStateSchema>;

export const NoteSourceContextSchema = z.object({
  /** 1-based line number of the first captured line. */
  startLine: z.number().int().positive(),
  /** Immutable lines from the head revision the reviewer was reading. */
  lines: z.array(z.string()).min(1),
});
export type NoteSourceContext = z.infer<typeof NoteSourceContextSchema>;

export const NoteSchema = z.object({
  /** Stable database key used by the service API and MCP mutations. */
  id: z.number().int().positive(),
  /** Immutable, never-reused conversational handle scoped to this pull request. */
  number: z.number().int().positive(),
  /** null for a note about the pull request as a whole rather than one file. */
  path: z.string().nullable(),
  /** 1-based line in the head revision, stamped when a line was selected at capture. */
  line: z.number().int().positive().nullable(),
  text: z.string().min(1),
  state: NoteStateSchema,
  /** Head the branch was at when the note was captured. */
  headSha: z.string().nullable(),
  /** Source surrounding the selected line, captured before the branch can move. */
  sourceContext: NoteSourceContextSchema.nullable(),
  /** Why an in-progress note is waiting for the reviewer. */
  inProgressNote: z.string().nullable(),
  /** Commit an agent named when it marked the note addressed. */
  commitRef: z.string().nullable(),
  /** One-line summary an agent left when it marked the note addressed. */
  summary: z.string().nullable(),
  createdAt: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

export const NewNoteSchema = z.object({
  path: z.string().min(1).nullable(),
  line: z.number().int().positive().nullable(),
  text: z.string().min(1),
  /** Head the branch was at when this was captured, so a moved line can be spotted later. */
  headSha: z.string().min(1).nullable(),
  /** Source surrounding the selected line, captured from the same head revision. */
  sourceContext: NoteSourceContextSchema.nullable(),
});
export type NewNote = z.infer<typeof NewNoteSchema>;

export const UpdateNoteSchema = z.object({
  text: z.string().min(1).optional(),
  state: NoteStateSchema.optional(),
}).refine((input) => input.text !== undefined || input.state !== undefined, {
  message: "text or state is required",
});
export type UpdateNote = z.infer<typeof UpdateNoteSchema>;

/** What the service remembers about a pull request, so agents can be told which one they are on. */
export const PrContextSchema = z.object({
  headRef: z.string().min(1),
  title: z.string(),
  headSha: z.string().min(1),
  /** Shared by every pull request in a GitHub stack; null when the pull request stands alone. */
  stackId: z.number().int().positive().nullable(),
  stackSize: z.number().int().positive().nullable(),
  stackPosition: z.number().int().positive().nullable(),
});
export type PrContext = z.infer<typeof PrContextSchema>;

export const MarkAddressedSchema = z.object({
  commitRef: z.string().min(1).nullable(),
  summary: z.string().min(1).nullable(),
});
export type MarkAddressed = z.infer<typeof MarkAddressedSchema>;

export const MarkInProgressSchema = z.object({
  note: z.string().min(1).nullable(),
});
export type MarkInProgress = z.infer<typeof MarkInProgressSchema>;

/** Desktop list metadata. The service stores only the separate PrContext payload. */
export interface PrOwner {
  name: string;
  login: string;
  avatarUrl: string | null;
  isBot: boolean;
}

export interface PrSummary {
  owner: PrOwner | null;
  /** GitHub's global node ID, required by file-viewed GraphQL mutations. */
  githubId: string;
  number: number;
  title: string;
  body: string;
  draft: boolean;
  baseRef: string;
  /** The pull request's own branch. Lets the service resolve branch -> PR for agents. */
  headRef: string;
  /** Position in a GitHub stacked pull request, or null when the pull request stands alone. */
  stack: { id: number; size: number; position: number } | null;
  baseSha: string;
  headSha: string;
}

export interface ReviewProgress { done: number; total: number; }

/** GitHub's pull request summary joined with content-derived review progress. */
export interface PrListItem extends PrSummary {
  /** null until at least one file has a retained review snapshot. */
  reviewProgress: ReviewProgress | null;
}

export interface RepoEntry {
  /** The review server selected at registration; absent until one is configured. */
  serverId?: string;
  /** "claim" when that server alone said it covers this repository; otherwise chosen. */
  serverSource?: "claim" | "choice";
  repoId: string;
  url: string;
  /** A machine-local checkout used to discover worktrees. Never sent to the review service. */
  localPath: string;
}

export interface ChangedFile {
  path: string;
  /** Original path at the merge base when this file is a rename. */
  basePath?: string;
  status: FileStatus;
  baseContent: string | null;
  headContent: string | null;
  baseHash: string | null;
  headHash: string | null;
}

export interface PrFile extends ChangedFile {
  /** Service state the displayed checkoff was based on. */
  checkoff?: FileCheckoff | null;
  /** A newer mismatched checkoff was observed without reloading the diff. */
  checkoffStale?: boolean;
  /** This mismatched snapshot was read before the displayed Git revision was verified. */
  checkoffBasisVerified?: boolean;
  checked: boolean;
  changedSince: boolean;
}

export interface PrView {
  /** Desktop IPC identity; never sent to the review service. */
  reviewSessionId?: string;
  /** Stable desktop identity for the server that owns the review and its drafts. */
  reviewServerKey?: string;
  /** The Git commit that supplied the displayed head-side blobs. */
  reviewHeadSha?: string;
  /** Desktop IPC marks a cached fallback so a healthy probe cannot pass it off as a fresh read. */
  serviceStateFresh?: false;
  pr: PrSummary;
  /** GitHub lifecycle of a review whose diff is still available in this session. */
  closedAs?: "merged" | "closed";
  /** The retained diff of a terminal PR differs from its final head or base branch. */
  diffOutdated?: boolean;
  files: PrFile[];
  notes: Note[];
}

export interface LocalWorktree {
  path: string;
  headSha: string;
  branch: string | null;
  locked: boolean;
}

export interface LocalView {
  worktree: LocalWorktree;
  defaultBranch: string;
  mergeBaseSha: string;
  files: ChangedFile[];
}

/** A path in the selected worktree's complete, git-aware Explorer. */
export interface LocalFileEntry {
  path: string;
  kind: "directory" | "file";
}

/** One lazily-read worktree file. Local browsing never creates review state. */
export interface LocalFile {
  path: string;
  content: string | null;
  hash: string;
  binary: boolean;
}

/** "https://github.com/o/r(.git)" | "git@github.com:o/r(.git)" -> "o/r" */
export function repoIdFromUrl(url: string): string {
  const m =
    url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/) ??
    url.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/) ??
    url.match(/^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!m) throw new Error(`Not a GitHub repository URL: ${url}`);
  return `${m[1]}/${m[2]}`;
}

/**
 * A server's answer to "do you cover this repository?", asked with the full git remote so a
 * fork and its upstream can belong to different servers. Services before 0.11 have no
 * such route, and the app treats that as no claim.
 */
export const RepositoryClaimSchema = z.object({ claimed: z.boolean() });
export type RepositoryClaim = z.infer<typeof RepositoryClaimSchema>;

/** The repository owners a self-hosted service covers; "everything" claims any repository. */
export type ClaimScope = "everything" | string[];

/**
 * Reads the service's `GANDER_CLAIM_OWNERS` setting: a comma-separated list of repository
 * owners. Unset, empty or `*` covers everything, which is what a service did before claims
 * existed, so an upgraded server changes nothing for repositories already assigned to it.
 */
export function parseClaimScope(raw: string | undefined): ClaimScope {
  const owners = (raw ?? "").split(",").map((owner) => owner.trim()).filter(Boolean);
  if (owners.length === 0 || owners.includes("*")) return "everything";
  for (const owner of owners) {
    if (/[\s/]/.test(owner)) throw new Error(`GANDER_CLAIM_OWNERS: "${owner}" is not a repository owner`);
  }
  return owners;
}

/** Whether a service with this scope claims the repository behind `remote`. */
export function claimsRemote(scope: ClaimScope, remote: string): boolean {
  let repoId: string;
  try { repoId = repoIdFromUrl(remote); } catch { return false; }
  return claimsRepoId(scope, repoId);
}

/** Whether a service with this scope claims the "owner/name" repository. */
export function claimsRepoId(scope: ClaimScope, repoId: string): boolean {
  if (scope === "everything") return true;
  const owner = repoId.split("/")[0]!.toLowerCase();
  return scope.some((entry) => entry.toLowerCase() === owner);
}

/** A repository, and optionally a pull request in it, that the app was asked to open. */
export const OpenTargetSchema = z.object({
  repoId: z.string().regex(/^[^/]+\/[^/]+$/),
  prNumber: z.number().int().positive().nullable(),
});
export type OpenTarget = z.infer<typeof OpenTargetSchema>;

/**
 * The sentence a connection failure produces, in one place because the renderer
 * recognizes it by shape. When the health poll recovers, the banner clears itself
 * only for a reason that was a reach failure — so a producer wording this
 * differently would leave a stale banner on screen with nothing to dismiss it, and
 * no test would fail. Build it here, and ask here whether a message is one.
 */
export const unreachableReason = (base: string, detail: string): string => `Could not reach ${base}: ${detail}`;

/** Whether `message` is an `unreachableReason` for an http(s) service. */
export const isUnreachableReason = (message: string): boolean =>
  /^Could not reach https?:\/\/\S+: [^\n]+$/.test(message);
