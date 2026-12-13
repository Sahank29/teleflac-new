import { TelegramClient, Api, utils } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import bigInt from "big-integer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { tokens, normalize, parseFileName, formatBytes } from "./util.js";

const REQ = 256 * 1024; // multiple of 4096 and a divisor of 1 MiB, as upload.getFile requires
const MIMES = new Map(); // intern repeated mime strings: saves memory across 200k records
const AUDIO_EXT = /\.(flac|mp3|m4a|aac|wav|aiff?|ogg|opus|wma|alac)$/i;
const SNAP_TAG = "teleflac-index-v1"; // caption prefix of the snapshot file kept in Saved Messages
const CHANNELS_TAG = "teleflac-channels-v1"; // persistent channel configuration in Saved Messages

const eventTitle = (event) => ({
  channel_ready: "CHANNEL READY",
  channel_resolve_failed: "CHANNEL ERROR",
  channel_config_import_skipped: "CHANNEL CONFIG",
  channel_config_imported: "CHANNEL CONFIG",
  channel_config_import_failed: "CHANNEL CONFIG ERROR",
  channel_config_exported: "CHANNEL CONFIG SAVED",
  channel_added: "CHANNEL ADDED",
  index_cache_loaded: "CACHE LOADED",
  index_cache_load_failed: "CACHE ERROR",
  index_cache_saved: "CACHE SAVED",
  snapshot_import_started: "IMPORT",
  snapshot_import_skipped: "IMPORT SKIPPED",
  snapshot_imported: "IMPORT COMPLETE",
  snapshot_import_failed: "IMPORT FAILED",
  snapshot_export_started: "EXPORT",
  snapshot_export_ready: "EXPORT READY",
  snapshot_uploaded: "UPLOAD COMPLETE",
  old_snapshots_deleted: "OLD SNAPSHOTS CLEANED",
  old_snapshot_cleanup_failed: "CLEANUP ERROR",
  channel_index_started: "SCAN",
  channel_index_completed: "SCAN COMPLETE",
  index_started: "INDEX",
  index_completed: "INDEX COMPLETE",
  index_failed: "INDEX FAILED",
  queued_index_failed: "QUEUED INDEX FAILED",
  channel_index_failed: "CHANNEL INDEX FAILED",
  search_cache_hit: "SEARCH CACHE",
  search_cache_miss: "SEARCH CACHE",
  telegram_search_found: "TELEGRAM SEARCH",
  telegram_search_not_found: "TELEGRAM SEARCH",
  track_record_resolved: "TRACK FOUND",
  track_record_not_found: "TRACK NOT FOUND",
}[event] || event.replace(/_/g, " ").toUpperCase());

const logEvent = (event, details = {}, error = false) => {
  const fields = Object.entries(details).filter(([, v]) => v !== undefined && v !== null).map(([key, value]) => {
    if (key === "totalBytes" || key === "compressedBytes" || key === "bytes") return formatBytes(Number(value) || 0);
    if (key === "durationMs") return `${(Number(value) / 1000).toFixed(1)}s`;
    if (key === "error") return String(value);
    if (key === "title" || key === "query" || key === "channel" || key === "ref" || key === "reason") return String(value);
    if (key === "songs" || key === "added" || key === "count" || key === "channels" || key === "configured" || key === "saved" || key === "replaced" || key === "replacedSnapshots" || key === "messageId") return `${key}: ${Number.isFinite(value) ? Number(value).toLocaleString() : value}`;
    if (key === "peerId" || key === "trackId" || key === "afterMessageId") return null;
    return `${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`;
  }).filter(Boolean);
  const line = `[${eventTitle(event)}]${fields.length ? " " + fields.join(" · ") : ""}`;
  (error ? console.error : console.log)(line);
};

const logProgress = (label, current, total, extra = "") => {
  if (!Number.isFinite(total) || total <= 0) return;
  const percent = Math.min(100, Math.floor((current / total) * 100));
  console.log(`[${label}] ${String(percent).padStart(3, " ")}% · ${formatBytes(current)} / ${formatBytes(total)}${extra ? " · " + extra : ""}`);
};

// The Telegram library can throw "Not connected" from its background loop while it reconnects.
// Log it instead of letting it take the whole service down; the watchdog handles the reconnect.
process.on("unhandledRejection", (e) => console.error("[UNHANDLED ERROR]", e?.message || e));

export class TelegramSource {
  constructor({ apiId, apiHash, session, channels, indexLimit = 0, refreshMinutes = 30, dataDir = "" }) {
    // indexLimit 0 = no cap. dataDir caches the index on disk. With no persistent disk (Render free) it
    // defaults to a temp folder, and the index is also saved to / restored from Telegram Saved Messages.
    dataDir = dataDir || path.join(os.tmpdir(), "teleflac-cache");
    this.cfg = { apiId, apiHash, session, channels, indexLimit, refreshMinutes, dataDir };
    this.maxId = new Map(); // peerId -> newest message id already indexed (for incremental refresh)
    this.indexing = false;
    this.snapshotSaved = false; // true once a snapshot exists in Saved Messages
    this.records = new Map(); // id -> record
    this._bytes = 0; // combined size of all indexed songs
    this.indexDirty = false; // true when search/get adds a record not yet saved to the snapshot
    this.peers = new Map(); // peerId -> input entity
    this.msgCache = new Map(); // id -> {msg, at}
    this.liveCache = new Map(); // normalized query -> {ids, at}
    this.ready = false;
    this.indexedOnce = false; // true after the first full index pass, so the song count is trustworthy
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

  get size() {
    return this.records.size;
  }

  /** Combined file size of every indexed song, in bytes. */
  get totalBytes() {
    return this._bytes;
  }

  /** Add or replace a record and keep the running total correct. */
  addRecord(rec, replace = true) {
    const old = this.records.get(rec.id);
    if (old && !replace) return false;
    this.records.set(rec.id, rec);
    this._bytes += (rec.size || 0) - (old?.size || 0);
    this.indexDirty = true;
    return true;
  }

  async start() {
    const { apiId, apiHash, session } = this.cfg;
    this.client = new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 10,
      retryDelay: 2000,
      autoReconnect: true,
    });
    // The library logs idle secondary connections closing ("Disconnecting...", "connection closed") as
    // warnings. They are normal, so show errors only. Our own watchdog below reports real problems.
    this.client.setLogLevel("error");
    console.log("[STARTUP] Connecting to Telegram…");
    await this.client.connect();
    if (!(await this.client.checkAuthorization())) {
      throw new Error("TG_SESSION is not logged in. Run `npm run login` again.");
    }
    try { await this.client.getDialogs({ limit: 300 }); } catch {} // warms the entity cache for numeric ids
    await this.restoreSavedChannels();
    for (const ref of this.cfg.channels) {
      try {
        const entity = await this.resolve(ref);
        this.peers.set(String(entity.id), entity);
        logEvent("channel_ready", { channel: ref, title: entity.title || entity.username || String(entity.id), peerId: String(entity.id) });
      } catch (e) { logEvent("channel_resolve_failed", { channel: ref, error: e.message }, true); }
    }
    if (!this.peers.size) throw new Error("No usable channels. Check TG_CHANNELS or add one at /<ADDON_SECRET>/manage.");
    await this.restoreSnapshot(); // pulls the saved index from Saved Messages if there is no local cache
    this.loadCache();
    this.ready = true;
    console.log(`[READY] Telegram connected · ${this.peers.size} channel(s) configured`);
    this._resolveReady();
    this.indexAll().catch((e) => console.error("[INDEX ERROR]", e.message));
    setInterval(() => this.indexAll().catch((e) => console.error("[INDEX ERROR]", e.message)),
      this.cfg.refreshMinutes * 60_000).unref();
    this.startWatchdog();
  }

  /**
   * Every minute: make sure the main Telegram connection is alive. If it is down (or a ping fails twice in
   * a row), reconnect. Without this, a dropped connection stays down until the next 30-minute refresh.
   */
  startWatchdog() {
    let fails = 0;
    let busy = false;
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        if (!this.client.connected) {
          console.warn("[CONNECTION] Telegram connection lost · reconnecting…");
          await this.client.connect();
          console.log("[CONNECTION] Telegram reconnected");
          fails = 0;
        } else {
          await this.client.invoke(new Api.Ping({ pingId: bigInt(Date.now()) }));
          fails = 0;
        }
      } catch (e) {
        fails++;
        console.error(`[CONNECTION WARNING] Watchdog attempt ${fails} · ${e.message}`);
        if (fails >= 2) {
          try {
            await this.client.disconnect();
            await this.client.connect();
            console.log("[CONNECTION] Reconnected after failed pings");
            fails = 0;
          } catch (e2) {
            console.error("[CONNECTION ERROR] Reconnect failed ·", e2.message);
          }
        }
      } finally {
        busy = false;
      }
    }, 60_000).unref();
  }

  listChannels() {
    return this.cfg.channels.map(ref => {
      const value = String(ref);
      const username = value.replace(/^@/, "").split("/").filter(Boolean).at(-1);
      const peer = [...this.peers.values()].find(p =>
        String(p.id) === value || (p.username && p.username.toLowerCase() === username.toLowerCase()));
      return { ref, peerId: peer ? String(peer.id) : null, title: peer?.title || peer?.username || null };
    });
  }

  async restoreSavedChannels() {
    try {
      const messages = await this.client.getMessages("me", { search: CHANNELS_TAG, limit: 20 });
      const saved = messages.find(m => (m.message || "").startsWith(CHANNELS_TAG));
      if (!saved) { logEvent("channel_config_import_skipped", { reason: "no_saved_config" }); return; }
      const refs = JSON.parse((saved.message || "").slice(CHANNELS_TAG.length).trim());
      if (!Array.isArray(refs)) throw new Error("saved channel config is not an array");
      const merged = [...this.cfg.channels];
      for (const ref of refs) if (typeof ref === "string" && !merged.some(x => x.toLowerCase() === ref.toLowerCase())) merged.push(ref);
      this.cfg.channels = merged;
      logEvent("channel_config_imported", { saved: refs.length, configured: merged.length });
    } catch (e) { logEvent("channel_config_import_failed", { error: e.message }, true); }
  }

  async saveChannels() {
    const messages = await this.client.getMessages("me", { search: CHANNELS_TAG, limit: 20 });
    const old = messages.filter(m => (m.message || "").startsWith(CHANNELS_TAG));
    await this.client.sendMessage("me", { message: `${CHANNELS_TAG} ${JSON.stringify(this.cfg.channels)}` });
    if (old.length) await this.client.deleteMessages("me", old.map(m => m.id), { revoke: true });
    logEvent("channel_config_exported", { channels: this.cfg.channels.length, replaced: old.length });
  }

  async addChannel(ref) {
    const channel = String(ref || "").trim();
    if (!channel || channel.length > 200) throw new Error("Invalid channel ID or username.");
    const entity = await this.resolve(channel);
    const peerId = String(entity.id);
    if (this.peers.has(peerId)) return { added: false, ref: channel, peerId, title: entity.title || entity.username || peerId };
    const oldRefs = [...this.cfg.channels];
    this.cfg.channels.push(channel);
    this.peers.set(peerId, entity);
    try { await this.saveChannels(); }
    catch (e) { this.cfg.channels = oldRefs; this.peers.delete(peerId); throw new Error(`Channel resolved but its configuration could not be saved: ${e.message}`); }
    logEvent("channel_added", { ref: channel, peerId, title: entity.title || entity.username || peerId });
    this.indexAgain = true;
    this.indexAll().catch(e => logEvent("channel_index_failed", { ref: channel, error: e.message }, true));
    return { added: true, ref: channel, peerId, title: entity.title || entity.username || peerId };
  }

  async resolve(ref) {
    const r = String(ref).trim();
    if (/^-?\d+$/.test(r)) return this.client.getEntity(Number(r));
    const m = /(?:t\.me\/|^@)([A-Za-z0-9_]+)/.exec(r);
    if (m) return this.client.getEntity(m[1]);
    const lower = r.toLowerCase();
    const dialogs = await this.client.getDialogs({ limit: 300 });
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
      title: (audio?.title || parsed.title || fileName || "Untitled").trim(),
      artist: (audio?.performer || parsed.artist || "").trim(),
      duration: audio?.duration || 0,
      fileName,
      mime,
      size: Number(doc.size),
      hay: normalize(`${audio?.title || ""} ${audio?.performer || ""} ${fileName.replace(/\.[a-z0-9]+$/i, "")}`),
    };
  }

  get cacheFile() {
    return this.cfg.dataDir ? path.join(this.cfg.dataDir, "index-v1.json") : "";
  }

  loadCache() {
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.cacheFile, "utf8"));
      let skipped = 0;
      for (const r of j.records) {
        if (this.peers.has(r.peerId)) this.records.set(r.id, r);
        else skipped++;
      }
      // Older snapshots lack totalBytes; also recount if configured channels caused records to be skipped.
      this._bytes = !skipped && Number.isFinite(j.totalBytes)
        ? j.totalBytes
        : [...this.records.values()].reduce((n, r) => n + (r.size || 0), 0);
      this.indexDirty = false;
      for (const [k, v] of Object.entries(j.maxId || {})) if (this.peers.has(k)) this.maxId.set(k, v);
      this.indexedOnce = this.records.size > 0;
      logEvent("index_cache_loaded", { songs: this.records.size, totalBytes: this._bytes });
    } catch (e) {
      logEvent("index_cache_load_failed", { error: e.message }, true);
    }
  }

  saveCache() {
    if (!this.cacheFile) return;
    try {
      fs.mkdirSync(this.cfg.dataDir, { recursive: true });
      const tmp = this.cacheFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ records: [...this.records.values()], maxId: Object.fromEntries(this.maxId), totalBytes: this._bytes }));
      fs.renameSync(tmp, this.cacheFile);
      logEvent("index_cache_saved", { songs: this.records.size, totalBytes: this._bytes });
    } catch (e) {
      console.error("[CACHE ERROR] Could not save local index ·", e.message);
    }
  }

  /** Snapshot files in Saved Messages, newest first. */
  async findSnapshots() {
    const isSnap = (m) => m?.media && (m.message || "").startsWith(SNAP_TAG);
    let hits = [];
    try {
      hits = (await this.client.getMessages("me", { search: SNAP_TAG, limit: 20 })).filter(isSnap);
    } catch {}
    if (!hits.length) hits = (await this.client.getMessages("me", { limit: 100 })).filter(isSnap);
    return hits.sort((a, b) => b.id - a.id);
  }

  /** On startup with no local cache: download the newest snapshot so loadCache() can read it. */
  async restoreSnapshot() {
    if (!this.cacheFile || fs.existsSync(this.cacheFile)) return;
    const gz = this.cacheFile + ".gz";
    try {
      console.log("[IMPORT] Searching Telegram Saved Messages for the latest library index…");
      const [latest] = await this.findSnapshots();
      if (!latest) { console.log("[IMPORT] No saved index found · a full scan will be needed"); return; }
      fs.mkdirSync(this.cfg.dataDir, { recursive: true });
      const total = Number(latest.media?.document?.size || 0);
      let lastPercent = -1;
      await this.client.downloadMedia(latest, {
        outputFile: gz,
        progressCallback: (current, expected = total) => {
          if (!expected) return;
          const percent = Math.min(100, Math.floor((current / expected) * 100));
          if (percent !== lastPercent && (percent === 100 || percent % 5 === 0)) {
            lastPercent = percent;
            logProgress("IMPORT", current, expected);
          }
        },
      });
      console.log("[IMPORT] Extracting compressed index…");
      await pipeline(fs.createReadStream(gz), zlib.createGunzip(), fs.createWriteStream(this.cacheFile));
      this.snapshotSaved = true;
      console.log("[IMPORT COMPLETE] Index restored · " + formatBytes(fs.statSync(this.cacheFile).size) + " extracted");
    } catch (e) {
      logEvent("snapshot_import_failed", { error: e.message }, true);
      fs.rmSync(this.cacheFile, { force: true });
    } finally {
      fs.rmSync(gz, { force: true });
    }
  }

  /** After the index is saved to disk: gzip it, send it to Saved Messages, then delete the older copies. */
  async uploadSnapshot() {
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return;
    const gz = this.cacheFile + ".gz";
    try {
      const rawBytes = fs.statSync(this.cacheFile).size;
      console.log("[EXPORT] Compressing index · " + this.records.size.toLocaleString() + " songs · " + formatBytes(rawBytes));
      let compressedInput = 0;
      let lastCompressPercent = -1;
      const meter = new Transform({
        transform(chunk, encoding, callback) {
          compressedInput += chunk.length;
          const percent = Math.min(100, Math.floor((compressedInput / rawBytes) * 100));
          if (percent !== lastCompressPercent && (percent === 100 || percent % 5 === 0)) {
            lastCompressPercent = percent;
            logProgress("EXPORT", compressedInput, rawBytes, "compressing");
          }
          callback(null, chunk);
        },
      });
      await pipeline(fs.createReadStream(this.cacheFile), meter, zlib.createGzip(), fs.createWriteStream(gz));
      const compressedBytes = fs.statSync(gz).size;
      console.log("[EXPORT READY] Compressed index · " + formatBytes(compressedBytes));
      const old = await this.findSnapshots(); // looked up before sending, so the new copy is not in it
      let lastUploadPercent = -1;
      await this.client.sendFile("me", {
        file: gz,
        caption: `${SNAP_TAG} ${this.records.size} songs ${new Date().toISOString()}`,
        forceDocument: true,
        progressCallback: (current, total = compressedBytes) => {
          if (!total) return;
          const percent = Math.min(100, Math.floor((current / total) * 100));
          if (percent !== lastUploadPercent && (percent === 100 || percent % 5 === 0)) {
            lastUploadPercent = percent;
            logProgress("UPLOAD", current, total);
          }
        },
      });
      this.snapshotSaved = true;
      console.log("[UPLOAD COMPLETE] " + this.records.size.toLocaleString() + " songs · " + formatBytes(compressedBytes) + " saved to Telegram");
      if (old.length) {
        await this.client.deleteMessages("me", old.map((m) => m.id), { revoke: true })
          .then(() => logEvent("old_snapshots_deleted", { count: old.length }))
          .catch((e) => logEvent("old_snapshot_cleanup_failed", { error: e.message }, true));
      }
    } finally {
      fs.rmSync(gz, { force: true });
    }
  }

  /**
   * First pass reads the whole channel (newest first). Later passes only fetch messages newer than the
   * newest one already indexed (minId), so refreshing a 200,000-song channel stays cheap.
   */
  async indexAll() {
    if (this.indexing) { this.indexAgain = true; return; }
    this.indexing = true;
    this.indexAgain = false;
    const startedAt = Date.now();
    logEvent("index_started", { channels: this.peers.size, songs: this.records.size });
    try {
      const filters = [new Api.InputMessagesFilterMusic(), new Api.InputMessagesFilterDocument()];
      const limit = this.cfg.indexLimit > 0 ? this.cfg.indexLimit : undefined;
      let added = 0;
      for (const [peerId, entity] of this.peers) {
        const minId = this.maxId.get(peerId) || 0;
        logEvent("channel_index_started", { peerId, title: entity.title || entity.username || String(peerId), afterMessageId: minId });
        let newest = minId;
        let n = 0;
        for (const filter of filters) {
          const iterator = this.client.iterMessages(entity, { filter, limit, minId, waitTime: 0.4 });
          let checkedMessages = 0;
          let lastPercent = -1;
          for await (const msg of iterator) {
            checkedMessages++;
            const totalMessages = Number(iterator.total || 0);
            if (totalMessages > 0) {
              const percent = Math.min(100, Math.floor((checkedMessages / totalMessages) * 100));
              if (percent !== lastPercent && (percent === 100 || percent % 5 === 0)) {
                lastPercent = percent;
                console.log(`[SCAN] ${String(percent).padStart(3, " ")}% · ${checkedMessages.toLocaleString()} / ${totalMessages.toLocaleString()} messages checked · ${this.records.size.toLocaleString()} songs indexed`);
              }
            } else if (checkedMessages % 5000 === 0) {
              console.log(`[SCAN] ${checkedMessages.toLocaleString()} messages checked · ${this.records.size.toLocaleString()} songs indexed`);
            }
            if (msg.id > newest) newest = msg.id;
            const rec = this.toRecord(msg, peerId);
            if (rec && !this.records.has(rec.id)) {
              this.addRecord(rec);
              if (++n % 5000 === 0) console.log(`[INDEX] ${this.records.size.toLocaleString()} songs indexed so far`);
            }
          }
        }
        this.maxId.set(peerId, newest);
        added += n;
        logEvent("channel_index_completed", { peerId, added: n, totalSongs: this.records.size });
      }
      this.indexedOnce = true;
      this.saveCache();
      // Persist new records found by indexing, search, or get. Avoid uploading on unchanged refreshes.
      if (this.indexDirty || added > 0 || !this.snapshotSaved) {
        try {
          await this.uploadSnapshot();
          this.indexDirty = false;
        } catch (e) {
          console.error("[UPLOAD ERROR] Could not save index to Telegram ·", e.message);
        }
      }
      logEvent("index_completed", { added, songs: this.records.size, totalBytes: this._bytes, durationMs: Date.now() - startedAt });
    } catch (e) {
      logEvent("index_failed", { songs: this.records.size, error: e.message }, true);
      throw e;
    } finally {
      this.indexing = false;
      if (this.indexAgain) { this.indexAgain = false; queueMicrotask(() => this.indexAll().catch(e => logEvent("queued_index_failed", { error: e.message }, true))); }
    }
  }

  searchLocal(q) {
    const qt = tokens(q);
    if (!qt.length) return [];
    const scored = [];
    for (const r of this.records.values()) {
      const hit = qt.filter((t) => r.hay.includes(t)).length;
      const strict = hit === qt.length;
      if (!strict && hit < Math.ceil(qt.length * 0.6)) continue;
      const titleN = normalize(r.title);
      const score = (strict ? 100 : 0) + hit * 10 + (titleN === normalize(q) ? 50 : 0) + (qt.every((t) => titleN.includes(t)) ? 20 : 0);
      scored.push([score, r]);
    }
    return scored.sort((a, b) => b[0] - a[0]).slice(0, 25).map((x) => x[1]);
  }

  async search(q) {
    let rows = this.searchLocal(q);
    if (rows.length) return rows;
    // Index may be incomplete or stale: ask Telegram's own search, cached 5 min.
    const key = normalize(q);
    const cached = this.liveCache.get(key);
    if (cached && Date.now() - cached.at < 300_000) {
      const cachedRows = cached.ids.map(i => this.records.get(i)).filter(Boolean);
      logEvent(cachedRows.length ? "search_cache_hit" : "search_cache_miss", { query: q, count: cachedRows.length });
      return cachedRows;
    }
    const found = [];
    for (const [peerId, entity] of this.peers) {
      for await (const msg of this.client.iterMessages(entity, { search: q, filter: new Api.InputMessagesFilterMusic(), limit: 10 })) {
        const rec = this.toRecord(msg, peerId);
        if (rec) { this.addRecord(rec, false); found.push(rec.id); }
      }
    }
    this.liveCache.set(key, { ids: found, at: Date.now() });
    logEvent(found.length ? "telegram_search_found" : "telegram_search_not_found", { query: q, count: found.length });
    return found.map((i) => this.records.get(i)).filter(Boolean);
  }

  /** Known record, or rebuilt from the id after a restart (ids are `<peerId>_<msgId>`). */
  async get(id) {
    const known = this.records.get(id);
    if (known || !this.ready) return known || null;
    const m = /^(-?\d+)_(\d+)$/.exec(id);
    const entity = m && this.peers.get(m[1]);
    if (!entity) return null;
    const [msg] = await this.client.getMessages(entity, { ids: [Number(m[2])] });
    const rec = this.toRecord(msg, m[1]);
    if (rec) this.addRecord(rec);
    logEvent(rec ? "track_record_resolved" : "track_record_not_found", { trackId: id });
    return rec;
  }

  /** Fresh message each time: file references expire. Cached 10 min. */
  async message(rec) {
    const c = this.msgCache.get(rec.id);
    if (c && Date.now() - c.at < 600_000) return c.msg;
    const [msg] = await this.client.getMessages(this.peers.get(rec.peerId), { ids: [rec.msgId] });
    if (!msg?.media) throw new Error("message gone");
    this.msgCache.set(rec.id, { msg, at: Date.now() });
    return msg;
  }

  /** Inclusive byte range [start, end] of the original file, no transcoding. */
  async *stream(id, start, end) {
    const rec = this.records.get(id);
    if (!rec) return;
    const msg = await this.message(rec);
    const info = utils.getFileInfo(msg.media);
    let sender = await this.client.getSender(info.dcId);
    let off = start - (start % REQ);
    while (off <= end) {
      let res;
      try {
        res = await this.client.invokeWithSender(
          new Api.upload.GetFile({ location: info.location, offset: bigInt(off), limit: REQ }), sender);
      } catch (e) {
        if (e.newDc) { sender = await this.client.getSender(e.newDc); continue; }
        this.msgCache.delete(rec.id); // stale file reference: next request refetches the message
        throw e;
      }
      const buf = res.bytes;
      if (!buf?.length) return;
      const from = Math.max(start - off, 0);
      const to = Math.min(end - off + 1, buf.length);
      if (to > from) yield buf.subarray(from, to);
      if (buf.length < REQ) return;
      off += REQ;
    }
  }
}
