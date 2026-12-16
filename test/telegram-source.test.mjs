import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createApp } from "../src/app.js";
import { TelegramSource } from "../src/telegram.js";
import { tmpDir, FakeTelegram, audioMessage } from "./helpers.mjs";

const CHANNEL = { id: "100", title: "Lossless Room", username: "lossless_room" };
const pdf = (id) => ({ id, date: 1_700_000_000 + id, media: { document: { className: "Document", mimeType: "application/pdf", size: 5, attributes: [] } } });

function makeSource(dir, client, opts = {}) {
  const src = new TelegramSource({ channels: ["@lossless_room"], dataDir: dir, client, snapshotUpload: false, snapshotRestore: false, backupIntervalHours: 0, ...opts });
  src.trackPeer("@lossless_room", CHANNEL);
  src.ready = true;
  return src;
}

// 7. Incremental indexing, 8. channel checkpoints, 9. restart persistence
test("initial scan, incremental scan, checkpoints and restart persistence", async () => {
  const dir = tmpDir();
  const tg = new FakeTelegram();
  for (let i = 1; i <= 30; i++) tg.post("100", audioMessage(i));
  tg.post("100", pdf(31)); // newest message is not audio: the checkpoint still advances past it
  let src = makeSource(dir, tg);
  await src.indexAll();
  assert.equal(src.size, 30);
  assert.equal(src.store.getCheckpoint("100"), 31);
  assert.ok(tg.calls.every((c) => c.minId === 0), "first pass backfills the whole channel");
  const ch = src.store.getChannel("100");
  assert.equal(ch.status, "idle");
  assert.ok(ch.last_success_at > 0);
  assert.equal(ch.title, "Lossless Room");
  assert.ok(src.store.getMeta("last_index_success_at"));

  for (let i = 32; i <= 36; i++) tg.post("100", audioMessage(i));
  tg.calls = [];
  await src.indexAll();
  assert.equal(src.size, 35);
  assert.ok(tg.calls.length > 0 && tg.calls.every((c) => c.minId === 31), "incremental pass only asks for newer messages");
  assert.equal(src.store.getCheckpoint("100"), 36);
  await src.stop();

  // Restart: same data directory, new process
  src = makeSource(dir, new FakeTelegram());
  src.client.history = tg.history;
  await src.prepareIndex();
  assert.equal(src.size, 35, "index survives a restart without rescanning");
  assert.equal(src.indexedOnce, true);
  await src.indexAll();
  assert.ok(src.client.calls.every((c) => c.minId === 36), "after restart the scan resumes from the saved checkpoint");
  assert.equal(src.size, 35);
  assert.equal(src.searchLocal("song 33")[0].id, "100_33");
  await src.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("checkpoint is not saved when a channel is removed during its scan, or when the scan fails", async () => {
  const dir = tmpDir();
  const tg = new FakeTelegram();
  for (let i = 1; i <= 20; i++) tg.post("100", audioMessage(i));
  const src = makeSource(dir, tg);
  const iter = tg.iterMessages.bind(tg);
  tg.iterMessages = async function* (entity, opts) {
    let n = 0;
    for await (const m of iter(entity, opts)) { if (++n === 5) src.peers.delete("100"); yield m; }
  };
  await src.indexAll();
  assert.equal(src.store.getCheckpoint("100"), 0);
  assert.equal(src.store.rawCount(), 0, "no records written for the removed channel");

  src.trackPeer("@lossless_room", CHANNEL);
  tg.iterMessages = async function* () { throw new Error("FLOOD_WAIT_30"); };
  await assert.rejects(src.indexAll(), /FLOOD_WAIT/);
  assert.equal(src.store.getCheckpoint("100"), 0);
  const ch = src.store.getChannel("100");
  assert.equal(ch.status, "failed");
  assert.match(ch.last_error, /FLOOD_WAIT/);
  await src.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("one-time popularity filter applies to the first scan only and its mode is cleared", async () => {
  const dir = tmpDir();
  const tg = new FakeTelegram();
  for (let i = 1; i <= 10; i++) tg.post("100", audioMessage(i, { views: i * 10 })); // average 55
  const src = makeSource(dir, tg);
  src.initialScanModes.set("100", "popular");
  src.store.setInitialScanMode("100", "popular");
  await src.indexAll();
  assert.deepEqual(src.listSongs({ sort: "oldest", limit: 50 }).rows.map((r) => r.msgId), [6, 7, 8, 9, 10]);
  assert.equal(src.store.getChannel("100").initial_scan_mode, null);
  assert.equal(src.initialScanModes.has("100"), false);
  tg.post("100", audioMessage(11, { views: 0 }));
  await src.indexAll();
  assert.ok(src.getRecord("100_11"), "later uploads are indexed without the filter");
  await src.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Saved Messages snapshot: upload after changes, keep the newest N, restore into an empty database", async () => {
  const dir = tmpDir();
  const tg = new FakeTelegram();
  for (let i = 1; i <= 12; i++) tg.post("100", audioMessage(i));
  const src = makeSource(dir, tg, { snapshotUpload: true, snapshotKeep: 2 });
  await src.indexAll();
  const snaps = () => tg.saved.filter((m) => (m.message || "").startsWith("teleflac-index-v1"));
  assert.equal(snaps().length, 1);
  await src.indexAll(); // nothing changed: no new upload
  assert.equal(snaps().length, 1);
  for (const n of [13, 14]) { tg.post("100", audioMessage(n)); await src.indexAll(); }
  assert.equal(snaps().length, 2, "older snapshots beyond SNAPSHOT_KEEP are removed");
  await src.stop();

  const fresh = tmpDir();
  const restored = new TelegramSource({ channels: [], dataDir: fresh, client: tg, snapshotUpload: false, backupIntervalHours: 0 });
  restored.trackPeer("@lossless_room", CHANNEL);
  await restored.prepareIndex();
  assert.equal(restored.snapshotRestored, true);
  assert.equal(restored.size, 14);
  assert.equal(restored.store.getCheckpoint("100"), 14);
  assert.equal(fs.existsSync(`${fresh}/index-v1.json`), false, "temporary snapshot file is removed after import");
  await restored.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(fresh, { recursive: true, force: true });
});

// 11. HTTP Range streaming and 14. existing API compatibility, end to end with the real source
test("BitChord API end to end: manifest, search, stream info and ranged media from Telegram chunks", async () => {
  const dir = tmpDir();
  const tg = new FakeTelegram();
  const size = 700_000; // spans three 256 KiB Telegram file chunks
  const data = Buffer.from(Array.from({ length: size }, (_, i) => (i * 7) % 256));
  tg.post("100", audioMessage(1, { title: "Digital Love", performer: "Daft Punk", fileName: "03 - Daft Punk - Digital Love.flac", size, duration: 301 }));
  tg.post("100", audioMessage(2, { title: "Other", performer: "Someone", fileName: "other.mp3", mime: "audio/mpeg", size: 10 }));
  tg.files.set("loc-1", data);
  const src = makeSource(dir, tg);
  src.fileInfo = () => ({ dcId: 2, location: "loc-1" });
  await src.indexAll();
  const secret = "compat-secret-123456";
  const server = createApp(src, { secret, mediaSecret: "m".repeat(32), publicUrl: "" }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const manifest = await fetch(`${base}/${secret}/manifest.json`).then((r) => r.json());
    assert.equal(manifest.id, "app.bitchord-telegram-addon");
    assert.deepEqual(manifest.resources, ["search", "stream"]);
    assert.match(manifest.name, /^Telegram Music \(2 songs · /);

    const search = await fetch(`${base}/${secret}/search?q=daft%20punk%20digital`).then((r) => r.json());
    assert.deepEqual(search.tracks[0], { id: "100_1", title: "Digital Love", artist: "Daft Punk", duration: 301, format: "flac", audioQuality: "LOSSLESS" });

    const info = await fetch(`${base}/${secret}/stream/100_1`).then((r) => r.json());
    assert.equal(info.codec, "flac");
    assert.equal(info.container, "flac");
    assert.equal(info.manifest, "none");
    assert.equal(info.encrypted, false);
    assert.equal(info.bitrate, Math.round((size * 8) / 301));
    assert.match(info.url, /\/media\/100_1\?exp=\d+&sig=/);

    const full = await fetch(info.url);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), data);

    for (const [header, start, end] of [["bytes=262000-524500", 262000, 524500], ["bytes=-1000", size - 1000, size - 1], ["bytes=600000-", 600000, size - 1], ["bytes=0-0", 0, 0]]) {
      const r = await fetch(info.url, { headers: { Range: header } });
      assert.equal(r.status, 206, header);
      assert.equal(r.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
      assert.equal(Number(r.headers.get("content-length")), end - start + 1);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), data.subarray(start, end + 1), header);
    }
    assert.equal((await fetch(info.url, { headers: { Range: `bytes=${size}-` } })).status, 416);
    const head = await fetch(info.url, { method: "HEAD" });
    assert.equal(head.headers.get("content-length"), String(size));

    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.indexed, 2);

    const stats = await fetch(`${base}/${secret}/admin/stats`).then((r) => r.json());
    assert.equal(stats.indexedSongs, 2);
    assert.equal(stats.channels[0].songs, 2);
    assert.equal(stats.database.engine, "sqlite");
    const songs = await fetch(`${base}/${secret}/admin/songs?format=flac`).then((r) => r.json());
    assert.deepEqual(songs.songs.map((s) => s.id), ["100_1"]);
    assert.equal(songs.songs[0].source, "Lossless Room");
    const details = await fetch(`${base}/${secret}/admin/songs/100_1`).then((r) => r.json());
    assert.equal(details.telegramMessageUrl, "https://t.me/lossless_room/1");
    const backup = await fetch(`${base}/${secret}/admin/backup`, { method: "POST" }).then((r) => r.json());
    assert.ok(backup.file.startsWith("teleflac-"));
  } finally {
    await new Promise((r) => server.close(r));
    await src.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("old track links still resolve after a restart, and Telegram search fallback fills the index", async () => {
  const dir = tmpDir();
  const tg = new FakeTelegram();
  tg.post("100", audioMessage(5, { title: "Late Upload" }));
  tg.iterMessages = async function* (entity, opts) { if (opts.search) for (const m of tg.history.get("100")) yield m; };
  const src = makeSource(dir, tg);
  const rows = await src.search("late upload");
  assert.deepEqual(rows.map((r) => r.id), ["100_5"]);
  assert.ok(src.store.has("100_5"));
  assert.equal(src.liveCache.size, 1, "the Telegram fallback result is cached (bounded, with a TTL)");
  assert.deepEqual((await src.search("late upload")).map((r) => r.id), ["100_5"], "next search is answered locally from SQLite");
  src.store.removeRecord("100_5");
  const rebuilt = await src.get("100_5");
  assert.equal(rebuilt.id, "100_5", "an id from an old link is rebuilt from Telegram");
  await src.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
