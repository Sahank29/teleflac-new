import crypto from "node:crypto";
import { createApp } from "./app.js";
import { TelegramSource } from "./telegram.js";
import { installFileLogging } from "./logger.js";

// Each setting accepts its own name or an alias, so it also runs on a service that already has
// TELEGRAM_* / URL_SECRET variables set.
const ALIASES = {
  ADDON_SECRET: ["URL_SECRET"],
  TG_API_ID: ["TELEGRAM_API_ID"],
  TG_API_HASH: ["TELEGRAM_API_HASH"],
  TG_SESSION: ["TELEGRAM_SESSION_STRING"],
  TG_CHANNELS: ["TELEGRAM_CHANNEL", "TELEGRAM_CHANNELS"],
  DB_PATH: ["SQLITE_PATH"],
  SNAPSHOT_UPLOAD: ["TG_SNAPSHOT_UPLOAD"],
};
const env = (k) => [k, ...(ALIASES[k] || [])].map((n) => process.env[n]).find((v) => v !== undefined && v !== "");
const configError = (msg) => { console.error(`[CONFIG ERROR] ${msg}`); process.exit(1); };
const need = (k) => env(k) || configError(`Missing setting: ${k}${ALIASES[k] ? ` (or ${ALIASES[k].join(" / ")})` : ""}`);
const num = (k, fallback, { min = 0 } = {}) => {
  const raw = env(k);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) configError(`${k} must be a number >= ${min} (got "${raw}")`);
  return n;
};
const bool = (k, fallback) => {
  const raw = env(k);
  return raw === undefined ? fallback : /^(1|true|yes|on)$/i.test(raw);
};

const logs = installFileLogging({
  dir: env("LOG_DIR") || "",
  maxBytes: num("LOG_MAX_MB", 10, { min: 1 }) * 1024 * 1024,
  maxFiles: num("LOG_MAX_FILES", 5, { min: 1 }),
});

// OPEN_ACCESS=1 serves plain links (/manifest.json, /search, /stream/:id) with no secret in the URL.
// Anyone who has the link can then search and stream the channel through your Telegram account.
const openAccess = bool("OPEN_ACCESS", false);
const secret = openAccess ? "" : need("ADDON_SECRET");
if (!openAccess && secret.length < 16) configError("ADDON_SECRET must be at least 16 characters");
// Signs the /media links. Stable across restarts: derived from the addon secret, or from the session
// string in open mode (so stream links from before a restart still play).
const mediaSecret = env("MEDIA_SECRET") ||
  crypto.createHmac("sha256", secret || need("TG_SESSION")).update("bitchord-telegram-media").digest("hex");

let source;
try {
  source = new TelegramSource({
    apiId: Number(need("TG_API_ID")),
    apiHash: need("TG_API_HASH"),
    session: need("TG_SESSION"),
    channels: need("TG_CHANNELS").split(",").map((s) => s.trim()).filter(Boolean),
    indexLimit: num("TG_INDEX_LIMIT", 0), // 0 = whole channel
    dataDir: env("DATA_DIR") || "", // persistent directory, e.g. /data (temp folder when unset)
    dbPath: env("DB_PATH") || "", // default: <DATA_DIR>/teleflac.sqlite
    refreshMinutes: num("TG_REFRESH_MINUTES", 30, { min: 1 }),
    busyTimeoutMs: num("DB_BUSY_TIMEOUT_MS", 5000),
    cacheMaxEntries: num("CACHE_MAX_ENTRIES", 500, { min: 1 }),
    messageCacheTtlMs: num("MESSAGE_CACHE_TTL_SECONDS", 600, { min: 1 }) * 1000,
    searchCacheTtlMs: num("SEARCH_CACHE_TTL_SECONDS", 300, { min: 1 }) * 1000,
    snapshotUpload: bool("SNAPSHOT_UPLOAD", true),
    snapshotRestore: bool("SNAPSHOT_RESTORE", true),
    snapshotKeep: num("SNAPSHOT_KEEP", 2, { min: 1 }),
    backupDir: env("BACKUP_DIR") || "", // default: <database folder>/backups
    backupIntervalHours: num("BACKUP_INTERVAL_HOURS", 24), // 0 disables scheduled backups
    backupRetention: num("BACKUP_RETENTION", 7, { min: 1 }),
    // With a persistent DATA_DIR, local backups cover restores, so Saved Messages snapshots are throttled.
    // Without one (e.g. Render free), the snapshot is the only copy: upload after every change as before.
    snapshotMinIntervalMs: num("SNAPSHOT_MIN_INTERVAL_HOURS", env("DATA_DIR") ? 6 : 0) * 3_600_000,
    streamPrefetch: num("STREAM_PREFETCH", 2),
    flacMetadata: bool("FLAC_METADATA", true),
    metadataPerMinute: num("METADATA_RATE_PER_MINUTE", 60, { min: 1 }),
  });
} catch (e) {
  configError(`Could not open the SQLite database: ${e.message}. Check that DATA_DIR/DB_PATH exists and is writable by the container user.`);
}

const publicUrl = env("PUBLIC_URL") || process.env.RENDER_EXTERNAL_URL || "";
console.log("[Startup] Initializing TeleFLAC HTTP service…");
console.log(`[Database] SQLite · ${source.cfg.dbPath} · backups ${source.backups.intervalHours ? `every ${source.backups.intervalHours}h, keep ${source.backups.retention}` : "scheduled backups off"}`);
const app = createApp(source, { secret, mediaSecret, publicUrl });
const port = num("PORT", 8787, { min: 1 });

// Listen first so health checks pass while Telegram connects.
const server = app.listen(port, () => console.log(`[HTTP Ready] Listening on port ${port}${openAccess ? " · open access" : ""}`));
source.start().then(() => {
  console.log("[Addon Ready] Telegram music source initialized");
  const host = publicUrl || `http://<your-host>:${port}`;
  console.log(`[Addon] BitChord manifest: ${host}${openAccess ? "" : "/<ADDON_SECRET>"}/manifest.json`);
}).catch(async (e) => {
  console.error("[Startup Failed]", e.message);
  try { await source.stop({ timeoutMs: 2000 }); } catch { /* exiting anyway */ }
  await logs?.close();
  process.exit(1);
});

// Graceful shutdown (docker stop / compose down send SIGTERM): stop accepting requests, give open
// streams a moment, then close Telegram and checkpoint + close SQLite.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] ${signal} received · closing HTTP server`);
  const force = setTimeout(() => { console.error("[Shutdown] Timed out; exiting"); process.exit(1); }, num("SHUTDOWN_TIMEOUT_SECONDS", 25, { min: 1 }) * 1000);
  force.unref();
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeIdleConnections?.();
    setTimeout(() => { server.closeAllConnections?.(); resolve(); }, 5000).unref();
  });
  try { await source.stop(); } catch (e) { console.error("[Shutdown] Source stop failed:", e.message); }
  await logs?.close();
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
