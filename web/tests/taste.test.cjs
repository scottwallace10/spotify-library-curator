const test = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const taste = load("lib/taste");
const rules = load("lib/rules");
const { analyzeAlgorithm } = load("lib/algorithm", { "./rules": rules, "./taste": taste });
const now = Date.parse("2026-12-15T12:00:00Z");
const playlist = "spotify:playlist:" + "p".repeat(22);
const album = "spotify:album:" + "a".repeat(22);
const song = n => ({ uri: "spotify:track:" + String(n).repeat(22), name: "Song " + n, primary_artist: "Artist " + n, album: "Record" });
const [one, two, three, four] = [1, 2, 3, 4].map(song);
const snapshot = {
  short_tracks: [one, two, three, four],
  short_artists: [one, two, three, four].map(s => ({ name: s.primary_artist })),
  medium_artists: [], long_artists: [{ name: four.primary_artist }],
};
const play = (s, context_uri = "", skipped = false) => ({
  uri: s.uri, artist: s.primary_artist, track: s.name, album: s.album,
  played_at: new Date(now).toISOString(), context_uri, context_type: context_uri ? "playlist" : "album",
  reason_end: skipped ? "fwdbtn" : "trackdone", duration_ms: 180000, ms_played: skipped ? 1000 : 180000, skipped, completion: skipped ? 0 : 1,
});
const decision = (uri, choice = "family") => ({ uri, decision: choice, expires_at: null, album_tracks: [] });
const analyze = (events, choices, at = now) =>
  analyzeAlgorithm(snapshot, 1, [], events, taste.tasteProfile(choices, at), at);

test("family playlist keeps mixed plays, ranks and raw history while excluding family-only evidence", () => {
  const events = [play(one, playlist, true), play(one, playlist, true), play(two, playlist), play(two)];
  const a = analyze(events, [decision(playlist)]);
  assert.equal(a.family_plays, 3);
  assert.equal(a.total_plays, 4);
  assert.equal(a.family_only_tracks, 1);
  assert.equal(a.short_term_total, 3);
  assert.equal(a.new_artists, 2);
  assert.deepEqual(a.review.map(t => t.rank), [2, 3, 4]);
  assert.equal(a.review[0].personal_plays, 1);
  assert.equal(a.review[0].family_plays, 1);
  assert.match(a.review[0].suggestion, /family playlist/);
  assert.match(a.review[1].suggestion, /album/);
  assert.deepEqual(a.rising_artists.map(a => a.name), [two.primary_artist, three.primary_artist]);
  assert.deepEqual(a.source_grades.map(g => g.starts), [1]);
  assert.equal(a.discovery.total_tracked, 1);
  assert.equal(a.stop_pushing.length, 0);
  assert.equal(analyze(events, []).review.length, 4);
  assert.equal(analyze(events, [decision(playlist)], now + 29 * 86400000).family_plays, 0);
});

test("accepted tracks align, rejection stays unaligned, reminders expire, family beats overlapping choices", () => {
  const choices = [decision(one.uri, "personal"), decision(two.uri, "not_mine"), decision(three.uri),
    { ...decision(four.uri, "snooze"), expires_at: new Date(now + 30 * 86400000).toISOString() }];
  const a = analyze([], choices);
  assert.equal(a.alignment, 33);
  assert.equal(a.review.length, 0);
  assert.deepEqual(analyze([], choices, now + 30 * 86400000).review.map(t => t.uri), [four.uri]);
  const familyAlbum = { ...decision(album), album_tracks: snapshot.short_tracks.map(t => t.uri) };
  const b = analyze([play(two), play(one, album)], [...choices, familyAlbum]);
  assert.equal(b.alignment, null);
  assert.equal(b.family_plays, 2);
  assert.equal(b.review.length, 0);
  assert.equal(taste.tasteProfile([familyAlbum]).isFamily(play(song(5))), false);
});

test("suggestions are advisory and leave the outliers in the queue", () => {
  const a = analyze([play(one), play(one), play(one), play(two, "", true), play(two, "", true)], []);
  assert.match(a.review[0].suggestion, /Three or more/);
  assert.match(a.review[1].suggestion, /skipped/);
  assert.equal(a.review.length, 4);
  assert.equal(a.alignment, 0);
});

test("shared rule evaluation omits family skips, family completes and rejected tracks, and protects family albums", async () => {
  const events = [...Array(4).fill(play(one, playlist, true)), play(one), play(two, playlist),
    ...Array(2).fill(play(two)), ...Array(3).fill(play(three)), play(four)];
  const decisions = [decision(playlist), decision(three.uri, "not_mine"), { ...decision(album), album_tracks: [four.uri] }];
  const sql = async (parts, ...params) => {
    const query = parts.join("?");
    if (query.includes("taste_decisions")) return decisions;
    if (query.includes("SELECT * FROM liked_tracks")) return [one, four].map(s => ({ ...s, active: true, added_at: "2020-01-01" }));
    if (query.includes("SELECT * FROM play_events")) return events;
    if (query.includes("FROM play_events")) {
      assert.deepEqual(JSON.parse(params[0]), [four.uri]);
      assert.deepEqual(JSON.parse(params[1]), [playlist, album]);
      return query.includes("MAX") ? [{ uri: four.uri, latest: "2021-01-01" }] : [{ days: 90 }];
    }
    return [];
  };
  const lib = load("lib/library", { "./db": { ensureSchema: async () => sql }, "./rules": rules, "./taste": taste, "./spotify": {} });
  const evaluate = () => lib.evaluateLibrary({ min_starts: 3, min_skip_rate: 0.5, max_avg_completion: 0.4,
    grace_days: 30, stale_days: 90, rule_mode: "skip_or_stale", auto_like_min_completes: 3,
    auto_like_max_skip_rate: 0.2, auto_like_min_completion: 0.8 });
  const a = await evaluate();
  assert.equal(a.events.length, events.length);
  assert.deepEqual(a.enriched.map(t => [t.starts, t.flagged, t.stale_review]), [[1, false, false], [0, false, false]]);
  assert.equal(a.candidates.some(c => c.qualified || c.uri === three.uri), false);
  events.push(play(two));
  decisions.splice(1, 1);
  assert.deepEqual((await evaluate()).candidates.filter(t => t.qualified).map(t => t.uri).sort(), [two.uri, three.uri]);
});

test("taste endpoint enforces owner session, validates actions and links, and undoes under the edit lock", async () => {
  let session = null, locked = false;
  const calls = [];
  const route = load("app/api/taste/route", {
    "@/lib/session": { getSession: async () => session }, "@/lib/taste": taste, "@/lib/spotify": {},
    "@/lib/edits": { withLibraryLock: async work => { locked = true; await work(); locked = false; } },
    "@/lib/taste-store": { saveTasteDecision: async (...args) => { assert.ok(locked); calls.push(args); } },
  });
  const post = async (uri, choice) => (await route.POST({ json: async () => ({ uri, choice }) })).status;
  assert.equal((await route.GET()).status, 401);
  assert.equal(await post(playlist, "family"), 401);
  session = { userId: "owner" };
  assert.equal(await post(playlist, "not_mine"), 400);
  assert.equal(await post(playlist, "family_album"), 400);
  assert.equal(await post("https://other.example/track/" + "a".repeat(22), "family"), 400);
  assert.equal(await post("spotify:track:short", "reset"), 400);
  assert.equal(await post("https://open.spotify.com/playlist/" + "p".repeat(22) + "?si=example", "family"), 200);
  assert.equal(await post(playlist, "reset"), 200);
  assert.deepEqual(calls, [[playlist, "family"], [playlist, "reset"]]);
});

test("album lookup saves only verified tracks, and undo works without Spotify access", async () => {
  const writes = [];
  const spotify = { spotifyFetch: async () => ({ album: { uri: album, name: "Title" } }),
    albumTracks: async () => [one.uri, two.uri] };
  const store = load("lib/taste-store", { "./taste": taste, "./spotify": spotify,
    "./db": { ensureSchema: async () => (parts, ...values) => writes.push([parts.join("?"), values]) } });
  await assert.rejects(store.saveTasteDecision(three.uri, "family_album"), /not on album/);
  await store.saveTasteDecision(one.uri, "family_album");
  spotify.spotifyFetch = async () => { throw new Error("offline"); };
  await store.saveTasteDecision(album, "reset");
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0][1].slice(0, 4), [album, "Title", "family", JSON.stringify([one.uri, two.uri])]);
  assert.match(writes[1][0], /DELETE FROM taste_decisions/);
  assert.deepEqual(writes[1][1], [album]);
});
