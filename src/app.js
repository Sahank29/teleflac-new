import express from "express";
import { mediaAllowed, parseRange, safeEqual, signedQuery, formatInfo, formatBytes } from "./util.js";

/**
 * source must implement:
 *   ready: boolean, size: number
 *   search(q): Promise<Record[]>
 *   get(id): Promise<Record|null>
 *   stream(id, start, end): AsyncIterable<Buffer>   (inclusive byte range)
 * Record: { id, title, artist, duration, fileName, mime, size }
 *
 * secret set   -> routes live under /<secret>/...            (private link)
 * secret empty -> routes are open at /manifest.json, /search, /stream/:id   (OPEN_ACCESS=1)
 */
export function createApp(source, { secret, mediaSecret, publicUrl, version = "1.0.0" }) {
  const app = express();
  app.set("trust proxy", true);
  app.disable("x-powered-by");

  const base = (req) =>
    (publicUrl || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
  const notFound = (res) => res.status(404).end();
  // After a Render cold start Telegram needs a few seconds. Wait for it (BitChord allows ~10 s per
  // source) rather than answering with an empty result that BitChord would cache for 10 minutes.
  const waitReady = async (res) => {
    if (source.ready || (await source.waitReady?.(8000))) return true;
    res.set("Retry-After", "10").status(503).json({ error: "starting" });
    return false;
  };

  app.get("/health", (_req, res) => res.json({ ok: true, ready: source.ready, indexed: source.size }));

  // ---- audio bytes (signed, short-lived; the player sends no BitChord headers) ----
  const media = async (req, res) => {
    const id = req.params.id;
    if (!(await waitReady(res))) return;
    if (!mediaAllowed(mediaSecret, id, req.query.exp, req.query.sig)) return notFound(res);
    const rec = await source.get(id).catch(() => null);
    if (!rec) return notFound(res);

    const range = parseRange(req.headers.range, rec.size);
    if (range === "invalid") {
      res.set("Content-Range", `bytes */${rec.size}`);
      return res.status(416).end();
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : rec.size - 1;
    res.status(range ? 206 : 200);
    res.set({
      "Content-Type": rec.mime || "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      "Cache-Control": "private, no-store",
    });
    if (range) res.set("Content-Range", `bytes ${start}-${end}/${rec.size}`);
    if (req.method === "HEAD") return res.end();

    let closed = false;
    res.on("close", () => (closed = true));
    try {
      for await (const chunk of source.stream(id, start, end)) {
        if (closed) break;
        if (!res.write(chunk)) await new Promise((r) => res.once("drain", r).once("close", r));
      }
    } catch (e) {
      console.error("stream error", id, e.message);
      if (!res.headersSent) return res.status(502).end();
    }
    res.end();
  };
  app.get("/media/:id", media);
  app.head("/media/:id", media);

  // ---- BitChord addon handlers ----
  const manifest = (_req, res) => {
    // BitChord has no library screen for addons, so the song count goes in the name.
    // Shown only once the first full index pass is done (a partial count would mislead).
    const ready = source.indexedOnce && source.size > 0;
    const total = ready && source.totalBytes > 0 ? ` · ${formatBytes(source.totalBytes)}` : "";
    const count = ready ? ` (${source.size.toLocaleString("en-US")} songs${total})` : "";
    res.set("Cache-Control", "no-store").json({
      id: "app.bitchord-telegram-addon",
      name: `Telegram Music${count}`,
      version,
      resources: ["search", "stream"],
      allowDownloads: 1,
      checkValidLossless: 0,
    });
  };

  const search = async (req, res) => {
    const q = String(req.query.q || "").slice(0, 200).trim();
    if (!q) return res.json({ tracks: [] });
    if (!(await waitReady(res))) return;
    try {
      const rows = await source.search(q);
      res.set("Cache-Control", "no-store").json({
        tracks: rows.map((r) => {
          const f = formatInfo(r.fileName, r.mime);
          return {
            id: r.id,
            title: r.title,
            artist: r.artist || undefined,
            duration: r.duration || undefined,
            format: f.ext,
            audioQuality: f.lossless ? "LOSSLESS" : "HIGH",
          };
        }),
      });
    } catch (e) {
      console.error("search error", e.message);
      res.status(502).json({ tracks: [], error: "telegram unavailable" });
    }
  };

  const streamInfo = async (req, res) => {
    if (!(await waitReady(res))) return;
    const rec = await source.get(req.params.id).catch(() => null);
    if (!rec) return notFound(res);
    const f = formatInfo(rec.fileName, rec.mime);
    const bitrate = rec.duration ? Math.round((rec.size * 8) / rec.duration) : undefined;
    const url = `${base(req)}/media/${encodeURIComponent(rec.id)}?${signedQuery(mediaSecret, rec.id)}`;
    res.set("Cache-Control", "no-store").json({
      url,
      format: f.ext,
      quality: `${f.ext.toUpperCase()}${bitrate ? ` · ${Math.round(bitrate / 1000)} kbps` : ""}`,
      codec: f.codec,
      container: f.container,
      manifest: "none",
      encrypted: false,
      bitrate,
    });
  };

  if (secret) {
    // Private mode: everything under the secret path segment.
    const guard = (req, res, next) => (safeEqual(req.params.secret, secret) ? next() : notFound(res));
    app.get("/:secret/manifest.json", guard, manifest);
    app.get("/:secret/search", guard, search);
    app.get("/:secret/stream/:id", guard, streamInfo);
  } else {
    // Open mode: plain links, no secret in the path.
    app.get("/manifest.json", manifest);
    app.get("/search", search);
    app.get("/stream/:id", streamInfo);
  }

  app.use((_req, res) => notFound(res));
  return app;
}
