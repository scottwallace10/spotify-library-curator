"""Live Spotify playback watcher that detects skips, completion %, and listen time."""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


@dataclass
class ActiveSession:
    uri: str
    artist: str
    track: str
    album: str
    duration_ms: int
    started_at_iso: str
    initial_progress_ms: int
    last_progress_ms: int
    accumulated_ms: int
    last_poll_ts: float
    was_playing: bool
    context_type: str = "autoplay"
    context_uri: str = ""
    paused_since_ts: float | None = None


class PlaybackTracker:
    """State machine turning periodic `currently-playing` snapshots into play/skip records."""

    def __init__(
        self,
        *,
        skip_threshold: float = 0.5,
        complete_threshold: float = 0.85,
        pause_timeout_s: float = 300.0,
    ):
        self.skip_threshold = skip_threshold
        self.complete_threshold = complete_threshold
        self.pause_timeout_s = pause_timeout_s
        self.current: ActiveSession | None = None

    def _finalize(
        self,
        session: ActiveSession,
        *,
        extra_ms: int,
        reason_hint: str,
        now_ts: float,
    ) -> dict[str, Any]:
        dur = max(session.duration_ms, 0)
        final_progress = session.last_progress_ms + max(0, extra_ms)
        if dur > 0:
            final_progress = min(dur, final_progress)

        # If we caught the track near the beginning (<= 15s), final_progress is the
        # tightest estimate of how much of the track played; otherwise use accumulated_ms.
        if session.initial_progress_ms <= 15_000:
            ms_played = max(session.accumulated_ms + max(0, extra_ms), final_progress)
        else:
            ms_played = session.accumulated_ms + max(0, extra_ms)
        if dur > 0:
            ms_played = min(dur, ms_played)
        ms_played = max(ms_played, 1000)

        completion = round(min(ms_played / dur, 1.0), 3) if dur > 0 else 0.0
        reached_end = dur > 0 and (
            final_progress >= dur - 5_000 or completion >= self.complete_threshold
        )

        if reached_end:
            reason_end = "trackdone"
            skipped = False
        elif reason_hint == "switch":
            reason_end = "fwdbtn"
            skipped = completion < self.complete_threshold
        else:
            reason_end = "endplay"
            skipped = completion < self.skip_threshold

        ended_iso = datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat()
        return {
            "source": "live_watch",
            "ts": ended_iso,
            "date": ended_iso[:10],
            "started_at": session.started_at_iso,
            "uri": session.uri,
            "artist": session.artist,
            "track": session.track,
            "album": session.album,
            "duration_ms": dur,
            "ms_played": int(ms_played),
            "completion": completion,
            "skipped": skipped,
            "reason_end": reason_end,
            "context_type": session.context_type,
            "context_uri": session.context_uri,
        }

    def _start_session(self, payload: dict[str, Any], now_ts: float) -> ActiveSession | None:
        item = payload.get("item")
        if not isinstance(item, dict) or item.get("type") != "track":
            return None
        uri = item.get("uri") or ""
        if not uri:
            return None
        artists = [a.get("name", "") for a in (item.get("artists") or []) if a.get("name")]
        album = (item.get("album") or {}).get("name") or ""
        progress_ms = int(payload.get("progress_ms") or 0)
        duration_ms = int(item.get("duration_ms") or 0)
        is_playing = bool(payload.get("is_playing", False))
        ctx = payload.get("context") if isinstance(payload.get("context"), dict) else None
        context_type = str(ctx.get("type") or "autoplay") if ctx else "autoplay"
        context_uri = str(ctx.get("uri") or "") if ctx else ""
        now_iso = datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat()
        return ActiveSession(
            uri=uri,
            artist=artists[0] if artists else "",
            track=item.get("name") or "",
            album=album,
            duration_ms=duration_ms,
            started_at_iso=now_iso,
            initial_progress_ms=progress_ms,
            last_progress_ms=progress_ms,
            accumulated_ms=progress_ms if progress_ms <= 15_000 else 0,
            last_poll_ts=now_ts,
            was_playing=is_playing,
            context_type=context_type,
            context_uri=context_uri,
            paused_since_ts=None if is_playing else now_ts,
        )

    def poll(self, payload: dict[str, Any] | None, *, now_ts: float | None = None) -> list[dict[str, Any]]:
        """Process one `GET /me/player/currently-playing` payload and return finalized events."""
        now = time.time() if now_ts is None else now_ts
        events: list[dict[str, Any]] = []

        # Nothing playing (HTTP 204 or non-track item)
        item = (payload or {}).get("item") if isinstance(payload, dict) else None
        if not isinstance(item, dict) or item.get("type") != "track" or not item.get("uri"):
            if self.current is not None:
                elapsed_ms = int(max(0.0, (now - self.current.last_poll_ts) * 1000))
                extra = elapsed_ms if self.current.was_playing else 0
                events.append(
                    self._finalize(self.current, extra_ms=extra, reason_hint="stop", now_ts=now)
                )
                self.current = None
            return events

        uri = item["uri"]
        progress_ms = int(payload.get("progress_ms") or 0)
        is_playing = bool(payload.get("is_playing", False))

        if self.current is None:
            if is_playing:
                self.current = self._start_session(payload, now)
            return events

        cur = self.current
        elapsed_ms = int(max(0.0, (now - cur.last_poll_ts) * 1000))

        # Case 1: Same track
        if uri == cur.uri:
            # Restarted / replayed same song from near beginning after >= 30s played
            if progress_ms + 15_000 < cur.last_progress_ms and cur.last_progress_ms >= 30_000:
                extra = (
                    max(0, min(elapsed_ms - progress_ms, max(0, cur.duration_ms - cur.last_progress_ms)))
                    if cur.was_playing and is_playing
                    else 0
                )
                events.append(
                    self._finalize(cur, extra_ms=extra, reason_hint="switch", now_ts=now)
                )
                self.current = self._start_session(payload, now)
                return events

            if is_playing:
                if cur.was_playing:
                    delta = progress_ms - cur.last_progress_ms
                    if 0 < delta <= elapsed_ms + 3_000:
                        cur.accumulated_ms += delta
                    elif delta > elapsed_ms + 3_000:
                        # User scrubbed forward; only credit actual wall-clock time
                        cur.accumulated_ms += elapsed_ms
                cur.paused_since_ts = None
            else:
                if cur.paused_since_ts is None:
                    cur.paused_since_ts = now
                elif (now - cur.paused_since_ts) >= self.pause_timeout_s:
                    events.append(
                        self._finalize(cur, extra_ms=0, reason_hint="stop", now_ts=now)
                    )
                    self.current = None
                    return events

            cur.last_progress_ms = progress_ms
            cur.last_poll_ts = now
            cur.was_playing = is_playing
            return events

        # Case 2: Track changed -> estimate exact switch moment using new track's progress_ms
        if cur.was_playing and is_playing and progress_ms <= elapsed_ms + 3_000:
            extra_ms = max(0, min(elapsed_ms - progress_ms, max(0, cur.duration_ms - cur.last_progress_ms)))
        else:
            extra_ms = 0

        events.append(self._finalize(cur, extra_ms=extra_ms, reason_hint="switch", now_ts=now))
        self.current = self._start_session(payload, now) if is_playing else None
        return events

    def flush(self, *, now_ts: float | None = None) -> dict[str, Any] | None:
        """Flush any active track session (e.g., on shutdown)."""
        if self.current is None:
            return None
        now = time.time() if now_ts is None else now_ts
        event = self._finalize(self.current, extra_ms=0, reason_hint="stop", now_ts=now)
        self.current = None
        return event


def append_watch_event(log_path: Path, event: dict[str, Any]) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(event, ensure_ascii=False) + "\n")


def post_events_to_webhook(
    webhook_url: str,
    ingest_token: str,
    events: list[dict[str, Any]],
    *,
    timeout: int = 15,
) -> dict[str, Any]:
    """POST play/skip events to the Vercel `/api/events` endpoint."""
    url = webhook_url.rstrip("/")
    if not url.endswith("/api/events"):
        url = f"{url}/api/events"
    payload = json.dumps({"events": events}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {ingest_token}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw else {}


def flush_webhook_queue(
    queue_path: Path,
    webhook_url: str,
    ingest_token: str,
    new_events: list[dict[str, Any]] | None = None,
) -> tuple[int, int]:
    """Send pending + new events to Vercel; keep unsent ones queued if offline.

    Returns (sent_count, remaining_queued_count).
    """
    pending: list[dict[str, Any]] = []
    if queue_path.exists():
        for line in queue_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                pending.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    if new_events:
        pending.extend(new_events)
    if not pending:
        return 0, 0

    try:
        post_events_to_webhook(webhook_url, ingest_token, pending)
        if queue_path.exists():
            queue_path.unlink()
        return len(pending), 0
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, TimeoutError):
        queue_path.parent.mkdir(parents=True, exist_ok=True)
        queue_path.write_text(
            "\n".join(json.dumps(e, ensure_ascii=False) for e in pending) + "\n",
            encoding="utf-8",
        )
        return 0, len(pending)
