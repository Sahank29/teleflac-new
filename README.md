# BitChord Telegram Addon

A [BitChord addon](https://bitchord.kushagrasingh.in/docs) that searches and plays audio from **your own Telegram channels**, in original quality (no transcoding, seeking works). It is the server-side version of the on-device "Unofficial Telegram music" Morphe patch, so you add a link in BitChord instead of patching the APK.

Routes: `GET /<secret>/manifest.json`, `/<secret>/search?q=`, `/<secret>/stream/{id}`, signed `/media/{id}` for audio bytes, `/health`, and the protected channel manager at `/<secret>/manage`.

## 1. Get a session (on your own computer)

1. Create an API ID and hash at https://my.telegram.org/apps.
2. `npm install && npm run login` and follow the prompts. It prints `TG_SESSION=...`.
3. Optional: `TG_API_ID=... TG_API_HASH=... TG_SESSION=... npm run channels` lists your chats with ids for `TG_CHANNELS`.

**The session string is full access to your Telegram account.** Never commit it or paste it into chats or issues. Revoke it any time in Telegram under Settings → Devices.

## 2. Push to GitHub

```bash
cd bitchord-telegram-addon
git init -b main
git add .
git commit -m "BitChord Telegram addon"
git remote add origin https://github.com/<you>/bitchord-telegram-addon.git
git push -u origin main
```

## 3. Deploy on Render

Render dashboard → **New → Web Service** → pick this repo (it builds the `Dockerfile`). Add environment variables: `TG_API_ID`, `TG_API_HASH`, `TG_SESSION`, `TG_CHANNELS` (comma separated: `@name`, `t.me/name`, numeric id, or exact chat title) and `ADDON_SECRET` (at least 16 random characters). Health check path: `/health`.

## 4. Manage channels and inspect activity

Open `https://<your-service>.onrender.com/<ADDON_SECRET>/manage` in a browser. Enter a numeric channel ID, `@username`, or `t.me` link and select **Add channel**. The service resolves it, saves the channel list in Telegram Saved Messages, and starts indexing it. Added channels are restored after a Render restart. Keep the secret path private.

Render app logs use readable bracketed events rather than raw JSON. They cover startup, Telegram connection and reconnects, channel configuration, cache loading/saving, snapshot restore/export/upload/cleanup, initial and incremental indexing, local and Telegram searches, stream setup, byte-range playback progress, completion, interruption, and errors. Long-running operations show percentages when a reliable total is available; otherwise they show processed counts instead of misleading percentages. Search results include track names, artists, and file sizes.

## 5. Add to BitChord

Settings → Sources → **Add an addon** → paste:

```
https://<your-service>.onrender.com/<ADDON_SECRET>/manifest.json
```

The secret in the path is the only access control, so treat the URL like a password. Rotate it by changing `ADDON_SECRET` and re-adding the link.

## Docker / existing services

A `Dockerfile` is included. The server also reads `URL_SECRET`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_STRING` and `TELEGRAM_CHANNEL` as aliases for `ADDON_SECRET`, `TG_API_ID`, `TG_API_HASH`, `TG_SESSION` and `TG_CHANNELS`. The session must be a GramJS/Telethon string session (not Pyrogram).

## Waking from sleep (free plan)

Render wakes a sleeping service on the first request, but a cold start takes 30–60 s and BitChord waits only ~10 s per source, so the first search after a sleep can be skipped. Two things cover this:

- The server answers `503` with `Retry-After` while Telegram is still connecting (and waits up to 8 s for it), and rebuilds a track from its id after a restart, so a stream link from before the sleep still plays.
- `.github/workflows/keepalive.yml` pings `/health` every 10 minutes. The workflow defaults to this service URL, so no GitHub secret is required. Optionally, add a repo secret `ADDON_URL` containing either the service base URL or the full BitChord addon manifest URL; the workflow extracts the host and pings the public `/health` endpoint. An external pinger such as UptimeRobot should also target `https://<your-service>.onrender.com/health`, not the secret manifest URL. One always-awake free service uses about 744 of Render's 750 free hours a month. GitHub pauses scheduled workflows after 60 days without repo activity, so push any commit to restart them.

## Notes

- First start indexes all available audio files per channel by default (`TG_INDEX_LIMIT=0`); set a positive `TG_INDEX_LIMIT` to cap indexing per channel. Until it finishes, searches fall back to Telegram's own search. The free Render plan sleeps when idle and re-indexes on wake; `starter` avoids that.
- Not ported from the patch (they need the phone or TDLib): cue-sheet splitting, zip albums, fake-lossless detection, in-app settings, Keystore storage, cover art.
- The addon does not set `bitchordAuth`, so BitChord shows a small "Outdated addon" note. The secret URL is the protection. See the docs' "Addon auth" section to add the official verifier.
- `npm test` runs a smoke test against a fake source. The Telegram layer has not been run against a live account here, so check `/health` and the Render logs on first deploy.

MIT. See `LICENSE` and `NOTICE.md`.
