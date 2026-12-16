// Resolves the same database and backup paths as the server (DATA_DIR, DB_PATH, BACKUP_DIR).
import os from "node:os";
import path from "node:path";

export function resolvePaths() {
  const dataDir = process.env.DATA_DIR || path.join(os.tmpdir(), "teleflac-cache");
  const dbPath = process.env.DB_PATH || process.env.SQLITE_PATH || path.join(dataDir, "teleflac.sqlite");
  const backupDir = process.env.BACKUP_DIR || path.join(path.dirname(dbPath), "backups");
  return { dataDir, dbPath, backupDir };
}
