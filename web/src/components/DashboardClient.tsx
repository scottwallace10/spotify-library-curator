"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  Ban,
  Brain,
  CheckCircle2,
  Clock,
  Disc3,
  Filter,
  Heart,
  LogOut,
  Pin,
  PinOff,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  Sliders,
  Sparkles,
  Trash2,
  TrendingDown,
  TrendingUp,
  Upload,
} from "lucide-react";
import type { AlgorithmAnalysis } from "@/lib/algorithm";
import type { AutoLikeCandidate } from "@/lib/rules";
import { BrandLogo } from "@/components/BrandLogo";

interface PublicSettings {
  archive_playlist_id: string | null;
  archive_playlist_name: string;
  auto_remove_enabled: boolean;
  auto_archive_before_remove: boolean;
  min_skip_rate: number;
  min_starts: number;
  max_avg_completion: number;
  stale_days: number;
  grace_days: number;
  rule_mode: "skip_only" | "skip_or_stale";
  auto_like_enabled: boolean;
  auto_like_min_completes: number;
  auto_like_max_skip_rate: number;
  auto_like_min_completion: number;
  excluded_context_uris: string[];
  last_synced_at: string | null;
  last_cron_at: string | null;
  last_edit_at: string | null;
}

interface AutoLikeLogItem {
  id: number;
  uri: string;
  artist: string;
  track: string;
  album: string;
  reason: string;
  completed_plays: number;
  skip_rate: number | null;
  avg_completion: number | null;
  liked_at: string;
  reverted_at: string | null;
}

interface TrackItem {
  uri: string;
  track_id: string;
  name: string;
  primary_artist: string;
  artists: string;
  album: string;
  album_image: string | null;
  release_year: number | null;
  duration_ms: number;
  added_at: string | null;
  pinned: boolean;
  starts: number;
  plays: number;
  completed: number;
  skips: number;
  skip_rate: number | null;
  avg_listen_s: number;
  avg_completion: number | null;
  total_minutes: number;
  last_played: string | null;
  flagged: boolean;
  stale_review: boolean;
  flag_reason: string | null;
}

interface PlayEvent {
  id: number;
  uri: string;
  artist: string;
  track: string;
  album: string;
  duration_ms: number;
  ms_played: number;
  completion: number | null;
  skipped: boolean;
  reason_end: string;
  source: string;
  context_type: string;
  played_at: string;
}

interface RemovalRow {
  id: number;
  uri: string;
  artist: string;
  track: string;
  album: string;
  reason: string;
  skip_rate: number | null;
  starts: number;
  avg_completion: number | null;
  archived_playlist_id: string | null;
  removed_at: string;
  restored_at: string | null;
}

interface DashboardPayload {
  authenticated: boolean;
  user: { id: string; displayName: string };
  settings: PublicSettings;
  kpis: {
    activeLiked: number;
    totalEvents: number;
    overallSkipRate: number | null;
    flaggedCount: number;
    qualifiedAutoLikes: number;
    removedCount: number;
    pinnedCount: number;
  };
  tracks: TrackItem[];
  recentEvents: PlayEvent[];
  removals: RemovalRow[];
  autoLikeCandidates: AutoLikeCandidate[];
  autoLikeLog: AutoLikeLogItem[];
  algorithm: AlgorithmAnalysis;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "2-digit" });
}

function fmtDateTime(iso: string | null): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

export function DashboardClient({
  initialAuthenticated,
  authError,
  missingEnv,
}: {
  initialAuthenticated: boolean;
  authError: string | null;
  missingEnv: string[];
}) {
  const [authed, setAuthed] = useState(initialAuthenticated);
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(initialAuthenticated);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [tab, setTab] = useState<"library" | "algorithm" | "rules" | "activity" | "archive">("library");
  const [search, setSearch] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "flagged" | "high_skip" | "never_played" | "pinned">("all");
  const [sortBy, setSortBy] = useState<"skip_rate" | "starts" | "completion" | "added_at" | "artist">("skip_rate");
  const [draftSettings, setDraftSettings] = useState<PublicSettings | null>(null);
  const [removalLimit, setRemovalLimit] = useState(100);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const showToast = useCallback((kind: "ok" | "err", text: string) => {
    setToast({ kind, text });
    setTimeout(() => setToast(null), 4500);
  }, []);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/dashboard", { cache: "no-store" });
      if (res.status === 401) {
        setAuthed(false);
        setData(null);
        return;
      }
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to load dashboard");
      setData(json);
      setDraftSettings(json.settings);
      setAuthed(true);
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : "Load error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (initialAuthenticated) {
      void loadDashboard();
    }
  }, [initialAuthenticated, loadDashboard]);

  const handleSync = async () => {
    setBusy("sync");
    try {
      const res = await fetch("/api/sync", { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Sync failed");
      showToast(json.snapshotCaptured ? "ok" : "err", json.snapshotCaptured
        ? `Synced ${json.synced} Liked Songs from Spotify.`
        : `Synced ${json.synced} songs. Top items unavailable. Previous snapshot kept.`);
      await loadDashboard();
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : "Sync failed");
    } finally {
      setBusy(null);
    }
  };

  const handleUploadHistory = async (file: File) => {
    setBusy("upload");
    try {
      const text = await file.text();
      const res = await fetch("/api/events", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: text,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Import failed");
      showToast(
        "ok",
        `Imported ${json.inserted} new play events (${json.duplicates_ignored || 0} duplicates skipped).`
      );
      await loadDashboard();
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : "Import failed");
    } finally {
      setBusy(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleTrackAction = async (
    action: "pin" | "unpin" | "unlike" | "restore" | "like" | "block" | "unblock",
    payload: {
      uri: string;
      artist?: string;
      track?: string;
      album?: string;
      album_image?: string | null;
      duration_ms?: number;
      reason?: string;
      skip_rate?: number | null;
      starts?: number;
      completed?: number;
      avg_completion?: number | null;
      removalId?: number;
      logAutoLike?: boolean;
    }
  ) => {
    setBusy(`${action}:${payload.uri}`);
    try {
      const res = await fetch("/api/tracks/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...payload }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Action failed");
      const labels: Record<string, string> = {
        pin: "Pinned (protected from auto-removal).",
        unpin: "Unpinned track.",
        unlike: json.archivePlaylistId ? "Removed and saved in your archive." : "Removed without archiving.",
        restore: "Restored to your Spotify Liked Songs!",
        like: "Added to your Spotify Liked Songs!",
        block: "Blocked from Auto-Like.",
        unblock: "Unblocked track.",
      };
      showToast("ok", labels[action]);
      await loadDashboard();
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(null);
    }
  };

  const handleSaveSettings = async () => {
    if (!draftSettings) return;
    setBusy("settings");
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draftSettings),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to save rules");
      showToast("ok", "Saved auto-removal rules.");
      await loadDashboard();
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : "Failed to save");
    } finally {
      setBusy(null);
    }
  };

  const handleRunRulesNow = async () => {
    if (!data) return;
    const count = data.kpis.flaggedCount;
    if (count === 0) {
      showToast("ok", "No tracks currently match your removal rules.");
      return;
    }
    if (
      !window.confirm(
        `Remove ${count} flagged track(s) from Spotify Liked Songs now?` +
          (data.settings.auto_archive_before_remove
            ? ` Copies will be saved to your private "${data.settings.archive_playlist_name}" playlist first.`
            : "")
      )
    ) {
      return;
    }
    setBusy("evaluate");
    try {
      const res = await fetch("/api/cron/evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ applyRemove: true, uris: data.tracks.filter(t => t.flagged).map(t => t.uri) }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Rule run failed");
      showToast("ok", `Removed ${json.removed} flagged track(s) from Spotify.`);
      await loadDashboard();
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : "Rule run failed");
    } finally {
      setBusy(null);
    }
  };

  const handleRunAutoLikeNow = async () => {
    if (!data) return;
    const count = data.kpis.qualifiedAutoLikes;
    if (count === 0) {
      showToast("ok", "No unliked tracks currently meet your Auto-Like rules.");
      return;
    }
    if (!window.confirm(`Add ${count} qualified track(s) to your Spotify Liked Songs now?`)) {
      return;
    }
    setBusy("evaluate_like");
    try {
      const res = await fetch("/api/cron/evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ applyLike: true, uris: data.autoLikeCandidates.filter(t => t.qualified).map(t => t.uri) }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Auto-like run failed");
      showToast("ok", `Added ${json.liked} track(s) to your Spotify Liked Songs!`);
      await loadDashboard();
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : "Auto-like run failed");
    } finally {
      setBusy(null);
    }
  };

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    setAuthed(false);
    setData(null);
  };

  const filteredTracks = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.tracks
      .filter((t) => {
        if (filterMode === "flagged" && !t.flagged) return false;
        if (filterMode === "high_skip" && (t.skip_rate === null || t.skip_rate < 0.5)) return false;
        if (filterMode === "never_played" && t.starts > 0) return false;
        if (filterMode === "pinned" && !t.pinned) return false;
        if (q) {
          const hay = `${t.name} ${t.artists} ${t.album}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "skip_rate") {
          return (b.skip_rate ?? -1) - (a.skip_rate ?? -1) || b.skips - a.skips;
        }
        if (sortBy === "starts") return b.starts - a.starts || b.plays - a.plays;
        if (sortBy === "completion") {
          return (a.avg_completion ?? 2) - (b.avg_completion ?? 2);
        }
        if (sortBy === "artist") {
          return a.primary_artist.localeCompare(b.primary_artist) || a.name.localeCompare(b.name);
        }
        return (b.added_at || "").localeCompare(a.added_at || "");
      });
  }, [data, search, filterMode, sortBy]);

  const flaggedTracks = useMemo(
    () => (data ? data.tracks.filter((t) => t.flagged) : []),
    [data]
  );

  // ------------------------------------------------------------------
  // Sign-in / setup view
  // ------------------------------------------------------------------
  if (!authed) {
    return (
      <main className="mx-auto flex min-h-screen max-w-lg flex-col items-center justify-center px-6 py-16">
        <div className="w-full rounded-2xl border border-zinc-800 bg-zinc-900/70 p-8 shadow-2xl">
          <div className="mb-6 flex items-center gap-3">
            <BrandLogo className="h-11 w-11" />
            <div>
              <h1 className="text-xl font-semibold tracking-tight">Spotify Library Curator</h1>
              <p className="text-sm text-zinc-400">Live skip tracking & smart auto-pruning</p>
            </div>
          </div>

          {missingEnv.length > 0 && (
            <div className="mb-5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
              <p className="font-medium">Missing environment variables:</p>
              <p className="mt-1 font-mono text-xs text-amber-300">{missingEnv.join(", ")}</p>
              <p className="mt-2 text-xs text-amber-200/80">
                Add these in Vercel Project Settings → Environment Variables (or <code>.env.local</code>).
              </p>
            </div>
          )}

          {authError && (
            <div className="mb-5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">
              Sign-in error: <span className="font-mono text-xs">{authError}</span>
            </div>
          )}

          <ul className="mb-6 space-y-2.5 text-sm text-zinc-300">
            <li className="flex items-center gap-2.5">
              <Activity className="h-4 w-4 text-emerald-400" />
              Tracks skips, average listen time, and % completed per song
            </li>
            <li className="flex items-center gap-2.5">
              <Sliders className="h-4 w-4 text-emerald-400" />
              Configurable thresholds with daily Vercel Cron auto-removal
            </li>
            <li className="flex items-center gap-2.5">
              <Archive className="h-4 w-4 text-emerald-400" />
              Saves pruned songs to a private Archive playlist with 1-click restore
            </li>
          </ul>

          <a
            href="/api/auth/login"
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400"
          >
            Connect with Spotify
          </a>
        </div>
      </main>
    );
  }

  // ------------------------------------------------------------------
  // Authenticated dashboard
  // ------------------------------------------------------------------
  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
      {toast && (
        <div
          className={`fixed right-5 bottom-5 z-50 rounded-xl border px-4 py-3 text-sm shadow-xl ${
            toast.kind === "ok"
              ? "border-emerald-500/30 bg-zinc-900 text-emerald-300"
              : "border-rose-500/40 bg-zinc-900 text-rose-300"
          }`}
        >
          {toast.text}
        </div>
      )}

      {/* Header */}
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800/80 pb-5">
        <div className="flex items-center gap-3">
          <BrandLogo className="h-10 w-10" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight">Spotify Library Curator</h1>
              {data && (
                <>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                      data.settings.auto_remove_enabled
                        ? "bg-rose-500/15 text-rose-300"
                        : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    Auto-Remove {data.settings.auto_remove_enabled ? "ON" : "OFF"}
                  </span>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                      data.settings.auto_like_enabled
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    Auto-Like {data.settings.auto_like_enabled ? "ON" : "OFF"}
                  </span>
                </>
              )}
            </div>
            <p className="text-xs text-zinc-400">
              {data ? `${data.user.displayName} · Last sync ${fmtDate(data.settings.last_synced_at)}` : "Loading..."}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.jsonl"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleUploadHistory(f);
            }}
          />
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-50"
          >
            <Upload className="h-3.5 w-3.5" />
            {busy === "upload" ? "Importing..." : "Import History"}
          </button>
          <button
            onClick={handleSync}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy === "sync" ? "animate-spin" : ""}`} />
            {busy === "sync" ? "Syncing..." : "Sync Liked Songs"}
          </button>
          <button
            onClick={handleLogout}
            title="Sign out"
            className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </header>

      {loading && !data ? (
        <div className="py-24 text-center text-sm text-zinc-400">Loading your Spotify library...</div>
      ) : data ? (
        <>
          {/* KPIs */}
          <section className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
              <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
                Liked Songs
              </div>
              <div className="mt-1 text-2xl font-bold tabular-nums">{data.kpis.activeLiked}</div>
              <div className="mt-0.5 text-xs text-zinc-500">{data.kpis.pinnedCount} pinned forever</div>
            </div>
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
              <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
                Tracked Plays
              </div>
              <div className="mt-1 text-2xl font-bold tabular-nums">{data.kpis.totalEvents}</div>
              <div className="mt-0.5 text-xs text-zinc-500">
                {data.kpis.overallSkipRate !== null
                  ? `${Math.round(data.kpis.overallSkipRate * 100)}% overall skip rate`
                  : "Waiting for watcher events"}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
              <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
                Flagged by Rules
              </div>
              <div className="mt-1 text-2xl font-bold text-amber-400 tabular-nums">
                {data.kpis.flaggedCount}
              </div>
              <div className="mt-0.5 text-xs text-zinc-500">Ready for review / prune</div>
            </div>
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
              <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
                Pruned Archive
              </div>
              <div className="mt-1 text-2xl font-bold text-zinc-200 tabular-nums">
                {data.kpis.removedCount}
              </div>
              <div className="mt-0.5 text-xs text-zinc-500">1-click restore anytime</div>
            </div>
          </section>

          {data.kpis.activeLiked === 0 && (
            <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-sm text-emerald-200">
              <span>Connected! Click <strong>Sync Liked Songs</strong> to pull your library into Neon Postgres.</span>
              <button
                onClick={handleSync}
                className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950"
              >
                Sync Now
              </button>
            </div>
          )}

          {/* Navigation Tabs */}
          <nav className="mb-5 flex flex-wrap gap-1.5 border-b border-zinc-800/80 pb-3">
            {[
              { id: "library", label: `Library (${data.kpis.activeLiked})`, icon: Disc3 },
              {
                id: "algorithm",
                label:
                  data.algorithm.taste_purity_score !== null
                    ? `Algorithm (${data.algorithm.taste_purity_score}%)`
                    : "Algorithm",
                icon: Brain,
              },
              {
                id: "rules",
                label: `Rules & Queues (${data.kpis.flaggedCount + data.kpis.qualifiedAutoLikes})`,
                icon: Sliders,
              },
              { id: "activity", label: `Live Activity (${data.recentEvents.length})`, icon: Activity },
              { id: "archive", label: `Removed (${data.removals.length})`, icon: Archive },
            ].map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => setTab(item.id as typeof tab)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition ${
                    active
                      ? "bg-zinc-800 text-white"
                      : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* TAB 1: Library & Skip Stats */}
          {tab === "library" && (
            <section>
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
                  <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-zinc-500" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter artist, song, album..."
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 py-2 pr-3 pl-9 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/50 focus:outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ["all", "All"],
                      ["flagged", "Flagged"],
                      ["high_skip", "Skip >=50%"],
                      ["never_played", "0 Starts"],
                      ["pinned", "Pinned"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      onClick={() => setFilterMode(val)}
                      className={`rounded-lg px-2.5 py-1.5 text-xs transition ${
                        filterMode === val
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "border border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {label}
                    </button>
                  ))}

                  <div className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-400">
                    <Filter className="h-3 w-3" />
                    <select
                      value={sortBy}
                      onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
                      className="bg-transparent text-zinc-200 focus:outline-none"
                    >
                      <option value="skip_rate">Sort: Skip Rate</option>
                      <option value="starts">Sort: Most Played</option>
                      <option value="completion">Sort: Lowest Completion</option>
                      <option value="added_at">Sort: Recently Added</option>
                      <option value="artist">Sort: Artist A–Z</option>
                    </select>
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-900/40">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-zinc-800 bg-zinc-900/80 text-[11px] text-zinc-400 uppercase">
                    <tr>
                      <th className="px-4 py-3">Track</th>
                      <th className="px-3 py-3 text-right">Starts</th>
                      <th className="px-3 py-3">Skip Rate</th>
                      <th className="px-3 py-3">Avg Listen</th>
                      <th className="px-3 py-3">Last Played</th>
                      <th className="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {filteredTracks.slice(0, 150).map((t) => {
                      const skipPct = t.skip_rate !== null ? Math.round(t.skip_rate * 100) : null;
                      const compPct = t.avg_completion !== null ? Math.round(t.avg_completion * 100) : null;
                      return (
                        <tr key={t.uri} className="hover:bg-zinc-900/70">
                          <td className="px-4 py-2.5">
                            <div className="flex items-center gap-3">
                              {t.album_image ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  src={t.album_image}
                                  alt=""
                                  className="h-9 w-9 shrink-0 rounded object-cover"
                                />
                              ) : (
                                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-zinc-800 text-zinc-500">
                                  <Disc3 className="h-4 w-4" />
                                </div>
                              )}
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate font-medium text-zinc-100">{t.name}</span>
                                  {t.pinned && (
                                    <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                      <Shield className="h-2.5 w-2.5" /> Pin
                                    </span>
                                  )}
                                  {t.flagged && (
                                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                                      {t.flag_reason}
                                    </span>
                                  )}
                                </div>
                                <div className="truncate text-[11px] text-zinc-400">
                                  {t.primary_artist} · {t.album}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-zinc-300">
                            {t.starts}
                          </td>
                          <td className="px-3 py-2.5">
                            {skipPct !== null ? (
                              <div className="flex items-center gap-2">
                                <div className="h-1.5 w-16 overflow-hidden rounded-full bg-zinc-800">
                                  <div
                                    className={`h-full rounded-full ${
                                      skipPct >= 60
                                        ? "bg-rose-500"
                                        : skipPct >= 35
                                        ? "bg-amber-400"
                                        : "bg-emerald-500"
                                    }`}
                                    style={{ width: `${skipPct}%` }}
                                  />
                                </div>
                                <span className="tabular-nums text-zinc-300">
                                  {skipPct}% ({t.skips}/{t.starts})
                                </span>
                              </div>
                            ) : (
                              <span className="text-zinc-500">—</span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 tabular-nums text-zinc-300">
                            {t.starts > 0 ? (
                              <span>
                                {fmtDuration(t.avg_listen_s)}
                                {compPct !== null && (
                                  <span className="ml-1 text-zinc-500">({compPct}%)</span>
                                )}
                              </span>
                            ) : (
                              <span className="text-zinc-500">—</span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-zinc-400">{fmtDate(t.last_played)}</td>
                          <td className="px-4 py-2.5 text-right">
                            <div className="inline-flex items-center gap-1">
                              <button
                                onClick={() =>
                                  void handleTrackAction(t.pinned ? "unpin" : "pin", { uri: t.uri })
                                }
                                disabled={busy !== null}
                                title={t.pinned ? "Unpin track" : "Pin forever (protect from rules)"}
                                className={`rounded-md p-1.5 transition ${
                                  t.pinned
                                    ? "bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                                    : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                                }`}
                              >
                                {t.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                              </button>
                              <button
                                onClick={() =>
                                  void handleTrackAction("unlike", {
                                    uri: t.uri,
                                    artist: t.primary_artist,
                                    track: t.name,
                                    album: t.album,
                                    reason: t.flag_reason || "manual",
                                    skip_rate: t.skip_rate,
                                    starts: t.starts,
                                    avg_completion: t.avg_completion,
                                  })
                                }
                                disabled={busy !== null}
                                title="Remove from Liked Songs"
                                className="rounded-md p-1.5 text-zinc-400 transition hover:bg-rose-500/15 hover:text-rose-300"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {filteredTracks.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-4 py-10 text-center text-zinc-500">
                          No tracks match this filter.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              {filteredTracks.length > 150 && (
                <p className="mt-2 text-center text-xs text-zinc-500">
                  Showing first 150 of {filteredTracks.length} matching tracks. Use search to narrow down.
                </p>
              )}
            </section>
          )}

          {/* TAB 2: Algorithm Analyzer */}
          {tab === "algorithm" && (
            <section className="space-y-6">
              {/* Top Algo KPI Strip */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                  <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
                    Taste Purity
                  </div>
                  <div className="mt-1 text-2xl font-bold text-emerald-400 tabular-nums">
                    {data.algorithm.taste_purity_score !== null
                      ? `${data.algorithm.taste_purity_score}%`
                      : "—"}
                  </div>
                  <div className="mt-0.5 text-xs text-zinc-500">
                    {data.algorithm.short_term_total > 0
                      ? `${data.algorithm.short_term_aligned_count}/${data.algorithm.short_term_total} 4wk Top 50 aligned`
                      : "Click Sync to snapshot"}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                  <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
                    Pollution Alerts
                  </div>
                  <div className="mt-1 text-2xl font-bold text-amber-400 tabular-nums">
                    {data.algorithm.pollution_tracks.length}
                  </div>
                  <div className="mt-0.5 text-xs text-zinc-500">
                    Outliers skewing 4wk model
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                  <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
                    Discovery Hit Rate
                  </div>
                  <div className="mt-1 text-2xl font-bold text-zinc-100 tabular-nums">
                    {data.algorithm.discovery.discovery_hit_rate !== null
                      ? `${Math.round(data.algorithm.discovery.discovery_hit_rate * 100)}%`
                      : "—"}
                  </div>
                  <div className="mt-0.5 text-xs text-zinc-500">
                    {data.algorithm.discovery.discovery_rate !== null
                      ? `${Math.round(data.algorithm.discovery.discovery_rate * 100)}% of plays are non-liked`
                      : "Needs live watch plays"}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                  <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
                    Top-5 Concentration
                  </div>
                  <div className="mt-1 text-2xl font-bold text-zinc-100 tabular-nums">
                    {data.algorithm.discovery.echo_chamber_top5_pct}%
                  </div>
                  <div className="mt-0.5 text-xs text-zinc-500">
                    {data.algorithm.snapshot_count} algo snapshot(s) saved
                  </div>
                </div>
              </div>

              {/* Row 2: Source Grading + Taste Profile Pollution */}
              <div className="grid gap-6 lg:grid-cols-12">
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 lg:col-span-6">
                  <h2 className="text-sm font-semibold">Algorithm Grading by Playback Source</h2>
                  <p className="mb-4 text-xs text-zinc-400">
                    How well Spotify Autoplay / Playlists perform compared to your own Liked Songs
                  </p>
                  {data.algorithm.source_grades.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-zinc-800 py-10 text-center text-xs text-zinc-500">
                      No playback context data yet. Your Mac watcher logs context automatically on every play.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {data.algorithm.source_grades.map((g) => {
                        const skipPct = Math.round(g.skip_rate * 100);
                        const compPct = g.avg_completion === null ? "Unknown" : `${Math.round(g.avg_completion * 100)}%`;
                        const gradeColor =
                          g.grade === null ? "bg-zinc-800 text-zinc-400" :
                          g.grade === "A" || g.grade === "B"
                            ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                            : g.grade === "C"
                            ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
                            : "bg-rose-500/15 text-rose-300 border-rose-500/30";
                        return (
                          <div
                            key={g.context}
                            className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-3.5 py-2.5 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-zinc-100">{g.label}</div>
                              <div className="mt-0.5 text-[11px] text-zinc-400 tabular-nums">
                                {g.starts} plays · {skipPct}% skip · {compPct} avg completion ({fmtDuration(g.avg_listen_s)})
                              </div>
                            </div>
                            <span
                              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-sm font-bold ${gradeColor}`}
                            >
                              {g.grade ?? "—"}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {data.algorithm.stop_pushing.length > 0 && (
                    <div className="mt-5 border-t border-zinc-800 pt-4">
                      <h3 className="mb-2 text-xs font-semibold text-rose-300">
                        Artists Spotify Keeps Pushing That You Skip
                      </h3>
                      <div className="space-y-1.5">
                        {data.algorithm.stop_pushing.map((a) => (
                          <div
                            key={a.artist}
                            className="flex items-center justify-between text-xs text-zinc-300"
                          >
                            <span className="truncate">{a.artist}</span>
                            <span className="tabular-nums text-rose-300">
                              {Math.round(a.skip_rate * 100)}% skip ({a.skips}/{a.starts})
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Pollution / Outlier Tracks */}
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 lg:col-span-6">
                  <div className="mb-3 flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 text-amber-400" />
                    <h2 className="text-sm font-semibold">
                      Taste Profile Outliers ({data.algorithm.pollution_tracks.length})
                    </h2>
                  </div>
                  <p className="mb-4 text-xs text-zinc-400">
                    Tracks in your 4-week Top 50 whose artist isn&apos;t in your Liked Songs. Like ones you love, or enable{" "}
                    <span className="text-zinc-200">&ldquo;Exclude from your Taste Profile&rdquo;</span> on playlists containing the rest.
                  </p>
                  {data.algorithm.pollution_tracks.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-zinc-800 py-10 text-center text-xs text-zinc-500">
                      {data.algorithm.short_term_total === 0
                        ? "Click Sync Liked Songs to capture your Top 50 snapshot."
                        : "100% aligned — no outlier tracks polluting your 4-week Taste Profile."}
                    </div>
                  ) : (
                    <div className="max-h-80 divide-y divide-zinc-800/70 overflow-y-auto pr-1">
                      {data.algorithm.pollution_tracks.map((t) => (
                        <div key={t.uri} className="flex items-center justify-between gap-2 py-2 text-xs">
                          <div className="min-w-0">
                            <div className="truncate font-medium text-zinc-100">
                              <span className="mr-1.5 font-mono text-[11px] text-zinc-500">#{t.rank}</span>
                              {t.primary_artist} — {t.name}
                            </div>
                            <div className="truncate text-[11px] text-zinc-500">{t.album}</div>
                          </div>
                          <button
                            onClick={() =>
                              void handleTrackAction("like", {
                                uri: t.uri,
                                artist: t.primary_artist,
                                track: t.name,
                                album: t.album,
                                album_image: t.album_image || null,
                              })
                            }
                            disabled={busy !== null}
                            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 hover:border-emerald-500/40 hover:text-emerald-300"
                          >
                            <Heart className="h-3 w-3" /> Like
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Row 3: Algorithm Drift (Rising vs Fading vs Core) */}
              <div className="grid gap-6 lg:grid-cols-3">
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
                  <div className="mb-3 flex items-center gap-2 text-emerald-400">
                    <TrendingUp className="h-4 w-4" />
                    <h3 className="text-sm font-semibold text-zinc-100">Rising in Algorithm</h3>
                  </div>
                  <p className="mb-3 text-[11px] text-zinc-400">Climbing fast in 4-week vs 1-year Top 50</p>
                  <div className="space-y-2 text-xs">
                    {data.algorithm.rising_artists.length === 0 ? (
                      <p className="text-zinc-500">Sync to populate artist drift.</p>
                    ) : (
                      data.algorithm.rising_artists.map((a) => (
                        <div key={a.name} className="flex items-center justify-between gap-2">
                          <span className="truncate text-zinc-200">{a.name}</span>
                          <span className="shrink-0 font-mono text-[11px] text-emerald-400">
                            #{a.short_rank} (4wk) · {a.liked_count} liked
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
                  <div className="mb-3 flex items-center gap-2 text-amber-400">
                    <TrendingDown className="h-4 w-4" />
                    <h3 className="text-sm font-semibold text-zinc-100">Fading Out</h3>
                  </div>
                  <p className="mb-3 text-[11px] text-zinc-400">In 6mo/1yr Top 50, dropped from 4-week</p>
                  <div className="space-y-2 text-xs">
                    {data.algorithm.fading_artists.length === 0 ? (
                      <p className="text-zinc-500">Sync to populate artist drift.</p>
                    ) : (
                      data.algorithm.fading_artists.map((a) => (
                        <div key={a.name} className="flex items-center justify-between gap-2">
                          <span className="truncate text-zinc-200">{a.name}</span>
                          <span className="shrink-0 font-mono text-[11px] text-zinc-400">
                            #{a.long_rank ?? a.medium_rank} (past) · {a.liked_count} liked
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
                  <div className="mb-3 flex items-center gap-2 text-sky-400">
                    <Sparkles className="h-4 w-4" />
                    <h3 className="text-sm font-semibold text-zinc-100">Core Anchors</h3>
                  </div>
                  <p className="mb-3 text-[11px] text-zinc-400">Top 20 in both 4-week & 1-year lists</p>
                  <div className="space-y-2 text-xs">
                    {data.algorithm.core_artists.length === 0 ? (
                      <p className="text-zinc-500">Sync to populate core anchors.</p>
                    ) : (
                      data.algorithm.core_artists.map((a) => (
                        <div key={a.name} className="flex items-center justify-between gap-2">
                          <span className="truncate text-zinc-200">{a.name}</span>
                          <span className="shrink-0 font-mono text-[11px] text-sky-300">
                            #{a.short_rank} / #{a.long_rank} · {a.liked_count} liked
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* TAB 3: Auto-Removal & Auto-Like Rules + Queues */}
          {tab === "rules" && draftSettings && (
            <section className="space-y-6">
              {/* Row 1: Auto-Like Rules & Queue */}
              <div className="grid gap-6 lg:grid-cols-12">
                <div className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 lg:col-span-5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Heart className="h-4 w-4 text-emerald-400" />
                      <h2 className="text-sm font-semibold">Auto-Like Rules</h2>
                    </div>
                    <span className="text-[11px] text-zinc-500">Never re-likes removed/blocked</span>
                  </div>

                  <label className="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5">
                    <div>
                      <div className="text-xs font-medium text-zinc-100">
                        Daily Auto-Like (Vercel Cron)
                      </div>
                      <div className="text-[11px] text-zinc-400">
                        Automatically adds qualified unliked songs to Liked Songs
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={draftSettings.auto_like_enabled}
                      onChange={(e) =>
                        setDraftSettings({ ...draftSettings, auto_like_enabled: e.target.checked })
                      }
                      className="h-4 w-4 accent-emerald-500"
                    />
                  </label>

                  <div className="space-y-3 pt-1 text-xs">
                    <label className="block">
                      <span className="mb-1 block text-zinc-400">Min Full Plays (no skip)</span>
                      <input
                        type="number"
                        min={1}
                        max={25}
                        value={draftSettings.auto_like_min_completes}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            auto_like_min_completes: Number(e.target.value) || 1,
                          })
                        }
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      />
                    </label>

                    <div>
                      <div className="mb-1 flex justify-between">
                        <span className="text-zinc-300">Max Skip Rate Allowed</span>
                        <span className="font-mono text-emerald-400">
                          {Math.round(draftSettings.auto_like_max_skip_rate * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={60}
                        step={5}
                        value={Math.round(draftSettings.auto_like_max_skip_rate * 100)}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            auto_like_max_skip_rate: Number(e.target.value) / 100,
                          })
                        }
                        className="w-full accent-emerald-500"
                      />
                    </div>

                    <div>
                      <div className="mb-1 flex justify-between">
                        <span className="text-zinc-300">Min Avg Completion %</span>
                        <span className="font-mono text-emerald-400">
                          {Math.round(draftSettings.auto_like_min_completion * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={50}
                        max={100}
                        step={5}
                        value={Math.round(draftSettings.auto_like_min_completion * 100)}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            auto_like_min_completion: Number(e.target.value) / 100,
                          })
                        }
                        className="w-full accent-emerald-500"
                      />
                    </div>
                  </div>

                  <button
                    onClick={handleSaveSettings}
                    disabled={busy !== null}
                    className="w-full rounded-lg bg-emerald-500 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
                  >
                    {busy === "settings" ? "Saving..." : "Save All Rules"}
                  </button>
                </div>

                {/* Auto-Like Queue */}
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 lg:col-span-7">
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-semibold">
                        Auto-Like Queue ({data.kpis.qualifiedAutoLikes} ready ·{" "}
                        {data.autoLikeCandidates.length - data.kpis.qualifiedAutoLikes} warming up)
                      </h2>
                      <p className="text-xs text-zinc-400">
                        Unliked tracks you finish consistently without skipping
                      </p>
                    </div>
                    <button
                      onClick={handleRunAutoLikeNow}
                      disabled={busy !== null || data.kpis.qualifiedAutoLikes === 0}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-40"
                    >
                      <Heart className="h-3.5 w-3.5" />
                      {busy === "evaluate_like"
                        ? "Liking..."
                        : `Like ${data.kpis.qualifiedAutoLikes} Ready Now`}
                    </button>
                  </div>

                  {data.autoLikeCandidates.length === 0 ? (
                    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 py-12 text-center">
                      <Heart className="mb-2 h-6 w-6 text-zinc-600" />
                      <p className="text-sm font-medium text-zinc-300">No unliked candidates yet</p>
                      <p className="mt-1 max-w-xs text-xs text-zinc-500">
                        As your Mac watcher logs finished plays of songs outside your Liked Songs, they&apos;ll appear here.
                      </p>
                    </div>
                  ) : (
                    <div className="max-h-72 divide-y divide-zinc-800/70 overflow-y-auto pr-1">
                      {data.autoLikeCandidates.map((c) => (
                        <div key={c.uri} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                                  c.qualified
                                    ? "bg-emerald-500/15 text-emerald-300"
                                    : "bg-zinc-800 text-zinc-400"
                                }`}
                              >
                                {c.qualified ? "Ready" : "Warming"}
                              </span>
                              <span className="truncate font-medium text-zinc-100">
                                {c.artist} — {c.track}
                              </span>
                            </div>
                            <div className="mt-0.5 text-[11px] text-zinc-400">{c.reason}</div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              onClick={() =>
                                void handleTrackAction("like", {
                                  uri: c.uri,
                                  artist: c.artist,
                                  track: c.track,
                                  album: c.album,
                                  duration_ms: c.duration_ms,
                                  reason: c.reason,
                                  completed: c.completed,
                                  skip_rate: c.skip_rate,
                                  avg_completion: c.avg_completion,
                                  logAutoLike: true,
                                })
                              }
                              disabled={busy !== null}
                              className="inline-flex items-center gap-1 rounded-md bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/30"
                            >
                              <Heart className="h-3 w-3" /> Like
                            </button>
                            <button
                              onClick={() =>
                                void handleTrackAction("block", {
                                  uri: c.uri,
                                  artist: c.artist,
                                  track: c.track,
                                })
                              }
                              disabled={busy !== null}
                              title="Never auto-like this track"
                              className="rounded-md border border-zinc-700 p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                            >
                              <Ban className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Row 2: Auto-Remove Rules & Queue */}
              <div className="grid gap-6 lg:grid-cols-12">
              <div className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 lg:col-span-5">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Auto-Removal Rules</h2>
                  <span className="text-[11px] text-zinc-500">
                    Last cron {fmtDateTime(data.settings.last_cron_at)} · Last edit {fmtDateTime(data.settings.last_edit_at)}
                  </span>
                </div>

                {/* Master toggle */}
                <label className="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5">
                  <div>
                    <div className="text-xs font-medium text-zinc-100">
                      Daily Auto-Remove (Vercel Cron)
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Automatically unlikes flagged tracks once a day
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={draftSettings.auto_remove_enabled}
                    onChange={(e) =>
                      setDraftSettings({ ...draftSettings, auto_remove_enabled: e.target.checked })
                    }
                    className="h-4 w-4 accent-emerald-500"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5">
                  <div>
                    <div className="text-xs font-medium text-zinc-100">
                      Save to Private Archive Playlist First
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Copies removed tracks to &ldquo;{draftSettings.archive_playlist_name}&rdquo;
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={draftSettings.auto_archive_before_remove}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        auto_archive_before_remove: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-emerald-500"
                  />
                </label>

                <div className="space-y-3 pt-1 text-xs">
                  <div>
                    <div className="mb-1 flex justify-between">
                      <span className="text-zinc-300">Skip Rate Threshold</span>
                      <span className="font-mono text-emerald-400">
                        {Math.round(draftSettings.min_skip_rate * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={25}
                      max={95}
                      step={5}
                      value={Math.round(draftSettings.min_skip_rate * 100)}
                      onChange={(e) =>
                        setDraftSettings({
                          ...draftSettings,
                          min_skip_rate: Number(e.target.value) / 100,
                        })
                      }
                      className="w-full accent-emerald-500"
                    />
                  </div>

                  <div>
                    <div className="mb-1 flex justify-between">
                      <span className="text-zinc-300">Max Avg Completion %</span>
                      <span className="font-mono text-emerald-400">
                        {Math.round(draftSettings.max_avg_completion * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={15}
                      max={75}
                      step={5}
                      value={Math.round(draftSettings.max_avg_completion * 100)}
                      onChange={(e) =>
                        setDraftSettings({
                          ...draftSettings,
                          max_avg_completion: Number(e.target.value) / 100,
                        })
                      }
                      className="w-full accent-emerald-500"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="block">
                      <span className="mb-1 block text-zinc-400">Min Starts Needed</span>
                      <input
                        type="number"
                        min={1}
                        max={25}
                        value={draftSettings.min_starts}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            min_starts: Number(e.target.value) || 1,
                          })
                        }
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-zinc-400">New-Like Grace (days)</span>
                      <input
                        type="number"
                        min={0}
                        max={365}
                        value={draftSettings.grace_days}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            grace_days: Number(e.target.value) || 0,
                          })
                        }
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="block">
                      <span className="mb-1 block text-zinc-400">Rule Mode</span>
                      <select
                        value={draftSettings.rule_mode}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            rule_mode: e.target.value as "skip_only" | "skip_or_stale",
                          })
                        }
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      >
                        <option value="skip_only">Skip / Completion only</option>
                        <option value="skip_or_stale">Skip or stale with history</option>
                      </select>
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-zinc-400">Stale Window (days)</span>
                      <input
                        type="number"
                        min={14}
                        max={730}
                        value={draftSettings.stale_days}
                        disabled={draftSettings.rule_mode !== "skip_or_stale"}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            stale_days: Number(e.target.value) || 180,
                          })
                        }
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100 disabled:opacity-40"
                      />
                    </label>
                  </div>
                </div>

                <button
                  onClick={handleSaveSettings}
                  disabled={busy !== null}
                  className="w-full rounded-lg bg-emerald-500 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  {busy === "settings" ? "Saving..." : "Save Rules"}
                </button>
              </div>

              {/* Flagged Queue */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 lg:col-span-7">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold">
                      Review Queue ({flaggedTracks.length} flagged)
                    </h2>
                    <p className="text-xs text-zinc-400">
                      Tracks currently matching your saved thresholds (excluding pinned & grace-period songs)
                    </p>
                  </div>
                  <button
                    onClick={handleRunRulesNow}
                    disabled={busy !== null || flaggedTracks.length === 0}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500/90 px-3 py-2 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:opacity-40"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {busy === "evaluate" ? "Removing..." : `Prune ${flaggedTracks.length} Now`}
                  </button>
                </div>

                {data.tracks.some(t => t.stale_review) && (
                  <details className="mb-4 rounded-lg border border-zinc-800 p-3 text-xs">
                    <summary className="cursor-pointer text-amber-300">
                      Manual review only ({data.tracks.filter(t => t.stale_review).length}) · Insufficient history
                    </summary>
                    <p className="my-2 text-zinc-400">These tracks are excluded from automatic pruning.</p>
                    <div className="max-h-56 overflow-y-auto">
                      {data.tracks.filter(t => t.stale_review).map(t => (
                        <div key={t.uri} className="flex justify-between gap-2 py-1">
                          <span>{t.primary_artist} — {t.name}</span>
                          <button disabled={!!busy} className="text-rose-300" onClick={() =>
                            void handleTrackAction("unlike", { uri: t.uri, reason: "manual_review" })
                          }>Remove</button>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
                {flaggedTracks.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 py-14 text-center">
                    <CheckCircle2 className="mb-2 h-6 w-6 text-emerald-400" />
                    <p className="text-sm font-medium text-zinc-200">Automatic queue is clear</p>
                    <p className="mt-1 max-w-xs text-xs text-zinc-500">
                      No active, unpinned Liked Songs currently trip your rules.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-800/70">
                    {flaggedTracks.map((t) => (
                      <div key={t.uri} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-zinc-100">
                            {t.primary_artist} — {t.name}
                          </div>
                          <div className="mt-0.5 text-[11px] text-amber-300">{t.flag_reason}</div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            onClick={() => void handleTrackAction("pin", { uri: t.uri })}
                            className="rounded-md border border-zinc-700 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-800"
                          >
                            Keep Forever
                          </button>
                          <button
                            onClick={() =>
                              void handleTrackAction("unlike", {
                                uri: t.uri,
                                artist: t.primary_artist,
                                track: t.name,
                                album: t.album,
                                reason: t.flag_reason || "rule_review",
                                skip_rate: t.skip_rate,
                                starts: t.starts,
                                avg_completion: t.avg_completion,
                              })
                            }
                            className="rounded-md bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/30"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              </div>
            </section>
          )}

          {/* TAB 4: Live Activity Feed */}
          {tab === "activity" && (
            <section className="rounded-xl border border-zinc-800 bg-zinc-900/40">
              {data.recentEvents.length === 0 ? (
                <div className="px-6 py-14 text-center text-sm text-zinc-400">
                  <Clock className="mx-auto mb-2 h-6 w-6 text-zinc-600" />
                  No play events synced yet. Point your Mac watcher to <code className="text-zinc-300">/api/events</code> or click <strong>Import History</strong> above.
                </div>
              ) : (
                <div className="divide-y divide-zinc-800/70">
                  {data.recentEvents.map((ev) => {
                    const pct = Math.round((ev.completion || 0) * 100);
                    return (
                      <div
                        key={ev.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                                ev.skipped
                                  ? "bg-rose-500/15 text-rose-300"
                                  : "bg-emerald-500/15 text-emerald-300"
                              }`}
                            >
                              {ev.skipped ? "Skip" : "Played"}
                            </span>
                            <span className="truncate font-medium text-zinc-100">
                              {ev.artist} — {ev.track}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-zinc-500">
                            {fmtDateTime(ev.played_at)} · {ev.context_type || ev.source}
                          </div>
                        </div>
                        <div className="flex items-center gap-3 tabular-nums text-zinc-300">
                          <div className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className={`h-full rounded-full ${
                                ev.skipped ? "bg-rose-500" : "bg-emerald-500"
                              }`}
                              style={{ width: `${Math.min(100, pct)}%` }}
                            />
                          </div>
                          <span className="w-20 text-right">
                            {fmtDuration(ev.ms_played / 1000)} ({ev.completion === null ? "unknown" : `${pct}%`})
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* TAB 5: Removed & Auto-Liked Audit Log */}
          {tab === "archive" && (
            <section className="space-y-6">
              {data.autoLikeLog.length > 0 && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/40">
                  <div className="border-b border-zinc-800 px-4 py-3 text-xs font-semibold text-emerald-300">
                    Recently Auto-Liked ({data.autoLikeLog.length})
                  </div>
                  <div className="divide-y divide-zinc-800/70">
                    {data.autoLikeLog.map((item) => (
                      <div
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-zinc-100">
                            {item.artist} — {item.track}
                          </div>
                          <div className="mt-0.5 text-[11px] text-zinc-400">
                            {item.reason} · Liked {fmtDateTime(item.liked_at)}
                          </div>
                        </div>
                        <button
                          onClick={() =>
                            void handleTrackAction("unlike", {
                              uri: item.uri,
                              artist: item.artist,
                              track: item.track,
                              album: item.album,
                              reason: "undo_auto_like",
                            })
                          }
                          disabled={busy !== null}
                          className="rounded-md border border-zinc-700 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
                        >
                          Undo Like
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-zinc-800 bg-zinc-900/40">
                <div className="border-b border-zinc-800 px-4 py-3 text-xs font-semibold text-zinc-300">
                  Removed Tracks ({data.removals.length})
                </div>
                {data.removals.length === 0 ? (
                  <div className="px-6 py-14 text-center text-sm text-zinc-500">
                    No tracks have been removed from the web app yet.
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-800/70">
                    {data.removals.slice(0, removalLimit).map((r) => (
                      <div
                        key={r.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-zinc-100">
                            {r.artist} — {r.track}
                          </div>
                          <div className="mt-0.5 text-[11px] text-zinc-400">
                            {r.reason} · Removed {fmtDateTime(r.removed_at)}
                            {r.restored_at ? ` · Restored ${fmtDateTime(r.restored_at)}` : ""}
                          </div>
                        </div>
                        {r.restored_at ? (
                          <span className="rounded-md bg-emerald-500/15 px-2.5 py-1 text-[11px] text-emerald-300">
                            Restored
                          </span>
                        ) : (
                          <button
                            onClick={() =>
                              void handleTrackAction("restore", { uri: r.uri, removalId: r.id })
                            }
                            disabled={busy !== null}
                            className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-100 transition hover:bg-zinc-800"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Restore
                          </button>
                        )}
                      </div>
                    ))}
                    {data.removals.length > removalLimit && (
                      <button className="w-full p-3 text-xs text-emerald-300"
                        onClick={() => setRemovalLimit(n => n + 100)}>Show older removals</button>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}
        </>
      ) : null}
    </div>
  );
}
