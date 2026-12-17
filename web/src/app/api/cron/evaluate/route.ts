import { NextResponse } from "next/server";
import { ensureSchema, getSettings } from "@/lib/db";
import { applyEdits, withLibraryLock } from "@/lib/edits";
import { evaluateLibrary, syncLibrary } from "@/lib/library";
import { getSession, isCronAuthorized } from "@/lib/session";
import { captureAlgoSnapshot } from "@/lib/spotify";

interface ManualRun {
  applyRemove?: boolean;
  applyLike?: boolean;
  uris?: string[];
}

async function runEvaluation(manual?: ManualRun) {
  return withLibraryLock(async () => {
    const sql = await ensureSchema();
    const settings = await getSettings();
    if (!settings.refresh_token) throw new Error("Spotify not connected yet");
    const applyRemove = manual ? manual.applyRemove === true : settings.auto_remove_enabled;
    const applyLike = manual ? manual.applyLike === true : settings.auto_like_enabled;
    if (applyRemove || applyLike) await syncLibrary();

    const { enriched, candidates } = await evaluateLibrary(settings);
    const flagged = enriched.filter(t => t.flagged);
    const qualified = candidates.filter(c => c.qualified);
    if (manual && (applyRemove || applyLike)) {
      const approved = new Set(manual.uris);
      const current = [...(applyRemove ? flagged : []), ...(applyLike ? qualified : [])];
      if (approved.size !== current.length || current.some(t => !approved.has(t.uri))) {
        return NextResponse.json({ error: "Queue changed. Refresh and review the tracks again." }, { status: 409 });
      }
    }

    const removal = applyRemove ? await applyEdits("unlike", flagged.map(t => ({
      uri: t.uri, artist: t.primary_artist, track: t.name, album: t.album, reason: t.flag_reason || "auto_rule",
      skip_rate: t.skip_rate, starts: t.starts, avg_completion: t.avg_completion,
    })), settings) : null;
    const likes = applyLike ? await applyEdits("auto_like", qualified, settings) : null;
    if (!manual) {
      const recent = await sql`SELECT id FROM algo_snapshots WHERE captured_at > NOW() - INTERVAL '6 days' LIMIT 1`;
      if (!recent.length) await captureAlgoSnapshot();
      await sql`UPDATE app_settings SET last_cron_at = NOW() WHERE id = 1`;
    }
    return NextResponse.json({
      auto_remove_enabled: settings.auto_remove_enabled,
      auto_like_enabled: settings.auto_like_enabled,
      flaggedCount: flagged.length, removed: removal?.count ?? 0,
      archivePlaylistId: removal?.archiveId ?? null,
      qualifiedLikeCount: qualified.length, liked: likes?.count ?? 0,
    });
  });
}

function failure(err: unknown) {
  return NextResponse.json({ error: err instanceof Error ? err.message : "Evaluation failed" }, { status: 500 });
}

export async function GET(request: Request) {
  if (!isCronAuthorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return runEvaluation().catch(failure);
}

export async function POST(request: Request) {
  if (!(await getSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  return runEvaluation(body).catch(failure);
}
