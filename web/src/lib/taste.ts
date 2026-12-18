import type { PlayEventRow } from "./db";

export type TasteChoice = "family" | "personal" | "not_mine" | "snooze";
export interface TasteDecision {
  uri: string;
  label: string;
  decision: TasteChoice;
  expires_at: string | null;
  album_tracks: string[];
}

export function spotifyUri(input: string): string | null {
  const value = input.trim();
  const parts = /^spotify:(track|playlist|album):([A-Za-z0-9]{22})$/.exec(value)
    || /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|playlist|album)\/([A-Za-z0-9]{22})\/?(?:[?#].*)?$/.exec(value);
  return parts ? `spotify:${parts[1]}:${parts[2]}` : null;
}

export function tasteProfile(decisions: TasteDecision[], now = Date.now()) {
  const familyContexts = new Set<string>();
  const familyTracks = new Set<string>();
  const choices = new Map<string, TasteChoice>();
  for (const row of decisions) {
    if (row.expires_at && new Date(row.expires_at).getTime() <= now) continue;
    if (row.uri.startsWith("spotify:playlist:")) {
      familyContexts.add(row.uri);
    } else if (row.uri.startsWith("spotify:album:")) {
      familyContexts.add(row.uri);
      for (const uri of row.album_tracks) familyTracks.add(uri);
    } else {
      choices.set(row.uri, row.decision);
      if (row.decision === "family") familyTracks.add(row.uri);
    }
  }
  const isFamily = (event: Pick<PlayEventRow, "uri" | "context_uri">) =>
    familyContexts.has(event.context_uri) || familyTracks.has(event.uri);
  return { choices, familyContexts, familyTracks, isFamily };
}

export type TasteProfile = ReturnType<typeof tasteProfile>;
