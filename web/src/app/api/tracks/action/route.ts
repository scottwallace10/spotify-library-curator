import { NextResponse } from "next/server";
import { ensureSchema, getSettings, type LikedTrackRow } from "@/lib/db";
import { getSession } from "@/lib/session";
import {
  addItemsToPlaylist,
  ensureArchivePlaylist,
  removeFromLibrary,
  saveToLibrary,
} from "@/lib/spotify";

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const action = String(body.action || "");
    const uri = String(body.uri || "").trim();
    if (!uri) {
      return NextResponse.json({ error: "Track URI is required" }, { status: 400 });
    }

    const sql = await ensureSchema();

    if (action === "pin" || action === "unpin") {
      await sql`
        UPDATE liked_tracks SET pinned = ${action === "pin"}, updated_at = NOW()
        WHERE uri = ${uri}
      `;
      return NextResponse.json({ ok: true, action, uri });
    }

    if (action === "unlike") {
      const settings = await getSettings();
      const rows = (await sql`SELECT * FROM liked_tracks WHERE uri = ${uri}`) as LikedTrackRow[];
      const track = rows[0];

      let archivePlaylistId: string | null = null;
      if (settings.auto_archive_before_remove) {
        archivePlaylistId = await ensureArchivePlaylist(settings);
        await addItemsToPlaylist(archivePlaylistId, [uri]);
      }

      await removeFromLibrary([uri]);
      await sql`UPDATE liked_tracks SET active = FALSE, updated_at = NOW() WHERE uri = ${uri}`;
      await sql`
        INSERT INTO removal_log (
          uri, artist, track, album, reason, skip_rate, starts, avg_completion, archived_playlist_id
        ) VALUES (
          ${uri},
          ${track?.primary_artist || String(body.artist || "")},
          ${track?.name || String(body.track || "")},
          ${track?.album || String(body.album || "")},
          ${String(body.reason || "manual")},
          ${typeof body.skip_rate === "number" ? body.skip_rate : null},
          ${typeof body.starts === "number" ? body.starts : 0},
          ${typeof body.avg_completion === "number" ? body.avg_completion : null},
          ${archivePlaylistId}
        )
      `;
      return NextResponse.json({ ok: true, action: "unlike", uri, archivePlaylistId });
    }

    if (action === "block" || action === "unblock") {
      if (action === "block") {
        await sql`
          INSERT INTO blocked_tracks (uri, artist, track, reason)
          VALUES (${uri}, ${String(body.artist || "")}, ${String(body.track || "")}, ${String(body.reason || "user_blocked")})
          ON CONFLICT (uri) DO NOTHING
        `;
      } else {
        await sql`DELETE FROM blocked_tracks WHERE uri = ${uri}`;
      }
      return NextResponse.json({ ok: true, action, uri });
    }

    if (action === "like") {
      await saveToLibrary([uri]);
      await sql`DELETE FROM blocked_tracks WHERE uri = ${uri}`;
      await sql`
        INSERT INTO liked_tracks (
          uri, track_id, name, primary_artist, artists, album, album_image, duration_ms, added_at, active, updated_at
        ) VALUES (
          ${uri}, ${uri.split(":").pop() || ""}, ${String(body.track || "")},
          ${String(body.artist || "")}, ${String(body.artist || "")},
          ${String(body.album || "")}, ${body.album_image ? String(body.album_image) : null},
          ${typeof body.duration_ms === "number" ? body.duration_ms : 0},
          NOW(), TRUE, NOW()
        )
        ON CONFLICT (uri) DO UPDATE SET active = TRUE, updated_at = NOW()
      `;
      if (body.logAutoLike) {
        await sql`
          INSERT INTO auto_like_log (uri, artist, track, album, reason, completed_plays, skip_rate, avg_completion)
          VALUES (
            ${uri}, ${String(body.artist || "")}, ${String(body.track || "")}, ${String(body.album || "")},
            ${String(body.reason || "manual_queue")},
            ${typeof body.completed === "number" ? body.completed : 0},
            ${typeof body.skip_rate === "number" ? body.skip_rate : null},
            ${typeof body.avg_completion === "number" ? body.avg_completion : null}
          )
        `;
      }
      return NextResponse.json({ ok: true, action: "like", uri });
    }

    if (action === "restore") {
      await saveToLibrary([uri]);
      await sql`UPDATE liked_tracks SET active = TRUE, updated_at = NOW() WHERE uri = ${uri}`;
      if (typeof body.removalId === "number") {
        await sql`UPDATE removal_log SET restored_at = NOW() WHERE id = ${body.removalId}`;
      } else {
        await sql`UPDATE removal_log SET restored_at = NOW() WHERE uri = ${uri} AND restored_at IS NULL`;
      }
      return NextResponse.json({ ok: true, action: "restore", uri });
    }

    return NextResponse.json({ error: `Unsupported action: ${action}` }, { status: 400 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Track action failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
