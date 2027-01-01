import Database from "better-sqlite3";
import { gzipSync, gunzipSync } from "node:zlib";
import type { InboxRequest, InboxEntry, HandoffState, PutHandoff, PutFinish, Finish, ConditionalUncheck, FileCheckoff, MarkAddressed, MarkInProgress, NewNote, PrContext, PutFileState, Note, ReviewState, UpdateNote } from "@gander/shared";

const INBOX_TABLES = `
CREATE TABLE IF NOT EXISTS review_handoffs (
  review_id INTEGER PRIMARY KEY REFERENCES reviews(id),
  revision INTEGER NOT NULL,
  head_sha TEXT,
  by_name TEXT,
  at TEXT,
  message TEXT
);
CREATE TABLE IF NOT EXISTS review_finishes (
  review_id INTEGER PRIMARY KEY REFERENCES reviews(id),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  handoff_revision INTEGER,
  at TEXT NOT NULL,
  files TEXT NOT NULL,
  previous TEXT
);
`;

const NOTE_INDEXES = `
CREATE INDEX IF NOT EXISTS notes_by_review ON notes(review_id);
CREATE UNIQUE INDEX IF NOT EXISTS note_numbers_by_review ON notes(review_id, review_number);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY,
  repo_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  head_ref TEXT,
  title TEXT,
  head_sha TEXT,
  stack_id INTEGER,
  stack_size INTEGER,
  stack_position INTEGER,
  inbox_revision INTEGER NOT NULL DEFAULT 0,
  next_note_number INTEGER NOT NULL DEFAULT 1,
  UNIQUE(repo_id, pr_number)
);
CREATE TABLE IF NOT EXISTS file_states (
  id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL REFERENCES reviews(id),
  path TEXT NOT NULL,
  checked INTEGER NOT NULL DEFAULT 0,
  base_hash TEXT, head_hash TEXT,
  base_content BLOB, head_content BLOB,
  checked_at TEXT, machine TEXT,
  UNIQUE(review_id, path)
);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_id INTEGER NOT NULL REFERENCES reviews(id),
  review_number INTEGER NOT NULL,
  path TEXT,
  line INTEGER,
  text TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  head_sha TEXT,
  source_context TEXT,
  in_progress_note TEXT,
  commit_ref TEXT,
  summary TEXT,
  addressed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
${NOTE_INDEXES}
${INBOX_TABLES}
`;

/** Upgrade a stored review schema in release order before current-schema indexes are created. */
export function migrateSchema(db: Database.Database): void {
  db.transaction(() => {
    const reviewColumns = new Set((db.pragma("table_info(reviews)") as Array<{ name: string }>).map(column => column.name));
    if (!reviewColumns.size) return; // A new database gets SCHEMA on first open.
    const noteColumns = new Set((db.pragma("table_info(notes)") as Array<{ name: string }>).map(column => column.name));

    // 0.8.0 introduced permanent per-review note numbers.
    const missingCounter = !reviewColumns.has("next_note_number");
    const missingNumber = noteColumns.size > 0 && !noteColumns.has("review_number");
    if (missingCounter) db.exec("ALTER TABLE reviews ADD COLUMN next_note_number INTEGER NOT NULL DEFAULT 1");
    if (missingNumber) {
      // Rebuilding makes both identities explicit invariants: global ids never recycle,
      // and every note has one immutable number within its pull-request review.
      db.exec(`
        CREATE TABLE notes_0_8_0 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          review_id INTEGER NOT NULL REFERENCES reviews(id),
          review_number INTEGER NOT NULL,
          path TEXT,
          line INTEGER,
          text TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'open',
          head_sha TEXT,
          source_context TEXT,
          in_progress_note TEXT,
          commit_ref TEXT,
          summary TEXT,
          addressed_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notes_0_8_0 (
          id, review_id, review_number, path, line, text, state, head_sha,
          source_context, in_progress_note, commit_ref, summary, addressed_at, created_at
        )
        SELECT
          note.id,
          note.review_id,
          (
            SELECT COUNT(*)
            FROM notes AS earlier
            WHERE earlier.review_id = note.review_id AND earlier.id <= note.id
          ),
          note.path, note.line, note.text, note.state, note.head_sha,
          note.source_context, note.in_progress_note, note.commit_ref, note.summary,
          note.addressed_at, note.created_at
        FROM notes AS note
        ORDER BY note.id;
        DROP TABLE notes;
        ALTER TABLE notes_0_8_0 RENAME TO notes;
      `);
    }
    if (noteColumns.size > 0) db.exec(NOTE_INDEXES);
    if (noteColumns.size > 0 && (missingCounter || missingNumber)) {
      // Only initialise counters during the migration. A current counter may be
      // ahead of the largest remaining note after the reviewer deletes a note.
      db.exec(`
        UPDATE reviews
        SET next_note_number = MAX(next_note_number, COALESCE(
          (SELECT MAX(note.review_number) + 1 FROM notes AS note WHERE note.review_id = reviews.id),
          1
        ))
      `);
    }

    // 0.11.3 introduced the inbox revision, handoff and Finish records.
    if (!reviewColumns.has("inbox_revision")) {
      db.exec("ALTER TABLE reviews ADD COLUMN inbox_revision INTEGER NOT NULL DEFAULT 0");
    }
    db.exec(INBOX_TABLES);
    // 0.11.4 retains the finish superseded by the latest Finish.
    const finishColumns = db.pragma("table_info(review_finishes)") as Array<{ name: string }>;
    if (!finishColumns.some(column => column.name === "previous")) {
      db.exec("ALTER TABLE review_finishes ADD COLUMN previous TEXT");
    }
  }).immediate();
}

export class CheckConflict extends Error {
  constructor(readonly path: string, readonly current: FileCheckoff | null) {
    super("Checkoff no longer matches");
  }
}

export class InboxConflict extends Error {
  constructor(message: string, readonly current: HandoffState | InboxEntry) { super(message); }
}

export interface Storage {
  getInbox(input: InboxRequest): { entries: InboxEntry[] };
  putHandoff(repoId: string, prNumber: number, input: PutHandoff): HandoffState;
  withdrawHandoff(repoId: string, prNumber: number, expectedRevision: number): HandoffState;
  finishReview(repoId: string, prNumber: number, input: PutFinish): InboxEntry;
  reopenReview(repoId: string, prNumber: number, expectedReviewVersion: number): InboxEntry;
  getReview(repoId: string, prNumber: number): ReviewState;
  /** Reviews with file state, fetched together for repository-level progress summaries. */
  listReviews(repoId: string): ReviewState[];
  putFileState(repoId: string, prNumber: number, input: PutFileState): FileCheckoff;
  putFileStates(repoId: string, prNumber: number, inputs: PutFileState[]): FileCheckoff[];
  uncheckIfCurrent(repoId: string, prNumber: number, expected: ConditionalUncheck):
    { applied: true; current: FileCheckoff } | { applied: false; current: FileCheckoff | null };
  getSnapshot(repoId: string, prNumber: number, path: string): { baseContent: string | null; headContent: string | null } | null;
  /** Records what the app knows about a pull request, so agents can be told which one they are on. */
  setPrContext(repoId: string, prNumber: number, context: PrContext): void;
  getPrContext(repoId: string, prNumber: number): PrContext | null;
  /** Every pull request recorded as part of the same stack, with how many open notes each holds. */
  listStackMembers(repoId: string, stackId: number): Array<{ prNumber: number; headRef: string | null; title: string | null; position: number | null; openNotes: number }>;
  findPrByHeadRef(repoId: string, headRef: string): number | null;
  /** Whether anything at all is stored for the repository. */
  hasRepository(repoId: string): boolean;
  getNote(id: number): Note | null;
  markNoteInProgress(id: number, input: MarkInProgress): Note | null;
  markNoteAddressed(id: number, input: MarkAddressed): Note | null;
  listNotes(repoId: string, prNumber: number): Note[];
  addNote(repoId: string, prNumber: number, input: NewNote): Note;
  updateNote(repoId: string, prNumber: number, id: number, input: UpdateNote): Note | null;
  setNoteState(id: number, state: "open" | "resolved"): Note | null;
  deleteNote(repoId: string, prNumber: number, id: number): boolean;
  close(): void;
}

interface NoteRow { id: number; review_number: number; path: string | null; line: number | null; text: string; state: string; head_sha: string | null; source_context: string | null; in_progress_note: string | null; commit_ref: string | null; summary: string | null; created_at: string }
interface FileStateRow { path: string; checked: number; base_hash: string | null; head_hash: string | null; checked_at: string | null; machine: string | null }

const rowToCheckoff = (r: FileStateRow): FileCheckoff => ({
  path: r.path, checked: r.checked === 1,
  baseHash: r.base_hash, headHash: r.head_hash,
  checkedAt: r.checked_at, machine: r.machine,
});

const rowToNote = (r: NoteRow): Note => ({
  id: r.id, number: r.review_number, path: r.path, line: r.line, text: r.text,
  state: r.state as Note["state"],
  headSha: r.head_sha,
  sourceContext: r.source_context === null ? null : JSON.parse(r.source_context) as Note["sourceContext"],
  inProgressNote: r.in_progress_note,
  commitRef: r.commit_ref, summary: r.summary,
  createdAt: r.created_at,
});

const NOTE_COLUMNS = "id, review_number, path, line, text, state, head_sha, source_context, in_progress_note, commit_ref, summary, created_at";
const FILE_STATE_COLUMNS = "path, checked, base_hash, head_hash, checked_at, machine";

const pack = (s: string | null): Buffer | null => (s === null ? null : gzipSync(Buffer.from(s, "utf8")));
const unpack = (b: Buffer | null): string | null => (b === null ? null : gunzipSync(b).toString("utf8"));

export function openStorage(dbPath: string): Storage {
  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  migrateSchema(db);
  db.exec(SCHEMA);

  const reviewId = (repoId: string, prNumber: number): number => {
    db.prepare("INSERT OR IGNORE INTO reviews (repo_id, pr_number) VALUES (?, ?)").run(repoId, prNumber);
    const row = db.prepare("SELECT id FROM reviews WHERE repo_id = ? AND pr_number = ?").get(repoId, prNumber) as { id: number };
    return row.id;
  };

  function readFileState(repoId: string, prNumber: number, path: string): FileCheckoff | null {
    const row = db.prepare(`
      SELECT ${FILE_STATE_COLUMNS} FROM file_states
      WHERE review_id = (SELECT id FROM reviews WHERE repo_id = ? AND pr_number = ?) AND path = ?
    `).get(repoId, prNumber, path) as FileStateRow | undefined;
    return row === undefined ? null : rowToCheckoff(row);
  }

  function writeFileState(repoId: string, prNumber: number, input: PutFileState): FileCheckoff {
    const rid = reviewId(repoId, prNumber);
    if (input.checked) {
      // checked_at identifies this checkoff even if the same machine saves identical
      // content twice in one clock tick or the system clock moves backwards.
      db.prepare(`
        INSERT INTO file_states (review_id, path, checked, base_hash, head_hash, base_content, head_content, checked_at, machine)
        VALUES (?, ?, 1, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?)
        ON CONFLICT(review_id, path) DO UPDATE SET
          checked = 1, base_hash = excluded.base_hash, head_hash = excluded.head_hash,
          base_content = excluded.base_content, head_content = excluded.head_content,
          checked_at = CASE WHEN file_states.checked_at >= excluded.checked_at
            THEN strftime('%Y-%m-%dT%H:%M:%fZ', file_states.checked_at, '+0.001 seconds')
            ELSE excluded.checked_at END,
          machine = excluded.machine
      `).run(rid, input.path, input.baseHash, input.headHash, pack(input.baseContent), pack(input.headContent), input.machine);
    } else {
      // Bare un-check: snapshot and hashes are retained as the delta base.
      db.prepare(`
        INSERT INTO file_states (review_id, path, checked) VALUES (?, ?, 0)
        ON CONFLICT(review_id, path) DO UPDATE SET checked = 0
      `).run(rid, input.path);
    }
    const row = db.prepare(`SELECT ${FILE_STATE_COLUMNS} FROM file_states WHERE review_id = ? AND path = ?`).get(rid, input.path) as FileStateRow;
    return rowToCheckoff(row);
  }

  const bump = (rid: number) => db.prepare("UPDATE reviews SET inbox_revision = inbox_revision + 1 WHERE id = ?").run(rid);
  const bumpNote = (id: number) => db.prepare("UPDATE reviews SET inbox_revision = inbox_revision + 1 WHERE id = (SELECT review_id FROM notes WHERE id = ?)").run(id);

  const getInbox = db.transaction((input: InboxRequest): { entries: InboxEntry[] } => {
    const keys = input.repositories.flatMap(({ repoId, prNumbers }) => prNumbers.map(prNumber => ({ repoId, prNumber })));
    const entries = keys.sort((a, b) => a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : a.prNumber - b.prNumber).map(key => ({
      ...key, files: [], addressedNoteIds: [], inProgressNoteIds: [], waitingNoteIds: [],
      handoffState: { revision: 0, handoff: null }, finish: null, reviewVersion: 0,
    } as InboxEntry));
    const byKey = new Map(entries.map(entry => [JSON.stringify([entry.repoId, entry.prNumber]), entry]));
    const ids = new Map<number, InboxEntry>();
    const rows = db.prepare(`SELECT r.id, r.repo_id, r.pr_number, r.inbox_revision, h.revision, h.head_sha AS handoff_head, h.by_name, h.at AS handoff_at, h.message,
      f.head_sha AS finish_head, f.base_sha, f.handoff_revision, f.at AS finish_at, f.files
      FROM reviews r LEFT JOIN review_handoffs h ON h.review_id = r.id
      LEFT JOIN review_finishes f ON f.review_id = r.id
      WHERE (r.repo_id, r.pr_number) IN (SELECT json_extract(value, '$.repoId'), json_extract(value, '$.prNumber') FROM json_each(?))
    `).all(JSON.stringify(keys)) as Array<{ id: number; repo_id: string; pr_number: number; inbox_revision: number; revision: number | null; handoff_head: string | null; by_name: string | null; handoff_at: string | null; message: string | null; finish_head: string | null; base_sha: string | null; handoff_revision: number | null; finish_at: string | null; files: string | null }>;
    for (const row of rows) {
      const entry = byKey.get(JSON.stringify([row.repo_id, row.pr_number]))!;
      entry.reviewVersion = row.inbox_revision;
      entry.handoffState = { revision: row.revision ?? 0, handoff: row.handoff_head === null ? null : { revision: row.revision!, headSha: row.handoff_head, by: row.by_name!, at: row.handoff_at!, message: row.message } };
      entry.finish = row.finish_head === null ? null : { headSha: row.finish_head, baseSha: row.base_sha!, handoffRevision: row.handoff_revision, at: row.finish_at!, files: JSON.parse(row.files!) };
      ids.set(row.id, entry);
    }
    const idList = JSON.stringify([...ids.keys()]);
    const files = db.prepare(`SELECT review_id, ${FILE_STATE_COLUMNS} FROM file_states WHERE review_id IN (SELECT value FROM json_each(?)) ORDER BY path`).all(idList) as Array<FileStateRow & { review_id: number }>;
    for (const row of files) ids.get(row.review_id)!.files.push(rowToCheckoff(row));
    const notes = db.prepare(`SELECT review_id, id, state, in_progress_note FROM notes WHERE review_id IN (SELECT value FROM json_each(?)) AND state IN ('addressed', 'in_progress') ORDER BY id`).all(idList) as Array<{ review_id: number; id: number; state: string; in_progress_note: string | null }>;
    for (const note of notes) {
      const entry = ids.get(note.review_id)!;
      const destination = note.state === "addressed" ? entry.addressedNoteIds : note.in_progress_note === null ? entry.inProgressNoteIds : entry.waitingNoteIds;
      destination.push(note.id);
    }
    return { entries };
  });
  const entryFor = (repoId: string, prNumber: number) => getInbox({ repositories: [{ repoId, prNumbers: [prNumber] }] }).entries[0]!;
  const mutateHandoff = db.transaction((repoId: string, prNumber: number, expected: number, input: PutHandoff | null): HandoffState => {
    const current = entryFor(repoId, prNumber).handoffState;
    if (current.revision !== expected || (input === null && expected === 0)) throw new InboxConflict("Handoff revision no longer matches", current);
    const revision = expected + 1;
    const handoff = input === null ? null : { revision, headSha: input.headSha, by: input.by, message: input.message, at: new Date().toISOString() };
    const rid = reviewId(repoId, prNumber);
    db.prepare(`INSERT INTO review_handoffs (review_id, revision, head_sha, by_name, at, message) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(review_id) DO UPDATE SET revision = excluded.revision, head_sha = excluded.head_sha, by_name = excluded.by_name, at = excluded.at, message = excluded.message`).run(rid, revision, handoff?.headSha ?? null, handoff?.by ?? null, handoff?.at ?? null, handoff?.message ?? null);
    bump(rid);
    return { revision, handoff };
  });

  return {
    getInbox,
    putHandoff(repoId, prNumber, input) { return mutateHandoff.immediate(repoId, prNumber, input.expectedRevision, input); },
    withdrawHandoff(repoId, prNumber, expectedRevision) { return mutateHandoff.immediate(repoId, prNumber, expectedRevision, null); },
    finishReview(repoId, prNumber, input) {
      return db.transaction(() => {
        const current = entryFor(repoId, prNumber);
        if (current.reviewVersion !== input.expectedReviewVersion || current.addressedNoteIds.length) throw new InboxConflict("Review changed or addressed notes remain", current);
        const checked = new Map(current.files.filter(file => file.checked).map(file => [file.path, file]));
        const files = [...input.paths].sort().map(path => {
          const file = checked.get(path);
          if (!file) throw new InboxConflict(`File is not checked: ${path}`, current);
          return { path, baseHash: file.baseHash, headHash: file.headHash };
        });
        const active = current.handoffState.handoff;
        const finish: Finish = { headSha: input.headSha, baseSha: input.baseSha, handoffRevision: active?.headSha === input.headSha ? active.revision : null, at: new Date().toISOString(), files };
        const rid = reviewId(repoId, prNumber);
        db.prepare(`INSERT INTO review_finishes (review_id, head_sha, base_sha, handoff_revision, at, files, previous) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(review_id) DO UPDATE SET head_sha = excluded.head_sha, base_sha = excluded.base_sha, handoff_revision = excluded.handoff_revision, at = excluded.at, files = excluded.files, previous = excluded.previous`).run(rid, finish.headSha, finish.baseSha, finish.handoffRevision, finish.at, JSON.stringify(finish.files), current.finish === null ? null : JSON.stringify(current.finish));
        bump(rid);
        return entryFor(repoId, prNumber);
      }).immediate();
    },
    reopenReview(repoId, prNumber, expectedReviewVersion) {
      return db.transaction(() => {
        const current = entryFor(repoId, prNumber);
        if (current.reviewVersion !== expectedReviewVersion || current.finish === null) {
          throw new InboxConflict("Review changed or no Finish to reopen", current);
        }
        const rid = reviewId(repoId, prNumber);
        const { previous } = db.prepare("SELECT previous FROM review_finishes WHERE review_id = ?").get(rid) as { previous: string | null };
        if (previous === null) {
          db.prepare("DELETE FROM review_finishes WHERE review_id = ?").run(rid);
        } else {
          const finish = JSON.parse(previous) as Finish;
          db.prepare(`UPDATE review_finishes SET head_sha = ?, base_sha = ?, handoff_revision = ?, at = ?, files = ?, previous = NULL WHERE review_id = ?`)
            .run(finish.headSha, finish.baseSha, finish.handoffRevision, finish.at, JSON.stringify(finish.files), rid);
        }
        bump(rid);
        return entryFor(repoId, prNumber);
      }).immediate();
    },
    getReview(repoId, prNumber) {
      const rid = reviewId(repoId, prNumber);
      const rows = db.prepare(`SELECT ${FILE_STATE_COLUMNS} FROM file_states WHERE review_id = ? ORDER BY path`).all(rid) as FileStateRow[];
      return { repoId, prNumber, files: rows.map(rowToCheckoff) };
    },

    listReviews(repoId) {
      const rows = db.prepare(`
        SELECT r.pr_number, fs.path, fs.checked, fs.base_hash, fs.head_hash, fs.checked_at, fs.machine
        FROM reviews r
        JOIN file_states fs ON fs.review_id = r.id
        WHERE r.repo_id = ?
        ORDER BY r.pr_number, fs.path
      `).all(repoId) as Array<FileStateRow & { pr_number: number }>;
      const reviews = new Map<number, FileCheckoff[]>();
      for (const row of rows) {
        const files = reviews.get(row.pr_number) ?? [];
        files.push(rowToCheckoff(row));
        reviews.set(row.pr_number, files);
      }
      return [...reviews].map(([prNumber, files]) => ({ repoId, prNumber, files }));
    },

    putFileState(repoId, prNumber, input) {
      return this.putFileStates(repoId, prNumber, [input])[0]!;
    },

    putFileStates(repoId, prNumber, inputs) {
      return db.transaction(() => {
        for (const input of inputs) {
          if (!input.checked || input.expected === undefined) continue;
          const stored = readFileState(repoId, prNumber, input.path);
          const expected = input.expected;
          if (stored === null ? expected !== null : expected === null ||
            stored.path !== expected.path || stored.checked !== expected.checked ||
            stored.baseHash !== expected.baseHash || stored.headHash !== expected.headHash ||
            stored.checkedAt !== expected.checkedAt || stored.machine !== expected.machine) {
            throw new CheckConflict(input.path, stored);
          }
        }
        const result = inputs.map((input) => writeFileState(repoId, prNumber, input));
        bump(reviewId(repoId, prNumber));
        return result;
      }).immediate();
    },

    uncheckIfCurrent(repoId, prNumber, expected) {
      return db.transaction((): ReturnType<Storage["uncheckIfCurrent"]> => {
        const current = readFileState(repoId, prNumber, expected.path);
        if (!current?.checked || current.baseHash !== expected.baseHash || current.headHash !== expected.headHash
          || current.checkedAt !== expected.checkedAt || current.machine !== expected.machine) {
          return { applied: false, current };
        }
        bump(reviewId(repoId, prNumber));
        return { applied: true, current: writeFileState(repoId, prNumber, { path: expected.path, checked: false }) };
      }).immediate();
    },

    getSnapshot(repoId, prNumber, path) {
      const rid = reviewId(repoId, prNumber);
      const row = db.prepare("SELECT base_content, head_content FROM file_states WHERE review_id = ? AND path = ?").get(rid, path) as { base_content: Buffer | null; head_content: Buffer | null } | undefined;
      if (!row) return null;
      return { baseContent: unpack(row.base_content), headContent: unpack(row.head_content) };
    },

    setPrContext(repoId, prNumber, context) {
      const rid = reviewId(repoId, prNumber);
      db.prepare("UPDATE reviews SET head_ref = ?, title = ?, head_sha = ?, stack_id = ?, stack_size = ?, stack_position = ? WHERE id = ?")
        .run(context.headRef, context.title, context.headSha, context.stackId, context.stackSize, context.stackPosition, rid);
    },

    listStackMembers(repoId, stackId) {
      return db.prepare(`
        SELECT r.pr_number, r.head_ref, r.title, r.stack_position,
               (SELECT COUNT(*) FROM notes q WHERE q.review_id = r.id AND q.state = 'open') AS open_notes
        FROM reviews r
        WHERE r.repo_id = ? AND r.stack_id = ?
        ORDER BY r.stack_position
      `).all(repoId, stackId).map((r) => {
        const row = r as { pr_number: number; head_ref: string | null; title: string | null; stack_position: number | null; open_notes: number };
        return {
          prNumber: row.pr_number, headRef: row.head_ref, title: row.title,
          position: row.stack_position, openNotes: row.open_notes,
        };
      });
    },

    getPrContext(repoId, prNumber) {
      const row = db.prepare("SELECT head_ref, title, head_sha, stack_id, stack_size, stack_position FROM reviews WHERE repo_id = ? AND pr_number = ?")
        .get(repoId, prNumber) as { head_ref: string | null; title: string | null; head_sha: string | null; stack_id: number | null; stack_size: number | null; stack_position: number | null } | undefined;
      // Null when the pull request has never been opened in the app, so nothing recorded it.
      if (!row || row.head_ref === null || row.head_sha === null) return null;
      return {
        headRef: row.head_ref, title: row.title ?? "", headSha: row.head_sha,
        stackId: row.stack_id, stackSize: row.stack_size, stackPosition: row.stack_position,
      };
    },

    hasRepository(repoId) {
      return db.prepare("SELECT 1 FROM reviews WHERE repo_id = ? LIMIT 1").get(repoId) !== undefined;
    },

    findPrByHeadRef(repoId, headRef) {
      // Newest first: a branch name can be reused after its pull request closes.
      const row = db.prepare("SELECT pr_number FROM reviews WHERE repo_id = ? AND head_ref = ? ORDER BY pr_number DESC LIMIT 1").get(repoId, headRef) as { pr_number: number } | undefined;
      return row?.pr_number ?? null;
    },

    getNote(id) {
      const row = db.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE id = ?`).get(id) as NoteRow | undefined;
      return row === undefined ? null : rowToNote(row);
    },

    markNoteInProgress(id, input) {
      return db.transaction(() => {
        // Calling the claim tool again updates whether already-started work is active or
        // waiting, without manufacturing another state transition.
        const changed = db.prepare(`
          UPDATE notes
          SET state = 'in_progress', in_progress_note = ?
          WHERE id = ? AND state IN ('open', 'in_progress')
        `).run(input.note, id).changes;
        if (changed === 0) return null;
        bumpNote(id);
        return rowToNote(db.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE id = ?`).get(id) as NoteRow);
      }).immediate();
    },

    markNoteAddressed(id, input) {
      return db.transaction(() => {
        // Claiming is useful for work that spans time, but a note handled in one exchange
        // can go straight from open to addressed. Agents can correct the recorded outcome
        // until the reviewer resolves it; neither path may undo reviewer resolution.
        const changed = db.prepare(`
          UPDATE notes
          SET state = 'addressed', in_progress_note = NULL, commit_ref = ?, summary = ?, addressed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ? AND state IN ('open', 'in_progress', 'addressed')
        `).run(input.commitRef, input.summary, id).changes;
        if (changed === 0) return null;
        bumpNote(id);
        return rowToNote(db.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE id = ?`).get(id) as NoteRow);
      }).immediate();
    },

    listNotes(repoId, prNumber) {
      const rid = reviewId(repoId, prNumber);
      const rows = db.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE review_id = ? ORDER BY review_number`).all(rid) as NoteRow[];
      return rows.map(rowToNote);
    },

    addNote(repoId, prNumber, input) {
      return db.transaction(() => {
        const rid = reviewId(repoId, prNumber);
        bump(rid);
        const counter = db.prepare("SELECT next_note_number FROM reviews WHERE id = ?").get(rid) as { next_note_number: number };
        db.prepare("UPDATE reviews SET next_note_number = next_note_number + 1 WHERE id = ?").run(rid);
        const { lastInsertRowid } = db
          .prepare("INSERT INTO notes (review_id, review_number, path, line, text, head_sha, source_context) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(rid, counter.next_note_number, input.path, input.line, input.text, input.headSha, input.sourceContext === null ? null : JSON.stringify(input.sourceContext));
        const row = db.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE id = ?`).get(lastInsertRowid) as NoteRow;
        return rowToNote(row);
      }).immediate();
    },

    updateNote(repoId, prNumber, id, input) {
      return db.transaction(() => {
        const rid = reviewId(repoId, prNumber);
        const assignments: string[] = [];
        const values: Array<string | number> = [];
        if (input.text !== undefined) {
          assignments.push("text = ?");
          values.push(input.text);
        }
        if (input.state !== undefined) {
          assignments.push("state = ?");
          values.push(input.state);
          if (input.state !== "in_progress") assignments.push("in_progress_note = NULL");
        }
        if (assignments.length === 0) return null;
        const changed = db.prepare(`UPDATE notes SET ${assignments.join(", ")} WHERE id = ? AND review_id = ?`)
          .run(...values, id, rid).changes;
        if (changed === 0) return null;
        bumpNote(id);
        return rowToNote(db.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE id = ?`).get(id) as NoteRow);
      }).immediate();
    },

    setNoteState(id, state) {
      const review = db.prepare(`
        SELECT reviews.repo_id, reviews.pr_number FROM reviews
        JOIN notes ON notes.review_id = reviews.id WHERE notes.id = ?
      `).get(id) as { repo_id: string; pr_number: number } | undefined;
      if (review === undefined) return null;
      return this.updateNote(review.repo_id, review.pr_number, id, { state });
    },

    deleteNote(repoId, prNumber, id) {
      return db.transaction(() => {
        // Scoped to the review so an id from one pull request cannot delete another's.
        const rid = reviewId(repoId, prNumber);
        const deleted = db.prepare("DELETE FROM notes WHERE id = ? AND review_id = ?").run(id, rid).changes > 0;
        if (deleted) bump(rid);
        return deleted;
      }).immediate();
    },

    close() { db.close(); },
  };
}
