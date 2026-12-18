import { NextResponse } from "next/server";
import { analyzeAlgorithm } from "@/lib/algorithm";
import {
  ensureSchema,
  getSettings,
  type AlgoSnapshotRow,
  type AutoLikeLogRow,
  type RemovalLogRow,
} from "@/lib/db";
import { evaluateLibrary } from "@/lib/library";
import { getSession } from "@/lib/session";

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ authenticated: false }, { status: 401 });
  }

  try {
    const sql = await ensureSchema();
    const settings = await getSettings();

    const [{ tracks, events, enriched, decisions, profile, candidates: autoLikeCandidates }, removalRows, snapRows, snapCountRows, autoLikeRows, blockedTracks] =
      await Promise.all([
        evaluateLibrary(settings),
        sql`SELECT * FROM removal_log ORDER BY removed_at DESC, id DESC`,
        sql`SELECT * FROM algo_snapshots ORDER BY captured_at DESC LIMIT 1`,
        sql`SELECT COUNT(*)::int AS cnt FROM algo_snapshots`,
        sql`SELECT * FROM auto_like_log WHERE reverted_at IS NULL ORDER BY liked_at DESC LIMIT 100`,
        sql`SELECT * FROM blocked_tracks ORDER BY blocked_at DESC LIMIT 500`,
      ]);

    const removals = removalRows as RemovalLogRow[];
    const autoLikeLog = autoLikeRows as AutoLikeLogRow[];
    const latestSnap = (snapRows[0] as AlgoSnapshotRow | undefined) || null;
    const snapCount = Number((snapCountRows[0] as { cnt?: number } | undefined)?.cnt || 0);

    const qualifiedAutoLikes = autoLikeCandidates.filter((c) => c.qualified);
    const algorithm = analyzeAlgorithm(latestSnap, snapCount, tracks, events, profile);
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
        last_edit_at: settings.last_edit_at,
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
      recentEvents: events.slice(0, 60).map(ev => ({ ...ev, family: profile.isFamily(ev) })),
      decisions: decisions.map(({ uri, label, decision, expires_at }) => ({ uri, label, decision, expires_at })),
      removals,
      autoLikeCandidates,
      autoLikeLog,
      blockedTracks,
      algorithm,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to load dashboard";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
