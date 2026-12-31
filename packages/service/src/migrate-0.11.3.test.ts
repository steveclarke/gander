import Database from "better-sqlite3";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { openStorage } from "./storage.js";

// The schema from service 0.11.2, preserved here to exercise the one-off migration.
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

function seedOldDatabase(dbPath: string) {
  const old = new Database(dbPath);
  old.exec(OLD_SCHEMA);
  old.exec(`INSERT INTO reviews (id, repo_id, pr_number, next_note_number) VALUES (1, 'example/project', 7, 2);
    INSERT INTO notes (review_id, review_number, path, line, text, state, head_sha, in_progress_note) VALUES (1, 1, 'file', 1, 'question', 'in_progress', 'sha', 'waiting');`);
  old.prepare("INSERT INTO file_states (review_id, path, checked, base_hash, head_hash, base_content, head_content, checked_at, machine) VALUES (1, 'file', 1, 'b', 'h', ?, ?, '2026-01-01T00:00:00.000Z', 'test')").run(gzipSync('before'), gzipSync('after'));
  const savedNotes = old.prepare("SELECT * FROM notes").all();
  const savedFiles = old.prepare("SELECT * FROM file_states").all();
  old.close();
  return { savedNotes, savedFiles };
}

it("backs up and migrates released review data without changing ticks, snapshots or notes", () => {
  const dir = mkdtempSync(join(tmpdir(), "gander-inbox-migration-"));
  const dbPath = join(dir, "review.db");
  const backupPath = join(dir, "backup.db");
  const { savedNotes, savedFiles } = seedOldDatabase(dbPath);
  const serviceRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/migrate-0.11.3.ts", dbPath, backupPath], { cwd: serviceRoot, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  if (process.platform !== "win32") expect(statSync(backupPath).mode & 0o777).toBe(0o600);
  const backup = new Database(backupPath, { readonly: true });
  expect(backup.prepare("SELECT * FROM notes").all()).toEqual(savedNotes);
  expect(backup.prepare("SELECT * FROM file_states").all()).toEqual(savedFiles);
  backup.close();
  const migrated = new Database(dbPath, { readonly: true });
  expect(migrated.prepare("SELECT * FROM notes").all()).toEqual(savedNotes);
  expect(migrated.prepare("SELECT * FROM file_states").all()).toEqual(savedFiles);
  migrated.close();
  const storage = openStorage(dbPath);
  try {
    expect(storage.getSnapshot("example/project", 7, "file")).toEqual({ baseContent: "before", headContent: "after" });
    expect(storage.getInbox({ repositories: [{ repoId: "example/project", prNumbers: [7] }] }).entries[0]).toMatchObject({ reviewVersion: 0, handoffState: { revision: 0, handoff: null }, waitingNoteIds: [1], files: [{ path: "file", checked: true }] });
  } finally { storage.close(); }
});

it("opens a 0.11.2 database directly, then allows mutations without changing its existing rows", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "gander-inbox-direct-")), "review.db");
  const { savedNotes, savedFiles } = seedOldDatabase(dbPath);
  const repoId = "example/project";
  const prNumber = 7;
  const request = { repositories: [{ repoId, prNumbers: [prNumber] }] };
  const storage = openStorage(dbPath);
  try {
    expect(storage.getInbox(request).entries[0]).toMatchObject({ reviewVersion: 0, waitingNoteIds: [1], files: [{ path: "file", checked: true }] });
    const file = storage.putFileState(repoId, prNumber, { path: "new-file", checked: true, baseHash: null, headHash: "head", baseContent: null, headContent: "new", machine: "test" });
    expect(file.checked).toBe(true);
    expect(storage.putFileState(repoId, prNumber, { path: "new-file", checked: false }).checked).toBe(false);
    expect(storage.addNote(repoId, prNumber, { path: null, line: null, text: "new note", headSha: null, sourceContext: null }).number).toBe(2);
    expect(storage.putHandoff(repoId, prNumber, { expectedRevision: 0, headSha: "a".repeat(40), by: "Builder", message: null }).revision).toBe(1);
    expect(storage.getInbox(request).entries[0]?.reviewVersion).toBe(4);
  } finally { storage.close(); }
  const reopened = openStorage(dbPath);
  try {
    expect(reopened.getInbox(request).entries[0]).toMatchObject({ reviewVersion: 4, handoffState: { revision: 1 } });
    expect(reopened.getSnapshot(repoId, prNumber, "file")).toEqual({ baseContent: "before", headContent: "after" });
  } finally { reopened.close(); }
  const persisted = new Database(dbPath, { readonly: true });
  try {
    expect(persisted.prepare("SELECT * FROM notes WHERE id = 1").all()).toEqual(savedNotes);
    expect(persisted.prepare("SELECT * FROM file_states WHERE path = 'file'").all()).toEqual(savedFiles);
  } finally { persisted.close(); }
});
