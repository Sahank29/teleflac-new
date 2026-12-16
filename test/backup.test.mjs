import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { LibraryStore } from "../src/db.js";
import { BackupManager, listBackups, restoreBackup, startHeartbeat } from "../src/backup.js";
import { tmpDir, legacyRecord } from "./helpers.mjs";

// 10. Backup and restore
test("online backup is consistent while the WAL is active, verified, and rotated without touching the primary", async () => {
  const dir = tmpDir();
  const dbFile = path.join(dir, "teleflac.sqlite");
  const store = new LibraryStore(dbFile);
  store.addRecords(Array.from({ length: 500 }, (_, i) => legacyRecord(1, i + 1)));
  store.setCheckpoint("1", 500);
  assert.ok(fs.existsSync(dbFile + "-wal") && fs.statSync(dbFile + "-wal").size > 0, "uncheckpointed WAL exists");
  const backupDir = path.join(dir, "backups");
  fs.mkdirSync(backupDir);
  fs.writeFileSync(path.join(backupDir, "notes.txt"), "keep me"); // unrelated files are never rotated away
  const mgr = new BackupManager(store, { dir: backupDir, retention: 2 });
  const first = await mgr.run();
  const copy = new LibraryStore(first.path, { readonly: true });
  assert.equal(copy.rawCount(), 500, "backup contains data that was still only in the WAL");
  assert.equal(copy.getCheckpoint("1"), 500);
  copy.close();
  for (let i = 0; i < 3; i++) { store.addRecord(legacyRecord(1, 1000 + i)); await mgr.run(); }
  const names = listBackups(backupDir).map((b) => b.name);
  assert.equal(names.length, 2, "retention keeps the newest 2");
  assert.ok(fs.existsSync(path.join(backupDir, "notes.txt")));
  assert.ok(fs.existsSync(dbFile), "primary database is never deleted by rotation");
  assert.equal(store.rawCount(), 503);
  assert.equal(store.getMeta("last_backup").file, names[0]);
  assert.deepEqual(fs.readdirSync(backupDir).filter((f) => f !== "notes.txt").sort(), names.slice().sort(),
    "only finished single-file backups remain (no .partial, -wal or -shm files)");
  const verify = new LibraryStore(path.join(backupDir, names[0]), { readonly: true });
  verify.close();
  assert.equal(fs.readdirSync(backupDir).some((f) => /-(wal|shm)$/.test(f)), false, "opening a backup creates no WAL files");
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("restore replaces the database, keeps the previous files, and refuses while the app is running", async () => {
  const dir = tmpDir();
  const dbFile = path.join(dir, "teleflac.sqlite");
  const store = new LibraryStore(dbFile);
  store.addRecords(Array.from({ length: 100 }, (_, i) => legacyRecord(2, i + 1)));
  const mgr = new BackupManager(store, { dir: path.join(dir, "backups"), retention: 5 });
  const backup = await mgr.run();
  store.addRecords(Array.from({ length: 50 }, (_, i) => legacyRecord(2, 500 + i))); // changes after the backup
  const stopBeat = startHeartbeat(dbFile + ".heartbeat");
  assert.throws(() => restoreBackup({ backupFile: backup.path, dbFile }), /appears to be running/);
  stopBeat();
  store.close(); // app stopped
  const out = restoreBackup({ backupFile: backup.path, dbFile });
  assert.equal(out.tracks, 100);
  assert.ok(out.previous.some((p) => p.includes(".pre-restore-")), "previous database kept");
  const reopened = new LibraryStore(dbFile);
  assert.equal(reopened.rawCount(), 100);
  reopened.close();
  const previous = new LibraryStore(out.previous.find((p) => !p.endsWith("-wal") && !p.endsWith("-shm")), { readonly: true });
  assert.equal(previous.rawCount(), 150, "the replaced database is intact");
  previous.close();
  fs.writeFileSync(path.join(dir, "broken.sqlite"), "not a database");
  assert.throws(() => restoreBackup({ backupFile: path.join(dir, "broken.sqlite"), dbFile }));
  assert.equal(new LibraryStore(dbFile, { readonly: true }).rawCount(), 100, "a bad backup is never swapped in");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("backup and restore scripts work from the command line", () => {
  const dir = tmpDir();
  const env = { ...process.env, DATA_DIR: dir, DB_PATH: "", BACKUP_DIR: "", BACKUP_RETENTION: "3" };
  const store = new LibraryStore(path.join(dir, "teleflac.sqlite"));
  store.addRecords(Array.from({ length: 10 }, (_, i) => legacyRecord(3, i + 1)));
  store.close();
  const out = execFileSync(process.execPath, ["scripts/backup.mjs"], { env, encoding: "utf8" });
  assert.match(out, /Wrote .*teleflac-\d{8}T\d{9}Z\.sqlite \(10 tracks/);
  const list = execFileSync(process.execPath, ["scripts/restore.mjs"], { env, encoding: "utf8" });
  assert.match(list, /teleflac-\d{8}T\d{9}Z\.sqlite/);
  const restored = execFileSync(process.execPath, ["scripts/restore.mjs", "latest"], { env, encoding: "utf8" });
  assert.match(restored, /Restored .* \(10 tracks\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});
