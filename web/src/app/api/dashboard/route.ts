import { NextResponse } from "next/server";
import { analyzeAlgorithm } from "@/lib/algorithm";
import {
  ensureSchema,
  getSettings,
  type AlgoSnapshotRow,
  type AutoLikeLogRow,
  type BlockedTrackRow,
  type LikedTrackRow,
  type PlayEventRow,
  type RemovalLogRow,
} from "@/lib/db";
import { enrichTracksWithStats, findAutoLikeCandidates } from "@/lib/rules";
import { getSession } from "@/lib/session";

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ authenticated: false }, { status: 401 });
  }

  try {
    const sql = await ensureSchema();
    const settings = await getSettings();

    const [trackRows, eventRows, removalRows, snapRows, snapCountRows, blockedRows, autoLikeRows] =
      await Promise.all([
        sql`SELECT * FROM liked_tracks WHERE active = TRUE ORDER BY added_at DESC NULLS LAST`,
        sql`SELECT * FROM play_events ORDER BY played_at DESC LIMIT 20000`,
        sql`SELECT * FROM removal_log ORDER BY removed_at DESC LIMIT 200`,
        sql`SELECT * FROM algo_snapshots ORDER BY captured_at DESC LIMIT 1`,
        sql`SELECT COUNT(*)::int AS cnt FROM algo_snapshots`,
        sql`SELECT * FROM blocked_tracks ORDER BY blocked_at DESC LIMIT 500`,
        sql`SELECT * FROM auto_like_log ORDER BY liked_at DESC LIMIT 100`,
      ]);

    const tracks = trackRows as LikedTrackRow[];
    const events = eventRows as PlayEventRow[];
    const removals = removalRows as RemovalLogRow[];
    const blocked = blockedRows as BlockedTrackRow[];
    const autoLikeLog = autoLikeRows as AutoLikeLogRow[];
    const latestSnap = (snapRows[0] as AlgoSnapshotRow | undefined) || null;
    const snapCount = Number((snapCountRows[0] as { cnt?: number } | undefined)?.cnt || 0);

    const enriched = enrichTracksWithStats(tracks, events, settings);
    const blockedSet = new Set(blocked.map((b) => b.uri));
    const unrestoredRemovedSet = new Set(
      removals.filter((r) => !r.restored_at).map((r) => r.uri)
    );
    const autoLikeCandidates = findAutoLikeCandidates(
      tracks,
      events,
      settings,
      blockedSet,
      unrestoredRemovedSet
    );
    const qualifiedAutoLikes = autoLikeCandidates.filter((c) => c.qualified);
    const algorithm = analyzeAlgorithm(latestSnap, snapCount, tracks, events);
    const totalEvents = events.length;
    const totalSkips = events.filter((e) => e.skipped).length;
    const flaggedCount = enriched.filter((t) => t.flagged).length;

    return NextResponse.json({
      authenticated: true,
      user: {
        id: settings.spotify_user_id || session.userId,
        displayName: settings.display_name || session.displayName,
      },
      settings: {
        archive_playlist_id: settings.archive_playlist_id,
        archive_playlist_name: settings.archive_playlist_name,
        auto_remove_enabled: settings.auto_remove_enabled,
        auto_archive_before_remove: settings.auto_archive_before_remove,
        min_skip_rate: settings.min_skip_rate,
        min_starts: settings.min_starts,
        max_avg_completion: settings.max_avg_completion,
        stale_days: settings.stale_days,
        grace_days: settings.grace_days,
        rule_mode: settings.rule_mode,
        auto_like_enabled: settings.auto_like_enabled,
        auto_like_min_completes: settings.auto_like_min_completes,
        auto_like_max_skip_rate: settings.auto_like_max_skip_rate,
        auto_like_min_completion: settings.auto_like_min_completion,
        excluded_context_uris: settings.excluded_context_uris || [],
        last_synced_at: settings.last_synced_at,
        last_cron_at: settings.last_cron_at,
      },
      kpis: {
        activeLiked: enriched.length,
        totalEvents,
        overallSkipRate: totalEvents > 0 ? Number((totalSkips / totalEvents).toFixed(3)) : null,
        flaggedCount,
        qualifiedAutoLikes: qualifiedAutoLikes.length,
        removedCount: removals.filter((r) => !r.restored_at).length,
        pinnedCount: enriched.filter((t) => t.pinned).length,
      },
      tracks: enriched,
      recentEvents: events.slice(0, 60),
      removals,
      autoLikeCandidates: autoLikeCandidates.slice(0, 50),
      autoLikeLog,
      blockedTracks: blocked,
      algorithm,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to load dashboard";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
