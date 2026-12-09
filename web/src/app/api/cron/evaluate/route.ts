import { NextResponse } from "next/server";
import {
  ensureSchema,
  getSettings,
  type BlockedTrackRow,
  type LikedTrackRow,
  type PlayEventRow,
  type RemovalLogRow,
} from "@/lib/db";
import { enrichTracksWithStats, findAutoLikeCandidates } from "@/lib/rules";
import { getSession, isCronAuthorized } from "@/lib/session";
import {
  addItemsToPlaylist,
  captureAlgoSnapshot,
  ensureArchivePlaylist,
  removeFromLibrary,
  saveToLibrary,
} from "@/lib/spotify";

async function runEvaluation({
  applyRemove,
  applyLike,
}: {
  applyRemove: boolean;
  applyLike: boolean;
}) {
  const sql = await ensureSchema();
  const settings = await getSettings();

  if (!settings.refresh_token) {
    return {
      skipped: true,
      reason: "Spotify not connected yet",
      flaggedCount: 0,
      removed: 0,
      qualifiedLikeCount: 0,
      liked: 0,
    };
  }

  const [trackRows, eventRows, blockedRows, removalRows] = await Promise.all([
    sql`SELECT * FROM liked_tracks WHERE active = TRUE`,
    sql`SELECT * FROM play_events ORDER BY played_at DESC LIMIT 20000`,
    sql`SELECT * FROM blocked_tracks`,
    sql`SELECT * FROM removal_log WHERE restored_at IS NULL`,
  ]);

  const tracks = trackRows as LikedTrackRow[];
  const events = eventRows as PlayEventRow[];
  const blockedSet = new Set((blockedRows as BlockedTrackRow[]).map((b) => b.uri));
  const removedSet = new Set((removalRows as RemovalLogRow[]).map((r) => r.uri));

  const enriched = enrichTracksWithStats(tracks, events, settings);
  const flagged = enriched.filter((t) => t.flagged);

  const likeCandidates = findAutoLikeCandidates(
    tracks,
    events,
    settings,
    blockedSet,
    removedSet
  ).filter((c) => c.qualified);

  let removed = 0;
  let archivePlaylistId: string | null = null;
  if (applyRemove && flagged.length > 0) {
    const uris = flagged.map((t) => t.uri);
    if (settings.auto_archive_before_remove) {
      archivePlaylistId = await ensureArchivePlaylist(settings);
      await addItemsToPlaylist(archivePlaylistId, uris);
    }
    await removeFromLibrary(uris);
    await sql`
      UPDATE liked_tracks
      SET active = FALSE, updated_at = NOW()
      WHERE uri = ANY(${uris})
    `;
    await Promise.all(
      flagged.map(
        (t) => sql`
          INSERT INTO removal_log (
            uri, artist, track, album, reason, skip_rate, starts, avg_completion, archived_playlist_id
          ) VALUES (
            ${t.uri}, ${t.primary_artist}, ${t.name}, ${t.album},
            ${t.flag_reason || "auto_rule"}, ${t.skip_rate}, ${t.starts},
            ${t.avg_completion}, ${archivePlaylistId}
          )
        `
      )
    );
    removed = uris.length;
  }

  let liked = 0;
  if (applyLike && likeCandidates.length > 0) {
    const likeUris = likeCandidates.map((c) => c.uri);
    await saveToLibrary(likeUris);
    await Promise.all(
      likeCandidates.map(
        (c) => sql`
          INSERT INTO liked_tracks (
            uri, track_id, name, primary_artist, artists, album, duration_ms, added_at, active, updated_at
          ) VALUES (
            ${c.uri}, ${c.uri.split(":").pop() || ""}, ${c.track}, ${c.artist}, ${c.artist},
            ${c.album}, ${c.duration_ms}, NOW(), TRUE, NOW()
          )
          ON CONFLICT (uri) DO UPDATE SET active = TRUE, updated_at = NOW()
        `
      )
    );
    await Promise.all(
      likeCandidates.map(
        (c) => sql`
          INSERT INTO auto_like_log (
            uri, artist, track, album, reason, completed_plays, skip_rate, avg_completion
          ) VALUES (
            ${c.uri}, ${c.artist}, ${c.track}, ${c.album},
            ${c.reason}, ${c.completed}, ${c.skip_rate}, ${c.avg_completion}
          )
        `
      )
    );
    liked = likeUris.length;
  }

  if (removed > 0 || liked > 0) {
    await sql`UPDATE app_settings SET last_cron_at = NOW() WHERE id = 1`;
  }

  return {
    flaggedCount: flagged.length,
    removed,
    archivePlaylistId,
    qualifiedLikeCount: likeCandidates.length,
    liked,
  };
}

/** Daily Vercel Cron endpoint (authorized via CRON_SECRET). Runs Auto-Remove and/or Auto-Like based on toggles. */
export async function GET(request: Request) {
  if (!isCronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const settings = await getSettings();
    const sql = await ensureSchema();
    const recentSnap = await sql`
      SELECT id FROM algo_snapshots WHERE captured_at > NOW() - INTERVAL '6 days' LIMIT 1
    `;
    if (recentSnap.length === 0 && settings.refresh_token) {
      await captureAlgoSnapshot().catch(() => {});
    }
    const result = await runEvaluation({
      applyRemove: settings.auto_remove_enabled,
      applyLike: settings.auto_like_enabled,
    });
    return NextResponse.json({
      auto_remove_enabled: settings.auto_remove_enabled,
      auto_like_enabled: settings.auto_like_enabled,
      ...result,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Cron evaluation failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/** Manual trigger from dashboard UI (`{ applyRemove?: true, applyLike?: true }`). */
export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const body = await request.json().catch(() => ({}));
    const applyRemove = Boolean(body?.applyRemove ?? body?.apply);
    const applyLike = Boolean(body?.applyLike);
    const result = await runEvaluation({ applyRemove, applyLike });
    return NextResponse.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Evaluation failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
