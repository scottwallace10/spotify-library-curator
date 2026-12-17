import { NextResponse } from "next/server";
import { ensureSchema } from "@/lib/db";
import { consumeOAuthCookie, setSessionCookie } from "@/lib/session";
import { exchangeCodeForTokens, spotifyFetch } from "@/lib/spotify";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const error = url.searchParams.get("error");
  if (error) {
    return NextResponse.redirect(new URL(`/?error=${encodeURIComponent(error)}`, url.origin));
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const oauth = await consumeOAuthCookie();

  if (!code || !state || !oauth || oauth.state !== state) {
    return NextResponse.redirect(new URL("/?error=invalid_oauth_state", url.origin));
  }

  try {
    const tokens = await exchangeCodeForTokens(code, oauth.verifier, oauth.redirectUri);
    const me = await spotifyFetch<{ id: string; display_name?: string }>("/me", {
      accessToken: tokens.access_token,
    });

    const allowedId = process.env.ALLOWED_SPOTIFY_USER_ID?.trim();
    if (!me.id?.trim() || (allowedId && me.id !== allowedId)) {
      return NextResponse.redirect(new URL("/?error=unauthorized_account", url.origin));
    }

    const expiresAt = Math.floor(Date.now() / 1000) + (tokens.expires_in || 3600);
    const sql = await ensureSchema();
    const updated = await sql`
      UPDATE app_settings
      SET spotify_user_id = ${me.id},
          display_name = ${me.display_name || me.id},
          access_token = ${tokens.access_token},
          refresh_token = ${tokens.refresh_token},
          token_expires_at = ${expiresAt},
          scopes = ${tokens.scope || ""}
      WHERE id = 1 AND (spotify_user_id IS NULL OR spotify_user_id = ${me.id})
      RETURNING id
    `;

    if (!updated.length) {
      return NextResponse.redirect(new URL("/?error=unauthorized_account", url.origin));
    }
    await setSessionCookie(me.id, me.display_name || me.id);
    return NextResponse.redirect(new URL("/", url.origin));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "oauth_failed";
    return NextResponse.redirect(new URL(`/?error=${encodeURIComponent(msg.slice(0, 140))}`, url.origin));
  }
}
