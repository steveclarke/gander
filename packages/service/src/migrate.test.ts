import Database from "better-sqlite3";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { openStorage } from "./storage.js";

// Released 0.11.2 schema. The earlier schema lacked permanent note numbers and
// used ordinary rowids for notes; both versions must retain their authored data.
const OLD_SCHEMA = `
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
CREATE INDEX IF NOT EXISTS notes_by_review ON notes(review_id);
CREATE UNIQUE INDEX IF NOT EXISTS note_numbers_by_review ON notes(review_id, review_number);
`;
const PRE_0_8_SCHEMA = OLD_SCHEMA
  .replace("  next_note_number INTEGER NOT NULL DEFAULT 1,\n", "")
  .replace("  review_number INTEGER NOT NULL,\n", "")
  .replace("INTEGER PRIMARY KEY AUTOINCREMENT", "INTEGER PRIMARY KEY")
  .replace("CREATE UNIQUE INDEX IF NOT EXISTS note_numbers_by_review ON notes(review_id, review_number);", "");

const repoId = "example/project";
const prNumber = 7;
const request = { repositories: [{ repoId, prNumbers: [prNumber] }] };
const newNote = { path: null, line: null, text: "new note", headSha: null, sourceContext: null };
const serviceRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function seedOldDatabase(dbPath: string, version: "pre-0.8.0" | "0.11.2") {
  const old = new Database(dbPath);
  const legacy = version === "pre-0.8.0";
  try {
    old.exec(legacy ? PRE_0_8_SCHEMA : OLD_SCHEMA);
    old.exec(`INSERT INTO reviews (id, repo_id, pr_number) VALUES (1, '${repoId}', 7), (2, '${repoId}', 8);`);
    if (!legacy) old.exec("UPDATE reviews SET next_note_number = CASE id WHEN 1 THEN 4 ELSE 2 END");
    const columns = legacy ? "" : ", review_number";
    old.exec(`INSERT INTO notes (id, review_id, path, line, text, state, head_sha, in_progress_note${columns}) VALUES
      (1, 1, 'file', 1, 'question', 'in_progress', 'sha', 'waiting'${legacy ? "" : ", 1"}),
      (3, 2, NULL, NULL, 'other review', 'resolved', 'sha', NULL${legacy ? "" : ", 1"}),
      (4, 1, NULL, NULL, 'second note', 'open', 'sha', NULL${legacy ? "" : ", 2"});`);
    old.prepare("INSERT INTO file_states (review_id, path, checked, base_hash, head_hash, base_content, head_content, checked_at, machine) VALUES (1, 'file', 1, 'b', 'h', ?, ?, '2026-01-01T00:00:00.000Z', 'test')").run(gzipSync("before"), gzipSync("after"));
    return { savedNotes: old.prepare("SELECT * FROM notes ORDER BY id").all(), savedFiles: old.prepare("SELECT * FROM file_states").all() };
  } finally { old.close(); }
}

function readDatabase(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      schema: db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all(),
      reviews: db.prepare("SELECT * FROM reviews ORDER BY id").all(),
      notes: db.prepare("SELECT * FROM notes ORDER BY id").all(),
      files: db.prepare("SELECT * FROM file_states ORDER BY id").all(),
      handoffs: db.prepare("SELECT * FROM review_handoffs ORDER BY review_id").all(),
      finishes: db.prepare("SELECT * FROM review_finishes ORDER BY review_id").all(),
      sequences: db.prepare("SELECT * FROM sqlite_sequence ORDER BY name").all(),
    };
  } finally { db.close(); }
}

function runScript(dbPath: string, backupPath: string) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/migrate.ts", dbPath, backupPath], { cwd: serviceRoot, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  if (process.platform !== "win32") expect(statSync(backupPath).mode & 0o777).toBe(0o600);
}

it.each([
  { version: "pre-0.8.0", path: "direct" },
  { version: "pre-0.8.0", path: "script" },
  { version: "0.11.2", path: "direct" },
  { version: "0.11.2", path: "script" },
] as const)("upgrades $version via $path, preserving rows and never recycling note numbers", ({ version, path }) => {
  const dir = mkdtempSync(join(tmpdir(), "gander-migration-"));
  const dbPath = join(dir, "review.db");
  const { savedNotes, savedFiles } = seedOldDatabase(dbPath, version);
  const firstNumber = version === "pre-0.8.0" ? 3 : 4;
  const numberedNotes = savedNotes.map((note, index) => ({ ...note as object, review_number: index === 2 ? 2 : 1 }));

  if (path === "script") {
    const backupPath = join(dir, "backup.db");
    runScript(dbPath, backupPath);
    const backup = new Database(backupPath, { readonly: true });
    try {
      expect(backup.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(backup.prepare("SELECT * FROM notes ORDER BY id").all()).toEqual(savedNotes);
      expect(backup.prepare("SELECT * FROM file_states").all()).toEqual(savedFiles);
      expect((backup.pragma("table_info(reviews)") as Array<{ name: string }>).map(column => column.name)).not.toContain("inbox_revision");
    } finally { backup.close(); }
    // The script itself, before a service startup, must have completed every step.
    const scripted = readDatabase(dbPath);
    expect(scripted.notes).toEqual(numberedNotes);
    expect(scripted.files).toEqual(savedFiles);
    expect(scripted.reviews).toEqual([expect.objectContaining({ next_note_number: firstNumber, inbox_revision: 0 }), expect.objectContaining({ next_note_number: 2, inbox_revision: 0 })]);
  } else {
    openStorage(dbPath).close();
  }

  const migrated = readDatabase(dbPath);
  expect(migrated.notes).toEqual(numberedNotes);
  expect(migrated.files).toEqual(savedFiles);
  expect(migrated.reviews).toEqual([expect.objectContaining({ next_note_number: firstNumber, inbox_revision: 0 }), expect.objectContaining({ next_note_number: 2, inbox_revision: 0 })]);
  if (path === "script") runScript(dbPath, join(dir, "backup-second.db"));
  else openStorage(dbPath).close();
  expect(readDatabase(dbPath)).toEqual(migrated);

  const storage = openStorage(dbPath);
  let deleted: { id: number; number: number };
  try {
    expect(storage.getSnapshot(repoId, prNumber, "file")).toEqual({ baseContent: "before", headContent: "after" });
    expect(storage.getInbox(request).entries[0]).toMatchObject({ reviewVersion: 0, handoffState: { revision: 0, handoff: null }, waitingNoteIds: [1], files: [{ path: "file", checked: true }] });
    expect(storage.putFileState(repoId, prNumber, { path: "new-file", checked: true, baseHash: null, headHash: "head", baseContent: null, headContent: "new", machine: "test" }).checked).toBe(true);
    expect(storage.putFileState(repoId, prNumber, { path: "new-file", checked: false }).checked).toBe(false);
    deleted = storage.addNote(repoId, prNumber, newNote);
    expect(deleted.number).toBe(firstNumber);
    expect(deleted.id).toBeGreaterThan(4);
    expect(storage.putHandoff(repoId, prNumber, { expectedRevision: 0, headSha: "a".repeat(40), by: "Builder", message: null }).revision).toBe(1);
    expect(storage.getInbox(request).entries[0]?.reviewVersion).toBe(4);
    expect(storage.deleteNote(repoId, prNumber, deleted.id)).toBe(true);
  } finally { storage.close(); }

  const beforeReopen = readDatabase(dbPath);
  if (path === "script") runScript(dbPath, join(dir, "backup-after-delete.db"));
  const reopened = openStorage(dbPath);
  try {
    expect(readDatabase(dbPath)).toEqual(beforeReopen);
    expect(reopened.getInbox(request).entries[0]).toMatchObject({ reviewVersion: 5, handoffState: { revision: 1 } });
    const next = reopened.addNote(repoId, prNumber, newNote);
    expect(next.number).toBe(deleted.number + 1);
    expect(next.id).toBeGreaterThan(deleted.id);
  } finally { reopened.close(); }
  const persisted = readDatabase(dbPath);
  expect(persisted.notes.slice(0, savedNotes.length)).toEqual(numberedNotes);
  expect(persisted.files[0]).toEqual(savedFiles[0]);
  const db = new Database(dbPath);
  try {
    expect(() => db.prepare("INSERT INTO notes (review_id, review_number, text) VALUES (1, 2, 'Duplicate')").run()).toThrow(/UNIQUE/);
  } finally { db.close(); }
});


it.each(["direct", "script"] as const)("upgrades a 0.11.3 Finish via %s and retains it exactly", path => {
  const dir = mkdtempSync(join(tmpdir(), "gander-migration-"));
  const dbPath = join(dir, "review.db");
  seedOldDatabase(dbPath, "0.11.2");
  const db = new Database(dbPath);
  const at = "2026-01-01T00:00:00.000Z";
  const finish = { headSha: "a".repeat(40), baseSha: "b".repeat(40), handoffRevision: 1, at, files: [{ path: "file", baseHash: "b", headHash: "h" }] };
  try {
    db.exec(`ALTER TABLE reviews ADD COLUMN inbox_revision INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE review_handoffs (review_id INTEGER PRIMARY KEY REFERENCES reviews(id), revision INTEGER NOT NULL, head_sha TEXT, by_name TEXT, at TEXT, message TEXT);
      CREATE TABLE review_finishes (review_id INTEGER PRIMARY KEY REFERENCES reviews(id), head_sha TEXT NOT NULL, base_sha TEXT NOT NULL, handoff_revision INTEGER, at TEXT NOT NULL, files TEXT NOT NULL);
      UPDATE reviews SET inbox_revision = 4 WHERE id = 1;`);
    db.prepare("INSERT INTO review_handoffs VALUES (1, 1, ?, 'Builder', ?, NULL)").run(finish.headSha, at);
    db.prepare("INSERT INTO review_finishes VALUES (1, ?, ?, 1, ?, ?)").run(finish.headSha, finish.baseSha, at, JSON.stringify(finish.files));
  } finally { db.close(); }
  const old = readDatabase(dbPath);
  if (path === "script") runScript(dbPath, join(dir, "backup.db"));
  const storage = openStorage(dbPath);
  try {
    expect(storage.getInbox(request).entries[0]).toMatchObject({ finish, reviewVersion: 4 });
    expect(readDatabase(dbPath)).toMatchObject({ notes: old.notes, files: old.files, handoffs: old.handoffs, reviews: old.reviews, finishes: [{ ...old.finishes[0] as object, previous: null }] });
    expect(storage.reopenReview(repoId, prNumber, 4)).toMatchObject({ finish: null, reviewVersion: 5 });
  } finally { storage.close(); }
});
