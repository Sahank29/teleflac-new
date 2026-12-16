import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { parseRange, parseFileName, tokens, formatBytes } from "../src/util.js";
import { TelegramSource } from "../src/telegram.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeLegacyIndex } from "./helpers.mjs";

const DATA = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const rec = { id: "123_7", title: "Midnight Signal", artist: "Example Artist", duration: 10, fileName: "01 - Example Artist - Midnight Signal.flac", mime: "audio/flac", size: DATA.length };
const source = {
  ready: true, size: 1,
  search: async (q) => (tokens(q).every((t) => "midnight signal example artist".includes(t)) ? [rec] : []),
  get: async (id) => (id === rec.id ? rec : null),
  listChannels: () => [{ ref: "@demo", peerId: "123", title: "Demo" }],
  addChannel: async channel => ({ added: true, ref: channel, peerId: "456", title: "New channel" }),
  async *stream(_id, s, e) { yield DATA.subarray(s, Math.min(s + 400, e + 1)); if (s + 400 <= e) yield DATA.subarray(s + 400, e + 1); },
};
const secret = "s3cr3t-s3cr3t-s3cr3t";
const app = createApp(source, { secret, mediaSecret: "m".repeat(32), publicUrl: "" });
let server, base;
test.before(async () => { await new Promise((r) => (server = app.listen(0, r))); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());

test("wrong secret is an empty 404", async () => {
  const r = await fetch(`${base}/nope/manifest.json`);
  assert.equal(r.status, 404); assert.equal(await r.text(), "");
});
test("manifest", async () => {
  const j = await (await fetch(`${base}/${secret}/manifest.json`)).json();
  assert.equal(j.id, "app.bitchord-telegram-addon"); assert.deepEqual(j.resources, ["search", "stream"]);
});
test("search hit, miss", async () => {
  const hit = await (await fetch(`${base}/${secret}/search?q=midnight%20signal`)).json();
  assert.equal(hit.tracks[0].id, "123_7"); assert.equal(hit.tracks[0].audioQuality, "LOSSLESS"); assert.equal(hit.tracks[0].format, "flac");
  assert.deepEqual((await (await fetch(`${base}/${secret}/search?q=zzz`)).json()).tracks, []);
});
test("stream resolves a signed absolute url that serves ranges", async () => {
  const j = await (await fetch(`${base}/${secret}/stream/123_7`)).json();
  assert.match(j.url, /^http:\/\/127\.0\.0\.1:\d+\/media\/123_7\?exp=\d+&sig=/);
  assert.equal(j.codec, "flac"); assert.equal(j.encrypted, false); assert.equal(j.manifest, "none");
  const full = await fetch(j.url); assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), DATA);
  const part = await fetch(j.url, { headers: { Range: "bytes=100-899" } });
  assert.equal(part.status, 206); assert.equal(part.headers.get("content-range"), "bytes 100-899/1000");
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), DATA.subarray(100, 900));
  assert.equal((await fetch(j.url, { headers: { Range: "bytes=5000-" } })).status, 416);
  assert.equal((await fetch(j.url.replace(/sig=.*/, "sig=bad"))).status, 404);
  assert.equal((await fetch(`${base}/${secret}/stream/missing`)).status, 404);
});
test("util", () => {
  assert.deepEqual(parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.equal(parseRange("bytes=0-0,5-9", 1000), "invalid");
  assert.deepEqual(parseFileName("03 - Daft Punk - Digital Love.flac"), { artist: "Daft Punk", title: "Digital Love" });
  assert.deepEqual(tokens("Naïve — 11:11 PM"), ["naive", "11", "11", "pm"]);
});

test("answers 503 + Retry-After instead of an empty result while Telegram is still starting", async () => {
  const cold = { ...source, ready: false, waitReady: async () => false };
  const a = createApp(cold, { secret, mediaSecret: "m".repeat(32), publicUrl: "" });
  const srv = await new Promise((r) => { const x = a.listen(0, () => r(x)); });
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/${secret}/search?q=midnight`);
    assert.equal(r.status, 503); assert.equal(r.headers.get("retry-after"), "10");
  } finally { srv.close(); }
});


test("total size is persisted in SQLite, restored after restart, and handles replaced records", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflac-test-"));
  const make = (withPeer = true) => {
    const s = new TelegramSource({ channels: [], dataDir, backupIntervalHours: 0 });
    if (withPeer) s.peers.set("1", {});
    return s;
  };
  const a = make();
  a.addRecord({ id: "1_1", peerId: "1", size: 100 });
  a.addRecord({ id: "1_2", peerId: "1", size: 50 });
  a.addRecord({ id: "1_2", peerId: "1", size: 70 });
  a.addRecord({ id: "1_1", peerId: "1", size: 999 }, false);
  assert.equal(a.totalBytes, 170);
  a.store.close();
  const b = make();
  assert.equal(b.size, 2);
  assert.equal(b.totalBytes, 170);
  b.store.close();
  const skipped = make(false); // channel not configured: its records are not visible
  assert.equal(skipped.totalBytes, 0);
  skipped.store.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("manifest name includes song count and total library size", async () => {
  const src = { ready: true, indexedOnce: true, size: 2, totalBytes: 3 * 1024 ** 3 };
  const a = createApp(src, { secret: "s", mediaSecret: "m" });
  const srv = a.listen(0);
  try {
    const m = await fetch(`http://127.0.0.1:${srv.address().port}/s/manifest.json`).then(r => r.json());
    assert.equal(m.name, "Telegram Music (2 songs · 3.0 GB)");
    assert.equal(formatBytes(512), "512 B");
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }
});


test("private channel manager lists and adds a channel", async () => {
  const page = await fetch(`${base}/${secret}/manage`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Channel manager/);
  const list = await fetch(`${base}/${secret}/admin/channels`).then(r => r.json());
  assert.equal(list.channels[0].ref, "@demo");
  const added = await fetch(`${base}/${secret}/admin/channels`, { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({channel:"@newchannel"}) });
  assert.equal(added.status, 201);
  assert.equal((await added.json()).added, true);
});


test("homepage provides service status and protected manager entry", async () => {
  const r = await fetch(base + "/");
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /TeleFLAC/);
  assert.match(html, /Open channel manager/);
  assert.match(html, /fetch\("\/health"/);
});

test("health endpoint reports ready state", async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.ready, true);
  assert.equal(j.indexed, 1);
});


test("legacy JSON index with large record arrays is streamed into SQLite with its metadata", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflac-stream-cache-"));
  const records = [];
  for (let i = 1; i <= 2500; i++) {
    records.push({
      id: "9_" + i, peerId: "9", msgId: i, title: "Track " + i,
      artist: "Test Artist", duration: 180, fileName: "track-" + i + ".flac",
      mime: "audio/flac", size: i, hay: "track " + i + " test artist",
    });
  }
  writeLegacyIndex(path.join(dataDir, "index-v1.json"), records, { maxId: { 9: 2500 } });
  const restored = new TelegramSource({ channels: [], dataDir, backupIntervalHours: 0, snapshotRestore: false });
  restored.peers.set("9", {});
  await restored.prepareIndex();
  assert.equal(restored.size, 2500);
  assert.equal(restored.totalBytes, 2500 * 2501 / 2);
  assert.equal(restored.store.getCheckpoint("9"), 2500);
  assert.equal(fs.existsSync(path.join(dataDir, "index-v1.json")), false, "migrated JSON is archived, not left in place");
  assert.ok(fs.readdirSync(dataDir).some((f) => f.startsWith("index-v1.json.migrated-")), "original JSON is kept");
  restored.store.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
