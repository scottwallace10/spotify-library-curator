"""Local library snapshot storage, mutation logging, filtering, and analytics."""

from __future__ import annotations

import csv
import json
import re
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_EDITION_PATTERNS = [
    r"\s*[\(\[](?:[^)\]]*(?:remaster|deluxe|anniversary|edition|version|mix|edit|live|acoustic|mono|stereo|bonus|explicit|clean|single|feat\.?|ft\.?)[^)\]]*)[\)\]]",
    r"\s+-\s+(?:remaster(?:ed)?|live|acoustic|radio edit|single version|album version|mono|stereo|deluxe|bonus track|.*remaster).*$",
    r"\s+(?:feat\.?|ft\.?)\s+.*$",
]
_NON_ALNUM = re.compile(r"[^a-z0-9]+")


def parse_year(release_date: str | None) -> int | None:
    if not release_date or len(release_date) < 4:
        return None
    try:
        return int(release_date[:4])
    except ValueError:
        return None


def canonical_text(text: str) -> str:
    return _NON_ALNUM.sub(" ", text.lower()).strip()


def canonical_title(title: str) -> str:
    """Normalize a track title so remasters/deluxe/single editions group together."""
    cleaned = title.strip().lower()
    for pat in _EDITION_PATTERNS:
        cleaned = re.sub(pat, "", cleaned, flags=re.IGNORECASE)
    cleaned = _NON_ALNUM.sub(" ", cleaned).strip()
    return cleaned or canonical_text(title)


def normalize_track(
    raw_track: dict[str, Any] | None,
    *,
    added_at: str | None = None,
    added_by: str | None = None,
) -> dict[str, Any] | None:
    if not raw_track or not isinstance(raw_track, dict):
        return None

    item_type = raw_track.get("type", "track")
    artists_raw = raw_track.get("artists") or []
    artists = [a.get("name", "") for a in artists_raw if isinstance(a, dict) and a.get("name")]
    artist_ids = [a.get("id", "") for a in artists_raw if isinstance(a, dict) and a.get("id")]

    album_raw = raw_track.get("album") or raw_track.get("show") or {}
    release_date = album_raw.get("release_date") or raw_track.get("release_date") or ""

    track_id = raw_track.get("id") or ""
    uri = raw_track.get("uri") or (f"spotify:{item_type}:{track_id}" if track_id else "")

    return {
        "id": track_id,
        "uri": uri,
        "type": item_type,
        "name": raw_track.get("name") or "",
        "artists": artists,
        "artist_ids": artist_ids,
        "primary_artist": artists[0] if artists else "",
        "album": album_raw.get("name") or "",
        "album_id": album_raw.get("id") or "",
        "album_type": album_raw.get("album_type") or "",
        "release_date": release_date,
        "release_year": parse_year(release_date),
        "duration_ms": int(raw_track.get("duration_ms") or 0),
        "explicit": bool(raw_track.get("explicit", False)),
        "is_local": bool(raw_track.get("is_local", False)),
        "is_playable": raw_track.get("is_playable"),
        "added_at": added_at or "",
        "added_by": added_by or "",
    }


def extract_playlist_entry_track(entry: dict[str, Any]) -> dict[str, Any] | None:
    """Handle both modern 2026 `entry['item']` and legacy `entry['track']` payloads."""
    raw = entry.get("item")
    if raw is None:
        raw = entry.get("track")
    added_by = (entry.get("added_by") or {}).get("id") if isinstance(entry.get("added_by"), dict) else None
    return normalize_track(raw, added_at=entry.get("added_at"), added_by=added_by)


def normalize_playlist(
    raw_pl: dict[str, Any],
    *,
    raw_items: list[dict[str, Any]] | None = None,
    fetch_error: str | None = None,
) -> dict[str, Any]:
    owner = raw_pl.get("owner") or {}
    items_meta = raw_pl.get("items") or raw_pl.get("tracks") or {}
    reported_total = items_meta.get("total") if isinstance(items_meta, dict) else None

    normalized_items: list[dict[str, Any]] = []
    if raw_items is not None:
        for entry in raw_items:
            t = extract_playlist_entry_track(entry)
            if t is not None:
                normalized_items.append(t)

    return {
        "id": raw_pl.get("id") or "",
        "uri": raw_pl.get("uri") or "",
        "name": raw_pl.get("name") or "",
        "description": raw_pl.get("description") or "",
        "owner_id": owner.get("id") or "",
        "owner_name": owner.get("display_name") or owner.get("id") or "",
        "public": raw_pl.get("public"),
        "collaborative": bool(raw_pl.get("collaborative", False)),
        "snapshot_id": raw_pl.get("snapshot_id") or "",
        "reported_total": reported_total,
        "items_fetched": raw_items is not None,
        "fetch_error": fetch_error,
        "items": normalized_items,
    }


def normalize_saved_album(entry: dict[str, Any]) -> dict[str, Any]:
    album = entry.get("album") or {}
    artists = [a.get("name", "") for a in (album.get("artists") or []) if a.get("name")]
    release_date = album.get("release_date") or ""
    return {
        "id": album.get("id") or "",
        "uri": album.get("uri") or "",
        "name": album.get("name") or "",
        "artists": artists,
        "primary_artist": artists[0] if artists else "",
        "album_type": album.get("album_type") or "",
        "total_tracks": int(album.get("total_tracks") or 0),
        "release_date": release_date,
        "release_year": parse_year(release_date),
        "added_at": entry.get("added_at") or "",
    }


def snapshot_path(data_dir: Path) -> Path:
    return data_dir / "library.json"


def liked_csv_path(data_dir: Path) -> Path:
    return data_dir / "liked_songs.csv"


def mutations_path(data_dir: Path) -> Path:
    return data_dir / "mutations.jsonl"


def save_snapshot(data_dir: Path, snapshot: dict[str, Any]) -> Path:
    data_dir.mkdir(parents=True, exist_ok=True)
    path = snapshot_path(data_dir)
    path.write_text(json.dumps(snapshot, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    export_liked_csv(data_dir, snapshot.get("liked_songs") or [])
    return path


def export_liked_csv(data_dir: Path, liked_songs: list[dict[str, Any]]) -> Path:
    data_dir.mkdir(parents=True, exist_ok=True)
    path = liked_csv_path(data_dir)
    fieldnames = [
        "added_at",
        "name",
        "primary_artist",
        "artists",
        "album",
        "release_date",
        "release_year",
        "duration_ms",
        "explicit",
        "uri",
    ]
    with path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for t in liked_songs:
            writer.writerow(
                {
                    "added_at": t.get("added_at", ""),
                    "name": t.get("name", ""),
                    "primary_artist": t.get("primary_artist", ""),
                    "artists": "; ".join(t.get("artists") or []),
                    "album": t.get("album", ""),
                    "release_date": t.get("release_date", ""),
                    "release_year": t.get("release_year") or "",
                    "duration_ms": t.get("duration_ms", 0),
                    "explicit": t.get("explicit", False),
                    "uri": t.get("uri", ""),
                }
            )
    return path


def load_snapshot(data_dir: Path) -> dict[str, Any]:
    path = snapshot_path(data_dir)
    if not path.exists():
        raise FileNotFoundError(
            f"No local library snapshot found at {path}. Run `python3 spotify_tool.py sync` first."
        )
    return json.loads(path.read_text(encoding="utf-8"))


def log_mutation(data_dir: Path, record: dict[str, Any]) -> Path:
    data_dir.mkdir(parents=True, exist_ok=True)
    path = mutations_path(data_dir)
    entry = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        **record,
    }
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    return path


def load_mutations(data_dir: Path) -> list[dict[str, Any]]:
    path = mutations_path(data_dir)
    if not path.exists():
        return []
    records: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            records.append(json.loads(line))
    return records


# ----------------------------------------------------------------------
# Analysis & filtering
# ----------------------------------------------------------------------
def find_duplicates(tracks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Find potential duplicate tracks (same primary artist + canonical title)."""
    groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for t in tracks:
        artist_key = canonical_text(t.get("primary_artist") or "")
        title_key = canonical_title(t.get("name") or "")
        if not artist_key or not title_key:
            continue
        groups[(artist_key, title_key)].append(t)

    duplicates: list[dict[str, Any]] = []
    for (artist_key, title_key), items in groups.items():
        if len(items) > 1:
            unique_uris = {i.get("uri") for i in items}
            durations = [int(i.get("duration_ms") or 0) for i in items]
            duplicates.append(
                {
                    "artist_key": artist_key,
                    "title_key": title_key,
                    "exact_uri_dup": len(unique_uris) < len(items),
                    "duration_spread_ms": (max(durations) - min(durations)) if durations else 0,
                    "tracks": items,
                }
            )
    duplicates.sort(key=lambda g: (-len(g["tracks"]), g["artist_key"], g["title_key"]))
    return duplicates


def select_duplicates_to_prune(snapshot: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Return (kept_tracks, tracks_to_remove) preferring active/playlist/earliest organic copies."""
    liked = snapshot.get("liked_songs") or []
    top_uris = {
        t.get("uri")
        for lst in (snapshot.get("top_tracks") or {}).values()
        for t in lst
        if t.get("uri")
    }
    pl_uris = {
        t.get("uri")
        for pl in (snapshot.get("playlists") or [])
        for t in (pl.get("items") or [])
        if t.get("uri")
    }
    recent_uris = {
        (e.get("track") or {}).get("uri")
        for e in (snapshot.get("recently_played") or [])
        if isinstance(e.get("track"), dict) and e["track"].get("uri")
    }

    # Detect single-day bulk-import days (>= 50 tracks added on the same day)
    day_counts = Counter((t.get("added_at") or "")[:10] for t in liked if t.get("added_at"))
    bulk_days = {day for day, c in day_counts.items() if day and c >= 50}

    kept: list[dict[str, Any]] = []
    to_remove: list[dict[str, Any]] = []

    for grp in find_duplicates(liked):
        def keep_score(t: dict[str, Any]) -> tuple[int, int, int, int, str]:
            uri = t.get("uri") or ""
            added = t.get("added_at") or ""
            day = added[:10]
            # Invert date digits so earlier (older) original saves win ties
            inv_date = "".join(str(9 - int(ch)) if ch.isdigit() else ch for ch in (added or "9999"))
            return (
                1 if uri in top_uris else 0,
                1 if uri in pl_uris else 0,
                1 if uri in recent_uris else 0,
                1 if (day and day not in bulk_days) else 0,
                inv_date,
            )

        ranked = sorted(grp["tracks"], key=keep_score, reverse=True)
        kept.append(ranked[0])
        to_remove.extend(ranked[1:])

    return kept, to_remove


# ----------------------------------------------------------------------
# Streaming history import (Spotify Extended History, Account Data, & Live Watch JSONL)
# ----------------------------------------------------------------------
def _normalize_stream_row(row: dict[str, Any], *, min_ms: int = 0) -> dict[str, Any] | None:
    if not isinstance(row, dict):
        return None

    # Live watch JSONL format (`source == "live_watch"` or has `ms_played` + `artist` + `track`)
    if row.get("source") == "live_watch" or ("ms_played" in row and "artist" in row and "track" in row):
        ms = int(row.get("ms_played") or 0)
        if ms < min_ms or ms <= 0:
            return None
        ts = str(row.get("ts") or "")
        return {
            "ts": ts,
            "date": str(row.get("date") or ts[:10]),
            "album": str(row.get("album") or ""),
            "ms_played": ms,
            "duration_ms": int(row.get("duration_ms") or 0),
            "uri": str(row.get("uri") or ""),
            "artist": str(row.get("artist") or ""),
            "track": str(row.get("track") or ""),
            "skipped": row.get("skipped") if isinstance(row.get("skipped"), bool) else None,
            "reason_end": str(row.get("reason_end") or ""),
            "context_type": str(row.get("context_type") or ""),
            "context_uri": str(row.get("context_uri") or ""),
            "source": str(row.get("source") or "live_watch"),
        }

    # Spotify Extended Streaming History format
    if "ms_played" in row or "spotify_track_uri" in row:
        ms = int(row.get("ms_played") or 0)
        if ms < min_ms or ms <= 0:
            return None
        uri = row.get("spotify_track_uri") or ""
        artist = row.get("master_metadata_album_artist_name") or ""
        track = row.get("master_metadata_track_name") or ""
        ts = row.get("ts") or ""
        if not (uri or (artist and track)):
            return None
        skipped_val = row.get("skipped")
        return {
            "ts": ts,
            "date": ts[:10],
            "ms_played": ms,
            "duration_ms": 0,
            "source": "spotify_export",
            "context_type": "spotify_export",
            "uri": uri,
            "artist": artist,
            "track": track,
            "album": row.get("master_metadata_album_album_name") or "",
            "skipped": bool(skipped_val) if isinstance(skipped_val, bool) else None,
            "reason_end": str(row.get("reason_end") or ""),
        }

    # Spotify Standard Account Data format (last 1 year)
    if "msPlayed" in row or "endTime" in row:
        ms = int(row.get("msPlayed") or 0)
        if ms < min_ms or ms <= 0:
            return None
        artist = row.get("artistName") or ""
        track = row.get("trackName") or ""
        ts = (row.get("endTime") or "").replace(" ", "T")
        if len(ts) == 16:
            ts += ":00Z"
        if not (artist and track):
            return None
        return {
            "ts": ts,
            "date": ts[:10],
            "ms_played": ms,
            "duration_ms": 0,
            "source": "spotify_export",
            "context_type": "spotify_export",
            "uri": "",
            "artist": artist,
            "track": track,
            "skipped": None,
            "reason_end": "",
        }

    return None


def load_streaming_history(history_path: Path, *, min_ms: int = 0) -> list[dict[str, Any]]:
    """Load streaming records from a Spotify export (.zip/.json/dir) or live watch .jsonl.

    By default `min_ms=0` keeps all attempts (>0ms) so skips and average listen time
    are measured accurately.
    """
    import zipfile

    raw_rows: list[dict[str, Any]] = []

    def _read_json_bytes(raw: bytes) -> None:
        text = raw.decode("utf-8", errors="replace").strip()
        if not text:
            return
        if text.startswith("["):
            try:
                data = json.loads(text)
            except json.JSONDecodeError:
                return
            if isinstance(data, list):
                raw_rows.extend(r for r in data if isinstance(r, dict))
        else:
            # JSONL (one JSON object per line)
            for line in text.splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(obj, dict):
                    raw_rows.append(obj)

    if history_path.is_file() and history_path.suffix.lower() == ".zip":
        with zipfile.ZipFile(history_path) as zf:
            for name in sorted(zf.namelist()):
                base = Path(name).name.lower()
                if base.endswith((".json", ".jsonl")) and (
                    "streaming_history_audio" in base
                    or "streaminghistory" in base
                    or "watch_history" in base
                ):
                    _read_json_bytes(zf.read(name))
    elif history_path.is_file():
        _read_json_bytes(history_path.read_bytes())
    elif history_path.is_dir():
        for p in sorted(history_path.rglob("*")):
            if not p.is_file():
                continue
            base = p.name.lower()
            if base.endswith((".json", ".jsonl")) and (
                "streaming_history_audio" in base
                or "streaminghistory" in base
                or "watch_history" in base
            ):
                _read_json_bytes(p.read_bytes())
    else:
        raise FileNotFoundError(f"History path not found: {history_path}")

    streams: list[dict[str, Any]] = []
    for row in raw_rows:
        norm = _normalize_stream_row(row, min_ms=min_ms)
        if norm is not None:
            streams.append(norm)
    return streams


def _classify_stream_outcome(
    stream: dict[str, Any],
    duration_ms: int,
    *,
    skip_threshold: float = 0.5,
    complete_threshold: float = 0.85,
    min_play_ms: int = 30_000,
) -> tuple[bool, bool, bool, float | None]:
    """Return (is_skipped, is_completed, is_meaningful_play, completion_ratio)."""
    ms = int(stream.get("ms_played") or 0)
    eff_dur = duration_ms or int(stream.get("duration_ms") or 0)
    ratio = min(ms / eff_dur, 1.0) if eff_dur > 0 else None
    reason_end = (stream.get("reason_end") or "").lower()
    explicit_skipped = stream.get("skipped")

    is_skipped = explicit_skipped is True or reason_end == "fwdbtn"
    is_completed = not is_skipped and (
        reason_end == "trackdone" or (ratio is not None and ratio >= complete_threshold)
    )
    if not is_completed and explicit_skipped is None and reason_end != "fwdbtn":
        is_skipped = ratio < skip_threshold if ratio is not None else ms < min_play_ms

    is_meaningful_play = (not is_skipped) and (is_completed or ms >= min_play_ms)
    return is_skipped, is_completed, is_meaningful_play, ratio


def match_liked_songs_with_history(
    liked_songs: list[dict[str, Any]],
    streams: list[dict[str, Any]],
    *,
    since: str | None = None,
    until: str | None = None,
    skip_threshold: float = 0.5,
    complete_threshold: float = 0.85,
    min_play_ms: int = 30_000,
) -> list[dict[str, Any]]:
    """Compute per-track play counts, skips, skip rate, avg listen time, and completion %."""
    # Group raw streams by canonical (artist, title) and by URI so we can evaluate against each
    # Liked Song's known duration_ms accurately.
    streams_by_key: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    streams_by_uri: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for s in streams:
        day = s.get("date") or ""
        if since and (not day or day < since):
            continue
        if until and (not day or day > until):
            continue
        uri = s.get("uri") or ""
        if uri:
            streams_by_uri[uri].append(s)
        akey = canonical_text(s.get("artist") or "")
        tkey = canonical_title(s.get("track") or "")
        if akey and tkey:
            streams_by_key[(akey, tkey)].append(s)

    enriched: list[dict[str, Any]] = []
    for t in liked_songs:
        uri = t.get("uri") or ""
        akey = canonical_text(t.get("primary_artist") or "")
        tkey = canonical_title(t.get("name") or "")
        duration_ms = int(t.get("duration_ms") or 0)

        # Prefer canonical (artist, title) so listens across album/single editions combine
        matched_streams = streams_by_key.get((akey, tkey)) or streams_by_uri.get(uri) or []

        starts = len(matched_streams)
        plays = 0
        completed = 0
        skips = 0
        total_ms = 0
        ratios: list[float] = []
        last_played = ""
        last_completed = ""

        for s in matched_streams:
            ms = int(s.get("ms_played") or 0)
            ts = s.get("ts") or s.get("date") or ""
            total_ms += ms
            is_skipped, is_completed, is_play, ratio = _classify_stream_outcome(
                s,
                duration_ms,
                skip_threshold=skip_threshold,
                complete_threshold=complete_threshold,
                min_play_ms=min_play_ms,
            )
            if is_skipped:
                skips += 1
            if is_completed:
                completed += 1
                if ts and (not last_completed or ts > last_completed):
                    last_completed = ts
            if is_play:
                plays += 1
            if ratio is not None:
                ratios.append(ratio)
            if ts and (not last_played or ts > last_played):
                last_played = ts

        avg_listen_s = round((total_ms / starts) / 1000, 1) if starts > 0 else 0.0
        avg_completion = round(sum(ratios) / len(ratios), 3) if ratios else None
        skip_rate = round(skips / starts, 3) if starts > 0 else None

        enriched.append(
            {
                **t,
                "starts": starts,
                "plays": plays,
                "completed": completed,
                "skips": skips,
                "skip_rate": skip_rate,
                "avg_listen_s": avg_listen_s,
                "avg_completion": avg_completion,
                "minutes_played": round(total_ms / 60_000, 1),
                "last_played": last_played[:10] if last_played else "",
                "last_completed": last_completed[:10] if last_completed else "",
            }
        )
    return enriched


def export_history_stats_csv(path: Path, enriched: list[dict[str, Any]]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = [
        "primary_artist",
        "name",
        "album",
        "added_at",
        "duration_s",
        "starts",
        "plays",
        "completed",
        "skips",
        "skip_rate",
        "avg_listen_s",
        "avg_completion",
        "minutes_played",
        "last_played",
        "last_completed",
        "uri",
    ]
    with path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for t in enriched:
            writer.writerow(
                {
                    "primary_artist": t.get("primary_artist", ""),
                    "name": t.get("name", ""),
                    "album": t.get("album", ""),
                    "added_at": (t.get("added_at") or "")[:10],
                    "duration_s": round(int(t.get("duration_ms") or 0) / 1000, 1),
                    "starts": t.get("starts", 0),
                    "plays": t.get("plays", 0),
                    "completed": t.get("completed", 0),
                    "skips": t.get("skips", 0),
                    "skip_rate": "" if t.get("skip_rate") is None else t["skip_rate"],
                    "avg_listen_s": t.get("avg_listen_s", 0.0),
                    "avg_completion": "" if t.get("avg_completion") is None else t["avg_completion"],
                    "minutes_played": t.get("minutes_played", 0.0),
                    "last_played": t.get("last_played", ""),
                    "last_completed": t.get("last_completed", ""),
                    "uri": t.get("uri", ""),
                }
            )
    return path


def filter_tracks(
    tracks: list[dict[str, Any]],
    *,
    artist: str | None = None,
    title: str | None = None,
    album: str | None = None,
    query: str | None = None,
    year_from: int | None = None,
    year_to: int | None = None,
    added_after: str | None = None,
    added_before: str | None = None,
    explicit: bool | None = None,
    only_uris: set[str] | None = None,
    exclude_uris: set[str] | None = None,
) -> list[dict[str, Any]]:
    artist_q = artist.lower() if artist else None
    title_q = title.lower() if title else None
    album_q = album.lower() if album else None
    any_q = query.lower() if query else None

    results: list[dict[str, Any]] = []
    for t in tracks:
        uri = t.get("uri") or ""
        if only_uris is not None and uri not in only_uris:
            continue
        if exclude_uris is not None and uri in exclude_uris:
            continue
        if artist_q and not any(artist_q in a.lower() for a in (t.get("artists") or [])):
            continue
        if title_q and title_q not in (t.get("name") or "").lower():
            continue
        if album_q and album_q not in (t.get("album") or "").lower():
            continue
        if any_q:
            haystack = " ".join(
                [t.get("name") or "", t.get("album") or "", *(t.get("artists") or [])]
            ).lower()
            if any_q not in haystack:
                continue

        year = t.get("release_year")
        if year_from is not None and (year is None or year < year_from):
            continue
        if year_to is not None and (year is None or year > year_to):
            continue

        added_day = (t.get("added_at") or "")[:10]
        if added_after and (not added_day or added_day < added_after):
            continue
        if added_before and (not added_day or added_day > added_before):
            continue

        if explicit is not None and bool(t.get("explicit")) != explicit:
            continue

        results.append(t)
    return results


def analyze_library(snapshot: dict[str, Any]) -> dict[str, Any]:
    me = snapshot.get("user") or {}
    my_id = me.get("id") or ""
    liked = snapshot.get("liked_songs") or []
    playlists = snapshot.get("playlists") or []
    saved_albums = snapshot.get("saved_albums") or []
    top_artists_by_range = snapshot.get("top_artists") or {}
    top_tracks_by_range = snapshot.get("top_tracks") or {}

    total_ms = sum(int(t.get("duration_ms") or 0) for t in liked)
    primary_artists = Counter(t["primary_artist"] for t in liked if t.get("primary_artist"))
    all_artists = Counter(a for t in liked for a in (t.get("artists") or []) if a)
    albums = Counter((t.get("primary_artist", ""), t.get("album", "")) for t in liked if t.get("album"))

    added_by_year = Counter(
        (t.get("added_at") or "")[:4] for t in liked if len(t.get("added_at") or "") >= 4
    )
    release_decades: Counter[str] = Counter()
    for t in liked:
        yr = t.get("release_year")
        if yr:
            decade = f"{(yr // 10) * 10}s"
            release_decades[decade] += 1

    duplicates = find_duplicates(liked)

    # Playlist cross-reference (only playlists whose items were fetched)
    owned_playlists = [p for p in playlists if p.get("owner_id") == my_id]
    fetched_playlists = [p for p in playlists if p.get("items_fetched")]
    skipped_playlists = [p for p in playlists if p.get("fetch_error")]

    liked_uri_set = {t["uri"] for t in liked if t.get("uri")}
    playlist_uri_counts: Counter[str] = Counter()
    playlist_uri_meta: dict[str, dict[str, Any]] = {}
    playlist_uri_names: dict[str, list[str]] = defaultdict(list)

    for pl in fetched_playlists:
        seen_in_pl: set[str] = set()
        for item in pl.get("items") or []:
            uri = item.get("uri") or ""
            if not uri or item.get("type") != "track":
                continue
            if uri not in seen_in_pl:
                seen_in_pl.add(uri)
                playlist_uri_counts[uri] += 1
                playlist_uri_names[uri].append(pl.get("name") or pl.get("id"))
                playlist_uri_meta.setdefault(uri, item)

    liked_in_any_playlist = sum(1 for u in liked_uri_set if u in playlist_uri_counts)
    liked_not_in_playlist = len(liked_uri_set) - liked_in_any_playlist

    unliked_playlist_favorites = [
        {
            "uri": uri,
            "playlist_count": count,
            "playlists": playlist_uri_names[uri],
            "track": playlist_uri_meta[uri],
        }
        for uri, count in playlist_uri_counts.most_common()
        if uri not in liked_uri_set
    ]

    # Top-artists listening vs liked library comparison
    top_artist_names_all: set[str] = set()
    top_artist_summary: dict[str, list[dict[str, Any]]] = {}
    for rng, artist_list in top_artists_by_range.items():
        rows = []
        for a in artist_list[:15]:
            name = a.get("name") or ""
            if not name:
                continue
            top_artist_names_all.add(name.lower())
            rows.append(
                {
                    "name": name,
                    "liked_count": all_artists.get(name, 0),
                }
            )
        top_artist_summary[rng] = rows

    # Artists heavily saved in Liked Songs but absent from all Top Artists lists
    heavy_liked_not_in_top = [
        {"artist": artist, "liked_count": count}
        for artist, count in primary_artists.most_common(50)
        if count >= 5 and artist.lower() not in top_artist_names_all
    ]

    local_or_unplayable = [
        t for t in liked if t.get("is_local") or t.get("is_playable") is False
    ]

    return {
        "synced_at": snapshot.get("synced_at", ""),
        "user": me,
        "overview": {
            "liked_songs": len(liked),
            "total_hours": round(total_ms / 3_600_000, 1),
            "unique_primary_artists": len(primary_artists),
            "unique_all_artists": len(all_artists),
            "unique_albums": len(albums),
            "saved_albums": len(saved_albums),
            "playlists_total": len(playlists),
            "playlists_owned": len(owned_playlists),
            "playlists_fetched": len(fetched_playlists),
            "playlists_skipped": len(skipped_playlists),
            "explicit_count": sum(1 for t in liked if t.get("explicit")),
            "local_or_unplayable_count": len(local_or_unplayable),
        },
        "top_liked_artists": [
            {
                "artist": artist,
                "count": count,
                "pct": round((count / len(liked) * 100), 1) if liked else 0.0,
            }
            for artist, count in primary_artists.most_common(20)
        ],
        "top_liked_albums": [
            {"artist": artist, "album": album, "count": count}
            for (artist, album), count in albums.most_common(12)
        ],
        "added_by_year": sorted(added_by_year.items()),
        "release_decades": sorted(release_decades.items()),
        "duplicates": duplicates,
        "playlist_coverage": {
            "liked_in_any_playlist": liked_in_any_playlist,
            "liked_not_in_playlist": liked_not_in_playlist,
            "unliked_in_multiple_playlists": [
                x for x in unliked_playlist_favorites if x["playlist_count"] >= 2
            ],
            "unliked_in_any_playlist_count": len(unliked_playlist_favorites),
        },
        "top_artists_listening": top_artist_summary,
        "top_tracks_counts": {k: len(v) for k, v in top_tracks_by_range.items()},
        "heavy_liked_not_in_top": heavy_liked_not_in_top[:20],
        "skipped_playlists": [
            {"name": p.get("name"), "owner": p.get("owner_name"), "error": p.get("fetch_error")}
            for p in skipped_playlists
        ],
    }


def _bar(count: int, max_count: int, width: int = 24) -> str:
    if max_count <= 0 or count <= 0:
        return ""
    filled = max(1, round((count / max_count) * width))
    return "#" * filled


def format_analysis_report(analysis: dict[str, Any]) -> str:
    ov = analysis["overview"]
    user = analysis.get("user") or {}
    lines: list[str] = []

    display = user.get("display_name") or user.get("id") or "Spotify User"
    lines.append(f"=== Spotify Library Report: {display} ===")
    if analysis.get("synced_at"):
        lines.append(f"Snapshot: {analysis['synced_at']}")
    lines.append("")

    lines.append("## Overview")
    lines.append(f"  Liked Songs:          {ov['liked_songs']:,} ({ov['total_hours']} hours)")
    lines.append(f"  Unique Artists:       {ov['unique_primary_artists']:,} primary / {ov['unique_all_artists']:,} total")
    lines.append(f"  Unique Albums:        {ov['unique_albums']:,} (Saved Albums: {ov['saved_albums']:,})")
    lines.append(
        f"  Playlists:            {ov['playlists_total']:,} total "
        f"({ov['playlists_owned']:,} owned, {ov['playlists_fetched']:,} synced, {ov['playlists_skipped']:,} skipped)"
    )
    if ov["liked_songs"]:
        exp_pct = ov["explicit_count"] / ov["liked_songs"] * 100
        lines.append(f"  Explicit Tracks:      {ov['explicit_count']:,} ({exp_pct:.1f}%)")
    if ov["local_or_unplayable_count"]:
        lines.append(f"  Local / Unplayable:   {ov['local_or_unplayable_count']:,}")

    # Top Liked Artists
    lines.append("\n## Top 15 Artists in Liked Songs")
    top_liked = analysis["top_liked_artists"][:15]
    max_a = max((r["count"] for r in top_liked), default=1)
    for row in top_liked:
        lines.append(
            f"  {row['artist'][:28]:<28} {row['count']:>4} ({row['pct']:>4.1f}%)  {_bar(row['count'], max_a, 20)}"
        )

    # Added over time
    added_years = analysis["added_by_year"]
    if added_years:
        lines.append("\n## Liked Songs Added by Year")
        max_y = max(c for _, c in added_years)
        for yr, count in added_years:
            lines.append(f"  {yr}  {count:>5}  {_bar(count, max_y, 28)}")

    # Release decades
    decades = analysis["release_decades"]
    if decades:
        lines.append("\n## Release Decades (Liked Songs)")
        max_d = max(c for _, c in decades)
        for dec, count in decades:
            lines.append(f"  {dec:<6} {count:>5}  {_bar(count, max_d, 28)}")

    # Listening vs Library
    heavy_not_top = analysis.get("heavy_liked_not_in_top") or []
    if heavy_not_top:
        lines.append("\n## Heavily Liked Artists Not in Your Current Top Artists (prune check)")
        for row in heavy_not_top[:12]:
            lines.append(f"  {row['artist'][:32]:<32} {row['liked_count']:>4} liked songs")

    medium_top = (analysis.get("top_artists_listening") or {}).get("medium_term") or []
    if medium_top:
        lines.append("\n## Your Recent Top Artists (6 months) vs Liked Songs Count")
        for row in medium_top[:12]:
            lines.append(f"  {row['name'][:32]:<32} {row['liked_count']:>4} liked songs")

    # Duplicates
    dups = analysis["duplicates"]
    lines.append(f"\n## Potential Duplicates in Liked Songs: {len(dups)} groups")
    for grp in dups[:12]:
        sample = grp["tracks"]
        label = f"{sample[0]['primary_artist']} — {sample[0]['name']}"
        lines.append(f"  * {label} ({len(sample)} copies)")
        for t in sample:
            added = (t.get("added_at") or "")[:10]
            lines.append(
                f"      - [{added}] {t['name']} | {t['album']} ({t.get('release_year') or '?'}) | {t['uri']}"
            )
    if len(dups) > 12:
        lines.append(f"  ... and {len(dups) - 12} more groups (use `analyze --duplicates` to see all)")

    # Playlist coverage
    cov = analysis["playlist_coverage"]
    lines.append("\n## Liked Songs vs Playlists")
    lines.append(f"  Liked Songs in >=1 synced playlist:   {cov['liked_in_any_playlist']:,}")
    lines.append(f"  Liked Songs in NO synced playlist:    {cov['liked_not_in_playlist']:,}")
    multi_unliked = cov["unliked_in_multiple_playlists"]
    lines.append(
        f"  Unliked tracks in 2+ playlists:       {len(multi_unliked):,} "
        f"(total unliked across playlists: {cov['unliked_in_any_playlist_count']:,})"
    )
    for item in multi_unliked[:10]:
        t = item["track"]
        pl_list = ", ".join(item["playlists"][:3])
        lines.append(
            f"    - {t['primary_artist']} — {t['name']} (in {item['playlist_count']} playlists: {pl_list}) | {item['uri']}"
        )

    return "\n".join(lines)
