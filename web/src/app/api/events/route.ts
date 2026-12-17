import { NextResponse } from "next/server";
import { ensureSchema } from "@/lib/db";
import { normalizeIncomingEvent, type NormalizedIncomingEvent } from "@/lib/rules";
import { getSession, isIngestAuthorized } from "@/lib/session";

export async function POST(request: Request) {
  const authed = isIngestAuthorized(request) || (await getSession()) !== null;
  if (!authed) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const contentType = request.headers.get("content-type") || "";
    let rawItems: Record<string, unknown>[] = [];

    if (contentType.includes("application/json")) {
      const body = await request.json();
      if (Array.isArray(body)) {
        rawItems = body;
      } else if (body && Array.isArray(body.events)) {
        rawItems = body.events;
      } else if (body && typeof body === "object") {
        rawItems = [body];
      }
    } else {
      const text = (await request.text()).trim();
      if (text.startsWith("[")) {
        rawItems = JSON.parse(text);
      } else {
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            rawItems.push(JSON.parse(trimmed));
          } catch {
            // skip malformed lines
          }
        }
      }
    }

    const normalized: NormalizedIncomingEvent[] = [];
    for (const item of rawItems) {
      const ev = normalizeIncomingEvent(item);
      if (ev) normalized.push(ev);
    }

    if (normalized.length === 0) {
      return NextResponse.json({ received: rawItems.length, inserted: 0 });
    }

    const sql = await ensureSchema();
    let inserted = 0;

    // Batch inserts cleanly (50 rows at a time via parameterized queries)
    const BATCH = 50;
    for (let i = 0; i < normalized.length; i += BATCH) {
      const slice = normalized.slice(i, i + BATCH);
      const results = await Promise.all(
        slice.map(
          (ev) => sql`
            INSERT INTO play_events (
              dedupe_key, uri, artist, track, album, duration_ms,
              ms_played, completion, skipped, reason_end, source,
              context_type, context_uri, played_at
            ) VALUES (
              ${ev.dedupe_key}, ${ev.uri}, ${ev.artist}, ${ev.track}, ${ev.album}, ${ev.duration_ms},
              ${ev.ms_played}, ${ev.completion}, ${ev.skipped}, ${ev.reason_end}, ${ev.source},
              ${ev.context_type}, ${ev.context_uri}, ${ev.played_at}
            )
            ON CONFLICT (dedupe_key) DO UPDATE
              SET source = EXCLUDED.source, context_type = EXCLUDED.context_type,
                  completion = EXCLUDED.completion
              WHERE EXCLUDED.source = 'spotify_export' AND play_events.duration_ms = 0
                AND play_events.source <> 'spotify_export'
            RETURNING (xmax = 0) AS inserted
          `
        )
      );
      for (const r of results) {
        if (r[0]?.inserted) inserted += 1;
      }
    }

    return NextResponse.json({
      received: rawItems.length,
      valid: normalized.length,
      inserted,
      duplicates_ignored: normalized.length - inserted,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to ingest events";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
