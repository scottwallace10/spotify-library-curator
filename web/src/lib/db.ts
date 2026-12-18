import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

export interface AppSettings {
  id: number;
  spotify_user_id: string | null;
  display_name: string | null;
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: number | null;
  scopes: string | null;
  archive_playlist_id: string | null;
  archive_playlist_name: string;
  auto_remove_enabled: boolean;
  auto_archive_before_remove: boolean;
  min_skip_rate: number;
  min_starts: number;
  max_avg_completion: number;
  stale_days: number;
  grace_days: number;
  rule_mode: "skip_only" | "skip_or_stale";
  auto_like_enabled: boolean;
  auto_like_min_completes: number;
  auto_like_max_skip_rate: number;
  auto_like_min_completion: number;
  excluded_context_uris: string[];
  last_synced_at: string | null;
  last_cron_at: string | null;
  last_edit_at: string | null;
}

export interface AutoLikeLogRow {
  id: number;
  uri: string;
  artist: string;
  track: string;
  album: string;
  reason: string;
  completed_plays: number;
  skip_rate: number | null;
  avg_completion: number | null;
  liked_at: string;
  reverted_at: string | null;
}

export interface BlockedTrackRow {
  uri: string;
  artist: string;
  track: string;
  reason: string;
  blocked_at: string;
}

export interface LikedTrackRow {
  uri: string;
  track_id: string;
  name: string;
  primary_artist: string;
  artists: string;
  album: string;
  album_image: string | null;
  release_year: number | null;
  duration_ms: number;
  added_at: string | null;
  pinned: boolean;
  active: boolean;
}

export interface PlayEventRow {
  id: number;
  dedupe_key: string;
  uri: string;
  artist: string;
  track: string;
  album: string;
  duration_ms: number;
  ms_played: number;
  completion: number | null;
  skipped: boolean;
  reason_end: string;
  source: string;
  context_type: string;
  context_uri: string;
  played_at: string;
}

export interface SnapshotTrack {
  uri: string;
  name: string;
  primary_artist: string;
  album: string;
  album_image?: string | null;
}

export interface SnapshotArtist {
  id: string;
  uri: string;
  name: string;
  image?: string | null;
}

export interface AlgoSnapshotRow {
  id: number;
  captured_at: string;
  short_tracks: SnapshotTrack[];
  medium_tracks: SnapshotTrack[];
  long_tracks: SnapshotTrack[];
  short_artists: SnapshotArtist[];
  medium_artists: SnapshotArtist[];
  long_artists: SnapshotArtist[];
}

export interface RemovalLogRow {
  id: number;
  uri: string;
  artist: string;
  track: string;
  album: string;
  reason: string;
  skip_rate: number | null;
  starts: number;
  avg_completion: number | null;
  archived_playlist_id: string | null;
  removed_at: string;
  restored_at: string | null;
}

let sqlClient: NeonQueryFunction<false, false> | null = null;
let schemaReadyPromise: Promise<void> | null = null;

export function getSql(): NeonQueryFunction<false, false> {
  if (!sqlClient) {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) {
      throw new Error("DATABASE_URL (or POSTGRES_URL) is not configured.");
    }
    sqlClient = neon(url);
  }
  return sqlClient;
}

export async function ensureSchema(): Promise<NeonQueryFunction<false, false>> {
  const sql = getSql();
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS app_settings (
          id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          spotify_user_id TEXT,
          display_name TEXT,
          access_token TEXT,
          refresh_token TEXT,
          token_expires_at BIGINT,
          scopes TEXT,
          archive_playlist_id TEXT,
          archive_playlist_name TEXT NOT NULL DEFAULT 'Pruned Archive',
          auto_remove_enabled BOOLEAN NOT NULL DEFAULT FALSE,
          auto_archive_before_remove BOOLEAN NOT NULL DEFAULT TRUE,
          min_skip_rate DOUBLE PRECISION NOT NULL DEFAULT 0.60,
          min_starts INTEGER NOT NULL DEFAULT 4,
          max_avg_completion DOUBLE PRECISION NOT NULL DEFAULT 0.40,
          stale_days INTEGER NOT NULL DEFAULT 180,
          grace_days INTEGER NOT NULL DEFAULT 30,
          rule_mode TEXT NOT NULL DEFAULT 'skip_only',
          auto_like_enabled BOOLEAN NOT NULL DEFAULT FALSE,
          auto_like_min_completes INTEGER NOT NULL DEFAULT 3,
          auto_like_max_skip_rate DOUBLE PRECISION NOT NULL DEFAULT 0.25,
          auto_like_min_completion DOUBLE PRECISION NOT NULL DEFAULT 0.80,
          excluded_context_uris JSONB NOT NULL DEFAULT '[]'::jsonb,
          last_synced_at TIMESTAMPTZ,
          last_cron_at TIMESTAMPTZ
        )
      `;
      await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS auto_like_enabled BOOLEAN NOT NULL DEFAULT FALSE`;
      await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS auto_like_min_completes INTEGER NOT NULL DEFAULT 3`;
      await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS auto_like_max_skip_rate DOUBLE PRECISION NOT NULL DEFAULT 0.25`;
      await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS auto_like_min_completion DOUBLE PRECISION NOT NULL DEFAULT 0.80`;
      await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS excluded_context_uris JSONB NOT NULL DEFAULT '[]'::jsonb`;
      await sql`ALTER TABLE app_settings
        ADD COLUMN IF NOT EXISTS last_edit_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS edit_owner TEXT,
        ADD COLUMN IF NOT EXISTS edit_until TIMESTAMPTZ`;
      await sql`CREATE TABLE IF NOT EXISTS taste_decisions (
        uri TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('family', 'personal', 'not_mine', 'snooze')),
        album_tracks JSONB NOT NULL DEFAULT '[]'::jsonb,
        expires_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`;
      await sql`CREATE TABLE IF NOT EXISTS pending_edit (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        payload JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`;
      await sql`INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;

      await sql`
        CREATE TABLE IF NOT EXISTS liked_tracks (
          uri TEXT PRIMARY KEY,
          track_id TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          primary_artist TEXT NOT NULL,
          artists TEXT NOT NULL DEFAULT '',
          album TEXT NOT NULL DEFAULT '',
          album_image TEXT,
          release_year INTEGER,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          added_at TIMESTAMPTZ,
          pinned BOOLEAN NOT NULL DEFAULT FALSE,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;

      await sql`
        CREATE TABLE IF NOT EXISTS play_events (
          id SERIAL PRIMARY KEY,
          dedupe_key TEXT NOT NULL UNIQUE,
          uri TEXT NOT NULL DEFAULT '',
          artist TEXT NOT NULL DEFAULT '',
          track TEXT NOT NULL DEFAULT '',
          album TEXT NOT NULL DEFAULT '',
          duration_ms INTEGER NOT NULL DEFAULT 0,
          ms_played INTEGER NOT NULL DEFAULT 0,
          completion DOUBLE PRECISION,
          skipped BOOLEAN NOT NULL DEFAULT FALSE,
          reason_end TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT 'live_watch',
          context_type TEXT NOT NULL DEFAULT '',
          context_uri TEXT NOT NULL DEFAULT '',
          played_at TIMESTAMPTZ NOT NULL
        )
      `;
      await sql`ALTER TABLE play_events ALTER COLUMN completion DROP NOT NULL, ALTER COLUMN completion DROP DEFAULT`;
      await sql`ALTER TABLE play_events ADD COLUMN IF NOT EXISTS context_type TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE play_events ADD COLUMN IF NOT EXISTS context_uri TEXT NOT NULL DEFAULT ''`;
      await sql`CREATE INDEX IF NOT EXISTS idx_play_events_played_at ON play_events (played_at DESC)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_play_events_uri ON play_events (uri)`;

      await sql`
        CREATE TABLE IF NOT EXISTS algo_snapshots (
          id SERIAL PRIMARY KEY,
          captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          short_tracks JSONB NOT NULL DEFAULT '[]'::jsonb,
          medium_tracks JSONB NOT NULL DEFAULT '[]'::jsonb,
          long_tracks JSONB NOT NULL DEFAULT '[]'::jsonb,
          short_artists JSONB NOT NULL DEFAULT '[]'::jsonb,
          medium_artists JSONB NOT NULL DEFAULT '[]'::jsonb,
          long_artists JSONB NOT NULL DEFAULT '[]'::jsonb
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_algo_snapshots_captured_at ON algo_snapshots (captured_at DESC)`;

      await sql`
        CREATE TABLE IF NOT EXISTS removal_log (
          id SERIAL PRIMARY KEY,
          uri TEXT NOT NULL,
          artist TEXT NOT NULL DEFAULT '',
          track TEXT NOT NULL DEFAULT '',
          album TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT 'manual',
          skip_rate DOUBLE PRECISION,
          starts INTEGER NOT NULL DEFAULT 0,
          avg_completion DOUBLE PRECISION,
          archived_playlist_id TEXT,
          removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          restored_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_removal_log_removed_at ON removal_log (removed_at DESC)`;

      await sql`
        CREATE TABLE IF NOT EXISTS blocked_tracks (
          uri TEXT PRIMARY KEY,
          artist TEXT NOT NULL DEFAULT '',
          track TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT 'user_blocked',
          blocked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;

      await sql`
        CREATE TABLE IF NOT EXISTS auto_like_log (
          id SERIAL PRIMARY KEY,
          uri TEXT NOT NULL,
          artist TEXT NOT NULL DEFAULT '',
          track TEXT NOT NULL DEFAULT '',
          album TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT 'auto_like',
          completed_plays INTEGER NOT NULL DEFAULT 0,
          skip_rate DOUBLE PRECISION,
          avg_completion DOUBLE PRECISION,
          liked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          reverted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_auto_like_log_liked_at ON auto_like_log (liked_at DESC)`;
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  await schemaReadyPromise;
  return sql;
}

export async function getSettings(): Promise<AppSettings> {
  const sql = await ensureSchema();
  const rows = await sql`SELECT * FROM app_settings WHERE id = 1`;
  return rows[0] as AppSettings;
}
