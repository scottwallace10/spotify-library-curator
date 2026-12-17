import { NextResponse } from "next/server";
import { ensureSchema, getSettings, type LikedTrackRow } from "@/lib/db";
import { getSession } from "@/lib/session";
import { applyEdits, withLibraryLock } from "@/lib/edits";

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const action = String(body.action || "");
    const uri = String(body.uri || "").trim();
    if (!/^spotify:track:[A-Za-z0-9]+$/.test(uri)) {
      return NextResponse.json({ error: "Track URI is required" }, { status: 400 });
    }

    const sql = await ensureSchema();

    return await withLibraryLock(async () => {
      if (action === "pin" || action === "unpin") {
        await sql`
          UPDATE liked_tracks SET pinned = ${action === "pin"}, updated_at = NOW()
          WHERE uri = ${uri}
        `;
        return NextResponse.json({ ok: true, action, uri });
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

      if (action === "like" || action === "restore" || action === "unlike") {
        const settings = await getSettings();
        const [track] = await sql`SELECT * FROM liked_tracks WHERE uri = ${uri}` as LikedTrackRow[];
        if (action === "restore") {
          const rows = await sql`SELECT id FROM removal_log WHERE uri = ${uri}
            AND id = ${body.removalId} AND restored_at IS NULL`;
          if (!rows.length) return NextResponse.json({ error: "Removal already resolved" }, { status: 409 });
        }
        const result = await applyEdits(action === "like" && body.logAutoLike ? "auto_like" : action, [{
          uri, artist: track?.primary_artist || String(body.artist || ""),
          track: track?.name || String(body.track || ""), album: track?.album || String(body.album || ""),
          reason: String(body.reason || "manual"), duration_ms: Number(body.duration_ms || 0),
          completed: Number(body.completed || 0), starts: Number(body.starts || 0),
          skip_rate: typeof body.skip_rate === "number" ? body.skip_rate : null,
          avg_completion: typeof body.avg_completion === "number" ? body.avg_completion : null,
        }], settings);
        if (!result.count) {
          return NextResponse.json({ error: "Spotify membership changed. Sync and review again." }, { status: 409 });
        }
        return NextResponse.json({ ok: true, action, uri, archivePlaylistId: result.archiveId });
      }

      return NextResponse.json({ error: `Unsupported action: ${action}` }, { status: 400 });
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Track action failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
