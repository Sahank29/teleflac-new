// TeleFLAC as a LastWave addon. Requests are built exactly like LastWave-Native's AddonClient.kt:
//   GET {base}/manifest.json
//   GET {base}/search?q=..&quality=hi_res|lossless|high|low&atmos=none|auto      (no extra headers)
//   GET {base}/stream/{id}?quality=..&atmos=..   with X-LW-Intent + User-Agent LastWave-Player/1.0
// and every call must finish within LastWave's 5 s callTimeout.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createApp } from "../src/app.js";
import { TelegramSource } from "../src/telegram.js";
import { tmpDir, FakeTelegram, audioMessage } from "./helpers.mjs";

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const SECRET = "lastwave-secret-123456";
const CHANNEL = { id: "100", title: "Lossless Room", username: "lossless_room" };

async function setup({ flacMetadata = true, chunkDelayMs = 0 } = {}) {
  const dir = tmpDir();
  const tg = new FakeTelegram();
  const hires = Buffer.concat([fixture("hires-24-96-header.flac"), Buffer.alloc(300_000, 1)]);
  const cd = Buffer.concat([fixture("cd-16-44-header.flac"), Buffer.alloc(300_000, 2)]);
  tg.post("100", audioMessage(1, { title: "Get Lucky", performer: "Daft Punk", fileName: "get-lucky.flac", size: hires.length, duration: 369 }));
  tg.post("100", audioMessage(2, { title: "One More Time", performer: "Daft Punk", fileName: "one-more-time.flac", size: cd.length, duration: 320 }));
  tg.post("100", audioMessage(3, { title: "Around the World", performer: "Daft Punk", fileName: "atw.mp3", mime: "audio/mpeg", size: 9_000_000, duration: 429 }));
  tg.files.set("loc-1", hires);
  tg.files.set("loc-2", cd);
  tg.files.set("loc-3", Buffer.alloc(9_000_000, 3));
  tg.chunkDelayMs = chunkDelayMs;
  let telegramSearches = 0;
  const iter = tg.iterMessages.bind(tg);
  tg.iterMessages = async function* (entity, opts) { if (opts.search) telegramSearches++; yield* iter(entity, opts); };
  const src = new TelegramSource({ channels: ["@lossless_room"], dataDir: dir, client: tg, snapshotUpload: false, snapshotRestore: false, backupIntervalHours: 0, flacMetadata, metadataPerMinute: 60000 });
  src.trackPeer("@lossless_room", CHANNEL);
  src.ready = true;
  src.fileInfo = (msg) => ({ dcId: 2, location: `loc-${msg.id}` });
  await src.indexAll();
  await src.enriching; // background header job started by the scan
  const server = createApp(src, { secret: SECRET, mediaSecret: "m".repeat(32), publicUrl: "" }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/${SECRET}`;
  // LastWave's AddonClient, transcribed.
  const call = async (url, headers = {}) => {
    const t0 = Date.now();
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
    return { status: res.status, body: await res.json(), ms: Date.now() - t0 };
  };
  const lw = {
    manifest: () => call(`${base}/manifest.json`),
    search: (q, quality = "lossless", atmos = false) => call(`${base}/search?q=${encodeURIComponent(q)}&quality=${quality}&atmos=${atmos ? "auto" : "none"}`),
    stream: (id, quality, atmos = false) => call(`${base}/stream/${id}?quality=${quality}&atmos=${atmos ? "auto" : "none"}`,
      { "X-LW-Intent": "stream", "User-Agent": "LastWave-Player/1.0" }),
  };
  return { dir, tg, src, server, base, lw, telegramSearches: () => telegramSearches,
    close: async () => { await new Promise((r) => server.close(r)); await src.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

// LastWave's tier waterfall from LosslessMusicApi.resolveFromAddon (non-Atmos preferences).
const TIERS = { hi_res: ["hi_res", "lossless", "high"], lossless: ["lossless", "hi_res", "high"], high: ["high", "lossless", "hi_res"], atmos: ["atmos", "hi_res", "lossless", "high"] };
async function resolve(lw, id, preference) {
  for (const q of TIERS[preference]) {
    const r = await lw.stream(id, q, q === "atmos");
    if (r.status === 200) return { tier: q, ...r.body };
    assert.equal(r.status, 404, "tier misses must be 4xx: LastWave treats 5xx/429 as a dead backend");
  }
  return null;
}

test("LastWave: manifest, search fields and fast local-only misses", async () => {
  const t = await setup();
  try {
    const m = await t.lw.manifest();
    assert.equal(m.status, 200);
    assert.ok(m.body.name && m.body.version);
    assert.ok(m.body.resources.includes("search") && m.body.resources.includes("stream"));

    const hit = await t.lw.search("Get Lucky Daft Punk", "hi_res");
    const track = hit.body.tracks[0];
    assert.equal(track.id, "100_1");
    assert.equal(track.title, "Get Lucky");
    assert.equal(track.artist, "Daft Punk");
    assert.equal(track.duration, 369);
    assert.equal(track.bitDepth, 24);
    assert.equal(track.sampleRate, 96000);
    assert.equal(track.album, "With Cover");
    assert.equal(track.quality, "24-bit / 96 kHz");

    const before = t.telegramSearches();
    const miss = await t.lw.search("Some YouTube Song Nobody Uploaded", "hi_res");
    assert.deepEqual(miss.body.tracks, []);
    assert.equal(t.telegramSearches(), before, "LastWave misses never wait on Telegram's own search");
    assert.ok(miss.ms < 1000);
  } finally { await t.close(); }
});

test("LastWave quality tiers: badges match the real file", async () => {
  const t = await setup();
  try {
    const hires = await resolve(t.lw, "100_1", "hi_res");
    assert.equal(hires.tier, "hi_res");
    assert.equal(hires.bitDepth, 24);
    assert.equal(hires.sampleRate, 96000);
    assert.equal(hires.codec, "flac");
    assert.match(hires.quality, /24-bit \/ 96 kHz/);

    const cd = await resolve(t.lw, "100_2", "hi_res");
    assert.equal(cd.tier, "lossless", "a 16-bit FLAC answers the lossless tier, not hi_res");
    assert.equal(cd.bitDepth, 16);
    assert.equal(cd.sampleRate, 44100);

    const mp3 = await resolve(t.lw, "100_3", "hi_res");
    assert.equal(mp3.tier, "lossless", "LastWave accepts what lossless returns and labels it by codec");
    assert.equal(mp3.codec, "mp3");
    assert.equal((await resolve(t.lw, "100_3", "high")).tier, "high");

    assert.equal((await resolve(t.lw, "100_1", "high")).tier, "lossless", "a FLAC is never passed off as the 320 kbps tier");
    assert.equal((await resolve(t.lw, "100_1", "atmos")).tier, "hi_res", "no Atmos from Telegram files: falls through");

    const media = await fetch(hires.url, { headers: { Range: "bytes=0-3" } });
    assert.equal(media.status, 206);
    assert.equal(Buffer.from(await media.arrayBuffer()).toString("latin1"), "fLaC");
  } finally { await t.close(); }
});

test("LastWave hi_res on a not-yet-read FLAC reads its header on demand, within the 5 s budget", async () => {
  const t = await setup({ flacMetadata: true });
  try {
    t.src.store.db.exec("UPDATE tracks SET sample_rate = NULL, bit_depth = NULL, meta_checked_at = NULL");
    const r = await t.lw.stream("100_1", "hi_res");
    assert.equal(r.status, 200);
    assert.equal(r.body.bitDepth, 24);
    t.src.store.db.exec("UPDATE tracks SET sample_rate = NULL, bit_depth = NULL, meta_checked_at = NULL");
    t.tg.chunkDelayMs = 4000; // Telegram is slow right now
    const slow = await t.lw.stream("100_1", "hi_res");
    assert.equal(slow.status, 404, "gives up on hi_res in time; LastWave moves on to the lossless tier");
    assert.ok(slow.ms < 3500, `answered in ${slow.ms} ms`);
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(t.src.getRecord("100_1").bitDepth, 24, "the late header read is still stored for next time");
  } finally { await t.close(); }
});

test("BitChord requests are unchanged: Telegram fallback and no tier filtering", async () => {
  const t = await setup();
  try {
    await fetch(`${t.base}/search?q=${encodeURIComponent("nothing like this")}`).then((r) => r.json());
    assert.equal(t.telegramSearches(), 1, "BitChord misses still try Telegram's own search");
    const info = await fetch(`${t.base}/stream/100_1?quality=high`).then((r) => r.json());
    assert.ok(info.url, "no tier filtering without LastWave headers");
  } finally { await t.close(); }
});
