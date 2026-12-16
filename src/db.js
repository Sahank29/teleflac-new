// SQLite persistence for the TeleFLAC library. SQLite is the source of truth: no track is kept in a
// JavaScript Map. All writes go through one better-sqlite3 connection, so each call is atomic and
// concurrent async callers can never interleave inside a write.
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { tokens, normalize, formatInfo } from "./util.js";
import {
  songKey, sameLength, isBetter, isLossless, sortKey, dupKey, manageText, defaultHay,
  KNOWN_AUDIO_FORMATS, managerFormat,
} from "./library.js";

export const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
  peer_id              TEXT PRIMARY KEY,           -- GramJS entity id (raw, positive for channels)
  ref                  TEXT,                       -- configured reference (@name, t.me link, -100… id)
  title                TEXT,
  username             TEXT,
  last_message_id      INTEGER NOT NULL DEFAULT 0, -- incremental indexing checkpoint
  initial_scan_mode    TEXT,                       -- "all" | "popular" until the first scan completes
  status               TEXT NOT NULL DEFAULT 'idle',  -- idle | scanning | failed
  last_error           TEXT,
  last_scan_started_at INTEGER,
  last_success_at      INTEGER,
  updated_at           INTEGER
);

CREATE TABLE IF NOT EXISTS tracks (
  rid               INTEGER PRIMARY KEY,           -- internal id; also the insertion order
  id                TEXT NOT NULL UNIQUE,          -- public track id "<peerId>_<msgId>"
  peer_id           TEXT NOT NULL,
  msg_id            INTEGER NOT NULL DEFAULT 0,
  media_id          TEXT,                          -- Telegram document id (file references expire,
  media_access_hash TEXT,                          --   so streaming always refetches the message)
  media_dc_id       INTEGER,
  date              INTEGER NOT NULL DEFAULT 0,
  title             TEXT NOT NULL DEFAULT '',
  artist            TEXT NOT NULL DEFAULT '',
  album             TEXT,
  file_name         TEXT NOT NULL DEFAULT '',
  mime              TEXT NOT NULL DEFAULT '',
  size              INTEGER NOT NULL DEFAULT 0,
  duration          INTEGER NOT NULL DEFAULT 0,
  format            TEXT NOT NULL DEFAULT 'audio',  -- file extension as detected by formatInfo()
  lossless          INTEGER NOT NULL DEFAULT 0,
  sample_rate       INTEGER,                       -- Telegram metadata has neither of these,
  bit_depth         INTEGER,                       --   (both read from the FLAC header in the background)
  meta_checked_at   INTEGER,                       -- when the file header was read (NULL = not yet)
  views             INTEGER,
  likes             INTEGER,
  hay               TEXT NOT NULL DEFAULT '',      -- normalized search text
  title_norm        TEXT NOT NULL DEFAULT '',
  title_sort        TEXT NOT NULL DEFAULT '',
  artist_sort       TEXT NOT NULL DEFAULT '',
  file_sort         TEXT NOT NULL DEFAULT '',
  manage_text       TEXT NOT NULL DEFAULT '',
  song_key          TEXT NOT NULL,                 -- duplicate rule key
  dup_key           TEXT,                          -- manager "find duplicates" key
  indexed_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS tracks_peer_msg ON tracks(peer_id, msg_id);
CREATE INDEX IF NOT EXISTS tracks_song_key ON tracks(song_key, peer_id);
CREATE INDEX IF NOT EXISTS tracks_dup_key  ON tracks(dup_key) WHERE dup_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS tracks_title    ON tracks(title_sort);
CREATE INDEX IF NOT EXISTS tracks_artist   ON tracks(artist_sort);
CREATE INDEX IF NOT EXISTS tracks_format   ON tracks(format);
CREATE INDEX IF NOT EXISTS tracks_date     ON tracks(date, msg_id);

-- Per-channel song count and size, kept current by triggers so /health and the manifest never scan.
CREATE TABLE IF NOT EXISTS peer_totals (
  peer_id TEXT PRIMARY KEY,
  songs   INTEGER NOT NULL DEFAULT 0,
  bytes   INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS tracks_totals_ai AFTER INSERT ON tracks BEGIN
  INSERT INTO peer_totals(peer_id, songs, bytes) VALUES (new.peer_id, 1, new.size)
    ON CONFLICT(peer_id) DO UPDATE SET songs = songs + 1, bytes = bytes + excluded.bytes;
END;
CREATE TRIGGER IF NOT EXISTS tracks_totals_ad AFTER DELETE ON tracks BEGIN
  UPDATE peer_totals SET songs = songs - 1, bytes = bytes - old.size WHERE peer_id = old.peer_id;
END;
CREATE TRIGGER IF NOT EXISTS tracks_totals_au AFTER UPDATE OF peer_id, size ON tracks BEGIN
  UPDATE peer_totals SET songs = songs - 1, bytes = bytes - old.size WHERE peer_id = old.peer_id;
  INSERT INTO peer_totals(peer_id, songs, bytes) VALUES (new.peer_id, 1, new.size)
    ON CONFLICT(peer_id) DO UPDATE SET songs = songs + 1, bytes = bytes + excluded.bytes;
END;
`;

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(hay, content='tracks', content_rowid='rid', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS tracks_fts_ai AFTER INSERT ON tracks BEGIN
  INSERT INTO tracks_fts(rowid, hay) VALUES (new.rid, new.hay);
END;
CREATE TRIGGER IF NOT EXISTS tracks_fts_ad AFTER DELETE ON tracks BEGIN
  INSERT INTO tracks_fts(tracks_fts, rowid, hay) VALUES ('delete', old.rid, old.hay);
END;
CREATE TRIGGER IF NOT EXISTS tracks_fts_au AFTER UPDATE OF hay ON tracks BEGIN
  INSERT INTO tracks_fts(tracks_fts, rowid, hay) VALUES ('delete', old.rid, old.hay);
  INSERT INTO tracks_fts(rowid, hay) VALUES (new.rid, new.hay);
END;
`;

const COLUMNS = [
  "id", "peer_id", "msg_id", "media_id", "media_access_hash", "media_dc_id", "date", "title", "artist", "album",
  "file_name", "mime", "size", "duration", "format", "lossless", "sample_rate", "bit_depth", "views", "likes",
  "hay", "title_norm", "title_sort", "artist_sort", "file_sort", "manage_text", "song_key", "dup_key", "indexed_at",
  "meta_checked_at",
];

const intOrNull = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)));
const msgIdOf = (r) => intOrNull(r.msgId) ?? intOrNull(/_(\d+)$/.exec(String(r.id || ""))?.[1]) ?? 0;

/** Record object (the shape the rest of the app uses) -> row parameters. */
export function toRow(r) {
  const fileName = String(r.fileName || "");
  const mime = String(r.mime || "");
  const title = String(r.title ?? "");
  const artist = String(r.artist ?? "");
  const rec = { ...r, title, artist, fileName, mime, peerId: String(r.peerId) };
  return {
    id: String(r.id),
    peer_id: String(r.peerId),
    msg_id: msgIdOf(r),
    media_id: r.mediaId != null ? String(r.mediaId) : null,
    media_access_hash: r.mediaAccessHash != null ? String(r.mediaAccessHash) : null,
    media_dc_id: intOrNull(r.mediaDcId),
    date: intOrNull(r.date) ?? 0,
    title,
    artist,
    album: r.album ? String(r.album) : null,
    file_name: fileName,
    mime,
    size: intOrNull(r.size) ?? 0,
    duration: intOrNull(r.duration) ?? 0,
    format: String(formatInfo(fileName, mime).ext || "audio").toLowerCase(),
    lossless: isLossless(rec) ? 1 : 0,
    sample_rate: intOrNull(r.sampleRate),
    bit_depth: intOrNull(r.bitDepth),
    views: intOrNull(r.views),
    likes: intOrNull(r.likes),
    hay: typeof r.hay === "string" ? r.hay : defaultHay(rec),
    title_norm: normalize(title),
    title_sort: sortKey(title || "Untitled"),
    artist_sort: sortKey(artist),
    file_sort: sortKey(fileName),
    manage_text: manageText(rec),
    song_key: songKey(rec),
    dup_key: dupKey(rec),
    indexed_at: Math.floor(Date.now() / 1000),
    meta_checked_at: intOrNull(r.metaCheckedAt),
  };
}

/** Row -> record object, with the same field names the in-memory index used. */
export function fromRow(row) {
  if (!row) return null;
  const rec = {
    id: row.id,
    peerId: row.peer_id,
    msgId: row.msg_id,
    date: row.date,
    title: row.title,
    artist: row.artist,
    duration: row.duration,
    fileName: row.file_name,
    mime: row.mime,
    size: row.size,
    hay: row.hay,
  };
  if (row.album != null) rec.album = row.album;
  if (row.views != null) rec.views = row.views;
  if (row.likes != null) rec.likes = row.likes;
  if (row.media_id != null) rec.mediaId = row.media_id;
  if (row.media_access_hash != null) rec.mediaAccessHash = row.media_access_hash;
  if (row.media_dc_id != null) rec.mediaDcId = row.media_dc_id;
  if (row.sample_rate != null) rec.sampleRate = row.sample_rate;
  if (row.bit_depth != null) rec.bitDepth = row.bit_depth;
  if (row.meta_checked_at != null) rec.metaCheckedAt = row.meta_checked_at;
  return rec;
}

// Fields compared to decide whether a re-index changed anything (skip the write if not).
const CONTENT_FIELDS = ["peer_id", "msg_id", "date", "title", "artist", "album", "file_name", "mime", "size",
  "duration", "views", "likes", "hay", "media_id", "media_access_hash", "media_dc_id"];

export class LibraryStore {
  /**
   * @param {string} file SQLite database path (":memory:" for tests)
   * @param {object} opts
   * @param {number} [opts.busyTimeoutMs=5000]
   * @param {() => string[]|null} [opts.activePeers] peer ids visible to search/listings; null = all
   * @param {boolean} [opts.readonly=false]
   */
  constructor(file, { busyTimeoutMs = 5000, activePeers = () => null, readonly = false, cacheSizeKb = 8192 } = {}) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.file = file;
    this.activePeers = activePeers;
    this.db = new Database(file, { readonly, timeout: busyTimeoutMs });
    this.db.pragma(`busy_timeout = ${Math.max(0, Number(busyTimeoutMs) || 0)}`);
    if (!readonly) {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("synchronous = NORMAL");
    }
    this.db.pragma(`cache_size = -${Math.max(1024, Number(cacheSizeKb) || 8192)}`); // bounded page cache (KiB)
    this.db.pragma("foreign_keys = OFF");
    this.version = 0; // bumps on every write; used for cache invalidation and "is a snapshot due?"
    this._totals = null;
    this._stmts = new Map();
    if (!readonly) this.migrateSchema();
    this.ftsAvailable = this._hasTable("tracks_fts");
    this.prepare();
  }

  _hasTable(name) {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name));
  }

  migrateSchema() {
    const current = this.db.pragma("user_version", { simple: true });
    if (current > SCHEMA_VERSION) throw new Error(`Database schema ${current} is newer than this TeleFLAC build (${SCHEMA_VERSION}). Update the application.`);
    if (current === 1) {
      // v2: header metadata marker. ADD COLUMN is instant; existing rows start as "not yet checked".
      const cols = this.db.prepare("PRAGMA table_info(tracks)").all().map((c) => c.name);
      if (!cols.includes("meta_checked_at")) this.db.exec("ALTER TABLE tracks ADD COLUMN meta_checked_at INTEGER");
    }
    this.db.exec(SCHEMA);
    this.db.exec("CREATE INDEX IF NOT EXISTS tracks_meta_pending ON tracks(rid) WHERE format = 'flac' AND meta_checked_at IS NULL");
    this.db.exec(`INSERT INTO peer_totals(peer_id, songs, bytes)
      SELECT peer_id, COUNT(*), COALESCE(SUM(size), 0) FROM tracks
      WHERE NOT EXISTS (SELECT 1 FROM peer_totals) GROUP BY peer_id`); // first open of an older file
    try {
      this.db.exec(FTS_SCHEMA);
    } catch (e) {
      // Search still works without FTS5 (full scan in SQL); only the candidate prefilter is lost.
      console.error(`[Database] FTS5 trigram index unavailable, search will scan in SQL: ${e.message}`);
    }
    if (current < SCHEMA_VERSION) {
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
      this.setMeta("schema_version", SCHEMA_VERSION);
      if (!this.getMeta("created_at")) this.setMeta("created_at", new Date().toISOString());
    }
  }

  prepare() {
    const s = (sql) => this.db.prepare(sql);
    this.q = {
      get: s("SELECT * FROM tracks WHERE id = ?"),
      has: s("SELECT 1 FROM tracks WHERE id = ?"),
      insert: s(`INSERT INTO tracks (${COLUMNS.join(",")}) VALUES (${COLUMNS.map((c) => "@" + c).join(",")})`),
      deleteId: s("DELETE FROM tracks WHERE id = ?"),
      copies: s("SELECT * FROM tracks WHERE song_key = ? AND peer_id = ? ORDER BY rid"),
      sameKeyExists: s("SELECT 1 FROM tracks WHERE song_key = ? AND peer_id = ? LIMIT 1"),
      deletePeer: s("DELETE FROM tracks WHERE peer_id = ?"),
      deleteChannel: s("DELETE FROM channels WHERE peer_id = ?"),
      getMeta: s("SELECT value FROM meta WHERE key = ?"),
      setMeta: s("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value IS NOT excluded.value"),
      getChannel: s("SELECT * FROM channels WHERE peer_id = ?"),
      allChannels: s("SELECT * FROM channels ORDER BY peer_id"),
      ensureChannel: s("INSERT INTO channels(peer_id, updated_at) VALUES (?, ?) ON CONFLICT(peer_id) DO NOTHING"),
      page: s("SELECT * FROM tracks WHERE rid > ? ORDER BY rid LIMIT ?"),
      countAll: s("SELECT COUNT(*) AS n FROM tracks"),
      totalsAll: s("SELECT COALESCE(SUM(songs), 0) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM peer_totals"),
      totalsPeers: s("SELECT COALESCE(SUM(songs), 0) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM peer_totals WHERE peer_id IN (SELECT value FROM json_each(?))"),
    };
    this._addTx = this.db.transaction((recs, replace) => {
      let added = 0;
      for (const rec of recs) if (this._add(rec, replace)) added++;
      return added;
    });
    this._removeTx = this.db.transaction((ids) => {
      let removed = 0;
      for (const id of ids) removed += this.q.deleteId.run(String(id)).changes;
      return removed;
    });
  }

  close() {
    if (!this.db?.open) return;
    try { if (!this.db.readonly) this.db.pragma("optimize"); } catch { /* best effort */ }
    this.db.close();
  }

  get open() {
    return Boolean(this.db?.open);
  }

  touch() {
    this.version++;
    this._totals = null;
  }

  // ---- meta -------------------------------------------------------------------------------------

  getMeta(key, fallback = null) {
    const row = this.q?.getMeta.get(key) ?? this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return row.value; }
  }

  setMeta(key, value) {
    const stmt = this.q?.setMeta ?? this.db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value IS NOT excluded.value");
    stmt.run(key, JSON.stringify(value));
  }

  // ---- records ----------------------------------------------------------------------------------

  get(id) {
    return fromRow(this.q.get.get(String(id)));
  }

  has(id) {
    return Boolean(this.q.has.get(String(id)));
  }

  /** Indexed records that the duplicate rule says are this same song. */
  copiesOf(rec) {
    return this.q.copies.all(songKey(rec), String(rec.peerId)).map(fromRow).filter((c) => sameLength(c, rec));
  }

  /** The indexed copy of this song (the record itself, or the duplicate that was kept). */
  keptCopy(rec) {
    return this.get(rec.id) || this.copiesOf(rec)[0] || null;
  }

  /** True when the record, or a copy kept in its place, is in the index (used to verify migrations). */
  represents(rec) {
    return this.has(rec.id) || Boolean(this.q.sameKeyExists.get(songKey(rec), String(rec.peerId)));
  }

  // Same semantics as the old in-memory addRecord(). Must run inside a transaction.
  _add(rec, replace) {
    const oldRow = this.q.get.get(String(rec.id));
    if (oldRow && !replace) return false;
    if (oldRow) {
      // A re-index of the same message keeps what was read from the file header.
      rec = { ...rec };
      if (rec.album == null && oldRow.album != null) rec.album = oldRow.album;
      if (rec.sampleRate == null && oldRow.sample_rate != null) rec.sampleRate = oldRow.sample_rate;
      if (rec.bitDepth == null && oldRow.bit_depth != null) rec.bitDepth = oldRow.bit_depth;
      if (rec.metaCheckedAt == null && oldRow.meta_checked_at != null) rec.metaCheckedAt = oldRow.meta_checked_at;
    }
    const row = toRow(rec);
    if (oldRow && CONTENT_FIELDS.every((k) => (oldRow[k] ?? null) === (row[k] ?? null))) return false; // unchanged: no write
    const copies = this.copiesOf(rec).filter((c) => c.id !== rec.id);
    if (copies.some((c) => !isBetter(rec, c))) return false;
    for (const c of copies) this.q.deleteId.run(c.id);
    if (oldRow) this.q.deleteId.run(oldRow.id);
    this.q.insert.run(row);
    this.touch();
    return !oldRow && !copies.length;
  }

  /**
   * The only way into the index, so the duplicate rule applies to scans, searches, old links and imports.
   * A better copy replaces the one already indexed. Returns true only for a song that is new to the index.
   */
  addRecord(rec, replace = true) {
    return this._addTx([rec], replace) > 0;
  }

  /** Bulk add in one transaction. Returns how many songs were new to the index. */
  addRecords(recs, replace = true) {
    if (!recs.length) return 0;
    return this._addTx(recs, replace);
  }

  removeRecord(id) {
    return this.removeMany([id]);
  }

  removeMany(ids) {
    const removed = this._removeTx([...new Set((ids || []).map(String))]);
    if (removed) this.touch();
    return removed;
  }

  /** Delete every record of one channel and its checkpoint row. */
  deletePeer(peerId) {
    const removed = this.db.transaction(() => {
      const n = this.q.deletePeer.run(String(peerId)).changes;
      this.q.deleteChannel.run(String(peerId));
      return n;
    })();
    this.touch();
    return removed;
  }

  // ---- totals -----------------------------------------------------------------------------------

  _peerParam() {
    const peers = this.activePeers?.();
    return Array.isArray(peers) ? JSON.stringify(peers.map(String)) : null;
  }

  /** {count, bytes} of the records visible to search (configured channels only). Cached per write. */
  totals() {
    const peers = this._peerParam();
    if (this._totals && this._totals.peers === peers) return this._totals;
    const row = peers === null ? this.q.totalsAll.get() : this.q.totalsPeers.get(peers);
    this._totals = { peers, count: row.n, bytes: row.bytes };
    return this._totals;
  }

  get count() { return this.totals().count; }
  get bytes() { return this.totals().bytes; }

  /** Whole table, ignoring the channel filter. */
  rawCount() {
    return this.q.countAll.get().n;
  }

  isEmpty() {
    return this.rawCount() === 0 && !this.db.prepare("SELECT 1 FROM channels WHERE last_message_id > 0 LIMIT 1").get();
  }

  // ---- search -----------------------------------------------------------------------------------

  _stmt(key, sql) {
    let st = this._stmts.get(key);
    if (!st) {
      st = this.db.prepare(sql);
      if (this._stmts.size > 200) this._stmts.clear();
      this._stmts.set(key, st);
    }
    return st;
  }

  /**
   * The same ranking the in-memory index used: a song matches when every query token appears in its
   * normalized text, or at least 60% of them do. Ties keep insertion order. Runs entirely in SQLite.
   */
  searchLocal(q, limit = 25) {
    const qt = tokens(q);
    if (!qt.length) return [];
    const n = qt.length;
    const minHits = Math.ceil(n * 0.6);
    const params = { minHits, limit, qn: normalize(q) };
    qt.forEach((t, i) => { params["t" + i] = t; });
    const hits = qt.map((_, i) => `(instr(t.hay, @t${i}) > 0)`).join(" + ");
    const titleAll = qt.map((_, i) => `instr(t.title_norm, @t${i}) > 0`).join(" AND ");

    // FTS5 trigram prefilter. A row with no long (>= 3 character) token can reach at most `shortCount`
    // hits, so when that is below the threshold, "contains any long token" is a safe superset.
    const long = [...new Set(qt.filter((t) => [...t].length >= 3))];
    const shortCount = qt.filter((t) => [...t].length < 3).length;
    const usePrefilter = this.ftsAvailable && long.length > 0 && shortCount < minHits;
    if (usePrefilter) params.fts = long.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
    const peers = this._peerParam();
    if (peers !== null) params.peers = peers;

    const where = [
      usePrefilter ? "t.rid IN (SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH @fts)" : null,
      peers !== null ? "t.peer_id IN (SELECT value FROM json_each(@peers))" : null,
    ].filter(Boolean);
    const sql = `SELECT * FROM (
        SELECT t.*, (${hits}) AS hits FROM tracks t ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ) t
      WHERE hits >= @minHits
      ORDER BY (CASE WHEN hits = ${n} THEN 100 ELSE 0 END) + hits * 10
             + (CASE WHEN t.title_norm = @qn THEN 50 ELSE 0 END)
             + (CASE WHEN ${titleAll} THEN 20 ELSE 0 END) DESC, t.rid ASC
      LIMIT @limit`;
    const key = `search:${n}:${usePrefilter}:${peers !== null}`;
    return this._stmt(key, sql).all(params).map(fromRow);
  }

  // ---- manager queries --------------------------------------------------------------------------

  /**
   * Paginated library listing for the manager. Filters and sorting match the old in-memory heap.
   * channels: [{peerId, title, ref}] used for source names.
   */
  listSongs(filters = {}, channels = []) {
    const byPeer = new Map(channels.map((c) => [String(c.peerId), c]));
    const sourceName = (peerId) => { const c = byPeer.get(String(peerId)); return c?.title || c?.ref || String(peerId); };
    const page = Math.max(1, Number(filters.page) || 1);
    const limit = Math.max(1, Number(filters.limit) || 50);
    const q = String(filters.q || "").trim().toLowerCase().replace(/\u0001/g, "");
    const format = String(filters.format || "all").toLowerCase();
    const where = [];
    const params = {};
    const peers = this._peerParam();
    if (peers !== null) { where.push("peer_id IN (SELECT value FROM json_each(@peers))"); params.peers = peers; }
    if (format !== "all") {
      if (format === "other") {
        where.push(`format NOT IN (${KNOWN_AUDIO_FORMATS.map((f) => `'${f}'`).join(",")})`);
      } else { where.push("format = @format"); params.format = format; }
    }
    if (filters.source) { where.push("peer_id = @source"); params.source = String(filters.source); }
    const num = (k) => Math.max(0, Number(filters[k]) || 0);
    if (num("minSize")) { where.push("size >= @minSize"); params.minSize = num("minSize"); }
    if (num("maxSize")) { where.push("size <= @maxSize"); params.maxSize = num("maxSize"); }
    if (num("minDuration")) { where.push("duration >= @minDuration"); params.minDuration = num("minDuration"); }
    if (num("maxDuration")) { where.push("duration <= @maxDuration"); params.maxDuration = num("maxDuration"); }
    if (q) {
      const namedPeers = channels.filter((c) => sourceName(c.peerId).toLowerCase().includes(q)).map((c) => String(c.peerId));
      params.q = q;
      params.qpeers = JSON.stringify(namedPeers);
      where.push("(instr(manage_text, @q) > 0 OR peer_id IN (SELECT value FROM json_each(@qpeers)))");
    }
    const order = {
      artist: "artist_sort, title_sort",
      filename: "file_sort, title_sort",
      size: "size DESC",
      duration: "duration DESC",
      newest: "date DESC, msg_id DESC",
      oldest: "date ASC, msg_id ASC",
    }[String(filters.sort || "title").toLowerCase()] || "title_sort, artist_sort";
    const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM tracks ${whereSql}`).get(params).n;
    // Sort only row ids (narrow rows sort several times faster), then load the page's rows.
    const rids = this.db.prepare(`SELECT rid FROM tracks ${whereSql} ORDER BY ${order}, rid LIMIT @limit OFFSET @offset`)
      .pluck().all({ ...params, limit, offset: (page - 1) * limit });
    const byRid = new Map(rids.length ? this.db.prepare("SELECT * FROM tracks WHERE rid IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(rids)).map((r) => [r.rid, r]) : []);
    const rows = rids.map((rid) => byRid.get(rid)).filter(Boolean);
    return {
      total,
      rows: rows.map((r) => {
        const rec = fromRow(r);
        return {
          id: String(rec.id), title: rec.title || "Untitled", artist: rec.artist || "", album: rec.album || "",
          fileName: rec.fileName || "", format: managerFormat(rec), size: Number(rec.size) || 0,
          duration: Number(rec.duration) || 0, source: sourceName(rec.peerId), peerId: String(rec.peerId),
          msgId: rec.msgId || 0, date: Number(rec.date) || 0,
        };
      }),
    };
  }

  /** Map peerId -> {songs, bytes} for visible records (from the trigger-maintained totals). */
  channelStats() {
    const peers = this._peerParam();
    const rows = this.db.prepare(`SELECT peer_id, songs, bytes FROM peer_totals WHERE songs > 0
      ${peers !== null ? "AND peer_id IN (SELECT value FROM json_each(?))" : ""}`).all(...(peers !== null ? [peers] : []));
    return new Map(rows.map((r) => [String(r.peer_id), { songs: r.songs, bytes: r.bytes }]));
  }

  /** Candidate duplicate groups for the manager (never deletes anything). */
  duplicateCandidates(maxGroups = 500) {
    const peers = this._peerParam();
    const peerSql = peers !== null ? "AND peer_id IN (SELECT value FROM json_each(@peers))" : "";
    const params = peers !== null ? { peers } : {};
    const totals = this.db.prepare(`SELECT COUNT(*) AS groups, COALESCE(SUM(n), 0) AS entries FROM (
      SELECT COUNT(*) AS n FROM tracks WHERE dup_key IS NOT NULL ${peerSql} GROUP BY dup_key HAVING COUNT(*) > 1)`).get(params);
    const keys = this.db.prepare(`SELECT dup_key FROM tracks WHERE dup_key IS NOT NULL ${peerSql}
      GROUP BY dup_key HAVING COUNT(*) > 1 ORDER BY MIN(rid) LIMIT @maxGroups`).all({ ...params, maxGroups }).map((r) => r.dup_key);
    const members = this.db.prepare(`SELECT * FROM tracks WHERE dup_key = @key ${peerSql} ORDER BY rid`);
    const groups = keys.map((key) => members.all({ ...params, key }).map(fromRow).map((r) => ({
      id: r.id, title: r.title || "", artist: r.artist || "", fileName: r.fileName || "",
      size: Number(r.size) || 0, duration: Number(r.duration) || 0, peerId: String(r.peerId), msgId: r.msgId,
    })));
    return { groups, totalGroups: totals.groups, totalEntries: totals.entries };
  }

  /** Ids of visible records in one manager format bucket. */
  idsByFormat(format) {
    const f = String(format || "").toLowerCase();
    const peers = this._peerParam();
    const params = {};
    const where = [];
    if (peers !== null) { where.push("peer_id IN (SELECT value FROM json_each(@peers))"); params.peers = peers; }
    if (f === "other") where.push(`format NOT IN (${KNOWN_AUDIO_FORMATS.map((x) => `'${x}'`).join(",")})`);
    else { where.push("format = @format"); params.format = f; }
    return this.db.prepare(`SELECT id FROM tracks WHERE ${where.join(" AND ")} ORDER BY rid`).all(params).map((r) => r.id);
  }

  /** Keyset page over every record (all channels), for exports. */
  pageAfter(afterRid, limit = 1000) {
    const rows = this.q.page.all(afterRid, limit);
    return { rows: rows.map(fromRow), lastRid: rows.length ? rows[rows.length - 1].rid : afterRid };
  }

  // ---- file header metadata ---------------------------------------------------------------------

  /** Visible FLAC records whose header has not been read yet, oldest first. */
  pendingHeaderMetadata(limit = 50, afterRid = 0) {
    const peers = this._peerParam();
    const rows = this.db.prepare(`SELECT * FROM tracks WHERE format = 'flac' AND meta_checked_at IS NULL AND rid > @afterRid
      ${peers !== null ? "AND peer_id IN (SELECT value FROM json_each(@peers))" : ""} ORDER BY rid LIMIT @limit`)
      .all({ limit, afterRid, ...(peers !== null ? { peers } : {}) });
    return { recs: rows.map(fromRow), lastRid: rows.length ? rows[rows.length - 1].rid : afterRid };
  }

  countPendingHeaderMetadata() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM tracks WHERE format = 'flac' AND meta_checked_at IS NULL").get().n;
  }

  /** Store what was read from a file header (null info = checked, nothing usable). Keeps an existing album. */
  setHeaderMetadata(id, info) {
    const old = this.get(id);
    if (!old) return false;
    const album = old.album || info?.album || null;
    const rec = { ...old, album };
    const changes = this.db.prepare(`UPDATE tracks SET sample_rate = @sampleRate, bit_depth = @bitDepth, album = @album,
        manage_text = @manageText, meta_checked_at = @checked WHERE id = @id`).run({
      id: String(id),
      sampleRate: intOrNull(info?.sampleRate),
      bitDepth: intOrNull(info?.bitDepth),
      album,
      manageText: manageText(rec),
      checked: Math.floor(Date.now() / 1000),
    }).changes;
    if (changes) this.touch();
    return changes > 0;
  }

  // ---- channels / checkpoints -------------------------------------------------------------------

  getChannel(peerId) {
    return this.q.getChannel.get(String(peerId)) || null;
  }

  listChannelRows() {
    return this.q.allChannels.all();
  }

  /** Record a resolved channel's names. Writes only when something changed. */
  upsertChannel({ peerId, ref, title, username }) {
    const id = String(peerId);
    const cur = this.getChannel(id);
    const next = { ref: ref ?? cur?.ref ?? null, title: title ?? cur?.title ?? null, username: username ?? cur?.username ?? null };
    if (cur && cur.ref === next.ref && cur.title === next.title && cur.username === next.username) return;
    this.db.prepare(`INSERT INTO channels(peer_id, ref, title, username, updated_at) VALUES (@id, @ref, @title, @username, @now)
      ON CONFLICT(peer_id) DO UPDATE SET ref = excluded.ref, title = excluded.title, username = excluded.username, updated_at = excluded.updated_at`)
      .run({ id, ...next, now: Date.now() });
  }

  getCheckpoint(peerId) {
    return Number(this.getChannel(peerId)?.last_message_id || 0);
  }

  /** Checkpoints only move forward. */
  setCheckpoint(peerId, maxId) {
    const id = String(peerId);
    this.q.ensureChannel.run(id, Date.now());
    this.db.prepare("UPDATE channels SET last_message_id = MAX(last_message_id, ?), updated_at = ? WHERE peer_id = ?")
      .run(Math.max(0, Math.trunc(Number(maxId) || 0)), Date.now(), id);
  }

  /** {peerId: lastMessageId} for every channel with a checkpoint. */
  checkpoints() {
    return Object.fromEntries(this.listChannelRows().filter((r) => r.last_message_id > 0).map((r) => [r.peer_id, r.last_message_id]));
  }

  setInitialScanMode(peerId, mode) {
    const id = String(peerId);
    this.q.ensureChannel.run(id, Date.now());
    this.db.prepare("UPDATE channels SET initial_scan_mode = ?, updated_at = ? WHERE peer_id = ? AND initial_scan_mode IS NOT ?")
      .run(mode ?? null, Date.now(), id, mode ?? null);
  }

  initialScanModes() {
    return Object.fromEntries(this.listChannelRows().filter((r) => r.initial_scan_mode).map((r) => [r.peer_id, r.initial_scan_mode]));
  }

  setChannelStatus(peerId, status, { error = null, started = false, succeeded = false } = {}) {
    const id = String(peerId);
    const now = Date.now();
    this.q.ensureChannel.run(id, now);
    this.db.prepare(`UPDATE channels SET status = @status, last_error = @error,
        last_scan_started_at = CASE WHEN @started THEN @now ELSE last_scan_started_at END,
        last_success_at = CASE WHEN @succeeded THEN @now ELSE last_success_at END,
        updated_at = @now WHERE peer_id = @id`)
      .run({ id, status, error, started: started ? 1 : 0, succeeded: succeeded ? 1 : 0, now });
  }

  // ---- maintenance ------------------------------------------------------------------------------

  /** Online backup (SQLite backup API): safe while the app keeps reading and writing. */
  async backup(dest) {
    await this.db.backup(dest);
  }

  checkpointWal() {
    try { this.db.pragma("wal_checkpoint(PASSIVE)"); } catch { /* best effort */ }
  }

  fileBytes() {
    if (this.file === ":memory:") return 0;
    let n = 0;
    for (const f of [this.file, this.file + "-wal", this.file + "-shm"]) {
      try { n += fs.statSync(f).size; } catch { /* missing is fine */ }
    }
    return n;
  }
}

/**
 * Turn a fresh backup copy into a self-contained single file (rollback journal instead of WAL, so no
 * -wal/-shm files appear next to it) and run SQLite's integrity check on it.
 */
export function finalizeBackupFile(file) {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma("journal_mode = DELETE");
    const result = db.pragma("integrity_check", { simple: true });
    const tracks = db.prepare("SELECT COUNT(*) AS n FROM tracks").get().n;
    return { ok: result === "ok", result, tracks };
  } finally {
    db.close();
  }
}

/** Open a database read-only and run SQLite's integrity check. Returns "ok" or the first problem. */
export function verifyDatabase(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const result = db.pragma("integrity_check", { simple: true });
    const tracks = db.prepare("SELECT COUNT(*) AS n FROM tracks").get().n;
    return { ok: result === "ok", result, tracks };
  } finally {
    db.close();
  }
}
