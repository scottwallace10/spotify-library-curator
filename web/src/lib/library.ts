import { ensureSchema, type AppSettings, type LikedTrackRow, type PlayEventRow } from "./db";
import { fetchAllLikedSongs } from "./spotify";
import { tasteProfile, type TasteDecision } from "./taste";
import { enrichTracksWithStats, findAutoLikeCandidates } from "./rules";

/** Publish the complete membership and sync time together, including a confirmed empty library. */
export async function syncLibrary() {
  const items = await fetchAllLikedSongs();
  const rows = items.map(({ track: t, added_at }) => {
    const artists = (t.artists || []).map(a => a.name).filter(Boolean);
    return {
      uri: t.uri, track_id: t.id || "", name: t.name || "", primary_artist: artists[0] || "",
      artists: artists.join(", "), album: t.album?.name || "",
      album_image: t.album?.images?.at(-1)?.url || null,
      release_year: Number.parseInt(t.album?.release_date?.slice(0, 4) || "", 10) || null,
      duration_ms: t.duration_ms || 0, added_at: added_at || null,
    };
  });
  const sql = await ensureSchema();
  await sql`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS t(
        uri text, track_id text, name text, primary_artist text, artists text, album text,
        album_image text, release_year int, duration_ms int, added_at timestamptz
      )
    ), saved AS (
      INSERT INTO liked_tracks (uri, track_id, name, primary_artist, artists, album,
        album_image, release_year, duration_ms, added_at)
      SELECT * FROM incoming
      ON CONFLICT (uri) DO UPDATE SET
        name = EXCLUDED.name, primary_artist = EXCLUDED.primary_artist, artists = EXCLUDED.artists,
        album = EXCLUDED.album, album_image = EXCLUDED.album_image, release_year = EXCLUDED.release_year,
        duration_ms = EXCLUDED.duration_ms, active = TRUE, updated_at = NOW(),
        added_at = GREATEST(liked_tracks.added_at, EXCLUDED.added_at,
          CASE WHEN NOT liked_tracks.active THEN NOW() END)
    ), missing AS (
      UPDATE liked_tracks SET active = FALSE, updated_at = NOW()
      WHERE active AND NOT EXISTS (SELECT 1 FROM incoming WHERE incoming.uri = liked_tracks.uri)
      RETURNING uri
    ), unliked AS (
      UPDATE auto_like_log SET reverted_at = NOW() WHERE reverted_at IS NULL AND uri IN (SELECT uri FROM missing)
    ), restored AS (
      UPDATE removal_log SET restored_at = NOW() WHERE restored_at IS NULL AND uri IN (SELECT uri FROM incoming)
    )
    UPDATE app_settings SET last_synced_at = NOW() WHERE id = 1
  `;
  return rows.length;
}

/** Both previews and execution use all exclusions, independent of audit log pagination. */
export async function evaluateLibrary(settings: AppSettings) {
  const sql = await ensureSchema();
  const decisions = await sql`
    SELECT * FROM taste_decisions WHERE expires_at IS NULL OR expires_at > NOW()
    ORDER BY updated_at DESC
  ` as TasteDecision[];
  const profile = tasteProfile(decisions);
  const familyTracks = JSON.stringify([...profile.familyTracks]);
  const familyContexts = JSON.stringify([...profile.familyContexts]);
  const stale = settings.rule_mode === "skip_or_stale";
  const [tracks, events, exclusions, latest, coverage] = await Promise.all([
    sql`SELECT * FROM liked_tracks WHERE active ORDER BY added_at DESC NULLS LAST`,
    sql`SELECT * FROM play_events ORDER BY played_at DESC, id DESC LIMIT 20000`,
    sql`SELECT uri FROM blocked_tracks UNION SELECT uri FROM removal_log WHERE restored_at IS NULL
        UNION SELECT uri FROM liked_tracks WHERE NOT active`,
    stale ? sql`SELECT uri, MAX(played_at) AS latest FROM play_events WHERE uri <> ''
      AND NOT (${familyTracks}::jsonb ? uri OR ${familyContexts}::jsonb ? context_uri)
      GROUP BY uri` : [],
    stale ? sql`
      SELECT COUNT(DISTINCT (played_at AT TIME ZONE 'UTC')::date)::int AS days
      FROM play_events WHERE uri <> ''
      AND NOT (${familyTracks}::jsonb ? uri OR ${familyContexts}::jsonb ? context_uri)
      AND played_at >=
        ((NOW() AT TIME ZONE 'UTC')::date - ${settings.stale_days}::int) AT TIME ZONE 'UTC'
      AND played_at < (NOW() AT TIME ZONE 'UTC')::date AT TIME ZONE 'UTC'
    ` : [],
  ]);
  const active = tracks as LikedTrackRow[];
  const history = events as PlayEventRow[];
  // Old imports stored zero as a placeholder for unknown duration.
  for (const ev of history) {
    if (!ev.duration_ms && !ev.completion) ev.completion = null;
  }
  const personal = history.filter(ev => !profile.isFamily(ev));
  const enriched = enrichTracksWithStats(active, personal, settings, new Date(), {
    protectedUris: profile.familyTracks,
    covered: coverage[0]?.days === settings.stale_days,
    latest: new Map(latest.map(row => [row.uri, row.latest])),
  });
  const excluded = new Set<string>(exclusions.map(row => row.uri));
  for (const [uri, choice] of profile.choices) {
    if (choice === "not_mine") excluded.add(uri);
  }
  const candidates = findAutoLikeCandidates(active, personal, settings, excluded);
  return { tracks: active, events: history, enriched, candidates, decisions, profile };
}
