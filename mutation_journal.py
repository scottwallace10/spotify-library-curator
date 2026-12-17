"""Write-ahead recovery for local library and playlist edits."""

from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from library_store import load_mutations, mutations_path
from spotify_client import SpotifyClient, chunked


def playlist_order(client: SpotifyClient, playlist_id: str) -> list[str]:
    order = []
    for row in client.get_playlist_items(playlist_id):
        item = row.get("item") or row.get("track") or {}
        uri = item.get("uri", "")
        if not uri.startswith(("spotify:track:", "spotify:episode:")) or item.get("is_local"):
            raise RuntimeError("Playlist contains unavailable or local items. Cannot guarantee undo.")
        order.append(uri)
    return order


class Journal:
    def __init__(self, directory: Path, client: SpotifyClient):
        self.client = client
        self.path = mutations_path(directory)
        self.records = load_mutations(directory)
        if self.records:
            last = self.records[-1]
            if "pending" in last:
                self.reconcile(last)
                if "playlist_id" in last and last.get("undo_index") is None:
                    raise RuntimeError("Reconciled playlist. Review the current order or run undo before retrying.")
            if last.get("undo_index") is not None and not last["reverted"]:
                self.finish_undo(last)
                raise RuntimeError("Recovered interrupted undo. Review the log before another edit.")

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", dir=self.path.parent, delete=False, encoding="utf-8") as f:
            for row in self.records:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(f.name, self.path)

    def begin(self, action, uris, **metadata):
        record = dict(action=action, intended=uris, uris=[], reverted=False,
                      timestamp=datetime.now(timezone.utc).isoformat(), **metadata)
        self.records.append(record)
        self.save()
        return record

    def reconcile(self, row):
        # Never replay an ambiguous request. Recover only its observable effects.
        pending = row["pending"]
        if "playlist_id" in row:
            live = playlist_order(self.client, row["playlist_id"])
            if live not in (row["after"], pending):
                raise RuntimeError("Playlist changed outside this edit. Inspect mutations.jsonl before recovery.")
            row["after"] = live
        else:
            saved = self.client.check_library_contains(pending)
            row["uris"].extend(u for u in pending if saved[u] == (row["action"] == "like"))
        del row["pending"]
        self.save()

    def library(self, action, uris, **metadata):
        saved = self.client.check_library_contains(uris)
        changes = [u for u in uris if saved[u] != (action == "like")]
        row = self.begin(action, changes, **metadata)
        send = self.client.save_to_library if action == "like" else self.client.remove_from_library
        for batch in chunked(changes, 40):
            row["pending"] = batch
            self.save()
            send(batch)
            row["uris"].extend(row.pop("pending"))
            self.save()
        return row["uris"]

    def playlist(self, action, playlist_id, name, uris, *, undo=None):
        before = playlist_order(self.client, playlist_id)
        if undo is not None and before != undo["after"]:
            raise RuntimeError("Playlist changed since that edit. Undo would overwrite newer changes.")
        affected = set(uris)
        if undo is not None:
            target = undo["before"]
        elif action == "playlist_add":
            target = before + uris
        elif action == "playlist_remove":
            target = [u for u in before if u not in affected]
        else:
            # Only deduplicate URIs in the preview, preserving any newer additions.
            seen = set()
            target = []
            for u in before:
                if u not in affected or u not in seen:
                    target.append(u)
                seen.add(u)
        row = self.begin(action, uris, playlist_id=playlist_id, playlist_name=name,
                         before=before, after=before, undo_index=self.records.index(undo) if undo else None)
        row["uris"] = uris
        self.save()

        def checkpoint(expected, send):
            row["pending"] = expected
            self.save()
            send()
            row["after"] = row.pop("pending")
            self.save()

        if before == target:
            return
        if target[:len(before)] == before:
            for batch in chunked(target[len(before):], 100):
                checkpoint(row["after"] + batch, lambda: self.client.add_playlist_items(playlist_id, batch))
            return

        # Spotify removes all copies by URI. Reinsert affected copies at their
        # original positions without rewriting unrelated playlist entries.
        for batch in chunked([u for u in uris if u in before], 100):
            rest = [u for u in row["after"] if u not in batch]
            checkpoint(rest, lambda: self.client.remove_playlist_items(playlist_id, batch))
        i = 0
        while i < len(target):
            if target[i] not in affected:
                i += 1
                continue
            end = i + 1
            while end < len(target) and target[end] in affected and end - i < 100:
                end += 1
            batch = target[i:end]
            expected = row["after"][:i] + batch + row["after"][i:]
            checkpoint(expected, lambda: self.client.add_playlist_items(playlist_id, batch, position=i))
            i = end

    def finish_undo(self, row):
        original = self.records[row["undo_index"]]
        if "playlist_id" in original:
            original["after"] = row["after"]
            original["reverted"] = original["after"] == original["before"]
        else:
            remaining = [u for u in original["uris"] if u not in row["uris"]]
            if remaining and not original["reverted"]:
                original["uris"] = remaining
            else:
                original["reverted"] = True
        row["action"] = "undo_" + original["action"]
        row["reverted"] = True
        self.save()

    def undo(self, index):
        original = self.records[index]
        if "intended" not in original:
            raise RuntimeError("Legacy log lacks original membership or positions. Review the URIs manually.")
        action = original["action"]
        uris = original["uris"]
        if "playlist_id" in original:
            self.playlist("undo_" + action, original["playlist_id"], original["playlist_name"], uris, undo=original)
        else:
            self.library("like" if action == "unlike" else "unlike", uris, undo_index=index)
            # Already-reversed items also need no further work.
            original["reverted"] = True
        self.finish_undo(self.records[-1])
