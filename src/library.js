// Track identity, duplicate and quality rules shared by the SQLite store, the migration and the
// Telegram indexer. These are the exact rules the in-memory index used before the SQLite move.
import crypto from "node:crypto";
import { normalize, formatInfo } from "./util.js";

export const LOSSLESS_EXT = /\.(flac|wav|aiff?|alac)$/i;
export const KNOWN_AUDIO_FORMATS = ["flac", "aac", "wav", "mp3", "opus", "m4a", "ogg", "wma", "aif", "aiff"];
const KNOWN_FORMAT_SET = new Set(KNOWN_AUDIO_FORMATS);

// Keeps vowel signs (\p{M}), which normalize() drops: "कि" and "का" are different words.
const keyText = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

/*
 * THE DUPLICATE RULE. Two files are the same song when all three match:
 *   1. title  - ignoring case, punctuation, "(From ...)" and a trailing "- EnVy" uploader tag
 *   2. artist - the same names, in any order
 *   3. length - within LENGTH_SLACK seconds
 * Remix, Reprise, Live and similar stay in the title, so those versions are kept.
 * A file with no length or title only matches a file with the same name and size.
 * Copies are only compared within the same channel.
 */
export const LENGTH_SLACK = 2;
const cleanTitle = (s) => String(s || "")
  .replace(/[([]\s*from\b(?:[^()[\]]|\([^()]*\))*[)\]]/gi, " ")
  .replace(/\s*-\s*envy\s*$/i, "");
const cleanArtist = (s) => String(s || "").split(/[,;&/]/).map(keyText).filter(Boolean).sort();

export function songKey(r) {
  const title = keyText(cleanTitle(r.title));
  const parts = r.duration && title
    ? ["t", title, cleanArtist(r.artist)]
    : ["f", r.fileName || r.id, r.size];
  return crypto.createHash("md5").update(JSON.stringify(parts)).digest("base64");
}

export const sameLength = (a, b) => Math.abs((a.duration || 0) - (b.duration || 0)) <= LENGTH_SLACK;

/** Lossless beats lossy, then the bigger file wins. */
export const isLossless = (r) => LOSSLESS_EXT.test(r.fileName || "") || /flac|wav|aiff/.test(r.mime || "");
export const isBetter = (a, b) => {
  const la = isLossless(a);
  const lb = isLossless(b);
  return la !== lb ? la : (a.size || 0) > (b.size || 0);
};

/** Manager format bucket: a known extension or "other". */
export const managerFormat = (rec) => {
  const ext = String(formatInfo(rec.fileName, rec.mime).ext || "").toLowerCase();
  return KNOWN_FORMAT_SET.has(ext) ? ext : "other";
};

/** Accent- and case-insensitive sort key (approximates localeCompare with sensitivity "base"). */
export const sortKey = (s) => String(s ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** The manager's "Find duplicates" candidate key (title + artist + duration + exact size). */
export function dupKey(r) {
  const title = String(r.title || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const artist = String(r.artist || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!title || title === "untitled") return null;
  return [title, artist, Number(r.duration) || 0, Number(r.size) || 0].join("|");
}

/** Lowercased text the manager's library filter matches against (one field per segment). */
export function manageText(r) {
  return [r.title || "Untitled", r.artist || "", r.album || "", r.fileName || "", r.id, r.msgId, r.peerId]
    .map((v) => String(v ?? "").toLowerCase()).join("\u0001");
}

export const defaultHay = (r) => normalize(`${r.title || ""} ${r.artist || ""} ${String(r.fileName || "").replace(/\.[a-z0-9]+$/i, "")}`);
