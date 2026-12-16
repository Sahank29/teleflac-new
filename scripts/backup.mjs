// Create one verified SQLite backup now (safe while TeleFLAC is running) and apply BACKUP_RETENTION.
//   docker compose exec teleflac node scripts/backup.mjs
//   npm run backup                     (outside Docker; uses DATA_DIR / DB_PATH / BACKUP_DIR)
import fs from "node:fs";
import { LibraryStore } from "../src/db.js";
import { BackupManager, listBackups } from "../src/backup.js";
import { resolvePaths } from "./paths.mjs";

const { dbPath, backupDir } = resolvePaths();
if (!fs.existsSync(dbPath)) { console.error(`[Backup] Database not found: ${dbPath}`); process.exit(1); }
const store = new LibraryStore(dbPath, { busyTimeoutMs: Number(process.env.DB_BUSY_TIMEOUT_MS || 5000) });
try {
  const manager = new BackupManager(store, {
    dir: backupDir,
    retention: Number(process.env.BACKUP_RETENTION || 7),
    log: (event, details, error) => (error ? console.error : console.log)(`[${event}]`, JSON.stringify(details)),
  });
  const result = await manager.run("manual (script)");
  console.log(`[Backup] Wrote ${result.path} (${result.tracks} tracks, ${result.bytes} bytes)`);
  console.log("[Backup] Available backups:");
  for (const b of listBackups(backupDir)) console.log(`  ${b.name}  ${b.bytes} bytes`);
} finally {
  store.close();
}
