import { useState } from "react";
import { Heart, Undo2 } from "lucide-react";
import type { AlgorithmAnalysis, ReviewTrack } from "@/lib/algorithm";
import type { TasteChoice, TasteDecision } from "@/lib/taste";

export type SavedChoice = Omit<TasteDecision, "album_tracks">;
export type TasteAction = TasteChoice | "reset" | "family_album";
interface Props {
  decisions: SavedChoice[];
  busy: boolean;
  choose: (uri: string, choice: TasteAction) => Promise<boolean>;
}

const button = "inline-flex items-center justify-center gap-1 rounded-md border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-emerald-500/60 hover:text-emerald-300 disabled:opacity-50";
const labels = {
  family: "Family Listening", personal: "Part of My Taste",
  not_mine: "Not My Taste", snooze: "Remind Me Later",
};
const help = "https://support.spotify.com/us/article/exclude-playlists-or-tracks-from-your-taste-profile/";
const spotifyLink = (uri: string) => "https://open.spotify.com/" + uri.split(":").slice(1).join("/");

function Decisions({ decisions, busy, choose }: Props) {
  return (
    <ul className="max-h-64 divide-y divide-zinc-800 overflow-y-auto text-xs">
      {decisions.map(d => (
        <li key={d.uri} className="flex items-center justify-between gap-2 py-2.5">
          <div className="min-w-0">
            <a className="block truncate font-medium hover:underline" target="_blank" rel="noreferrer" href={spotifyLink(d.uri)}>{d.label}</a>
            <span className="text-zinc-400 capitalize">{d.uri.split(":")[1]} · {labels[d.decision]}</span>
            {d.expires_at && <span className="text-zinc-400"> until {new Date(d.expires_at).toLocaleDateString()}</span>}
            {d.decision === "not_mine" && <p className="mt-1 text-zinc-400">
              Excluded from Auto-Like. To change Spotify recommendations, open the track menu and
              {" "}<a className="underline" href={help} target="_blank" rel="noreferrer">exclude it from your taste profile</a>.
            </p>}
          </div>
          <button className={button + " shrink-0"} disabled={busy} aria-label={`Undo ${d.label}`} onClick={() => void choose(d.uri, "reset")}><Undo2 size={13} /> Undo</button>
        </li>
      ))}
    </ul>
  );
}

export function FamilyRules(props: Props) {
  const [playlists, setPlaylists] = useState<{ uri: string; name: string }[]>();
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const family = props.decisions.filter(d => d.decision === "family");
  async function loadPlaylists() {
    setLoading(true);
    setError(false);
    try {
      const response = await fetch("/api/taste", { cache: "no-store" });
      if (!response.ok) throw new Error();
      setPlaylists((await response.json()).playlists);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
      <h2 className="text-sm font-semibold">Family Listening ({family.length})</h2>
      <p className="mt-1 text-xs leading-relaxed text-zinc-400">
        Curator keeps family plays in Live Activity and leaves them out of personal stats, Auto-Like and Auto-Remove.
        Playlists only affect plays from that playlist. Albums and tracks apply everywhere.
        {" "}<a href={help} target="_blank" rel="noreferrer" className="underline">Manage Spotify recommendations separately</a>.
      </p>
      <form className="my-3 flex flex-wrap gap-2" onSubmit={async e => {
        e.preventDefault();
        if (await props.choose(input, "family")) setInput("");
      }}>
        {playlists ? (
          <select aria-label="Choose a family playlist" className="max-w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-2 text-xs sm:max-w-60"
            value={playlists.some(p => p.uri === input) ? input : ""} onChange={e => setInput(e.target.value)}>
            <option value="">Choose a playlist</option>
            {playlists.map(p => <option key={p.uri} value={p.uri} disabled={family.some(d => d.uri === p.uri)}>{p.name}</option>)}
          </select>
        ) : <button type="button" className={button} disabled={loading} onClick={() => void loadPlaylists()}>{loading ? "Loading…" : "Browse playlists"}</button>}
        <input aria-label="Spotify playlist, album or track link" className="min-w-0 flex-auto rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs"
          placeholder="Paste a Spotify playlist, album or track link" value={input} onChange={e => setInput(e.target.value)} />
        <button className={button} disabled={props.busy || !input.trim()}>Mark as family</button>
      </form>
      {error && <p role="alert" className="text-xs text-amber-400">Couldn’t load playlists. Paste a link instead.</p>}
      <Decisions {...props} decisions={family} />
    </div>
  );
}

export function TasteReview({ analysis: a, like, ...props }: Props & { analysis: AlgorithmAnalysis; like: (t: ReviewTrack) => void }) {
  return (
    <div className="min-w-0 rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 lg:col-span-7">
      <h2 className="text-sm font-semibold">Taste Profile Outliers ({a.review.length})</h2>
      <p className="mt-1 text-xs leading-relaxed text-zinc-400">
        Review your four-week Top 50. {a.family_only_tracks} family-only tracks set aside.
        Only Like saves to Spotify. Family applies to every play of a track. Not My Taste blocks Auto-Like.
        Reminders return in 30 days.
      </p>
      {!!props.decisions.length && <details className="mt-3 rounded-lg bg-zinc-950/60 px-3 py-2 text-xs">
        <summary className="cursor-pointer text-emerald-300">Saved choices & undo ({props.decisions.length})</summary>
        <Decisions {...props} />
      </details>}
      {a.review.length === 0 ? (
        <p className="py-10 text-center text-xs text-zinc-400">{a.captured_at ? "No outliers left to review." : "Sync Liked Songs to capture your Top 50."}</p>
      ) : (
        <ul className="mt-2 max-h-[34rem] divide-y divide-zinc-800 overflow-y-auto pr-1 text-xs">
          {a.review.map(t => (
            <li key={t.uri} className="space-y-2 py-4">
              <div>
                <a className="font-semibold text-zinc-100 hover:underline" href={spotifyLink(t.uri)} target="_blank" rel="noreferrer">
                  <span className="mr-2 font-mono text-zinc-500">#{t.rank}</span>{t.name} · {t.primary_artist}
                </a>
                <div className="mt-1 text-zinc-400">{t.album} · {t.personal_plays} personal / {t.family_plays} family plays</div>
              </div>
              <p className="text-zinc-400">{t.reason}</p>
              {t.suggestion && <p className="text-amber-300">{t.suggestion}</p>}
              <div className="flex flex-wrap gap-1.5">
                <button className={button + " bg-emerald-500/10"} disabled={props.busy} onClick={() => like(t)}><Heart size={13} /> Like</button>
                {(["family", "personal", "not_mine", "snooze"] as const).map(choice =>
                  <button key={choice} className={button} disabled={props.busy} onClick={() => void props.choose(t.uri, choice)}>{labels[choice]}</button>
                )}
                <button className="px-1 py-1 text-zinc-400 underline hover:text-zinc-100" disabled={props.busy} onClick={() => {
                  if (window.confirm(`Mark all tracks on “${t.album}” as family listening everywhere?`)) void props.choose(t.uri, "family_album");
                }}>Mark album as family</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
