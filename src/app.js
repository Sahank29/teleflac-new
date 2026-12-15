import express from "express";
import { mediaAllowed, parseRange, safeEqual, signedQuery, formatInfo, formatBytes } from "./util.js";

const KNOWN_AUDIO_FORMATS = new Set(["flac","aac","wav","mp3","opus","m4a","ogg","wma","aif","aiff"]);
const managerFormat = (rec) => {
  const ext = String(formatInfo(rec.fileName, rec.mime).ext || "").toLowerCase();
  return KNOWN_AUDIO_FORMATS.has(ext) ? ext : "other";
};
 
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
  const traffic = { startedAt: Date.now(), streamRequests: 0, completedStreams: 0, interruptedStreams: 0, bytesServed: 0, searchRequests: 0, uniqueTrackIds: new Set(), recent: [] };
  const recordActivity = (type, details = {}) => {
    traffic.recent.unshift({ type, at: new Date().toISOString(), ...details });
    if (traffic.recent.length > 20) traffic.recent.length = 20;
  };
  app.use(express.json({ limit: "1mb" }));
  const EVENT_LABELS = {
    search_started: "Search Started",
    search_found: "Search Found",
    search_not_found: "Search Not Found",
    search_error: "Search Failed",
    service_not_ready: "Service Not Ready",
    playback_started: "Streaming",
    playback_completed: "Stream Completed",
    playback_interrupted: "Stream Interrupted",
    playback_rejected: "Stream Rejected",
    playback_not_found: "Track Not Found",
    playback_head_checked: "Stream Probe",
    playback_error: "Stream Failed",
    stream_info_requested: "Stream Ready",
    stream_info_not_found: "Stream Track Missing",
    channel_management_started: "Channel Management Started",
    channel_management_result: "Channel Manager",
    track_lookup_failed: "Track Lookup Failed",
    request_failed: "Request Failed",
    channel_add_failed: "Channel Add Failed",
  };
  const log = (event, details = {}, error = false) => {
    const label = EVENT_LABELS[event] || event.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
    const track = [details.title, details.artist].filter(Boolean).join(" — ");
    const parts = [];
    if (track) parts.push(track);
    if (details.query) parts.push(`query "${details.query}"`);
    if (details.count !== undefined) parts.push(`${Number(details.count).toLocaleString()} tracks`);
    if (details.size !== undefined) parts.push(formatBytes(details.size));
    if (details.bytesSent !== undefined) parts.push(`sent ${formatBytes(details.bytesSent)}`);
    if (details.expectedBytes !== undefined) parts.push(`expected ${formatBytes(details.expectedBytes)}`);
    if (details.range) parts.push(`range ${details.range}`);
    if (details.method && details.method !== "GET") parts.push(details.method);
    if (details.reason) parts.push(String(details.reason));
    if (details.status !== undefined) parts.push(`HTTP ${details.status}`);
    if (details.added !== undefined) parts.push(details.added ? "added" : "already configured");
    if (details.ref) parts.push(String(details.ref));
    if (details.format) parts.push(String(details.format).toUpperCase());
    if (details.quality) parts.push(String(details.quality));
    if (details.error) parts.push(String(details.error));
    const line = `[${label}]${parts.length ? " · " + parts.join(" · ") : ""}`;
    (error ? console.error : console.log)(line);
    if (["search_found","search_not_found","playback_started","playback_completed","playback_interrupted","playback_error"].includes(event)) recordActivity(event, { title: details.title, artist: details.artist, query: details.query, bytes: details.bytesSent, status: details.status });
    if (event === "search_found") {
      for (const [i, item] of (details.tracks || []).entries()) {
        console.log(`  ${String(i + 1).padStart(2, " ")}. ${item.title || "Unknown title"} — ${item.artist || "Unknown artist"} · ${formatBytes(item.size || 0)}`);
      }
      if ((details.count || 0) > (details.tracks || []).length) {
        console.log(`  …and ${(details.count - details.tracks.length).toLocaleString()} more result(s)`);
      }
    }
  };
 
  const base = (req) =>
    (publicUrl || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
  const notFound = (res) => res.status(404).end();
  // After a Render cold start Telegram needs a few seconds. Wait for it (BitChord allows ~10 s per
  // source) rather than answering with an empty result that BitChord would cache for 10 minutes.
  const waitReady = async (res) => {
    if (source.ready || (await source.waitReady?.(8000))) return true;
    log("service_not_ready", { reason: "Telegram is still connecting" });
    res.set("Retry-After", "10").status(503).json({ error: "starting" });
    return false;
  };
 
  app.get("/", (_req, res) => res.set("Cache-Control", "no-store").type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TeleFLAC</title><style>:root{color-scheme:dark;font:15px system-ui;background:#090d14;color:#e8eef8}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}.panel{width:min(560px,100%);background:#121a27;border:1px solid #29384d;border-radius:20px;padding:28px;box-shadow:0 20px 70px #0008}h1{font-size:27px;margin:0 0 5px}.muted{color:#9cabc0;margin:0 0 24px}.status{display:flex;align-items:center;gap:10px;padding:14px;background:#0b121e;border:1px solid #29384d;border-radius:12px;margin:18px 0}.dot{width:10px;height:10px;border-radius:50%;background:#e5a93d}.dot.ok{background:#45ce91}.stats{display:grid;grid-template-columns:1fr 1fr;gap:10px}.stat{padding:14px;background:#0b121e;border-radius:12px}.value{font-size:22px;font-weight:700}.label{font-size:12px;color:#9cabc0}.scan{margin-top:14px;padding:14px;background:#0b121e;border:1px solid #29384d;border-radius:12px}.scanhead{display:flex;justify-content:space-between;gap:12px;align-items:center}.scantrack{height:9px;background:#263449;border-radius:99px;overflow:hidden;margin-top:11px}.scanbar{height:100%;width:0;background:#60a5fa;transition:width .35s}.scanmeta{font-size:12px;color:#9cabc0;margin-top:8px}.links{display:flex;gap:12px;flex-wrap:wrap;margin:18px 0 24px}a{color:#a9c9ff}form{border-top:1px solid #29384d;padding-top:20px}label{display:block;margin-bottom:9px;font-weight:600}input{width:100%;padding:13px;background:#0b121e;border:1px solid #394a63;border-radius:10px;color:white;font:inherit}button{margin-top:10px;padding:12px 17px;border:0;border-radius:10px;background:#dbeafe;color:#111827;font-weight:700;cursor:pointer}small{display:block;color:#9cabc0;margin-top:10px}
/* TeleFLAC visual refresh: clean, editorial, product-led design inspired by Apple's restraint. */
:root{color-scheme:light;font:15px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text",Inter,system-ui,sans-serif;background:#f5f5f7;color:#1d1d1f;--line:#e5e5ea;--muted:#6e6e73;--blue:#06c;--green:#248a50}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:#f5f5f7;color:#1d1d1f;-webkit-font-smoothing:antialiased}
.wrap{max-width:1320px;margin:auto;padding:26px 30px 64px}
button,input,select{font:inherit}
button{cursor:pointer;border:1px solid #d2d2d7;background:#fff;color:#1d1d1f;border-radius:999px;padding:10px 17px;font-weight:600;letter-spacing:-.01em;transition:background .18s,border-color .18s,transform .18s,box-shadow .18s}
button:hover{border-color:#a1a1a6;background:#f5f5f7;box-shadow:0 2px 8px #0000000b}
button:active{transform:scale(.985)}
button:disabled{opacity:.45;cursor:wait;box-shadow:none}
.primary{background:#0071e3;color:#fff;border-color:#0071e3}
.primary:hover{background:#0077ed;border-color:#0077ed}
.danger{background:#fff1f0;border-color:#ffd5d2;color:#c9342b}
.quiet{background:transparent;border-color:transparent;color:#06c}
.top,.hero,.sectionhead,.split{display:flex;justify-content:space-between;align-items:center;gap:16px}
.top{margin-bottom:32px;padding:4px 0 18px;border-bottom:1px solid #dcdce1}
.brand{display:flex;align-items:center;gap:14px}
.logo{width:42px;height:42px;border-radius:14px;background:#1d1d1f;display:grid;place-items:center;color:#fff;font-size:24px;font-weight:700;box-shadow:0 5px 16px #00000016}
.eyebrow{font-size:10px;letter-spacing:.17em;color:#6e6e73;font-weight:750}
.brand h1{font-size:22px;line-height:1.15;letter-spacing:-.045em;margin:2px 0;color:#1d1d1f}
.sub{color:#6e6e73;font-size:13px;margin:4px 0}
.pill{display:inline-flex;align-items:center;gap:8px;border:1px solid #e1e1e6;background:#fff;border-radius:99px;padding:7px 12px;color:#424245;font-size:12px}
.dot{width:7px;height:7px;border-radius:50%;background:#a1a1a6}.dot.ok{background:#30a46c}.dot.bad{background:#e5484d}
.hero{padding:54px 52px;border:1px solid #e5e5ea;border-radius:28px;background:linear-gradient(135deg,#fff 0%,#f1f5fb 55%,#e8f0fb 100%);margin-bottom:28px;min-height:210px;box-shadow:0 12px 40px #00000008}
.hero h2{margin:0;font-size:clamp(30px,4.4vw,52px);line-height:1.04;letter-spacing:-.055em;font-weight:700;color:#1d1d1f}
.hero p{margin:12px 0 0;color:#6e6e73;font-size:16px;max-width:520px}
.actions{display:flex;gap:9px;flex-wrap:wrap;align-items:center}
.tabs{display:flex;gap:7px;border:1px solid #e5e5ea;border-radius:999px;background:#fff;padding:5px;overflow:auto;margin:22px 0 26px;position:sticky;top:10px;z-index:5;box-shadow:0 4px 18px #00000008}
.tab{border:0;border-radius:999px;background:transparent;color:#6e6e73;padding:9px 17px;white-space:nowrap}
.tab:hover{background:#f5f5f7;box-shadow:none}
.tab.active{color:#fff;background:#1d1d1f;border:0;box-shadow:none}
.view{display:none}.view.active{display:block}
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}
.card{min-width:0;background:#fff;border:1px solid #e5e5ea;border-radius:20px;padding:21px;box-shadow:0 3px 14px #00000005}
.kicker{font-size:12px;color:#6e6e73;display:flex;justify-content:space-between;gap:8px;font-weight:550}
.metric{font-size:clamp(27px,3vw,36px);font-weight:700;letter-spacing:-.055em;margin:12px 0 0;overflow-wrap:anywhere;color:#1d1d1f}
.hint{font-size:12px;color:#86868b;margin-top:5px}
.icon{width:30px;height:30px;border-radius:50%;background:#f5f5f7;color:#424245;display:grid;place-items:center}
.section{margin-top:18px}
.scan{padding:24px}
.track{height:7px;background:#e8e8ed;border-radius:99px;overflow:hidden;margin:14px 0}
.bar{height:100%;width:0;background:linear-gradient(90deg,#0071e3,#63a8ff);border-radius:99px;transition:width .35s}
.scanmeta{font-size:12px;color:#6e6e73;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
.cols{display:grid;grid-template-columns:1.2fr .8fr;gap:14px}
.event{padding:12px 0;border-bottom:1px solid #ededf0;font-size:13px;color:#424245;overflow-wrap:anywhere}
.event:last-child{border:0}
.time{font-size:11px;color:#86868b;margin-top:3px}
.activity{max-height:270px;overflow:auto}
.row{display:flex;justify-content:space-between;gap:10px;padding:12px 0;border-bottom:1px solid #ededf0;font-size:13px;color:#424245}
.row:last-child{border:0}
.toolbar{display:flex;gap:9px;flex-wrap:wrap}
.input{width:100%;padding:12px 14px;background:#fff;border:1px solid #d2d2d7;border-radius:12px;color:#1d1d1f;outline:none;transition:border-color .15s,box-shadow .15s}
.input:focus{border-color:#0071e3;box-shadow:0 0 0 4px #0071e31a}
.search{flex:1;min-width:190px}
.formcard{max-width:760px}
.label{display:block;color:#424245;font-size:12px;font-weight:650;margin:14px 0 7px}
.choice{display:flex;gap:12px;padding:13px;border:1px solid #e5e5ea;border-radius:14px;margin-top:9px;background:#fff}
.choice input{accent-color:#0071e3}
.choice small{display:block;color:#6e6e73;font-size:12px;margin-top:2px}
.status{min-height:22px;color:#06c;font-size:12px;margin:10px 0}
.channels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.channel{background:#fff;border:1px solid #e5e5ea;border-radius:18px;padding:18px;min-width:0;box-shadow:0 3px 14px #00000005}
.channelname{font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere;color:#1d1d1f}
.ref{font-size:11px;color:#86868b;overflow-wrap:anywhere}
.channelstats{display:flex;gap:24px;margin:15px 0}
.channelstats strong{display:block;font-size:20px;letter-spacing:-.04em;color:#1d1d1f}
.channelstats span{font-size:10px;color:#86868b}
.note{background:#f0f6ff;border:1px solid #dceaff;border-radius:14px;padding:14px;color:#4b627f;font-size:12px;margin-top:15px}
.empty{grid-column:1/-1;text-align:center;border:1px dashed #d2d2d7;border-radius:18px;padding:34px;color:#86868b;background:#fff}
.budget{max-width:170px}
#songRows table{border-collapse:separate;border-spacing:0;width:100%;background:#fff;border:1px solid #e5e5ea;border-radius:15px;overflow:hidden}
#songRows table tr:hover{background:#f5f8fc}
#songRows th{white-space:nowrap;background:#f5f5f7;color:#6e6e73;font-size:11px;font-weight:650}
#songRows td{vertical-align:top;color:#424245;font-size:12px}
.footer{text-align:center;color:#86868b;font-size:11px;margin-top:34px}
.sectionhead strong{letter-spacing:-.02em}
#songDetails,#duplicateResults{background:#fff;border:1px solid #e5e5ea;border-radius:18px}
@media(max-width:900px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.cols{grid-template-columns:1fr}.hero{padding:38px 30px}}
@media(max-width:600px){.wrap{padding:16px 13px 42px}.top,.hero{align-items:flex-start;flex-direction:column}.top{gap:13px;margin-bottom:20px}.hero{padding:30px 23px;border-radius:22px;gap:22px}.hero .actions{width:100%}.hero button{flex:1}.channels{grid-template-columns:1fr}.metric{font-size:25px}.tabs{top:5px}.tab{padding:9px 13px}.sectionhead{align-items:flex-start;flex-wrap:wrap}.grid{gap:10px}.card{padding:16px;border-radius:16px}}
@media(prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}}
</style></head><body><main class="panel"><h1>TeleFLAC</h1><p class="muted">Your Telegram-powered BitChord music source</p><div class="status"><span id="dot" class="dot"></span><span id="state">Checking service…</span></div><div class="stats"><div class="stat"><div id="songs" class="value">—</div><div class="label">Indexed songs</div></div><div class="stat"><div id="channels" class="value">—</div><div class="label">Configured channels</div></div></div><section class="scan"><div class="scanhead"><strong>Index scan progress</strong><strong id="scanpercent">—</strong></div><div class="scantrack"><div id="scanbar" class="scanbar"></div></div><div id="scanmeta" class="scanmeta">Waiting for scan status…</div></section><div class="links"><a href="/health">Health JSON</a></div><form id="manager"><label for="secret">Open channel manager</label><input id="secret" type="password" autocomplete="off" placeholder="Enter your current addon secret" required><button type="submit">Open manager</button><small>Your secret is used only to open the protected manager. Never share it in chat.</small></form></main><script>async function refresh(){try{const r=await fetch("/health",{cache:"no-store"});if(!r.ok)throw Error("HTTP "+r.status);const j=await r.json();document.querySelector("#dot").className="dot"+(j.ready?" ok":"");document.querySelector("#state").textContent=j.ready?"Service online · Telegram ready":"Service online · Telegram is starting";document.querySelector("#songs").textContent=Number(j.indexed||0).toLocaleString();document.querySelector("#channels").textContent=j.channels??"—";const scan=j.scan||{};const pct=Math.max(0,Math.min(100,Number(scan.percent)||0));document.querySelector("#scanpercent").textContent=scan.active?pct+"%":(scan.percent===100?"100%":"—");document.querySelector("#scanbar").style.width=pct+"%";document.querySelector("#scanmeta").textContent=[scan.channel||"",scan.pass?"pass "+scan.pass+"/2":"",scan.message||"No scan has started",scan.total?Number(scan.checked||0).toLocaleString()+" / "+Number(scan.total).toLocaleString()+" audio posts":""].filter(Boolean).join(" · ")}catch(e){document.querySelector("#state").textContent="Health check failed: "+e.message}}refresh();setInterval(refresh,3000);document.querySelector("#manager").addEventListener("submit",e=>{e.preventDefault();const s=document.querySelector("#secret").value.trim();if(s)location.href="/"+encodeURIComponent(s)+"/manage"});</script></body></html>`));
  app.get("/health", (_req, res) => res.set("Cache-Control", "no-store").json({ ok: true, ready: source.ready, indexed: source.size, channels: source.listChannels?.().length ?? undefined, scan: source.scanProgress || { active: false, percent: 0, message: "Scan status unavailable" } }));
 
  // ---- audio bytes (signed, short-lived; the player sends no BitChord headers) ----
  const media = async (req, res) => {
    const id = req.params.id;
    if (!(await waitReady(res))) return;
    if (!mediaAllowed(mediaSecret, id, req.query.exp, req.query.sig)) { log("playback_rejected", { trackId: id, reason: "invalid_or_expired_signature" }); return notFound(res); }
    const rec = await source.get(id).catch((e) => { log("track_lookup_failed", { error: e.message }, true); return null; });
    if (!rec) { log("playback_not_found", { reason: "track is not indexed" }); return notFound(res); }
    log("playback_started", { title: rec.title, artist: rec.artist, size: rec.size, range: req.headers.range || "full", method: req.method });
    if (req.method !== "HEAD") traffic.streamRequests++;
 
    const range = parseRange(req.headers.range, rec.size);
    if (range === "invalid") {
      log("playback_rejected", { title: rec.title, artist: rec.artist, reason: "invalid byte range" });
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
    if (req.method === "HEAD") { log("playback_head_checked", { title: rec.title, artist: rec.artist, size: end - start + 1 }); return res.end(); }
 
    let closed = false;
    let bytesSent = 0;
    let lastProgress = 0;
    const expectedBytes = end - start + 1;
    res.on("close", () => { if (!res.writableFinished) closed = true; });
    try {
      for await (const chunk of source.stream(rec.id, start, end)) {
        if (closed) break;
        bytesSent += chunk.length;
        traffic.bytesServed += chunk.length;
        const percent = Math.min(100, Math.floor((bytesSent / expectedBytes) * 100));
        if (percent >= lastProgress + 10 || percent === 100) {
          lastProgress = percent;
          console.log(`[Stream Progress] ${String(percent).padStart(3, " ")}% · ${formatBytes(Math.min(bytesSent, expectedBytes))} / ${formatBytes(expectedBytes)} · ${rec.title || "Unknown title"}${rec.artist ? " — " + rec.artist : ""}`);
        }
        if (!res.write(chunk)) {
          await new Promise((resolve, reject) => {
            const cleanup = () => {
              res.off("drain", onDrain);
              res.off("close", onClose);
              res.off("error", onError);
            };
            const onDrain = () => { cleanup(); resolve(); };
            const onClose = () => { closed = true; cleanup(); resolve(); };
            const onError = (error) => { cleanup(); reject(error); };
            res.once("drain", onDrain);
            res.once("close", onClose);
            res.once("error", onError);
          });
        }
      }
    } catch (e) {
      log("playback_error", { title: rec.title, artist: rec.artist, bytesSent, error: e.message }, true);
      if (!res.headersSent) return res.status(502).end();
    }
    const interrupted = closed || bytesSent < expectedBytes;
    if (interrupted) traffic.interruptedStreams++;
    else { traffic.completedStreams++; traffic.uniqueTrackIds.add(rec.id); }
    log(interrupted ? "playback_interrupted" : "playback_completed", { title: rec.title, artist: rec.artist, bytesSent, expectedBytes });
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
    log("search_started", { query: q });
    traffic.searchRequests++;
    try {
      const rows = await source.search(q);
      log(rows.length ? "search_found" : "search_not_found", { query: q, count: rows.length, tracks: rows.map(r => ({ id: r.id, title: r.title, artist: r.artist, size: r.size })) });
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
      log("search_error", { query: q, error: e.message }, true);
      res.status(502).json({ tracks: [], error: "telegram unavailable" });
    }
  };
 
  const streamInfo = async (req, res) => {
    if (!(await waitReady(res))) return;
    const rec = await source.get(req.params.id).catch((e) => { log("track_lookup_failed", { error: e.message }, true); return null; });
    if (!rec) { log("stream_info_not_found", { reason: "track is not in the index" }); return notFound(res); }
    log("stream_info_requested", { title: rec.title, artist: rec.artist, size: rec.size });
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
 
  // Build the manager's paginated library view from the existing in-memory index.
  // This is deliberately read-only: it never fetches or mutates Telegram media.
  const channelIndex = () => ({
    byPeer: new Map((source.listChannels?.() || []).map(channel => [String(channel.peerId), channel]))
  });
  // Query the already-restored index without allocating and sorting a second full-library array.
  // A bounded max-heap retains only the best records needed for the requested page.
  const songRowsFor = (req, page, limit) => {
    const channels = source.listChannels?.() || [];
    const byPeer = new Map(channels.map(channel => [String(channel.peerId), channel]));
    const q = String(req.query.q || "").trim().toLowerCase();
    const format = String(req.query.format || "all").toLowerCase();
    const peer = String(req.query.source || "");
    const minSize = Math.max(0, Number(req.query.minSize) || 0);
    const maxSize = Math.max(0, Number(req.query.maxSize) || 0);
    const minDuration = Math.max(0, Number(req.query.minDuration) || 0);
    const maxDuration = Math.max(0, Number(req.query.maxDuration) || 0);
    const sort = String(req.query.sort || "title").toLowerCase();
    const compareText = (a,b) => String(a || "").localeCompare(String(b || ""), undefined, { sensitivity:"base" });
    const compare = (a,b) => {
      let result = 0;
      switch (sort) {
        case "artist": result = compareText(a.artist,b.artist) || compareText(a.title,b.title); break;
        case "filename": result = compareText(a.fileName,b.fileName) || compareText(a.title,b.title); break;
        case "size": result = b.size-a.size; break;
        case "duration": result = b.duration-a.duration; break;
        case "newest": result = (b.date-a.date) || (Number(b.msgId)||0)-(Number(a.msgId)||0); break;
        case "oldest": result = (a.date-b.date) || (Number(a.msgId)||0)-(Number(b.msgId)||0); break;
        case "title":
        default: result = compareText(a.title,b.title) || compareText(a.artist,b.artist);
      }
      return result || a.order-b.order;
    };
    const keep = Math.max(1, (page-1)*limit+limit);
    const heap = [];
    let total = 0;
    const worse = (a,b) => compare(a,b) > 0;
    const siftDown = (at) => {
      for (;;) {
        const left=at*2+1, right=left+1;
        let worst=at;
        if(left<heap.length && worse(heap[left],heap[worst])) worst=left;
        if(right<heap.length && worse(heap[right],heap[worst])) worst=right;
        if(worst===at) break;
        [heap[at],heap[worst]]=[heap[worst],heap[at]];
        at=worst;
      }
    };
    let order=0;
    for (const rec of source.records?.values?.() || []) {
      const currentOrder=order++;
      const ext=managerFormat(rec);
      if(format!=="all" && ext!==format) continue;
      if(peer && String(rec.peerId)!==peer) continue;
      const size=Number(rec.size)||0, duration=Number(rec.duration)||0;
      if(minSize && size<minSize) continue;
      if(maxSize && size>maxSize) continue;
      if(minDuration && duration<minDuration) continue;
      if(maxDuration && duration>maxDuration) continue;
      const channel=byPeer.get(String(rec.peerId));
      const title=rec.title||"Untitled", artist=rec.artist||"", album=rec.album||"", fileName=rec.fileName||"";
      const sourceName=channel?.title||channel?.ref||String(rec.peerId);
      if(q && ![title,artist,album,fileName,rec.id,rec.msgId,rec.peerId,sourceName].some(value=>String(value??"").toLowerCase().includes(q))) continue;
      const candidate={rec,order:currentOrder,id:String(rec.id),title,artist,album,fileName,format:ext,size,duration,source:sourceName,
        peerId:String(rec.peerId),msgId:rec.msgId||0,date:Number(rec.date)||0};
      total++;
      if(heap.length<keep) {
        heap.push(candidate);
        let at=heap.length-1;
        while(at>0) {
          const parent=Math.floor((at-1)/2);
          if(!worse(heap[at],heap[parent])) break;
          [heap[at],heap[parent]]=[heap[parent],heap[at]];
          at=parent;
        }
      } else if(compare(candidate,heap[0])<0) {
        heap[0]=candidate;
        siftDown(0);
      }
    }
    heap.sort(compare);
    const offset=(page-1)*limit;
    return { rows:heap.slice(offset,offset+limit).map(({order,rec,...row})=>row), total, channels };
  };

  if (secret) {
    const guard = (req, res, next) => (safeEqual(req.params.secret, secret) ? next() : notFound(res));
    app.get("/:secret/manage", guard, (_req, res) => res.set("Cache-Control", "no-store").type("html").send(MANAGE_HTML));
    app.get("/:secret/admin/channels", guard, (_req, res) => {
      const songCounts = new Map();
      const channelBytes = new Map();
      for (const track of source.records?.values?.() || []) {
        const key = String(track.peerId);
        songCounts.set(key, (songCounts.get(key) || 0) + 1);
        channelBytes.set(key, (channelBytes.get(key) || 0) + (Number(track.size) || 0));
      }
      const channels = source.listChannels().map(channel => ({ ...channel, songs: songCounts.get(String(channel.peerId)) || 0, bytes: channelBytes.get(String(channel.peerId)) || 0 }));
      res.set("Cache-Control", "no-store").json({ channels, indexed: source.size });
    });
    app.get("/:secret/admin/stats", guard, (_req, res) => {
      try {
        const songCounts = new Map();
        const channelBytes = new Map();
        for (const track of source.records?.values?.() || []) {
          const key = String(track.peerId);
          songCounts.set(key, (songCounts.get(key) || 0) + 1);
          channelBytes.set(key, (channelBytes.get(key) || 0) + (Number(track.size) || 0));
        }
        const channels = source.listChannels().map(channel => ({
          ...channel,
          songs: songCounts.get(String(channel.peerId)) || 0,
          bytes: channelBytes.get(String(channel.peerId)) || 0
        }));
        res.set("Cache-Control", "no-store").json({
          indexedSongs: source.size, indexedBytes: source.totalBytes || 0, channels,
          ready: source.ready, telegramConnected: Boolean(source.client?.connected),
          uptimeMs: Date.now() - traffic.startedAt, streamRequests: traffic.streamRequests,
          completedStreams: traffic.completedStreams, interruptedStreams: traffic.interruptedStreams,
          uniqueSongsStreamed: traffic.uniqueTrackIds.size, bytesServed: traffic.bytesServed,
          searchRequests: traffic.searchRequests, recent: traffic.recent,
          scan: source.scanProgress || { active: false, percent: 0, message: "No scan status" },
          snapshotSaved: Boolean(source.snapshotSaved),
          snapshotRestored: Boolean(source.snapshotRestored),
          snapshotImportBytes: Number(source.snapshotImportBytes) || 0,
          indexSource: source.snapshotRestored ? "Saved Messages export" : "local cache/current index"
        });
      } catch (e) {
        log("manager_stats_failed", { error: e.message }, true);
        res.status(500).json({ error: "Stats calculation failed: " + e.message });
      }
    });
    app.get("/:secret/admin/songs", guard, (req, res) => {
      const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
      const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 50));
      const { rows, total, channels } = songRowsFor(req, page, limit);
      const pages = Math.max(1, Math.ceil(total / limit));
      res.set("Cache-Control","no-store").json({
        songs:rows, total, page, pages, limit,
        indexSource: source.snapshotRestored ? "Saved Messages export" : "local cache/current index",
        snapshotRestored: Boolean(source.snapshotRestored),
        formats:["all","flac","aac","wav","mp3","opus","m4a","ogg","wma","aif","aiff","other"],
        sources:channels.map(c=>({peerId:String(c.peerId),title:c.title||c.ref}))
      });
    });
    app.get("/:secret/admin/songs/:id", guard, (req, res) => {
      const rec = source.records?.get(decodeURIComponent(req.params.id));
      if (!rec) return res.status(404).json({ error: "Song is not in the current index." });
      const channel = channelIndex().byPeer.get(String(rec.peerId));
      const info = formatInfo(rec.fileName, rec.mime);
      res.set("Cache-Control","no-store").json({
        id:rec.id,title:rec.title||"Untitled",artist:rec.artist||"",album:rec.album||"",
        fileName:rec.fileName||"",mime:rec.mime||"",format:managerFormat(rec),
        duration:Number(rec.duration)||0,peerId:String(rec.peerId),source:channel?.title||channel?.ref||String(rec.peerId),
        msgId:rec.msgId,date:Number(rec.date)||0,telegramMessageUrl:channel?.username&&rec.msgId?("https://t.me/"+channel.username+"/"+rec.msgId):null,
        indexed:true,streamEndpoint:"stream/"+encodeURIComponent(rec.id)
      });
    });
    app.post("/:secret/admin/songs/:id/test", guard, async (req, res) => {
      const id = decodeURIComponent(req.params.id);
      const rec = source.records?.get(id);
      if (!rec) return res.status(404).json({ ok:false, error:"Song is not indexed." });
      if (!source.ready) return res.status(503).json({ ok:false, error:"Telegram is not connected." });
      try {
        let bytes = 0;
        const end = Math.max(0, Math.min((Number(rec.size)||1)-1, 65535));
        for await (const chunk of source.stream(id, 0, end)) {
          bytes += chunk.length;
          if (bytes >= 65536) break;
        }
        const ok = bytes > 0;
        log(ok ? "playback_head_checked" : "playback_error", { title:rec.title, artist:rec.artist, bytesSent:bytes, reason:ok?"playback probe passed":"Telegram returned no audio bytes" }, !ok);
        res.set("Cache-Control","no-store").json({ok,bytesTested:bytes,checkedRange:"0-"+Math.max(0,bytes-1),message:ok?"Telegram returned audio bytes; stream is reachable.":"No audio bytes were returned."});
      } catch(e) {
        log("playback_error",{title:rec.title,artist:rec.artist,error:e.message},true);
        res.status(502).json({ok:false,error:e.message});
      }
    });
    app.get("/:secret/admin/duplicates", guard, (_req, res) => {
      const groups = new Map();
      for (const r of source.records?.values?.() || []) {
        const title = String(r.title||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
        const artist = String(r.artist||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
        if (!title || title === "untitled") continue;
        const duration = Number(r.duration)||0, size = Number(r.size)||0;
        const key = [title,artist,duration,size].join("|");
        const list = groups.get(key)||[];
        list.push({id:r.id,title:r.title||"",artist:r.artist||"",fileName:r.fileName||"",size,duration,peerId:String(r.peerId),msgId:r.msgId});
        groups.set(key,list);
      }
      const duplicates = [...groups.values()].filter(g=>g.length>1).map(songs=>({confidence:"metadata + duration + exact size",songs}));
      res.set("Cache-Control","no-store").json({groups:duplicates.slice(0,500),totalGroups:duplicates.length,totalEntries:duplicates.reduce((n,g)=>n+g.songs.length,0),note:"Candidates only. No entries are removed automatically."});
    });
    app.delete("/:secret/admin/songs", guard, async (req, res) => {
      try {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
        const format = String(req.body?.format || "").toLowerCase();
        let targets = ids.map(String);
        if (!targets.length && format) {
          targets = [...(source.records?.values?.() || [])].filter(r => managerFormat(r) === format).map(r=>r.id);
        }
        if (!targets.length) return res.status(400).json({error:"Select songs or choose a format to delete."});
        if (!format && targets.length > 5000) return res.status(400).json({error:"Select at most 5,000 individual entries per operation, or use a format filter for a format-wide deletion."});
        res.set("Cache-Control","no-store").json(await source.deleteIndexed(targets));
      } catch(e) { res.status(409).json({error:e.message}); }
    });
    app.post("/:secret/admin/songs/reindex", guard, async (req, res) => {
      try {
        const ids=Array.isArray(req.body?.ids)?req.body.ids:[];
        if (!ids.length || ids.length>500) return res.status(400).json({error:"Select between 1 and 500 songs to re-index."});
        res.set("Cache-Control","no-store").json(await source.reindexRecords(ids));
      } catch(e) { res.status(409).json({error:e.message}); }
    });
    app.post("/:secret/admin/channels", guard, async (req, res) => {
      const channel = String(req.body?.channel || "").trim();
      const initialMode = req.body?.initialMode === "popular" ? "popular" : "all";
      if (!channel || channel.length > 200) return res.status(400).json({ error: "Enter a channel ID, @username, or t.me link (max 200 characters)." });
      log("channel_management_started", { ref: channel });
      try { const result = await source.addChannel(channel, initialMode); log("channel_management_result", result); res.status(result.added ? 201 : 200).json({ ...result, initialMode }); }
      catch (e) { log("channel_add_failed", { ref: channel, error: e.message }, true); res.status(400).json({ error: e.message }); }
    });
    app.post("/:secret/admin/scan", guard, async (_req, res) => {
      if (!source.ready) return res.status(503).json({ error: "Telegram source is not ready yet." });
      const queued = Boolean(source.indexing);
      source.indexAll().catch((e) => log("manual_scan_failed", { error: e.message }, true));
      res.status(202).json({ started: !queued, queued, message: queued ? "Another scan is running; an incremental scan was queued." : "Incremental scan started." });
    });
    app.delete("/:secret/admin/channels/:peerId", guard, async (req, res) => {
      try {
        const result = await source.removeChannel(req.params.peerId);
        log("channel_management_result", result);
        res.json(result);
      } catch (e) { res.status(400).json({ error: e.message }); }
    });
    // Private mode: everything under the secret path segment.
    app.get("/:secret/manifest.json", guard, manifest);
    app.get("/:secret/search", guard, search);
    app.get("/:secret/stream/:id", guard, streamInfo);
  } else {
    // Open mode: plain links, no secret in the path.
    app.get("/manifest.json", manifest);
    app.get("/search", search);
    app.get("/stream/:id", streamInfo);
  }
 
  app.use((err, req, res, next) => {
    log("request_failed", { method: req.method, status: err.status || 500, error: err.message }, true);
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({ error: err.status && err.status < 500 ? "invalid request" : "internal server error" });
  });
  app.use((_req, res) => notFound(res));
  return app;
}
 
const MANAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#f5f5f7"><title>TeleFLAC — Music, beautifully organized</title><style>
:root{color-scheme:dark;font:14px/1.5 system-ui;background:#0a101b;color:#eaf0fa;--line:#29384e;--muted:#8ea0b9;--blue:#91baff;--green:#53d6a1}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 50% -15%,#203958 0,transparent 45%),#0a101b}.wrap{max-width:1160px;margin:auto;padding:26px 20px 55px}button,input,select{font:inherit}button{cursor:pointer;border:1px solid #354862;background:#18263a;color:#eaf1ff;border-radius:10px;padding:9px 13px;font-weight:650}button:hover{border-color:#8ab4ff;background:#20334d}button:disabled{opacity:.5;cursor:wait}.primary{background:#dce9ff;color:#111c2c;border-color:#dce9ff}.danger{background:#271821;border-color:#67404e;color:#ffb4b4}.quiet{background:transparent}.top,.hero,.sectionhead,.split{display:flex;justify-content:space-between;align-items:center;gap:14px}.top{margin-bottom:22px}.brand{display:flex;align-items:center;gap:12px}.logo{width:42px;height:42px;border-radius:13px;background:linear-gradient(145deg,#c1d9ff,#668fc5);display:grid;place-items:center;color:#101b2b;font-size:23px;font-weight:900}.eyebrow{font-size:10px;letter-spacing:.16em;color:#8daedb;font-weight:800}.brand h1{font-size:21px;margin:1px 0}.sub{color:var(--muted);font-size:12px;margin:2px 0}.pill{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--line);border-radius:99px;padding:6px 10px;color:#b9c9df;font-size:11px}.dot{width:7px;height:7px;border-radius:50%;background:#71829b}.dot.ok{background:var(--green)}.dot.bad{background:#ff8989}.hero{padding:19px 21px;border:1px solid #304561;border-radius:16px;background:linear-gradient(110deg,#1a2c44,#111b2a);margin-bottom:18px}.hero h2{margin:0;font-size:16px}.hero p{margin:4px 0 0;color:#9eafc5;font-size:12px}.actions{display:flex;gap:8px;flex-wrap:wrap}.tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);overflow:auto;margin:17px 0}.tab{border:0;border-radius:8px 8px 0 0;background:transparent;color:#91a2ba;border-bottom:2px solid transparent;white-space:nowrap}.tab.active{color:#edf4ff;border-bottom-color:#91baff;background:#17263b}.view{display:none}.view.active{display:block}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:11px}.card{min-width:0;background:linear-gradient(155deg,#141f30,#101825);border:1px solid var(--line);border-radius:13px;padding:15px}.kicker{font-size:11px;color:#9bacc2;display:flex;justify-content:space-between;gap:8px}.metric{font-size:25px;font-weight:780;letter-spacing:-.03em;margin:7px 0 0;overflow-wrap:anywhere}.hint{font-size:11px;color:#7f91a9;margin-top:3px}.icon{width:28px;height:28px;border-radius:9px;background:#1d3049;color:#a9caff;display:grid;place-items:center}.section{margin-top:14px}.scan{padding:16px}.track{height:8px;background:#293950;border-radius:99px;overflow:hidden;margin:11px 0}.bar{height:100%;width:0;background:linear-gradient(90deg,#6599e6,#b1d5ff);transition:width .3s}.scanmeta{font-size:11px;color:#95a7c0;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}.cols{display:grid;grid-template-columns:1.2fr .8fr;gap:11px}.event{padding:9px 0;border-bottom:1px solid #263449;font-size:12px;color:#d5dfed;overflow-wrap:anywhere}.event:last-child{border:0}.time{font-size:10px;color:#7589a4;margin-top:2px}.activity{max-height:250px;overflow:auto}.row{display:flex;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px solid #263449;font-size:12px}.row:last-child{border:0}.toolbar{display:flex;gap:9px;flex-wrap:wrap}.input{width:100%;padding:11px 12px;background:#0b1421;border:1px solid #354862;border-radius:10px;color:#edf3ff}.search{flex:1;min-width:190px}.formcard{max-width:720px}.label{display:block;color:#bdcbe0;font-size:12px;font-weight:700;margin:12px 0 6px}.choice{display:flex;gap:10px;padding:10px;border:1px solid #30425a;border-radius:10px;margin-top:8px}.choice input{accent-color:#91baff}.choice small{display:block;color:#91a2ba;font-size:11px}.status{min-height:22px;color:#a9caff;font-size:12px;margin:9px 0}.channels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.channel{background:#121d2c;border:1px solid #2b3c54;border-radius:12px;padding:14px;min-width:0}.channelname{font-weight:750;overflow-wrap:anywhere}.ref{font-size:10px;color:#8497b2;overflow-wrap:anywhere}.channelstats{display:flex;gap:20px;margin:12px 0}.channelstats strong{display:block;font-size:17px}.channelstats span{font-size:9px;color:#879ab3}.note{background:#101e30;border:1px solid #2a405e;border-radius:10px;padding:11px;color:#9fb3d0;font-size:11px;margin-top:13px}.empty{grid-column:1/-1;text-align:center;border:1px dashed #354862;border-radius:12px;padding:25px;color:#8193ad}.budget{max-width:170px}#songRows table tr:hover{background:#17263b}#songRows th{white-space:nowrap}#songRows td{vertical-align:top}.budget{max-width:170px}.footer{text-align:center;color:#62738b;font-size:10px;margin-top:24px}
@media(max-width:850px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.cols{grid-template-columns:1fr}}@media(max-width:600px){.wrap{padding:17px 12px 40px}.top,.hero{align-items:flex-start;flex-direction:column}.top{gap:12px}.channels{grid-template-columns:1fr}.hero .actions{width:100%}.hero button{flex:1}.metric{font-size:22px}}@media(prefers-reduced-motion:reduce){*{transition:none!important}}

/* Apple-inspired TeleFLAC manager refresh — applies to the actual /:secret/manage dashboard. */
:root{color-scheme:light!important;font:15px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text",Inter,system-ui,sans-serif!important;background:#f5f5f7!important;color:#1d1d1f!important;--line:#e5e5ea;--muted:#6e6e73;--blue:#0071e3;--green:#248a50}
html{scroll-behavior:smooth}
body{background:#f5f5f7!important;color:#1d1d1f!important;-webkit-font-smoothing:antialiased}
.wrap{max-width:1320px!important;padding:28px 30px 70px!important}
button,input,select{font:inherit}
button{border:1px solid #d2d2d7!important;background:#fff!important;color:#1d1d1f!important;border-radius:999px!important;padding:10px 17px!important;font-weight:600;letter-spacing:-.01em;transition:background .18s,border-color .18s,transform .18s,box-shadow .18s}
button:hover{border-color:#a1a1a6!important;background:#f5f5f7!important;box-shadow:0 2px 8px #0000000b}
button:active{transform:scale(.985)}
button:disabled{opacity:.45;cursor:wait;box-shadow:none}
button.primary,.primary{background:#0071e3!important;color:#fff!important;border-color:#0071e3!important}
button.primary:hover,.primary:hover{background:#0077ed!important;border-color:#0077ed!important}
button.danger,.danger{background:#fff1f0!important;border-color:#ffd5d2!important;color:#c9342b!important}
button.quiet,.quiet{background:transparent!important;border-color:transparent!important;color:#06c!important}
.top,.hero,.sectionhead,.split{gap:16px}
.top{margin-bottom:30px!important;padding:4px 0 18px;border-bottom:1px solid #dcdce1}
.logo{width:44px!important;height:44px!important;border-radius:15px!important;background:#1d1d1f!important;color:#fff!important;box-shadow:0 5px 16px #00000016;font-size:24px!important}
.eyebrow{color:#6e6e73!important;letter-spacing:.17em}
.brand h1{font-size:23px!important;letter-spacing:-.045em;color:#1d1d1f}
.sub,.muted{color:#6e6e73!important}
.pill{background:#fff!important;border:1px solid #e1e1e6!important;color:#424245!important}
.dot.ok{background:#30a46c!important}
.hero{padding:52px!important;border:1px solid #e5e5ea!important;border-radius:28px!important;background:linear-gradient(135deg,#fff 0%,#f1f5fb 55%,#e8f0fb 100%)!important;margin-bottom:26px!important;min-height:205px;box-shadow:0 12px 40px #00000008}
.hero h2{font-size:clamp(34px,4.5vw,54px)!important;line-height:1.04;letter-spacing:-.055em;font-weight:700;color:#1d1d1f}
.hero p{font-size:16px!important;color:#6e6e73!important;max-width:540px}
.tabs{display:flex;gap:7px;border:1px solid #e5e5ea!important;border-radius:999px!important;background:#fff!important;padding:5px!important;overflow:auto;margin:22px 0 26px!important;position:sticky;top:10px;z-index:5;box-shadow:0 4px 18px #00000008}
.tab{border:0!important;border-radius:999px!important;background:transparent!important;color:#6e6e73!important;padding:9px 17px!important}
.tab:hover{background:#f5f5f7!important;box-shadow:none}
.tab.active{color:#fff!important;background:#1d1d1f!important;border:0!important;box-shadow:none}
.card,.channel{background:#fff!important;border:1px solid #e5e5ea!important;border-radius:20px!important;box-shadow:0 3px 14px #00000005}
.card{padding:21px!important}
.kicker,.label{color:#6e6e73!important}
.metric{color:#1d1d1f!important;font-size:clamp(28px,3vw,37px)!important;letter-spacing:-.055em}
.hint,.ref,.time,.footer{color:#86868b!important}
.icon{background:#f5f5f7!important;color:#424245!important;border-radius:50%!important}
.scan{padding:24px!important}
.track{height:7px!important;background:#e8e8ed!important}
.bar{background:linear-gradient(90deg,#0071e3,#63a8ff)!important}
.scanmeta{color:#6e6e73!important}
.cols{gap:14px}
.event,.row{border-color:#ededf0!important;color:#424245!important}
.input{background:#fff!important;border:1px solid #d2d2d7!important;border-radius:12px!important;color:#1d1d1f!important;padding:12px 14px!important;outline:none}
.input:focus{border-color:#0071e3!important;box-shadow:0 0 0 4px #0071e31a}
.choice{background:#fff!important;border:1px solid #e5e5ea!important;border-radius:14px!important;padding:13px!important}
.choice input{accent-color:#0071e3!important}
.status{color:#06c!important}
.channel{padding:19px!important}
.channelstats strong{color:#1d1d1f!important}
.channelstats span{color:#86868b!important}
.note{background:#f0f6ff!important;border:1px solid #dceaff!important;border-radius:14px!important;color:#4b627f!important}
.empty{background:#fff!important;border:1px dashed #d2d2d7!important;border-radius:18px!important;color:#86868b!important}
#songRows table{border-collapse:separate;border-spacing:0;width:100%;background:#fff;border:1px solid #e5e5ea;border-radius:15px;overflow:hidden}
#songRows th{background:#f5f5f7!important;color:#6e6e73!important;font-size:11px;font-weight:650}
#songRows td{color:#424245!important;font-size:12px}
#songRows table tr:hover{background:#f5f8fc!important}
#songDetails,#duplicateResults{background:#fff!important;border:1px solid #e5e5ea!important;border-radius:18px!important}
.footer{margin-top:34px!important}
@media(max-width:900px){.hero{padding:36px!important}}
@media(max-width:600px){.wrap{padding:16px 13px 44px!important}.top,.hero{align-items:flex-start;flex-direction:column}.hero{padding:29px 22px!important;border-radius:22px!important}.hero .actions{width:100%}.hero button{flex:1}.channels{grid-template-columns:1fr}.tabs{top:5px}.tab{padding:9px 13px!important}.card{padding:16px!important;border-radius:16px!important}.metric{font-size:25px!important}}
@media(prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}}

</style></head><body><main class="wrap">
<header class="top"><div class="brand"><div class="logo">♫</div><div><div class="eyebrow">YOUR PERSONAL MUSIC CLOUD</div><h1>TeleFLAC</h1><p class="sub">Channel manager · Library · Sources · Streaming · Service health</p></div></div><div class="actions"><span class="pill"><i id="healthdot" class="dot"></i><span id="health">Connecting…</span></span><button id="refresh" class="quiet">↻ Refresh</button></div></header>
<section class="hero"><div><h2>All your music.<br>One beautiful place.</h2><p>Your Telegram music library, thoughtfully organized. Discover, manage and stream with ease.</p></div><div class="actions"><button id="scanNow" class="primary">▶ Scan for new songs</button><button id="export" class="quiet">⇩ Export report</button></div></section>
<nav class="tabs"><button class="tab active" data-tab="overview">Overview</button><button class="tab" data-tab="sources">Sources & indexing</button><button class="tab" data-tab="library">Music library</button><button class="tab" data-tab="activity">Activity & diagnostics</button><button class="tab" data-tab="settings">Usage settings</button></nav>
<section id="overview" class="view active"><div class="grid">
<div class="card"><div class="kicker">Indexed songs <i class="icon">♫</i></div><div id="songs" class="metric">—</div><div class="hint">Current library records</div></div><div class="card"><div class="kicker">Audio library size <i class="icon">▤</i></div><div id="librarySize" class="metric">—</div><div class="hint">Combined indexed file sizes</div></div><div class="card"><div class="kicker">Unique tracks streamed <i class="icon">▶</i></div><div id="played" class="metric">—</div><div class="hint">Completed tracks this uptime</div></div><div class="card"><div class="kicker">Configured sources <i class="icon">◎</i></div><div id="sourceCount" class="metric">—</div><div class="hint">Telegram channels and groups</div></div>
<div class="card"><div class="kicker">Data served <i class="icon">⇧</i></div><div id="sent" class="metric">—</div><div class="hint">Measured since process start</div></div><div class="card"><div class="kicker">Stream requests <i class="icon">◉</i></div><div id="streams" class="metric">—</div><div class="hint">Completed / total GET requests</div></div><div class="card"><div class="kicker">Search requests <i class="icon">⌕</i></div><div id="searches" class="metric">—</div><div class="hint">Since process start</div></div><div class="card"><div class="kicker">Service uptime <i class="icon">◷</i></div><div id="uptime" class="metric">—</div><div class="hint">Current process lifetime</div></div></div>
<div class="card scan section"><div class="split"><strong>Indexing progress</strong><strong id="scanPercent" class="metric" style="font-size:19px">—</strong></div><div class="track"><div id="scanBar" class="bar"></div></div><div class="scanmeta"><span id="scanMessage">Waiting for scan status…</span><span id="scanDetail"></span></div></div>
<div class="cols section"><div class="card"><div class="sectionhead"><strong>Recent activity</strong><button class="quiet" data-goto="activity">View all →</button></div><div id="recent" class="activity muted">No activity yet.</div></div><div class="card"><div class="sectionhead"><strong>Storage & backup</strong><span id="backup" class="pill">Checking…</span></div><div class="row"><span class="muted">Audio data</span><strong id="storageAudio">—</strong></div><div class="row"><span class="muted">Index records</span><strong id="storageRecords">—</strong></div><div class="row"><span class="muted">Saved Messages snapshot</span><strong id="snapshot">—</strong></div><div class="row"><span class="muted">Telegram connection</span><strong id="telegram">—</strong></div><p class="hint">The Saved Messages snapshot is the durable recovery copy for Render Free restarts.</p></div></div></section>
<section id="sources" class="view"><div class="sectionhead"><div><strong>Telegram sources</strong><p class="sub">Add or remove channels and groups included in your library.</p></div><button id="sourceRefresh" class="quiet">↻ Refresh list</button></div><div class="card formcard"><strong>Add a source</strong><p class="sub">Your Telegram account must already have access to the source.</p><form id="add"><label class="label" for="channel">Channel ID, @username or t.me link</label><input class="input" id="channel" placeholder="-1001234567890 or @username" maxlength="200" required><label class="label">Initial indexing mode</label><label class="choice"><input type="radio" name="initialMode" value="all" checked><span><b>Index all audio</b><small>Keep every valid audio post on the first scan.</small></span></label><label class="choice"><input type="radio" name="initialMode" value="popular"><span><b>One-time popularity filter</b><small>Keep songs with more than 5 reactions OR views above channel average. Future uploads are always indexed without filters.</small></span></label><div class="split" style="margin-top:12px"><span class="hint">The initial scan starts automatically.</span><button id="submit" class="primary">＋ Add source</button></div></form><div id="addStatus" class="status" role="status"></div></div><div class="sectionhead section"><div><strong>Configured sources <span id="sourceLabel" class="muted"></span></strong><p class="sub">Song counts are shown separately for each channel.</p></div></div><div class="toolbar"><input id="sourceSearch" class="input search" placeholder="Search source name or ID…"><select id="sourceSort" class="input" style="width:auto"><option value="songs">Most songs</option><option value="name">Name A–Z</option></select></div><div id="channels" class="channels section"><div class="empty">Loading sources…</div></div><div class="note">Removing a source deletes its indexed songs and checkpoint. Copies from other channels remain.</div></section>
<section id="library" class="view">
<div class="sectionhead"><div><strong>Indexed music library</strong><p class="sub">Search and manage indexed Telegram audio records. Deleting here removes only the index entry, never the Telegram file.</p></div><button id="libraryRefresh" class="quiet">↻ Refresh library</button></div>
<div class="card section">
<div class="toolbar"><input id="songSearch" class="input search" placeholder="Search title, artist, album, filename, source, message ID or song ID…"><select id="songFormat" class="input" style="width:auto"><option value="all">All formats</option><option value="flac">FLAC</option><option value="aac">AAC</option><option value="wav">WAV</option><option value="mp3">MP3</option><option value="opus">OPUS</option><option value="m4a">M4A</option><option value="ogg">OGG</option><option value="wma">WMA</option><option value="aif">AIF</option><option value="aiff">AIFF</option><option value="other">Other / unknown</option></select><select id="songSource" class="input" style="width:auto"><option value="">All sources</option></select><select id="songSort" class="input" style="width:auto"><option value="title">Title A–Z</option><option value="artist">Artist A–Z</option><option value="filename">Filename A–Z</option><option value="size">Largest first</option><option value="duration">Longest first</option><option value="newest">Newest first</option><option value="oldest">Oldest first</option></select></div><div class="toolbar section"><input id="minSize" class="input" type="number" min="0" placeholder="Min size MB" style="max-width:125px"><input id="maxSize" class="input" type="number" min="0" placeholder="Max size MB" style="max-width:125px"><input id="minDuration" class="input" type="number" min="0" placeholder="Min duration sec" style="max-width:145px"><input id="maxDuration" class="input" type="number" min="0" placeholder="Max duration sec" style="max-width:145px"><button id="clearSongFilters" class="quiet">Clear filters</button></div>
<div class="sectionhead section"><span id="songCount" class="muted">Loading library…</span><div class="actions"><button id="selectPage" class="quiet">Select page</button><button id="reindexSelected">Re-index selected</button><button id="deleteSelected" class="danger">Delete selected index</button></div></div>
<div class="toolbar section"><button id="findDuplicates" class="quiet">Find duplicates</button><button id="exportSongs" class="quiet">Export CSV</button><button id="exportSongsJson" class="quiet">Export JSON</button><button id="deleteFormat" class="danger quiet">Delete all entries in selected format</button></div>
<div id="songRows" class="section"><div class="empty">Loading indexed songs…</div></div><div id="songDetails" class="card section" hidden></div><div id="duplicateResults" class="card section" hidden></div>
<div class="sectionhead section"><button id="songPrev" class="quiet">← Previous</button><span id="songPage" class="muted">Page 1</span><button id="songNext" class="quiet">Next →</button></div>
<div id="songStatus" class="status" role="status"></div>
</div></section>
<section id="activity" class="view"><div class="sectionhead"><div><strong>Activity & diagnostics</strong><p class="sub">Search, playback and service status during this process uptime.</p></div><button id="activityRefresh" class="quiet">↻ Refresh</button></div><div class="grid" style="grid-template-columns:repeat(3,minmax(0,1fr))"><div class="card"><div class="kicker">Successful streams</div><div id="completed" class="metric">—</div></div><div class="card"><div class="kicker">Interrupted streams</div><div id="interrupted" class="metric">—</div></div><div class="card"><div class="kicker">Indexing state</div><div id="indexState" class="metric" style="font-size:18px">—</div></div></div><div class="card section"><div class="sectionhead"><strong>Recent events</strong><span class="hint">Auto-refreshes every 6 seconds</span></div><div id="allActivity" class="activity"></div></div><div class="card section"><strong>Diagnostics</strong><div class="row"><span class="muted">Telegram connection</span><strong id="diagTelegram">—</strong></div><div class="row"><span class="muted">Index ready</span><strong id="diagReady">—</strong></div><div class="row"><span class="muted">Remote snapshot</span><strong id="diagSnapshot">—</strong></div><div class="row"><span class="muted">Process uptime</span><strong id="diagUptime">—</strong></div><p class="hint">Export report downloads stats and recent events only. It never includes your Telegram session or manager secret.</p></div></section>
<section id="settings" class="view"><div class="sectionhead"><div><strong>Usage settings</strong><p class="sub">Estimate remaining bandwidth against a monthly allowance you enter.</p></div></div><div class="card formcard"><strong>Bandwidth planning</strong><label class="label" for="budget">Monthly outbound bandwidth allowance (GB)</label><div class="toolbar"><input id="budget" class="input budget" type="number" min="0.1" step="0.1" placeholder="e.g. 100"><button id="saveBudget" class="primary">Save allowance</button></div><div class="section split"><span class="muted">Estimated remaining</span><strong id="remaining">Not configured</strong></div><div class="track"><div id="budgetBar" class="bar"></div></div><p id="budgetNote" class="hint">Enter your monthly allowance to see an estimate.</p><div class="note">Render does not expose its official monthly bandwidth quota to this addon. This estimate uses bytes served by the current process and resets on restart. Render's dashboard remains authoritative.</div></div><div class="card section"><strong>Indexing behavior</strong><div class="row"><span class="muted">Scheduled scans</span><strong>Incremental</strong></div><div class="row"><span class="muted">New audio uploads</span><strong>All valid audio included</strong></div><div class="row"><span class="muted">Popularity filter</span><strong>Initial scan only</strong></div><div class="row"><span class="muted">Recovery snapshot</span><strong>Telegram Saved Messages</strong></div><p class="hint">Manual scan checks for new posts; it does not intentionally rebuild or clear the existing index.</p></div></section><footer class="footer">TeleFLAC · Private manager · Process-local counters reset after restart</footer></main>
<script>
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];let stats=null,channels=[];const fmt=n=>{n=Number(n)||0;const u=["B","KB","MB","GB","TB"];let i=0;while(n>=1024&&i<u.length-1){n/=1024;i++}return n.toFixed(i?2:0)+" "+u[i]},num=n=>(Number(n)||0).toLocaleString(),dur=ms=>{let s=Math.floor((Number(ms)||0)/1000),d=Math.floor(s/86400);s%=86400;let h=Math.floor(s/3600);s%=3600;let m=Math.floor(s/60);return d?d+"d "+h+"h":h?h+"h "+m+"m":m?m+"m "+s+"s":s+"s"};
const managerAdminBase=location.pathname.slice(0,location.pathname.lastIndexOf("/manage"))+"/admin/";
window.addEventListener("error",e=>{const h=document.querySelector("#health");if(h)h.textContent="Dashboard script error: "+(e.message||"unknown error")});
window.addEventListener("unhandledrejection",e=>{const h=document.querySelector("#health");if(h)h.textContent="Dashboard request error: "+(e.reason?.message||String(e.reason||"unknown error"))});
const healthLabel=document.querySelector("#health");if(healthLabel)healthLabel.textContent="Loading dashboard…";
async function api(path,opts={}){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);try{const r=await fetch(new URL(managerAdminBase+path,location.origin),{cache:"no-store",...opts,signal:controller.signal});let j={};try{j=await r.json()}catch{}if(!r.ok)throw Error(j.error||"Request failed ("+r.status+")");return j}catch(e){if(e.name==="AbortError")throw Error("Manager API timed out. The server is busy; try Refresh again.");throw e}finally{clearTimeout(timer)}}
function tab(id){const target=document.getElementById(id);if(!target||!target.classList.contains("view"))return;$$(".tab[data-tab]").forEach(x=>{const active=x.dataset.tab===id;x.classList.toggle("active",active);x.setAttribute("aria-selected",active?"true":"false")});$$(".view").forEach(x=>x.classList.toggle("active",x===target));if(id==="library")loadSongs();if(id==="sources")renderChannels();if(id==="activity"&&stats)events(stats.recent,$("#allActivity"));}document.querySelector(".tabs")?.addEventListener("click",e=>{const button=e.target.closest("button[data-tab]");if(!button)return;e.preventDefault();tab(button.dataset.tab)});$$("[data-goto]").forEach(x=>x.addEventListener("click",e=>{e.preventDefault();tab(x.dataset.goto)}));
function events(items,target){target.replaceChildren();if(!items?.length){target.textContent="No activity recorded during this process uptime.";return}for(const e of items){const d=document.createElement("div");d.className="event";const t=document.createElement("div");t.textContent=(e.type||"event").replace(/_/g," ")+(e.title?" · "+e.title:"")+(e.artist?" — "+e.artist:"")+(e.query?' · "'+e.query+'"':"")+(e.bytes?" · "+fmt(e.bytes):"");const tm=document.createElement("div");tm.className="time";tm.textContent=e.at?new Date(e.at).toLocaleString():"";d.append(t,tm);target.append(d)}}
function renderChannels(){const root=$("#channels"),q=$("#sourceSearch").value.toLowerCase().trim();let rows=channels.filter(c=>(c.title||c.ref||"").toLowerCase().includes(q)||String(c.ref||"").toLowerCase().includes(q)||String(c.peerId||"").includes(q));rows.sort($("#sourceSort").value==="name"?(a,b)=>(a.title||a.ref).localeCompare(b.title||b.ref):(a,b)=>(b.songs||0)-(a.songs||0));$("#sourceLabel").textContent="("+channels.length+")";root.replaceChildren();if(!rows.length){const e=document.createElement("div");e.className="empty";e.textContent=channels.length?"No sources match your search.":"No sources configured. Add your first Telegram channel above.";root.append(e);return}for(const c of rows){const card=document.createElement("article");card.className="channel";const name=document.createElement("div");name.className="channelname";name.textContent=c.title||c.ref;const ref=document.createElement("div");ref.className="ref";ref.textContent=c.ref+(c.peerId?" · "+c.peerId:"");const st=document.createElement("div");st.className="channelstats";const a=document.createElement("div"),b=document.createElement("div");a.innerHTML="<strong>"+num(c.songs)+"</strong><span>INDEXED SONGS</span>";b.innerHTML="<strong>"+fmt(c.bytes||0)+"</strong><span>INDEXED SIZE</span>";st.append(a,b);const btn=document.createElement("button");btn.className="danger";btn.textContent="Remove source";btn.onclick=async()=>{if(!confirm("Remove "+(c.title||c.ref)+" and delete its indexed tracks? Copies from other sources remain."))return;btn.disabled=true;try{const out=await api("channels/"+encodeURIComponent(c.peerId||c.ref),{method:"DELETE"});$("#addStatus").textContent="Removed source and "+num(out.removedSongs)+" indexed tracks.";await refresh()}catch(e){$("#addStatus").textContent=e.message;btn.disabled=false}};const browse=document.createElement("button");browse.className="quiet";browse.textContent="View indexed songs";browse.onclick=()=>{tab("library");$("#songSource").value=String(c.peerId||"");resetSongPage()};const actions=document.createElement("div");actions.className="toolbar";actions.append(browse,btn);card.append(name,ref,st,actions);root.append(card)}}
let songPage=1,songPages=1,songRows=[],selectedSongs=new Set(),songDebounce=null;
function songQuery(){return new URLSearchParams({q:$("#songSearch").value,format:$("#songFormat").value,source:$("#songSource").value,sort:$("#songSort").value,minSize:String((Number($("#minSize").value)||0)*1024*1024),maxSize:String((Number($("#maxSize").value)||0)*1024*1024),minDuration:$("#minDuration").value,maxDuration:$("#maxDuration").value,page:String(songPage),limit:"50"}).toString()}
function renderSongRows(){const root=$("#songRows");root.replaceChildren();if(!songRows.length){const e=document.createElement("div");e.className="empty";e.textContent="No indexed songs match these filters.";root.append(e);return}
const table=document.createElement("div");table.style.overflowX="auto";const t=document.createElement("table");t.style.cssText="width:100%;border-collapse:collapse;font-size:12px;min-width:720px";
const head=document.createElement("tr");for(const label of ["","Song","Album","Format","Size","Duration","Source","Message ID","Inspect"]){const th=document.createElement("th");th.textContent=label;th.style.cssText="text-align:left;padding:10px;border-bottom:1px solid #354862;color:#91a2ba";head.append(th)}t.append(head);
for(const song of songRows){const tr=document.createElement("tr");tr.style.borderBottom="1px solid #263449";const check=document.createElement("input");check.type="checkbox";check.checked=selectedSongs.has(song.id);check.onchange=()=>check.checked?selectedSongs.add(song.id):selectedSongs.delete(song.id);const td0=document.createElement("td");td0.style.padding="10px";td0.append(check);tr.append(td0);
const td=document.createElement("td");td.style.padding="10px";const strong=document.createElement("strong");strong.textContent=song.title;const small=document.createElement("div");small.className="ref";small.textContent=(song.artist||"Unknown artist")+" · "+(song.fileName||"No filename");td.append(strong,small);tr.append(td);
for(const value of [song.album||"—",song.format.toUpperCase(),fmt(song.size),song.duration?dur(song.duration*1000):"—",song.source,String(song.msgId||"—")]){const cell=document.createElement("td");cell.textContent=value;cell.style.padding="10px";tr.append(cell)}const action=document.createElement("td");action.style.padding="8px";const inspect=document.createElement("button");inspect.textContent="Details";inspect.onclick=()=>showSongDetails(song.id);action.append(inspect);tr.append(action);t.append(tr)}table.append(t);root.append(table)}
async function loadSongs(){const root=$("#songRows");root.textContent="Loading indexed songs…";try{const j=await api("songs?"+songQuery());songRows=j.songs||[];songPages=j.pages||1;$("#songCount").textContent=num(j.total)+" matching indexed songs · "+num(selectedSongs.size)+" selected";$("#songPage").textContent="Page "+j.page+" of "+j.pages;$("#songPrev").disabled=j.page<=1;$("#songNext").disabled=j.page>=j.pages;const sel=$("#songSource"),old=sel.value;sel.replaceChildren(new Option("All sources",""));for(const c of j.sources||[])sel.add(new Option(c.title,c.peerId));sel.value=old;renderSongRows()}catch(e){root.textContent=e.message;$("#songStatus").textContent=e.message}}
async function showSongDetails(id){const box=$("#songDetails");box.hidden=false;box.textContent="Loading song details…";try{const s=await api("songs/"+encodeURIComponent(id));box.replaceChildren();const h=document.createElement("strong");h.textContent=s.title+" · "+(s.artist||"Unknown artist");box.append(h);const fields=[["Album",s.album||"Not present in Telegram metadata"],["Filename",s.fileName],["Format / MIME",s.format+" · "+s.mime],["Size",fmt(s.size)],["Duration",s.duration?dur(s.duration*1000):"Unknown"],["Source",s.source],["Telegram peer ID",s.peerId],["Message ID",s.msgId],["Telegram message date",s.date?new Date(s.date*1000).toLocaleString():"Not recorded in older index entry"],["Index status",s.indexed?"Indexed":"Missing"]];for(const [k,v] of fields){const p=document.createElement("div");p.className="row";const a=document.createElement("span"),b=document.createElement("strong");a.textContent=k;b.textContent=String(v??"—");p.append(a,b);box.append(p)}if(s.telegramMessageUrl){const a=document.createElement("a");a.href=s.telegramMessageUrl;a.target="_blank";a.rel="noopener";a.textContent="Open Telegram message";box.append(a)}const controls=document.createElement("div");controls.className="toolbar section";const test=document.createElement("button");test.textContent="Test Telegram stream";test.onclick=async()=>{test.disabled=true;test.textContent="Testing…";try{const out=await api("songs/"+encodeURIComponent(id)+"/test",{method:"POST"});$("#songStatus").textContent=out.message+" ("+fmt(out.bytesTested)+")"}catch(e){$("#songStatus").textContent="Playback test failed: "+e.message}finally{test.disabled=false;test.textContent="Test Telegram stream"}};const remove=document.createElement("button");remove.className="danger";remove.textContent="Remove index entry";remove.onclick=async()=>{if(!confirm("Remove this song from the TeleFLAC index only? The Telegram message and audio file will remain untouched."))return;remove.disabled=true;try{const out=await api("songs",{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({ids:[id]})});selectedSongs.delete(id);$("#songStatus").textContent="Removed "+num(out.removed)+" index entry. Telegram audio is untouched.";box.hidden=true;await loadSongs();await refresh()}catch(e){$("#songStatus").textContent="Remove failed: "+e.message;remove.disabled=false}};const close=document.createElement("button");close.className="quiet";close.textContent="Close details";close.onclick=()=>box.hidden=true;controls.append(test,remove,close);box.append(controls)}catch(e){box.textContent="Could not load details: "+e.message}}
async function findDuplicates(){const box=$("#duplicateResults");box.hidden=false;box.textContent="Checking the indexed library for likely duplicates…";try{const out=await api("duplicates");box.replaceChildren();const h=document.createElement("strong");h.textContent=out.totalGroups+" candidate duplicate groups · "+out.totalEntries+" entries";box.append(h);const note=document.createElement("p");note.className="hint";note.textContent=out.note+" Matches require normalized title, artist, duration and exact file size; review before deleting.";box.append(note);if(!out.groups.length){const p=document.createElement("p");p.textContent="No likely duplicates found.";box.append(p)}for(const group of out.groups){const g=document.createElement("div");g.className="section";for(const song of group.songs){const p=document.createElement("div");p.className="row";const label=document.createElement("span");label.textContent=song.title+" · "+(song.artist||"Unknown artist")+" · "+song.peerId+" · message "+song.msgId;const pick=document.createElement("button");pick.textContent="Inspect";pick.onclick=()=>showSongDetails(song.id);p.append(label,pick);g.append(p)}box.append(g)}}catch(e){box.textContent="Duplicate scan failed: "+e.message}}
function resetSongPage(){songPage=1;loadSongs()}
$("#libraryRefresh").onclick=loadSongs;$("#findDuplicates").onclick=findDuplicates;$("#clearSongFilters").onclick=()=>{["songSearch","minSize","maxSize","minDuration","maxDuration"].forEach(id=>$("#"+id).value="");$("#songFormat").value="all";$("#songSource").value="";$("#songSort").value="title";resetSongPage()};$("#songSearch").oninput=()=>{clearTimeout(songDebounce);songDebounce=setTimeout(resetSongPage,250)};["songFormat","songSource","songSort","minSize","maxSize","minDuration","maxDuration"].forEach(id=>$("#"+id).onchange=resetSongPage);
$("#songPrev").onclick=()=>{if(songPage>1){songPage--;loadSongs()}};$("#songNext").onclick=()=>{if(songPage<songPages){songPage++;loadSongs()}};
$("#selectPage").onclick=()=>{for(const s of songRows)selectedSongs.add(s.id);loadSongs()};
$("#deleteSelected").onclick=async()=>{const ids=[...selectedSongs];if(!ids.length)return $("#songStatus").textContent="Select at least one song.";if(ids.length>5000)return $("#songStatus").textContent="Select at most 5,000 entries per delete operation.";if(!confirm("Delete "+ids.length+" selected index entr"+(ids.length===1?"y":"ies")+"? Telegram messages and audio files will NOT be deleted."))return;try{const out=await api("songs",{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({ids})});selectedSongs.clear();$("#songStatus").textContent="Deleted "+num(out.removed)+" index entries. Telegram files are untouched.";await loadSongs();await refresh()}catch(e){$("#songStatus").textContent=e.message}};
$("#deleteFormat").onclick=async()=>{const f=$("#songFormat").value;if(f==="all")return $("#songStatus").textContent="Choose one specific audio format first.";if(!confirm("Delete every indexed "+f.toUpperCase()+" entry from all sources? Telegram files will NOT be deleted."))return;try{const out=await api("songs",{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({format:f})});selectedSongs.clear();$("#songStatus").textContent="Deleted "+num(out.removed)+" "+f.toUpperCase()+" index entries. Telegram files are untouched.";await loadSongs();await refresh()}catch(e){$("#songStatus").textContent=e.message}};
$("#reindexSelected").onclick=async()=>{const ids=[...selectedSongs];if(!ids.length)return $("#songStatus").textContent="Select songs to re-index.";if(ids.length>500)return $("#songStatus").textContent="Select at most 500 songs per re-index operation.";try{const out=await api("songs/reindex",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ids})});$("#songStatus").textContent="Re-indexed "+num(out.indexed)+" songs; "+num(out.missing)+" unavailable.";await loadSongs();await refresh()}catch(e){$("#songStatus").textContent=e.message}};
$("#exportSongsJson").onclick=async()=>{try{const params=new URLSearchParams({q:$("#songSearch").value,format:$("#songFormat").value,source:$("#songSource").value,sort:$("#songSort").value,minSize:String((Number($("#minSize").value)||0)*1024*1024),maxSize:String((Number($("#maxSize").value)||0)*1024*1024),minDuration:$("#minDuration").value,maxDuration:$("#maxDuration").value,page:"1",limit:"100"});let j=await api("songs?"+params);const all=[...j.songs];for(let p=2;p<=j.pages;p++){params.set("page",String(p));j=await api("songs?"+params);all.push(...j.songs)}const blob=new Blob([JSON.stringify({exportedAt:new Date().toISOString(),total:all.length,songs:all},null,2)],{type:"application/json"});const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="teleflac-library.json";a.click();URL.revokeObjectURL(url);$("#songStatus").textContent="Exported "+num(all.length)+" songs as JSON."}catch(e){$("#songStatus").textContent="JSON export failed: "+e.message}};$("#exportSongs").onclick=async()=>{try{const params=new URLSearchParams({q:$("#songSearch").value,format:$("#songFormat").value,source:$("#songSource").value,sort:$("#songSort").value,minSize:String((Number($("#minSize").value)||0)*1024*1024),maxSize:String((Number($("#maxSize").value)||0)*1024*1024),minDuration:$("#minDuration").value,maxDuration:$("#maxDuration").value,page:"1",limit:"100"});const all=[];let j=await api("songs?"+params);all.push(...j.songs);for(let p=2;p<=j.pages;p++){params.set("page",String(p));j=await api("songs?"+params);all.push(...j.songs)}const cols=["title","artist","album","format","size","duration","source","peerId","msgId","date","id","fileName"];const csv=[cols.join(","),...all.map(x=>cols.map(k=>'"'+String(x[k]??"").replace(/"/g,'""')+'"').join(","))].join("\\n");const url=URL.createObjectURL(new Blob([csv],{type:"text/csv"})),a=document.createElement("a");a.href=url;a.download="teleflac-library.csv";a.click();URL.revokeObjectURL(url)}catch(e){$("#songStatus").textContent=e.message}};
function budgetUpdate(){if(!stats)return;const gb=Number($("#budget").value),used=Number(stats.bytesServed)||0,rem=gb>0?Math.max(0,gb*1024**3-used):null;$("#remaining").textContent=rem===null?"Not configured":fmt(rem)+" estimated";$("#budgetNote").textContent=rem===null?"Set your monthly allowance to calculate an estimate.":"Based on "+gb+" GB minus "+fmt(used)+" measured since process start. Counter resets on restart.";$("#budgetBar").style.width=gb>0?Math.min(100,used/(gb*1024**3)*100)+"%":"0%";$("#budgetBar").style.background=gb>0&&used/(gb*1024**3)>.85?"#f6c66b":""}
function renderStats(j){stats=j;$("#songs").textContent=num(j.indexedSongs);$("#librarySize").textContent=fmt(j.indexedBytes);$("#played").textContent=num(j.uniqueSongsStreamed);$("#sourceCount").textContent=num(j.channels?.length);$("#sent").textContent=fmt(j.bytesServed);$("#streams").textContent=num(j.completedStreams)+" / "+num(j.streamRequests);$("#searches").textContent=num(j.searchRequests);$("#uptime").textContent=dur(j.uptimeMs);$("#completed").textContent=num(j.completedStreams);$("#interrupted").textContent=num(j.interruptedStreams);$("#indexState").textContent=j.scan?.active?"Scanning":"Idle";const sc=j.scan||{},p=Math.max(0,Math.min(100,Number(sc.percent)||0));$("#scanPercent").textContent=sc.active||p===100?p+"%":"—";$("#scanBar").style.width=p+"%";$("#scanMessage").textContent=sc.message||"No scan active";$("#scanDetail").textContent=(sc.channel?sc.channel+" · ":"")+(sc.checked?num(sc.checked)+" posts checked":"")+(sc.pass?" · pass "+sc.pass:"");const ok=!!j.ready&&j.telegramConnected!==false;$("#healthdot").className="dot "+(ok?"ok":"bad");$("#health").textContent=ok?"Telegram connected":"Telegram starting / reconnecting";$("#telegram").textContent=ok?"Connected":"Disconnected";$("#backup").textContent=j.snapshotSaved?"Snapshot saved":"Snapshot pending";$("#snapshot").textContent=j.snapshotSaved?"Available":"Not confirmed";$("#storageAudio").textContent=fmt(j.indexedBytes);$("#storageRecords").textContent=num(j.indexedSongs);$("#diagTelegram").textContent=ok?"Connected":"Disconnected";$("#diagReady").textContent=j.ready?"Yes":"No";$("#diagSnapshot").textContent=j.snapshotSaved?"Saved":"Not confirmed";$("#diagUptime").textContent=dur(j.uptimeMs);events(j.recent,$("#recent"));events(j.recent,$("#allActivity"));budgetUpdate()}
let loading=false;async function refresh(){if(loading)return;loading=true;$("#health").textContent="Refreshing…";try{const results=await Promise.allSettled([api("stats"),api("channels")]);const statsResult=results[0],channelsResult=results[1];if(statsResult.status==="fulfilled"){renderStats(statsResult.value)}else{$("#healthdot").className="dot bad";$("#health").textContent="Stats API error";$("#scanMessage").textContent=statsResult.reason.message}if(channelsResult.status==="fulfilled"){channels=channelsResult.value.channels||[];renderChannels()}else if(statsResult.status==="fulfilled"){$("#health").textContent="Sources API error";$("#addStatus").textContent=channelsResult.reason.message}}catch(e){$("#healthdot").className="dot bad";$("#health").textContent="Manager API error";$("#scanMessage").textContent=e.message}finally{loading=false}}
$("#refresh").onclick=refresh;$("#sourceRefresh").onclick=refresh;$("#activityRefresh").onclick=refresh;$("#sourceSearch").oninput=renderChannels;$("#sourceSort").onchange=renderChannels;
$("#add").onsubmit=async e=>{e.preventDefault();const btn=$("#submit");btn.disabled=true;$("#addStatus").textContent="Resolving source and saving configuration…";try{const r=await api("channels",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({channel:$("#channel").value.trim(),initialMode:$('input[name="initialMode"]:checked')?.value||"all"})});$("#addStatus").textContent=r.added?"Source added. Initial scan starting; future uploads are indexed without popularity filters.":"Already configured.";$("#channel").value="";await refresh()}catch(err){$("#addStatus").textContent=err.message}finally{btn.disabled=false}};
$("#scanNow").onclick=async()=>{const b=$("#scanNow");b.disabled=true;b.textContent="Queueing…";try{const r=await api("scan",{method:"POST"});b.textContent=r.queued?"Scan queued":"Scan started";await refresh()}catch(e){$("#addStatus").textContent=e.message;b.textContent="Scan unavailable"}setTimeout(()=>{b.disabled=false;b.textContent="▶ Scan for new songs"},2200)};
$("#budget").value=localStorage.getItem("teleflac-bandwidth-budget-gb")||"";$("#saveBudget").onclick=()=>{localStorage.setItem("teleflac-bandwidth-budget-gb",$("#budget").value);budgetUpdate()};$("#budget").oninput=budgetUpdate;
$("#export").onclick=()=>{if(!stats)return;const blob=new Blob([JSON.stringify({generatedAt:new Date().toISOString(),stats,channels,notice:"Process-local counters reset on restart. No Telegram credentials or manager secret included."},null,2)],{type:"application/json"}),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="teleflac-report-"+new Date().toISOString().slice(0,10)+".json";a.click();URL.revokeObjectURL(url)};
refresh();setInterval(refresh,6000);
</script></body></html>`;
 
