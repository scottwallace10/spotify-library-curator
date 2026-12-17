import { NextResponse } from "next/server";
import { withLibraryLock } from "@/lib/edits";
import { syncLibrary } from "@/lib/library";
import { getSession, isIngestAuthorized } from "@/lib/session";
import { captureAlgoSnapshot } from "@/lib/spotify";

export async function POST(request: Request) {
  if (!isIngestAuthorized(request) && !(await getSession())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const synced = await withLibraryLock(syncLibrary);
    const snapshotCaptured = await captureAlgoSnapshot().then(() => true, () => false);
    return NextResponse.json({ synced, snapshotCaptured });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Sync failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
