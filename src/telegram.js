import { TelegramClient, Api, utils } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import bigInt from "big-integer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { normalize, parseFileName, formatBytes } from "./util.js";
import { LibraryStore } from "./db.js";
import { BoundedCache } from "./cache.js";
import { BackupManager, startHeartbeat } from "./backup.js";
import { LEGACY_FILE, migrateLegacyJson, archiveLegacyFile, exportLegacyJson } from "./migrate.js";
import { parseFlacHeader, FLAC_HEADER_BYTES } from "./flac.js";

export { songKey } from "./library.js";

const MIB = 1024 * 1024;
const FIRST_CHUNK = 256 * 1024; // small first request: playback/seek starts sooner

/**
 * Byte ranges to request from Telegram for [start, end]. upload.getFile requires a limit that divides
 * 1 MiB and a request that never crosses a 1 MiB boundary; using offsets that are multiples of the limit
 * guarantees both. The first request is 256 KiB, then 256 KiB steps until 1 MiB-aligned, then 1 MiB.
 */
export function* chunkPlan(start, end) {
  let off = start - (start % FIRST_CHUNK);
  let first = true;
  while (off <= end) {
    const limit = !first && off % MIB === 0 ? MIB : FIRST_CHUNK;
    yield { offset: off, limit };
    off += limit;
    first = false;
  }
}
const MIMES = new Map(); // intern repeated mime strings
const AUDIO_EXT = /\.(flac|mp3|m4a|aac|wav|aiff?|ogg|opus|wma|alac)$/i;
const SNAP_TAG = "teleflac-index-v1"; // caption prefix of the snapshot file kept in Saved Messages
const CHANNELS_TAG = "teleflac-channels-v1"; // persistent channel configuration in Saved Messages
const INDEX_BATCH = 500; // records per SQLite transaction while scanning
/** Seconds Telegram asks us to wait (FLOOD_WAIT_X), or 0. */
const floodSeconds = (e) => Number(e?.seconds) || Number(/FLOOD_WAIT_(\d+)/.exec(e?.errorMessage || e?.message || "")?.[1]) || 0;

const EVENT_LABELS = {
  unhandled_rejection: "Unhandled Error",
  startup_connecting: "Startup",
  startup_verifying_session: "Telegram Session",
  startup_loading_channels: "Channel Setup",
  startup_checking_cache: "Index Setup",
  startup_ready: "Ready",
  refresh_scheduled: "Refresh Scheduled",
  connection_warning: "Connection Warning",
  connection_reconnected: "Connection Restored",
  connection_reconnect_failed: "Connection Failed",
  channel_dialog_warmup_failed: "Telegram Dialog Cache Warning",
  channel_ready: "Channel Ready",
  channel_resolve_started: "Channel Resolve",
  channel_resolve_failed: "Channel Resolve Failed",
  channel_already_configured: "Channel Already Configured",
  channel_added: "Channel Added",
  channel_config_restore_started: "Channel Config Restore",
  channel_config_import_skipped: "Channel Config",
  channel_config_imported: "Channel Config Restored",
  channel_config_import_failed: "Channel Config Restore Failed",
  channel_config_save_started: "Channel Config Save",
  channel_config_exported: "Channel Config Saved",
  channel_config_save_failed: "Channel Config Save Failed",
  index_cache_load_started: "Cache Load",
  index_cache_loaded: "Cache Loaded",
  index_cache_load_failed: "Cache Load Failed",
  duplicates_removed: "Duplicates Removed",
  index_cache_save_started: "Cache Save",
  index_cache_saved: "Cache Saved",
  index_cache_save_failed: "Cache Save Failed",
  snapshot_lookup_failed: "Snapshot Lookup Failed",
  snapshot_import_started: "Index Import",
  snapshot_import_skipped: "Index Import Skipped",
  snapshot_extract_started: "Index Extract",
  snapshot_import_completed: "Index Import Complete",
  snapshot_import_failed: "Index Import Failed",
  snapshot_export_started: "Index Export",
  snapshot_export_ready: "Index Export Ready",
  snapshot_uploaded: "Index Upload Complete",
  snapshot_upload_failed: "Index Upload Failed",
  old_snapshots_cleanup_started: "Snapshot Cleanup",
  old_snapshots_deleted: "Old Snapshots Cleaned",
  old_snapshot_cleanup_failed: "Snapshot Cleanup Failed",
  index_queued: "Index Queued",
  index_started: "Index Started",
  channel_index_started: "Channel Scan Started",
  channel_index_completed: "Channel Scan Complete",
  index_completed: "Index Complete",
  channel_checkpoint_saved: "Channel Checkpoint Saved",
  index_failed: "Index Failed",
  search_local_started: "Local Search",
  search_local_found: "Local Search Found",
  search_cache_hit: "Search Cache Hit",
  search_cache_miss: "Search Cache Empty",
  telegram_search_started: "Telegram Search",
  telegram_search_found: "Telegram Search Found",
  telegram_search_not_found: "Telegram Search Not Found",
  telegram_search_failed: "Telegram Search Failed",
  track_record_resolved: "Track Record Restored",
  track_record_not_found: "Track Record Missing",
  stream_message_loaded: "Stream Message Loaded",
  stream_message_failed: "Stream Message Failed",
  telegram_file_dc_changed: "Telegram DC Changed",
  telegram_file_chunk_retry: "Telegram File Chunk Retry",
  telegram_file_chunk_failed: "Telegram File Chunk Failed",
};

const FIELD_LABELS = {
  songs: "songs",
  added: "new songs",
  count: "items",
  channels: "channels",
  configured: "configured",
  saved: "saved",
  replaced: "replaced",
  replacedSnapshots: "old snapshots",
  messageId: "message",
  title: "",
  query: 'query "',
  channel: "channel",
  ref: "channel",
  reason: "reason",
  error: "error",
  durationMs: "time",
  checked: "checked",
  total: "total",
  filter: "type",
  peerId: "",
  trackId: "",
  afterMessageId: "",
  totalBytes: "library",
  compressedBytes: "compressed",
  bytes: "size",
  size: "file",
  attempt: "attempt",
  minutes: "every",
  mode: "mode",
  stage: "stage",
  dc: "data center",
};

const logEvent = (event, details = {}, error = false) => {
  const label = EVENT_LABELS[event] || event.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
  const fields = [];
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined || value === null) continue;
    const name = FIELD_LABELS[key] ?? key.replace(/([A-Z])/g, " $1").toLowerCase();
    if (key === "peerId" || key === "trackId" || key === "afterMessageId") continue;
    if (key === "durationMs") fields.push(`${name} ${(Number(value) / 1000).toFixed(1)}s`);
    else if (["totalBytes", "compressedBytes", "bytes", "size"].includes(key)) fields.push(`${name} ${formatBytes(Number(value) || 0)}`);
    else if (typeof value === "number") fields.push(`${name} ${value.toLocaleString()}`);
    else if (key === "query") fields.push(`query "${String(value)}"`);
    else fields.push(`${name ? name + " " : ""}${String(value)}`);
  }
  const line = `[${label}]${fields.length ? " · " + fields.join(" · ") : ""}`;
  (error ? console.error : console.log)(line);
};

const logProgress = (label, current, total, extra = "") => {
  if (!Number.isFinite(total) || total <= 0) {
    console.log(`[${label[0] + label.slice(1).toLowerCase()} Progress] ${Number(current || 0).toLocaleString()} processed${extra ? " · " + extra : ""}`);
    return;
  }
  const safeCurrent = Math.min(Math.max(0, current), total);
  const percent = Math.min(100, Math.floor((safeCurrent / total) * 100));
  console.log(`[${label[0] + label.slice(1).toLowerCase()} Progress] ${String(percent).padStart(3, " ")}% · ${formatBytes(safeCurrent)} / ${formatBytes(total)}${extra ? " · " + extra : ""}`);
};

// The Telegram library can throw "Not connected" from its background loop while it reconnects.
// Log it instead of letting it take the whole service down; the watchdog handles the reconnect.
process.on("unhandledRejection", (e) => logEvent("unhandled_rejection", { error: e?.message || e }, true));


export class TelegramSource {
  constructor({
    apiId, apiHash, session, channels = [], indexLimit = 0, refreshMinutes = 30, dataDir = "",
    dbPath = "", busyTimeoutMs = 5000, cacheMaxEntries = 500, messageCacheTtlMs = 600_000, searchCacheTtlMs = 300_000,
    snapshotUpload = true, snapshotRestore = true, snapshotKeep = 2,
    backupDir = "", backupRetention = 7, backupIntervalHours = 24, client = null,
    streamPrefetch = 2, snapshotMinIntervalMs = 0, flacMetadata = true, metadataPerMinute = 30,
  } = {}) {
    // dataDir holds the SQLite database. With no persistent disk (Render free) it defaults to a temp folder,
    // and the index is also saved to / restored from Telegram Saved Messages.
    dataDir = dataDir || path.join(os.tmpdir(), "teleflac-cache");
    dbPath = dbPath || path.join(dataDir, "teleflac.sqlite");
    this.cfg = {
      apiId, apiHash, session, channels: [...channels], indexLimit, refreshMinutes, dataDir, dbPath,
      snapshotUpload, snapshotRestore, snapshotKeep: Math.max(1, Number(snapshotKeep) || 1),
      backupDir: backupDir || path.join(path.dirname(dbPath), "backups"), backupRetention, backupIntervalHours,
      streamPrefetch: Math.max(0, Math.trunc(Number(streamPrefetch) || 0)),
      snapshotMinIntervalMs: Math.max(0, Number(snapshotMinIntervalMs) || 0),
      flacMetadata: Boolean(flacMetadata), metadataPerMinute: Math.max(1, Number(metadataPerMinute) || 30),
    };
    this.initialScanModes = new Map(); // peerId -> "all" | "popular"; removed after the first successful scan
    this.indexing = false;
    this.stopping = false;
    this.scanProgress = { active: false, channel: "", pass: 0, percent: 0, checked: 0, total: 0, message: "Waiting for first scan" };
    this.snapshotSaved = false; // true once a snapshot exists in Saved Messages
    this.snapshotRestored = false; // true when the index was restored from Saved Messages on this start
    this.snapshotImportBytes = 0;
    this.snapshotVersion = -1; // store.version at the last snapshot upload
    this.peers = new Map(); // peerId -> input entity (one per configured channel)
    // SQLite is the source of truth; only configured (resolved) channels are visible to search.
    this.store = new LibraryStore(dbPath, { busyTimeoutMs, activePeers: () => [...this.peers.keys()] });
    // Bounded caches: Telegram message objects (file references expire) and Telegram search fallbacks.
    this.msgCache = new BoundedCache({ maxEntries: cacheMaxEntries, ttlMs: messageCacheTtlMs });
    this.liveCache = new BoundedCache({ maxEntries: cacheMaxEntries, ttlMs: searchCacheTtlMs });
    this.backups = new BackupManager(this.store, { dir: this.cfg.backupDir, retention: backupRetention, intervalHours: backupIntervalHours, log: logEvent });
    this.timers = [];
    this.client = client; // injectable for tests; start() creates the real client when null
    this.ready = false;
    this.indexedOnce = this.store.count > 0 || this.store.rawCount() > 0; // a persisted index is trustworthy
    this.readyPromise = new Promise((r) => (this._resolveReady = r));
  }

  /** Resolves true once Telegram is connected, false if it takes longer than ms. */
  waitReady(ms) {
    if (this.ready) return Promise.resolve(true);
    return Promise.race([
      this.readyPromise.then(() => true),
      new Promise((r) => setTimeout(() => r(false), ms)),
    ]);
  }

  /** Songs visible to search (configured channels only). */
  get size() {
    return this.store.count;
  }

  /** Combined file size of every indexed song, in bytes. */
  get totalBytes() {
    return this.store.bytes;
  }

  /**
   * The only way into the index, so the duplicate rule applies to scans, searches, old links and imports.
   * A better copy replaces the one already indexed. Returns true only for a song that is new to the index.
   */
  addRecord(rec, replace = true) {
    return this.store.addRecord(rec, replace);
  }

  removeRecord(id) {
    this.store.removeRecord(id);
  }

  /** Indexed records that the duplicate rule says are this same song. */
  copiesOf(rec) {
    return this.store.copiesOf(rec);
  }

  /** The indexed copy of this song (the record itself, or the duplicate that was kept). */
  keptCopy(rec) {
    return this.store.keptCopy(rec);
  }

  /** A visible record by id (sync; used by the manager). */
  getRecord(id) {
    const rec = this.store.get(id);
    return rec && this.peers.has(String(rec.peerId)) ? rec : null;
  }

  listSongs(filters, channels = this.listChannels()) {
    return this.store.listSongs(filters, channels);
  }

  channelStats() {
    return this.store.channelStats();
  }

  duplicateCandidates(maxGroups) {
    return this.store.duplicateCandidates(maxGroups);
  }

  idsByFormat(format) {
    return this.store.idsByFormat(format);
  }

  databaseInfo() {
    return {
      engine: "sqlite",
      file: path.basename(this.cfg.dbPath),
      bytes: this.store.fileBytes(),
      storedSongs: this.store.rawCount(),
      lastBackup: this.backups.last,
      backupRetention: this.backups.retention,
      backupIntervalHours: this.backups.intervalHours,
      flacHeadersPending: this.cfg.flacMetadata ? this.store.countPendingHeaderMetadata() : null,
    };
  }

  backupNow() {
    return this.backups.run("manual");
  }

  _every(ms, fn) {
    const t = setInterval(fn, ms);
    t.unref();
    this.timers.push(t);
    return t;
  }

  async start() {
    const { apiId, apiHash, session } = this.cfg;
    // Lets scripts/restore.mjs detect a running instance (including during a long startup migration).
    if (this.cfg.dbPath !== ":memory:") this.stopHeartbeat = startHeartbeat(this.cfg.dbPath + ".heartbeat");
    this.client = this.client || new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 10,
      retryDelay: 2000,
      autoReconnect: true,
    });
    // The library logs idle secondary connections closing ("Disconnecting...", "connection closed") as
    // warnings. They are normal, so show errors only. Our own watchdog below reports real problems.
    this.client.setLogLevel?.("error");
    logEvent("startup_connecting");
    await this.client.connect();
    logEvent("startup_verifying_session");
    if (!(await this.client.checkAuthorization())) {
      throw new Error("TG_SESSION is not logged in. Run `npm run login` again.");
    }
    logEvent("startup_loading_channels");
    try { await this.client.getDialogs({ limit: 300 }); } catch (e) { logEvent("channel_dialog_warmup_failed", { error: e.message }, true); }
    await this.restoreSavedChannels();
    for (const ref of this.cfg.channels) {
      try {
        const entity = await this.resolve(ref);
        this.trackPeer(ref, entity);
        logEvent("channel_ready", { channel: ref, title: entity.title || entity.username || String(entity.id), peerId: String(entity.id) });
      } catch (e) { logEvent("channel_resolve_failed", { channel: ref, error: e.message }, true); }
    }
    if (!this.peers.size) logEvent("startup_no_channels", { reason: "No channels are configured; the protected manager remains available so a channel can be added." });
    logEvent("startup_checking_cache");
    await this.prepareIndex();
    this.ready = true;
    logEvent("startup_ready", { channels: this.peers.size, songs: this.size });
    this._resolveReady();
    this.indexAll().catch(() => {});
    logEvent("refresh_scheduled", { minutes: this.cfg.refreshMinutes });
    this._every(this.cfg.refreshMinutes * 60_000, () => this.indexAll().catch(() => {}));
    this._every(60_000, () => { this.msgCache.prune(); this.liveCache.prune(); });
    this.backups.start();
    this.startWatchdog();
  }

  /** Remember a resolved channel entity and its names. */
  trackPeer(ref, entity) {
    const peerId = String(entity.id);
    this.peers.set(peerId, entity);
    try { this.store.upsertChannel({ peerId, ref: String(ref), title: entity.title || null, username: entity.username || null }); }
    catch (e) { logEvent("channel_metadata_save_failed", { error: e.message }, true); }
    return peerId;
  }

  /**
   * Make SQLite ready before the first search: restore the Saved Messages snapshot when the database is
   * empty, then import any legacy index-v1.json (from an older version or from that snapshot).
   */
  async prepareIndex() {
    const legacy = path.join(this.cfg.dataDir, LEGACY_FILE);
    let fromSnapshot = false;
    if (!fs.existsSync(legacy) && this.cfg.snapshotRestore && this.client && this.store.isEmpty()) {
      fromSnapshot = await this.restoreSnapshot(legacy);
    }
    if (fs.existsSync(legacy)) {
      try {
        const result = await migrateLegacyJson(this.store, legacy, { log: logEvent });
        if (fromSnapshot) fs.rmSync(legacy, { force: true }); // the original stays in Saved Messages
        else {
          const archived = archiveLegacyFile(legacy);
          logEvent("legacy_index_archived", { file: path.basename(archived), skipped: result.skipped ? "already migrated" : undefined });
        }
      } catch (e) {
        // The JSON file is kept; the next start resumes or retries. Scans still work meanwhile.
        logEvent("legacy_migration_failed", { error: e.message, file: LEGACY_FILE }, true);
        if (fromSnapshot) this.snapshotRestored = false;
      }
    }
    for (const [peerId, mode] of Object.entries(this.store.initialScanModes())) {
      if (this.peers.has(peerId) && !this.initialScanModes.has(peerId)) this.initialScanModes.set(peerId, mode);
    }
    this.indexedOnce = this.indexedOnce || this.size > 0;
    if (this.size) logEvent("index_cache_loaded", { songs: this.size, totalBytes: this.totalBytes });
  }

  /** Stop timers, wait for a running backup, close Telegram and the database. */
  async stop({ timeoutMs = 10_000 } = {}) {
    if (this.stopping) return;
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.backups.stop();
    this.stopHeartbeat?.();
    const withTimeout = (p) => Promise.race([p, new Promise((r) => setTimeout(r, timeoutMs).unref())]);
    try { await withTimeout(this.backups.running || Promise.resolve()); } catch { /* logged by the backup */ }
    try { if (this.client?.connected) await withTimeout(this.client.disconnect()); } catch { /* shutting down */ }
    this.store.checkpointWal();
    this.store.close();
    logEvent("shutdown_complete");
  }

  /**
   * Every minute: make sure the main Telegram connection is alive. If it is down (or a ping fails twice in
   * a row), reconnect. Without this, a dropped connection stays down until the next 30-minute refresh.
   */
  startWatchdog() {
    let fails = 0;
    let busy = false;
    this._every(60_000, async () => {
      if (busy) return;
      busy = true;
      try {
        if (!this.client.connected) {
          logEvent("connection_warning", { reason: "Telegram connection lost; reconnecting" }, true);
          await this.client.connect();
          logEvent("connection_reconnected", { method: "automatic reconnect" });
          fails = 0;
        } else {
          await this.client.invoke(new Api.Ping({ pingId: bigInt(Date.now()) }));
          fails = 0;
        }
      } catch (e) {
        fails++;
        logEvent("connection_warning", { attempt: fails, error: e.message }, true);
        if (fails >= 2) {
          try {
            await this.client.disconnect();
            await this.client.connect();
            logEvent("connection_reconnected", { method: "watchdog reconnect" });
            fails = 0;
          } catch (e2) {
            logEvent("connection_reconnect_failed", { error: e2.message }, true);
          }
        }
      } finally {
        busy = false;
      }
    });
  }

  listChannels() {
    return this.cfg.channels.map(ref => {
      const value = String(ref).trim();
      const username = value.replace(/^@/, "").split("/").filter(Boolean).at(-1).toLowerCase();
      let markedId = "";
      const peer = [...this.peers.values()].find(p => {
        // Telegram channel links use the -100… marked ID, while GramJS entity.id
        // is the channel's raw positive ID. Compare both representations.
        let candidateMarkedId = "";
        try { candidateMarkedId = String(utils.getPeerId(p)); } catch {}
        if (String(p.id) === value || candidateMarkedId === value ||
            (p.username && p.username.toLowerCase() === username)) {
          markedId = candidateMarkedId;
          return true;
        }
        return false;
      });
      // Keep the internal entity ID here: indexed records and removeChannel use it.
      const title = peer?.title || peer?.username || peer?.firstName || peer?.lastName || null;
      return { ref, peerId: peer ? String(peer.id) : null, telegramId: markedId || value, title, username: peer?.username || null };
    });
  }

  async restoreSavedChannels() {
    logEvent("channel_config_restore_started");
    try {
      const messages = await this.client.getMessages("me", { search: CHANNELS_TAG, limit: 20 });
      const saved = messages.find(m => (m.message || "").startsWith(CHANNELS_TAG));
      if (!saved) { logEvent("channel_config_import_skipped", { reason: "no_saved_config" }); return; }
      const config = JSON.parse((saved.message || "").slice(CHANNELS_TAG.length).trim());
      // Backward compatible with the original Saved Messages format (a plain string array).
      const refs = Array.isArray(config) ? config : config?.channels;
      if (!Array.isArray(refs)) throw new Error("saved channel config has no channels array");
      this.cfg.channels = refs.filter(ref => typeof ref === "string");
      this.initialScanModes = new Map(Object.entries(Array.isArray(config) ? {} : (config.initialScanModes || {}))
        .filter(([peerId, mode]) => ["all", "popular"].includes(mode)));
      logEvent("channel_config_imported", { saved: refs.length, configured: this.cfg.channels.length, pendingInitialModes: this.initialScanModes.size });
    } catch (e) { logEvent("channel_config_import_failed", { error: e.message }, true); }
  }

  async saveChannels() {
    logEvent("channel_config_save_started", { channels: this.cfg.channels.length });
    const messages = await this.client.getMessages("me", { search: CHANNELS_TAG, limit: 20 });
    const old = messages.filter(m => (m.message || "").startsWith(CHANNELS_TAG));
    await this.client.sendMessage("me", { message: `${CHANNELS_TAG} ${JSON.stringify({ channels: this.cfg.channels, initialScanModes: Object.fromEntries(this.initialScanModes) })}` });
    if (old.length) await this.client.deleteMessages("me", old.map(m => m.id), { revoke: true });
    logEvent("channel_config_exported", { channels: this.cfg.channels.length, replaced: old.length });
  }

  async removeChannel(ref) {
    const target = String(ref || "").trim().toLowerCase();
    const entry = this.listChannels().find(c =>
      String(c.ref).toLowerCase() === target ||
      String(c.peerId || "").toLowerCase() === target ||
      String(c.title || "").toLowerCase() === target);
    if (!entry) throw new Error("Channel is not configured.");
    const peerId = entry.peerId || [...this.peers.keys()].find(id => id === String(ref));
    if (!peerId) throw new Error("Could not resolve the configured channel.");
    const oldRefs = [...this.cfg.channels];
    const oldModes = new Map(this.initialScanModes);
    this.cfg.channels = this.cfg.channels.filter(value => String(value).toLowerCase() !== String(entry.ref).toLowerCase());
    this.initialScanModes.delete(String(peerId));
    try { await this.saveChannels(); }
    catch (e) {
      this.cfg.channels = oldRefs;
      this.initialScanModes = oldModes;
      throw new Error(`Channel configuration could not be saved: ${e.message}`);
    }
    this.peers.delete(String(peerId));
    const removedSongs = this.store.deletePeer(peerId); // records and checkpoint
    for (const id of [...this.msgCache.keys()]) if (String(id).startsWith(String(peerId) + "_")) this.msgCache.delete(id);
    this.liveCache.clear();
    await this.uploadSnapshotSafely();
    logEvent("channel_removed", { channel: entry.ref, peerId, removedSongs, songs: this.size });
    return { removed: true, ref: entry.ref, peerId, title: entry.title, removedSongs, indexedSongsRemaining: this.size };
  }

  /** Remove index entries only; Telegram messages and audio files are never deleted. */
  async deleteIndexed(ids) {
    if (this.indexing) throw new Error("Wait for the current scan to finish before changing the index.");
    const unique = [...new Set((ids || []).map(String))].filter((id) => this.getRecord(id));
    const removed = unique.length ? this.store.removeMany(unique) : 0;
    if (removed) {
      this.liveCache.clear();
      await this.uploadSnapshotSafely();
      logEvent("index_entries_deleted", { removed, songs: this.size });
    }
    return { removed, indexedSongsRemaining: this.size };
  }

  /** Rebuild selected records from their original Telegram messages. */
  async reindexRecords(ids) {
    if (this.indexing) throw new Error("Wait for the current scan to finish before re-indexing.");
    const unique = [...new Set((ids || []).map(String))].slice(0, 500);
    let indexed = 0, missing = 0;
    for (const id of unique) {
      const rec = this.getRecord(id);
      if (!rec) { missing++; continue; }
      const entity = this.peers.get(String(rec.peerId));
      if (!entity) { missing++; continue; }
      try {
        const [msg] = await this.client.getMessages(entity, { ids: [Number(rec.msgId)] });
        const fresh = this.toRecord(msg, rec.peerId);
        if (fresh && this.addRecord(fresh)) indexed++;
        else if (fresh && this.store.has(fresh.id)) indexed++;
        else missing++;
      } catch (e) {
        logEvent("song_reindex_failed", { title: rec.title, error: e.message }, true);
        missing++;
      }
    }
    if (indexed) await this.uploadSnapshotSafely();
    logEvent("songs_reindexed", { indexed, missing });
    return { indexed, missing, indexedSongs: this.size };
  }

  async addChannel(ref, initialMode = "all") {
    const channel = String(ref || "").trim();
    if (!channel || channel.length > 200) throw new Error("Invalid channel ID or username.");
    logEvent("channel_resolve_started", { channel });
    const entity = await this.resolve(channel);
    const peerId = String(entity.id);
    if (this.peers.has(peerId)) {
      logEvent("channel_already_configured", { channel, title: entity.title || entity.username || peerId });
      return { added: false, ref: channel, peerId, title: entity.title || entity.username || peerId };
    }
    if (!["all", "popular"].includes(initialMode)) throw new Error("Choose either all audio or popularity-filtered initial indexing.");
    const oldRefs = [...this.cfg.channels];
    this.cfg.channels.push(channel);
    this.initialScanModes.set(peerId, initialMode);
    this.peers.set(peerId, entity);
    try { await this.saveChannels(); }
    catch (e) {
      this.cfg.channels = oldRefs;
      this.initialScanModes.delete(peerId);
      this.peers.delete(peerId);
      logEvent("channel_config_save_failed", { channel, error: e.message }, true);
      throw new Error(`Channel resolved but its configuration could not be saved: ${e.message}`);
    }
    this.trackPeer(channel, entity);
    try { if (!this.store.getCheckpoint(peerId)) this.store.setInitialScanMode(peerId, initialMode); }
    catch (e) { logEvent("channel_metadata_save_failed", { error: e.message }, true); }
    logEvent("channel_added", { ref: channel, peerId, title: entity.title || entity.username || peerId });
    this.indexAgain = true;
    this.indexAll().catch(() => {});
    return { added: true, ref: channel, peerId, title: entity.title || entity.username || peerId };
  }

  async resolve(ref) {
    const r = String(ref).trim();
    if (/^-?\d+$/.test(r)) {
      // Prefer the already-joined dialog: -100… channel IDs are not the same
      // numeric value as GramJS entity.id, so getEntity(-100…) can miss them.
      const dialogs = await this.client.getDialogs({ limit: 500 });
      const hit = dialogs.find(d => {
        const entity = d.entity || d;
        let markedId = "";
        try { markedId = String(utils.getPeerId(entity)); } catch {}
        return markedId === r || String(entity.id) === r || String(d.id) === r;
      });
      if (hit) return hit.entity || hit;
      return this.client.getEntity(Number(r));
    }
    const m = /(?:t\.me\/|^@)([A-Za-z0-9_]+)/.exec(r);
    if (m) return this.client.getEntity(m[1]);
    const lower = r.toLowerCase();
    const dialogs = await this.client.getDialogs({ limit: 500 });
    const hit = dialogs.find((d) => (d.title || "").toLowerCase() === lower);
    if (hit) return hit.entity;
    return this.client.getEntity(r);
  }

  toRecord(msg, peerId) {
    const doc = msg?.media?.document;
    if (!doc || doc.className === "DocumentEmpty") return null;
    const audio = doc.attributes?.find((a) => a instanceof Api.DocumentAttributeAudio);
    const fileName = doc.attributes?.find((a) => a instanceof Api.DocumentAttributeFilename)?.fileName || "";
    const rawMime = doc.mimeType || "";
    const mime = MIMES.get(rawMime) ?? (MIMES.set(rawMime, rawMime), rawMime);
    if (audio?.voice) return null;
    if (!audio && !/^audio\//.test(mime) && !AUDIO_EXT.test(fileName)) return null;
    const parsed = parseFileName(fileName);
    return {
      id: `${peerId}_${msg.id}`,
      peerId,
      msgId: msg.id,
      date: Number(msg.date) || 0,
      title: (audio?.title || parsed.title || fileName || "Untitled").trim(),
      artist: (audio?.performer || parsed.artist || "").trim(),
      duration: audio?.duration || 0,
      fileName,
      mime,
      size: Number(doc.size),
      mediaId: doc.id != null ? String(doc.id) : undefined,
      mediaAccessHash: doc.accessHash != null ? String(doc.accessHash) : undefined,
      mediaDcId: doc.dcId ?? undefined,
      hay: normalize(`${audio?.title || ""} ${audio?.performer || ""} ${fileName.replace(/\.[a-z0-9]+$/i, "")}`),
    };
  }

  /** Snapshot files in Saved Messages, newest first. */
  async findSnapshots() {
    const isSnap = (m) => m?.media && (m.message || "").startsWith(SNAP_TAG);
    let hits = [];
    try {
      hits = (await this.client.getMessages("me", { search: SNAP_TAG, limit: 20 })).filter(isSnap);
    } catch (e) {
      logEvent("snapshot_lookup_failed", { stage: "tag search", error: e.message }, true);
    }
    if (!hits.length) {
      try {
        hits = (await this.client.getMessages("me", { limit: 100 })).filter(isSnap);
      } catch (e) {
        logEvent("snapshot_lookup_failed", { stage: "recent messages fallback", error: e.message }, true);
        throw e;
      }
    }
    return hits.sort((a, b) => b.id - a.id);
  }

  /**
   * When the database is empty: download the newest Saved Messages snapshot (v1 JSON, gzipped) to
   * `target` so prepareIndex() can import it into SQLite. Returns true when a snapshot was restored.
   */
  async restoreSnapshot(target) {
    const gz = target + ".gz";
    try {
      logEvent("snapshot_import_started");
      const [latest] = await this.findSnapshots();
      if (!latest) { logEvent("snapshot_import_skipped", { reason: "no saved index found; a full scan will be needed" }); return false; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const total = Number(latest.media?.document?.size || 0);
      let lastPercent = 0;
      await this.client.downloadMedia(latest, {
        outputFile: gz,
        progressCallback: (current, expected = total) => {
          if (!expected) return;
          const percent = Math.min(100, Math.floor((current / expected) * 100));
          if ((percent >= lastPercent + 5 || percent === 100)) {
            lastPercent = percent;
            logProgress("IMPORT", current, expected);
          }
        },
      });
      const compressedSize = fs.statSync(gz).size;
      logEvent("snapshot_extract_started", { bytes: compressedSize });
      let extractedInput = 0;
      let lastExtractPercent = 0;
      const extractMeter = new Transform({
        transform(chunk, encoding, callback) {
          extractedInput += chunk.length;
          const percent = compressedSize ? Math.floor((extractedInput / compressedSize) * 100) : 100;
          if ((percent >= lastExtractPercent + 5 || percent === 100)) {
            lastExtractPercent = percent;
            logProgress("Extract", extractedInput, compressedSize, "compressed data read");
          }
          callback(null, chunk);
        },
      });
      const partial = target + ".partial";
      await pipeline(fs.createReadStream(gz), extractMeter, zlib.createGunzip(), fs.createWriteStream(partial));
      fs.renameSync(partial, target);
      this.snapshotSaved = true;
      this.snapshotRestored = true;
      this.snapshotImportBytes = fs.statSync(target).size;
      logEvent("snapshot_import_completed", { bytes: this.snapshotImportBytes });
      return true;
    } catch (e) {
      logEvent("snapshot_import_failed", { error: e.message }, true);
      fs.rmSync(target + ".partial", { force: true });
      return false;
    } finally {
      fs.rmSync(gz, { force: true });
    }
  }

  /**
   * Export SQLite as a v1 JSON snapshot, gzip it, send it to Saved Messages, then delete copies beyond
   * SNAPSHOT_KEEP. The v1 format keeps snapshots restorable by older and newer TeleFLAC versions.
   */
  async uploadSnapshot() {
    if (!this.cfg.snapshotUpload || !this.client) return false;
    const base = path.join(this.cfg.dataDir, "snapshot-export.json");
    const gz = base + ".gz";
    const version = this.store.version;
    try {
      fs.mkdirSync(this.cfg.dataDir, { recursive: true });
      const exported = await exportLegacyJson(this.store, base);
      const rawBytes = fs.statSync(base).size;
      logEvent("snapshot_export_started", { songs: exported.records, bytes: rawBytes });
      let compressedInput = 0;
      let lastCompressPercent = 0;
      const meter = new Transform({
        transform(chunk, encoding, callback) {
          compressedInput += chunk.length;
          const percent = Math.min(100, Math.floor((compressedInput / rawBytes) * 100));
          if ((percent >= lastCompressPercent + 5 || percent === 100)) {
            lastCompressPercent = percent;
            logProgress("EXPORT", compressedInput, rawBytes, "compressing");
          }
          callback(null, chunk);
        },
      });
      await pipeline(fs.createReadStream(base), meter, zlib.createGzip(), fs.createWriteStream(gz));
      fs.rmSync(base, { force: true });
      const compressedBytes = fs.statSync(gz).size;
      logEvent("snapshot_export_ready", { compressedBytes });
      const old = await this.findSnapshots(); // looked up before sending, so the new copy is not in it
      let lastUploadPercent = 0;
      await this.client.sendFile("me", {
        file: gz,
        caption: `${SNAP_TAG} ${exported.records} songs ${new Date().toISOString()}`,
        forceDocument: true,
        progressCallback: (current, total = compressedBytes) => {
          if (!total) return;
          const percent = Math.min(100, Math.floor((current / total) * 100));
          if ((percent >= lastUploadPercent + 5 || percent === 100)) {
            lastUploadPercent = percent;
            logProgress("UPLOAD", current, total);
          }
        },
      });
      this.snapshotSaved = true;
      this.snapshotVersion = version;
      logEvent("snapshot_uploaded", { songs: exported.records, compressedBytes });
      const expired = old.slice(Math.max(0, this.cfg.snapshotKeep - 1)); // keep the newest N including the new one
      if (expired.length) {
        logEvent("old_snapshots_cleanup_started", { count: expired.length, kept: this.cfg.snapshotKeep });
        await this.client.deleteMessages("me", expired.map((m) => m.id), { revoke: true })
          .then(() => logEvent("old_snapshots_deleted", { count: expired.length }))
          .catch((e) => logEvent("old_snapshot_cleanup_failed", { error: e.message }, true));
      }
      return true;
    } finally {
      fs.rmSync(base, { force: true });
      fs.rmSync(gz, { force: true });
    }
  }

  /**
   * Upload a snapshot only when the index changed since the last one, and at most once per
   * SNAPSHOT_MIN_INTERVAL_HOURS (local backups cover restores in between). A deferred change is uploaded
   * by the first scan after the interval. Never throws.
   */
  async uploadSnapshotSafely({ force = false } = {}) {
    if (!this.cfg.snapshotUpload) return false;
    if (!force && this.snapshotSaved && this.snapshotVersion === this.store.version) return false;
    if (!force && this.cfg.snapshotMinIntervalMs > 0) {
      const last = Number(this.store.getMeta("last_snapshot_upload_at")) || 0;
      const due = last + this.cfg.snapshotMinIntervalMs;
      if (Date.now() < due) {
        if (this.snapshotDeferredUntil !== due) {
          this.snapshotDeferredUntil = due;
          logEvent("snapshot_upload_deferred", { nextAfter: new Date(due).toISOString() });
        }
        return false;
      }
    }
    try {
      const ok = await this.uploadSnapshot();
      if (ok) this.store.setMeta("last_snapshot_upload_at", Date.now());
      return ok;
    } catch (e) { logEvent("snapshot_upload_failed", { error: e.message }, true); return false; }
  }

  /**
   * Index every audio post. First run backfills the channel; later runs fetch only
   * messages newer than the last message ID saved for that channel.
   * Records are written to SQLite in batched transactions; the channel checkpoint is saved only after
   * the whole channel pass succeeds, so an interrupted scan is simply repeated.
   */
  async indexAll() {
    if (this.stopping) return;
    if (this.indexing) { this.indexAgain = true; logEvent("index_queued", { reason: "another scan is still running" }); return; }
    this.indexing = true;
    this.indexAgain = false;
    const startedAt = Date.now();
    let added = 0;
    let checkedTotal = 0;
    let currentPeer = null;
    this.scanProgress = { active: true, channel: "", pass: 1, percent: 0, checked: 0, total: 0, message: "Starting incremental audio scan" };
    logEvent("index_started", { channels: this.peers.size, songs: this.size, mode: "incremental; new channels use their selected one-time initial mode" });
    try {
      const filters = [new Api.InputMessagesFilterMusic(), new Api.InputMessagesFilterDocument()];
      for (const [peerId, entity] of [...this.peers]) {
        if (this.stopping) break;
        if (!this.peers.has(String(peerId))) continue;
        currentPeer = String(peerId);
        const live = () => !this.stopping && this.peers.has(String(peerId));
        const title = entity.title || entity.username || String(peerId);
        const previousMaxId = this.store.getCheckpoint(peerId);
        const initialMode = previousMaxId > 0 ? "all" : (this.initialScanModes.get(String(peerId)) || "all");
        const popularPass = previousMaxId === 0 && initialMode === "popular";
        this.store.setChannelStatus(peerId, "scanning", { started: true });
        let newest = previousMaxId;
        let checked = 0;
        let latestMessageId = 0;
        try {
          const latest = await this.client.getMessages(entity, { limit: 1 });
          latestMessageId = Number(latest?.[0]?.id || 0);
        } catch (e) {
          logEvent("channel_scan_progress_estimate_unavailable", { title, error: e.message }, true);
        }
        const scanSpan = Math.max(1, latestMessageId - previousMaxId);
        let lastPercent = -1;
        const reportProgress = (msgId, pass = 1, force = false) => {
          const percent = latestMessageId > 0
            ? Math.max(0, Math.min(100, Math.floor(((latestMessageId - msgId) / scanSpan) * 100)))
            : 0;
          if (force || percent >= lastPercent + 5) {
            lastPercent = percent;
            this.scanProgress = { active: true, channel: title, pass, percent, checked, total: 0,
              message: pass === 1 && initialMode === "popular" ? "Calculating average views for initial popularity filter" :
                previousMaxId ? "Scanning newly posted audio without filters" : "Building initial audio index" };
            console.log(`[Scan Progress] ${title} · ${percent}% scanned · pass ${pass} · ${checked.toLocaleString()} audio posts processed`);
          }
        };
        this.scanProgress = { active: true, channel: title, pass: 1, percent: 0, checked: 0, total: 0,
          message: popularPass ? "Calculating average views for initial popularity filter" :
            previousMaxId ? "Checking new audio posts" : "Building initial channel index" };
        logEvent("channel_index_started", { title, mode: previousMaxId ? "new posts only; all audio" : `initial ${initialMode} import`, afterMessageId: previousMaxId });

        let averageViews = 0;
        let postCount = 0;
        if (popularPass) {
          const counted = new Set();
          let viewTotal = 0;
          for (const filter of filters) {
            if (!live()) break;
            for await (const msg of this.client.iterMessages(entity, { filter, waitTime: 0.4 })) {
              if (!live()) break;
              if (!msg?.id) continue;
              newest = Math.max(newest, Number(msg.id) || 0);
              reportProgress(Number(msg.id) || 0, 1);
              if (counted.has(msg.id) || !this.toRecord(msg, peerId)) continue;
              counted.add(msg.id);
              viewTotal += Math.max(0, Number(msg.views) || 0);
              postCount++;
            }
          }
          averageViews = postCount ? viewTotal / postCount : 0;
          logEvent("channel_popularity_baseline_ready", { title, audioPosts: postCount, averageViews: Math.round(averageViews), rule: "likes > 5 OR views > channel average" });
        }

        // Pending records are written in one transaction per batch instead of one write per message.
        let pending = [];
        const flush = () => {
          if (!pending.length) return;
          added += this.store.addRecords(pending);
          pending = [];
        };
        const seen = new Set();
        for (const filter of filters) {
          if (!live()) break;
          const options = { filter, waitTime: 0.4 };
          if (previousMaxId > 0) options.minId = previousMaxId;
          for await (const msg of this.client.iterMessages(entity, options)) {
            if (!live()) break;
            if (!msg?.id || seen.has(msg.id)) continue;
            seen.add(msg.id);
            newest = Math.max(newest, Number(msg.id) || 0);
            reportProgress(Number(msg.id) || 0, popularPass ? 2 : 1);
            const rec = this.toRecord(msg, peerId);
            if (!rec) continue;
            checked++;
            checkedTotal++;
            if (popularPass) {
              const views = Math.max(0, Number(msg.views) || 0);
              const likes = (msg.reactions?.results || []).reduce((sum, reaction) => sum + Math.max(0, Number(reaction.count) || 0), 0);
              if (!(likes > 5 || views > averageViews)) continue;
              rec.views = views;
              rec.likes = likes;
            }
            pending.push(rec);
            if (pending.length >= INDEX_BATCH) flush();
            if (checked % 100 === 0) {
              this.scanProgress = { active: true, channel: title, pass: popularPass ? 2 : 1, percent: 0, checked, total: 0, message: "Indexing eligible audio posts" };
              console.log(`[Scan Progress] ${title} · ${checked.toLocaleString()} audio posts checked · ${(this.size + pending.length).toLocaleString()} songs indexed`);
            }
          }
        }

        // If the channel was removed (or the service is stopping) during this scan, do not recreate its
        // records or checkpoint. Batches already written for a removed channel were deleted with it.
        if (!live()) {
          pending = [];
          if (!this.stopping) logEvent("channel_scan_skipped_removed", { title, peerId });
          else this.store.setChannelStatus(peerId, "idle", { error: "interrupted by shutdown" });
          continue;
        }
        flush();
        newest = Math.max(newest, latestMessageId);
        reportProgress(0, popularPass ? 2 : 1, true);
        this.store.db.transaction(() => {
          this.store.setCheckpoint(peerId, newest);
          this.store.setInitialScanMode(peerId, null);
          this.store.setChannelStatus(peerId, "idle", { succeeded: true });
        })();
        this.initialScanModes.delete(String(peerId));
        this.indexedOnce = true;
        await this.saveChannels();
        logEvent("channel_checkpoint_saved", { title, checked, songs: this.size, afterMessageId: newest, initialMode });
        if (await this.uploadSnapshotSafely()) logEvent("channel_checkpoint_remote_saved", { title, songs: this.size });
        this.scanProgress = { active: true, channel: title, pass: popularPass ? 2 : 1, percent: 100, checked, total: 0, message: "Channel scan complete" };
        logEvent("channel_index_completed", { title, checked, added, songs: this.size,
          mode: previousMaxId ? "new posts only; all audio" : `initial ${initialMode} import`,
          averageViews: popularPass ? Math.round(averageViews) : undefined });
        currentPeer = null;
      }
      if (this.stopping) return;
      this.indexedOnce = true;
      this.store.setMeta("last_index_success_at", new Date().toISOString());
      await this.uploadSnapshotSafely();
      logEvent("index_completed", { added, removed: 0, checked: checkedTotal, songs: this.size, totalBytes: this.totalBytes, durationMs: Date.now() - startedAt });
      this.scanProgress = { ...this.scanProgress, active: false, percent: 100, message: "Incremental audio index complete" };
      this.enrichHeaderMetadata(); // background; reads FLAC headers of newly indexed songs
    } catch (e) {
      if (this.stopping) return;
      if (currentPeer && this.store.open) {
        try { this.store.setChannelStatus(currentPeer, "failed", { error: e.message }); } catch { /* ignore */ }
      }
      logEvent("index_failed", { songs: this.size, error: e.message }, true);
      this.scanProgress = { ...this.scanProgress, active: false, message: `Scan failed: ${e.message}` };
      throw e;
    } finally {
      this.indexing = false;
      if (this.indexAgain && !this.stopping) { this.indexAgain = false; queueMicrotask(() => this.indexAll().catch(() => {})); }
    }
  }

  /** Ranked local search, executed in SQLite (see LibraryStore.searchLocal). */
  searchLocal(q) {
    return this.store.searchLocal(q, 25);
  }

  /**
   * Local search, then (optionally) Telegram's own search. LastWave calls with telegramFallback: false:
   * it gives each request 5 seconds and searches several title/artist variants per song, so a miss must
   * answer immediately instead of waiting on Telegram.
   */
  async search(q, { telegramFallback = true } = {}) {
    logEvent("search_local_started", { query: q, songs: this.size });
    let rows = this.searchLocal(q);
    if (rows.length) {
      logEvent("search_local_found", { query: q, count: rows.length });
      return rows;
    }
    if (!telegramFallback) {
      logEvent("search_local_not_found", { query: q, telegramSearch: "skipped for this client" });
      return [];
    }
    logEvent("telegram_search_started", { query: q, channels: this.peers.size });
    // Index may be incomplete or stale: ask Telegram's own search, cached briefly in a bounded cache.
    const key = normalize(q);
    const cached = this.liveCache.get(key);
    if (cached) {
      const cachedRows = cached.map(i => this.getRecord(i)).filter(Boolean);
      logEvent(cachedRows.length ? "search_cache_hit" : "search_cache_miss", { query: q, count: cachedRows.length });
      return cachedRows;
    }
    const found = [];
    try {
      for (const [peerId, entity] of this.peers) {
        for await (const msg of this.client.iterMessages(entity, { search: q, filter: new Api.InputMessagesFilterMusic(), limit: 10 })) {
          const rec = this.toRecord(msg, peerId);
          if (!rec) continue;
          this.addRecord(rec, false);
          const id = this.keptCopy(rec)?.id;
          if (id && !found.includes(id)) found.push(id);
        }
      }
    } catch (e) {
      logEvent("telegram_search_failed", { query: q, error: e.message }, true);
      throw e;
    }
    this.liveCache.set(key, found);
    logEvent(found.length ? "telegram_search_found" : "telegram_search_not_found", { query: q, count: found.length });
    return found.map((i) => this.getRecord(i)).filter(Boolean);
  }

  /** Known record, or rebuilt from the id after a restart (ids are `<peerId>_<msgId>`). */
  async get(id) {
    const known = this.getRecord(id);
    if (known || !this.ready) return known || null;
    const m = /^(-?\d+)_(\d+)$/.exec(id);
    const entity = m && this.peers.get(m[1]);
    if (!entity) return null;
    const [msg] = await this.client.getMessages(entity, { ids: [Number(m[2])] });
    const rec = this.toRecord(msg, m[1]);
    if (rec) this.addRecord(rec);
    logEvent(rec ? "track_record_resolved" : "track_record_not_found", { trackId: id });
    // An old link to a removed duplicate is answered with the copy that was kept.
    return rec && this.keptCopy(rec);
  }

  /** Fresh message each time: file references expire. Cached briefly in a bounded cache. */
  async message(rec) {
    const cached = this.msgCache.get(rec.id);
    if (cached) return cached;
    let msg;
    try {
      [msg] = await this.client.getMessages(this.peers.get(String(rec.peerId)), { ids: [Number(rec.msgId)] });
      if (!msg?.media) throw new Error("Telegram message no longer contains audio");
    } catch (e) {
      logEvent("stream_message_failed", { title: rec.title, error: e.message }, true);
      throw e;
    }
    logEvent("stream_message_loaded", { title: rec.title, size: rec.size });
    this.msgCache.set(rec.id, msg);
    return msg;
  }

  /** Telegram file location for a message (overridable in tests). */
  fileInfo(msg) {
    return utils.getFileInfo(msg.media);
  }

  /**
   * Read the first 64 KiB of each FLAC once (a single Telegram request) to fill sample rate, bit depth and
   * album, which Telegram's metadata lacks. Runs in the background, rate-limited by METADATA_RATE_PER_MINUTE.
   * Only the parsed values are stored. Files that fail stay pending and are retried after the next scan.
   */
  enrichHeaderMetadata() {
    if (!this.cfg.flacMetadata || this.stopping) return Promise.resolve();
    if (!this.enriching) {
      this.enriching = this._enrichHeaderMetadata()
        .catch((e) => { if (!this.stopping) logEvent("flac_metadata_failed", { error: e.message }, true); })
        .finally(() => { this.enriching = null; });
    }
    return this.enriching;
  }

  /**
   * Read a FLAC's header now (if the background job has not yet) so its real bit depth / sample rate can
   * answer a quality-specific request. Waits at most timeoutMs; the read still completes and is stored
   * if it takes longer. Returns the (possibly updated) record.
   */
  async ensureHeaderMetadata(rec, timeoutMs = 2500) {
    if (!this.cfg.flacMetadata || !rec || rec.metaCheckedAt != null) return rec;
    if (!/\.flac$/i.test(rec.fileName || "") && !/flac/i.test(rec.mime || "")) return rec;
    this.headerReads ||= new Map();
    let pending = this.headerReads.get(rec.id);
    if (!pending) {
      pending = (async () => {
        const msg = await this.message(rec); // cached: the stream that usually follows reuses it
        const info = this.fileInfo(msg);
        const ctx = { sender: await this.client.getSender(info.dcId) };
        const bytes = await this.fetchChunk(rec, info, ctx, { offset: 0, limit: FLAC_HEADER_BYTES });
        if (!this.stopping) this.store.setHeaderMetadata(rec.id, parseFlacHeader(Buffer.from(bytes || [])));
      })().catch((e) => logEvent("flac_header_read_failed", { title: rec.title, error: e.message }, true))
        .finally(() => this.headerReads.delete(rec.id));
      this.headerReads.set(rec.id, pending);
    }
    await Promise.race([pending, this._sleep(timeoutMs)]);
    return this.getRecord(rec.id) || rec;
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async _enrichHeaderMetadata() {
    const pending = this.store.countPendingHeaderMetadata();
    if (!pending) return;
    logEvent("flac_metadata_started", { pending, perMinute: this.cfg.metadataPerMinute });
    const gap = 60_000 / this.cfg.metadataPerMinute;
    let after = 0, checked = 0, updated = 0, failures = 0;
    while (!this.stopping) {
      const { recs, lastRid } = this.store.pendingHeaderMetadata(50, after);
      if (!recs.length) break;
      after = lastRid;
      const byPeer = new Map();
      for (const r of recs) byPeer.set(String(r.peerId), [...(byPeer.get(String(r.peerId)) || []), r]);
      for (const [peerId, list] of byPeer) {
        const entity = this.peers.get(peerId);
        if (!entity || this.stopping) continue;
        let messages;
        for (;;) {
          try { messages = await this.client.getMessages(entity, { ids: list.map((r) => Number(r.msgId)) }); break; }
          catch (e) {
            const wait = floodSeconds(e);
            if (!wait) throw e;
            logEvent("telegram_flood_wait", { seconds: wait, task: "FLAC header metadata" });
            await this._sleep(wait * 1000);
            if (this.stopping) return;
          }
        }
        for (let i = 0; i < list.length && !this.stopping; i++) {
          const rec = list[i];
          const msg = messages?.[i];
          if (!msg?.media) { this.store.setHeaderMetadata(rec.id, null); checked++; continue; } // message gone
          try {
            const info = this.fileInfo(msg);
            const ctx = { sender: await this.client.getSender(info.dcId) };
            const bytes = await this.fetchChunk(rec, info, ctx, { offset: 0, limit: FLAC_HEADER_BYTES });
            const header = parseFlacHeader(Buffer.from(bytes || []));
            if (this.stopping) return;
            this.store.setHeaderMetadata(rec.id, header);
            checked++;
            if (header) updated++;
            failures = 0;
            if (checked % 100 === 0) logEvent("flac_metadata_progress", { checked, updated, remaining: this.store.countPendingHeaderMetadata() });
          } catch (e) {
            const wait = floodSeconds(e);
            if (wait) {
              logEvent("telegram_flood_wait", { seconds: wait, task: "FLAC header metadata" });
              await this._sleep(wait * 1000);
              i--; // retry this file
              continue;
            }
            if (++failures >= 5) {
              logEvent("flac_metadata_paused", { reason: "5 files in a row failed; retrying after the next scan", error: e.message }, true);
              return;
            }
          }
          await this._sleep(gap);
        }
      }
    }
    if (!this.stopping) logEvent("flac_metadata_completed", { checked, updated, remaining: this.store.countPendingHeaderMetadata() });
  }

  /** One Telegram file chunk, with DC migration and retries. ctx.sender is shared by a stream's requests. */
  async fetchChunk(rec, info, ctx, { offset, limit }) {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await this.client.invokeWithSender(
          new Api.upload.GetFile({ location: info.location, offset: bigInt(offset), limit }), ctx.sender);
        return res.bytes;
      } catch (e) {
        lastError = e;
        if (e.newDc) {
          logEvent("telegram_file_dc_changed", { title: rec.title, dc: e.newDc });
          try { ctx.sender = await this.client.getSender(e.newDc); } catch (senderError) { lastError = senderError; }
        } else if (attempt < 3) {
          logEvent("telegram_file_chunk_retry", { title: rec.title, offset, attempt, error: e.message });
          await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
          try {
            if (!this.client.connected) await this.client.connect();
            ctx.sender = await this.client.getSender(info.dcId);
          } catch (reconnectError) {
            lastError = reconnectError;
          }
        }
      }
    }
    logEvent("telegram_file_chunk_failed", { title: rec.title, offset, error: lastError.message }, true);
    this.msgCache.delete(rec.id); // stale file reference: next request refetches the message
    throw lastError;
  }

  /**
   * Inclusive byte range [start, end] of the original file, no transcoding and nothing stored locally.
   * Up to STREAM_PREFETCH requests are fetched ahead while the current chunk is sent, so throughput is
   * not limited to one Telegram round trip per chunk. Memory per stream is bounded by (1 + prefetch) MiB.
   */
  async *stream(id, start, end) {
    const rec = this.getRecord(id);
    if (!rec) return;
    const msg = await this.message(rec);
    const info = this.fileInfo(msg);
    const ctx = { sender: await this.client.getSender(info.dcId) };
    const last = rec.size > 0 ? Math.min(end, rec.size - 1) : end;
    const plan = chunkPlan(start, last);
    const depth = 1 + Math.max(0, this.cfg.streamPrefetch);
    const inflight = [];
    const launch = () => {
      const next = plan.next();
      if (next.done) return false;
      const promise = this.fetchChunk(rec, info, ctx, next.value);
      promise.catch(() => {}); // handled when awaited; avoids unhandled rejections if the client leaves early
      inflight.push({ ...next.value, promise });
      return true;
    };
    while (inflight.length < depth && launch());
    while (inflight.length) {
      const { offset, limit, promise } = inflight.shift();
      const buf = await promise;
      if (!buf?.length) return;
      launch(); // keep the pipeline full while this chunk is written to the client
      const from = Math.max(start - offset, 0);
      const to = Math.min(end - offset + 1, buf.length);
      if (to > from) yield buf.subarray(from, to);
      if (buf.length < limit) return;
    }
  }
}
