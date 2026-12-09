import { NextResponse } from "next/server";
import { setOAuthCookie } from "@/lib/session";
import { buildAuthorizeUrl, generatePkcePair } from "@/lib/spotify";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const origin =
      process.env.APP_URL?.replace(/\/$/, "") ||
      `${url.protocol}//${url.host}`.replace("://localhost:", "://127.0.0.1:");
    const redirectUri = `${origin}/api/auth/callback`;

    const { verifier, challenge, state } = generatePkcePair();
    await setOAuthCookie({
      state,
      verifier,
      redirectUri,
      exp: Math.floor(Date.now() / 1000) + 600,
    });

    return NextResponse.redirect(buildAuthorizeUrl(redirectUri, state, challenge));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Auth initialization failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
