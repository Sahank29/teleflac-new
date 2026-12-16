// Restore the SQLite database from a backup. STOP TeleFLAC FIRST.
//   docker compose stop teleflac
//   docker compose run --rm --no-deps teleflac node scripts/restore.mjs                       (list backups)
//   docker compose run --rm --no-deps teleflac node scripts/restore.mjs teleflac-20261216T020000000Z.sqlite
//   docker compose start teleflac
// The current database (and its -wal/-shm files) is moved aside as teleflac.sqlite.pre-restore-<time>,
// never deleted. Pass --force only if you are sure the app is stopped but the heartbeat file is recent.
import path from "node:path";
import fs from "node:fs";
import { listBackups, restoreBackup } from "../src/backup.js";
import { resolvePaths } from "./paths.mjs";

const { dbPath, backupDir } = resolvePaths();
const args = process.argv.slice(2);
const force = args.includes("--force");
const name = args.find((a) => !a.startsWith("--"));

if (!name) {
  const backups = listBackups(backupDir);
  if (!backups.length) { console.log(`[Restore] No backups found in ${backupDir}`); process.exit(1); }
  console.log(`[Restore] Backups in ${backupDir} (newest first):`);
  for (const b of backups) console.log(`  ${b.name}  ${b.bytes} bytes`);
  console.log("\nRun again with a backup name (or 'latest') to restore it.");
  process.exit(0);
}

const chosen = name === "latest" ? listBackups(backupDir)[0]?.file
  : fs.existsSync(name) ? name : path.join(backupDir, path.basename(name));
if (!chosen) { console.error("[Restore] No backups found."); process.exit(1); }
try {
  const out = restoreBackup({ backupFile: chosen, dbFile: dbPath, force });
  console.log(`[Restore] Restored ${out.restored} from ${out.from} (${out.tracks} tracks).`);
  for (const p of out.previous) console.log(`[Restore] Previous file kept as ${p}`);
  console.log("[Restore] Start TeleFLAC again; the next scan continues from the restored checkpoints.");
} catch (e) {
  console.error(`[Restore] ${e.message}`);
  process.exit(1);
}
