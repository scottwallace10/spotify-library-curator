"""Unit tests for the Spotify Library Analyzer & Curator."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import library_store
from mutation_journal import Journal
import playback_watcher
import spotify_client
import spotify_tool


def _make_track(
    tid: str,
    name: str,
    artist: str,
    album: str = "Album",
    release_date: str = "2020-05-01",
    added_at: str = "2024-01-15T10:00:00Z",
    explicit: bool = False,
) -> dict:
    return library_store.normalize_track(
        {
            "id": tid,
            "uri": f"spotify:track:{tid}",
            "type": "track",
            "name": name,
            "artists": [{"id": f"art_{artist}", "name": artist}],
            "album": {"id": f"alb_{album}", "name": album, "release_date": release_date},
            "duration_ms": 210_000,
            "explicit": explicit,
            "is_local": False,
        },
        added_at=added_at,
    )


class TestSpotifyClient(unittest.TestCase):
    def test_pkce_pair(self) -> None:
        verifier, challenge = spotify_client.generate_pkce_pair()
        self.assertGreaterEqual(len(verifier), 43)
        self.assertNotIn("=", verifier)
        self.assertNotIn("=", challenge)
        self.assertNotEqual(verifier, challenge)

    def test_library_mutations_use_2026_query_param_and_chunk_by_40(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            client = spotify_client.SpotifyClient("cid", Path(tmp) / "tokens.json")
            calls: list[tuple[str, str, dict | None, dict | None]] = []

            def fake_request(method, path, *, params=None, json_body=None, max_retries=5):
                calls.append((method, path, params, json_body))
                return None

            client.request = fake_request  # type: ignore[method-assign]
            uris = [f"spotify:track:{i:022d}" for i in range(85)]
            count = client.remove_from_library(uris)

            self.assertEqual(count, 85)
            self.assertEqual(len(calls), 3)  # 40 + 40 + 5
            for method, path, params, json_body in calls:
                self.assertEqual(method, "DELETE")
                self.assertEqual(path, "/me/library")
                self.assertIsNone(json_body)
                assert params is not None
                self.assertIn("uris", params)
            self.assertEqual(len(calls[0][2]["uris"].split(",")), 40)
            self.assertEqual(len(calls[2][2]["uris"].split(",")), 5)

    def test_playlist_items_remove_uses_items_key_and_chunks_by_100(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            client = spotify_client.SpotifyClient("cid", Path(tmp) / "tokens.json")
            calls: list[tuple[str, str, dict | None]] = []

            def fake_request(method, path, *, params=None, json_body=None, max_retries=5):
                calls.append((method, path, json_body))
                return None

            client.request = fake_request  # type: ignore[method-assign]
            uris = [f"spotify:track:{i:022d}" for i in range(120)]
            client.remove_playlist_items("pl123", uris)

            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][0], "DELETE")
            self.assertEqual(calls[0][1], "/playlists/pl123/items")
            assert calls[0][2] is not None
            self.assertIn("items", calls[0][2])
            self.assertEqual(len(calls[0][2]["items"]), 100)
            self.assertEqual(calls[0][2]["items"][0], {"uri": uris[0]})


class TestLibraryStore(unittest.TestCase):
    def test_extract_playlist_entry_handles_item_and_legacy_track(self) -> None:
        modern = {
            "added_at": "2026-04-01T00:00:00Z",
            "item": {
                "id": "abc",
                "uri": "spotify:track:abc",
                "name": "Modern Track",
                "type": "track",
                "artists": [{"id": "a1", "name": "Artist"}],
                "album": {"name": "Alb", "release_date": "2025"},
            },
        }
        legacy = {
            "added_at": "2023-04-01T00:00:00Z",
            "track": {
                "id": "def",
                "uri": "spotify:track:def",
                "name": "Legacy Track",
                "type": "track",
                "artists": [{"id": "a2", "name": "Artist"}],
                "album": {"name": "Alb", "release_date": "2022"},
            },
        }
        t1 = library_store.extract_playlist_entry_track(modern)
        t2 = library_store.extract_playlist_entry_track(legacy)
        assert t1 is not None and t2 is not None
        self.assertEqual(t1["name"], "Modern Track")
        self.assertEqual(t2["name"], "Legacy Track")

    def test_duplicate_detection_groups_remasters(self) -> None:
        tracks = [
            _make_track("1", "Dreams", "Fleetwood Mac", "Rumours", "1977", "2020-01-01T00:00:00Z"),
            _make_track(
                "2",
                "Dreams - 2004 Remaster",
                "Fleetwood Mac",
                "Rumours (Deluxe)",
                "2004",
                "2023-06-01T00:00:00Z",
            ),
            _make_track("3", "The Chain", "Fleetwood Mac", "Rumours", "1977", "2021-01-01T00:00:00Z"),
        ]
        dups = library_store.find_duplicates(tracks)
        self.assertEqual(len(dups), 1)
        self.assertEqual(len(dups[0]["tracks"]), 2)
        self.assertFalse(dups[0]["exact_uri_dup"])

    def test_analyze_and_report(self) -> None:
        t1 = _make_track("1", "Song A", "Band X", "Alb 1", "1995-03-01", "2022-05-01T00:00:00Z")
        t2 = _make_track("2", "Song A (Remastered)", "Band X", "Alb 1 Deluxe", "2015-03-01", "2024-05-01T00:00:00Z")
        t3 = _make_track("3", "Unliked Gem", "Band Y", "Alb 2", "2021-01-01")
        snapshot = {
            "synced_at": "2026-12-08T10:00:00Z",
            "user": {"id": "u1", "display_name": "Scott"},
            "liked_songs": [t1, t2],
            "saved_albums": [],
            "playlists": [
                {
                    "id": "p1",
                    "name": "Mix 1",
                    "owner_id": "u1",
                    "items_fetched": True,
                    "items": [t1, t3],
                },
                {
                    "id": "p2",
                    "name": "Mix 2",
                    "owner_id": "u1",
                    "items_fetched": True,
                    "items": [t3],
                },
            ],
            "top_artists": {"medium_term": [{"name": "Band Y"}]},
            "top_tracks": {},
        }
        analysis = library_store.analyze_library(snapshot)
        self.assertEqual(analysis["overview"]["liked_songs"], 2)
        self.assertEqual(len(analysis["duplicates"]), 1)
        self.assertEqual(analysis["playlist_coverage"]["liked_in_any_playlist"], 1)
        self.assertEqual(len(analysis["playlist_coverage"]["unliked_in_multiple_playlists"]), 1)
        report = library_store.format_analysis_report(analysis)
        self.assertIn("Spotify Library Report: Scott", report)
        self.assertIn("Unliked Gem", report)

    def test_select_duplicates_prefers_playlist_and_organic_copy(self) -> None:
        t_orig = _make_track("1", "Home", "Matthew Hall", "Home", "2022", "2022-11-04T00:00:00Z")
        t_pl = _make_track("2", "Home", "Matthew Hall", "Home", "2022", "2023-11-27T00:00:00Z")
        t_bulk = _make_track("3", "Home", "Matthew Hall", "Home", "2022", "2025-12-17T00:00:00Z")
        snapshot = {
            "liked_songs": [t_bulk, t_pl, t_orig],
            "playlists": [{"id": "p1", "items": [t_pl]}],
            "top_tracks": {},
            "recently_played": [],
        }
        kept, remove = library_store.select_duplicates_to_prune(snapshot)
        self.assertEqual([t["id"] for t in kept], ["2"])
        self.assertEqual({t["id"] for t in remove}, {"1", "3"})

    def test_streaming_history_both_formats_and_threshold_matching(self) -> None:
        import json
        import zipfile

        with tempfile.TemporaryDirectory() as tmp:
            zpath = Path(tmp) / "my_spotify_data.zip"
            extended_rows = [
                {
                    "ts": "2026-08-10T12:00:00Z",
                    "ms_played": 180000,
                    "spotify_track_uri": "spotify:track:t1",
                    "master_metadata_album_artist_name": "Noah Kahan",
                    "master_metadata_track_name": "Stick Season",
                },
                {
                    "ts": "2026-09-01T12:00:00Z",
                    "ms_played": 5000,  # skip (< 30s) should be ignored
                    "spotify_track_uri": "spotify:track:t2",
                    "master_metadata_album_artist_name": "Band Z",
                    "master_metadata_track_name": "Skipped Song",
                },
            ]
            account_rows = [
                {
                    "endTime": "2026-10-15 18:30",
                    "artistName": "Noah Kahan",
                    "trackName": "Stick Season - Remaster",
                    "msPlayed": 182000,
                }
            ]
            with zipfile.ZipFile(zpath, "w") as zf:
                zf.writestr("Spotify Extended Streaming History/Streaming_History_Audio_2026.json", json.dumps(extended_rows))
                zf.writestr("Spotify Account Data/StreamingHistory_music_0.json", json.dumps(account_rows))

            streams = library_store.load_streaming_history(zpath, min_ms=0)
            self.assertEqual(len(streams), 3)

            liked = [
                _make_track("t1", "Stick Season", "Noah Kahan"),
                _make_track("t2", "Skipped Song", "Band Z"),
            ]
            enriched = library_store.match_liked_songs_with_history(liked, streams, since="2026-01-01")
            by_id = {t["id"]: t for t in enriched}
            self.assertEqual(by_id["t1"]["starts"], 2)
            self.assertEqual(by_id["t1"]["plays"], 2)
            self.assertEqual(by_id["t1"]["skips"], 0)
            self.assertEqual(by_id["t1"]["skip_rate"], 0.0)
            self.assertGreater(by_id["t1"]["avg_completion"], 0.85)
            self.assertEqual(by_id["t1"]["last_played"], "2026-10-15")

            # Skipped song: 1 start, 1 skip, 0 non-skipped plays, ~5s avg listen
            self.assertEqual(by_id["t2"]["starts"], 1)
            self.assertEqual(by_id["t2"]["plays"], 0)
            self.assertEqual(by_id["t2"]["skips"], 1)
            self.assertEqual(by_id["t2"]["skip_rate"], 1.0)
            self.assertEqual(by_id["t2"]["avg_listen_s"], 5.0)
            self.assertLess(by_id["t2"]["avg_completion"], 0.05)


class TestPlaybackWatcher(unittest.TestCase):
    def _payload(self, tid: str, name: str, progress_ms: int, duration_ms: int = 200_000, is_playing: bool = True) -> dict:
        return {
            "is_playing": is_playing,
            "progress_ms": progress_ms,
            "item": {
                "type": "track",
                "uri": f"spotify:track:{tid}",
                "name": name,
                "duration_ms": duration_ms,
                "artists": [{"name": "Test Artist"}],
                "album": {"name": "Test Album"},
            },
        }

    def test_detects_early_skip_with_exact_transition_estimate(self) -> None:
        tracker = playback_watcher.PlaybackTracker()
        # t=1000: Track A starts at 5s of 200s
        self.assertEqual(tracker.poll(self._payload("A", "Song A", 5_000, 200_000), now_ts=1000.0), [])
        # t=1010: Track A at 15s
        self.assertEqual(tracker.poll(self._payload("A", "Song A", 15_000, 200_000), now_ts=1010.0), [])
        # t=1020: User skipped A 3s after t=1010 -> Track B is now 7s in
        events = tracker.poll(self._payload("B", "Song B", 7_000, 180_000), now_ts=1020.0)
        self.assertEqual(len(events), 1)
        ev = events[0]
        self.assertEqual(ev["uri"], "spotify:track:A")
        self.assertTrue(ev["skipped"])
        self.assertEqual(ev["reason_end"], "fwdbtn")
        # 15s + (10s - 7s) = 18s listened
        self.assertEqual(ev["ms_played"], 18_000)
        self.assertAlmostEqual(ev["completion"], 0.09, places=2)

    def test_detects_natural_track_completion(self) -> None:
        tracker = playback_watcher.PlaybackTracker()
        tracker.poll(self._payload("A", "Song A", 2_000, 200_000), now_ts=1000.0)
        tracker.poll(self._payload("A", "Song A", 197_000, 200_000), now_ts=1195.0)
        # 10s later, Track B is 7s in -> A finished cleanly at 200s
        events = tracker.poll(self._payload("B", "Song B", 7_000, 180_000), now_ts=1205.0)
        self.assertEqual(len(events), 1)
        ev = events[0]
        self.assertFalse(ev["skipped"])
        self.assertEqual(ev["reason_end"], "trackdone")
        self.assertEqual(ev["ms_played"], 200_000)
        self.assertEqual(ev["completion"], 1.0)

    def test_short_pause_and_resume_does_not_false_skip(self) -> None:
        tracker = playback_watcher.PlaybackTracker(pause_timeout_s=300.0)
        tracker.poll(self._payload("A", "Song A", 10_000, 200_000, is_playing=True), now_ts=1000.0)
        # Paused for 60s
        self.assertEqual(
            tracker.poll(self._payload("A", "Song A", 15_000, 200_000, is_playing=False), now_ts=1010.0),
            [],
        )
        self.assertEqual(
            tracker.poll(self._payload("A", "Song A", 15_000, 200_000, is_playing=False), now_ts=1070.0),
            [],
        )
        # Resumed and finished
        self.assertEqual(
            tracker.poll(self._payload("A", "Song A", 198_000, 200_000, is_playing=True), now_ts=1253.0),
            [],
        )
        ev = tracker.flush(now_ts=1255.0)
        assert ev is not None
        self.assertFalse(ev["skipped"])
        self.assertEqual(ev["reason_end"], "trackdone")

    def test_watch_jsonl_roundtrips_into_history_analysis(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "watch_history.jsonl"
            tracker = playback_watcher.PlaybackTracker()
            tracker.poll(self._payload("t1", "Song 1", 3_000, 200_000), now_ts=1000.0)
            events = tracker.poll(self._payload("t2", "Song 2", 6_000, 200_000), now_ts=1010.0)
            playback_watcher.append_watch_event(log, events[0])

            loaded = library_store.load_streaming_history(log, min_ms=0)
            self.assertEqual(len(loaded), 1)
            self.assertTrue(loaded[0]["skipped"])
            self.assertEqual(loaded[0]["ms_played"], 7_000)

    def test_captures_playback_context_for_algorithm_grading(self) -> None:
        tracker = playback_watcher.PlaybackTracker()
        p1 = self._payload("A", "Liked Song", 5_000, 200_000)
        p1["context"] = {"type": "collection", "uri": "spotify:user:u1:collection"}
        p2 = self._payload("B", "Autoplay Track", 4_000, 200_000)
        p2["context"] = None

        tracker.poll(p1, now_ts=1000.0)
        evs = tracker.poll(p2, now_ts=1010.0)
        self.assertEqual(evs[0]["context_type"], "collection")
        self.assertEqual(evs[0]["context_uri"], "spotify:user:u1:collection")

        ev2 = tracker.flush(now_ts=1020.0)
        assert ev2 is not None
        self.assertEqual(ev2["context_type"], "autoplay")

    def test_webhook_queue_retries_offline_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            q = Path(tmp) / "pending_webhook.jsonl"
            ev1 = {"uri": "spotify:track:1", "ms_played": 15_000, "skipped": True}
            ev2 = {"uri": "spotify:track:2", "ms_played": 200_000, "skipped": False}

            with mock.patch.object(
                playback_watcher, "post_events_to_webhook", side_effect=OSError("offline")
            ):
                sent, queued = playback_watcher.flush_webhook_queue(q, "https://app.vercel.app", "tok", [ev1])
                self.assertEqual((sent, queued), (0, 1))
                self.assertTrue(q.exists())

            captured: list[list[dict]] = []

            def fake_post(url, tok, events, timeout=15):
                captured.append(events)
                return {"inserted": len(events)}

            with mock.patch.object(playback_watcher, "post_events_to_webhook", side_effect=fake_post):
                sent, queued = playback_watcher.flush_webhook_queue(q, "https://app.vercel.app", "tok", [ev2])
                self.assertEqual((sent, queued), (2, 0))
                self.assertFalse(q.exists())
                self.assertEqual(len(captured[0]), 2)


class TestCLIHelpersAndDryRun(unittest.TestCase):
    def test_parse_uri_variants(self) -> None:
        tid = "4iV5W9uYEdYUVa79Axb7Rh"
        self.assertEqual(spotify_tool.parse_uri(f"spotify:track:{tid}  # Song"), f"spotify:track:{tid}")
        self.assertEqual(
            spotify_tool.parse_uri(f"https://open.spotify.com/track/{tid}?si=abc"),
            f"spotify:track:{tid}",
        )
        self.assertEqual(spotify_tool.parse_uri(tid), f"spotify:track:{tid}")
        self.assertIsNone(spotify_tool.parse_uri("# pure comment"))

    def test_review_file_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "review.txt"
            tracks = [
                _make_track("4iV5W9uYEdYUVa79Axb7Rh", "Song 1", "Artist 1"),
                _make_track("1301WleyT98MSxVHPZCA6M", "Song 2", "Artist 2"),
            ]
            spotify_tool.write_review_file(p, tracks, header="Test review")
            loaded = spotify_tool.load_uris_from_inputs([], p)
            self.assertEqual(
                loaded,
                [
                    "spotify:track:4iV5W9uYEdYUVa79Axb7Rh",
                    "spotify:track:1301WleyT98MSxVHPZCA6M",
                ],
            )

    def test_unlike_dry_run_does_not_call_api_and_apply_logs_for_undo(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_data = Path(tmp)
            t1 = _make_track("4iV5W9uYEdYUVa79Axb7Rh", "Song 1", "Artist 1")
            library_store.save_snapshot(
                tmp_data,
                {"user": {"id": "u1"}, "liked_songs": [t1], "playlists": []},
            )

            fake_client = mock.MagicMock()
            fake_client.check_library_contains.side_effect = [{t1["uri"]: True}, {t1["uri"]: False}]
            fake_client.remove_from_library.return_value = 1
            fake_client.save_to_library.return_value = 1

            with (
                mock.patch.object(spotify_tool, "DATA_DIR", tmp_data),
                mock.patch.object(spotify_tool, "build_client", return_value=fake_client),
            ):
                # 1. Dry run
                rc = spotify_tool.main(["unlike", "spotify:track:4iV5W9uYEdYUVa79Axb7Rh"])
                self.assertEqual(rc, 0)
                fake_client.remove_from_library.assert_not_called()

                # 2. Apply unlike
                rc = spotify_tool.main(["unlike", "spotify:track:4iV5W9uYEdYUVa79Axb7Rh", "--apply"])
                self.assertEqual(rc, 0)
                fake_client.remove_from_library.assert_called_once_with(
                    ["spotify:track:4iV5W9uYEdYUVa79Axb7Rh"]
                )
                snap_after = library_store.load_snapshot(tmp_data)
                self.assertEqual(len(snap_after["liked_songs"]), 0)

                # 3. Undo apply
                rc = spotify_tool.main(["undo", "--apply"])
                self.assertEqual(rc, 0)
                fake_client.save_to_library.assert_called_once_with(
                    ["spotify:track:4iV5W9uYEdYUVa79Axb7Rh"]
                )


class TestAuditRegressions(unittest.TestCase):
    def test_membership_check_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            client = spotify_client.SpotifyClient("fixture", Path(tmp) / "tokens")
            with mock.patch.object(client, "request", return_value=[]):
                with self.assertRaisesRegex(RuntimeError, "Incomplete"):
                    client.check_library_contains(["spotify:track:test"])

    def test_undo_preserves_prior_membership_and_recovers_interrupted_batch(self):
        for accepted in (False, True):
            with self.subTest(accepted=accepted), tempfile.TemporaryDirectory() as tmp:
                client = mock.Mock()
                saved = {"old"}
                client.check_library_contains.side_effect = lambda us: {u: u in saved for u in us}
                client.remove_from_library.side_effect = saved.difference_update

                def send(batch):
                    if len(batch) == 40 or accepted:
                        saved.update(batch)
                    if len(batch) < 40:
                        raise TimeoutError("unknown response")

                client.save_to_library.side_effect = send
                journal = Journal(Path(tmp), client)
                with self.assertRaises(TimeoutError):
                    journal.library("like", ["old"] + [str(i) for i in range(41)])
                row = library_store.load_mutations(Path(tmp))[0]
                self.assertEqual(len(row["uris"]), 40)
                self.assertEqual(row["pending"], ["40"])
                recovered = Journal(Path(tmp), client)
                self.assertEqual(len(recovered.records[0]["uris"]), 41 if accepted else 40)
                recovered.undo(0)
                self.assertEqual(saved, {"old"})
                recovered.library("like", ["old"])
                recovered.undo(2)
                self.assertEqual(saved, {"old"})

    def test_playlist_undo_preserves_positions_and_detects_other_edits(self):
        a, b, c = ["spotify:track:" + k for k in "abc"]
        for action in ("playlist_dedupe", "playlist_remove", "playlist_add"):
            with self.subTest(action=action), tempfile.TemporaryDirectory() as tmp:
                client = mock.Mock()
                before = [b, a, c, a, b]
                order = before.copy()
                client.get_playlist_items.side_effect = lambda _: [{"item": {"uri": u}} for u in order]

                def add(_, batch, position=None):
                    index = len(order) if position is None else position
                    order[index:index] = batch

                def remove(_, batch):
                    order[:] = [u for u in order if u not in batch]

                client.add_playlist_items.side_effect = add
                client.remove_playlist_items.side_effect = remove
                journal = Journal(Path(tmp), client)
                journal.playlist(action, "list", "Test", [a, b])
                if action == "playlist_dedupe":
                    self.assertEqual(order, [b, a, c])
                order.append(c)
                with self.assertRaisesRegex(RuntimeError, "changed"):
                    journal.undo(0)
                order.pop()
                journal.undo(0)
                self.assertEqual(order, before)

    def test_seek_and_explicit_skip_are_not_completions(self):
        tracker = playback_watcher.PlaybackTracker()
        payload = TestPlaybackWatcher()._payload
        tracker.poll(payload("a", "Song", 0, 180000), now_ts=0)
        tracker.poll(payload("a", "Song", 175000, 180000), now_ts=10)
        event = tracker.poll(payload("b", "Next", 0), now_ts=15)[0]
        self.assertEqual(event["ms_played"], 15000)
        self.assertTrue(event["skipped"])
        result = library_store._classify_stream_outcome({"ms_played": 170000, "skipped": True}, 180000)
        self.assertEqual(result[:2], (True, False))

    def test_reauth_preserves_webhook_and_shutdown_queues_final_event(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            config = folder / ".env"
            config.write_text("WATCH_WEBHOOK_URL=https://example.invalid\nWATCH_INGEST_TOKEN=test\n")
            with (
                mock.patch.object(spotify_tool, "ENV_PATH", config),
                mock.patch.object(spotify_tool, "DATA_DIR", folder),
                mock.patch.object(spotify_tool, "WATCH_LOG_PATH", folder / "watch.jsonl"),
                mock.patch.dict(spotify_tool.os.environ, {}, clear=True),
                mock.patch.object(spotify_tool, "SpotifyClient") as factory,
                mock.patch.object(spotify_tool.signal, "signal"),
                mock.patch.object(spotify_tool.time, "sleep", side_effect=KeyboardInterrupt),
            ):
                factory.return_value.get_me.return_value = {"id": "fixture"}
                factory.return_value.get_currently_playing.return_value = TestPlaybackWatcher()._payload("a", "A", 4000)
                spotify_tool.main(["auth", "--client-id", "fixture", "--no-browser"])
                self.assertIn("WATCH_INGEST_TOKEN=test", config.read_text())
                self.assertIn("WATCH_WEBHOOK_URL=https://example.invalid", config.read_text())
                spotify_tool.main(["watch"])
                self.assertEqual((folder / "watch.jsonl").read_text(), (folder / "pending_webhook.jsonl").read_text())

    def test_exports_preserve_origin_and_utc(self):
        for raw in [
            {"artistName": "Band", "trackName": "Song", "endTime": "2026-01-01 00:00", "msPlayed": 90000},
            {"spotify_track_uri": "spotify:track:test", "ts": "2026-01-01T00:00:00Z", "ms_played": 90000},
        ]:
            event = library_store._normalize_stream_row(raw)
            self.assertEqual(event["ts"], "2026-01-01T00:00:00Z")
            self.assertEqual(event["source"], "spotify_export")
            self.assertEqual(event["context_type"], "spotify_export")


if __name__ == "__main__":
    unittest.main()
