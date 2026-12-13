import crypto from "node:crypto";
import { createApp } from "./app.js";
import { TelegramSource } from "./telegram.js";

// Each setting accepts its own name or an alias, so it also runs on a service that already has
// TELEGRAM_* / URL_SECRET variables set.
const ALIASES = {
  ADDON_SECRET: ["URL_SECRET"],
  TG_API_ID: ["TELEGRAM_API_ID"],
  TG_API_HASH: ["TELEGRAM_API_HASH"],
  TG_SESSION: ["TELEGRAM_SESSION_STRING"],
  TG_CHANNELS: ["TELEGRAM_CHANNEL", "TELEGRAM_CHANNELS"],
};
const need = (k) => {
  const v = [k, ...(ALIASES[k] || [])].map((n) => process.env[n]).find(Boolean);
  if (!v) { console.error(`[CONFIG ERROR] Missing setting: ${k}${ALIASES[k] ? ` (or ${ALIASES[k].join(" / ")})` : ""}`); process.exit(1); }
  return v;
};

// OPEN_ACCESS=1 serves plain links (/manifest.json, /search, /stream/:id) with no secret in the URL.
// Anyone who has the link can then search and stream the channel through your Telegram account.
const openAccess = /^(1|true|yes)$/i.test(process.env.OPEN_ACCESS || "");
const secret = openAccess ? "" : need("ADDON_SECRET");
if (!openAccess && secret.length < 16) { console.error("[CONFIG ERROR] ADDON_SECRET must be at least 16 characters"); process.exit(1); }
// Signs the /media links. Stable across restarts: derived from the addon secret, or from the session
// string in open mode (so stream links from before a sleep still play).
const mediaSecret = process.env.MEDIA_SECRET ||
  crypto.createHmac("sha256", secret || need("TG_SESSION")).update("bitchord-telegram-media").digest("hex");

const source = new TelegramSource({
  apiId: Number(need("TG_API_ID")),
  apiHash: need("TG_API_HASH"),
  session: need("TG_SESSION"),
  channels: need("TG_CHANNELS").split(",").map((s) => s.trim()).filter(Boolean),
  indexLimit: Number(process.env.TG_INDEX_LIMIT || 0), // 0 = whole channel
  dataDir: process.env.DATA_DIR || "", // optional persistent disk path, e.g. /data
  refreshMinutes: Number(process.env.TG_REFRESH_MINUTES || 30),
});

const publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "";
console.log("[Startup] Initializing TeleFLAC HTTP service…");
const app = createApp(source, { secret, mediaSecret, publicUrl });
const port = Number(process.env.PORT || 8787);

// Listen first so Render's health check passes while Telegram connects.
app.listen(port, () => console.log(`[HTTP Ready] Listening on port ${port}${openAccess ? " · open access" : ""}`));
source.start().then(() => {
  console.log("[Addon Ready] Telegram music source initialized");
  const host = publicUrl || "https://<your-service>.onrender.com";
  console.log(`[Addon] BitChord manifest: ${host}${openAccess ? "" : "/<ADDON_SECRET>"}/manifest.json`);
}).catch((e) => { console.error("[Startup Failed]", e.message); process.exit(1); });
