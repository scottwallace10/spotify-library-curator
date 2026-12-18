import crypto from "crypto";
import { ensureSchema, getSettings, type AppSettings } from "./db";

const AUTH_URL = "https://accounts.spotify.com/authorize";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const API_BASE = "https://api.spotify.com/v1";

export const SPOTIFY_SCOPES = [
  "user-read-private",
  "user-library-read",
  "user-library-modify",
  "playlist-read-private",
  "playlist-modify-private",
  "user-top-read",
  "user-read-recently-played",
  "user-read-currently-playing",
];

export function generatePkcePair(): { verifier: string; challenge: string; state: string } {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  return { verifier, challenge, state };
}

export function getSpotifyClientId(): string {
  const id = process.env.SPOTIFY_CLIENT_ID;
  if (!id) throw new Error("SPOTIFY_CLIENT_ID is not configured.");
  return id.trim();
}

export function buildAuthorizeUrl(redirectUri: string, state: string, challenge: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: getSpotifyClientId(),
    scope: SPOTIFY_SCOPES.join(" "),
    redirect_uri: redirectUri,
    state,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

export async function exchangeCodeForTokens(
  code: string,
  verifier: string,
  redirectUri: string
): Promise<{ access_token: string; refresh_token: string; expires_in: number; scope: string }> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: getSpotifyClientId(),
      code_verifier: verifier,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Spotify token exchange failed (${res.status}): ${text}`);
  }
  return res.json();
}

async function refreshAccessToken(refreshToken: string): Promise<{
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
}> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: getSpotifyClientId(),
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Spotify token refresh failed (${res.status}): ${text}`);
  }
  return res.json();
}

export async function getValidAccessToken(): Promise<string> {
  const settings = await getSettings();
  const allowed = process.env.ALLOWED_SPOTIFY_USER_ID?.trim();
  if (allowed && settings.spotify_user_id !== allowed) {
    throw new Error("Connected Spotify account does not match the configured owner.");
  }
  if (!settings.access_token || !settings.refresh_token) {
    throw new Error("Spotify account is not connected yet. Sign in with Spotify first.");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (settings.token_expires_at && settings.token_expires_at > nowSec + 90) {
    return settings.access_token;
  }

  const refreshed = await refreshAccessToken(settings.refresh_token);
  const newExpiresAt = nowSec + (refreshed.expires_in || 3600);
  const newRefresh = refreshed.refresh_token || settings.refresh_token;
  const sql = await ensureSchema();
  await sql`
    UPDATE app_settings
    SET access_token = ${refreshed.access_token},
        refresh_token = ${newRefresh},
        token_expires_at = ${newExpiresAt},
        scopes = COALESCE(${refreshed.scope ?? null}, scopes)
    WHERE id = 1
  `;
  return refreshed.access_token;
}

export async function spotifyFetch<T = unknown>(
  pathOrUrl: string,
  options: {
    method?: string;
    params?: Record<string, string | number | undefined>;
    body?: unknown;
    accessToken?: string;
  } = {}
): Promise<T> {
  let url = pathOrUrl.startsWith("http")
    ? pathOrUrl
    : `${API_BASE}/${pathOrUrl.replace(/^\//, "")}`;

  if (options.params) {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(options.params)) {
      if (v !== undefined) sp.set(k, String(v));
    }
    const qs = sp.toString();
    if (qs) url += (url.includes("?") ? "&" : "?") + qs;
  }

  const token = options.accessToken || (await getValidAccessToken());
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  let bodyStr: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyStr = JSON.stringify(options.body);
  }

  const res = await fetch(url, {
    method: options.method || "GET",
    headers,
    body: bodyStr,
  });

  if (res.status === 204) return null as T;
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Spotify API HTTP ${res.status} (${url}): ${errText.slice(0, 300)}`);
  }
  const text = await res.text();
  if (!text) return null as T;
  return JSON.parse(text) as T;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export interface SpotifySavedTrackItem {
  added_at: string;
  track: {
    id: string;
    uri: string;
    name: string;
    duration_ms: number;
    artists: Array<{ id: string; name: string }>;
    album: {
      name: string;
      release_date?: string;
      images?: Array<{ url: string; width?: number }>;
    };
  };
}

async function readAll<T>(path: string): Promise<T[]> {
  const all: T[] = [];
  const seen = new Set<string>();
  let next: string | null = path;
  let total: number | undefined;
  while (next) {
    if (seen.has(next)) throw new Error("Repeated Spotify page");
    seen.add(next);
    const page: { items: T[]; total: number; next: string | null } = await spotifyFetch(next);
    if (!Array.isArray(page?.items) || !Number.isInteger(page.total) ||
        (total !== undefined && page.total !== total) ||
        (page.next !== null && (!page.items.length || typeof page.next !== "string" ||
          !page.next.startsWith(API_BASE + "/")))) {
      throw new Error("Incomplete or changing Spotify collection. Retry sync.");
    }
    total = page.total;
    all.push(...page.items);
    next = page.next;
  }
  if (all.length !== total) throw new Error("Incomplete Spotify collection. Retry sync.");
  return all;
}

export async function fetchAllLikedSongs(): Promise<SpotifySavedTrackItem[]> {
  const items = await readAll<SpotifySavedTrackItem>("/me/tracks?limit=50");
  if (items.some(i => !i?.track?.uri) || new Set(items.map(i => i.track.uri)).size !== items.length) {
    throw new Error("Missing or duplicate track in Spotify snapshot. Retry sync.");
  }
  return items;
}

export async function listPlaylists() {
  const playlists = await readAll<{ uri: string; name: string }>("/me/playlists?limit=50");
  return playlists.filter(p => p?.uri && p.name).map(({ uri, name }) => ({ uri, name }));
}

export async function albumTracks(id: string): Promise<string[]> {
  const items = await readAll<{ uri: string }>(`/albums/${id}/tracks?limit=50`);
  if (!items.length || items.some(t => !t?.uri?.startsWith("spotify:track:"))) {
    throw new Error("Incomplete album track list");
  }
  return items.map(t => t.uri);
}

export async function archiveContents(id: string): Promise<Set<string>> {
  type Item = { uri: string };
  const items = await readAll<{ item?: Item; track?: Item }>(`/playlists/${id}/items?limit=50`);
  return new Set(items.map(row => (row.item || row.track)?.uri || ""));
}

export async function savedUris(uris: string[]): Promise<Set<string>> {
  const result = new Set<string>();
  for (const batch of chunk(uris, 40)) {
    const flags = await spotifyFetch<boolean[]>("/me/library/contains", {
      params: { uris: batch.join(",") },
    });
    if (!Array.isArray(flags) || flags.length !== batch.length || flags.some(v => typeof v !== "boolean")) {
      throw new Error("Incomplete Spotify membership check");
    }
    flags.forEach((saved, i) => { if (saved) result.add(batch[i]); });
  }
  return result;
}

/** 2026 Spotify Web API: DELETE /v1/me/library?uris=... (max 40 URIs/request) */
export async function removeFromLibrary(uris: string[]): Promise<number> {
  let count = 0;
  for (const batch of chunk(uris, 40)) {
    await spotifyFetch("/me/library", {
      method: "DELETE",
      params: { uris: batch.join(",") },
    });
    count += batch.length;
  }
  return count;
}

/** 2026 Spotify Web API: PUT /v1/me/library?uris=... (max 40 URIs/request) */
export async function saveToLibrary(uris: string[]): Promise<number> {
  let count = 0;
  for (const batch of chunk(uris, 40)) {
    await spotifyFetch("/me/library", {
      method: "PUT",
      params: { uris: batch.join(",") },
    });
    count += batch.length;
  }
  return count;
}

/** Ensure a private archive playlist exists and return its Spotify ID. */
export async function ensureArchivePlaylist(settings: AppSettings): Promise<string> {
  if (settings.archive_playlist_id) return settings.archive_playlist_id;
  const created = await spotifyFetch<{ id: string }>("/me/playlists", {
    method: "POST",
    body: {
      name: settings.archive_playlist_name || "Pruned Archive",
      description: "Tracks removed by Spotify Library Curator (safe archive for 1-click restore).",
      public: false,
    },
  });
  const sql = await ensureSchema();
  await sql`UPDATE app_settings SET archive_playlist_id = ${created.id} WHERE id = 1`;
  return created.id;
}

/** 2026 Spotify Web API: POST /v1/playlists/{id}/items (max 100 URIs/request) */
export async function addItemsToPlaylist(playlistId: string, uris: string[]): Promise<void> {
  for (const batch of chunk(uris, 100)) {
    await spotifyFetch(`/playlists/${playlistId}/items`, {
      method: "POST",
      body: { uris: batch },
    });
  }
}

export async function fetchTopTracks(
  timeRange: "short_term" | "medium_term" | "long_term"
): Promise<Array<{ uri: string; name: string; primary_artist: string; album: string; album_image: string | null }>> {
  const res = await spotifyFetch<{
    items: Array<{
      uri: string;
      name: string;
      artists?: Array<{ name: string }>;
      album?: { name?: string; images?: Array<{ url: string }> };
    }>;
  }>("/me/top/tracks", { params: { time_range: timeRange, limit: 50 } });
  return res.items.map((t) => ({
    uri: t.uri,
    name: t.name,
    primary_artist: t.artists?.[0]?.name || "",
    album: t.album?.name || "",
    album_image: t.album?.images?.[t.album.images.length - 1]?.url || t.album?.images?.[0]?.url || null,
  }));
}

export async function fetchTopArtists(
  timeRange: "short_term" | "medium_term" | "long_term"
): Promise<Array<{ id: string; uri: string; name: string; image: string | null }>> {
  const res = await spotifyFetch<{
    items: Array<{
      id: string;
      uri: string;
      name: string;
      images?: Array<{ url: string }>;
    }>;
  }>("/me/top/artists", { params: { time_range: timeRange, limit: 50 } });
  return res.items.map((a) => ({
    id: a.id,
    uri: a.uri,
    name: a.name,
    image: a.images?.[a.images.length - 1]?.url || a.images?.[0]?.url || null,
  }));
}

export async function captureAlgoSnapshot(): Promise<void> {
  const [
    shortTracks,
    mediumTracks,
    longTracks,
    shortArtists,
    mediumArtists,
    longArtists,
  ] = await Promise.all([
    fetchTopTracks("short_term"),
    fetchTopTracks("medium_term"),
    fetchTopTracks("long_term"),
    fetchTopArtists("short_term"),
    fetchTopArtists("medium_term"),
    fetchTopArtists("long_term"),
  ]);

  if (![shortTracks, mediumTracks, longTracks, shortArtists, mediumArtists, longArtists].some(a => a.length)) {
    throw new Error("Spotify returned no top items");
  }
  const sql = await ensureSchema();
  await sql`
    INSERT INTO algo_snapshots (
      short_tracks, medium_tracks, long_tracks,
      short_artists, medium_artists, long_artists
    ) VALUES (
      ${JSON.stringify(shortTracks)}::jsonb,
      ${JSON.stringify(mediumTracks)}::jsonb,
      ${JSON.stringify(longTracks)}::jsonb,
      ${JSON.stringify(shortArtists)}::jsonb,
      ${JSON.stringify(mediumArtists)}::jsonb,
      ${JSON.stringify(longArtists)}::jsonb
    )
  `;
}
