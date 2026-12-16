import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LibraryStore } from "../src/db.js";
import { migrateLegacyJson, exportLegacyJson, readLegacyIndex } from "../src/migrate.js";
import { TelegramSource } from "../src/telegram.js";
import { ReferenceIndex, randomRecords, originalForEachCachedRecord } from "./reference.mjs";
import { tmpDir, writeLegacyIndex, legacyRecord } from "./helpers.mjs";

const sortedIds = (store) => store.listSongs({ sort: "oldest", limit: 1e6 }).rows.map((r) => r.id).sort();

// 2. JSON-to-SQLite migration
test("legacy index-v1.json imports records, duplicates, checkpoints and scan modes, and is verified", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "index-v1.json");
  const recs = randomRecords(2500, { seed: 31, peers: ["10", "20"] });
  // Old indexes contain records as the in-memory index held them; feed some raw duplicates too.
  writeLegacyIndex(file, [...recs, ...recs.slice(0, 50)], { maxId: { 10: 2490, 20: 2500 }, initialScanModes: { 30: "popular" } });
  const store = new LibraryStore(path.join(dir, "t.sqlite"));
  const result = await migrateLegacyJson(store, file, { batchSize: 300 });
  const ref = new ReferenceIndex();
  for (const r of [...recs, ...recs.slice(0, 50)]) ref.addRecord(r);
  assert.equal(result.skipped, false);
  assert.equal(result.total, 2550);
  assert.equal(result.present + result.merged, 2550, "every legacy record is accounted for");
  assert.deepEqual(sortedIds(store), [...ref.records.keys()].sort(), "same records as the old loader would keep");
  assert.equal(store.getCheckpoint("10"), 2490);
  assert.equal(store.getCheckpoint("20"), 2500);
  assert.equal(store.getChannel("30").initial_scan_mode, "popular");
  assert.equal(store.getMeta("legacy_json_migration").state, "completed");
  assert.ok(fs.existsSync(file), "the migration itself never deletes the JSON file");
  const tracks = store.rawCount();
  const version = store.version;
  const again = await migrateLegacyJson(store, file);
  assert.equal(again.skipped, true, "same file is not imported twice");
  assert.equal(store.rawCount(), tracks);
  assert.equal(store.version, version, "no writes on a repeated run");
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a different legacy file with overlapping records adds nothing twice (idempotent)", async () => {
  const dir = tmpDir();
  const a = path.join(dir, "a.json"), b = path.join(dir, "b.json");
  const recs = Array.from({ length: 300 }, (_, i) => legacyRecord(5, i + 1));
  writeLegacyIndex(a, recs.slice(0, 200));
  writeLegacyIndex(b, recs.slice(100));
  const store = new LibraryStore(":memory:");
  await migrateLegacyJson(store, a);
  await migrateLegacyJson(store, b);
  assert.equal(store.rawCount(), 300);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 3. Interrupted migration recovery
test("an interrupted migration resumes from its committed checkpoint and ends identical to a clean run", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "index-v1.json");
  const recs = Array.from({ length: 1000 }, (_, i) => legacyRecord(7, i + 1));
  writeLegacyIndex(file, recs, { maxId: { 7: 1000 } });
  const dbFile = path.join(dir, "t.sqlite");
  let store = new LibraryStore(dbFile);
  await assert.rejects(migrateLegacyJson(store, file, { batchSize: 100, failAfterBatches: 3 }), /simulated interruption/);
  const state = store.getMeta("legacy_json_migration");
  assert.equal(state.state, "in_progress");
  assert.ok(state.processed > 0 && state.processed < 1000, `committed progress ${state.processed}`);
  assert.equal(store.rawCount(), state.processed, "only committed batches are in the database");
  assert.equal(store.getCheckpoint("7"), 0, "channel checkpoint is not written before the import is verified");
  store.close(); // simulate a crash/restart

  store = new LibraryStore(dbFile);
  const resumed = await migrateLegacyJson(store, file, { batchSize: 100 });
  assert.equal(resumed.resumedFrom, state.processed);
  assert.equal(resumed.total, 1000);
  assert.equal(store.rawCount(), 1000);
  assert.equal(store.getCheckpoint("7"), 1000);
  const clean = new LibraryStore(":memory:");
  await migrateLegacyJson(clean, file);
  assert.deepEqual(sortedIds(store), sortedIds(clean));
  clean.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a truncated legacy file fails safely: JSON kept, no checkpoints, retried on next start", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "index-v1.json");
  writeLegacyIndex(file, Array.from({ length: 50 }, (_, i) => legacyRecord(8, i + 1)), { maxId: { 8: 50 } });
  fs.truncateSync(file, fs.statSync(file).size - 40);
  const src = new TelegramSource({ channels: [], dataDir: dir, snapshotRestore: false, backupIntervalHours: 0 });
  src.peers.set("8", {});
  await src.prepareIndex();
  assert.ok(fs.existsSync(file), "file is kept after a failed migration");
  assert.equal(src.store.getCheckpoint("8"), 0);
  src.store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("startup migration archives the JSON (never deletes it) and later starts skip it", async () => {
  const dir = tmpDir();
  writeLegacyIndex(path.join(dir, "index-v1.json"), [legacyRecord(4, 1), legacyRecord(4, 2)], { maxId: { 4: 2 } });
  let src = new TelegramSource({ channels: [], dataDir: dir, snapshotRestore: false, backupIntervalHours: 0 });
  src.peers.set("4", {});
  await src.prepareIndex();
  assert.equal(src.size, 2);
  const archived = fs.readdirSync(dir).filter((f) => f.startsWith("index-v1.json.migrated-"));
  assert.equal(archived.length, 1);
  src.store.close();
  src = new TelegramSource({ channels: [], dataDir: dir, snapshotRestore: false, backupIntervalHours: 0 });
  src.peers.set("4", {});
  await src.prepareIndex();
  assert.equal(src.size, 2);
  src.store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Saved Messages snapshot format: SQLite exports v1 JSON that the old reader and the importer both accept", async () => {
  const dir = tmpDir();
  const store = new LibraryStore(":memory:");
  const recs = randomRecords(1200, { seed: 44 });
  store.addRecords(recs);
  store.setCheckpoint("1", 1200);
  store.setInitialScanMode("9", "popular");
  const out = path.join(dir, "export.json");
  const exported = await exportLegacyJson(store, out);
  assert.equal(exported.records, store.rawCount());
  // Readable by the original (pre-SQLite) streaming reader.
  const seen = [];
  const meta = await originalForEachCachedRecord(out, (r) => seen.push(r.id));
  assert.equal(seen.length, store.rawCount());
  assert.equal(meta.maxId["1"], 1200);
  assert.equal(meta.initialScanModes["9"], "popular");
  assert.equal(meta.totalBytes, store.bytes);
  // And importable into a fresh database with identical content.
  const fresh = new LibraryStore(":memory:");
  await migrateLegacyJson(fresh, out);
  assert.deepEqual(sortedIds(fresh), sortedIds(store));
  assert.equal(fresh.getCheckpoint("1"), 1200);
  const sample = store.get(recs.find((r) => store.has(r.id)).id);
  assert.deepEqual(fresh.get(sample.id), sample);
  const parsed = await readLegacyIndex(out, {});
  assert.equal(parsed.records, store.rawCount());
  fresh.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("legacy reader handles records split across stream chunks and escaped characters", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "index-v1.json");
  const tricky = Array.from({ length: 3000 }, (_, i) => legacyRecord(3, i + 1, { title: `T "${i}" {[x]} \\ ${"é".repeat(i % 50)}` }));
  writeLegacyIndex(file, tricky);
  const got = [];
  await readLegacyIndex(file, { batchSize: 128, onBatch: async (b) => { got.push(...b); } });
  assert.equal(got.length, 3000);
  assert.deepEqual(got[2999], tricky[2999]);
  fs.rmSync(dir, { recursive: true, force: true });
});
