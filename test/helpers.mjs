// Shared test helpers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Api } from "telegram";

export const tmpDir = (prefix = "teleflac-test-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** Writes a v1 index exactly like the pre-SQLite TelegramSource.saveCache() did. */
export function writeLegacyIndex(file, records, { maxId = {}, initialScanModes = {} } = {}) {
  const fd = fs.openSync(file, "w");
  try {
    let batch = [];
    let sep = "";
    const flush = () => {
      if (!batch.length) return;
      fs.writeFileSync(fd, sep + batch.join(","));
      sep = ",";
      batch = [];
    };
    fs.writeFileSync(fd, '{"records":[');
    let bytes = 0;
    for (const r of records) {
      batch.push(JSON.stringify(r));
      bytes += r.size || 0;
      if (batch.length === 1000) flush();
    }
    flush();
    fs.writeFileSync(fd, `],"maxId":${JSON.stringify(maxId)},"initialScanModes":${JSON.stringify(initialScanModes)},"totalBytes":${bytes}}`);
  } finally {
    fs.closeSync(fd);
  }
}

export const legacyRecord = (peerId, msgId, extra = {}) => ({
  id: `${peerId}_${msgId}`, peerId: String(peerId), msgId, date: 1_700_000_000 + msgId,
  title: `Track ${msgId}`, artist: "Test Artist", duration: 180 + (msgId % 7), fileName: `track-${msgId}.flac`,
  mime: "audio/flac", size: 1000 + msgId, hay: `track ${msgId} test artist track ${msgId}`, ...extra,
});

/** A Telegram message with an audio document, built from real GramJS attribute classes. */
export function audioMessage(id, { title = `Song ${id}`, performer = "Artist", duration = 200, fileName = `song-${id}.flac`, mime = "audio/flac", size = 10_000 + id, views = 0, date } = {}) {
  return {
    id,
    date: date ?? 1_700_000_000 + id,
    views,
    media: {
      document: {
        className: "Document", id: BigInt(9_000_000 + id), accessHash: BigInt(77), dcId: 4, mimeType: mime, size,
        attributes: [
          new Api.DocumentAttributeAudio({ duration, title, performer }),
          new Api.DocumentAttributeFilename({ fileName }),
        ],
      },
    },
  };
}

/** Minimal stand-in for the GramJS client: channel history, Saved Messages and file downloads. */
export class FakeTelegram {
  constructor() {
    this.connected = true;
    this.history = new Map(); // peerId -> messages
    this.calls = [];
    this.saved = []; // Saved Messages
    this.files = new Map(); // "location" -> Buffer, for stream tests
  }
  post(peerId, msg) {
    if (!this.history.has(peerId)) this.history.set(peerId, []);
    this.history.get(peerId).push(msg);
  }
  async connect() { this.connected = true; }
  async disconnect() { this.connected = false; }
  async checkAuthorization() { return true; }
  async getDialogs() { return []; }
  async getMessages(entity, opts = {}) {
    if (entity === "me") return this.saved.filter((m) => !opts.search || (m.message || "").startsWith(opts.search));
    const list = [...(this.history.get(String(entity.id)) || [])].sort((a, b) => b.id - a.id);
    if (opts.ids) return opts.ids.map((id) => list.find((m) => m.id === id));
    return list.slice(0, opts.limit || list.length);
  }
  async *iterMessages(entity, opts = {}) {
    this.calls.push({ peerId: String(entity.id), minId: opts.minId || 0, filter: opts.filter?.className });
    const music = opts.filter instanceof Api.InputMessagesFilterMusic;
    const list = [...(this.history.get(String(entity.id)) || [])].sort((a, b) => b.id - a.id);
    for (const m of list) {
      if (opts.minId && m.id <= opts.minId) continue;
      if (music && !m.media?.document?.attributes?.some((a) => a instanceof Api.DocumentAttributeAudio)) continue;
      yield m;
    }
  }
  nextSavedId() { return (this.saved.at(-1)?.id || 0) + 1; }
  async sendMessage(peer, { message }) { this.saved.push({ id: this.nextSavedId(), message }); }
  async sendFile(peer, { file, caption }) {
    const data = fs.readFileSync(file);
    this.saved.push({ id: this.nextSavedId(), message: caption, media: { document: { size: data.length } }, data });
  }
  async downloadMedia(msg, { outputFile }) { fs.writeFileSync(outputFile, msg.data); }
  async deleteMessages(peer, ids) { this.saved = this.saved.filter((m) => !ids.includes(m.id)); }
  // File download API used by TelegramSource.stream()
  async getSender() { return {}; }
  async invokeWithSender(req) {
    this.fileRequests = (this.fileRequests || 0) + 1;
    const offset = Number(req.offset.toString());
    const MIB = 1024 * 1024;
    (this.requestLog ||= []).push({ offset, limit: req.limit });
    // The real upload.getFile rules: Telegram answers LIMIT_INVALID / OFFSET_INVALID otherwise.
    if (req.limit % 4096 || MIB % req.limit) throw new Error("LIMIT_INVALID");
    if (offset % 4096 || Math.floor(offset / MIB) !== Math.floor((offset + req.limit - 1) / MIB)) throw new Error("OFFSET_INVALID");
    if (this.failAtOffset === offset) throw new Error("FILE_REFERENCE_EXPIRED");
    this.inflight = (this.inflight || 0) + 1;
    this.maxInflight = Math.max(this.maxInflight || 0, this.inflight);
    try {
      if (this.chunkDelayMs) await new Promise((r) => setTimeout(r, this.chunkDelayMs));
      const data = this.files.get(req.location);
      return { bytes: data.subarray(offset, offset + req.limit) };
    } finally {
      this.inflight--;
    }
  }
}
