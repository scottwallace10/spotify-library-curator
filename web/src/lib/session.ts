import crypto from "crypto";
import { cookies } from "next/headers";

const SESSION_COOKIE = "slc_session";
const OAUTH_COOKIE = "slc_oauth";

function getSecret(): string {
  const secret = process.env.SESSION_SECRET || process.env.APP_SECRET;
  if (!secret) {
    throw new Error("SESSION_SECRET environment variable is not configured.");
  }
  return secret;
}

function signPayload(payloadB64: string): string {
  return crypto
    .createHmac("sha256", getSecret())
    .update(payloadB64)
    .digest("base64url");
}

function encodeSigned(obj: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  const sig = signPayload(payload);
  return `${payload}.${sig}`;
}

function decodeSigned<T>(token: string | undefined): T | null {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".", 2);
  if (!payload || !sig) return null;
  const expected = signPayload(payload);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as T;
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
  const value = encodeSigned({ userId, displayName, exp });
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
  const data = decodeSigned<SessionData>(store.get(SESSION_COOKIE)?.value);
  if (!data || data.exp < Math.floor(Date.now() / 1000)) return null;
  return data;
}

export interface OAuthStateCookie {
  state: string;
  verifier: string;
  redirectUri: string;
  exp: number;
}

export async function setOAuthCookie(data: OAuthStateCookie): Promise<void> {
  const store = await cookies();
  store.set(OAUTH_COOKIE, encodeSigned(data as unknown as Record<string, unknown>), {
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
  const data = decodeSigned<OAuthStateCookie>(raw);
  if (!data || data.exp < Math.floor(Date.now() / 1000)) return null;
  return data;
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
