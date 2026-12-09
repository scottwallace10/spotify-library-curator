#!/usr/bin/env python3
"""CLI toolkit for syncing, analyzing, and safely curating your Spotify library."""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from library_store import (
    analyze_library,
    export_history_stats_csv,
    export_liked_csv,
    filter_tracks,
    find_duplicates,
    format_analysis_report,
    liked_csv_path,
    load_mutations,
    load_snapshot,
    load_streaming_history,
    log_mutation,
    match_liked_songs_with_history,
    normalize_playlist,
    normalize_saved_album,
    normalize_track,
    save_snapshot,
    select_duplicates_to_prune,
)
from playback_watcher import (
    PlaybackTracker,
    append_watch_event,
    flush_webhook_queue,
    post_events_to_webhook,
)
from spotify_client import (
    DEFAULT_REDIRECT_URI,
    SpotifyAPIError,
    SpotifyClient,
    load_dotenv,
)

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
TOKEN_PATH = DATA_DIR / "tokens.json"
WATCH_LOG_PATH = DATA_DIR / "watch_history.jsonl"
ENV_PATH = BASE_DIR / ".env"

_SPOTIFY_URI_RE = re.compile(r"spotify:(?:track|album|episode|show|playlist|artist|user):[A-Za-z0-9]+")
_SPOTIFY_TRACK_URL_RE = re.compile(r"open\.spotify\.com/track/([A-Za-z0-9]+)")


def parse_uri(raw: str) -> str | None:
    """Extract a canonical Spotify URI from a URI, open.spotify.com URL, or bare track ID."""
    token = raw.split("#", 1)[0].strip()
    if not token:
        return None
    m = _SPOTIFY_URI_RE.search(token)
    if m:
        return m.group(0)
    m_url = _SPOTIFY_TRACK_URL_RE.search(token)
    if m_url:
        return f"spotify:track:{m_url.group(1)}"
    # Accept a bare 22-char Spotify base62 ID as a track URI
    if re.fullmatch(r"[A-Za-z0-9]{22}", token):
        return f"spotify:track:{token}"
    return None


def load_uris_from_inputs(cli_uris: list[str], file_path: Path | None) -> list[str]:
    """Load and deduplicate Spotify URIs from CLI args and/or a text/JSON review file."""
    raw_items: list[str] = list(cli_uris)
    if file_path is not None:
        text = file_path.read_text(encoding="utf-8")
        stripped = text.lstrip()
        if stripped.startswith("[") or stripped.startswith("{"):
            parsed = json.loads(text)
            if isinstance(parsed, dict) and "uris" in parsed:
                parsed = parsed["uris"]
            if isinstance(parsed, list):
                for entry in parsed:
                    if isinstance(entry, str):
                        raw_items.append(entry)
                    elif isinstance(entry, dict) and entry.get("uri"):
                        raw_items.append(str(entry["uri"]))
        else:
            raw_items.extend(text.splitlines())

    uris: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        uri = parse_uri(item)
        if uri and uri not in seen:
            seen.add(uri)
            uris.append(uri)
    return uris


def write_review_file(path: Path, tracks: list[dict[str, Any]], header: str = "") -> None:
    """Write a human-editable review file: `spotify:track:...  # Artist — Title [Album, Year]`."""
    lines: list[str] = []
    if header:
        for h in header.splitlines():
            lines.append(f"# {h}")
    lines.append("# Delete any lines you want to EXCLUDE before passing this file to `unlike` or `playlist add`.")
    lines.append("")
    for t in tracks:
        uri = t.get("uri") or ""
        if not uri:
            continue
        artist = t.get("primary_artist") or ", ".join(t.get("artists") or [])
        name = t.get("name") or ""
        album = t.get("album") or ""
        yr = t.get("release_year") or "?"
        added = (t.get("added_at") or "")[:10]
        meta = f"{artist} — {name} [{album}, {yr}]"
        if added:
            meta += f" (added {added})"
        if "starts" in t:
            sr = f"{t['skip_rate'] * 100:.0f}% skip" if t.get("skip_rate") is not None else "no starts"
            comp = f"{t['avg_completion'] * 100:.0f}% avg" if t.get("avg_completion") is not None else "-"
            meta += f" | starts={t['starts']} plays={t['plays']} skips={t['skips']} ({sr}, {t.get('avg_listen_s', 0):.0f}s/{comp}) last={t.get('last_played') or 'never'}"
        lines.append(f"{uri}  # {meta}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def build_client(args: argparse.Namespace) -> SpotifyClient:
    load_dotenv(ENV_PATH)
    client_id = getattr(args, "client_id", None) or os.environ.get("SPOTIFY_CLIENT_ID", "")
    redirect_uri = (
        getattr(args, "redirect_uri", None)
        or os.environ.get("SPOTIFY_REDIRECT_URI", "")
        or DEFAULT_REDIRECT_URI
    )
    return SpotifyClient(client_id=client_id, token_path=TOKEN_PATH, redirect_uri=redirect_uri)


def lookup_track_labels(data_dir: Path) -> dict[str, str]:
    """Build URI -> human-readable track label from local snapshot if available."""
    try:
        snap = load_snapshot(data_dir)
    except FileNotFoundError:
        return {}
    labels: dict[str, str] = {}
    for t in snap.get("liked_songs") or []:
        if t.get("uri"):
            labels[t["uri"]] = f"{t.get('primary_artist', '?')} — {t.get('name', '?')} [{t.get('album', '')}]"
    for pl in snap.get("playlists") or []:
        for t in pl.get("items") or []:
            if t.get("uri") and t["uri"] not in labels:
                labels[t["uri"]] = f"{t.get('primary_artist', '?')} — {t.get('name', '?')} [{t.get('album', '')}]"
    return labels


def _format_uri_preview(uris: list[str], labels: dict[str, str], limit: int = 30) -> str:
    lines = []
    for uri in uris[:limit]:
        label = labels.get(uri, "(not in local snapshot)")
        lines.append(f"  - {uri}  |  {label}")
    if len(uris) > limit:
        lines.append(f"  ... and {len(uris) - limit} more")
    return "\n".join(lines)


def resolve_playlist(snapshot: dict[str, Any], identifier: str) -> dict[str, Any]:
    """Find a playlist in the local snapshot by exact ID, URI, or case-insensitive name."""
    playlists = snapshot.get("playlists") or []
    id_clean = identifier.removeprefix("spotify:playlist:")
    for pl in playlists:
        if pl.get("id") == id_clean or pl.get("uri") == identifier:
            return pl
    matches = [pl for pl in playlists if (pl.get("name") or "").lower() == identifier.lower()]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        ids = ", ".join(m["id"] for m in matches)
        raise ValueError(f"Multiple playlists named '{identifier}'. Specify an ID instead: {ids}")
    raise ValueError(f"Playlist not found in local snapshot: '{identifier}'. Run `playlist list` to see IDs.")


# ----------------------------------------------------------------------
# Subcommand handlers
# ----------------------------------------------------------------------
def cmd_auth(args: argparse.Namespace) -> int:
    load_dotenv(ENV_PATH)
    client_id = args.client_id or os.environ.get("SPOTIFY_CLIENT_ID", "").strip()
    redirect_uri = args.redirect_uri or os.environ.get("SPOTIFY_REDIRECT_URI", "").strip() or DEFAULT_REDIRECT_URI

    if not client_id:
        print(
            "Missing Spotify Client ID.\n"
            "1. Go to https://developer.spotify.com/dashboard and create an app.\n"
            f"2. Add this Redirect URI in your app settings: {redirect_uri}\n"
            "3. Run: python3 spotify_tool.py auth --client-id YOUR_CLIENT_ID\n",
            file=sys.stderr,
        )
        return 1

    # Persist client ID in .env for future commands if not already saved
    if not ENV_PATH.exists() or args.client_id:
        ENV_PATH.write_text(
            f"SPOTIFY_CLIENT_ID={client_id}\nSPOTIFY_REDIRECT_URI={redirect_uri}\n",
            encoding="utf-8",
        )
        try:
            os.chmod(ENV_PATH, 0o600)
        except OSError:
            pass
        print(f"Saved config to {ENV_PATH}")

    client = SpotifyClient(client_id=client_id, token_path=TOKEN_PATH, redirect_uri=redirect_uri)
    client.authenticate_interactive(open_browser=not args.no_browser, timeout=args.timeout)
    me = client.get_me()
    print(
        f"\nAuthenticated as: {me.get('display_name') or me.get('id')} "
        f"(id={me.get('id')}, product={me.get('product', 'unknown')})"
    )
    print(f"Tokens saved to {TOKEN_PATH}")
    return 0


def cmd_sync(args: argparse.Namespace) -> int:
    client = build_client(args)
    print("Fetching profile...")
    me = client.get_me()
    my_id = me.get("id") or ""
    print(f"Signed in as {me.get('display_name') or my_id} ({my_id})")

    print("Fetching Liked Songs...")
    raw_liked = client.get_liked_songs(
        on_page=lambda n, total: print(f"  Liked Songs: {n}/{total or '?'}", end="\r", flush=True)
    )
    liked_songs = [
        t
        for entry in raw_liked
        if (t := normalize_track(entry.get("track"), added_at=entry.get("added_at"))) is not None
    ]
    print(f"  Liked Songs: {len(liked_songs)} synced.          ")

    saved_albums: list[dict[str, Any]] = []
    if not args.liked_only:
        print("Fetching Saved Albums...")
        raw_albums = client.get_saved_albums()
        saved_albums = [normalize_saved_album(e) for e in raw_albums]
        print(f"  Saved Albums: {len(saved_albums)} synced.")

    playlists: list[dict[str, Any]] = []
    if not args.liked_only:
        print("Fetching Playlists...")
        raw_playlists = client.get_playlists()
        print(f"  Found {len(raw_playlists)} playlists.")
        for idx, raw_pl in enumerate(raw_playlists, 1):
            owner_id = (raw_pl.get("owner") or {}).get("id") or ""
            is_mine = owner_id == my_id or bool(raw_pl.get("collaborative"))
            pl_name = raw_pl.get("name") or raw_pl.get("id")

            if not is_mine and not args.all_playlists:
                playlists.append(
                    normalize_playlist(
                        raw_pl,
                        raw_items=None,
                        fetch_error="skipped (not owned; pass --all-playlists to attempt)",
                    )
                )
                continue

            print(f"  [{idx}/{len(raw_playlists)}] Syncing items: {pl_name[:45]}", end="\r", flush=True)
            try:
                raw_items = client.get_playlist_items(raw_pl["id"])
                playlists.append(normalize_playlist(raw_pl, raw_items=raw_items))
            except SpotifyAPIError as exc:
                playlists.append(
                    normalize_playlist(
                        raw_pl,
                        raw_items=None,
                        fetch_error=f"HTTP {exc.status}",
                    )
                )
        print("  Playlist sync complete.                                           ")

    top_tracks: dict[str, list[dict[str, Any]]] = {}
    top_artists: dict[str, list[dict[str, Any]]] = {}
    recently_played: list[dict[str, Any]] = []

    if not args.liked_only:
        print("Fetching Top Tracks, Top Artists, and Recently Played...")
        for rng in ("short_term", "medium_term", "long_term"):
            try:
                raw_tt = client.get_top_tracks(time_range=rng, limit=50)
                top_tracks[rng] = [t for r in raw_tt if (t := normalize_track(r)) is not None]
            except SpotifyAPIError:
                top_tracks[rng] = []
            try:
                raw_ta = client.get_top_artists(time_range=rng, limit=50)
                top_artists[rng] = [
                    {
                        "id": a.get("id", ""),
                        "uri": a.get("uri", ""),
                        "name": a.get("name", ""),
                        "genres": a.get("genres") or [],
                    }
                    for a in raw_ta
                ]
            except SpotifyAPIError:
                top_artists[rng] = []

        try:
            raw_recent = client.get_recently_played(limit=50)
            recently_played = [
                {
                    "played_at": e.get("played_at", ""),
                    "track": normalize_track(e.get("track")),
                }
                for e in raw_recent
            ]
        except SpotifyAPIError:
            recently_played = []

    snapshot = {
        "schema_version": 1,
        "synced_at": datetime.now(timezone.utc).isoformat(),
        "user": {
            "id": my_id,
            "display_name": me.get("display_name") or "",
            "product": me.get("product") or "",
            "country": me.get("country") or "",
        },
        "liked_songs": liked_songs,
        "saved_albums": saved_albums,
        "playlists": playlists,
        "top_tracks": top_tracks,
        "top_artists": top_artists,
        "recently_played": recently_played,
    }

    snap_file = save_snapshot(DATA_DIR, snapshot)
    print(f"\nSaved snapshot: {snap_file}")
    print(f"Saved CSV:      {liked_csv_path(DATA_DIR)}")
    print("Next step:      python3 spotify_tool.py analyze")
    return 0


def cmd_analyze(args: argparse.Namespace) -> int:
    snapshot = load_snapshot(DATA_DIR)
    analysis = analyze_library(snapshot)

    if args.export_duplicate_prune:
        kept, extras = select_duplicates_to_prune(snapshot)
        out_path = Path(args.export_duplicate_prune)
        write_review_file(
            out_path,
            extras,
            header=(
                f"Candidate duplicate Liked Songs to remove ({len(extras)} extra copies; "
                f"keeping {len(kept)} primary copies)."
            ),
        )
        print(f"Wrote {len(extras)} duplicate tracks to {out_path} (keeping {len(kept)} best copies)")
        print(f"Review it, then preview with: python3 spotify_tool.py unlike --file {out_path}")
        return 0

    if args.json:
        print(json.dumps(analysis, indent=2, ensure_ascii=False))
        return 0

    if args.duplicates:
        dups = analysis["duplicates"]
        print(f"Found {len(dups)} potential duplicate groups in Liked Songs:\n")
        for idx, grp in enumerate(dups, 1):
            sample = grp["tracks"]
            print(f"{idx}. {sample[0]['primary_artist']} — {sample[0]['name']} ({len(sample)} copies)")
            for t in sample:
                added = (t.get("added_at") or "")[:10]
                print(
                    f"   - [{added}] {t['name']} | {t['album']} ({t.get('release_year') or '?'}) | {t['uri']}"
                )
        return 0

    print(format_analysis_report(analysis))
    return 0


def cmd_search(args: argparse.Namespace) -> int:
    snapshot = load_snapshot(DATA_DIR)
    liked = snapshot.get("liked_songs") or []

    only_uris: set[str] | None = None
    exclude_uris: set[str] | None = None

    if args.not_in_playlists:
        playlist_uris: set[str] = set()
        for pl in snapshot.get("playlists") or []:
            if pl.get("items_fetched"):
                for item in pl.get("items") or []:
                    if item.get("uri"):
                        playlist_uris.add(item["uri"])
        exclude_uris = playlist_uris

    if args.in_playlist:
        pl = resolve_playlist(snapshot, args.in_playlist)
        only_uris = {item["uri"] for item in (pl.get("items") or []) if item.get("uri")}

    explicit_filter: bool | None = None
    if args.explicit:
        explicit_filter = True
    elif args.non_explicit:
        explicit_filter = False

    matches = filter_tracks(
        liked,
        artist=args.artist,
        title=args.title,
        album=args.album,
        query=args.query,
        year_from=args.year_from,
        year_to=args.year_to,
        added_after=args.added_after,
        added_before=args.added_before,
        explicit=explicit_filter,
        only_uris=only_uris,
        exclude_uris=exclude_uris,
    )

    print(f"Matched {len(matches)} Liked Songs.\n")
    shown = matches[: args.limit] if args.limit else matches
    for t in shown:
        added = (t.get("added_at") or "")[:10]
        yr = t.get("release_year") or "?"
        print(f"  [{added}] {t['primary_artist']} — {t['name']} [{t['album']}, {yr}] | {t['uri']}")
    if args.limit and len(matches) > args.limit:
        print(f"\n  ... showing {args.limit} of {len(matches)} (pass --limit 0 to show all)")

    if args.out:
        out_path = Path(args.out)
        write_review_file(out_path, matches, header=f"Search results ({len(matches)} tracks)")
        print(f"\nSaved review file to {out_path}")
    return 0


def _update_local_liked_after_mutation(data_dir: Path, action: str, uris: list[str]) -> None:
    """Keep local snapshot aligned after like/unlike without requiring a full re-sync."""
    try:
        snapshot = load_snapshot(data_dir)
    except FileNotFoundError:
        return
    uri_set = set(uris)
    if action == "unlike":
        before = len(snapshot.get("liked_songs") or [])
        snapshot["liked_songs"] = [
            t for t in (snapshot.get("liked_songs") or []) if t.get("uri") not in uri_set
        ]
        if len(snapshot["liked_songs"]) != before:
            save_snapshot(data_dir, snapshot)
    elif action == "like":
        # Existing metadata is refreshed on next `sync`; just re-export CSV if untouched
        export_liked_csv(data_dir, snapshot.get("liked_songs") or [])


def cmd_library_mutate(args: argparse.Namespace, action: str) -> int:
    file_path = Path(args.file) if args.file else None
    uris = load_uris_from_inputs(args.uris, file_path)
    if not uris:
        print("No valid Spotify URIs provided.", file=sys.stderr)
        return 1

    labels = lookup_track_labels(DATA_DIR)
    verb = "REMOVE from Liked Songs / Library" if action == "unlike" else "ADD to Liked Songs / Library"
    print(f"Planned action: {verb} ({len(uris)} item(s))")
    print(_format_uri_preview(uris, labels))

    if not args.apply:
        print("\nDRY RUN — no changes made. Re-run with `--apply` to execute.")
        return 0

    client = build_client(args)
    if action == "unlike":
        count = client.remove_from_library(uris)
    else:
        count = client.save_to_library(uris)

    log_mutation(
        DATA_DIR,
        {
            "action": action,
            "uris": uris,
            "tracks": [{"uri": u, "label": labels.get(u, "")} for u in uris],
            "reverted": False,
        },
    )
    _update_local_liked_after_mutation(DATA_DIR, action, uris)
    print(f"\nApplied! Updated {count} item(s) via Spotify /me/library.")
    print("Logged to data/mutations.jsonl (reversible via `python3 spotify_tool.py undo`).")
    return 0


def cmd_undo(args: argparse.Namespace) -> int:
    records = load_mutations(DATA_DIR)
    target_idx: int | None = None
    for idx in range(len(records) - 1, -1, -1):
        if not records[idx].get("reverted") and records[idx].get("action") in (
            "unlike",
            "like",
            "playlist_add",
            "playlist_remove",
        ):
            target_idx = idx
            break

    if target_idx is None:
        print("No reversible mutations found in data/mutations.jsonl.")
        return 0

    rec = records[target_idx]
    action = rec["action"]
    uris: list[str] = rec.get("uris") or []
    labels = {t["uri"]: t.get("label", "") for t in (rec.get("tracks") or []) if "uri" in t}
    labels.update(lookup_track_labels(DATA_DIR))

    reverse_map = {
        "unlike": ("like", "RE-ADD to Liked Songs / Library"),
        "like": ("unlike", "REMOVE from Liked Songs / Library"),
        "playlist_add": ("playlist_remove", f"REMOVE from playlist {rec.get('playlist_name', rec.get('playlist_id'))}"),
        "playlist_remove": ("playlist_add", f"RE-ADD to playlist {rec.get('playlist_name', rec.get('playlist_id'))}"),
    }
    rev_action, desc = reverse_map[action]
    print(f"Last mutation ({rec.get('timestamp')}): {action} ({len(uris)} item(s))")
    print(f"Undo plan: {desc}")
    print(_format_uri_preview(uris, labels))

    if not args.apply:
        print("\nDRY RUN — no changes made. Re-run with `undo --apply` to execute.")
        return 0

    client = build_client(args)
    if rev_action == "like":
        client.save_to_library(uris)
    elif rev_action == "unlike":
        client.remove_from_library(uris)
        _update_local_liked_after_mutation(DATA_DIR, "unlike", uris)
    elif rev_action == "playlist_add":
        client.add_playlist_items(rec["playlist_id"], uris)
    elif rev_action == "playlist_remove":
        client.remove_playlist_items(rec["playlist_id"], uris)

    # Mark original record as reverted and append an undo log entry
    records[target_idx]["reverted"] = True
    records.append(
        {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "action": f"undo_{action}",
            "uris": uris,
            "playlist_id": rec.get("playlist_id"),
            "reverted": True,
        }
    )
    mut_path = DATA_DIR / "mutations.jsonl"
    mut_path.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n",
        encoding="utf-8",
    )
    print("\nUndo complete. Run `sync` if you want to refresh your local snapshot.")
    return 0


def cmd_history(args: argparse.Namespace) -> int:
    """Analyze play counts, skips, skip rate, and avg listen time from Spotify export or live watch log."""
    snapshot = load_snapshot(DATA_DIR)
    liked = snapshot.get("liked_songs") or []
    history_path = Path(args.path)
    # Keep all >0ms attempts so skips & average listen duration are exact
    streams = load_streaming_history(history_path, min_ms=0)
    if not streams:
        print(f"No streaming records found in {history_path}.", file=sys.stderr)
        return 1

    dates = [s["date"] for s in streams if s.get("date")]
    enriched = match_liked_songs_with_history(
        liked,
        streams,
        since=args.since,
        until=args.until,
        skip_threshold=args.skip_threshold,
        complete_threshold=args.complete_threshold,
        min_play_ms=args.min_seconds * 1000,
    )

    has_any_rule = any(
        x is not None
        for x in (
            args.max_plays,
            args.not_played_since,
            args.min_skip_rate,
            args.max_avg_completion,
        )
    )

    prune_candidates: list[dict[str, Any]] = []
    for t in enriched:
        added_day = (t.get("added_at") or "")[:10]
        if args.added_before and added_day and added_day > args.added_before:
            continue

        if not has_any_rule:
            if t["plays"] == 0:
                prune_candidates.append(t)
            continue

        checks: list[bool] = []
        if args.max_plays is not None:
            checks.append(int(t["plays"]) <= args.max_plays)
        if args.not_played_since is not None:
            lp = t.get("last_completed") or t.get("last_played") or ""
            checks.append(not lp or lp < args.not_played_since)
        if args.min_skip_rate is not None:
            sr = t.get("skip_rate")
            checks.append(
                t["starts"] >= args.min_starts and sr is not None and sr >= args.min_skip_rate
            )
        if args.max_avg_completion is not None:
            ac = t.get("avg_completion")
            checks.append(
                t["starts"] >= args.min_starts and ac is not None and ac <= args.max_avg_completion
            )

        matched = any(checks) if args.match == "any" else all(checks)
        if matched:
            prune_candidates.append(t)

    started_liked = [t for t in enriched if t["starts"] > 0]
    played_liked = [t for t in enriched if t["plays"] > 0]
    unplayed_liked = [t for t in enriched if t["plays"] == 0]
    total_starts = sum(t["starts"] for t in started_liked)
    total_skips = sum(t["skips"] for t in started_liked)
    overall_skip = f"{(total_skips / total_starts * 100):.1f}%" if total_starts else "n/a"
    window_label = f"{args.since or min(dates)} to {args.until or max(dates)}"

    print(f"=== Streaming History & Skip Analysis ({window_label}) ===")
    print(f"  History records loaded:             {len(streams):,} ({min(dates)} .. {max(dates)})")
    print(f"  Liked Songs analyzed:               {len(enriched):,}")
    print(f"  Started at least once:              {len(started_liked):,} (overall skip rate: {overall_skip})")
    print(f"  Non-skipped plays (>= {args.min_seconds}s):         {len(played_liked):,}")
    print(f"  0 non-skipped plays in window:      {len(unplayed_liked):,}")
    print(f"  Matching prune threshold:           {len(prune_candidates):,}")

    print("\n## Most Played Liked Songs (Top 12)")
    for t in sorted(played_liked, key=lambda x: (-x["plays"], -x["minutes_played"]))[:12]:
        comp = f"{t['avg_completion'] * 100:>3.0f}%" if t.get("avg_completion") is not None else "  -"
        sr = f"{t['skip_rate'] * 100:>3.0f}%" if t.get("skip_rate") is not None else "  -"
        print(
            f"  {t['plays']:>3} plays ({t['starts']:>3} starts, {sr} skip, {t['avg_listen_s']:>5.0f}s/{comp}) "
            f"| last {t['last_played'] or 'never':<10} | {t['primary_artist']} — {t['name']}"
        )

    high_skip = [
        t
        for t in started_liked
        if t["starts"] >= args.min_starts and (t.get("skip_rate") or 0) > 0
    ]
    if high_skip:
        print(f"\n## Highest Skip Rate Liked Songs (>= {args.min_starts} starts, Top 12)")
        for t in sorted(high_skip, key=lambda x: (-(x["skip_rate"] or 0), -x["skips"]))[:12]:
            comp = f"{t['avg_completion'] * 100:>3.0f}%" if t.get("avg_completion") is not None else "  -"
            print(
                f"  {t['skip_rate'] * 100:>5.1f}% skip ({t['skips']}/{t['starts']}) "
                f"avg {t['avg_listen_s']:>4.0f}s ({comp}) | {t['primary_artist']} — {t['name']}"
            )

    if prune_candidates:
        print(
            f"\n## Matching Prune Threshold ({min(len(prune_candidates), args.limit)} of {len(prune_candidates)})"
        )
        for t in sorted(
            prune_candidates,
            key=lambda x: (-(x.get("skip_rate") or -1), x["plays"], x["last_played"]),
        )[: args.limit]:
            lp = t["last_played"] or "never"
            sr = f"{t['skip_rate'] * 100:.0f}%" if t.get("skip_rate") is not None else "n/a"
            comp = f"{t['avg_completion'] * 100:.0f}%" if t.get("avg_completion") is not None else "n/a"
            print(
                f"  plays={t['plays']:<2} skips={t['skips']}/{t['starts']} ({sr:<4}) "
                f"avg={t['avg_listen_s']:>4.0f}s/{comp:<4} last={lp:<10} | "
                f"{t['primary_artist']} — {t['name']} | {t['uri']}"
            )

    if args.csv:
        csv_path = export_history_stats_csv(Path(args.csv), enriched)
        print(f"\nExported full per-song stats CSV to {csv_path}")

    if args.out:
        out_path = Path(args.out)
        write_review_file(
            out_path,
            prune_candidates,
            header=(
                f"Liked Songs matching history/skip threshold ({window_label}): "
                f"{len(prune_candidates)} tracks."
            ),
        )
        print(f"Wrote review file to {out_path}")
        print(f"Preview removal: python3 spotify_tool.py unlike --file {out_path}")
    return 0


def cmd_watch(args: argparse.Namespace) -> int:
    """Poll Spotify's currently-playing endpoint to log live skips & listen duration."""
    log_path = Path(args.log) if args.log else WATCH_LOG_PATH

    if args.summary:
        if not log_path.exists():
            print(f"No watch log found at {log_path} yet. Run `python3 spotify_tool.py watch` while listening.")
            return 0
        # Reuse the history command directly on the live watch log
        summary_args = argparse.Namespace(
            path=str(log_path),
            since=None,
            until=None,
            min_seconds=30,
            skip_threshold=0.5,
            complete_threshold=0.8,
            max_plays=None,
            not_played_since=None,
            min_skip_rate=0.5,
            max_avg_completion=None,
            min_starts=2,
            added_before=None,
            match="all",
            limit=20,
            csv=None,
            out=None,
        )
        return cmd_history(summary_args)

    client = build_client(args)
    if not client.has_scope("user-read-currently-playing"):
        print(
            "Your saved Spotify token doesn't have the `user-read-currently-playing` scope yet.\n"
            "Re-authorize once to enable live skip tracking:\n"
            "  python3 spotify_tool.py auth\n",
            file=sys.stderr,
        )
        return 1

    tracker = PlaybackTracker(
        skip_threshold=args.skip_threshold,
        complete_threshold=args.complete_threshold,
    )
    stop_requested = False

    def _handle_stop(signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        stop_requested = True
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, _handle_stop)

    webhook_url = (args.webhook_url or os.environ.get("WATCH_WEBHOOK_URL", "")).strip()
    ingest_token = (args.ingest_token or os.environ.get("WATCH_INGEST_TOKEN", "")).strip()
    queue_path = DATA_DIR / "pending_webhook.jsonl"

    print(f"Watching Spotify playback (poll={args.interval}s active / {args.idle_interval}s idle)", flush=True)
    print(f"Logging plays & skips to: {log_path}", flush=True)
    if webhook_url and ingest_token:
        print(f"Webhook sync enabled -> {webhook_url}", flush=True)
    print("Press Ctrl+C to stop cleanly.\n", flush=True)

    last_status = ""
    try:
        while not stop_requested:
            try:
                payload = client.get_currently_playing()
            except (SpotifyAPIError, RuntimeError, OSError) as exc:
                print(f"[warn] Poll error ({exc}): retrying in {args.idle_interval}s...", file=sys.stderr, flush=True)
                time.sleep(args.idle_interval)
                continue

            events = tracker.poll(payload)
            for ev in events:
                append_watch_event(log_path, ev)
                tag = "SKIP" if ev["skipped"] else ("DONE" if ev["reason_end"] == "trackdone" else "STOP")
                pct = int(round(ev["completion"] * 100))
                secs = int(round(ev["ms_played"] / 1000))
                dur_s = int(round(ev["duration_ms"] / 1000))
                print(
                    f"[{ev['ts'][11:19]}Z] [{tag:<4}] {secs:>3}s/{dur_s:<3}s ({pct:>3}%) "
                    f"| {ev['artist']} — {ev['track']}",
                    flush=True,
                )

            if webhook_url and ingest_token and (events or queue_path.exists()):
                sent, queued = flush_webhook_queue(queue_path, webhook_url, ingest_token, events)
                if sent:
                    print(f"  [sync] Pushed {sent} event(s) to Vercel.", flush=True)
                elif queued:
                    print(f"  [sync] Offline — {queued} event(s) queued for retry.", file=sys.stderr, flush=True)

            if tracker.current and tracker.current.was_playing:
                status = f"playing:{tracker.current.uri}"
                if status != last_status:
                    print(
                        f"  Now playing: {tracker.current.artist} — {tracker.current.track}",
                        flush=True,
                    )
                    last_status = status
                sleep_s = args.interval
            else:
                if last_status != "idle":
                    print("  Idle / paused...", flush=True)
                    last_status = "idle"
                sleep_s = args.idle_interval

            time.sleep(sleep_s)
    except KeyboardInterrupt:
        ev = tracker.flush()
        if ev:
            append_watch_event(log_path, ev)
            pct = int(round(ev["completion"] * 100))
            print(
                f"\nFlushed final session: {ev['artist']} — {ev['track']} ({pct}%)"
            )
        print(f"Stopped. Analyze anytime with: python3 spotify_tool.py history {log_path}")
        return 0


def cmd_listening(args: argparse.Namespace) -> int:
    """Summarize what Spotify's Web API exposes about listening activity (Top 50s + Recently Played)."""
    snapshot = load_snapshot(DATA_DIR)
    liked = snapshot.get("liked_songs") or []
    top_tracks = snapshot.get("top_tracks") or {}
    top_artists = snapshot.get("top_artists") or {}
    recent = snapshot.get("recently_played") or []

    def _track_keys(items: list[dict[str, Any]]) -> set[tuple[str, str]]:
        from library_store import canonical_text, canonical_title

        return {
            (canonical_text(t.get("primary_artist") or ""), canonical_title(t.get("name") or ""))
            for t in items
            if t
        }

    from library_store import canonical_text, canonical_title

    short_t = _track_keys(top_tracks.get("short_term") or [])
    med_t = _track_keys(top_tracks.get("medium_term") or [])
    long_t = _track_keys(top_tracks.get("long_term") or [])
    recent_t = _track_keys([e.get("track") for e in recent if e.get("track")])

    all_top_artists = {
        canonical_text(a.get("name") or "")
        for lst in top_artists.values()
        for a in lst
        if a.get("name")
    }

    in_recent_or_short: list[dict[str, Any]] = []
    in_med_or_long: list[dict[str, Any]] = []
    artist_active_only: list[dict[str, Any]] = []
    cold_tracks: list[dict[str, Any]] = []

    for t in liked:
        key = (canonical_text(t.get("primary_artist") or ""), canonical_title(t.get("name") or ""))
        akey = key[0]
        if key in recent_t or key in short_t:
            in_recent_or_short.append(t)
        elif key in med_t or key in long_t:
            in_med_or_long.append(t)
        elif akey in all_top_artists:
            artist_active_only.append(t)
        else:
            cold_tracks.append(t)

    print("=== API Listening Activity vs Liked Songs ===")
    print("Note: Spotify's Web API only exposes Top 50 tracks/artists (4wk / 6mo / ~1yr) + last 50 plays.")
    print("For exact play counts across the whole year, request Spotify Account Data / Extended Streaming History.\n")
    print(f"  Liked Songs total:                           {len(liked):,}")
    print(f"  1. Active right now (Recent / 4wk Top 50):   {len(in_recent_or_short):,}")
    print(f"  2. Active this year (6mo / 1yr Top 50):      {len(in_med_or_long):,}")
    print(f"  3. Active artist (in Top 50 Artists only):   {len(artist_active_only):,}")
    print(f"  4. Cold (neither track nor artist in Top 50):{len(cold_tracks):,}")

    if args.out_cold:
        out_path = Path(args.out_cold)
        write_review_file(
            out_path,
            cold_tracks,
            header=f"Cold Liked Songs (artist & track absent from all Spotify Top 50 lists): {len(cold_tracks)} tracks.",
        )
        print(f"\nWrote {len(cold_tracks)} cold tracks to {out_path}")
    return 0


def cmd_push_history(args: argparse.Namespace) -> int:
    """Push local watch_history.jsonl or Spotify export events directly to the Vercel web app."""
    load_dotenv(ENV_PATH)
    webhook_url = (args.webhook_url or os.environ.get("WATCH_WEBHOOK_URL", "")).strip()
    ingest_token = (args.ingest_token or os.environ.get("WATCH_INGEST_TOKEN", "")).strip()
    if not webhook_url or not ingest_token:
        print(
            "Missing WATCH_WEBHOOK_URL or WATCH_INGEST_TOKEN (set in .env or pass --webhook-url / --ingest-token).",
            file=sys.stderr,
        )
        return 1

    src = Path(args.path) if args.path else WATCH_LOG_PATH
    streams = load_streaming_history(src, min_ms=0)
    if not streams:
        print(f"No events found in {src}.")
        return 0

    total_inserted = 0
    total_dups = 0
    batch_size = 200
    for i in range(0, len(streams), batch_size):
        batch = streams[i : i + batch_size]
        res = post_events_to_webhook(webhook_url, ingest_token, batch, timeout=30)
        total_inserted += int(res.get("inserted", 0))
        total_dups += int(res.get("duplicates_ignored", 0))
        print(f"  Pushed {min(i + batch_size, len(streams))}/{len(streams)}...", end="\r", flush=True)

    print(
        f"\nDone! Sent {len(streams)} events -> {total_inserted} inserted, {total_dups} duplicates ignored."
    )
    return 0


def cmd_playlist_list(args: argparse.Namespace) -> int:
    snapshot = load_snapshot(DATA_DIR)
    my_id = (snapshot.get("user") or {}).get("id") or ""
    playlists = snapshot.get("playlists") or []
    print(f"Playlists ({len(playlists)} total):\n")
    for pl in playlists:
        tag = "OWNED" if pl.get("owner_id") == my_id else ("COLLAB" if pl.get("collaborative") else "FOLLOW")
        total = len(pl.get("items") or []) if pl.get("items_fetched") else (pl.get("reported_total") or "?")
        err = f" [{pl['fetch_error']}]" if pl.get("fetch_error") else ""
        print(f"  {pl['id']}  [{tag:<6}]  {str(total):>4} tracks  {pl['name']}{err}")
    return 0


def cmd_playlist_create(args: argparse.Namespace) -> int:
    file_path = Path(args.file) if args.file else None
    uris = load_uris_from_inputs(args.uris, file_path) if (args.uris or file_path) else []
    labels = lookup_track_labels(DATA_DIR)

    visibility = "public" if args.public else "private"
    print(f"Planned action: CREATE {visibility} playlist '{args.name}'")
    if args.description:
        print(f"  Description: {args.description}")
    if uris:
        print(f"  Initial tracks ({len(uris)}):")
        print(_format_uri_preview(uris, labels))

    if not args.apply:
        print("\nDRY RUN — no changes made. Re-run with `--apply` to execute.")
        return 0

    client = build_client(args)
    created = client.create_playlist(args.name, description=args.description, public=args.public)
    pl_id = created["id"]
    print(f"\nCreated playlist: {created.get('name')} (id={pl_id})")
    if uris:
        added = client.add_playlist_items(pl_id, uris)
        log_mutation(
            DATA_DIR,
            {
                "action": "playlist_add",
                "playlist_id": pl_id,
                "playlist_name": created.get("name"),
                "uris": uris,
                "tracks": [{"uri": u, "label": labels.get(u, "")} for u in uris],
                "reverted": False,
            },
        )
        print(f"Added {added} track(s) to playlist.")
    return 0


def cmd_playlist_modify(args: argparse.Namespace, action: str) -> int:
    snapshot = load_snapshot(DATA_DIR)
    pl = resolve_playlist(snapshot, args.playlist)
    file_path = Path(args.file) if args.file else None
    uris = load_uris_from_inputs(args.uris, file_path)
    if not uris:
        print("No valid Spotify URIs provided.", file=sys.stderr)
        return 1

    labels = lookup_track_labels(DATA_DIR)
    verb = "ADD to" if action == "playlist_add" else "REMOVE from"
    print(f"Planned action: {verb} playlist '{pl['name']}' ({pl['id']}) — {len(uris)} item(s)")
    print(_format_uri_preview(uris, labels))

    if not args.apply:
        print("\nDRY RUN — no changes made. Re-run with `--apply` to execute.")
        return 0

    client = build_client(args)
    if action == "playlist_add":
        count = client.add_playlist_items(pl["id"], uris)
    else:
        count = client.remove_playlist_items(pl["id"], uris)

    log_mutation(
        DATA_DIR,
        {
            "action": action,
            "playlist_id": pl["id"],
            "playlist_name": pl["name"],
            "uris": uris,
            "tracks": [{"uri": u, "label": labels.get(u, "")} for u in uris],
            "reverted": False,
        },
    )
    print(f"\nApplied! Modified {count} item(s) in '{pl['name']}'.")
    return 0


def cmd_playlist_dedupe(args: argparse.Namespace) -> int:
    snapshot = load_snapshot(DATA_DIR)
    pl = resolve_playlist(snapshot, args.playlist)
    if not pl.get("items_fetched"):
        print(f"Playlist '{pl['name']}' has no locally synced items. Run `sync` first.", file=sys.stderr)
        return 1

    items = pl.get("items") or []
    counts: dict[str, int] = {}
    for item in items:
        uri = item.get("uri") or ""
        if uri:
            counts[uri] = counts.get(uri, 0) + 1
    exact_dup_uris = [u for u, c in counts.items() if c > 1]

    edition_dups = [g for g in find_duplicates(items) if not g["exact_uri_dup"]]

    print(f"Playlist '{pl['name']}' ({pl['id']}) — {len(items)} items")
    print(f"  Exact duplicate URIs:      {len(exact_dup_uris)}")
    print(f"  Different-edition matches: {len(edition_dups)}")

    labels = lookup_track_labels(DATA_DIR)
    if exact_dup_uris:
        print("\nExact duplicate URIs (will remove duplicates and keep 1 copy of each):")
        print(_format_uri_preview(exact_dup_uris, labels))

    if edition_dups:
        print("\nDifferent-edition duplicates (review manually — not auto-removed):")
        for grp in edition_dups[:15]:
            sample = grp["tracks"]
            print(f"  * {sample[0]['primary_artist']} — {sample[0]['name']}")
            for t in sample:
                print(f"      - {t['name']} | {t['album']} ({t.get('release_year') or '?'}) | {t['uri']}")

    if not exact_dup_uris:
        print("\nNo exact duplicate URIs to clean up.")
        return 0

    if not args.apply:
        print("\nDRY RUN — no changes made. Re-run with `--apply` to deduplicate exact URI copies.")
        return 0

    client = build_client(args)
    # DELETE removes every occurrence of each URI; re-adding restores exactly one copy.
    client.remove_playlist_items(pl["id"], exact_dup_uris)
    client.add_playlist_items(pl["id"], exact_dup_uris)
    print(f"\nDeduplicated {len(exact_dup_uris)} URI(s) in '{pl['name']}'. Run `sync` to refresh snapshot.")
    return 0


# ----------------------------------------------------------------------
# Argument parser
# ----------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="spotify_tool.py",
        description="Sync, analyze, and safely curate your Spotify music library.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # auth
    p_auth = sub.add_parser("auth", help="Authenticate with Spotify using OAuth 2.0 PKCE.")
    p_auth.add_argument("--client-id", help="Spotify App Client ID (saved to .env)")
    p_auth.add_argument("--redirect-uri", help=f"Redirect URI (default: {DEFAULT_REDIRECT_URI})")
    p_auth.add_argument("--no-browser", action="store_true", help="Print auth URL without opening browser")
    p_auth.add_argument("--timeout", type=int, default=180, help="Seconds to wait for OAuth callback")

    # sync
    p_sync = sub.add_parser("sync", help="Pull your Spotify library into local data/library.json & CSV.")
    p_sync.add_argument("--liked-only", action="store_true", help="Only sync Liked Songs (faster)")
    p_sync.add_argument(
        "--all-playlists",
        action="store_true",
        help="Also try syncing items for playlists you follow but don't own",
    )

    # analyze
    p_an = sub.add_parser("analyze", help="Analyze your local library snapshot.")
    p_an.add_argument("--duplicates", action="store_true", help="List all potential duplicate groups")
    p_an.add_argument(
        "--export-duplicate-prune",
        metavar="FILE",
        help="Export extra duplicate copies to a human-editable review file",
    )
    p_an.add_argument("--json", action="store_true", help="Print full analysis as JSON")

    # search
    p_s = sub.add_parser("search", help="Filter your local Liked Songs snapshot.")
    p_s.add_argument("--artist", help="Substring match on artist name")
    p_s.add_argument("--title", help="Substring match on track title")
    p_s.add_argument("--album", help="Substring match on album name")
    p_s.add_argument("-q", "--query", help="Substring match across title, artist, and album")
    p_s.add_argument("--year-from", type=int, help="Minimum release year (inclusive)")
    p_s.add_argument("--year-to", type=int, help="Maximum release year (inclusive)")
    p_s.add_argument("--added-after", help="Added on/after date (YYYY-MM-DD)")
    p_s.add_argument("--added-before", help="Added on/before date (YYYY-MM-DD)")
    p_s.add_argument("--explicit", action="store_true", help="Only explicit tracks")
    p_s.add_argument("--non-explicit", action="store_true", help="Only non-explicit tracks")
    p_s.add_argument("--not-in-playlists", action="store_true", help="Liked Songs not in any synced playlist")
    p_s.add_argument("--in-playlist", help="Liked Songs that appear in a given playlist (ID or exact name)")
    p_s.add_argument("--limit", type=int, default=40, help="Max tracks to display (0 for all)")
    p_s.add_argument("--out", metavar="FILE", help="Export matches to a review file for unlike/playlist commands")

    # unlike
    p_un = sub.add_parser("unlike", help="Remove tracks from Liked Songs (dry-run by default).")
    p_un.add_argument("uris", nargs="*", help="Spotify URIs, track URLs, or track IDs")
    p_un.add_argument("--file", help="Text review file or JSON file of URIs")
    p_un.add_argument("--apply", action="store_true", help="Actually apply changes to Spotify")

    # like
    p_li = sub.add_parser("like", help="Add tracks to Liked Songs (dry-run by default).")
    p_li.add_argument("uris", nargs="*", help="Spotify URIs, track URLs, or track IDs")
    p_li.add_argument("--file", help="Text review file or JSON file of URIs")
    p_li.add_argument("--apply", action="store_true", help="Actually apply changes to Spotify")

    # undo
    p_undo = sub.add_parser("undo", help="Reverse the most recent library/playlist mutation.")
    p_undo.add_argument("--apply", action="store_true", help="Actually apply the undo to Spotify")

    # listening (API-based)
    p_lst = sub.add_parser(
        "listening",
        help="Compare Liked Songs against Spotify API Top 50s and Recently Played.",
    )
    p_lst.add_argument(
        "--out-cold",
        metavar="FILE",
        help="Export Liked Songs whose track & artist are absent from all Top 50 lists",
    )

    # history (Spotify export or live watch log -> play counts, skip rate, avg listen time)
    p_hist = sub.add_parser(
        "history",
        help="Analyze play counts, skip rate, & avg listen time from a Spotify export or watch log.",
    )
    p_hist.add_argument("path", help="Path to Spotify export .zip, dir, .json, or data/watch_history.jsonl")
    p_hist.add_argument("--since", help="Only count plays on/after YYYY-MM-DD (e.g. 2026-01-01)")
    p_hist.add_argument("--until", help="Only count plays on/before YYYY-MM-DD")
    p_hist.add_argument("--min-seconds", type=int, default=30, help="Min seconds for a non-skipped play (default: 30)")
    p_hist.add_argument("--skip-threshold", type=float, default=0.5, help="Fraction of song below which a play counts as skipped (default: 0.5)")
    p_hist.add_argument("--complete-threshold", type=float, default=0.8, help="Fraction of song at/above which a play counts as completed (default: 0.8)")
    p_hist.add_argument("--max-plays", type=int, help="Flag Liked Songs with <= N non-skipped plays in window")
    p_hist.add_argument("--not-played-since", help="Flag Liked Songs not completed/played since YYYY-MM-DD")
    p_hist.add_argument("--min-skip-rate", type=float, help="Flag Liked Songs with skip rate >= R (e.g. 0.6 for 60%%)")
    p_hist.add_argument("--max-avg-completion", type=float, help="Flag Liked Songs with avg completion <= C (e.g. 0.4 for 40%%)")
    p_hist.add_argument("--min-starts", type=int, default=3, help="Min starts required before skip-rate/completion rules trigger (default: 3)")
    p_hist.add_argument("--match", choices=("all", "any"), default="all", help="How to combine multiple prune flags (default: all)")
    p_hist.add_argument("--added-before", help="Grace period: only flag songs liked on/before YYYY-MM-DD")
    p_hist.add_argument("--limit", type=int, default=25, help="Max sample rows to print")
    p_hist.add_argument("--csv", metavar="FILE", help="Export full per-song stats (skip rate, avg listen time, etc.) to CSV")
    p_hist.add_argument("--out", metavar="FILE", help="Export flagged tracks to a review file for `unlike --file`")

    # watch (live skip & listen-time tracker)
    p_watch = sub.add_parser(
        "watch",
        help="Track live Spotify playback to log skips, completion %%, and listen time going forward.",
    )
    p_watch.add_argument("--interval", type=int, default=10, help="Poll interval in seconds while playing (default: 10)")
    p_watch.add_argument("--idle-interval", type=int, default=30, help="Poll interval in seconds while paused/idle (default: 30)")
    p_watch.add_argument("--skip-threshold", type=float, default=0.5, help="Fraction below which a stopped track counts as skipped (default: 0.5)")
    p_watch.add_argument("--complete-threshold", type=float, default=0.85, help="Fraction at/above which a track counts as completed (default: 0.85)")
    p_watch.add_argument("--log", help=f"JSONL log file path (default: {WATCH_LOG_PATH})")
    p_watch.add_argument("--webhook-url", help="Vercel app URL (or set WATCH_WEBHOOK_URL in .env)")
    p_watch.add_argument("--ingest-token", help="Bearer token for /api/events (or set WATCH_INGEST_TOKEN in .env)")
    p_watch.add_argument("--summary", action="store_true", help="Print skip/listen summary from your existing watch log")

    # push-history (sync local watch_history.jsonl or Spotify export to Vercel)
    p_push = sub.add_parser(
        "push-history",
        help="Push local watch_history.jsonl or a Spotify history export to your Vercel web app.",
    )
    p_push.add_argument("path", nargs="?", help=f"Path to .jsonl/.json/.zip (default: {WATCH_LOG_PATH})")
    p_push.add_argument("--webhook-url", help="Vercel app URL (or set WATCH_WEBHOOK_URL in .env)")
    p_push.add_argument("--ingest-token", help="Bearer token for /api/events (or set WATCH_INGEST_TOKEN in .env)")

    # playlist
    p_pl = sub.add_parser("playlist", help="Inspect, create, update, or deduplicate playlists.")
    pl_sub = p_pl.add_subparsers(dest="playlist_cmd", required=True)

    pl_sub.add_parser("list", help="List playlists from local snapshot.")

    p_plc = pl_sub.add_parser("create", help="Create a new playlist (dry-run by default).")
    p_plc.add_argument("name", help="Name of the new playlist")
    p_plc.add_argument("--description", default="", help="Playlist description")
    p_plc.add_argument("--public", action="store_true", help="Make playlist public (default: private)")
    p_plc.add_argument("uris", nargs="*", help="Optional initial track URIs")
    p_plc.add_argument("--file", help="Optional review file of initial track URIs")
    p_plc.add_argument("--apply", action="store_true", help="Actually create on Spotify")

    p_pla = pl_sub.add_parser("add", help="Add tracks to a playlist (dry-run by default).")
    p_pla.add_argument("playlist", help="Playlist ID or exact name")
    p_pla.add_argument("uris", nargs="*", help="Spotify URIs, URLs, or IDs")
    p_pla.add_argument("--file", help="Review file or JSON file of URIs")
    p_pla.add_argument("--apply", action="store_true", help="Actually add to Spotify")

    p_plr = pl_sub.add_parser("remove", help="Remove tracks from a playlist (dry-run by default).")
    p_plr.add_argument("playlist", help="Playlist ID or exact name")
    p_plr.add_argument("uris", nargs="*", help="Spotify URIs, URLs, or IDs")
    p_plr.add_argument("--file", help="Review file or JSON file of URIs")
    p_plr.add_argument("--apply", action="store_true", help="Actually remove from Spotify")

    p_pld = pl_sub.add_parser("dedupe", help="Find & remove exact duplicate URIs in a playlist.")
    p_pld.add_argument("playlist", help="Playlist ID or exact name")
    p_pld.add_argument("--apply", action="store_true", help="Actually remove exact duplicate URIs")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "auth":
            return cmd_auth(args)
        if args.command == "sync":
            return cmd_sync(args)
        if args.command == "analyze":
            return cmd_analyze(args)
        if args.command == "search":
            return cmd_search(args)
        if args.command == "unlike":
            return cmd_library_mutate(args, "unlike")
        if args.command == "like":
            return cmd_library_mutate(args, "like")
        if args.command == "undo":
            return cmd_undo(args)
        if args.command == "listening":
            return cmd_listening(args)
        if args.command == "history":
            return cmd_history(args)
        if args.command == "watch":
            return cmd_watch(args)
        if args.command == "push-history":
            return cmd_push_history(args)
        if args.command == "playlist":
            if args.playlist_cmd == "list":
                return cmd_playlist_list(args)
            if args.playlist_cmd == "create":
                return cmd_playlist_create(args)
            if args.playlist_cmd == "add":
                return cmd_playlist_modify(args, "playlist_add")
            if args.playlist_cmd == "remove":
                return cmd_playlist_modify(args, "playlist_remove")
            if args.playlist_cmd == "dedupe":
                return cmd_playlist_dedupe(args)
    except (SpotifyAPIError, FileNotFoundError, ValueError, RuntimeError, TimeoutError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
