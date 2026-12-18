const test = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const rules = load("lib/rules");
const { analyzeAlgorithm } = load("lib/algorithm", { "./rules": rules, "./taste": load("lib/taste") });
const settings = {
  min_starts: 4, min_skip_rate: 0.6, max_avg_completion: 0.4, grace_days: 30, stale_days: 180,
  rule_mode: "skip_or_stale", auto_like_min_completes: 3, auto_like_max_skip_rate: 0.25,
  auto_like_min_completion: 0.8, auto_archive_before_remove: true,
};
const track = {
  uri: "spotify:track:studio", primary_artist: "Band", name: "Song",
  active: true, pinned: false, added_at: "2024-01-01", duration_ms: 180000,
};
const now = new Date("2026-12-01");
function play(extra = {}) {
  return rules.normalizeIncomingEvent({
    uri: track.uri, artist: "Band", track: "Song", ts: "2026-11-20T00:00:00Z",
    ms_played: 180000, duration_ms: 180000, ...extra,
  });
}
const stats = (events, history, t = track) => rules.enrichTracksWithStats([t], events, settings, now, history)[0];

test("pre-login, expired, missing identity and wrong-owner cookies are rejected", async t => {
  const jar = new Map();
  const cookies = async () => ({
    get: key => ({ value: jar.get(key) }),
    set: (key, value) => jar.set(key, value), delete: key => jar.delete(key),
  });
  const auth = load("lib/session", {
    "next/headers": { cookies }, "./db": { getSettings: async () => ({ spotify_user_id: "owner" }) },
  });
  process.env.SESSION_SECRET = "test-fixture";
  process.env.ALLOWED_SPOTIFY_USER_ID = "";
  await auth.setOAuthCookie({ state: "state", verifier: "v", redirectUri: "test", exp: 4e9 });
  jar.set("slc_session", jar.get("slc_oauth"));
  assert.equal(await auth.getSession(), null);
  assert.equal((await auth.consumeOAuthCookie()).state, "state");
  for (const id of ["", "other", undefined]) {
    await auth.setSessionCookie(id, "test");
    assert.equal(await auth.getSession(), null);
  }
  await auth.setSessionCookie("owner", "test");
  assert.equal((await auth.getSession()).userId, "owner");
  process.env.ALLOWED_SPOTIFY_USER_ID = "another";
  assert.equal(await auth.getSession(), null);
  delete process.env.ALLOWED_SPOTIFY_USER_ID;
  const future = Date.now() + 31 * 86400000;
  t.mock.method(Date, "now", () => future);
  assert.equal(await auth.getSession(), null);
});

test("staleness needs continuous coverage and an old exact play independently of display limits", () => {
  const old = new Map([[track.uri, "2024-01-01"]]);
  assert.equal(stats([]).flagged, false);
  assert.equal(stats([]).stale_review, true);
  assert.equal(stats([], { covered: true, latest: new Map() }).flagged, false);
  assert.equal(stats([], { covered: false, latest: old }).flagged, false);
  assert.equal(stats([], { covered: true, latest: old }).flagged, true);
  assert.equal(stats([], { covered: true, latest: new Map([[track.uri, "2026-11-01"]]) }).flagged, false);
});

test("skips cannot transfer between editions or override pins or grace", () => {
  const skips = Array(4).fill(play({ skipped: true, ms_played: 150000, reason_end: "fwdbtn" }));
  assert.equal(stats(skips).flagged, true);
  assert.equal(stats(skips).completed, 0);
  assert.equal(stats(skips, null, { ...track, pinned: true }).flagged, false);
  assert.equal(stats(skips, null, { ...track, added_at: "2026-11-30" }).flagged, false);
  assert.equal(stats(skips.map(e => ({ ...e, uri: "spotify:track:other", track: "Song (Live)" }))).flagged, false);
  assert.equal(stats(skips.map(e => ({ ...e, uri: "" }))).starts, 0);
});

test("auto-like requires a single eligible URI and respects historical exclusions", () => {
  const events = Array(3).fill(play());
  const get = (events, blocked = [], removed = []) =>
    rules.findAutoLikeCandidates([], events, settings, new Set(blocked), new Set(removed)).filter(c => c.qualified);
  assert.equal(get(events).length, 1);
  assert.equal(get(events, [track.uri]).length, 0);
  assert.equal(get(events, [], [track.uri]).length, 0);
  assert.equal(get([play(), play(), play({ uri: "spotify:track:other" })]).length, 0);
});

test("CLI and dashboard exports agree and unknown duration does not lower grades", () => {
  const fromCli = play({ source: "spotify_export", reason_end: "trackdone", duration_ms: 0 });
  const raw = rules.normalizeIncomingEvent({
    spotify_track_uri: track.uri, master_metadata_album_artist_name: "Band",
    master_metadata_track_name: "Song", ms_played: 180000, ts: fromCli.played_at, reason_end: "trackdone",
  });
  assert.deepEqual(fromCli, raw);
  assert.equal(raw.completion, null);
  const [grade] = analyzeAlgorithm(null, 0, [], [raw]).source_grades;
  assert.equal(grade.grade, null);
  assert.equal(grade.avg_completion, null);
});

test("incomplete snapshots cannot replace membership or a good algorithm snapshot", async t => {
  const spotify = load("lib/spotify", { "./db": {
    getSettings: async () => ({ access_token: "test", refresh_token: "test", token_expires_at: 4e9 }),
    ensureSchema: async () => assert.fail("unexpected snapshot write"),
  } });
  const fetch = t.mock.method(global, "fetch", async () => Response.json({ items: [], total: 1, next: null }));
  await assert.rejects(spotify.fetchAllLikedSongs(), /Incomplete/);
  fetch.mock.mockImplementation(async () => Response.json({ items: [], total: 0, next: null }));
  assert.deepEqual(await spotify.fetchAllLikedSongs(), []);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 429 }));
  await assert.rejects(spotify.captureAlgoSnapshot(), /429/);
});

test("interrupted edits checkpoint confirmed chunks and reconcile before retry", async () => {
  const items = Array.from({ length: 41 }, (_, i) => ({ uri: "spotify:track:x" + i }));
  const saved = new Set(items.map(t => t.uri));
  const archive = new Set();
  let pending, logged = 0, failDatabase = false;
  const sql = (parts, ...values) => {
    const q = parts.join("?");
    if (q.includes("RETURNING id")) return [{ id: 1 }];
    if (q.includes("SELECT payload")) return pending ? [{ payload: pending }] : [];
    if (q.includes("INSERT INTO pending_edit")) pending = JSON.parse(values[0]);
    return q;
  };
  sql.transaction = async statements => {
    if (failDatabase) throw Error("db offline");
    assert.ok(statements.at(-1).includes("DELETE FROM pending_edit"));
    logged += statements.filter(s => s.includes("INSERT INTO removal_log")).length;
    pending = undefined;
  };
  const { withLibraryLock, applyEdits } = load("lib/edits", {
    "./db": { ensureSchema: async () => sql },
    "./spotify": {
      savedUris: async () => saved, ensureArchivePlaylist: async () => "playlist",
      archiveContents: async () => new Set(archive),
      addItemsToPlaylist: async (_, uris) => uris.forEach(u => {
        assert.ok(!archive.has(u)); archive.add(u);
      }),
      removeFromLibrary: async uris => {
        assert.deepEqual(uris, pending.items.map(t => t.uri));
        if (uris.length === 1 && !failDatabase) throw Error("rate limited");
        uris.forEach(u => saved.delete(u));
      },
    },
  });
  const run = () => withLibraryLock(() => applyEdits("unlike", items, settings));
  await assert.rejects(run(), /rate limited/);
  assert.equal(logged, 40);
  assert.equal(saved.size, 1);
  // Simulate a lost database commit on the remaining Spotify write.
  await withLibraryLock(async () => {});
  failDatabase = true;
  await assert.rejects(run(), /db offline/);
  assert.equal(saved.size, 0);
  failDatabase = false;
  assert.equal((await run()).count, 0);
  assert.equal(logged, 41);
  assert.equal(archive.size, 41);
  assert.equal(pending, undefined);
});
