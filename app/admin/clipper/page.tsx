"use client";

// /admin/clipper — CLIPPER monitor (like /admin/motion). Every CLIPPER analysis (a long video / LIVE → the clips the AI
// picked) and every clip rendered from one, all clients, in the date range (Malaysia days): running (live stage + %,
// stuck flag), done and failed. Running analyses are checked on Modal by the API, so their stage is current even when
// the client has closed the tab.

import { useEffect, useMemo, useRef, useState } from "react";
import { Scissors, Loader2, RefreshCcw, Search, ExternalLink, Trash2, X, Play, RotateCw } from "lucide-react";
import { localDateStr } from "@/lib/date-util";
import { MOTION_STAGE_LABEL } from "@/app/dashboard/sections/motion-progress";
import { CLIPPER_STAGE_LABEL } from "@/lib/clipper-stage";
import PeekVideo, { anchorOf, type Peek } from "@/app/admin/peek-video";

type RenderedClip = { id: string; status: string; title: string; output: string | null; poster: string | null; duration: number | null };

type AnalysisRow = {
  id: string;
  email: string;
  created_at: string;
  status: string;
  stage: string | null;
  pct: number | null;
  rec: number | null;
  account: string | null;
  error: string | null;
  sourceType: string | null;
  title: string;
  sourceUrl: string | null;
  split: { part: number | null; of: number | null } | null;
  liveMin: number | null;
  lengthSec: number | null;
  cost: number | null;
  reserved: number | null;
  blocks: number | null;
  clipsFound: number | null;
  caption: string | null;
  director: string | null;
  planError: string | null;
  language: string | null;
  thumb: string | null;
  /** the source video saved for the analysis */
  media: string | null;
  /** clips rendered from it: counts + the newest few */
  rendered: { done: number; total: number; list: RenderedClip[] };
  /** failed, and can go on from its last step ("🔄 Sambung semula") */
  canResume?: boolean;
  /** times resumed by hand / automatically */
  resumed?: number;
  autoResumed?: number;
  resumeReason?: string | null;
};

type ClipRow = {
  id: string;
  email: string;
  created_at: string;
  status: string;
  stage: string | null;
  account: string | null;
  error: string | null;
  title: string;
  hook: string | null;
  style: string | null;
  mode: string | null;
  start: number | null;
  end: number | null;
  parts: number;
  sourceTitle: string | null;
  jobId: string | null;
  cost: number | null;
  reserved: number | null;
  duration: number | null;
  renderSec: number | null;
  fallback: boolean;
  director: string | null;
  plan: { sec: number | null; overlays: number | null; broll: number | null; zooms: number | null; fixes: number | null } | null;
  output: string | null;
  poster: string | null;
};

// > the settle limits (lib/clipper.ts): an analysis 75 min (+75 for a split part, + the recording for a LIVE on now);
// a clip render runs on the Motion pipeline
const ANALYSE_STUCK_MIN = 75;
const CLIP_STUCK_MIN = 40;

const SOURCE_LABEL: Record<string, string> = {
  youtube: "YouTube", tiktok: "TikTok replay", tiktoklive: "TikTok LIVE (rakam)", gdrive: "Google Drive", upload: "Upload",
};

function formatMY(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kuala_Lumpur", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(new Date(iso)).replace(",", " ·");
}
const minsSince = (iso: string) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
const rm = (v: number | null) => (v === null ? "—" : `RM${v.toFixed(2)}`);
/** A source's length: "23j 1m" / "12m 40s". */
const fmtLen = (sec: number | null) => {
  if (sec === null) return "—";
  const s = Math.round(sec);
  return s >= 3600 ? `${Math.floor(s / 3600)}j ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}m ${s % 60}s`;
};
/** A moment in the source: "1:02:03" / "12:03". */
const fmtAt = (sec: number | null) => {
  if (sec === null) return "—";
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${x}` : `${m}:${x}`;
};
const analyseStuckAfter = (r: AnalysisRow) => ANALYSE_STUCK_MIN + (r.split ? 75 : 0) + (r.liveMin ? r.liveMin + 15 : 0);

function Card({ label, value, sub, tone }: { label: string; value: string | number; sub?: string; tone: string }) {
  return (
    <div className="rounded-2xl p-4" style={{ background: "var(--color-bg-card)", border: `1px solid ${tone}` }}>
      <div className="text-[10px] font-bold uppercase tracking-widest text-[var(--color-text-secondary)]">{label}</div>
      <div className="text-2xl font-extrabold mt-1 text-[var(--color-text-primary)]">{value}</div>
      {sub && <div className="text-[10px] mt-0.5 text-[var(--color-text-muted)]">{sub}</div>}
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} className="px-3 py-1.5 rounded-lg text-xs font-bold"
      style={{ border: "1px solid var(--color-border)", background: active ? "rgba(167,139,250,0.18)" : "transparent", color: "var(--color-text-primary)" }}>
      {children}
    </button>
  );
}

function DeleteButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} disabled={busy} title="Padam"
      className="w-7 h-7 rounded-lg flex items-center justify-center text-white disabled:opacity-50"
      style={{ background: "linear-gradient(135deg, #ef4444, #f87171)" }}>
      {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" strokeWidth={2.4} />}
    </button>
  );
}

export default function AdminClipperPage() {
  // default range: the last 7 Malaysia days
  const [start, setStart] = useState(() => localDateStr(new Date(new Date().getTime() - 6 * 86_400_000)));
  const [end, setEnd] = useState(() => localDateStr());
  const [analyses, setAnalyses] = useState<AnalysisRow[]>([]);
  const [clips, setClips] = useState<ClipRow[]>([]);
  const [loading, setLoading] = useState(false);
  // the rendered clips first, like /admin/motion (one row = one video you can play)
  const [view, setView] = useState<"analyses" | "clips">("clips");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"all" | "pending" | "done" | "failed">("all");
  // "Klip dijana" of one analysis (from its row)
  const [jobFilter, setJobFilter] = useState<{ id: string; title: string } | null>(null);

  async function load() {
    setLoading(true);
    try {
      const r = await fetch(`/api/admin/clipper?start=${start}&end=${end}`, { cache: "no-store" });
      const d = await r.json();
      setAnalyses(Array.isArray(d?.analyses) ? d.analyses : []);
      setClips(Array.isArray(d?.clips) ? d.clips : []);
    } finally {
      setLoading(false);
    }
  }
  // (re)load when the range changes — fetch-on-change is the point of this effect
  // eslint-disable-next-line react-hooks/set-state-in-effect, react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [start, end]);
  // keep running jobs fresh
  const running = analyses.some((r) => r.status === "pending") || clips.some((r) => r.status === "pending");
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [running, start, end]); // eslint-disable-line react-hooks/exhaustive-deps

  const [deleting, setDeleting] = useState<string | null>(null);
  async function deleteRow(kind: "analisa" | "klip", r: { id: string; email: string; created_at: string; status: string }) {
    const runningNow = r.status === "pending";
    if (!confirm(`Padam ${kind} CLIPPER ${r.email} (${formatMY(r.created_at)})?${runningNow ? "\nMasih berjalan — kredit yang ditahan akan dipulangkan kepada klien." : ""}`)) return;
    setDeleting(r.id);
    try {
      const res = await fetch(`/api/history/delete?id=${encodeURIComponent(r.id)}`, { method: "DELETE" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d?.ok) { alert(d?.error || `Gagal padam (HTTP ${res.status})`); return; }
      if (kind === "analisa") setAnalyses((cur) => cur.filter((x) => x.id !== r.id));
      else setClips((cur) => cur.filter((x) => x.id !== r.id));
    } finally {
      setDeleting(null);
    }
  }

  // "🔄 Sambung semula" of a failed analysis (same as the client's button: the client's credit is held again)
  const [resuming, setResuming] = useState<string | null>(null);
  async function resumeRow(r: AnalysisRow) {
    if (!confirm(`Sambung semula analisa CLIPPER ${r.email} (${formatMY(r.created_at)})?\nKredit klien ditahan semula dan dipulangkan jika gagal lagi.`)) return;
    setResuming(r.id);
    try {
      const res = await fetch("/api/clipper/resume", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job_id: r.id }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d?.ok) { alert(d?.error || `Gagal sambung (HTTP ${res.status})`); return; }
      await load();
    } finally {
      setResuming(null);
    }
  }

  // hover preview of a rendered clip / a source video (desktop); the thumbnail still opens it in a new tab
  const [peek, setPeek] = useState<Peek | null>(null);
  const [sound, setSound] = useState(() => {
    try { return typeof window === "undefined" || localStorage.getItem("motion-monitor:sound") !== "0"; } catch { return true; }
  });
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keepPeek = () => { if (hideTimer.current) clearTimeout(hideTimer.current); };
  const hidePeek = () => { keepPeek(); hideTimer.current = setTimeout(() => setPeek(null), 150); };
  function showPeek(p: Omit<Peek, "anchor">, el: HTMLElement) {
    keepPeek();
    setPeek({ ...p, anchor: anchorOf(el) });
  }
  /** a rendered clip (9:16, loops) */
  const peekClip = (c: { output: string | null; poster: string | null; title: string; duration: number | null }, email: string, el: HTMLElement) => {
    if (c.output) showPeek({ src: c.output, poster: c.poster, label: `${email} · ${c.title}${c.duration === null ? "" : ` · ${Math.round(c.duration)}s`}` }, el);
  };
  /** an analysis's source video (hours long: with controls to seek; the box takes its real shape once loaded) */
  const peekSource = (r: AnalysisRow, el: HTMLElement) => {
    if (r.media) showPeek({ src: r.media, poster: r.thumb, label: `${r.email} · ${r.title} · ${fmtLen(r.lengthSec)}`, aspect: r.sourceType === "tiktoklive" ? 9 / 16 : 16 / 9, controls: true }, el);
  };
  const toggleSound = () => setSound((s) => {
    try { localStorage.setItem("motion-monitor:sound", s ? "0" : "1"); } catch { /* storage blocked */ }
    return !s;
  });
  useEffect(() => {
    if (!peek) return;
    const close = () => setPeek(null);
    window.addEventListener("scroll", close, { passive: true, capture: true });
    return () => window.removeEventListener("scroll", close, { capture: true });
  }, [peek]);

  const q = search.trim().toLowerCase();
  const match = (r: { email: string; id: string; title: string; status: string }) =>
    (status === "all" || r.status === status) && (!q || r.email.toLowerCase().includes(q) || r.id.includes(q) || r.title.toLowerCase().includes(q));
  const shownAnalyses = useMemo(() => analyses.filter(match), [analyses, q, status]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownClips = useMemo(() => clips.filter((r) => match(r) && (!jobFilter || r.jobId === jobFilter.id)), [clips, q, status, jobFilter]); // eslint-disable-line react-hooks/exhaustive-deps

  const stats = useMemo(() => {
    const done = analyses.filter((r) => r.status === "done");
    const clipsDone = clips.filter((r) => r.status === "done");
    const feeA = done.reduce((s, r) => s + (r.cost ?? 0), 0);
    const feeC = clipsDone.reduce((s, r) => s + (r.cost ?? 0), 0);
    return {
      total: analyses.length,
      clients: new Set([...analyses, ...clips].map((r) => r.email)).size,
      done: done.length,
      noClips: done.filter((r) => r.clipsFound === 0).length,
      failed: analyses.filter((r) => r.status === "failed").length,
      running: analyses.filter((r) => r.status === "pending").length,
      stuck: analyses.filter((r) => r.status === "pending" && minsSince(r.created_at) > analyseStuckAfter(r)).length,
      hours: Math.round(done.reduce((s, r) => s + (r.lengthSec ?? 0), 0) / 360) / 10,
      clipsDone: clipsDone.length,
      clipsFailed: clips.filter((r) => r.status === "failed").length,
      clipsRunning: clips.filter((r) => r.status === "pending").length,
      feeA, feeC,
    };
  }, [analyses, clips]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <div className="w-12 h-12 rounded-2xl flex items-center justify-center" style={{ background: "rgba(167,139,250,0.14)", border: "1px solid rgba(167,139,250,0.4)" }}>
          <Scissors className="w-6 h-6" style={{ color: "#a78bfa" }} />
        </div>
        <div>
          <h1 className="text-2xl font-extrabold text-[var(--color-text-primary)]">CLIPPER Monitor</h1>
          <p className="text-xs text-[var(--color-text-secondary)]">Semua analisa &amp; klip CLIPPER (semua klien) — sedang jalan, siap &amp; gagal.</p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <input type="date" value={start} max={end} onChange={(e) => setStart(e.target.value)} className="input !py-1.5 text-xs" />
          <span className="text-xs text-[var(--color-text-muted)]">→</span>
          <input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} className="input !py-1.5 text-xs" />
          <button onClick={() => { const t = localDateStr(); setStart(t); setEnd(t); }} className="px-3 py-1.5 rounded-lg text-xs font-bold" style={{ border: "1px solid var(--color-border)", color: "var(--color-text-primary)" }}>Hari ni</button>
          <button onClick={() => void load()} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold" style={{ border: "1px solid var(--color-border)", color: "var(--color-text-primary)" }}>
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCcw className="w-3.5 h-3.5" />} Refresh
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
        <Card label="Analisa" value={stats.total} sub={`${stats.clients} klien`} tone="var(--color-border)" />
        <Card label="Siap" value={stats.done} sub={stats.noClips ? `${stats.noClips} tiada klip` : undefined} tone="rgba(34,197,94,0.4)" />
        <Card label="Gagal" value={stats.failed} tone="rgba(239,68,68,0.4)" />
        <Card label="Sedang jalan" value={stats.running} sub={stats.stuck ? `${stats.stuck} tersekat?` : undefined} tone="rgba(245,158,11,0.4)" />
        <Card label="Jam video" value={stats.hours} sub="dianalisa (siap)" tone="var(--color-border)" />
        <Card label="Klip dijana" value={stats.clipsDone} sub={`${stats.clipsFailed} gagal · ${stats.clipsRunning} jalan`} tone="rgba(167,139,250,0.4)" />
        <Card label="Caj (siap)" value={`RM${(stats.feeA + stats.feeC).toFixed(2)}`} sub={`analisa RM${stats.feeA.toFixed(2)} · klip RM${stats.feeC.toFixed(2)}`} tone="rgba(167,139,250,0.4)" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Chip active={view === "clips"} onClick={() => setView("clips")}>🎬 Klip dijana ({clips.length})</Chip>
        <Chip active={view === "analyses"} onClick={() => { setView("analyses"); setJobFilter(null); }}>🔍 Analisa ({analyses.length})</Chip>
        <span className="w-px h-5 mx-1" style={{ background: "var(--color-border)" }} />
        <div className="relative">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Cari email / id / tajuk" className="input !py-1.5 !pl-8 text-xs w-56" />
        </div>
        {(["all", "pending", "done", "failed"] as const).map((s) => (
          <Chip key={s} active={status === s} onClick={() => setStatus(s)}>{{ all: "Semua", pending: "Sedang jalan", done: "Siap", failed: "Gagal" }[s]}</Chip>
        ))}
        {view === "clips" && jobFilter && (
          <button onClick={() => setJobFilter(null)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold max-w-[280px]"
            style={{ background: "rgba(167,139,250,0.18)", border: "1px solid rgba(167,139,250,0.5)", color: "var(--color-text-primary)" }} title="Tunjuk semua klip">
            <span className="truncate">Analisa: {jobFilter.title}</span> <X className="w-3.5 h-3.5 flex-shrink-0" />
          </button>
        )}
        <span className="text-xs text-[var(--color-text-muted)] ml-auto">{view === "analyses" ? `${shownAnalyses.length} analisa` : `${shownClips.length} klip`}</span>
      </div>

      {view === "analyses" ? (
        <div className="overflow-x-auto rounded-2xl" style={{ border: "1px solid var(--color-border)" }}>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-widest text-[var(--color-text-secondary)]" style={{ background: "var(--color-bg-card)" }}>
                {["Masa", "Klien", "Sumber", "Status", "Panjang", "Caj", "Klip AI", "Klip dijana", "Akaun", "Tindakan"].map((h) => (
                  <th key={h} className="px-3 py-2 font-bold whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shownAnalyses.map((r) => {
                const age = minsSince(r.created_at);
                const stuck = r.status === "pending" && age > analyseStuckAfter(r);
                const stageLabel = r.stage === "recording" && r.rec !== null ? `🔴 Merakam ${fmtLen(r.rec)}` : CLIPPER_STAGE_LABEL[String(r.stage || "queued")] || r.stage || "Sedang analisa";
                return (
                  <tr key={r.id} className="align-top border-t" style={{ borderColor: "var(--color-border)" }}>
                    <td className="px-3 py-2 whitespace-nowrap text-[var(--color-text-secondary)]">{formatMY(r.created_at)}</td>
                    <td className="px-3 py-2 text-[var(--color-text-primary)]">{r.email}</td>
                    <td className="px-3 py-2 min-w-[240px] max-w-[340px]">
                      <div className="flex items-start gap-2">
                        {r.media ? (
                          // the source video: hover plays it (with controls), click opens it in a new tab
                          <a href={r.media} target="_blank" rel="noreferrer" title="Video sumber — hover untuk main, klik buka"
                            className="relative w-16 h-9 rounded flex-shrink-0 overflow-hidden flex items-center justify-center"
                            style={{ background: "#111", border: "1px solid rgba(167,139,250,0.45)" }}
                            onMouseEnter={(e) => peekSource(r, e.currentTarget)} onMouseLeave={hidePeek}>
                            {r.thumb && (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={r.thumb} alt="" className="absolute inset-0 w-full h-full object-cover opacity-80" />
                            )}
                            <Play className="relative w-4 h-4 text-white" fill="white" />
                          </a>
                        ) : r.thumb ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={r.thumb} alt="" className="w-16 h-9 object-cover rounded flex-shrink-0" />
                        ) : null}
                        <div className="min-w-0">
                          <div className="font-bold text-[var(--color-text-primary)] line-clamp-2" title={r.title}>{r.title}</div>
                          <div className="text-[10px] text-[var(--color-text-muted)] flex flex-wrap items-center gap-x-1.5">
                            <span>{SOURCE_LABEL[r.sourceType || ""] || r.sourceType || "—"}</span>
                            {r.liveMin ? <span>· rakam {fmtLen(r.liveMin * 60)}</span> : null}
                            {r.split?.of ? <span className="font-bold" style={{ color: "#a78bfa" }}>· Bahagian {r.split.part}/{r.split.of}</span> : null}
                            {r.sourceUrl && (
                              <a href={r.sourceUrl} target="_blank" rel="noreferrer" className="inline-flex items-center" style={{ color: "#a78bfa" }} title="Buka sumber">
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-2 min-w-[160px]">
                      {r.status === "done" && (r.clipsFound === 0
                        ? <span className="font-bold" style={{ color: "#f59e0b" }}>Siap · tiada klip</span>
                        : <span className="font-bold text-green-500">Siap</span>)}
                      {r.status === "failed" && <span className="font-bold text-red-400">Gagal</span>}
                      {r.status === "pending" && (
                        <span className="font-bold" style={{ color: stuck ? "#f87171" : "#f59e0b" }}>
                          {stageLabel}{r.pct !== null ? ` ${Math.round(r.pct)}%` : ""} · {age} min{stuck ? " · tersekat?" : ""}
                        </span>
                      )}
                      {r.error && <span className="block text-[10px] text-red-400 line-clamp-2" title={r.error}>{r.error}</span>}
                      {(r.autoResumed || r.resumed) ? (
                        <span className="block text-[10px] text-[var(--color-text-muted)]" title={r.resumeReason || undefined}>
                          🔄 disambung{r.autoResumed ? ` · auto ×${r.autoResumed}` : ""}{r.resumed ? ` · tangan ×${r.resumed}` : ""}
                        </span>
                      ) : null}
                      {r.canResume && (
                        <button type="button" disabled={resuming === r.id} onClick={() => void resumeRow(r)}
                          className="mt-1 px-2 py-1 rounded-lg text-[10px] font-extrabold text-white inline-flex items-center gap-1 disabled:opacity-50"
                          style={{ background: "linear-gradient(135deg,#a855f7,#ec4899)" }} title="Teruskan dari langkah terakhir">
                          {resuming === r.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCw className="w-3 h-3" />}
                          Sambung semula
                        </button>
                      )}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{fmtLen(r.lengthSec)}{r.language ? <span className="block text-[10px] text-[var(--color-text-muted)]">{r.language.toUpperCase()}</span> : null}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {r.status === "done" ? rm(r.cost) : r.status === "failed" ? "dipulangkan" : <span className="text-[var(--color-text-muted)]">tahan {rm(r.reserved)}</span>}
                      {r.blocks ? <span className="block text-[10px] text-[var(--color-text-muted)]">{r.blocks} blok</span> : null}
                    </td>
                    <td className="px-3 py-2 min-w-[120px]">
                      {r.clipsFound !== null ? <span className="font-bold text-[var(--color-text-primary)]">{r.clipsFound} klip</span> : <span className="text-[var(--color-text-muted)]">—</span>}
                      {r.caption && <span className="block text-[10px] text-[var(--color-text-muted)]">{r.caption}</span>}
                      {r.director && <span className="block text-[10px] text-[var(--color-text-muted)] truncate max-w-[160px]" title={r.director}>{r.director}</span>}
                      {r.planError && <span className="block text-[10px] text-red-400 line-clamp-2" title={r.planError}>AI: {r.planError}</span>}
                    </td>
                    <td className="px-3 py-2 min-w-[150px]">
                      {r.rendered.total ? (
                        <>
                          {/* the newest rendered clips: hover plays, click opens */}
                          <div className="flex flex-wrap gap-1 max-w-[230px]">
                            {r.rendered.list.map((c) => c.output ? (
                              <a key={c.id} href={c.output} target="_blank" rel="noreferrer" title={c.title}
                                className="block w-7 h-12 rounded overflow-hidden flex-shrink-0" style={{ background: "#111", border: "1px solid var(--color-border)" }}
                                onMouseEnter={(e) => peekClip(c, r.email, e.currentTarget)} onMouseLeave={hidePeek}>
                                {c.poster && (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img src={c.poster} alt="" className="w-full h-full object-cover" />
                                )}
                              </a>
                            ) : (
                              <span key={c.id} title={`${c.title} — ${c.status === "failed" ? "gagal" : "sedang render"}`}
                                className="w-7 h-12 rounded flex items-center justify-center text-[9px] font-bold flex-shrink-0"
                                style={{ border: "1px dashed var(--color-border)", color: c.status === "failed" ? "#f87171" : "#f59e0b" }}>
                                {c.status === "failed" ? "✕" : "…"}
                              </span>
                            ))}
                          </div>
                          <button type="button" onClick={() => { setJobFilter({ id: r.id, title: r.title }); setView("clips"); }}
                            className="mt-1 text-[11px] font-bold underline whitespace-nowrap" style={{ color: "#a78bfa" }} title="Lihat semua klip analisa ini">
                            {r.rendered.done}{r.rendered.total !== r.rendered.done ? ` / ${r.rendered.total}` : ""} klip{r.rendered.total > r.rendered.list.length ? " · lihat semua" : ""}
                          </button>
                        </>
                      ) : <span className="text-[var(--color-text-muted)]">—</span>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-[var(--color-text-secondary)]">{r.account ?? "—"}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <DeleteButton busy={deleting === r.id} onClick={() => void deleteRow("analisa", r)} />
                    </td>
                  </tr>
                );
              })}
              {!shownAnalyses.length && (
                <tr><td colSpan={10} className="px-3 py-8 text-center text-[var(--color-text-muted)]">{loading ? "Memuatkan…" : "Tiada analisa CLIPPER dalam julat ini."}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl" style={{ border: "1px solid var(--color-border)" }}>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-widest text-[var(--color-text-secondary)]" style={{ background: "var(--color-bg-card)" }}>
                {["Masa", "Klien", "Klip", "Status", "Video", "Caj", "Gaya", "AI plan", "Render", "Akaun", "Output", "Tindakan"].map((h) => (
                  <th key={h} className="px-3 py-2 font-bold whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shownClips.map((r) => {
                const age = minsSince(r.created_at);
                const stuck = r.status === "pending" && age > CLIP_STUCK_MIN;
                return (
                  <tr key={r.id} className="align-top border-t" style={{ borderColor: "var(--color-border)" }}>
                    <td className="px-3 py-2 whitespace-nowrap text-[var(--color-text-secondary)]">{formatMY(r.created_at)}</td>
                    <td className="px-3 py-2 text-[var(--color-text-primary)]">{r.email}</td>
                    <td className="px-3 py-2 min-w-[220px] max-w-[340px]">
                      <div className="font-bold text-[var(--color-text-primary)] line-clamp-2" title={r.title}>{r.title}</div>
                      {r.hook && <div className="text-[10px] italic text-[var(--color-text-secondary)] line-clamp-1" title={r.hook}>“{r.hook}”</div>}
                      <div className="text-[10px] text-[var(--color-text-muted)] line-clamp-1" title={r.sourceTitle ?? undefined}>
                        {fmtAt(r.start)}–{fmtAt(r.end)}{r.parts >= 2 ? ` · gabung ${r.parts} bahagian` : ""}{r.sourceTitle ? ` · ${r.sourceTitle}` : ""}
                      </div>
                    </td>
                    <td className="px-3 py-2 min-w-[150px]">
                      {r.status === "done" && <span className="font-bold text-green-500">Siap</span>}
                      {r.status === "failed" && <span className="font-bold text-red-400">Gagal</span>}
                      {r.status === "pending" && (
                        <span className="font-bold" style={{ color: stuck ? "#f87171" : "#f59e0b" }}>
                          {MOTION_STAGE_LABEL[String(r.stage || "queued")] || r.stage || "Dalam giliran"} · {age} min{stuck ? " · tersekat?" : ""}
                        </span>
                      )}
                      {r.error && <span className="block text-[10px] text-red-400 line-clamp-2" title={r.error}>{r.error}</span>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{r.duration === null ? "—" : `${Math.round(r.duration)}s`}</td>
                    <td className="px-3 py-2 whitespace-nowrap">{r.status === "done" ? rm(r.cost) : r.status === "failed" ? "dipulangkan" : <span className="text-[var(--color-text-muted)]">tahan {rm(r.reserved)}</span>}</td>
                    <td className="px-3 py-2 whitespace-nowrap">{r.mode === "captions" ? "Klip + caption" : r.style || "—"}</td>
                    <td className="px-3 py-2 min-w-[150px]">
                      {r.fallback ? <span className="font-bold text-red-400">Caption sahaja (plan gagal)</span>
                        : r.plan ? (
                          <span className="text-[var(--color-text-secondary)]">
                            {r.plan.sec !== null ? `${r.plan.sec}s · ` : ""}{r.plan.overlays ?? 0} sticker · {r.plan.broll ?? 0} B-roll{r.plan.zooms !== null ? ` · ${r.plan.zooms} zoom` : ""}
                            {r.plan.fixes ? <span className="block text-[10px]">{r.plan.fixes} caption dibetulkan</span> : null}
                          </span>
                        ) : <span className="text-[var(--color-text-muted)]">—</span>}
                      {r.director && <span className="block text-[10px] text-[var(--color-text-muted)] truncate max-w-[160px]" title={r.director}>{r.director}</span>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{r.renderSec === null ? "—" : `${Math.round(r.renderSec / 6) / 10} min`}</td>
                    <td className="px-3 py-2 whitespace-nowrap text-[var(--color-text-secondary)]">{r.account ?? "—"}</td>
                    <td className="px-3 py-2">
                      {r.output ? (
                        <a href={r.output} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-bold" style={{ color: "#a78bfa" }}
                          onMouseEnter={(e) => peekClip(r, r.email, e.currentTarget)} onMouseLeave={hidePeek}>
                          {r.poster && (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={r.poster} alt="" className="w-8 h-12 object-cover rounded" />
                          )}
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      ) : "—"}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <DeleteButton busy={deleting === r.id} onClick={() => void deleteRow("klip", r)} />
                    </td>
                  </tr>
                );
              })}
              {!shownClips.length && (
                <tr><td colSpan={12} className="px-3 py-8 text-center text-[var(--color-text-muted)]">{loading ? "Memuatkan…" : "Tiada klip CLIPPER dalam julat ini."}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {peek && <PeekVideo peek={peek} sound={sound} onSound={toggleSound} onEnter={keepPeek} onLeave={hidePeek} />}
    </div>
  );
}
