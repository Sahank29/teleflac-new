# TeleFLAC: Telegram Music Addon for LastWave and BitChord

A self-hosted add-on server that lets [LastWave](https://github.com/Sahank29/LastWave-Native) and [BitChord](https://bitchord.kushagrasingh.in/docs) search for and play audio from Telegram chats and channels available to your own Telegram account. Both apps use the same manifest/search/stream protocol, and one server works with both at the same time.

Instead of modifying BitChord or installing a patched mobile app, you deploy this service and add its private manifest URL to BitChord.

## How it works

1. You connect the service to Telegram using a Telegram API ID, API hash, and your own session string.
2. You configure the chats and channels that the service should use.
3. The service indexes audio posts into a local SQLite database (track metadata only).
4. BitChord sends a search request to the add-on.
5. The add-on returns matching tracks and provides stream URLs.
6. When BitChord plays a track, the service fetches the bytes from Telegram and forwards them, with HTTP byte-range support for seeking.

Audio files are never downloaded or stored locally: Telegram remains the only copy of your music, and the original file is streamed without transcoding.

## Main features

- Search audio in configured Telegram chats and channels.
- Persistent SQLite index: survives restarts and container recreation, and scales to very large libraries without holding them in memory.
- Incremental indexing with a per-channel checkpoint; only new posts are fetched after the first scan.
- Duplicate detection that keeps the better copy (lossless over lossy, then the larger file).
- Add and manage channels through a protected web manager.
- Restore the configured channel list after a restart (saved in Telegram Saved Messages).
- Fall back to Telegram's own search while indexing is incomplete.
- Stream original audio and forward HTTP Range requests for seeking and partial playback. Telegram chunks are fetched ahead in 1 MiB pieces, so hi-res FLACs start and seek quickly.
- Read each FLAC's header once in the background for sample rate, bit depth and album, and report e.g. "FLAC · 24-bit / 96 kHz" to BitChord.
- Rebuild a track from its ID after a restart, so old links keep working.
- Scheduled, verified SQLite backups with rotation, and an off-site index snapshot in Saved Messages.
- Production Docker Compose deployment for amd64 and arm64 (e.g. Oracle Cloud Ampere A1).

## Architecture

```
BitChord ──HTTP──▶ Express app (src/app.js)
                     │   /manifest.json · /search · /stream/:id · /media/:id (Range) · /health · /manage
                     ▼
                 TelegramSource (src/telegram.js)
                     │            │                     │
     search / list / dedupe       │ stream bytes         │ channel config + index snapshot
                     ▼            ▼                     ▼
          SQLite (src/db.js)   Telegram (GramJS)    Telegram Saved Messages
          /data/teleflac.sqlite
          /data/backups/*.sqlite
```

- **SQLite is the source of truth** for the index. Search, the manager's library view, per-channel counts, duplicate candidates and deletions are all SQL queries. Nothing loads the whole library into JavaScript.
- **Streaming is pipelined.** The first Telegram request is 256 KiB (fast start/seek), then requests grow to 1 MiB and up to `STREAM_PREFETCH` (default 2) are fetched while the current one is sent. RAM per active stream is at most (1 + `STREAM_PREFETCH`) MiB. Request sizes always follow Telegram's `upload.getFile` rules.
- **FLAC header metadata.** After each scan, a background job reads the first 64 KiB of every FLAC once (one Telegram request, `METADATA_RATE_PER_MINUTE`, default 60/min) and stores sample rate, bit depth and album. Nothing else is downloaded or kept. The stream response then includes `sampleRate`, `bitDepth` and a quality label such as `FLAC · 24-bit / 96 kHz · 2910 kbps`. Telegram `FLOOD_WAIT` is honoured, and files that fail are retried after the next scan.
- **Memory stays bounded.** The only in-memory caches are Telegram message objects (file references expire, so they are refetched before streaming) and Telegram search fallbacks. Both are LRU caches with an entry limit and a TTL (`CACHE_MAX_ENTRIES`, `MESSAGE_CACHE_TTL_SECONDS`, `SEARCH_CACHE_TTL_SECONDS`).
- **Writes are batched in transactions.** Scans write 500 records per transaction, and the channel checkpoint is saved only after the whole channel pass succeeds, so an interrupted scan is simply repeated. One SQLite connection (WAL mode) serializes writes, which makes concurrent requests safe. Large operations (migration, snapshot export) run in small batches and yield to the event loop between them.
- **Search behaves exactly as before**: a song matches when all query words appear in its normalized title/artist/filename text, or at least 60% of them do. Ranking and ties are unchanged. An FTS5 trigram index narrows the candidates, and the scoring runs in SQL.
- **The duplicate rule is unchanged.** Two files in the same channel are the same song when the title (ignoring case, punctuation, `(From …)` and a trailing `- EnVy` tag), the artists (in any order) and the length (within 2 seconds) match. Remix, Live, Reprise and similar versions stay separate. The better copy wins.

### SQLite schema overview

| Table | Purpose | Key columns |
| --- | --- | --- |
| `tracks` | One row per indexed audio post | `rid` (internal id), `id` (`<peerId>_<msgId>`, the public track id), `peer_id`, `msg_id`, `media_id`/`media_access_hash`/`media_dc_id` (Telegram document reference), `title`, `artist`, `album`, `file_name`, `mime`, `size`, `duration`, `format`, `lossless`, `sample_rate`/`bit_depth` (read from the FLAC header in the background), `meta_checked_at` (when the header was read), `views`/`likes`, `hay` (normalized search text), `song_key` (duplicate rule), `dup_key` (manager duplicate finder), `indexed_at` |
| `tracks_fts` | FTS5 trigram index over `hay`, kept in sync by triggers | — |
| `channels` | Per-source indexing state | `peer_id`, `ref`, `title`, `username`, `last_message_id` (incremental checkpoint), `initial_scan_mode`, `status` (`idle`/`scanning`/`failed`), `last_error`, `last_scan_started_at`, `last_success_at` |
| `peer_totals` | Song count and bytes per channel, kept current by triggers (so `/health` and the manifest never scan) | `peer_id`, `songs`, `bytes` |
| `meta` | Key/value metadata | `schema_version`, `created_at`, `last_index_success_at`, `last_backup`, `legacy_json_migration` (JSON import progress and result) |

Indexes cover normalized search (`tracks_fts`), title and artist sorting, `peer_id`/`msg_id`, the duplicate keys, format and date. `PRAGMA user_version` holds the schema version. A database created by a newer TeleFLAC version is refused rather than modified.

## Before you start

You need:

- A Telegram account that can access the chats/channels you want to use.
- A Telegram API ID and API hash from [my.telegram.org/apps](https://my.telegram.org/apps).
- A server to run the add-on: any Linux host with Docker (recommended, see [Docker Compose deployment](#docker-compose-deployment)) or Render (see [Deploy on Render](#deploy-on-render)).
- A private add-on secret that you will use in the service URL.

**Important:** The Telegram session string grants access to your Telegram account. Treat it like a password. Never put it in GitHub, screenshots, public logs, chat messages, or issue reports.

## 1. Create your Telegram session

Do this on your own computer (or on your server, see below), not in a public online terminal.

1. Open [my.telegram.org/apps](https://my.telegram.org/apps) and create or view your Telegram API application.
2. Clone this repository and open its project directory.
3. Install the project dependencies (Node.js 22 or newer):

   ```bash
   npm install
   ```

4. Run the login helper:

   ```bash
   npm run login
   ```

5. Follow the prompts. The helper prints a `TG_SESSION` value when login is complete.
6. Store that value somewhere private. You will put it in `.env` (Docker) or your host's secret settings (Render).

To list the chats available to the logged-in account:

```bash
TG_API_ID=your_api_id TG_API_HASH=your_api_hash TG_SESSION=your_session npm run channels
```

Use the chat IDs or usernames shown by the helper when configuring sources.

The session must be a GramJS/Telethon-style string session, not a Pyrogram session string.

## Docker Compose deployment

This is the recommended way to self-host, for example on an Oracle Cloud (OCI) Ampere A1 ARM64 instance. The image builds natively on arm64 and amd64; no compiler is needed because `better-sqlite3` ships prebuilt binaries for both.

Deployment layout:

```
./
├── docker-compose.yml
├── .env               # your configuration (never commit)
├── .env.example
├── Dockerfile
├── data/              # mounted at /data
│   ├── teleflac.sqlite        (+ teleflac.sqlite-wal / -shm while running)
│   └── backups/
└── logs/              # mounted at /logs (teleflac.log, rotated)
```

### First-time setup

1. Install Docker Engine and the Compose plugin ([docs.docker.com/engine/install](https://docs.docker.com/engine/install/)).
2. Get the code and create your configuration:

   ```bash
   git clone https://github.com/Sahank29/teleflac-new.git
   cd teleflac-new
   cp .env.example .env
   chmod 600 .env
   ```

3. Edit `.env` and set at least `TG_API_ID`, `TG_API_HASH`, `TG_SESSION`, `TG_CHANNELS` and `ADDON_SECRET` (for example from `openssl rand -hex 24`).

   If you don't have a session yet, set `TG_API_ID` and `TG_API_HASH` first, then create one on the server:

   ```bash
   docker compose build
   docker compose run --rm --no-deps teleflac node scripts/login.mjs
   ```

   Copy the printed `TG_SESSION=…` line into `.env`. To list your chats:

   ```bash
   docker compose run --rm --no-deps teleflac node scripts/list-channels.mjs
   ```

4. Create the persistent folders, owned by the user the container runs as:

   ```bash
   mkdir -p data/backups logs
   id -u; id -g          # put these in .env as TELEFLAC_UID / TELEFLAC_GID if they are not 1000
   ```

   Create the folders before the first `up`. If Docker creates them, they are owned by root and the container (non-root) cannot write to them. To fix that afterwards, run `sudo chown -R "$(id -u):$(id -g)" data logs`.

5. Start it:

   ```bash
   docker compose up -d --build
   docker compose ps
   docker compose logs -f teleflac
   curl -s http://localhost:8787/health
   ```

   `/health` answers immediately. `ready` becomes `true` once Telegram is connected.

6. Make the port reachable from your phone:
   - **OCI:** add an ingress rule for TCP 8787 (or your `HTTP_PORT`) to the subnet's security list. OCI's Ubuntu images also ship host firewall rules that reject new ports, so allow the port there too (for example with `iptables` plus `netfilter-persistent save`).
   - **Recommended:** serve it over HTTPS instead; see [HTTPS with Caddy](#https-with-caddy-recommended).

7. Add `http(s)://YOUR-HOST:PORT/YOUR-ADDON-SECRET/manifest.json` to BitChord (see [Add the service to BitChord](#5-add-the-service-to-bitchord)).

What Compose configures:

- A persistent bind mount for `/data` (database, WAL files, backups) and `/logs`, so everything survives `docker compose down`, rebuilds and container recreation.
- `restart: unless-stopped`, and a health check that calls the real `/health` endpoint.
- Graceful shutdown: on `docker compose stop`/`down`, TeleFLAC stops accepting requests, gives open streams 5 seconds, then disconnects Telegram, checkpoints the WAL and closes SQLite. `stop_grace_period` is 30 seconds.
- Only the HTTP port is published. The container runs as a non-root user with a read-only root filesystem, `/tmp` as tmpfs, all capabilities dropped and `no-new-privileges`. Memory is capped by `TELEFLAC_MEMORY_LIMIT` (default `1g`).
- Credentials come only from `.env`; nothing secret is in the image or the compose file.

### HTTPS with Caddy (recommended)

Without HTTPS, your `ADDON_SECRET` travels in plain text in every BitChord request, and anyone who sees it can stream through your Telegram account. [Caddy](https://caddyserver.com/) on the host adds HTTPS with automatic Let's Encrypt certificates.

1. Point a domain (or a free dynamic-DNS name) at the server's public IP with an `A` record.
2. Open TCP 80 and 443 in the OCI security list and the host firewall. Port 80 is needed for certificate issuance and renewal. You can close the public 8787 rule afterwards.
3. Install Caddy ([caddyserver.com/docs/install](https://caddyserver.com/docs/install)), then put this in `/etc/caddy/Caddyfile`:

   ```
   music.example.com {
       reverse_proxy 127.0.0.1:8787 {
           flush_interval -1
       }
   }
   ```

   `flush_interval -1` passes audio bytes through as they arrive. Range requests and seeking work unchanged.

4. In `.env`, set:

   ```
   HTTP_BIND=127.0.0.1
   PUBLIC_URL=https://music.example.com
   ```

5. Apply and check:

   ```bash
   docker compose up -d            # recreates the container with the new port binding
   sudo systemctl reload caddy
   curl -s https://music.example.com/health
   ```

6. In BitChord, replace the add-on URL with `https://music.example.com/YOUR-ADDON-SECRET/manifest.json`.

### Updating the application

```bash
cd teleflac-new
docker compose exec teleflac node scripts/backup.mjs   # optional: fresh backup before updating
git pull
docker compose up -d --build
docker compose logs -f teleflac
```

The database in `./data` is kept. Schema changes are applied automatically on start. Old images can be removed with `docker image prune` (dangling images only). Never use `docker system prune --volumes` or delete `./data` to "clean up".

## Configuration

All settings are environment variables (`.env` for Docker Compose). Existing names and aliases from earlier versions keep working.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TG_API_ID` | required | Telegram API ID from my.telegram.org |
| `TG_API_HASH` | required | Telegram API hash |
| `TG_SESSION` | required | Telegram string session |
| `TG_CHANNELS` | required | Comma-separated initial chats/channels: `@username`, `t.me` link, numeric id, or exact title |
| `ADDON_SECRET` | required unless `OPEN_ACCESS=1` | At least 16 random characters; part of the private URLs |
| `OPEN_ACCESS` | `0` | `1` exposes `/manifest.json`, `/search`, `/stream/:id` without a secret (trusted networks only) |
| `MEDIA_SECRET` | derived | Signs `/media` links; derived from `ADDON_SECRET` (or `TG_SESSION` in open mode) |
| `PUBLIC_URL` | auto | Public base URL used in returned stream links (`RENDER_EXTERNAL_URL` is detected) |
| `PORT` | `8787` | HTTP port inside the container/process |
| `HTTP_PORT` / `HTTP_BIND` | `8787` / `0.0.0.0` | Host port and interface published by Compose |
| `TG_REFRESH_MINUTES` | `30` | Minutes between incremental scans |
| `TG_INDEX_LIMIT` | `0` | Accepted for compatibility; the indexer does not currently apply a per-channel cap |
| `DATA_DIR` | temp folder | Persistent data folder (Compose: `/data`). Unset = temporary (e.g. Render without a disk) |
| `DB_PATH` (`SQLITE_PATH`) | `<DATA_DIR>/teleflac.sqlite` | SQLite database file |
| `DB_BUSY_TIMEOUT_MS` | `5000` | How long SQLite waits for a lock before failing |
| `BACKUP_DIR` | `<database folder>/backups` | Where backups are written |
| `BACKUP_INTERVAL_HOURS` | `24` | Scheduled backup interval; `0` disables scheduled backups |
| `BACKUP_RETENTION` | `7` | Number of backups kept |
| `CACHE_MAX_ENTRIES` | `500` | Max entries per in-memory cache |
| `MESSAGE_CACHE_TTL_SECONDS` | `600` | Lifetime of cached Telegram message objects |
| `SEARCH_CACHE_TTL_SECONDS` | `300` | Lifetime of cached Telegram search fallbacks |
| `SNAPSHOT_UPLOAD` (`TG_SNAPSHOT_UPLOAD`) | `1` | Upload a compressed index snapshot to Saved Messages when the index changed |
| `SNAPSHOT_RESTORE` | `1` | Restore the newest snapshot automatically when the database is empty |
| `SNAPSHOT_KEEP` | `2` | Snapshots kept in Saved Messages |
| `SNAPSHOT_MIN_INTERVAL_HOURS` | `6` with `DATA_DIR`, else `0` | Upload a snapshot at most once per N hours; `0` = after every change |
| `STREAM_PREFETCH` | `2` | Telegram chunks fetched ahead per stream (each up to 1 MiB of RAM) |
| `FLAC_METADATA` | `1` | Read FLAC headers in the background for sample rate, bit depth and album |
| `METADATA_RATE_PER_MINUTE` | `60` | FLAC headers read per minute (one small Telegram request each) |
| `LOG_DIR` | unset | Also write logs to `LOG_DIR/teleflac.log` (Compose: `/logs`) |
| `LOG_MAX_MB` / `LOG_MAX_FILES` | `10` / `5` | Log rotation size and number of files |
| `SHUTDOWN_TIMEOUT_SECONDS` | `25` | Hard limit for graceful shutdown |
| `TELEFLAC_UID` / `TELEFLAC_GID` | `1000` | Compose only: user/group that owns `./data` and `./logs` |
| `TELEFLAC_MEMORY_LIMIT` | `1g` | Compose only: container memory limit |

Compatibility aliases: `URL_SECRET` = `ADDON_SECRET`, `TELEGRAM_API_ID` = `TG_API_ID`, `TELEGRAM_API_HASH` = `TG_API_HASH`, `TELEGRAM_SESSION_STRING` = `TG_SESSION`, `TELEGRAM_CHANNEL` / `TELEGRAM_CHANNELS` = `TG_CHANNELS`.

## How indexing behaves

- **First scan of a channel:** every audio post is indexed. With the one-time popularity mode chosen in the manager, only posts with more than 5 reactions or above-average views are kept on that first pass.
- **Later scans** (every `TG_REFRESH_MINUTES`, on manual scan, and after adding a channel) fetch only messages newer than the channel's checkpoint (`channels.last_message_id`). Every new audio post is indexed, without filters.
- The checkpoint advances only after a channel's pass completes. If the scan fails, the service restarts, or the channel is removed mid-scan, nothing is checkpointed and the next scan repeats safely. Duplicates are resolved by the duplicate rule.
- **Search fallback:** if the local index has no match (for example, the first scan is still running), Telegram's own search is used, and the results are added to the index.
- **Persistence:** the index lives in SQLite, so a restart resumes from the checkpoints instead of rescanning. Records of a channel that is no longer configured (for example, removed from `TG_CHANNELS`) are hidden from search but kept, so re-adding the channel continues from its checkpoint. Removing a channel in the manager deletes its records and checkpoint.
- **Saved Messages snapshot:** after the index changes, a gzipped snapshot (caption `teleflac-index-v1`) is uploaded to your Saved Messages, at most once per `SNAPSHOT_MIN_INTERVAL_HOURS`. With a persistent `DATA_DIR` that's every 6 hours, since local backups cover restores in between; without one (Render free) it's after every change. The newest `SNAPSHOT_KEEP` are kept. It uses the same JSON format as earlier versions, so old and new versions can restore each other's snapshots. When the database is empty (new server, Render without a disk), the newest snapshot is imported automatically.

## Persistent storage

- Everything persistent lives under `DATA_DIR` (Compose: `./data` on the host). SQLite runs in WAL mode, so `teleflac.sqlite-wal` and `teleflac.sqlite-shm` sit next to the database while it is running. Keep the three files together and never copy them while TeleFLAC is running; use the backup command instead.
- Size guide: about 0.8 KB per track including indexes (roughly 150 MB for 200,000 tracks), plus backups (`BACKUP_RETENTION` × database size). Audio is never stored.
- Typical memory use is well under the default 1 GB limit, even for large libraries. Search and listings read from SQLite, and SQLite's page cache is capped at 8 MB.

## Backup and restore

**Automatic backups** run every `BACKUP_INTERVAL_HOURS` (default 24) using SQLite's online backup API. This is safe while TeleFLAC is reading and writing, and it includes data still in the WAL. Each backup is written as a `.partial` file and integrity-checked before it is renamed to `teleflac-YYYYMMDDTHHMMSSmmmZ.sqlite`. The newest `BACKUP_RETENTION` are kept. Rotation only deletes files matching that name pattern and never touches the primary database.

**Back up now:**

```bash
docker compose exec teleflac node scripts/backup.mjs
```

(The manager API also accepts `POST /<ADDON_SECRET>/admin/backup`.)

**Restore:**

```bash
docker compose stop teleflac
docker compose run --rm --no-deps teleflac node scripts/restore.mjs          # lists backups, newest first
docker compose run --rm --no-deps teleflac node scripts/restore.mjs latest   # or a file name from the list
docker compose start teleflac
```

The restore tool checks the backup's integrity first. It then moves the current `teleflac.sqlite` (with its `-wal`/`-shm`) aside as `teleflac.sqlite.pre-restore-<time>`; nothing is deleted. It refuses to run while TeleFLAC is running: a heartbeat file is touched every minute, and a fresh heartbeat blocks the restore. If the app was killed and you are sure it is stopped, add `--force`. After a restore, the next scan continues from the restored checkpoints and picks up anything posted since.

**Off-site copy:** keep a copy of `./data/backups` elsewhere (e.g. `rsync` or object storage). The Saved Messages snapshot is a second off-site copy of the index.

Outside Docker, the same commands are `npm run backup` and `npm run restore -- latest`, using `DATA_DIR`/`DB_PATH`/`BACKUP_DIR` from the environment.

## Migration from the old JSON index

Earlier versions kept the index in `DATA_DIR/index-v1.json` and in the Saved Messages snapshot. Migration is automatic:

- **Persistent disk with `index-v1.json`:** put the file in the data folder (Compose: `./data/index-v1.json`) before the first start of this version. On startup it is streamed into SQLite in batched transactions. It is then verified: every legacy record must be in the database, or be represented by the copy the duplicate rule kept. Channel checkpoints and pending initial scan modes are imported too. Only after verification succeeds is the file renamed to `index-v1.json.migrated-<time>`; it is never deleted.
- **No local file (e.g. moving from Render to a new server):** when the database is empty, the newest Saved Messages snapshot is downloaded and imported the same way. Your existing index and checkpoints come along, so there is no full rescan.
- **Interrupted migration:** progress is committed with each batch. The next start resumes where it stopped, and the import is idempotent, so records are never duplicated. Checkpoints are written only after a verified import, so incremental scans never skip unindexed messages.
- **Failed migration** (e.g. a truncated file): the JSON file is kept, the error is logged (`Legacy Migration Failed`), and scans continue normally. Fix or replace the file and restart.
- **Manual import** of another file:

  ```bash
  docker compose run --rm --no-deps teleflac node scripts/migrate-json.mjs /data/old-index-v1.json
  ```

The first start imports about 4,000 tracks per second (≈1 minute for 200,000). Searches answer `503 Retry-After` until it finishes.

## Deploy on Render

Render still works as before. Without a persistent disk, the database lives in a temporary folder and is rebuilt from the Saved Messages snapshot on each start.

1. Push this repository to your GitHub account.
2. In the [Render dashboard](https://dashboard.render.com/), choose **New → Web Service** and connect the repository; Render uses the included `Dockerfile`.
3. Add the required environment variables (see [Configuration](#configuration)) as secrets.
4. Set the health check path to `/health` and deploy.

Optional persistent disk: add a disk mounted at `/data` and set `DATA_DIR=/data`. The SQLite database then survives restarts and no snapshot import is needed.

### Keeping a free Render service awake

`.github/workflows/keepalive.yml` pings the service's `/health` endpoint on a schedule. Optionally add a repository secret `ADDON_URL` with your service base URL or manifest URL. An external uptime monitor works too. GitHub may pause scheduled workflows in inactive repositories, so check the Actions tab if pings stop.

## 4. Add or manage Telegram sources

Open the manager page in your browser:

```
https://YOUR-HOST/YOUR-ADDON-SECRET/manage
```

Enter a numeric chat ID, a public `@username`, or a `t.me` link, then choose **Add channel**. The service resolves the source, saves the channel list in Telegram Saved Messages, and begins indexing it. Keep the manager URL private because the secret is part of its path.

## Dashboard

The protected manager provides a view of your TeleFLAC instance and the tools needed to maintain it. All library views are paginated and filtered in SQLite.

### Overview

Indexed song counts, library size, streaming activity, source totals, uptime, and indexing progress.

![TeleFLAC dashboard overview](docs/screenshots/overview.png)

### Sources and indexing

Add Telegram channels or chats by ID, username, or `t.me` link. Choose the initial indexing mode and refresh the configured source list.

![TeleFLAC Telegram sources manager](docs/screenshots/sources.png)

### Music library

Search and filter indexed tracks, export CSV or JSON reports, find duplicates, re-index selected pages, and remove entries that are no longer needed (index entries only; Telegram files are never deleted).

![TeleFLAC indexed music library](docs/screenshots/music-library.png)

### Activity and diagnostics

Monitor successful searches and failed streams, review recent playback events, and confirm whether the service is currently indexing.

![TeleFLAC activity and diagnostics](docs/screenshots/activity.png)

### Usage settings

Set a monthly outbound bandwidth allowance, estimate the remaining bandwidth, and review indexing behavior.

![TeleFLAC usage settings](docs/screenshots/usage-settings.png)

## 5. Add the service to BitChord

In BitChord:

1. Open **Settings → Sources → Add an addon**.
2. Paste your manifest URL:

   ```
   https://YOUR-HOST/YOUR-ADDON-SECRET/manifest.json
   ```

3. Save the source and search for a track.

Anyone who has the complete URL can use the service, so do not share it publicly.

## Use with LastWave

LastWave plays TeleFLAC as a lossless source: when you play a song, it searches the add-on for a matching file (title, artist, length, album) and plays it instead of the YouTube stream.

1. **HTTPS is required.** LastWave's Android app refuses plain-HTTP connections, so set up [HTTPS with Caddy](#https-with-caddy-recommended) first.
2. In LastWave, open **Settings → Provider Modules** and add a streaming addon. For **Addon URL**, enter:

   ```
   https://music.example.com/YOUR-ADDON-SECRET
   ```

   (Adding `/manifest.json` at the end also works.) Tap **Connect**, then **Test connection**.

How TeleFLAC answers LastWave (detected from the `X-LW-Intent` header, its User-Agent, or the `atmos` search parameter; BitChord requests are unaffected):

- **Fast, local-only search.** LastWave gives every request 5 seconds and treats timeouts as a dead backend. It also searches several title/artist variants for most songs it plays. A miss is therefore answered from SQLite immediately, without Telegram's slower own search.
- **Search results include `album`, `bitDepth`, `sampleRate`** and a `quality` label once the FLAC header has been read, so LastWave ranks 24-bit masters first.
- **Honest quality tiers.** LastWave asks one tier at a time (`hi_res`, `lossless`, `high`, `low`, `atmos`) and moves to the next tier when one is unavailable:
  - `hi_res` is answered only by a FLAC above 16-bit or 48 kHz. If its header hasn't been read yet, it is read on demand (up to 2.5 s).
  - `high`/`low` are answered only by lossy files, so a FLAC is never shown as "320 kbps".
  - `atmos` is never available, since Telegram files are stereo.

  The result: a 24-bit/96 kHz FLAC shows as Hi-Res, a CD-quality FLAC as Lossless, and an MP3 as 320 kbps. Unavailable tiers answer `404`, never `5xx`.
- The stream itself is the same signed `/media` link with Range support and pipelined Telegram chunks, so seeking works as usual.

## Verify the deployment

```bash
curl -s https://YOUR-HOST/health
curl -s https://YOUR-HOST/YOUR-ADDON-SECRET/manifest.json
curl -s "https://YOUR-HOST/YOUR-ADDON-SECRET/search?q=test"
```

If `health` reports `ready: true`, the Telegram client is connected. `indexed` and `channels` show the current library size and source count.

Routes:

| Route | Purpose |
| --- | --- |
| `GET /<secret>/manifest.json` | BitChord add-on manifest |
| `GET /<secret>/search?q=<query>` | Search for tracks |
| `GET /<secret>/stream/<id>` | Resolve a track for playback |
| `GET /media/<id>` | Serve audio bytes (signed, short-lived URLs; HTTP Range) |
| `GET /health` | Health check |
| `GET /<secret>/manage` | Protected manager |
| `POST /<secret>/admin/backup` | Create a database backup now |

## Logs and progress

Readable events are written to stdout (`docker compose logs -f teleflac`, or Render's **Logs**) and, with `LOG_DIR` set, to `logs/teleflac.log` (rotated). Events include startup and reconnects, channel configuration, migration and snapshot progress, indexing, searches, stream progress, backups and errors. Long operations show a percentage when the total is known, and processed counts otherwise. The Telegram session and secrets are never logged.

## Troubleshooting

**`[CONFIG ERROR] Could not open the SQLite database` or `SQLITE_CANTOPEN` / `EACCES`**
- `./data` is not writable by the container user. Run `sudo chown -R "$(id -u):$(id -g)" data logs` and make sure `TELEFLAC_UID`/`TELEFLAC_GID` in `.env` match `id -u`/`id -g`.

**`Could not locate the bindings file` / better-sqlite3 fails to load**
- Prebuilt binaries cover linux x64/arm64 (glibc and musl), macOS and Windows on Node 22+. On another platform, install build tools (python3, make, g++) and run `npm rebuild better-sqlite3 --ignore-scripts=false`. (The repository's `.npmrc` sets `ignore-scripts=true` so installs use the prebuilds instead of compiling.)

**`SQLITE_BUSY: database is locked`**
- Another process holds a write lock (for example a second TeleFLAC container on the same `./data`). Run only one instance per database. Raising `DB_BUSY_TIMEOUT_MS` helps with slow disks.

**`Database schema N is newer than this TeleFLAC build`**
- The database was opened by a newer version. Update the application, or restore a backup made by this version.

**The container is `unhealthy` or restarting**
- `docker compose logs --tail=100 teleflac`. Check for `[CONFIG ERROR]` (missing variables) and `[Startup Failed]` (Telegram session not logged in: run the login helper again).

**The service says the Telegram session is not logged in**
- Create a new session with the login helper and update `TG_SESSION`, then `docker compose up -d`.

**No channels or tracks appear**
- Check the manager and the logs (`Channel Resolve Failed`, `Index Failed`). Verify that the account can access the channels. The first scan of a large channel can take a while; search falls back to Telegram meanwhile.

**Searches answer 503 right after an upgrade**
- The one-time JSON migration is running (`Legacy Migration Progress` in the logs). Wait for `Legacy Migration Completed`.

**A search result appears but playback fails**
- Check the logs for the stream request and Telegram errors (`Stream Message Failed`, `Telegram File Chunk Failed`). File references are refetched automatically on the next attempt.

**The phone cannot reach the server (OCI)**
- Open the port in the OCI security list and in the host firewall, and check `HTTP_BIND` (`127.0.0.1` only accepts local connections, e.g. from a reverse proxy).

**I want to start over with an empty index**
- `docker compose stop teleflac`, move `data/teleflac.sqlite*` somewhere safe (don't delete backups), set `SNAPSHOT_RESTORE=0` if you don't want the Saved Messages snapshot imported, then `docker compose start teleflac`.

## Local development

```bash
npm install
npm test
DATA_DIR=./data TG_API_ID=… TG_API_HASH=… TG_SESSION=… TG_CHANNELS=@channel ADDON_SECRET=… npm start
```

A plain `docker run` also works:

```bash
docker build -t teleflac .
docker run --rm -p 8787:8787 -v "$PWD/data:/data" -e DATA_DIR=/data --env-file .env teleflac
```

## Known limitations

- The server-side add-on does not include every feature of the on-device Telegram music patch. Features requiring phone-side integration or TDLib, such as cue-sheet splitting, ZIP albums, fake-lossless detection, in-app settings, Keystore storage and cover art, are not ported.
- Telegram's audio metadata has no album, sample rate or bit depth, so these are read from FLAC headers in the background. They appear gradually after the first scan (about 3,600 files per hour by default). MP3/M4A files are not read, and their columns stay empty.
- The add-on does not set BitChord's `bitchordAuth` value, so BitChord may show an **Outdated addon** notice. The private secret URL is the service's access protection.
- Test the Telegram layer with your own account after deployment. Use `/health` and the logs to verify the connection and playback.

## Security checklist

- [ ] Keep `TG_SESSION`, `TG_API_HASH`, and `ADDON_SECRET` out of Git (`.env` is in `.gitignore`; `chmod 600 .env`).
- [ ] Do not share the manager URL or manifest URL publicly.
- [ ] Prefer HTTPS through a reverse proxy with `HTTP_BIND=127.0.0.1`.
- [ ] Revoke an exposed Telegram session in Telegram under **Settings → Devices**, then create a new session.
- [ ] Rotate `ADDON_SECRET` if the private URL is exposed, and update the BitChord add-on URL.
- [ ] Backups contain your index (titles, channel ids), not credentials. Still, store off-site copies privately.

## Tests and license

```bash
npm test
```

The suite covers fresh database setup, JSON migration (including interrupted and failed imports), duplicate detection and search (compared against the previous in-memory implementation), pagination, incremental indexing and checkpoints, restart persistence, the Saved Messages snapshot round trip, backup and restore, HTTP Range streaming, concurrent database access, cache limits and API compatibility. It uses a fake Telegram client, so it does not replace a test with your own account.

This project is licensed under the MIT License. See [LICENSE](./LICENSE) and [NOTICE.md](./NOTICE.md).
