import type { AlgoSnapshotRow, LikedTrackRow, PlayEventRow, SnapshotTrack } from "./db";
import { canonicalText, canonicalTitle } from "./rules";

export interface ContextGrade {
  context: string;
  label: string;
  starts: number;
  skips: number;
  skip_rate: number;
  avg_completion: number | null;
  avg_listen_s: number;
  grade: "A" | "B" | "C" | "D" | "F" | null;
}

export interface ArtistDriftItem {
  name: string;
  short_rank: number | null;
  medium_rank: number | null;
  long_rank: number | null;
  liked_count: number;
  delta: number; // positive = rising, negative = fading
}

export interface StopPushingArtist {
  artist: string;
  starts: number;
  skips: number;
  skip_rate: number;
  avg_completion: number | null;
  in_liked: boolean;
}

export interface AlgorithmAnalysis {
  captured_at: string | null;
  snapshot_count: number;
  taste_purity_score: number | null; // 0-100
  short_term_aligned_count: number;
  short_term_total: number;
  pollution_tracks: Array<SnapshotTrack & { rank: number; reason: string }>;
  source_grades: ContextGrade[];
  discovery: {
    total_tracked: number;
    discovery_plays: number;
    discovery_rate: number | null; // % of plays outside Liked Songs
    discovery_hit_rate: number | null; // % of discovery plays NOT skipped
    echo_chamber_top5_pct: number; // % of Liked Songs from top 5 artists
  };
  rising_artists: ArtistDriftItem[];
  fading_artists: ArtistDriftItem[];
  core_artists: ArtistDriftItem[];
  stop_pushing: StopPushingArtist[];
}

function gradeFromMetrics(skipRate: number, avgCompletion: number): "A" | "B" | "C" | "D" | "F" {
  const score = (1 - skipRate) * 0.6 + avgCompletion * 0.4;
  if (score >= 0.8) return "A";
  if (score >= 0.65) return "B";
  if (score >= 0.5) return "C";
  if (score >= 0.35) return "D";
  return "F";
}

const CONTEXT_LABELS: Record<string, string> = {
  collection: "Liked Songs",
  playlist: "Playlists",
  album: "Albums",
  artist: "Artist Pages",
  autoplay: "Autoplay / Radio / Queue",
  spotify_export: "Imported History",
};

export function analyzeAlgorithm(
  snapshot: AlgoSnapshotRow | null,
  snapshotCount: number,
  likedTracks: LikedTrackRow[],
  events: PlayEventRow[]
): AlgorithmAnalysis {
  const likedTrackKeys = new Set(
    likedTracks.map((t) => `${canonicalText(t.primary_artist)}::${canonicalTitle(t.name)}`)
  );
  const likedArtistCounts = new Map<string, number>();
  for (const t of likedTracks) {
    const k = canonicalText(t.primary_artist);
    if (k) likedArtistCounts.set(k, (likedArtistCounts.get(k) || 0) + 1);
  }

  // Top 5 artists concentration in Liked Songs
  const top5Total = [...likedArtistCounts.values()]
    .sort((a, b) => b - a)
    .slice(0, 5)
    .reduce((a, b) => a + b, 0);
  const echoChamberTop5Pct =
    likedTracks.length > 0 ? Math.round((top5Total / likedTracks.length) * 100) : 0;

  // 1. Taste Profile Purity & Pollution Detector (short-term Top 50 vs Liked Songs + Long-Term)
  let tastePurityScore: number | null = null;
  let shortAligned = 0;
  const shortTracks = snapshot?.short_tracks || [];
  const longArtistSet = new Set(
    (snapshot?.long_artists || []).map((a) => canonicalText(a.name))
  );
  const pollutionTracks: Array<SnapshotTrack & { rank: number; reason: string }> = [];

  if (shortTracks.length > 0) {
    shortTracks.forEach((t, idx) => {
      const tkey = `${canonicalText(t.primary_artist)}::${canonicalTitle(t.name)}`;
      const akey = canonicalText(t.primary_artist);
      const isLikedTrack = likedTrackKeys.has(tkey);
      const isLikedArtist = likedArtistCounts.has(akey);
      const isLongArtist = longArtistSet.has(akey);

      if (isLikedTrack || isLikedArtist) {
        shortAligned += 1;
      } else {
        pollutionTracks.push({
          ...t,
          rank: idx + 1,
          reason: isLongArtist
            ? "Unliked track (artist in 1yr Top 50)"
            : "Outside Liked Songs & 1yr Taste Profile",
        });
      }
    });
    tastePurityScore = Math.round((shortAligned / shortTracks.length) * 100);
  }

  // 2. Source Context Grading (Autoplay vs Liked Songs vs Playlists vs Albums)
  const byContext = new Map<
    string,
    { starts: number; skips: number; measured: number; totalComp: number; totalMs: number }
  >();
  let discoveryPlays = 0;
  let discoveryFinished = 0;

  // Track artist skip behavior outside Liked Songs ("Stop pushing these")
  const pushStats = new Map<
    string,
    { display: string; starts: number; skips: number; measured: number; totalComp: number }
  >();

  for (const ev of events) {
    const ctx = ev.context_type || (ev.source === "spotify_export" ? "spotify_export" : "autoplay");
    const bucket = byContext.get(ctx) || { starts: 0, skips: 0, measured: 0, totalComp: 0, totalMs: 0 };
    bucket.starts += 1;
    if (ev.skipped) bucket.skips += 1;
    if (ev.completion !== null) {
      bucket.totalComp += ev.completion;
      bucket.measured++;
    }
    bucket.totalMs += Number(ev.ms_played || 0);
    byContext.set(ctx, bucket);

    const tkey = `${canonicalText(ev.artist)}::${canonicalTitle(ev.track)}`;
    const isLiked = likedTrackKeys.has(tkey);
    if (!isLiked) {
      discoveryPlays += 1;
      if (!ev.skipped) discoveryFinished += 1;
    }

    const akey = canonicalText(ev.artist);
    if (akey && ctx !== "collection") {
      const p = pushStats.get(akey) || {
        display: ev.artist,
        starts: 0,
        skips: 0,
        measured: 0, totalComp: 0,
      };
      p.starts += 1;
      if (ev.skipped) p.skips += 1;
      if (ev.completion !== null) {
        p.totalComp += ev.completion;
        p.measured++;
      }
      pushStats.set(akey, p);
    }
  }

  const sourceGrades: ContextGrade[] = [...byContext.entries()]
    .map(([ctx, b]) => {
      const skipRate = b.starts > 0 ? Number((b.skips / b.starts).toFixed(3)) : 0;
      const avgComp = b.measured ? Number((b.totalComp / b.measured).toFixed(3)) : null;
      const avgListenS = b.starts > 0 ? Number((b.totalMs / b.starts / 1000).toFixed(1)) : 0;
      return {
        context: ctx,
        label: CONTEXT_LABELS[ctx] || ctx,
        starts: b.starts,
        skips: b.skips,
        skip_rate: skipRate,
        avg_completion: avgComp,
        avg_listen_s: avgListenS,
        grade: avgComp === null ? null : gradeFromMetrics(skipRate, avgComp),
      };
    })
    .sort((a, b) => b.starts - a.starts);

  const stopPushing: StopPushingArtist[] = [...pushStats.entries()]
    .map(([akey, p]) => ({
      artist: p.display,
      starts: p.starts,
      skips: p.skips,
      skip_rate: Number((p.skips / p.starts).toFixed(3)),
      avg_completion: p.measured ? Number((p.totalComp / p.measured).toFixed(3)) : null,
      in_liked: likedArtistCounts.has(akey),
    }))
    .filter((a) => a.skips >= 2 && a.skip_rate >= 0.5)
    .sort((a, b) => b.skips - a.skips || b.skip_rate - a.skip_rate)
    .slice(0, 12);

  // 3. Algorithm Drift: 4-week vs 6-month vs 1-year Top 50 Artists
  const shortMap = new Map<string, { name: string; rank: number }>();
  const medMap = new Map<string, { name: string; rank: number }>();
  const longMap = new Map<string, { name: string; rank: number }>();

  (snapshot?.short_artists || []).forEach((a, i) =>
    shortMap.set(canonicalText(a.name), { name: a.name, rank: i + 1 })
  );
  (snapshot?.medium_artists || []).forEach((a, i) =>
    medMap.set(canonicalText(a.name), { name: a.name, rank: i + 1 })
  );
  (snapshot?.long_artists || []).forEach((a, i) =>
    longMap.set(canonicalText(a.name), { name: a.name, rank: i + 1 })
  );

  const allArtistKeys = new Set([...shortMap.keys(), ...medMap.keys(), ...longMap.keys()]);
  const driftRows: ArtistDriftItem[] = [];

  for (const k of allArtistKeys) {
    const s = shortMap.get(k);
    const m = medMap.get(k);
    const l = longMap.get(k);
    const name = s?.name || m?.name || l?.name || k;
    const baseRank = l?.rank ?? m?.rank ?? 55;
    const currentRank = s?.rank ?? 55;
    driftRows.push({
      name,
      short_rank: s?.rank ?? null,
      medium_rank: m?.rank ?? null,
      long_rank: l?.rank ?? null,
      liked_count: likedArtistCounts.get(k) || 0,
      delta: baseRank - currentRank,
    });
  }

  const risingArtists = driftRows
    .filter((a) => a.short_rank !== null && a.delta >= 8)
    .sort((a, b) => b.delta - a.delta || (a.short_rank ?? 99) - (b.short_rank ?? 99))
    .slice(0, 10);

  const fadingArtists = driftRows
    .filter((a) => a.short_rank === null && (a.long_rank !== null || a.medium_rank !== null))
    .sort((a, b) => (a.long_rank ?? a.medium_rank ?? 99) - (b.long_rank ?? b.medium_rank ?? 99))
    .slice(0, 10);

  const coreArtists = driftRows
    .filter((a) => a.short_rank !== null && a.long_rank !== null && a.short_rank <= 20 && a.long_rank <= 20)
    .sort((a, b) => (a.short_rank! + a.long_rank!) - (b.short_rank! + b.long_rank!))
    .slice(0, 8);

  return {
    captured_at: snapshot?.captured_at || null,
    snapshot_count: snapshotCount,
    taste_purity_score: tastePurityScore,
    short_term_aligned_count: shortAligned,
    short_term_total: shortTracks.length,
    pollution_tracks: pollutionTracks,
    source_grades: sourceGrades,
    discovery: {
      total_tracked: events.length,
      discovery_plays: discoveryPlays,
      discovery_rate:
        events.length > 0 ? Number((discoveryPlays / events.length).toFixed(3)) : null,
      discovery_hit_rate:
        discoveryPlays > 0 ? Number((discoveryFinished / discoveryPlays).toFixed(3)) : null,
      echo_chamber_top5_pct: echoChamberTop5Pct,
    },
    rising_artists: risingArtists,
    fading_artists: fadingArtists,
    core_artists: coreArtists,
    stop_pushing: stopPushing,
  };
}
