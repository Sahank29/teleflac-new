import crypto from "node:crypto";

/** Lowercase, strip accents/punctuation so "Naïve" matches "naive". */
export function normalize(s) {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function tokens(s) {
  return normalize(s).split(" ").filter(Boolean);
}

export function sign(secret, id, exp) {
  return crypto.createHmac("sha256", secret).update(`${id}.${exp}`).digest("base64url");
}

export function signedQuery(secret, id, ttlSeconds = 1800) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `exp=${exp}&sig=${sign(secret, id, exp)}`;
}

export function mediaAllowed(secret, id, exp, sig) {
  if (!/^\d+$/.test(String(exp)) || Number(exp) < Date.now() / 1000) return false;
  const want = crypto.createHmac("sha256", secret).update(`${id}.${exp}`).digest();
  const got = Buffer.from(String(sig ?? ""), "base64url");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

export function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Parse a single HTTP Range header. Returns {start,end}, null (no range) or "invalid". */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === "" && m[2] === "")) return "invalid";
  let start, end;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

const EXT_INFO = {
  flac: { codec: "flac", container: "flac", lossless: true },
  wav: { container: "wav", lossless: true },
  aif: { container: "aiff", lossless: true },
  aiff: { container: "aiff", lossless: true },
  mp3: { codec: "mp3", container: "mp3" },
  m4a: { container: "mp4" }, // AAC or ALAC: left undeclared so BitChord detects it
  aac: { codec: "aac", container: "aac" },
  ogg: { container: "ogg" },
  opus: { codec: "opus", container: "ogg" },
  wma: { container: "asf" },
};

export function formatInfo(fileName, mime) {
  let ext = (/\.([a-z0-9]{2,5})$/i.exec(fileName || "")?.[1] || "").toLowerCase();
  if (!ext && mime) {
    if (/flac/.test(mime)) ext = "flac";
    else if (/mpeg|mp3/.test(mime)) ext = "mp3";
    else if (/wav/.test(mime)) ext = "wav";
    else if (/mp4|m4a|aac/.test(mime)) ext = "m4a";
    else if (/ogg/.test(mime)) ext = "ogg";
  }
  return { ext: ext || "audio", ...(EXT_INFO[ext] || {}) };
}

/** "03 - Artist - Title.flac" -> {artist, title} */
export function parseFileName(fileName) {
  const base = String(fileName || "").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/_/g, " ").trim();
  const noNum = base.replace(/^\(?\d{1,3}\)?[\s.\-]+/, "");
  const idx = noNum.indexOf(" - ");
  if (idx > 0) return { artist: noNum.slice(0, idx).trim(), title: noNum.slice(idx + 3).trim() };
  return { artist: "", title: noNum || base };
}


/** Format a byte count using binary units. */
export function formatBytes(n) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i >= 3 ? 1 : 0)} ${units[i]}`;
}
