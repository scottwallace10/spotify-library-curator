import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { withLibraryLock } from "@/lib/edits";
import { listPlaylists } from "@/lib/spotify";
import { spotifyUri } from "@/lib/taste";
import { saveTasteDecision } from "@/lib/taste-store";

export async function GET() {
  if (!(await getSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json({ playlists: await listPlaylists() });
  } catch {
    return NextResponse.json({ error: "Could not load playlists. Paste a Spotify link instead." }, { status: 502 });
  }
}

export async function POST(request: Request) {
  if (!(await getSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json().catch(() => null);
  const uri = typeof body?.uri === "string" ? spotifyUri(body.uri) : null;
  const choice = body?.choice;
  if (!uri || !["family", "personal", "not_mine", "snooze", "family_album", "reset"].includes(choice)
      || (!uri.startsWith("spotify:track:") && choice !== "family" && choice !== "reset")) {
    return NextResponse.json({ error: "Check the Spotify link and selection." }, { status: 400 });
  }
  try {
    await withLibraryLock(() => saveTasteDecision(uri, choice));
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Could not save this choice. Check Spotify access and try again." }, { status: 502 });
  }
}
