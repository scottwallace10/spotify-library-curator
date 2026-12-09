# Spotify Library Curator

Self-hosted, 2026-compliant Spotify library analyzer, live skip tracker, algorithm analyzer, and smart auto-curator (**Auto-Remove + Auto-Like**) built with **zero-dependency Python** + **Next.js & Neon Postgres on Vercel**.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fscottwallace10%2Fspotify-library-curator&root-directory=web&env=SPOTIFY_CLIENT_ID,SESSION_SECRET,INGEST_TOKEN,CRON_SECRET&envDescription=Spotify%20Developer%20Client%20ID%20and%20random%2032-byte%20hex%20secrets&project-name=spotify-library-curator&repository-name=spotify-library-curator&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22neon%22%2C%22productSlug%22%3A%22neon%22%7D%5D)

> **Why self-hosted?** Spotify restricts Development Mode apps to 5 users per app (and requires Spotify Premium for the app owner). Running your own instance with your own Spotify Client ID gives you full personal automation with zero third-party data sharing and free hosting on Vercel + Neon.

---

## Screenshots

### Library & Live Skip Stats
![Library and Skip Stats](docs/screenshot-library.png)

### Algorithm Analyzer (Taste Purity, Playback Source Grading, & Artist Drift)
![Algorithm Analyzer](docs/screenshot-algorithm.png)

### Automated Auto-Like & Auto-Remove Rules + Review Queues
![Auto-Like and Auto-Remove Rules](docs/screenshot-rules.png)

---

## Features

- **2026 Spotify Web API compliant:** Uses OAuth 2.0 PKCE (no Client Secret needed), unified `/v1/me/library` endpoints, and `/v1/playlists/{id}/items`.
- **Live Skip & Listen-Time Tracking (`watch`):** Polls `GET /me/player/currently-playing` every 10s while playing (30s when idle), calculates exact track-switch timestamps (~1s accuracy), detects skips vs. completions, logs playback context (`Liked Songs`, `Playlist`, `Autoplay`, etc.), and streams events to your Vercel dashboard with an offline retry queue.
- **Auto-Remove & Auto-Like Rules (Daily Vercel Cron):**
  - **Auto-Remove:** Flags/unlikes tracks exceeding your skip-rate or low-completion threshold (with new-like grace period, **Pin Forever** protection, automatic copy to a private **"Pruned Archive"** Spotify playlist, and 1-click **Restore**).
  - **Auto-Like:** Automatically likes tracks you finish consistently without skipping — never re-likes previously removed or blocked songs.
- **Algorithm Analyzer:**
  - **Taste Purity Score (0–100)** & **Outlier / Pollution Alerts** flagging tracks skewing your 4-week Top 50.
  - **Playback Source Grading (`A`–`F`)** comparing skip rate & avg completion on Autoplay/Radio vs. Liked Songs & Playlists.
  - **Artist Drift** (Rising vs. Fading vs. Core Anchors across 4-week, 6-month, and 1-year Top 50s).
- **Zero-Dependency Python CLI (`spotify_tool.py`):** Syncs your library to `data/library.json` + `data/liked_songs.csv`, detects remaster/single duplicates, imports Spotify Extended Streaming History or Account Data `.zip` exports, and executes dry-run-first batch edits with full `undo`.

---

## Quick Start

### 1. Create a Spotify Developer App (1 minute)
1. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) *(requires Spotify Premium)*.
2. Click **Create app** and check **Web API**.
3. Under **Settings → Redirect URIs**, add:
   - `http://127.0.0.1:8888/callback` *(for the local CLI / watcher)*
   - `https://<your-vercel-domain>/api/auth/callback` *(after deploying the web app)*
4. Copy your **Client ID** (no Client Secret needed).

### 2. Deploy the Web App (Vercel + Neon Postgres)
Click the **Deploy with Vercel** button above (or deploy `web/` with `vercel`):
1. Link **Neon Postgres** (free tier) during setup — tables auto-create on the first request.
2. Set `SPOTIFY_CLIENT_ID`, `SESSION_SECRET`, `INGEST_TOKEN`, `CRON_SECRET` (generate random hex strings with `openssl rand -hex 32`), and optionally `ALLOWED_SPOTIFY_USER_ID` to lock sign-in strictly to your account.
3. Add `https://<your-vercel-domain>/api/auth/callback` to your Spotify app's Redirect URIs, visit your live URL, click **Connect with Spotify**, and hit **Sync Liked Songs**.

### 3. Run the Local CLI & Live Skip Watcher (macOS / Linux)
```bash
git clone https://github.com/scottwallace10/spotify-library-curator.git
cd spotify-library-curator

# Authenticate once (OAuth 2.0 PKCE)
python3 spotify_tool.py auth --client-id YOUR_CLIENT_ID

# Sync & analyze locally
python3 spotify_tool.py sync
python3 spotify_tool.py analyze
```

To stream live plays & skips to your Vercel web app automatically on macOS:
1. Add your Vercel URL and `INGEST_TOKEN` to `.env`:
   ```bash
   WATCH_WEBHOOK_URL=https://<your-vercel-domain>
   WATCH_INGEST_TOKEN=<same INGEST_TOKEN set in Vercel>
   ```
2. Install the lightweight macOS background watcher:
   ```bash
   ./install_watcher.sh
   ```
   *(Stop/uninstall anytime with `./uninstall_watcher.sh`.)*

---

## CLI Cheat Sheet

```bash
# Find & export duplicate Liked Songs (remasters, album vs. single copies)
python3 spotify_tool.py analyze --export-duplicate-prune data/dups.txt
python3 spotify_tool.py unlike --file data/dups.txt          # dry run
python3 spotify_tool.py unlike --file data/dups.txt --apply  # execute
python3 spotify_tool.py undo --apply                         # undo last batch

# Analyze exact skip rates & avg listen time from a Spotify Privacy export (.zip)
python3 spotify_tool.py history ~/Downloads/my_spotify_data.zip \
  --since 2026-01-01 --min-skip-rate 0.6 --min-starts 3 --csv data/stats.csv

# Push local watch_history.jsonl (or a Spotify export) to your Vercel web app
python3 spotify_tool.py push-history
```

## Architecture

- `spotify_client.py` — Zero-dependency Python Spotify Web API client (PKCE, auto refresh, 429 backoff).
- `library_store.py` — Local snapshot, duplicate detection, history matching, and CSV export.
- `playback_watcher.py` — Live playback state machine with exact switch-time estimation, context capture, and offline webhook retry queue.
- `spotify_tool.py` — CLI entrypoint (`auth`, `sync`, `analyze`, `search`, `listening`, `history`, `watch`, `push-history`, `like`, `unlike`, `undo`, `playlist`).
- `web/` — Next.js 15 App Router + Tailwind CSS + Neon Postgres dashboard & daily Vercel Cron (`web/vercel.json`).

## License

[MIT](LICENSE)
