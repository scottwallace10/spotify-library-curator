import { randomUUID } from "node:crypto";
import { ensureSchema, type AppSettings } from "./db";
import {
  addItemsToPlaylist, archiveContents, ensureArchivePlaylist,
  removeFromLibrary, savedUris, saveToLibrary,
} from "./spotify";

export interface EditTrack {
  uri: string;
  artist: string;
  track: string;
  album: string;
  reason: string;
  starts?: number;
  duration_ms?: number;
  completed?: number;
  skip_rate?: number | null;
  avg_completion?: number | null;
}

interface Batch {
  action: "like" | "unlike" | "restore" | "auto_like";
  items: EditTrack[];
  archiveId: string | null;
}

// One account, one outstanding Spotify write. The lease also serializes sync with edits.
export async function withLibraryLock<T>(work: () => Promise<T>): Promise<T> {
  const sql = await ensureSchema();
  const owner = randomUUID();
  const lock = await sql`UPDATE app_settings SET edit_owner = ${owner}, edit_until = NOW() + INTERVAL '15 minutes'
    WHERE id = 1 AND (edit_until IS NULL OR edit_until < NOW()) RETURNING id`;
  if (!lock.length) throw new Error("Another library update is running. Please retry later.");
  try {
    const [pending] = await sql`SELECT payload FROM pending_edit WHERE id = 1`;
    if (pending) {
      const batch = pending.payload as Batch;
      const saved = await savedUris(batch.items.map(t => t.uri));
      const confirmed = batch.items.filter(t => saved.has(t.uri) === (batch.action !== "unlike"));
      await checkpoint({ ...batch, items: confirmed });
    }
    return await work();
  } finally {
    await sql`UPDATE app_settings SET edit_owner = NULL, edit_until = NULL WHERE id = 1 AND edit_owner = ${owner}`;
  }
}

// Clear the intent only in the same database transaction as the log and membership.
async function checkpoint({ action, items, archiveId }: Batch) {
  const sql = await ensureSchema();
  const changes = items.flatMap(t => {
    if (action === "unlike") {
      return [
        sql`UPDATE liked_tracks SET active = FALSE, updated_at = NOW() WHERE uri = ${t.uri}`,
        sql`INSERT INTO removal_log (uri, artist, track, album, reason, skip_rate, starts,
            avg_completion, archived_playlist_id)
          VALUES (${t.uri}, ${t.artist}, ${t.track}, ${t.album}, ${t.reason}, ${t.skip_rate ?? null},
            ${t.starts ?? 0}, ${t.avg_completion ?? null}, ${archiveId})`,
        sql`UPDATE auto_like_log SET reverted_at = NOW() WHERE uri = ${t.uri} AND reverted_at IS NULL`,
      ];
    }
    const statements = [
      sql`INSERT INTO liked_tracks (uri, track_id, name, primary_artist, artists, album, duration_ms, added_at)
          VALUES (${t.uri}, ${t.uri.split(":").pop() || ""}, ${t.track}, ${t.artist}, ${t.artist},
            ${t.album}, ${t.duration_ms ?? 0}, NOW())
          ON CONFLICT (uri) DO UPDATE SET active = TRUE, added_at = NOW(), updated_at = NOW()`,
      sql`UPDATE removal_log SET restored_at = NOW() WHERE uri = ${t.uri} AND restored_at IS NULL`,
    ];
    if (action === "like") statements.push(sql`DELETE FROM blocked_tracks WHERE uri = ${t.uri}`);
    if (action === "auto_like") {
      statements.push(sql`INSERT INTO auto_like_log (uri, artist, track, album, reason,
          completed_plays, skip_rate, avg_completion)
        VALUES (${t.uri}, ${t.artist}, ${t.track}, ${t.album}, ${t.reason}, ${t.completed ?? 0},
          ${t.skip_rate ?? null}, ${t.avg_completion ?? null})`);
    }
    return statements;
  });
  if (items.length) changes.push(sql`UPDATE app_settings SET last_edit_at = NOW() WHERE id = 1`);
  await sql.transaction([...changes, sql`DELETE FROM pending_edit WHERE id = 1`]);
}

/** Caller must hold the library lock. Each request has a durable, recoverable intent. */
export async function applyEdits(action: Batch["action"], items: EditTrack[], settings: AppSettings) {
  const sql = await ensureSchema();
  let archiveId: string | null = null;
  let archived = new Set<string>();
  let count = 0;
  if (items.some(t => !/^spotify:track:[A-Za-z0-9]+$/.test(t.uri))) {
    throw new Error("Invalid Spotify track URI");
  }
  for (let start = 0; start < items.length; start += 40) {
    const group = items.slice(start, start + 40);
    const saved = await savedUris(group.map(t => t.uri));
    const changes = group.filter(t => saved.has(t.uri) === (action === "unlike"));
    if (!changes.length) continue;
    const uris = changes.map(t => t.uri);
    if (action === "unlike" && settings.auto_archive_before_remove && !archiveId) {
      archiveId = await ensureArchivePlaylist(settings);
      archived = await archiveContents(archiveId);
    }
    const batch = { action, items: changes, archiveId };
    await sql`INSERT INTO pending_edit (id, payload) VALUES (1, ${JSON.stringify(batch)}::jsonb)`;
    if (action === "unlike") {
      if (archiveId) {
        const missing = uris.filter(uri => !archived.has(uri));
        if (missing.length) await addItemsToPlaylist(archiveId, missing);
        missing.forEach(uri => archived.add(uri));
      }
      await removeFromLibrary(uris);
    } else {
      await saveToLibrary(uris);
    }
    await checkpoint(batch);
    count += changes.length;
  }
  return { count, archiveId };
}
