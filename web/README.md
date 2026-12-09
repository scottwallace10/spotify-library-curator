# Spotify Library Curator — Web Dashboard (Next.js + Neon + Vercel)

Track live skips, average listen time, completion %, and configurable daily auto-pruning with a private *"Pruned Archive"* playlist and 1-click restore.

## Deploy to Vercel + Neon (3 minutes)

1. **Deploy `web/` to Vercel** (either via `cd web && vercel` or by pushing to GitHub and setting **Root Directory** to `web`).
2. **Add Neon Postgres** in Vercel:
   - Open your Vercel project → **Storage** → **Create Database** → **Neon (Serverless Postgres)** → link it to the project (this sets `DATABASE_URL` automatically).
   - Tables (`app_settings`, `liked_tracks`, `play_events`, `removal_log`) auto-create on the first request — no manual SQL needed.
3. **Set Environment Variables** in Vercel Project Settings → Environment Variables (see `.env.example`):
   - `SPOTIFY_CLIENT_ID` — your existing Spotify Developer App Client ID
   - `ALLOWED_SPOTIFY_USER_ID` — your Spotify user ID (locks sign-in strictly to you)
   - `SESSION_SECRET` — random 32-byte hex (`openssl rand -hex 32`)
   - `INGEST_TOKEN` — random 32-byte hex (`openssl rand -hex 32`)
   - `CRON_SECRET` — random 32-byte hex (`openssl rand -hex 32`)
4. **Add Redirect URI in Spotify Developer Dashboard:**
   - Open your Spotify app → **Settings** → **Redirect URIs** → add:
     `https://<your-vercel-domain>/api/auth/callback`
5. **Connect your Mac background watcher to Vercel:**
   Add two lines to the root `.env` file:
   ```bash
   WATCH_WEBHOOK_URL=https://<your-vercel-domain>
   WATCH_INGEST_TOKEN=<same value as INGEST_TOKEN in Vercel>
   ```
   Then restart the background service (`./install_watcher.sh`) and push any existing local plays with:
   ```bash
   python3 spotify_tool.py push-history
   ```
