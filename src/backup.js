// SQLite backups with rotation, plus the restore procedure used by scripts/restore.mjs.
import fs from "node:fs";
import path from "node:path";
import { verifyDatabase, finalizeBackupFile } from "./db.js";

// teleflac-YYYYMMDDTHHMMSSmmmZ.sqlite: unique per millisecond, so names sort in creation order.
const BACKUP_NAME = /^teleflac-(\d{8}T\d{9}Z)\.sqlite$/;
const stamp = (d = new Date()) => d.toISOString().replace(/[-:.]/g, "");

export function listBackups(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.map((name) => [name, BACKUP_NAME.exec(name)]).filter(([, m]) => m).map(([name, m]) => {
    const file = path.join(dir, name);
    const st = fs.statSync(file);
    return { name, file, bytes: st.size, mtimeMs: st.mtimeMs };
  }).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)); // newest first
}

export class BackupManager {
  /**
   * @param {import("./db.js").LibraryStore} store
   * @param {{dir: string, retention?: number, intervalHours?: number, log?: Function}} opts
   */
  constructor(store, { dir, retention = 7, intervalHours = 24, log = () => {} }) {
    this.store = store;
    this.dir = dir;
    this.retention = Math.max(1, Math.trunc(Number(retention) || 1));
    this.intervalHours = Math.max(0, Number(intervalHours) || 0);
    this.log = log;
    this.running = null;
    this.timer = null;
    this.last = store.getMeta?.("last_backup") || null;
  }

  start() {
    if (!this.intervalHours || this.timer) return;
    this.timer = setInterval(() => this.run("scheduled").catch(() => {}), this.intervalHours * 3_600_000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Create one verified backup and apply retention. Concurrent callers share the same run. */
  run(reason = "manual") {
    if (!this.running) this.running = this._run(reason).finally(() => { this.running = null; });
    return this.running;
  }

  async _run(reason) {
    const started = Date.now();
    fs.mkdirSync(this.dir, { recursive: true });
    // Names must sort after every existing backup, even within one millisecond or if the clock moved back.
    const newest = BACKUP_NAME.exec(listBackups(this.dir)[0]?.name || "")?.[1];
    let when = new Date();
    if (newest) {
      const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/.exec(newest);
      const last = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
      if (when.getTime() <= last) when = new Date(last + 1);
    }
    const name = `teleflac-${stamp(when)}.sqlite`;
    const final = path.join(this.dir, name);
    const partial = final + ".partial";
    if (path.resolve(final) === path.resolve(this.store.file)) throw new Error("Backup path would overwrite the primary database");
    this.log("backup_started", { reason, file: name });
    try {
      await this.store.backup(partial); // SQLite online backup API: consistent even with an active WAL
      const check = finalizeBackupFile(partial); // single self-contained file + integrity check
      if (!check.ok) throw new Error(`backup integrity check failed: ${check.result}`);
      fs.renameSync(partial, final);
      const bytes = fs.statSync(final).size;
      const removed = this.rotate();
      this.last = { file: name, at: new Date().toISOString(), bytes, tracks: check.tracks, reason };
      try { this.store.setMeta("last_backup", this.last); } catch { /* database closing */ }
      this.log("backup_completed", { file: name, bytes, songs: check.tracks, removedOld: removed.length, durationMs: Date.now() - started });
      return { ...this.last, path: final, removed };
    } catch (e) {
      for (const f of [partial, partial + "-wal", partial + "-shm", partial + "-journal"]) fs.rmSync(f, { force: true });
      this.log("backup_failed", { reason, error: e.message }, true);
      throw e;
    }
  }

  /** Delete the oldest backups beyond the retention count. Only touches files named like backups. */
  rotate() {
    const primary = path.resolve(this.store.file);
    const removed = [];
    for (const b of listBackups(this.dir).slice(this.retention)) {
      if (path.resolve(b.file) === primary) continue;
      fs.rmSync(b.file, { force: true });
      removed.push(b.name);
    }
    return removed;
  }
}

/** Touch a small file every minute so the restore tool can tell that the app is still running. */
export function startHeartbeat(file, intervalMs = 60_000) {
  const beat = () => { try { fs.writeFileSync(file, String(Date.now())); } catch { /* read-only or gone */ } };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); try { fs.rmSync(file, { force: true }); } catch { /* ignore */ } };
}

/**
 * Replace the primary database with a backup. The app must be stopped first.
 * The current database (with its -wal/-shm files) is moved aside, never deleted.
 */
export function restoreBackup({ backupFile, dbFile, heartbeatFile = dbFile + ".heartbeat", force = false, now = Date.now() }) {
  if (!fs.existsSync(backupFile)) throw new Error(`Backup not found: ${backupFile}`);
  if (path.resolve(backupFile) === path.resolve(dbFile)) throw new Error("The backup file is the primary database");
  if (!force && fs.existsSync(heartbeatFile)) {
    const age = now - fs.statSync(heartbeatFile).mtimeMs;
    if (age < 150_000) throw new Error("TeleFLAC appears to be running (heartbeat is fresh). Stop it first, or pass --force.");
  }
  const check = verifyDatabase(backupFile);
  if (!check.ok) throw new Error(`Backup failed its integrity check: ${check.result}`);
  fs.mkdirSync(path.dirname(path.resolve(dbFile)), { recursive: true });
  const aside = `${dbFile}.pre-restore-${stamp()}`;
  const moved = [];
  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs.existsSync(dbFile + suffix)) { fs.renameSync(dbFile + suffix, aside + suffix); moved.push(aside + suffix); }
  }
  const tmp = dbFile + ".restoring";
  fs.copyFileSync(backupFile, tmp);
  fs.renameSync(tmp, dbFile);
  const after = verifyDatabase(dbFile);
  return { restored: dbFile, from: backupFile, tracks: after.tracks, previous: moved };
}
