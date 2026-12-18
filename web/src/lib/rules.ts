import crypto from "crypto";
import type { AppSettings, LikedTrackRow, PlayEventRow } from "./db";

const EDITION_PATTERNS = [
  /\s*[([][^)\]]*(?:remaster|deluxe|anniversary|edition|version|mix|edit|live|acoustic|mono|stereo|bonus|explicit|clean|single|feat\.?|ft\.?)[^)\]]*[)\]]/gi,
  /\s+-\s+(?:remaster(?:ed)?|live|acoustic|radio edit|single version|album version|mono|stereo|deluxe|bonus track|.*remaster).*$/gi,
  /\s+(?:feat\.?|ft\.?)\s+.*$/gi,
];

export function canonicalText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function canonicalTitle(title: string): string {
  let cleaned = title.trim().toLowerCase();
  for (const pat of EDITION_PATTERNS) {
    cleaned = cleaned.replace(pat, "");
  }
  cleaned = cleaned.replace(/[^a-z0-9]+/g, " ").trim();
  return cleaned || canonicalText(title);
}

export interface NormalizedIncomingEvent {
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

/** Normalize an event from live_watch, Spotify Extended Streaming History, or Account Data. */
export function normalizeIncomingEvent(raw: Record<string, unknown>): NormalizedIncomingEvent | null {
  if (!raw || typeof raw !== "object") return null;

  let uri = "";
  let artist = "";
  let track = "";
  let album = "";
  let durationMs = 0;
  let msPlayed = 0;
  let reasonEnd = "";
  let source = "live_watch";
  let contextType = "";
  let contextUri = "";
  let playedAt = "";
  let explicitSkipped: boolean | null = null;

  if (raw.source === "live_watch" || ("ms_played" in raw && "artist" in raw && "track" in raw)) {
    uri = String(raw.uri || "");
    artist = String(raw.artist || "");
    track = String(raw.track || "");
    album = String(raw.album || "");
    durationMs = Number(raw.duration_ms || 0);
    msPlayed = Number(raw.ms_played || 0);
    reasonEnd = String(raw.reason_end || "");
    source = String(raw.source || "live_watch");
    contextType = String(raw.context_type || (source === "spotify_export" ? "spotify_export" : "autoplay"));
    contextUri = String(raw.context_uri || "");
    playedAt = String(raw.ts || raw.played_at || new Date().toISOString());
    if (typeof raw.skipped === "boolean") explicitSkipped = raw.skipped;
  } else if ("ms_played" in raw || "spotify_track_uri" in raw) {
    // Spotify Extended Streaming History JSON
    uri = String(raw.spotify_track_uri || "");
    artist = String(raw.master_metadata_album_artist_name || "");
    track = String(raw.master_metadata_track_name || "");
    album = String(raw.master_metadata_album_album_name || "");
    msPlayed = Number(raw.ms_played || 0);
    reasonEnd = String(raw.reason_end || "");
    source = "spotify_export";
    contextType = "spotify_export";
    playedAt = String(raw.ts || "");
    if (typeof raw.skipped === "boolean") explicitSkipped = raw.skipped;
  } else if ("msPlayed" in raw || "endTime" in raw) {
    // Spotify Standard Account Data JSON
    artist = String(raw.artistName || "");
    track = String(raw.trackName || "");
    msPlayed = Number(raw.msPlayed || 0);
    source = "spotify_export";
    contextType = "spotify_export";
    const endTime = String(raw.endTime || "");
    playedAt = endTime ? endTime.replace(" ", "T") + ":00Z" : "";
  } else {
    return null;
  }

  if (!Number.isFinite(msPlayed) || !Number.isFinite(durationMs) || msPlayed <= 0 || (!uri && (!artist || !track)) || !playedAt) return null;

  const parsedDate = new Date(playedAt);
  if (Number.isNaN(parsedDate.getTime())) return null;
  const isoTs = parsedDate.toISOString();

  const completion =
    typeof raw.completion === "number"
      ? Math.max(0, Math.min(1, raw.completion))
      : durationMs > 0
      ? Math.min(1, msPlayed / durationMs)
      : null;

  let skipped = false;
  if (reasonEnd.toLowerCase() === "fwdbtn") {
    skipped = true;
  } else if (explicitSkipped !== null) {
    skipped = explicitSkipped;
  } else if (reasonEnd.toLowerCase() === "trackdone") {
    skipped = false;
  } else if (completion !== null) {
    skipped = completion < 0.5;
  } else {
    skipped = msPlayed < 30_000;
  }

  const dedupeRaw = `${uri || `${canonicalText(artist)}::${canonicalTitle(track)}`}::${isoTs}::${msPlayed}`;
  const dedupeKey = crypto.createHash("sha256").update(dedupeRaw).digest("hex").slice(0, 32);

  return {
    dedupe_key: dedupeKey,
    uri,
    artist,
    track,
    album,
    duration_ms: Math.round(durationMs),
    ms_played: Math.round(msPlayed),
    completion: completion === null ? null : Number(completion.toFixed(3)),
    skipped,
    reason_end: reasonEnd,
    source,
    context_type: contextType,
    context_uri: contextUri,
    played_at: isoTs,
  };
}

function classify(ev: PlayEventRow, ratio: number | null) {
  const reason = ev.reason_end.toLowerCase();
  const isSkip = ev.skipped || reason === "fwdbtn";
  const isDone = !isSkip && (reason === "trackdone" || (ratio !== null && ratio >= 0.85));
  return { isDone, isSkip };
}

export interface EnrichedTrack extends LikedTrackRow {
  starts: number;
  plays: number;
  completed: number;
  skips: number;
  skip_rate: number | null;
  avg_listen_s: number;
  avg_completion: number | null;
  total_minutes: number;
  last_played: string | null;
  flagged: boolean;
  stale_review: boolean;
  flag_reason: string | null;
}

export function enrichTracksWithStats(
  tracks: LikedTrackRow[],
  events: PlayEventRow[],
  settings: AppSettings,
  now: Date = new Date(),
  history?: { covered: boolean; latest: Map<string, string>; protectedUris?: Set<string> }
): EnrichedTrack[] {
  const byUri = new Map<string, PlayEventRow[]>();
  for (const ev of events) {
    if (!ev.uri) continue;
    const list = byUri.get(ev.uri) || [];
    list.push(ev);
    byUri.set(ev.uri, list);
  }

  const nowMs = now.getTime();
  const graceCutoffMs = nowMs - settings.grace_days * 86_400_000;
  const staleCutoffMs = nowMs - settings.stale_days * 86_400_000;

  return tracks.map((t) => {
    const matched = byUri.get(t.uri) || [];

    let starts = 0;
    let plays = 0;
    let completed = 0;
    let skips = 0;
    let totalMs = 0;
    const ratios: number[] = [];
    let lastPlayed: string | null = null;

    for (const ev of matched) {
      starts += 1;
      const ms = Number(ev.ms_played || 0);
      totalMs += ms;
      const effDur = t.duration_ms || ev.duration_ms || 0;
      const ratio = effDur > 0 ? Math.min(1, ms / effDur) : ev.completion || null;
      if (ratio !== null) ratios.push(ratio);

      const { isDone, isSkip } = classify(ev, ratio);
      if (isSkip) skips += 1;
      if (isDone) completed += 1;
      if (!isSkip && (isDone || ms >= 30_000)) {
        plays += 1;
      }
      if (!lastPlayed || ev.played_at > lastPlayed) {
        lastPlayed = ev.played_at;
      }
    }

    const avgListenS = starts > 0 ? Number(((totalMs / starts) / 1000).toFixed(1)) : 0;
    const avgCompletion =
      ratios.length > 0
        ? Number((ratios.reduce((a, b) => a + b, 0) / ratios.length).toFixed(3))
        : null;
    const skipRate = starts > 0 ? Number((skips / starts).toFixed(3)) : null;

    // Evaluate auto-removal rules (pinned tracks & recently liked grace-period tracks are protected)
    let flagged = false;
    let flagReason: string | null = null;
    const addedMs = t.added_at ? new Date(t.added_at).getTime() : 0;
    const outsideGrace = addedMs > 0 && addedMs <= graceCutoffMs;
    let staleReview = false;
    const recorded = history?.latest.get(t.uri);
    const latest = recorded && (!lastPlayed || new Date(recorded) > new Date(lastPlayed)) ? recorded : lastPlayed;

    if (!t.pinned && t.active && outsideGrace && !history?.protectedUris?.has(t.uri)) {
      if (
        starts >= settings.min_starts &&
        skipRate !== null &&
        skipRate >= settings.min_skip_rate
      ) {
        flagged = true;
        flagReason = `Skip rate ${Math.round(skipRate * 100)}% (${skips}/${starts})`;
      } else if (
        starts >= settings.min_starts &&
        avgCompletion !== null &&
        avgCompletion <= settings.max_avg_completion
      ) {
        flagged = true;
        flagReason = `Avg completion ${Math.round(avgCompletion * 100)}% (${starts} starts)`;
      } else if (
        settings.rule_mode === "skip_or_stale" &&
        addedMs <= staleCutoffMs &&
        (!latest || new Date(latest).getTime() < staleCutoffMs)
      ) {
        // A truncated event list or a gap in observation is never removal evidence.
        if (history?.covered && recorded && latest) {
          flagged = true;
          flagReason = `No recorded starts in ${settings.stale_days}d`;
        } else {
          staleReview = true;
        }
      }
    }

    return {
      ...t,
      starts,
      plays,
      completed,
      skips,
      skip_rate: skipRate,
      avg_listen_s: avgListenS,
      avg_completion: avgCompletion,
      total_minutes: Number((totalMs / 60_000).toFixed(1)),
      last_played: latest,
      stale_review: staleReview,
      flagged,
      flag_reason: flagReason,
    };
  });
}

export interface AutoLikeCandidate {
  uri: string;
  artist: string;
  track: string;
  album: string;
  duration_ms: number;
  starts: number;
  completed: number;
  skips: number;
  skip_rate: number;
  avg_completion: number;
  avg_listen_s: number;
  last_played: string;
  qualified: boolean;
  reason: string;
}

export function findAutoLikeCandidates(
  activeLiked: LikedTrackRow[],
  events: PlayEventRow[],
  settings: AppSettings,
  blockedUris: Set<string>,
  unrestoredRemovedUris: Set<string> = new Set()
): AutoLikeCandidate[] {
  const likedUris = new Set(activeLiked.map((t) => t.uri));
  const likedKeys = new Set(
    activeLiked.map((t) => `${canonicalText(t.primary_artist)}::${canonicalTitle(t.name)}`)
  );
  const excludedContexts = new Set(
    Array.isArray(settings.excluded_context_uris) ? settings.excluded_context_uris : []
  );

  // Require all qualifying listens to belong to the same recording.
  const groups = new Map<
    string,
    {
      uri: string;
      artist: string;
      track: string;
      album: string;
      duration_ms: number;
      starts: number;
      completed: number;
      skips: number;
      totalComp: number;
      measured: number;
      totalMs: number;
      lastPlayed: string;
    }
  >();

  for (const ev of events) {
    if (!/^spotify:track:[A-Za-z0-9]+$/.test(ev.uri)) continue;
    if (ev.context_uri && excludedContexts.has(ev.context_uri)) continue;
    if (likedUris.has(ev.uri) || blockedUris.has(ev.uri) || unrestoredRemovedUris.has(ev.uri)) {
      continue;
    }

    const akey = canonicalText(ev.artist || "");
    const tkey = canonicalTitle(ev.track || "");
    if (akey && tkey && likedKeys.has(`${akey}::${tkey}`)) continue;
    const key = ev.uri;

    const cur = groups.get(key) || {
      uri: ev.uri,
      artist: ev.artist,
      track: ev.track,
      album: ev.album,
      duration_ms: ev.duration_ms || 0,
      starts: 0,
      completed: 0,
      skips: 0,
      totalComp: 0,
      measured: 0,
      totalMs: 0,
      lastPlayed: ev.played_at,
    };

    cur.starts += 1;
    const ms = Number(ev.ms_played || 0);
    cur.totalMs += ms;
    const ratio = ev.duration_ms > 0 ? Math.min(1, ms / ev.duration_ms) : ev.completion || null;
    if (ratio !== null) {
      cur.totalComp += ratio;
      cur.measured += 1;
    }
    const { isDone, isSkip } = classify(ev, ratio);
    if (isDone) cur.completed += 1;
    if (isSkip) cur.skips += 1;
    if (ev.played_at > cur.lastPlayed) {
      cur.lastPlayed = ev.played_at;
      cur.uri = ev.uri;
    }
    groups.set(key, cur);
  }

  const out: AutoLikeCandidate[] = [];
  for (const g of groups.values()) {
    if (g.completed < 1 || !g.measured) continue;
    const skipRate = Number((g.skips / g.starts).toFixed(3));
    const avgComp = Number((g.totalComp / g.measured).toFixed(3));
    const avgListenS = Number((g.totalMs / g.starts / 1000).toFixed(1));
    const qualified =
      g.measured === g.starts &&
      g.completed >= settings.auto_like_min_completes &&
      skipRate <= settings.auto_like_max_skip_rate &&
      avgComp >= settings.auto_like_min_completion;

    out.push({
      uri: g.uri,
      artist: g.artist,
      track: g.track,
      album: g.album,
      duration_ms: g.duration_ms,
      starts: g.starts,
      completed: g.completed,
      skips: g.skips,
      skip_rate: skipRate,
      avg_completion: avgComp,
      avg_listen_s: avgListenS,
      last_played: g.lastPlayed,
      qualified,
      reason: `${g.completed} full plays · ${Math.round(avgComp * 100)}% avg · ${Math.round(skipRate * 100)}% skip`,
    });
  }

  return out.sort(
    (a, b) =>
      Number(b.qualified) - Number(a.qualified) ||
      b.completed - a.completed ||
      b.avg_completion - a.avg_completion
  );
}
