import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { LibraryStore, SCHEMA_VERSION } from "../src/db.js";
import { BoundedCache } from "../src/cache.js";
import { BackupManager } from "../src/backup.js";
import { TelegramSource } from "../src/telegram.js";
import { ReferenceIndex, randomRecords, rng } from "./reference.mjs";
import { tmpDir } from "./helpers.mjs";

const ids = (rows) => rows.map((r) => r.id);

// 1. Fresh SQLite initialization
test("fresh database creates schema, WAL mode, FTS index and metadata", () => {
  const dir = tmpDir();
  const file = path.join(dir, "nested", "teleflac.sqlite");
  const store = new LibraryStore(file);
  try {
    assert.ok(fs.existsSync(file), "database file and parent folder are created");
    assert.equal(store.db.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(store.db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    assert.equal(store.getMeta("schema_version"), SCHEMA_VERSION);
    assert.ok(store.getMeta("created_at"));
    assert.equal(store.ftsAvailable, true);
    const names = store.db.prepare("SELECT name FROM sqlite_master").all().map((r) => r.name);
    for (const n of ["tracks", "channels", "meta", "tracks_fts", "tracks_song_key", "tracks_peer_msg", "tracks_title", "tracks_artist", "peer_totals", "tracks_dup_key"]) {
      assert.ok(names.includes(n), `missing ${n}`);
    }
    assert.equal(store.count, 0);
    assert.equal(store.isEmpty(), true);
    assert.deepEqual(store.searchLocal("anything"), []);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("reopening an existing database keeps data and refuses a newer schema", () => {
  const dir = tmpDir();
  const file = path.join(dir, "t.sqlite");
  let store = new LibraryStore(file);
  store.addRecord({ id: "1_1", peerId: "1", msgId: 1, title: "A", size: 5 });
  store.close();
  store = new LibraryStore(file);
  assert.equal(store.rawCount(), 1);
  store.db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
  store.close();
  assert.throws(() => new LibraryStore(file), /newer than this TeleFLAC build/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// 4. Duplicate detection
test("duplicate rule: better copy wins, versions and other channels are kept", () => {
  const s = new LibraryStore(":memory:");
  const base = { peerId: "1", title: "Kesariya (From \"Brahmastra\")", artist: "Arijit Singh, Pritam", duration: 268 };
  assert.equal(s.addRecord({ ...base, id: "1_1", msgId: 1, fileName: "k.mp3", mime: "audio/mpeg", size: 9_000_000 }), true);
  // Same song, lossless, artists reordered, "(From …)" removed, 1 s longer: replaces the MP3.
  assert.equal(s.addRecord({ ...base, id: "1_2", msgId: 2, title: "Kesariya", artist: "Pritam & Arijit Singh", duration: 269, fileName: "k.flac", mime: "audio/flac", size: 30_000_000 }), false);
  assert.deepEqual(ids(s.copiesOf({ ...base, id: "x" })), ["1_2"]);
  assert.equal(s.has("1_1"), false);
  // A worse (lossy) copy does not replace the FLAC.
  assert.equal(s.addRecord({ ...base, id: "1_3", msgId: 3, fileName: "k2.mp3", mime: "audio/mpeg", size: 12_000_000 }), false);
  assert.equal(s.has("1_3"), false);
  // Remix stays a separate song; too-different length stays separate; another channel stays separate.
  assert.equal(s.addRecord({ ...base, id: "1_4", msgId: 4, title: "Kesariya (Remix)", fileName: "r.mp3", size: 1 }), true);
  assert.equal(s.addRecord({ ...base, id: "1_5", msgId: 5, duration: 300, fileName: "long.mp3", size: 1 }), true);
  assert.equal(s.addRecord({ ...base, id: "2_1", peerId: "2", msgId: 1, fileName: "k.mp3", size: 1 }), true);
  // Without a duration, only same file name + size match.
  assert.equal(s.addRecord({ id: "1_6", peerId: "1", msgId: 6, title: "", fileName: "same.mp3", size: 10 }), true);
  assert.equal(s.addRecord({ id: "1_7", peerId: "1", msgId: 7, title: "", fileName: "same.mp3", size: 10 }), false);
  assert.equal(s.addRecord({ id: "1_8", peerId: "1", msgId: 8, title: "", fileName: "same.mp3", size: 11 }), true);
  assert.deepEqual(ids(s.listSongs({ sort: "oldest", limit: 100 }).rows).sort(), ["1_2", "1_4", "1_5", "1_6", "1_8", "2_1"].sort());
  assert.equal(s.keptCopy({ ...base, id: "1_1" }).id, "1_2", "an old id resolves to the kept copy");
  s.close();
});

test("duplicate handling matches the previous in-memory index on random operations", () => {
  const recs = randomRecords(1500, { seed: 11 });
  const r = rng(5);
  const store = new LibraryStore(":memory:");
  const ref = new ReferenceIndex();
  for (const rec of recs) {
    const replace = r() > 0.2;
    assert.equal(store.addRecord(rec, replace), ref.addRecord(rec, replace), `addRecord result differs for ${rec.id}`);
    if (r() < 0.03) { // re-add a changed copy of an existing record
      const again = { ...rec, size: rec.size + 1 };
      assert.equal(store.addRecord(again), ref.addRecord(again));
    }
    if (r() < 0.02) { store.removeRecord(rec.id); ref.removeRecord(rec.id); }
  }
  assert.deepEqual([...store.listSongs({ sort: "oldest", limit: 100000 }).rows.map((x) => x.id)].sort(), [...ref.records.keys()].sort());
  assert.equal(store.count, ref.records.size);
  assert.equal(store.bytes, [...ref.records.values()].reduce((n, x) => n + x.size, 0));
  store.close();
});

// 5. Search accuracy
test("SQLite search returns exactly the previous ranking, with and without the FTS prefilter", () => {
  const recs = randomRecords(3000, { seed: 3 });
  const store = new LibraryStore(":memory:");
  const ref = new ReferenceIndex();
  for (const rec of recs) { store.addRecord(rec); ref.addRecord(rec); }
  const queries = ["midnight signal", "naive", "Naïve café", "दिल", "दिल ना", "kya 11 pm", "11 11", "love remix live", "blue moon reprise",
    "the a x", "ok", "x", "example artist", "aurora band", "daft punk love", "From Some Film", "zzzz", "rain rain rain", "a", "pm 11",
    "midnight love blue moon rain", "café", "dj x mc y", "", "   ", "!!!"];
  for (const q of queries) {
    const want = ids(ref.searchLocal(q));
    assert.deepEqual(ids(store.searchLocal(q)), want, `query "${q}"`);
  }
  store.ftsAvailable = false; // full-scan fallback path
  for (const q of queries) assert.deepEqual(ids(store.searchLocal(q)), ids(ref.searchLocal(q)), `no-FTS query "${q}"`);
  store.close();
});

test("search only returns configured channels", () => {
  let peers = ["1"];
  const store = new LibraryStore(":memory:", { activePeers: () => peers });
  store.addRecord({ id: "1_1", peerId: "1", msgId: 1, title: "Blue", hay: "blue", size: 1 });
  store.addRecord({ id: "2_1", peerId: "2", msgId: 1, title: "Blue", hay: "blue", size: 2 });
  assert.deepEqual(ids(store.searchLocal("blue")), ["1_1"]);
  assert.equal(store.count, 1);
  peers = ["1", "2"];
  assert.deepEqual(ids(store.searchLocal("blue")), ["1_1", "2_1"]);
  assert.equal(store.count, 2);
  store.close();
});

// 6. Pagination
test("library pagination covers every record once, in stable sorted order", () => {
  const store = new LibraryStore(":memory:");
  for (const rec of randomRecords(777, { seed: 9 })) store.addRecord(rec);
  const total = store.count;
  for (const sort of ["title", "artist", "filename", "size", "duration", "newest", "oldest"]) {
    const seen = [];
    let page = 1, reported;
    for (;;) {
      const { rows, total: t } = store.listSongs({ sort, page, limit: 50 });
      reported = t;
      if (!rows.length) break;
      seen.push(...rows);
      page++;
    }
    assert.equal(reported, total);
    assert.equal(seen.length, total, `${sort}: every row once`);
    assert.equal(new Set(seen.map((r) => r.id)).size, total, `${sort}: no duplicates across pages`);
    for (let i = 1; i < seen.length; i++) {
      const a = seen[i - 1], b = seen[i];
      if (sort === "size") assert.ok(a.size >= b.size);
      if (sort === "duration") assert.ok(a.duration >= b.duration);
      if (sort === "newest") assert.ok(a.date >= b.date);
      if (sort === "oldest") assert.ok(a.date <= b.date);
    }
  }
  const filtered = store.listSongs({ q: "MIDNIGHT", format: "flac", page: 1, limit: 10 });
  assert.ok(filtered.rows.every((r) => r.format === "flac" && (r.title + r.artist + r.fileName).toLowerCase().includes("midnight")));
  store.close();
});

// 12. Concurrent database operations
test("concurrent writes, searches, a second connection and a live backup stay consistent", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "c.sqlite");
  const store = new LibraryStore(file);
  const recs = randomRecords(4000, { seed: 21 });
  const reader = new Database(file, { readonly: true });
  const backups = new BackupManager(store, { dir: path.join(dir, "b"), retention: 3 });
  const tick = () => new Promise((r) => setImmediate(r));
  const writers = [0, 1, 2, 3].map(async (w) => {
    for (let i = w * 1000; i < (w + 1) * 1000; i += 50) {
      store.addRecords(recs.slice(i, i + 50));
      await tick();
    }
  });
  const searchers = Array.from({ length: 4 }, async () => {
    for (let i = 0; i < 40; i++) {
      store.searchLocal("midnight love");
      reader.prepare("SELECT COUNT(*) AS n FROM tracks").get(); // WAL lets another connection read during writes
      await tick();
    }
  });
  const deleter = (async () => {
    for (let i = 0; i < 20; i++) { store.removeMany([recs[i * 7].id]); await tick(); }
  })();
  const backup = backups.run("concurrency");
  await Promise.all([...writers, ...searchers, deleter, backup]);
  assert.equal(store.db.pragma("integrity_check", { simple: true }), "ok");
  const fts = store.db.prepare("SELECT COUNT(*) AS n FROM tracks_fts").get().n;
  assert.equal(fts, store.rawCount(), "FTS index stays in sync with tracks");
  const expected = new ReferenceIndex();
  for (const r of recs) expected.addRecord(r);
  assert.ok(store.rawCount() <= expected.records.size);
  const b = await backup;
  const copy = new Database(b.path, { readonly: true });
  assert.equal(copy.pragma("integrity_check", { simple: true }), "ok");
  copy.close();
  reader.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 13. Cache memory limits
test("bounded caches never exceed their entry limit and expire stale entries", () => {
  let now = 0;
  const c = new BoundedCache({ maxEntries: 100, ttlMs: 1000, now: () => now });
  for (let i = 0; i < 10_000; i++) { c.set("k" + i, { payload: "x".repeat(100) }); assert.ok(c.size <= 100); }
  assert.equal(c.size, 100);
  assert.equal(c.get("k0"), undefined, "oldest entries are evicted");
  assert.ok(c.get("k9999"));
  c.get("k9900"); // touch: becomes most recent
  c.set("new", 1);
  assert.ok(c.get("k9900"), "recently used entry survives eviction");
  assert.equal(c.get("k9901"), undefined, "least recently used entry was evicted");
  now = 1500;
  assert.equal(c.get("new"), undefined, "expired entry is not returned");
  assert.equal(c.prune() > 0, true);
  assert.equal(c.size, 0);
});

test("TelegramSource keeps no track maps and applies configured cache limits", () => {
  const dir = tmpDir();
  const src = new TelegramSource({ channels: [], dataDir: dir, cacheMaxEntries: 7, messageCacheTtlMs: 1000, searchCacheTtlMs: 500, backupIntervalHours: 0 });
  try {
    assert.equal(src.records, undefined, "no in-memory records map");
    assert.equal(src.songs, undefined, "no in-memory duplicate map");
    assert.equal(src.msgCache.maxEntries, 7);
    assert.equal(src.liveCache.maxEntries, 7);
    assert.equal(src.msgCache.ttlMs, 1000);
    assert.equal(src.liveCache.ttlMs, 500);
    for (let i = 0; i < 100; i++) { src.msgCache.set("1_" + i, {}); src.liveCache.set("q" + i, []); }
    assert.equal(src.msgCache.size, 7);
    assert.equal(src.liveCache.size, 7);
  } finally { src.store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("indexing 20k records does not grow the JS heap with the library", { skip: typeof global.gc !== "function" && "run with --expose-gc (npm test does)" }, async () => {
  const store = new LibraryStore(":memory:");
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  for (let batch = 0; batch < 40; batch++) store.addRecords(randomRecords(500, { seed: 100 + batch }).map((r) => ({ ...r, id: `${r.peerId}_${batch}_${r.msgId}` })));
  global.gc?.();
  const grown = process.memoryUsage().heapUsed - before;
  assert.ok(store.rawCount() > 10_000);
  // 20k records held in JS objects would take well over 10 MB; the store keeps them in SQLite pages instead.
  assert.ok(grown < 10 * 1024 * 1024, `heap grew ${(grown / 1048576).toFixed(1)} MB`);
  store.close();
});
