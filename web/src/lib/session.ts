import crypto from "crypto";
import { cookies } from "next/headers";
import { getSettings } from "./db";

const SESSION_COOKIE = "slc_session";
const OAUTH_COOKIE = "slc_oauth";

function getSecret(): string {
  const secret = process.env.SESSION_SECRET || process.env.APP_SECRET;
  if (!secret) {
    throw new Error("SESSION_SECRET environment variable is not configured.");
  }
  return secret;
}

type Purpose = "session" | "oauth";

function signPayload(purpose: Purpose, payloadB64: string): string {
  return crypto
    .createHmac("sha256", getSecret())
    .update(`slc-v2:${purpose}:${payloadB64}`)
    .digest("base64url");
}

function encodeSigned(purpose: Purpose, obj: object): string {
  const payload = Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  const sig = signPayload(purpose, payload);
  return `${payload}.${sig}`;
}

function decodeSigned(purpose: Purpose, token: string | undefined): Record<string, unknown> | null {
  if (!token || token.split(".").length !== 2) return null;
  const [payload, sig] = token.split(".", 2);
  if (!payload || !sig) return null;
  const expected = signPayload(purpose, payload);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!Number.isSafeInteger(data?.exp) || data.exp <= Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

export interface SessionData {
  userId: string;
  displayName: string;
  exp: number;
}

export async function setSessionCookie(userId: string, displayName: string): Promise<void> {
  const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30; // 30 days
  const value = encodeSigned("session", { userId, displayName, exp });
  const store = await cookies();
  store.set(SESSION_COOKIE, value, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
}

export async function getSession(): Promise<SessionData | null> {
  if (!process.env.SESSION_SECRET && !process.env.APP_SECRET) {
    return null;
  }
  const store = await cookies();
  const data = decodeSigned("session", store.get(SESSION_COOKIE)?.value);
  if (!data || typeof data.userId !== "string" || !data.userId.trim() ||
      typeof data.displayName !== "string") return null;
  const allowed = process.env.ALLOWED_SPOTIFY_USER_ID?.trim();
  if (allowed && data.userId !== allowed) return null;
  const owner = (await getSettings()).spotify_user_id;
  if (owner !== data.userId) return null;
  return { userId: owner, displayName: data.displayName, exp: Number(data.exp) };
}

export interface OAuthStateCookie {
  state: string;
  verifier: string;
  redirectUri: string;
  exp: number;
}

export async function setOAuthCookie(data: OAuthStateCookie): Promise<void> {
  const store = await cookies();
  store.set(OAUTH_COOKIE, encodeSigned("oauth", data), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 600,
  });
}

export async function consumeOAuthCookie(): Promise<OAuthStateCookie | null> {
  const store = await cookies();
  const raw = store.get(OAUTH_COOKIE)?.value;
  store.delete(OAUTH_COOKIE);
  const data = decodeSigned("oauth", raw);
  if (!data || typeof data.state !== "string" || !data.state ||
      typeof data.verifier !== "string" || !data.verifier ||
      typeof data.redirectUri !== "string" || !data.redirectUri) return null;
  return { state: data.state, verifier: data.verifier, redirectUri: data.redirectUri, exp: Number(data.exp) };
}

function timingSafeBearerMatch(authHeader: string | null, expectedSecret: string | undefined): boolean {
  if (!authHeader || !expectedSecret) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = Buffer.from(match[1].trim());
  const expected = Buffer.from(expectedSecret.trim());
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

export function isIngestAuthorized(request: Request): boolean {
  return timingSafeBearerMatch(request.headers.get("authorization"), process.env.INGEST_TOKEN);
}

export function isCronAuthorized(request: Request): boolean {
  return timingSafeBearerMatch(request.headers.get("authorization"), process.env.CRON_SECRET);
}
