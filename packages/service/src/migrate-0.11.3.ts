import Database from "better-sqlite3";
import { chmodSync, existsSync, renameSync } from "node:fs";
import { ensureInboxSchema } from "./storage.js";

const [databasePath = "/data/gander.db", backupPath] = process.argv.slice(2);

async function main(): Promise<void> {
  if (!backupPath) throw new Error("Usage: migrate-0.11.3.ts DATABASE_PATH BACKUP_PATH");
  if (!existsSync(databasePath)) return;
  const partial = `${backupPath}.partial`;
  if (existsSync(backupPath) || existsSync(partial)) throw new Error("Backup path already exists");
  const db = new Database(databasePath);
  try {
    await db.backup(partial);
    chmodSync(partial, 0o600);
    const backup = new Database(partial, { readonly: true });
    try {
      if (backup.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("Backup integrity check failed");
    } finally { backup.close(); }
    renameSync(partial, backupPath);
    ensureInboxSchema(db);
    console.log(`Backed up ${databasePath} to ${backupPath}; applied inbox migration.`);
  } finally { db.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
