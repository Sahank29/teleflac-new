// Minimal FLAC header reader: STREAMINFO (sample rate, bit depth, channels, length) and Vorbis comments
// (album, track number). Works on the first bytes of a file only; nothing is stored locally.

export const FLAC_HEADER_BYTES = 64 * 1024; // one Telegram request (divides 1 MiB) covers the usual header

/** Size of a leading ID3v2 tag (some FLAC files have one), else 0. */
function id3Size(buf) {
  if (buf.length < 10 || buf.toString("latin1", 0, 3) !== "ID3") return 0;
  const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
  return 10 + size + (buf[5] & 0x10 ? 10 : 0); // footer flag
}

function vorbisComments(data) {
  const out = {};
  let p = 0;
  const u32 = () => { const v = data.readUInt32LE(p); p += 4; return v; };
  if (data.length < 8) return out;
  const vendorLength = u32();
  p += vendorLength;
  if (p + 4 > data.length) return out;
  const count = u32();
  for (let i = 0; i < count && p + 4 <= data.length; i++) {
    const len = u32();
    if (p + len > data.length) break;
    const entry = data.toString("utf8", p, p + len);
    p += len;
    const eq = entry.indexOf("=");
    if (eq > 0) {
      const key = entry.slice(0, eq).toUpperCase();
      if (!(key in out)) out[key] = entry.slice(eq + 1).trim();
    }
  }
  return out;
}

/**
 * Parse the start of a FLAC file. Returns null if it is not FLAC (or STREAMINFO is missing).
 * Blocks that extend past the buffer are ignored, so a partial header still yields STREAMINFO.
 */
export function parseFlacHeader(buf) {
  if (!buf || buf.length < 42) return null;
  let p = id3Size(buf);
  if (buf.toString("latin1", p, p + 4) !== "fLaC") return null;
  p += 4;
  const info = {};
  let haveStreamInfo = false;
  for (let guard = 0; guard < 64 && p + 4 <= buf.length; guard++) {
    const header = buf[p];
    const last = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length = buf.readUIntBE(p + 1, 3);
    const start = p + 4;
    const end = start + length;
    if (type === 0 && end <= buf.length && length >= 18) {
      const d = buf.subarray(start, end);
      info.sampleRate = (d[10] << 12) | (d[11] << 4) | (d[12] >> 4);
      info.channels = ((d[12] >> 1) & 0x07) + 1;
      info.bitDepth = (((d[12] & 0x01) << 4) | (d[13] >> 4)) + 1;
      info.totalSamples = (d[13] & 0x0f) * 2 ** 32 + d.readUInt32BE(14);
      if (info.sampleRate) info.durationSeconds = info.totalSamples / info.sampleRate;
      haveStreamInfo = info.sampleRate > 0;
    } else if (type === 4 && end <= buf.length) {
      const tags = vorbisComments(buf.subarray(start, end));
      if (tags.ALBUM) info.album = tags.ALBUM.slice(0, 300);
      const track = parseInt(tags.TRACKNUMBER, 10);
      if (track > 0) info.trackNumber = track;
    }
    if (last || end > buf.length) break;
    p = end;
  }
  return haveStreamInfo ? info : null;
}

/** "24-bit / 96 kHz" style label. */
export function qualityLabel({ bitDepth, sampleRate } = {}) {
  if (!bitDepth || !sampleRate) return "";
  const khz = sampleRate % 1000 === 0 ? sampleRate / 1000 : (sampleRate / 1000).toFixed(1);
  return `${bitDepth}-bit / ${khz} kHz`;
}
