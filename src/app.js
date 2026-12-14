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
  app.use(express.json({ limit: "2kb" }));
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
 
  app.get("/", (_req, res) => res.set("Cache-Control", "no-store").type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TeleFLAC</title><style>:root{color-scheme:dark;font:15px system-ui;background:#090d14;color:#e8eef8}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}.panel{width:min(560px,100%);background:#121a27;border:1px solid #29384d;border-radius:20px;padding:28px;box-shadow:0 20px 70px #0008}h1{font-size:27px;margin:0 0 5px}.muted{color:#9cabc0;margin:0 0 24px}.status{display:flex;align-items:center;gap:10px;padding:14px;background:#0b121e;border:1px solid #29384d;border-radius:12px;margin:18px 0}.dot{width:10px;height:10px;border-radius:50%;background:#e5a93d}.dot.ok{background:#45ce91}.stats{display:grid;grid-template-columns:1fr 1fr;gap:10px}.stat{padding:14px;background:#0b121e;border-radius:12px}.value{font-size:22px;font-weight:700}.label{font-size:12px;color:#9cabc0}.scan{margin-top:14px;padding:14px;background:#0b121e;border:1px solid #29384d;border-radius:12px}.scanhead{display:flex;justify-content:space-between;gap:12px;align-items:center}.scantrack{height:9px;background:#263449;border-radius:99px;overflow:hidden;margin-top:11px}.scanbar{height:100%;width:0;background:#60a5fa;transition:width .35s}.scanmeta{font-size:12px;color:#9cabc0;margin-top:8px}.links{display:flex;gap:12px;flex-wrap:wrap;margin:18px 0 24px}a{color:#a9c9ff}form{border-top:1px solid #29384d;padding-top:20px}label{display:block;margin-bottom:9px;font-weight:600}input{width:100%;padding:13px;background:#0b121e;border:1px solid #394a63;border-radius:10px;color:white;font:inherit}button{margin-top:10px;padding:12px 17px;border:0;border-radius:10px;background:#dbeafe;color:#111827;font-weight:700;cursor:pointer}small{display:block;color:#9cabc0;margin-top:10px}</style></head><body><main class="panel"><h1>TeleFLAC</h1><p class="muted">Your Telegram-powered BitChord music source</p><div class="status"><span id="dot" class="dot"></span><span id="state">Checking service…</span></div><div class="stats"><div class="stat"><div id="songs" class="value">—</div><div class="label">Indexed songs</div></div><div class="stat"><div id="channels" class="value">—</div><div class="label">Configured channels</div></div></div><section class="scan"><div class="scanhead"><strong>Index scan progress</strong><strong id="scanpercent">—</strong></div><div class="scantrack"><div id="scanbar" class="scanbar"></div></div><div id="scanmeta" class="scanmeta">Waiting for scan status…</div></section><div class="links"><a href="/health">Health JSON</a></div><form id="manager"><label for="secret">Open channel manager</label><input id="secret" type="password" autocomplete="off" placeholder="Enter your current addon secret" required><button type="submit">Open manager</button><small>Your secret is used only to open the protected manager. Never share it in chat.</small></form></main><script>async function refresh(){try{const r=await fetch("/health",{cache:"no-store"});if(!r.ok)throw Error("HTTP "+r.status);const j=await r.json();document.querySelector("#dot").className="dot"+(j.ready?" ok":"");document.querySelector("#state").textContent=j.ready?"Service online · Telegram ready":"Service online · Telegram is starting";document.querySelector("#songs").textContent=Number(j.indexed||0).toLocaleString();document.querySelector("#channels").textContent=j.channels??"—";const scan=j.scan||{};const pct=Math.max(0,Math.min(100,Number(scan.percent)||0));document.querySelector("#scanpercent").textContent=scan.active?pct+"%":(scan.percent===100?"100%":"—");document.querySelector("#scanbar").style.width=pct+"%";document.querySelector("#scanmeta").textContent=[scan.channel||"",scan.pass?"pass "+scan.pass+"/2":"",scan.message||"No scan has started",scan.total?Number(scan.checked||0).toLocaleString()+" / "+Number(scan.total).toLocaleString()+" audio posts":""].filter(Boolean).join(" · ")}catch(e){document.querySelector("#state").textContent="Health check failed: "+e.message}}refresh();setInterval(refresh,3000);document.querySelector("#manager").addEventListener("submit",e=>{e.preventDefault();const s=document.querySelector("#secret").value.trim();if(s)location.href="/"+encodeURIComponent(s)+"/manage"});</script></body></html>`));
  app.get("/health", (_req, res) => res.set("Cache-Control", "no-store").json({ ok: true, ready: source.ready, indexed: source.size, channels: source.listChannels?.().length ?? undefined, scan: source.scanProgress || { active: false, percent: 0, message: "Scan status unavailable" } }));
 
  // ---- audio bytes (signed, short-lived; the player sends no BitChord headers) ----
  const media = async (req, res) => {
    const id = req.params.id;
    if (!(await waitReady(res))) return;
    if (!mediaAllowed(mediaSecret, id, req.query.exp, req.query.sig)) { log("playback_rejected", { trackId: id, reason: "invalid_or_expired_signature" }); return notFound(res); }
    const rec = await source.get(id).catch((e) => { log("track_lookup_failed", { error: e.message }, true); return null; });
    if (!rec) { log("playback_not_found", { reason: "track is not indexed" }); return notFound(res); }
    log("playback_started", { title: rec.title, artist: rec.artist, size: rec.size, range: req.headers.range || "full", method: req.method });
 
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
 
  if (secret) {
    const guard = (req, res, next) => (safeEqual(req.params.secret, secret) ? next() : notFound(res));
    app.get("/:secret/manage", guard, (_req, res) => res.set("Cache-Control", "no-store").type("html").send(MANAGE_HTML));
    app.get("/:secret/admin/channels", guard, (_req, res) => res.set("Cache-Control", "no-store").json({ channels: source.listChannels(), indexed: source.size }));
    app.post("/:secret/admin/channels", guard, async (req, res) => {
      const channel = String(req.body?.channel || "").trim();
      const initialMode = req.body?.initialMode === "popular" ? "popular" : "all";
      if (!channel || channel.length > 200) return res.status(400).json({ error: "Enter a channel ID, @username, or t.me link (max 200 characters)." });
      log("channel_management_started", { ref: channel });
      try { const result = await source.addChannel(channel, initialMode); log("channel_management_result", result); res.status(result.added ? 201 : 200).json({ ...result, initialMode }); }
      catch (e) { log("channel_add_failed", { ref: channel, error: e.message }, true); res.status(400).json({ error: e.message }); }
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
 
const MANAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Telegram Music · Channels</title><style>
:root{color-scheme:dark;font:15px system-ui;background:#0b0d12;color:#edf0f7}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}.panel{width:min(620px,100%);background:#141923;border:1px solid #293244;border-radius:18px;padding:24px;box-shadow:0 18px 60px #0007}h1{font-size:22px;margin:0 0 6px}.sub{color:#9ba8bb;margin:0 0 24px}.field{display:flex;gap:10px;flex-wrap:wrap}input{flex:1;min-width:220px;background:#0d121b;border:1px solid #354158;border-radius:10px;color:#fff;padding:13px}button{border:0;border-radius:10px;background:#dce7ff;color:#111827;font-weight:700;padding:0 18px;min-height:44px;cursor:pointer}button:disabled{opacity:.5}.status{min-height:24px;color:#a8c7ff;margin:12px 0}ul{list-style:none;padding:0;margin:18px 0 0}li{padding:12px 0;border-top:1px solid #293244;overflow-wrap:anywhere}.meta{color:#8f9bb0;font-size:13px;margin-top:3px}.count{color:#b8c5d9;font-size:13px;margin-top:18px}</style></head><body><main class="panel"><h1>Telegram Music · Channel manager</h1><p class="sub">Add a Telegram channel or group to your indexed music library.</p><form id="add"><div class="field"><input id="channel" name="channel" placeholder="-1001234567890, @username, or t.me link" required maxlength="200"><button id="submit">Add channel</button></div><fieldset style="border:1px solid #354158;border-radius:12px;margin-top:14px;padding:14px"><legend>Initial indexing for this channel</legend><label style="display:flex;gap:9px;align-items:flex-start;margin:8px 0;font-weight:400"><input style="min-width:0;width:auto;margin:3px 0 0" type="radio" name="initialMode" value="all" checked><span><b>Index all audio</b><br><small>Keep every valid audio post, without popularity filters.</small></span></label><label style="display:flex;gap:9px;align-items:flex-start;margin:8px 0;font-weight:400"><input style="min-width:0;width:auto;margin:3px 0 0" type="radio" name="initialMode" value="popular"><span><b>Use previous popularity filter once</b><br><small>Keep songs with more than 5 reactions OR views above this channel’s average. After this first scan, all new audio is indexed without filters.</small></span></label></fieldset></form><div id="status" class="status" role="status"></div><h2>Configured channels</h2><ul id="channels"><li>Loading…</li></ul><div id="count" class="count"></div></main><script>
const list=document.querySelector("#channels"),status=document.querySelector("#status"),count=document.querySelector("#count"),button=document.querySelector("#submit");async function refresh(){const r=await fetch("./admin/channels");if(!r.ok)throw new Error("Could not load channel list ("+r.status+")");const j=await r.json();list.replaceChildren();for(const c of j.channels){const li=document.createElement("li"),name=document.createElement("div"),meta=document.createElement("div");name.textContent=c.title||c.ref;meta.className="meta";meta.textContent=c.ref+(c.peerId?" · "+c.peerId:"");const remove=document.createElement("button");remove.textContent="Remove";remove.style.marginLeft="12px";remove.addEventListener("click",async()=>{if(!confirm("Remove this channel and all its indexed songs?"))return;remove.disabled=true;status.textContent="Removing channel and updating index…";try{const r=await fetch("./admin/channels/"+encodeURIComponent(c.peerId||c.ref),{method:"DELETE"});const j=await r.json();if(!r.ok)throw new Error(j.error||"Could not remove channel");status.textContent="Channel removed.";await refresh()}catch(e){status.textContent=e.message;remove.disabled=false}});li.append(name,meta,remove);list.append(li)}if(!j.channels.length){const li=document.createElement("li");li.textContent="No channels configured";list.append(li)}count.textContent=j.channels.length+" channel(s) · "+Number(j.indexed||0).toLocaleString()+" indexed songs"}document.querySelector("#add").addEventListener("submit",async e=>{e.preventDefault();button.disabled=true;status.textContent="Resolving channel and saving configuration…";try{const r=await fetch("./admin/channels",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({channel:document.querySelector("#channel").value.trim(),initialMode:document.querySelector('input[name="initialMode"]:checked')?.value||"all"})});const j=await r.json();if(!r.ok)throw new Error(j.error||"Could not add channel");status.textContent=j.added?(j.initialMode==="popular"?"Added. Running the one-time popularity-filtered initial scan; future songs will all be indexed.":"Added. Indexing all audio; future songs will all be indexed."):"Already configured.";document.querySelector("#channel").value="";await refresh()}catch(err){status.textContent=err.message}finally{button.disabled=false}});refresh().catch(e=>{list.textContent=e.message});</script></body></html>`;
 
