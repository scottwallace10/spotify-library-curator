import { NextResponse } from "next/server";
import { ensureSchema } from "@/lib/db";
import { getSession, isIngestAuthorized } from "@/lib/session";
import { captureAlgoSnapshot, fetchAllLikedSongs } from "@/lib/spotify";

export async function POST(request: Request) {
  const authed = (await getSession()) !== null || isIngestAuthorized(request);
  if (!authed) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const items = await fetchAllLikedSongs();
    const sql = await ensureSchema();

    const activeUris: string[] = [];
    const BATCH = 40;
    for (let i = 0; i < items.length; i += BATCH) {
      const slice = items.slice(i, i + BATCH);
      await Promise.all(
        slice.map((entry) => {
          const t = entry.track;
          if (!t?.uri) return Promise.resolve();
          activeUris.push(t.uri);
          const artists = (t.artists || []).map((a) => a.name).filter(Boolean);
          const primaryArtist = artists[0] || "";
          const releaseYear = t.album?.release_date
            ? Number.parseInt(t.album.release_date.slice(0, 4), 10) || null
            : null;
          const img = t.album?.images?.[t.album.images.length - 1]?.url || t.album?.images?.[0]?.url || null;

          return sql`
            INSERT INTO liked_tracks (
              uri, track_id, name, primary_artist, artists, album,
              album_image, release_year, duration_ms, added_at, active, updated_at
            ) VALUES (
              ${t.uri}, ${t.id || ""}, ${t.name || ""}, ${primaryArtist}, ${artists.join(", ")},
              ${t.album?.name || ""}, ${img}, ${releaseYear}, ${t.duration_ms || 0},
              ${entry.added_at || null}, TRUE, NOW()
            )
            ON CONFLICT (uri) DO UPDATE SET
              name = EXCLUDED.name,
              primary_artist = EXCLUDED.primary_artist,
              artists = EXCLUDED.artists,
              album = EXCLUDED.album,
              album_image = EXCLUDED.album_image,
              release_year = EXCLUDED.release_year,
              duration_ms = EXCLUDED.duration_ms,
              added_at = COALESCE(EXCLUDED.added_at, liked_tracks.added_at),
              active = TRUE,
              updated_at = NOW()
          `;
        })
      );
    }

    if (activeUris.length > 0) {
      await sql`
        UPDATE liked_tracks
        SET active = FALSE, updated_at = NOW()
        WHERE active = TRUE AND NOT (uri = ANY(${activeUris}))
      `;
    }

    await sql`UPDATE app_settings SET last_synced_at = NOW() WHERE id = 1`;
    await captureAlgoSnapshot();

    return NextResponse.json({ synced: activeUris.length, snapshotCaptured: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Sync failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
