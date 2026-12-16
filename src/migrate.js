// Import of the legacy JSON index (index-v1.json) into SQLite, and export of SQLite back into the same
// v1 JSON format (used for the Telegram Saved Messages snapshot, so old and new versions can restore
// each other's snapshots).
import fs from "node:fs";
import crypto from "node:crypto";
import { once } from "node:events";

export const LEGACY_FILE = "index-v1.json";
const STATE_KEY = "legacy_json_migration";
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Stream the records of a v1 index without materializing the whole document.
 * The v1 writer always put "records" first: {"records":[{...},{...}],"maxId":{...},...}.
 * onBatch(records) is awaited between chunks so a big file never blocks the event loop for long.
 * The first `skip` records are counted but not delivered (used to resume an interrupted import).
 * Resolves with the metadata that follows the records array (maxId, initialScanModes, totalBytes).
 */
export async function readLegacyIndex(file, { onBatch, batchSize = 1000, skip = 0 } = {}) {
  const marker = '{"records":[';
  let prefix = "";
  let inArray = false;
  let finished = false;
  let tail = "";
  let carry = ""; // text of a record that started in a previous chunk
  let inItem = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let seen = 0;
  let batch = [];

  for await (const chunk of fs.createReadStream(file, { encoding: "utf8", highWaterMark: 256 * 1024 })) {
    let i = 0;
    let itemStart = inItem ? 0 : -1;
    for (; i < chunk.length; i++) {
      const ch = chunk[i];
      if (!inArray) {
        prefix += ch;
        if (!marker.startsWith(prefix)) throw new Error("Unsupported or invalid legacy index format");
        if (prefix === marker) inArray = true;
        continue;
      }
      if (finished) { tail += chunk.slice(i); break; }
      if (!inItem) {
        if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || ch === ",") continue;
        if (ch === "]") { finished = true; continue; }
        if (ch !== "{") throw new Error("Invalid legacy index record");
        inItem = true; depth = 1; inString = false; escaped = false; itemStart = i;
        continue;
      }
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
      if (depth === 0) {
        const text = carry + chunk.slice(itemStart, i + 1);
        carry = "";
        inItem = false;
        itemStart = -1;
        if (seen++ >= skip) batch.push(JSON.parse(text));
        if (batch.length >= batchSize && onBatch) { await onBatch(batch); batch = []; }
      }
    }
    if (inItem) carry += chunk.slice(itemStart);
    await yieldToLoop();
  }
  if (!inArray || !finished || inItem) throw new Error("Truncated legacy index");
  if (batch.length && onBatch) await onBatch(batch);
  const meta = JSON.parse('{"records":[]' + tail);
  return { maxId: meta.maxId || {}, initialScanModes: meta.initialScanModes || {}, totalBytes: meta.totalBytes, records: seen };
}

export async function fileSignature(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return { hash: hash.digest("hex"), size: fs.statSync(file).size };
}

const validRecord = (r) => r && typeof r === "object" && r.id != null && r.peerId != null && String(r.id).length > 0;

/**
 * Import a v1 JSON index into the store. Safe to run repeatedly:
 *  - batches commit together with a progress checkpoint, so an interrupted import resumes where it stopped;
 *  - records go through the duplicate rule, so re-importing the same file adds nothing;
 *  - channel checkpoints are written only after every record is verified to be represented;
 *  - the JSON file is never modified or deleted here (the caller may rename it afterwards).
 * Returns { skipped, total, present, merged, invalid, resumedFrom }.
 */
export async function migrateLegacyJson(store, file, { batchSize = 250, log = () => {}, failAfterBatches = 0 } = {}) {
  const sig = await fileSignature(file);
  const prior = store.getMeta(STATE_KEY);
  if (prior?.signature === sig.hash && prior.state === "completed") return { skipped: true, reason: "already migrated", ...prior.result };
  const resumedFrom = prior?.signature === sig.hash && prior.state === "in_progress" ? Number(prior.processed) || 0 : 0;
  const base = { signature: sig.hash, bytes: sig.size, file, startedAt: prior?.startedAt || new Date().toISOString() };
  store.setMeta(STATE_KEY, { ...base, state: "in_progress", processed: resumedFrom });
  log("legacy_migration_started", { bytes: sig.size, resumeFrom: resumedFrom || undefined });

  let processed = resumedFrom;
  let invalid = 0;
  let batches = 0;
  const commit = store.db.transaction((recs, next) => {
    store.addRecords(recs, true);
    store.setMeta(STATE_KEY, { ...base, state: "in_progress", processed: next });
  });
  const meta = await readLegacyIndex(file, {
    batchSize,
    skip: resumedFrom,
    onBatch: async (recs) => {
      const valid = recs.filter(validRecord);
      invalid += recs.length - valid.length;
      const next = processed + recs.length;
      commit(valid, next);
      processed = next;
      batches++;
      if (processed % 10000 < batchSize) log("legacy_migration_progress", { processed });
      if (failAfterBatches && batches >= failAfterBatches) throw new Error("simulated interruption");
      await yieldToLoop();
    },
  });

  // Verification: every legacy record must be in the index, or be represented by the copy that the
  // duplicate rule kept in its place (same song key, same channel).
  let total = 0, present = 0, merged = 0, missing = 0;
  await readLegacyIndex(file, {
    batchSize,
    onBatch: async (recs) => {
      for (const r of recs) {
        if (!validRecord(r)) continue;
        total++;
        if (store.has(r.id)) present++;
        else if (store.represents(r)) merged++;
        else missing++;
      }
      await yieldToLoop();
    },
  });
  if (missing > 0) {
    store.setMeta(STATE_KEY, { ...base, state: "verification_failed", processed, missing });
    throw new Error(`Legacy index verification failed: ${missing} record(s) were not imported`);
  }
  const result = { total, present, merged, invalid, records: meta.records };
  store.db.transaction(() => {
    for (const [peerId, maxId] of Object.entries(meta.maxId || {})) store.setCheckpoint(peerId, maxId);
    for (const [peerId, mode] of Object.entries(meta.initialScanModes || {})) {
      const ch = store.getChannel(peerId);
      if (["all", "popular"].includes(mode) && !(ch?.last_message_id > 0) && !ch?.initial_scan_mode) store.setInitialScanMode(peerId, mode);
    }
    store.setMeta(STATE_KEY, { ...base, state: "completed", processed, completedAt: new Date().toISOString(), result });
  })();
  log("legacy_migration_completed", { ...result, resumedFrom: resumedFrom || undefined });
  return { skipped: false, resumedFrom, ...result };
}

/** Rename a migrated JSON file out of the way (never deleted). Returns the new path. */
export function archiveLegacyFile(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = `${file}.migrated-${stamp}`;
  fs.renameSync(file, dest);
  return dest;
}

// Fields of the original v1 record format. New-only columns are left out so old versions read it unchanged.
const V1_FIELDS = ["id", "peerId", "msgId", "date", "title", "artist", "duration", "fileName", "mime", "size", "hay", "album", "views", "likes"];

/** Write every record in the store as a v1 JSON index (streamed in pages). */
export async function exportLegacyJson(store, file) {
  const out = fs.createWriteStream(file, { encoding: "utf8" });
  const write = async (s) => { if (!out.write(s)) await once(out, "drain"); };
  let bytes = 0, count = 0, after = 0;
  try {
    await write('{"records":[');
    for (;;) {
      const { rows, lastRid } = store.pageAfter(after, 1000);
      if (!rows.length) break;
      after = lastRid;
      const parts = rows.map((r) => {
        const o = {};
        for (const k of V1_FIELDS) if (r[k] !== undefined) o[k] = r[k];
        bytes += Number(r.size) || 0;
        return JSON.stringify(o);
      });
      await write((count ? "," : "") + parts.join(","));
      count += rows.length;
      await yieldToLoop();
    }
    await write(`],"maxId":${JSON.stringify(store.checkpoints())},"initialScanModes":${JSON.stringify(store.initialScanModes())},"totalBytes":${bytes}}`);
    out.end();
    await once(out, "finish");
  } catch (e) {
    out.destroy();
    throw e;
  }
  return { records: count, totalBytes: bytes };
}
