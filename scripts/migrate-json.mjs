// Import a legacy index-v1.json into the SQLite database without starting Telegram.
// The server does this automatically on startup when DATA_DIR/index-v1.json exists; use this to import a
// file from somewhere else, e.g. a copy taken from an older deployment. The JSON file is not modified.
//   docker compose run --rm --no-deps teleflac node scripts/migrate-json.mjs /data/old/index-v1.json
import fs from "node:fs";
import { LibraryStore } from "../src/db.js";
import { migrateLegacyJson } from "../src/migrate.js";
import { resolvePaths } from "./paths.mjs";

const file = process.argv[2];
if (!file || !fs.existsSync(file)) { console.error("Usage: node scripts/migrate-json.mjs <path/to/index-v1.json>"); process.exit(1); }
const { dbPath } = resolvePaths();
const store = new LibraryStore(dbPath);
try {
  const result = await migrateLegacyJson(store, file, {
    log: (event, details) => console.log(`[${event}]`, JSON.stringify(details)),
  });
  console.log(`[Migrate] ${result.skipped ? "Already imported" : "Imported"} · ${result.total} records · ${result.present} stored · ${result.merged} merged as duplicates`);
  console.log(`[Migrate] Database: ${dbPath} · ${store.rawCount()} tracks`);
} catch (e) {
  console.error(`[Migrate] ${e.message}`);
  process.exitCode = 1;
} finally {
  store.close();
}
