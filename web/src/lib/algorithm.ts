import type { AlgoSnapshotRow, LikedTrackRow, PlayEventRow, SnapshotTrack } from "./db";
import { tasteProfile, type TasteProfile } from "./taste";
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

export interface ReviewTrack extends SnapshotTrack {
  rank: number;
  reason: string;
  personal_plays: number;
  family_plays: number;
  suggestion: string | null;
}

export interface AlgorithmAnalysis {
  captured_at: string | null;
  snapshot_count: number;
  alignment: number | null;
  family_plays: number;
  total_plays: number;
  family_only_tracks: number;
  new_artists: number;
  short_term_aligned_count: number;
  short_term_total: number;
  review: ReviewTrack[];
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
  allTracks: LikedTrackRow[],
  rawEvents: PlayEventRow[],
  profile: TasteProfile = tasteProfile([]),
  now = Date.now()
): AlgorithmAnalysis {
  // Spotify's Top lists are account-wide. Only suppress a playlist recording
  // when all observed plays in the last four weeks came from family sources.
  const since = now - 28 * 86_400_000;
  const played = new Map<string, { personal: number; family: number; skips: number }>();
  const familyAlbums = new Set<string>();
  const familyArtists = new Set<string>();
  const personalArtists = new Set<string>();
  const events: PlayEventRow[] = [];
  let familyPlays = 0;
  let totalPlays = 0;
  for (const ev of rawEvents) {
    const family = profile.isFamily(ev);
    if (!family) events.push(ev);
    const time = new Date(ev.played_at).getTime();
    if (!(time >= since && time <= now)) continue;
    totalPlays++;
    if (family) {
      familyPlays++;
      if (ev.album) familyAlbums.add(ev.album);
    }
    if (ev.artist) (family ? familyArtists : personalArtists).add(ev.artist.toLowerCase());
    if (!ev.uri) continue;
    const stats = played.get(ev.uri) || { personal: 0, family: 0, skips: 0 };
    if (family) stats.family++;
    else {
      stats.personal++;
      if (ev.skipped) stats.skips++;
    }
    played.set(ev.uri, stats);
  }
  const familyOnly = (uri: string) => {
    const stats = played.get(uri);
    return profile.familyTracks.has(uri) || Boolean(stats?.family && !stats.personal);
  };
  const likedTracks = allTracks.filter(t => !profile.familyTracks.has(t.uri));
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

  const review: ReviewTrack[] = [];
  const newArtists = new Set<string>();
  const longArtists = new Set((snapshot?.long_artists || []).map(a => a.name.toLowerCase()));
  let shortAligned = 0;
  let shortTotal = 0;
  let familyOnlyTracks = 0;
  (snapshot?.short_tracks || []).forEach((t, idx) => {
    const artist = t.primary_artist.toLowerCase();
    if (familyOnly(t.uri)) {
      familyOnlyTracks++;
      if (artist) familyArtists.add(artist);
      return;
    }
    if (artist) personalArtists.add(artist);
    shortTotal++;
    const choice = profile.choices.get(t.uri);
    if (choice === "not_mine") return;
    const key = `${canonicalText(t.primary_artist)}::${canonicalTitle(t.name)}`;
    if (choice === "personal" || likedTrackKeys.has(key) || likedArtistCounts.has(canonicalText(t.primary_artist))) {
      shortAligned++;
      return;
    }
    if (choice === "snooze") return;

    const stats = played.get(t.uri);
    const personal = stats?.personal ?? 0;
    const family = stats?.family ?? 0;
    let suggestion: string | null = null;
    if (family) suggestion = "Family listening? Also played on a family playlist.";
    else if (familyAlbums.has(t.album)) suggestion = "Family listening? Other songs on this album have family plays.";
    else if (/\b(disney|pixar|children['’]s music|nursery rhymes)\b/i.test(t.album))
      suggestion = "Family listening? Check the album before deciding.";
    else if (personal >= 3 && stats?.skips === 0) suggestion = "Part of my taste? Three or more plays without a skip.";
    else if (stats && stats.skips >= 2 && stats.skips * 2 >= personal)
      suggestion = "Not my taste? You skipped at least half your plays.";

    if (artist && !longArtists.has(artist)) newArtists.add(artist);
    review.push({
      ...t, rank: idx + 1, personal_plays: personal, family_plays: family, suggestion,
      reason: longArtists.has(artist)
        ? "In your yearly top artists, absent from Liked Songs"
        : "Outside Liked Songs and your yearly top artists",
    });
  });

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

  // Avoid hiding artists with independent personal listens. Spotify does not
  // provide per-playlist artist ranks, so retain the ordering of the other artists.
  function rankArtists(artists: AlgoSnapshotRow["short_artists"] = []) {
    return artists.filter(a => {
      const key = a.name.toLowerCase();
      return !familyArtists.has(key) || personalArtists.has(key);
    });
  }
  rankArtists(snapshot?.short_artists).forEach((a, i) =>
    shortMap.set(canonicalText(a.name), { name: a.name, rank: i + 1 })
  );
  rankArtists(snapshot?.medium_artists).forEach((a, i) =>
    medMap.set(canonicalText(a.name), { name: a.name, rank: i + 1 })
  );
  rankArtists(snapshot?.long_artists).forEach((a, i) =>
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
    alignment: shortTotal ? Math.round(shortAligned / shortTotal * 100) : null,
    family_plays: familyPlays,
    total_plays: totalPlays,
    family_only_tracks: familyOnlyTracks,
    new_artists: newArtists.size,
    short_term_aligned_count: shortAligned,
    short_term_total: shortTotal,
    review,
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
