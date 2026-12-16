# Telegram Music Addon for BitChord

A self-hosted server-side add-on that lets [BitChord](https://bitchord.kushagrasingh.in/docs) search for and play audio from Telegram chats and channels available to your own Telegram account.

Instead of modifying BitChord or installing a patched mobile app, you deploy this service and add its private manifest URL to BitChord.

## How it works

1. You connect the service to Telegram using a Telegram API ID, API hash, and your own session string.
2. You configure the chats and channels that the service should use.
3. The service indexes audio files and keeps track information for searching.
4. BitChord sends a search request to the add-on.
5. The add-on returns matching tracks and provides stream URLs.
6. When BitChord plays a track, the service delivers the audio and supports HTTP byte-range requests, so the player can request portions of the file rather than requiring a complete download first.

The service is designed to stream the original Telegram audio without transcoding.

## Main features

- Search audio in configured Telegram chats and channels.
- Index audio files and retain track information for later searches.
- Add and manage channels through a protected web manager.
- Restore the configured channel list after a service restart.
- Fall back to Telegram's own search while indexing is incomplete.
- Stream original audio and forward HTTP Range requests for seeking and partial playback.
- Rebuild a track from its ID after a service restart.
- Show readable activity in Render logs, including indexing, searches, streaming progress, and errors.
- Display percentage progress when a reliable total is available; otherwise, show processed counts rather than a misleading percentage.

## Before you start

You need:

- A Telegram account that can access the chats/channels you want to use.
- A Telegram API ID and API hash from [my.telegram.org/apps](https://my.telegram.org/apps).
- A server to run the add-on. This repository includes a Dockerfile and is documented for deployment on Render.
- A private add-on secret that you will use in the service URL.

**Important:** The Telegram session string grants access to your Telegram account. Treat it like a password. Never put it in GitHub, screenshots, public logs, chat messages, or issue reports.

## Complete setup checklist

- [ ] Create a Telegram API ID and API hash.
- [ ] Generate a TG_SESSION from the login helper on your own computer.
- [ ] Identify at least one Telegram chat/channel and add it to TG_CHANNELS.
- [ ] Choose an ADDON_SECRET of at least 16 characters.
- [ ] Deploy the service with all required environment variables.
- [ ] Mount a persistent disk and set DATA_DIR=/data if you need a local index cache on Render.
- [ ] Confirm /health reports ready=true.
- [ ] Open the protected manager and verify the expected sources and indexed tracks.
- [ ] Add /YOUR-ADDON-SECRET/manifest.json to BitChord.
- [ ] Search and play one track to verify streaming and seeking.
- [ ] Enable the keep-alive workflow or an external uptime monitor if you use Render's free tier.

## 1. Create your Telegram session

Do this on your own computer, not in a public online terminal.

1. Open [my.telegram.org/apps](https://my.telegram.org/apps) and create or view your Telegram API application.
2. Clone this repository and open its project directory.
3. Install the project dependencies:

   ```bash
   npm install
   ```

4. Run the login helper:

   ```bash
   npm run login
   ```

5. Follow the prompts. The helper prints a `TG_SESSION` value when login is complete.
6. Store that value somewhere private. You will add it to your hosting provider as a secret environment variable.

To list the chats available to the logged-in account, you can run:

```bash
TG_API_ID=your_api_id TG_API_HASH=your_api_hash TG_SESSION=your_session npm run channels
```

Use the chat IDs or usernames shown by the helper when configuring sources. Do not publish your session string.

## 2. Configure the service

The service reads the following environment variables:

| Variable | Required? | Purpose |
| --- | --- | --- |
| `TG_API_ID` | Yes | Telegram API ID from my.telegram.org |
| `TG_API_HASH` | Yes | Telegram API hash from my.telegram.org |
| `TG_SESSION` | Yes | Your Telegram session string |
| `TG_CHANNELS` | Yes | Comma-separated initial list of chats/channels |
| `ADDON_SECRET` | Yes, unless `OPEN_ACCESS=1` | Private secret used in protected add-on URLs; use at least 16 random characters |
| `TG_INDEX_LIMIT` | No | Maximum number of items to index per channel; default `0` means no configured cap |
| `TG_REFRESH_MINUTES` | No | Minutes between incremental source refreshes; default `30` |
| `DATA_DIR` | No | Directory for the local index cache; use `/data` with a Render persistent disk |
| `PUBLIC_URL` | No | Public service base URL used in startup logs and returned links; Render's `RENDER_EXTERNAL_URL` is detected automatically |
| `MEDIA_SECRET` | No | Stable secret for signing media URLs; if omitted, it is derived from `ADDON_SECRET` or `TG_SESSION` |
| `PORT` | No | HTTP listen port; default `8787` |
| `OPEN_ACCESS=1` | No | Removes URL-secret protection and exposes `/manifest.json`, `/search`, and `/stream/:id`; use only on a trusted/private network |

For `TG_CHANNELS`, supported entries include a public `@username`, a `t.me` link, a numeric chat ID, or an exact chat title.

The service also accepts these compatibility aliases:

| Alias | Same as |
| --- | --- |
| `URL_SECRET` | `ADDON_SECRET` |
| `TELEGRAM_API_ID` | `TG_API_ID` |
| `TELEGRAM_API_HASH` | `TG_API_HASH` |
| `TELEGRAM_SESSION_STRING` | `TG_SESSION` |
| `TELEGRAM_CHANNEL` | `TG_CHANNELS` |
| `TELEGRAM_CHANNELS` | `TG_CHANNELS` |

The session must be a GramJS/Telethon-style string session, not a Pyrogram session string.

## 3. Deploy on Render

1. Push this repository to your GitHub account.
2. Open the [Render dashboard](https://dashboard.render.com/).
3. Choose **New → Web Service** and connect this repository.
4. Let Render use the repository's included `Dockerfile`.
5. Add the environment variables from the table above in the service's **Environment** settings.
6. Set the health check path to:

   ```
   /health
   ```

7. Deploy the service and wait for it to finish starting.
8. Open the service's `/health` endpoint to check its status.

Do not put Telegram credentials or the add-on secret in source files. Add them through Render's environment-variable/secret settings.

### Optional persistent disk

Without a persistent disk, the service falls back to a temporary cache and may rebuild or import the index after restarts. To keep a local cache:

1. In Render, add a disk to the Web Service.
2. Choose a mount path such as `/data`.
3. Set `DATA_DIR=/data`.
4. Redeploy the service.

The configured channel list is also restored from Telegram Saved Messages, so the persistent disk is a cache optimization rather than the only source of configured channels.

## 4. Add or manage Telegram sources

Open the manager page in your browser:

```
https://YOUR-SERVICE.onrender.com/YOUR-ADDON-SECRET/manage
```

Replace the placeholders with your Render service hostname and the exact `ADDON_SECRET` value.

In the manager, enter a numeric chat ID, a public `@username`, or a `t.me` link, then choose **Add channel**. The service resolves the source, saves the channel list in Telegram Saved Messages, and begins indexing it. The saved list is restored after a Render restart.

Keep the manager URL private because the secret is part of its path.

## Dashboard

The protected manager provides a clear view of your TeleFLAC instance and the tools needed to maintain it.

### Overview

View indexed song counts, library size, streaming activity, source totals, uptime, and indexing progress at a glance.

![TeleFLAC dashboard overview](docs/screenshots/overview.png)

### Sources and indexing

Add Telegram channels or chats by ID, username, or `t.me` link. Choose the initial indexing mode and refresh the configured source list.

![TeleFLAC Telegram sources manager](docs/screenshots/sources.png)

### Music library

Search and filter indexed tracks, export CSV or JSON reports, find duplicates, re-index selected pages, and remove entries that are no longer needed.

![TeleFLAC indexed music library](docs/screenshots/music-library.png)

### Activity and diagnostics

Monitor successful searches and failed streams, review recent playback events, and confirm whether the service is currently indexing.

![TeleFLAC activity and diagnostics](docs/screenshots/activity.png)

### Usage settings

Set a monthly outbound bandwidth allowance, estimate the remaining bandwidth, and choose indexing behavior for scheduled scans and new uploads.

![TeleFLAC usage settings](docs/screenshots/usage-settings.png)

## 5. Add the service to BitChord

In BitChord:

1. Open **Settings**.
2. Go to **Sources**.
3. Choose **Add an addon**.
4. Paste your manifest URL:

   ```
   https://YOUR-SERVICE.onrender.com/YOUR-ADDON-SECRET/manifest.json
   ```

5. Save the source and search for a track.

The add-on's secret URL is its access protection. Anyone who has the complete URL may be able to use the service, so do not share it publicly.

## Verify the deployment

Before adding the source to BitChord, verify the service directly:

```text
https://YOUR-SERVICE.onrender.com/health
https://YOUR-SERVICE.onrender.com/YOUR-ADDON-SECRET/manifest.json
https://YOUR-SERVICE.onrender.com/YOUR-ADDON-SECRET/search?q=test
```

If `health` reports `ready: true`, the Telegram client is connected. `indexed` and `channels` show the current library size and source count. A successful search response is evidence that Telegram and the add-on search route are working.

## Logs and progress

The service writes readable events to the Render service logs. Events include:

- Startup, Telegram connection, and reconnect attempts.
- Channel configuration and source restoration.
- Cache and snapshot loading/saving.
- Initial and incremental indexing.
- Search requests and search results.
- Stream setup, byte-range progress, completion, interruption, and errors.

Long-running operations show a percentage when the total amount of work is known. If the total is not known, logs show processed counts instead. Search log entries can include track names, artists, and file sizes.

To inspect activity, open your service in Render and select **Logs**.

## How indexing behaves

- On first start, the service indexes audio files in configured channels.
- By default, `TG_INDEX_LIMIT=0` means there is no per-channel indexing cap. Set a positive number to limit how many items are indexed per channel.
- While indexing is incomplete, searches can fall back to Telegram's own search.
- The free Render plan can put an idle service to sleep. When it wakes, Telegram may need to reconnect and the service may need to rebuild its index.

## Keeping a free Render service awake

The repository includes `.github/workflows/keepalive.yml`, which pings the service health endpoint on a schedule. It defaults to the service URL documented in the workflow. You can optionally add a GitHub repository secret named `ADDON_URL` containing your service base URL or full add-on manifest URL; the workflow extracts the host and pings `/health`.

You can also use an external uptime monitor to request:

```
https://YOUR-SERVICE.onrender.com/health
```

A continuously running service can use nearly all of the monthly free instance hours. GitHub may pause scheduled workflows after a long period without repository activity, so check the Actions tab if the keep-alive stops running.

## Local development and Docker

A `Dockerfile` is included for container-based deployment. The Telegram login and chat-list commands above are intended to be run locally so that you can create your own session and identify your sources.

For a local Node.js run, export the required variables and start the service:

```bash
TG_API_ID=your_api_id \
TG_API_HASH=your_api_hash \
TG_SESSION=your_session \
TG_CHANNELS="@channel1,@channel2" \
ADDON_SECRET="at-least-16-random-characters" \
npm start
```

Then open `http://localhost:8787/YOUR-ADDON-SECRET/manifest.json` and `http://localhost:8787/health`.

To build and run the Docker image locally:

```bash
docker build -t teleflac .
docker run --rm -p 8787:8787 \
  -e TG_API_ID=your_api_id \
  -e TG_API_HASH=your_api_hash \
  -e TG_SESSION=your_session \
  -e TG_CHANNELS="@channel1,@channel2" \
  -e ADDON_SECRET="at-least-16-random-characters" \
  teleflac
```

For a persistent local cache, mount a directory and set `DATA_DIR=/data`:

```bash
docker run --rm -p 8787:8787 \
  -v teleflac-data:/data \
  -e DATA_DIR=/data \
  -e TG_API_ID=your_api_id \
  -e TG_API_HASH=your_api_hash \
  -e TG_SESSION=your_session \
  -e TG_CHANNELS="@channel1,@channel2" \
  -e ADDON_SECRET="at-least-16-random-characters" \
  teleflac
```

The service exposes these routes:

| Route | Purpose |
| --- | --- |
| `GET /<secret>/manifest.json` | BitChord add-on manifest |
| `GET /<secret>/search?q=<query>` | Search for tracks |
| `GET /<secret>/stream/<id>` | Resolve a track for playback |
| `GET /media/<id>` | Serve audio bytes using signed media URLs |
| `GET /health` | Health check |
| `GET /<secret>/manage` | Protected channel manager |

## Troubleshooting

**The service says Telegram setup is required**
- Check that `TG_API_ID`, `TG_API_HASH`, and `TG_SESSION` are set correctly in Render.
- Confirm that the session string is complete and belongs to the account you intend to use.
- Redeploy after changing environment variables.

**No channels or tracks appear**
- Check the manager page and confirm that sources were added successfully.
- Verify that the Telegram account can access those chats/channels.
- Check Render logs for connection or indexing errors.
- Remember that the first indexing pass may take time. Search fallback may be used while indexing is incomplete.

**A search result appears but playback fails**
- Check the Render logs for the stream request and any Telegram errors.
- Confirm that the service is awake and Telegram is connected.
- Try the track again after the service has finished starting.

**The first search after an idle period fails**
- A free Render instance may be waking from sleep. Wait for the service to become healthy, then search again.
- Check the `/health` endpoint and Render logs.

**The manager or manifest URL does not work**
- Check the service hostname and `ADDON_SECRET` carefully.
- Use the exact secret path configured in Render.
- Do not include extra spaces in environment-variable values.

## Known limitations

- The server-side add-on does not include every feature of the on-device Telegram music patch. Features requiring phone-side integration or TDLib—such as cue-sheet splitting, ZIP albums, fake-lossless detection, in-app settings, Keystore storage, and cover art—are not ported.
- The add-on does not set BitChord's `bitchordAuth` value, so BitChord may show an **Outdated addon** notice. The private secret URL is the service's access protection.
- The Telegram layer should be tested with your own account after deployment. Use `/health` and the Render logs to verify the connection and playback.

## Security checklist

- [ ] Keep `TG_SESSION`, `TG_API_HASH`, and `ADDON_SECRET` out of Git.
- [ ] Store credentials as hosting-provider secrets/environment variables.
- [ ] Do not share the manager URL or manifest URL publicly.
- [ ] Revoke an exposed Telegram session in Telegram under **Settings → Devices**, then create a new session.
- [ ] Rotate `ADDON_SECRET` if the private URL is exposed, and update the BitChord add-on URL.

## Tests and license

Run the repository's smoke test with:

```bash
npm test
```

The smoke test uses a fake source; it does not replace a live Telegram account test.

This project is licensed under the MIT License. See [LICENSE](./LICENSE) and [NOTICE.md](./NOTICE.md).
