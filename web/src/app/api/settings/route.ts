import { NextResponse } from "next/server";
import { ensureSchema, getSettings } from "@/lib/db";
import { getSession } from "@/lib/session";

export async function PATCH(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const cur = await getSettings();

    const autoRemoveEnabled =
      typeof body.auto_remove_enabled === "boolean"
        ? body.auto_remove_enabled
        : cur.auto_remove_enabled;
    const autoArchive =
      typeof body.auto_archive_before_remove === "boolean"
        ? body.auto_archive_before_remove
        : cur.auto_archive_before_remove;
    const minSkipRate =
      typeof body.min_skip_rate === "number"
        ? Math.max(0.1, Math.min(1, body.min_skip_rate))
        : cur.min_skip_rate;
    const minStarts =
      typeof body.min_starts === "number"
        ? Math.max(1, Math.min(50, Math.round(body.min_starts)))
        : cur.min_starts;
    const maxAvgCompletion =
      typeof body.max_avg_completion === "number"
        ? Math.max(0.05, Math.min(0.95, body.max_avg_completion))
        : cur.max_avg_completion;
    const staleDays =
      typeof body.stale_days === "number"
        ? Math.max(14, Math.min(730, Math.round(body.stale_days)))
        : cur.stale_days;
    const graceDays =
      typeof body.grace_days === "number"
        ? Math.max(0, Math.min(365, Math.round(body.grace_days)))
        : cur.grace_days;
    const ruleMode =
      body.rule_mode === "skip_only" || body.rule_mode === "skip_or_stale"
        ? body.rule_mode
        : cur.rule_mode;
    const archivePlaylistName =
      typeof body.archive_playlist_name === "string" && body.archive_playlist_name.trim()
        ? body.archive_playlist_name.trim().slice(0, 80)
        : cur.archive_playlist_name;
    const autoLikeEnabled =
      typeof body.auto_like_enabled === "boolean"
        ? body.auto_like_enabled
        : cur.auto_like_enabled;
    const autoLikeMinCompletes =
      typeof body.auto_like_min_completes === "number"
        ? Math.max(1, Math.min(25, Math.round(body.auto_like_min_completes)))
        : cur.auto_like_min_completes;
    const autoLikeMaxSkipRate =
      typeof body.auto_like_max_skip_rate === "number"
        ? Math.max(0, Math.min(0.8, body.auto_like_max_skip_rate))
        : cur.auto_like_max_skip_rate;
    const autoLikeMinCompletion =
      typeof body.auto_like_min_completion === "number"
        ? Math.max(0.4, Math.min(1, body.auto_like_min_completion))
        : cur.auto_like_min_completion;
    const excludedContextUris = Array.isArray(body.excluded_context_uris)
      ? body.excluded_context_uris.map((u: unknown) => String(u).trim()).filter(Boolean)
      : cur.excluded_context_uris || [];

    const sql = await ensureSchema();
    await sql`
      UPDATE app_settings
      SET auto_remove_enabled = ${autoRemoveEnabled},
          auto_archive_before_remove = ${autoArchive},
          min_skip_rate = ${minSkipRate},
          min_starts = ${minStarts},
          max_avg_completion = ${maxAvgCompletion},
          stale_days = ${staleDays},
          grace_days = ${graceDays},
          rule_mode = ${ruleMode},
          archive_playlist_name = ${archivePlaylistName},
          auto_like_enabled = ${autoLikeEnabled},
          auto_like_min_completes = ${autoLikeMinCompletes},
          auto_like_max_skip_rate = ${autoLikeMaxSkipRate},
          auto_like_min_completion = ${autoLikeMinCompletion},
          excluded_context_uris = ${JSON.stringify(excludedContextUris)}::jsonb
      WHERE id = 1
    `;

    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to save settings";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
