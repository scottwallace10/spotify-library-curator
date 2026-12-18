import { ensureSchema } from "./db";
import { albumTracks, spotifyFetch } from "./spotify";
import { spotifyUri, type TasteChoice } from "./taste";

export async function saveTasteDecision(uri: string, choice: TasteChoice | "family_album" | "reset") {
  const sql = await ensureSchema();
  if (choice === "reset") {
    await sql`DELETE FROM taste_decisions WHERE uri = ${uri}`;
    return;
  }
  const [, kind, id] = uri.split(":");
  let label: string;
  let members: string[] = [];
  if (kind === "playlist") {
    const playlist = await spotifyFetch<{ name: string }>(`/playlists/${id}`, { params: { fields: "name" } });
    label = playlist.name;
  } else if (kind === "album" || choice === "family_album") {
    const album = kind === "album"
      ? await spotifyFetch<{ name: string; uri: string }>(`/albums/${id}`)
      : (await spotifyFetch<{ album: { name: string; uri: string } }>(`/tracks/${id}`)).album;
    if (!album?.uri?.startsWith("spotify:album:") || !spotifyUri(album.uri)) throw new Error("Missing album");
    label = album.name;
    members = await albumTracks(album.uri.split(":")[2]);
    if (kind === "track" && !members.includes(uri)) throw new Error("Recording not on album");
    uri = album.uri;
  } else {
    const track = await spotifyFetch<{ name: string; artists: { name: string }[] }>(`/tracks/${id}`);
    label = [track.artists[0]?.name, track.name].filter(Boolean).join(" — ");
  }
  if (!label) throw new Error("Missing Spotify name");
  const decision = choice === "family_album" ? "family" : choice;
  await sql`
    INSERT INTO taste_decisions (uri, label, decision, album_tracks, expires_at)
    VALUES (${uri}, ${label}, ${decision}, ${JSON.stringify(members)}::jsonb,
      CASE WHEN ${decision} = 'snooze' THEN NOW() + INTERVAL '30 days' END)
    ON CONFLICT (uri) DO UPDATE SET label = EXCLUDED.label, decision = EXCLUDED.decision,
      album_tracks = EXCLUDED.album_tracks, expires_at = EXCLUDED.expires_at, updated_at = NOW()
  `;
}
