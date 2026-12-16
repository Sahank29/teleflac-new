// The pre-SQLite in-memory index, copied from the previous src/telegram.js, used as a reference model:
// tests feed the same operations to it and to the SQLite store and require identical results.
import { tokens, normalize } from "../src/util.js";
import { songKey, sameLength, isBetter } from "../src/library.js";

export class ReferenceIndex {
  constructor() {
    this.records = new Map();
    this.songs = new Map();
  }

  addRecord(rec, replace = true) {
    const old = this.records.get(rec.id);
    if (old && !replace) return false;
    const copies = this.copiesOf(rec).filter((c) => c.id !== rec.id);
    if (copies.some((c) => !isBetter(rec, c))) return false;
    for (const c of copies) this.removeRecord(c.id);
    if (old) this.removeRecord(old.id);
    const key = songKey(rec);
    this.records.set(rec.id, rec);
    this.songs.set(key, [...(this.songs.get(key) || []), rec.id]);
    return !old && !copies.length;
  }

  removeRecord(id) {
    const rec = this.records.get(id);
    if (!rec) return;
    this.records.delete(id);
    const key = songKey(rec);
    const rest = (this.songs.get(key) || []).filter((i) => i !== id);
    if (rest.length) this.songs.set(key, rest);
    else this.songs.delete(key);
  }

  copiesOf(rec) {
    return (this.songs.get(songKey(rec)) || []).map((id) => this.records.get(id)).filter((c) => c && String(c.peerId) === String(rec.peerId) && sameLength(c, rec));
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
}

/** Original streaming reader of the v1 cache (previous src/telegram.js), to prove exports stay readable. */
export async function originalForEachCachedRecord(file, onRecord) {
  const fs = await import("node:fs");
  const marker = '{"records":[';
  let prefix = "", inArray = false, item = "", objectDepth = 0, arrayDepth = 0, inString = false, escaped = false, tail = "", finished = false;
  for await (const chunk of fs.createReadStream(file, { encoding: "utf8" })) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (!inArray) { prefix += ch; if (!marker.startsWith(prefix)) throw new Error("Unsupported or invalid index cache format"); if (prefix === marker) inArray = true; continue; }
      if (finished) { tail += ch; continue; }
      if (!item) {
        if (/\s/.test(ch) || ch === ",") continue;
        if (ch === "]") { finished = true; continue; }
        if (ch !== "{") throw new Error("Invalid index cache record");
        item = ch; objectDepth = 1; arrayDepth = 0; inString = false; escaped = false; continue;
      }
      item += ch;
      if (inString) { if (escaped) escaped = false; else if (ch === "\\") escaped = true; else if (ch === '"') inString = false; continue; }
      if (ch === '"') inString = true;
      else if (ch === "{") objectDepth++;
      else if (ch === "}") objectDepth--;
      else if (ch === "[") arrayDepth++;
      else if (ch === "]") arrayDepth--;
      if (objectDepth === 0 && arrayDepth === 0) { onRecord(JSON.parse(item)); item = ""; }
    }
  }
  if (!inArray || !finished || item) throw new Error("Truncated index cache");
  return JSON.parse('{"records":[]' + tail);
}

/** Deterministic pseudo-random generator for reproducible fixtures. */
export function rng(seed = 42) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const WORDS = ["midnight", "signal", "love", "naïve", "café", "rain", "दिल", "ना", "kya", "11", "pm", "remix", "live", "the", "a", "blue", "moon", "reprise", "ok", "x"];
const ARTISTS = ["Example Artist", "Aurora & Band", "Band, Aurora", "Arijit Singh", "Daft Punk", "", "DJ X / MC Y"];

/** Random records with realistic duplicates (same song in other formats/sizes/lengths). */
export function randomRecords(n, { seed = 7, peers = ["1", "2"] } = {}) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const out = [];
  for (let i = 1; i <= n; i++) {
    const words = Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(WORDS));
    if (r() < 0.1) words.push("(From \"Some Film\")");
    const title = r() < 0.03 ? "" : words.join(" ");
    const artist = pick(ARTISTS);
    const ext = pick(["flac", "mp3", "m4a", "wav", "ogg", "xyz"]);
    const fileName = r() < 0.05 ? "" : `${String(i).padStart(2, "0")} - ${artist} - ${title}.${ext}`;
    const duration = r() < 0.05 ? 0 : 150 + Math.floor(r() * 6);
    const peerId = pick(peers);
    out.push({
      id: `${peerId}_${i}`, peerId, msgId: i, date: 1_700_000_000 + Math.floor(r() * 1e6),
      title, artist, duration, fileName, mime: ext === "flac" ? "audio/flac" : ext === "mp3" ? "audio/mpeg" : "application/octet-stream",
      size: 1000 + Math.floor(r() * 5000),
      hay: normalize(`${title} ${artist} ${fileName.replace(/\.[a-z0-9]+$/i, "")}`),
    });
  }
  return out;
}
