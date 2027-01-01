# The Gander protocol

The Gander app talks to a review server over HTTP, and agents talk to the same
server over MCP. This document describes both, for anyone writing a server or a
client. It describes contract **0.11.4**.

The source of truth is the code:

- `packages/shared/src/index.ts` defines every payload as a Zod schema;
- `packages/service/contract.json` is a generated snapshot of the routes, the
  JSON Schemas of those payloads and the MCP tools. A test fails when the running
  service and the snapshot disagree.

## The model

The app derives everything it shows from Git and GitHub: clones, diffs, pull
request lists. The server keeps only what the reviewer authors, keyed by
repository and pull request:

- **checkoffs**: one per file, recording whether the reviewer has checked it and
  the content it was checked against;
- **snapshots**: the two sides of the diff at the time of the checkoff, used to
  show what changed since the review;
- **notes**: remarks the reviewer leaves for an agent, on a line, a file or the
  whole pull request;
- **pull request context**: branch, title, head commit and stack position,
  recorded by the app so an agent can be told which pull request it is on.

A checkoff is content-based. It stores the SHA-256 (lowercase hex) of the raw
bytes of each side of the diff. A file stays checked while its content matches,
so a rebase or force-push does not disturb a review. When the content changes,
the app shows the file as unchecked and diffs the new content against the
snapshot. Un-checking a file keeps its hashes and snapshot: a missing snapshot
means "never reviewed", not "unchanged".

## Versioning

`GET /healthz` returns the server's contract version. The app compares it with
the version it was built for, `SERVICE_VERSION`:

| Server version | The app |
|---|---|
| The same, or an earlier patch of 0.11 | Connects. Automatic un-checks are persisted starting with 0.11.1; conditional checks start with 0.11.2 |
| Same major and minor, newer patch | Connects |
| 0.9.x or 0.10.x | Connects, without the features added since: 0.9 servers get single-file writes instead of batches; servers before 0.11 claim no repositories |
| Older otherwise | Refuses: "too old for this app" |
| Newer minor or major | Refuses: "newer than this app understands" |
| Not a valid semantic version | Refuses: "not a supported version" |

A change to the contract (a route added or removed, a field the app comes to rely
on) bumps the version in the same change, then `bin/contract-snapshot` records it.

## HTTP

### Conventions

- All paths are relative to the configured service URL, which may include a path
  prefix (for example `https://reviews.example.com/gander`).
- Every route except `/healthz` requires `Authorization: Bearer <token>`. A
  missing or wrong token answers `401 {"error": "missing or invalid bearer token"}`.
- `:repoId` is `owner/name`, URL-encoded as one segment: `acme%2Fatlas`. A server
  behind a proxy that decodes `%2F` must still accept it.
- `:prNumber` and note `:id` are positive integers. Anything else answers `400`.
- Errors are JSON: `{"error": "<what was wrong>"}`. A rejected body lists every
  failing field.
- Bodies are JSON. The two file routes accept up to 16 MiB; other routes accept
  up to 1 MiB. A larger body answers `413`.
- Reading a review that does not exist returns an empty review, not `404`.

### Routes

| Method and path | Body | Answer |
|---|---|---|
| `GET /healthz` | | `{"ok": true, "version": "0.11.4"}`, without authentication |
| `GET /api/repositories/claim?remote=<git remote URL>` | | `{"claimed": true \| false}`; `400` when `remote` is missing |
| `GET /api/reviews/:repoId` | | `ReviewState[]`: every pull request in the repository with checkoffs |
| `GET /api/reviews/:repoId/:prNumber` | | `ReviewState` |
| `PUT /api/reviews/:repoId/:prNumber/files` | `PutFileState` | `FileCheckoff`, or `409 CheckConflict` |
| `PUT /api/reviews/:repoId/:prNumber/files/bulk` | `{"files": PutFileState[]}` | `FileCheckoff[]`, or `409 CheckConflict` |
| `PATCH /api/reviews/:repoId/:prNumber/files` | `ConditionalUncheck` | `FileCheckoff`, or `409 CheckoffConflict` |
| `GET /api/reviews/:repoId/:prNumber/snapshot?path=<file path>` | | `{"baseContent", "headContent"}`, both `null` when the file was never reviewed |
| `PUT /api/reviews/:repoId/:prNumber/context` | `PrContext` | `204` |
| `GET /api/reviews/:repoId/:prNumber/notes` | | `Note[]`, in note-number order |
| `POST /api/reviews/:repoId/:prNumber/notes` | `NewNote` | `201`, `Note` |
| `PATCH /api/reviews/:repoId/:prNumber/notes/:id` | `UpdateNote` | `Note`; `404` when there is no such note |
| `DELETE /api/reviews/:repoId/:prNumber/notes/:id` | | `204`; `404` when there is no such note |
| `POST /api/inbox` | `InboxRequest` | `{"entries": InboxEntry[]}` |
| `PUT /api/reviews/:repoId/:prNumber/handoff` | `PutHandoff` | `HandoffState`, or `409` |
| `DELETE /api/reviews/:repoId/:prNumber/handoff?expectedRevision=1` | | `HandoffState`, or `409` |
| `PUT /api/reviews/:repoId/:prNumber/finish` | `PutFinish` | `InboxEntry`, or `409` |
| `DELETE /api/reviews/:repoId/:prNumber/finish?expectedReviewVersion=N` | | `InboxEntry`, or `409` |
| `/mcp` | | MCP, below |

The app tests a connection by reading `GET /healthz`, then
`GET /api/reviews/gander%2Fconnection-check/1` with the token: `401` there means
the token was rejected.

### Writing checkoffs

`PutFileState` either checks a file or un-checks it:

```json
{ "checked": true, "path": "src/app.ts",
  "baseHash": "9f86d0…", "headHash": "60303a…",
  "baseContent": "…", "headContent": "…", "machine": "laptop" }
```

```json
{ "checked": false, "path": "src/app.ts" }
```

- A hash or content is `null` when the file does not exist on that side (an added
  or deleted file).
- `machine` names the computer the checkoff came from; the server records it with
  the time.
- Checking a file preserves all note states. Addressed notes await explicit reviewer acceptance.
- Un-checking keeps the stored hashes and snapshot.

`files/bulk` applies up to 500 entries atomically. The server validates the whole
body first and writes nothing when any entry is invalid (`400`). Entries apply in
order, so a repeated path takes its last entry. The answer has one `FileCheckoff`
per entry, in input order. A client splits larger sets at 500 entries and before
the body passes 16 MiB, and shows a file as saved only after its batch succeeds.

From 0.11.2, a check (`checked: true`) may include `expected`, the exact
`FileCheckoff` the displayed diff was based on, or `null` when there was no
stored row. The server compares all six fields against the stored row, including
the checked flag and exact serialized timestamp, before changing any state.
Every supplied precondition in a bulk request compares against the state
at the start of that transaction. If any differs, the entire request is
refused with status 409 and a JSON body such as:

```json
{ "error": "Checkoff no longer matches", "path": "src/app.ts", "current": null }
```

`current` is the current stored checkoff, or null for a missing row. No
snapshots, notes or checkoffs in the rejected request change. Earlier successful
batches remain saved. The app displays the returned state, reports the conflict,
and stops the action without retrying. A conflict against a different snapshot
requires reloading the diff before another tick. When replacing a different
snapshot, an open review verifies the displayed head and base against the Git
remote and refreshes if they move. If the selected file hashes still match, the
check can proceed with its original precondition. If Git refs cannot be read,
a previously verified snapshot can still be replaced conditionally. A
mismatched snapshot whose relation to the displayed diff was never verified
requires a refresh because a lagging listing may have shown an older diff.
A closed review whose recorded
head or merge base differs from the retained diff stays read-only. When its
historical merge base cannot be determined, conflicting files remain guarded.
Omission of `expected` preserves the
legacy unconditional write. Clients send it only to servers advertising 0.11.2
or later in the 0.11 series. Older apps and older services therefore continue
ordinary writes without stale-check protection.

### Reconciling changed files

When a stored checkoff differs from the current diff, the app shows the file as
unchecked and retains the snapshot for the delta view. Before persisting the
un-check, the app verifies that its diff uses the head and base advertised by
the Git remote. If the refs differ or the check fails or times out, the app
keeps displaying its diff and skips the write.

From 0.11.1, `PATCH /api/reviews/:repoId/:prNumber/files` takes the exact checked
`FileCheckoff` read from the service, including `checked: true`, `path`,
`baseHash`, `headHash`, `checkedAt` and `machine`. The service atomically compares
these fields and clears only the checked flag on a match. It returns the saved
`FileCheckoff` with status 200. Compare `checkedAt` exactly as serialized in
the JSON response, using millisecond ISO 8601 UTC with a trailing `Z`.
Each check write advances that serialized value for the file, including when
the hashes and machine are identical.

A mismatch returns 409 with `{"error": "Checkoff no longer matches", "current": ...}`.
`current` is the stored `FileCheckoff`, or `null` when no row exists. On conflict
the service writes nothing, and the app renders the returned state against its
diff without retrying the un-check. An invalid body returns 400.

The app only sends PATCH when the health check advertises 0.11.1 or later in
the 0.11 series. Older services still show the local un-check and delta. The
app uses the same fallback if the PATCH route returns 404 after a service
rollback. The existing single-file and bulk PUT operations remain available to
all clients.

### Notes

A note has a global `id`, used in API paths and tool calls, and a `number`, scoped
to the pull request, never reused, used when people talk about it ("note 3").

`NewNote`:

| Field | |
|---|---|
| `path` | The file, or `null` for the whole pull request |
| `line` | 1-based line in the head revision, or `null` |
| `text` | The note |
| `headSha` | The head commit the reviewer was reading, or `null` |
| `sourceContext` | `{"startLine", "lines": [...]}`: the lines around the selected line, captured before the branch can move, or `null` |

A stored `Note` adds `id`, `number`, `state`, `inProgressNote`, `commitRef`,
`summary` and `createdAt`.

`UpdateNote` changes `text`, `state` or both; at least one is required.

### Note states

| State | Set by | Meaning |
|---|---|---|
| `open` | Reviewer, on capture | Needs work |
| `in_progress` | Agent | Work has started, or is waiting on the reviewer (`inProgressNote` says why) |
| `addressed` | Agent | Work is done; `summary` and optionally `commitRef` record the outcome |
| `resolved` | Reviewer | Accepted by explicit reviewer action |

An agent can go straight from `open` to `addressed`. An agent can claim a note
(`in_progress`) only from `open` or `in_progress`, so claiming an addressed or
resolved note is refused ("Note N is already addressed"). Addressing an already
addressed note is allowed and corrects the recorded outcome; addressing a
resolved note is refused. Resolving and reopening happen on the reviewer's word,
from the app or by an agent the reviewer has told to.

### Pull request context

The app sends `PrContext` when it opens a pull request: `headRef`, `title`,
`headSha`, and `stackId`, `stackSize`, `stackPosition` for a pull request in a
GitHub stack (all three `null` otherwise). It lets an agent find a pull request
by branch name and see the rest of its stack.

### Repository claims

When a reviewer opens a repository, the app asks every configured server
`GET /api/repositories/claim?remote=<the repository's git remote>`:

- exactly one server answers `true`: the app uses it without asking;
- none or several answer `true`, or a server cannot be reached: the app asks the
  reviewer once.

The app remembers the answer per repository and does not ask again. The remote
is sent whole (HTTPS, SSH or `git@host:owner/name` form), so a fork and its
upstream can belong to different servers. A remote the server cannot parse
answers `false`, not an error.

The standalone service claims every repository unless `GANDER_CLAIM_OWNERS` lists
the owners it covers (`docs/deploy.md`).

### Review inbox and handoff (0.11.3)

The inbox is a read-only POST with `Cache-Control: no-store`. It accepts
`{"repositories":[{"repoId":"example/project","prNumbers":[1,2]}]}`. Send 1–50
unique repositories and 1–500 PR numbers total, at least one per repository.
Split larger requests. The response includes exactly one entry per key, sorted
by repository and PR number, including empty entries for absent reviews. Each
entry includes `repoId`, `prNumber`, `files` (existing FileCheckoff fields),
`addressedNoteIds`, `inProgressNoteIds`, `waitingNoteIds`, `handoffState`,
`finish`, and `reviewVersion`. Note IDs are sorted numerically. Waiting notes
are in-progress notes with a nonnull `inProgressNote`. Each successful file,
note, handoff or Finish mutation increments `reviewVersion` once. Context writes
leave it alone. The initial version is zero.

A handoff state is `{revision, handoff}`. The initial revision is zero and
handoff is null. PUT takes `{expectedRevision, headSha, by, message}`, compares
the revision and stores a record `{revision, headSha, by, at, message}` with
server time and incremented revision. DELETE takes the expected revision in the
query, rejects initial revision zero and otherwise stores null at the next
revision. Both return `409 {error, current: HandoffState}` on conflict. A stale
retry cannot overwrite a subsequent handoff or withdrawal. On a write timeout,
read back the entry and confirm exactly the expected revision plus one and the
requested fields (or null for withdrawal). Otherwise report uncertainty or
conflict. Never retry with a newer revision automatically.

SHA fields are full lowercase 40-character hexadecimal strings. Attribution
`by` is 1–128 characters, `message` is 1–280 characters or null, and both reject
leading/trailing whitespace and control characters. Repository identity uses
the registered spelling, with case-insensitive lookup on the client. PR numbers,
revisions and review versions are safe integers. The server validates syntax;
the producer verifies the supplied head against the live open, non-draft GitHub
PR. A later push makes the handoff outdated. Existing repository claims apply
only to MCP coverage, and all well-formed repositories are accepted over HTTP.

Finish takes `{expectedReviewVersion, headSha, baseSha, paths}`. Paths are the
unique current diff paths (0–10,000), all of which must have checked file state.
The client verifies the complete set of path hashes against the live PR. A stale
version, missing or unchecked path, or remaining addressed note returns
`409 {error, current: InboxEntry}` without changing state. The response contains
`finish: {headSha, baseSha, handoffRevision, at, files}`, where files is the sorted
manifest of `{path, baseHash, headHash}` taken from checked state. The recorded
handoff revision matches the active handoff only when heads agree; otherwise it
is null. Finish leaves notes and checkoffs intact. An active handoff is consumed
only by a Finish with matching revision. On timeout, re-read and display current
state without repeating the write or claiming confirmed completion.

`DELETE /api/reviews/:repoId/:prNumber/finish?expectedReviewVersion=N`
reopens the review and returns the updated `InboxEntry`. It restores the one
previous Finish, if present, consuming that saved record; otherwise it clears
the Finish. Notes, checkoffs and handoff state remain intact. The review version
increments once. A stale version or absent Finish returns `409 {error, current: InboxEntry}`
without mutation, so the caller can distinguish a successful reopen from a
request with no Finish to undo. A timeout requires reading back the entry.

Reopen requires 0.11.4 or newer patches of 0.11. Clients use the other inbox
routes on 0.11.3 or newer patches of 0.11. Older clients
continue to use the existing review and note shapes. Older services have no
durable handoff or Finish support. App 0.1.46 can connect to 0.11.4. Its
Notes drawer continues to show addressed notes after a checkoff; the reviewer
selects Resolved in the existing note status menu to accept the answer.

### Headless handoff command

After workspace dependency installation, run `bin/gander-handoff --repo
example/project --pr 7 --head <sha> --by <agent> [--message <line>] [--again]`.
Use `--show` or `--withdraw` in place of the write arguments. The command reads
the registered server from `GANDER_CONFIG` or `~/.config/gander/config.json`,
without modifying it or sourcing `.env`. Explicitly exported
`GANDER_SERVICE_URL` and `GANDER_TOKEN` override the connection. It prints the
server name and URL before connecting. It checks GitHub before a handoff, and
an identical handoff is already confirmed unless `--again` is supplied. Show
and withdraw work without GitHub. Exit codes are 0 confirmed, 2 invalid
arguments or PR state/head, 3 missing assignment or incompatible service,
4 conflict, and 1 other failure.

## MCP

`/mcp` is an MCP server over streamable HTTP, stateless (no session id), with the
same bearer token. It has eight tools.

| Tool | Arguments | Does |
|---|---|---|
| `get_review_inbox` | `repositories` (same as HTTP inbox) | Reads batched entries |
| `handoff_review` | `repoId`, `prNumber`, `expectedRevision`, `headSha`, `by`, `message` | Records exact-head readiness |
| `withdraw_review_handoff` | `repoId`, `prNumber`, `expectedRevision` | Withdraws readiness |
| `get_review_notes` | `repo` (required), `prNumber` or `branch`, `includeAddressed`, `includeResolved`, `since` | Lists notes; open and in-progress by default |
| `mark_note_in_progress` | `id`, optional `note` | Claims a note; `note` says what it waits on |
| `mark_note_addressed` | `id`, `summary`, optional `commitRef` | Records the outcome |
| `resolve_note` | `id` | Resolves, only on the reviewer's word |
| `reopen_note` | `id` | Reopens, only on the reviewer's word |

The three inbox tools return structured content matching HTTP success and a JSON text block. Conflicts return `isError: true` with the same error JSON. Finish is a reviewer HTTP action.

`get_review_notes` answers with one JSON text block:

```json
{
  "repo": "acme/atlas",
  "prNumber": 42,
  "branch": "fix-login",
  "title": "Fix the login redirect",
  "headSha": "4b825d…",
  "lastNoteId": 17,
  "noteCounts": { "open": 1, "in_progress": 0, "addressed": 2, "resolved": 0 },
  "message": "Returned 1 of 3 notes on this pull request.",
  "stack": null,
  "notes": [
    { "id": 17, "number": 3, "file": "src/login.ts", "line": 12,
      "text": "Why not reuse the session helper?", "state": "open",
      "capturedAtSha": "4b825d…",
      "sourceContext": { "startLine": 10, "lines": ["…"] },
      "lineMayHaveMoved": false }
  ]
}
```

- `noteCounts` always counts every state, and `message` says when notes were
  hidden and which flag shows them.
- `lineMayHaveMoved` is true when the branch has moved since the note was
  captured.
- `stack`, for a stacked pull request, gives its `position`, `size` and
  `members` (each with `prNumber`, `branch`, `title`, `position`, `openNotes`).
  When the call returns no notes (none exist, or `since` or the default filters
  hide them all) and a sibling has open notes, the answer adds a line naming it.
- `since` returns only notes with a greater `id`; pass the last `lastNoteId` to
  poll for new notes.
- With `branch` and no `prNumber`, the server looks for the newest pull request
  on that branch that the app has opened. One never opened in Gander is an error
  saying so.
- A server asked about a repository it does not claim, and has nothing stored
  for, answers with an error ("`acme/atlas` is not reviewed on this server.")
  rather than an empty list, so an agent does not mistake it for a clean review.
  With `GANDER_OTHER_SERVER` set, the error names where its reviews live.

Errors (an unknown note id, an addressed or resolved note an agent tries to claim) come back as
tool results with `isError: true` and a sentence saying what was wrong.

## Other servers

A server implements this contract by serving the routes above with the same
payloads, under any URL prefix, and reporting a version the app accepts.
Outport serves it at `https://outport.app/gander`, with per-person private
reviews. Its agent tools are on its own MCP server, under the names
`gander_get_review_notes`, `gander_mark_note_in_progress`,
`gander_mark_note_addressed`, `gander_resolve_note` and `gander_reopen_note`,
with the same arguments. Outport wraps each reply in its own response envelope,
so the `get_review_notes` example above shows the standalone service's reply, not
the bytes an Outport client receives.
