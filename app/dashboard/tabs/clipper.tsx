"use client";

// CLIPPER tab — a long video → its most viral clips.
//   1. Sumber: a YouTube link (read through Cloudflare WARP — YouTube bot-checks our servers' own IPs), a Google Drive
//      link (≤ 12 GB, server to server), an upload (≤ 1 GB), or TikTok LIVE — one on now (its link: recorded from that
//      moment for the chosen length, until it ends, or until "Berhenti") or a replay (its HLS link, from Seller Center).
//   2. Analisa: a Modal job reads the transcript + "most replayed" (or the voice-energy curve), the master director
//      (Sonnet 5.5) picks the clips (title, hook, score, caption, hashtags) — /api/clipper/*, lib/clipper.ts.
//   3. Studio: tick clips (≤ 50 at once), edit their title / hook / timing, pick how they're made — "Klip + caption",
//      one of the 40 styles, or "🎲 Rawak" (every clip a different style) — and render. Each clip is a History card
//      below (Motion engine: 9:16 reframe around the speaker, captions, HyperFrames). Finished clips download one by
//      one or as a ZIP. "➕ Cari lagi klip" asks the director for more clips from other moments of the same video.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Copy, Download, Flame, Link2, Loader2, Play, Plus, Radio, RotateCw, ScissorsLineDashed, Search, Square, Trash2, Upload, X } from "lucide-react";
import ClipPreview, { ClipBrollEditor, ClipCaptionEditor, brollFixFor, type BrollFix, type CapFix } from "./clipper-preview";
import { MAX_OVERLAY_MEDIA, MAX_OWN_CLIPS, overlayMediaOf, type HookPinChoice, type OverlayMedia, clipKey, clipLength, clipParts, isStitched, partsOverlap, ownClipsOf, overlayNoteOf, overlaySig, type ClipPart, type OverlayStyle, type OwnClip, type VisualMode } from "@/lib/clipper-preview";
import { uploadOwn } from "@/lib/upload-own";
import { LOCK_CAPTION_LOOKS } from "@/lib/motion-manual";
import { CLIPPER_STAGE_LABEL } from "@/lib/clipper-stage";
import { uploadImage } from "@/lib/upload-image";
import { withRetry } from "./motion-photo-picker";
import { uploadToLink } from "@/lib/upload-parts";
import MotionStylePicker from "./motion-style-picker";

/** Most clips one "Jana" starts at once (the render route's MAX_RENDER_CLIPS). */
const MAX_RENDER = 50;

type SrcType = "youtube" | "gdrive" | "upload" | "tiktok" | "tiktoklive";

// a TikTok LIVE on now: tiktok.com/@name(/live), a share link (vt./vm.tiktok.com, tiktok.com/t/…, …/share/live/…) or
// @name (the same forms lib/clipper.ts takes)
const isLivePage = (u: string) => /^(?:https?:\/\/(?:www\.|m\.)?tiktok\.com\/@[\w.-]{2,40}(?:\/live)?\/?(?:[?#].*)?|@[\w.-]{2,40}|https?:\/\/(?:(?:vt|vm)\.tiktok\.com\/[\w-]+|(?:www\.)?tiktok\.com\/t\/[\w-]+|(?:www\.|m\.)?tiktok\.com\/share\/live\/\d+)\/?(?:[?#].*)?)$/i.test(u.trim());
const LIVE_MINUTES: { m: number; label: string }[] = [
  { m: 15, label: "15 min" }, { m: 30, label: "30 min" }, { m: 60, label: "1 jam" }, { m: 120, label: "2 jam" }, { m: 180, label: "3 jam" }, { m: 240, label: "4 jam" },
  { m: 360, label: "6 jam" }, { m: 480, label: "8 jam" }, { m: 600, label: "10 jam" },
];

// "📌 Ambil link LIVE": a bookmark the client drags to Chrome's bookmark bar once. On a Seller Center LIVE Dashboard
// (Replay playing) it finds the replay's HLS playlist among the page's network requests and copies it. First click
// with nothing found: it starts watching the page's requests, so play the Replay and click again.
const LIVE_BOOKMARKLET = "javascript:(()=>{const w=window;w.__plm=w.__plm||new Set();const add=e=>{if(/\\.m3u8/i.test(e.name))w.__plm.add(e.name)};"
  + "performance.getEntriesByType('resource').forEach(add);if(!w.__plmObs){try{performance.setResourceTimingBufferSize(20000)}catch(_){}"
  + "w.__plmObs=new PerformanceObserver(l=>l.getEntries().forEach(add));w.__plmObs.observe({type:'resource',buffered:true})}"
  + "const L=[...w.__plm];const u=L[L.length-1];"
  + "if(!u){alert('PeningLab: tekan PLAY pada video Replay, tunggu 5 saat, kemudian klik butang ini sekali lagi.\\n\\nMasih tiada? Muat semula halaman (F5), klik butang ini sekali, tekan play pada Replay, kemudian klik butang ini lagi.');return}"
  + "const ok=()=>alert('PeningLab: link LIVE sudah disalin (OK).\\nPergi ke PeningLab > Clipper > TikTok LIVE, kemudian tampal (Ctrl+V).');"
  + "navigator.clipboard.writeText(u).then(ok,()=>prompt('PeningLab: salin link LIVE ini (Ctrl+C):',u))})();void 0";
const isLiveLink = (u: string) => /^https:\/\/[^\s]+\.m3u8/i.test(u);
type Clip = {
  start: number; end: number; title: string; hook: string; score: number; reason: string; caption: string;
  hashtags: string[]; quote: string; text: string; interest?: number;
  scores?: { hook: number; flow: number; value: number; payoff: number };
  flash?: { start: number; end: number } | null;
  speakers?: string[];
  visual?: { score: number; note: string };
  /** the client's caption corrections (Studio editor) */
  capFix?: CapFix | null;
  /** the client's own B-roll per headline layout (Studio editor) */
  brollFix?: BrollFix | null;
  /** the "➕ Cari lagi klip" round that found it (none = the first analysis) */
  batch?: number;
  /** a stitched clip: 2–4 moments played in this order (start / end = their span) */
  parts?: ClipPart[];
};
type Render = { id: string; status: string; url: string | null; title: string; start: number | null };
type Job = {
  id: string; status: string; stage: string | null; pct: number | null; error: string | null; created_at: string;
  /** a failed card "🔄 Sambung semula" can start again from where it got to; how often it was (by hand / by itself) */
  canResume?: boolean; resumed?: number; autoResumed?: number;
  source: { type: SrcType; url: string; name?: string; video_id?: string } | null;
  /** a TikTok LIVE on now: the chosen length (s), when "Berhenti" was pressed; rec = seconds recorded so far */
  live?: { max_sec: number; stop_at?: string | null } | null;
  rec?: number | null;
  options: { duration: string; count: string | number } | null;
  analysis: {
    title?: string | null; channel?: string | null; duration: number; thumb?: string | null; video_id?: string | null; language?: string | null;
    media_url?: string | null; heatmap: { start: number; end: number; value: number }[]; summary: string; clips: Clip[]; caption_source?: string;
  } | null;
  renders: Render[];
  /** originality guard: moments of this video already rendered (this analysis or another one of the same video) */
  used?: { start: number; end: number; parts?: ClipPart[]; at: string; job: string }[];
};

const THEME = { primary: "#a855f7", soft: "rgba(168,85,247,0.35)", faint: "rgba(168,85,247,0.08)", gradient: "linear-gradient(135deg,#a855f7,#ec4899)" };
const label = "block text-[10px] uppercase tracking-widest text-[var(--color-text-secondary)] font-bold mb-2";
const inputCls = "w-full px-3 py-2 rounded-lg text-sm bg-[var(--color-bg)] outline-none";
const inputStyle = { border: `1px solid ${THEME.soft}`, color: "var(--color-text)" } as const;
const PREFS_KEY = "clipper-studio";
const STAGE = CLIPPER_STAGE_LABEL;

const on = { background: THEME.gradient, color: "white", boxShadow: `0 4px 12px ${THEME.soft}`, border: "1px solid transparent" };
const off = { background: "var(--color-bg)", border: "1px solid var(--color-border)", color: "var(--color-text-primary)" };
function Chip({ active, onClick, children, title, disabled }: { active: boolean; onClick: () => void; children: React.ReactNode; title?: string; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} title={title} disabled={disabled}
      className="px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold transition-all inline-flex items-center gap-1.5 disabled:opacity-50" style={active ? on : off}>
      {children}
    </button>
  );
}

const ytId = (u: string) => /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(u)?.[1] ?? null;
const fmt = (s: number) => {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), x = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`;
};
/** "1:23", "01:02:03" or "83" → seconds (NaN when it isn't a time) */
const parseTime = (v: string) => {
  const p = v.trim().split(":").map((x) => Number(x));
  if (!p.length || p.some((x) => !Number.isFinite(x) || x < 0)) return NaN;
  return p.reduce((a, x) => a * 60 + x, 0);
};

function readDuration(file: File): Promise<number> {
  return new Promise((res) => {
    const v = document.createElement("video");
    v.preload = "metadata";
    const u = URL.createObjectURL(file);
    v.onloadedmetadata = () => { res(Number(v.duration) || 0); URL.revokeObjectURL(u); };
    v.onerror = () => { res(0); URL.revokeObjectURL(u); };
    v.src = u;
  });
}

function Heatmap({ a, clips, picked, onPick, newest }: { a: NonNullable<Job["analysis"]>; clips: Clip[]; picked: Set<number>; onPick: (i: number) => void; newest: number }) {
  const W = 1000, H = 60;
  const dur = Math.max(1, a.duration || (a.heatmap.length ? a.heatmap[a.heatmap.length - 1].end : 1));
  const pts = a.heatmap.length ? a.heatmap : [];
  const path = pts.length
    ? `M0,${H} ` + pts.map((p) => `L${((((p.start + p.end) / 2) / dur) * W).toFixed(1)},${(H - 4 - p.value * (H - 10)).toFixed(1)}`).join(" ") + ` L${W},${H} Z`
    : "";
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-14 rounded-lg" style={{ background: "rgba(0,0,0,0.25)" }}>
      {path && <path d={path} fill="rgba(168,85,247,0.35)" stroke="#a855f7" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
      {clips.flatMap((c, i) => clipParts(c).map((p, k) => (
        <rect key={`${i}-${k}`} x={(p.start / dur) * W} y={0} width={Math.max(3, ((p.end - p.start) / dur) * W)} height={H}
          // ticked = pink; the latest "➕ Cari lagi klip" round = green; the rest = faint (a stitched clip: each of its moments)
          fill={picked.has(i) ? "rgba(236,72,153,0.45)" : newest && c.batch === newest ? "rgba(34,197,94,0.30)" : "rgba(255,255,255,0.12)"}
          stroke={picked.has(i) ? "#ec4899" : newest && c.batch === newest ? "#22c55e" : "none"}
          style={{ cursor: "pointer" }} onClick={() => onPick(i)}>
          <title>{`${i + 1}. ${c.title} (${fmt(p.start)}–${fmt(p.end)})${isStitched(c) ? ` · momen ${k + 1}/${clipParts(c).length}` : ""}${newest && c.batch === newest ? " · BARU" : ""}`}</title>
        </rect>
      )))}
    </svg>
  );
}

export default function ClipperTab({ projectId }: { projectId?: string }) {
  // ── source + options ──
  const [srcType, setSrcType] = useState<SrcType>("youtube");
  const [link, setLink] = useState("");
  const [file, setFile] = useState<{ name: string; size: number; dur: number; url?: string; pct: number; error?: string } | null>(null);
  const [duration, setDuration] = useState<"15" | "30" | "60" | "auto">("30");
  const [count, setCount] = useState<"auto" | number>("auto");
  const [language, setLanguage] = useState<"auto" | "ms" | "en" | "id">("auto");
  const [focus, setFocus] = useState("");
  const [more, setMore] = useState(false);
  const [rangeFrom, setRangeFrom] = useState("");
  const [rangeTo, setRangeTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // TikTok LIVE: one on now (recorded from now) or a replay; how long to record
  const [ttMode, setTtMode] = useState<"now" | "replay">("now");
  const [liveMin, setLiveMin] = useState(60);
  const [stopping, setStopping] = useState<string | null>(null);

  // ── analyses ──
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [edits, setEdits] = useState<Record<string, Record<number, Partial<Clip>>>>({});
  const [picked, setPicked] = useState<Record<string, number[]>>({});
  const [preview, setPreview] = useState<{ job: string; i: number; part?: number } | null>(null);
  const [played, setPlayed] = useState<string | null>(null); // a finished clip playing inline (render id)
  const [capOpen, setCapOpen] = useState<string | null>(null); // "<job>:<clip index>" whose caption editor is open
  const [brollOpen, setBrollOpen] = useState<string | null>(null); // "<job>:<clip index>" whose B-roll editor is open
  const pendingRef = useRef<Set<string>>(new Set());
  const [copied, setCopied] = useState<string | null>(null);

  // ── studio ──
  // CLIPPER renders "Klip + caption" only (the owner's call, 2026-10-22: no full AI edit / 40-style mode here)
  const mode = "captions" as const;
  const [frame, setFrame] = useState<"face" | "fit" | "center" | "split">("face");
  const [captions, setCaptions] = useState(true);
  const [captionLook, setCaptionLook] = useState<string | undefined>();
  const [captionPos, setCaptionPos] = useState<"low" | "mid">("low");
  const [hookOn, setHookOn] = useState(true);
  // client request 2026-12-03: a longer hook, one overlay layout for every headline, and their own overlay instructions
  const [hookSec, setHookSec] = useState<3 | 5 | 7>(3);
  // "Tajuk hook kekal di atas" (the reference set's pinned hook): auto = the AI's pick per clip
  const [hookPin, setHookPin] = useState<HookPinChoice>("auto");
  const [overlayStyle, setOverlayStyle] = useState<OverlayStyle>("ai");
  const [overlayNote, setOverlayNote] = useState(""); // applied (the preview + render use it)
  const [noteDraft, setNoteDraft] = useState(""); // being typed
  // "🎙️ Suara sahaja" (client request 2026-12-03): the clip's voice under other pictures — every post from one LIVE
  // recording looks different (TikTok "unoriginal content"); roll = "🔄 Tukar B-roll" (another pick)
  const [visual, setVisual] = useState<VisualMode>("speaker");
  const [ownClips, setOwnClips] = useState<OwnClip[]>([]);
  const [roll, setRoll] = useState(0);
  const [ownBusy, setOwnBusy] = useState<number | null>(null); // upload %
  // "B-roll sendiri" under Gaya overlay (client request 2026-12-03): uploaded once, in every clip's B-roll panels
  const [overlayMedia, setOverlayMedia] = useState<OverlayMedia[]>([]);
  const [mediaBusy, setMediaBusy] = useState<number | null>(null); // upload %
  const [music, setMusic] = useState(false);
  const [sfx, setSfx] = useState(true);
  const [jumpcut, setJumpcut] = useState(true);
  const [coldOpen, setColdOpen] = useState(true);
  const [polish, setPolish] = useState(true);
  const [cta, setCta] = useState<"none" | "bag" | "live">("none");
  // "Auto pindah ke Editor" (off by default; the client's choice is remembered on this browser)
  const [autoEditor, setAutoEditorState] = useState(false);
  useEffect(() => { try { setAutoEditorState(localStorage.getItem("pl:auto-editor") === "1"); } catch { /* storage blocked */ } }, []);
  const setAutoEditor = (v: boolean) => { setAutoEditorState(v); try { localStorage.setItem("pl:auto-editor", v ? "1" : "0"); } catch { /* storage blocked */ } };
  const [wmText, setWmText] = useState("");
  const [wmImage, setWmImage] = useState("");
  const [wmBusy, setWmBusy] = useState(false);
  const [rate, setRate] = useState<number | null>(null);
  const [rendering, setRendering] = useState(false);
  const [zipping, setZipping] = useState<string | null>(null);
  // the look: "Klip + caption" | one of the 40 styles for every clip | a different style per clip
  const [styleMode, setStyleMode] = useState<"none" | "one" | "random">("none");
  const [styleId, setStyleId] = useState<string | undefined>();
  // "➕ Cari lagi klip": the analysis being searched, how many to ask for
  const [moreBusy, setMoreBusy] = useState<string | null>(null);
  const [moreCount, setMoreCount] = useState<5 | 10 | 20>(10);
  // messages about the open analysis (shown by the Jana bar, which stays on screen)
  const [jobMsg, setJobMsg] = useState<{ err?: boolean; text: string } | null>(null);
  // "🔄 Sambung semula" on a failed card: the card being started again, and what happened
  const [resuming, setResuming] = useState<string | null>(null);
  const [resumeMsg, setResumeMsg] = useState<{ id: string; err?: boolean; text: string } | null>(null);

  // the studio choices come back next time
  useEffect(() => {
    try {
      const p = JSON.parse(localStorage.getItem(PREFS_KEY) || "null");
      if (p && typeof p === "object") {
        if (["face", "fit", "center", "split"].includes(p.frame)) setFrame(p.frame);
        if (typeof p.captions === "boolean") setCaptions(p.captions);
        if (typeof p.captionLook === "string") setCaptionLook(p.captionLook);
        if (p.captionPos === "mid" || p.captionPos === "low") setCaptionPos(p.captionPos);
        if (typeof p.hookOn === "boolean") setHookOn(p.hookOn);
        if (p.hookSec === 5 || p.hookSec === 7) setHookSec(p.hookSec);
        if (p.hookPin === "on" || p.hookPin === "off") setHookPin(p.hookPin);
        if (["over", "split", "pip"].includes(p.overlayStyle)) setOverlayStyle(p.overlayStyle);
        if (typeof p.overlayNote === "string") { setOverlayNote(overlayNoteOf(p.overlayNote)); setNoteDraft(overlayNoteOf(p.overlayNote)); }
        if (p.visual === "broll" || p.visual === "own") setVisual(p.visual);
        if (Array.isArray(p.ownClips)) setOwnClips(ownClipsOf(p.ownClips));
        if (Array.isArray(p.overlayMedia)) setOverlayMedia(overlayMediaOf(p.overlayMedia));
        if (typeof p.music === "boolean") setMusic(p.music);
        if (typeof p.sfx === "boolean") setSfx(p.sfx);
        if (typeof p.jumpcut === "boolean") setJumpcut(p.jumpcut);
        if (typeof p.coldOpen === "boolean") setColdOpen(p.coldOpen);
        if (typeof p.polish === "boolean") setPolish(p.polish);
        if (typeof p.wmText === "string") setWmText(p.wmText);
        if (typeof p.wmImage === "string") setWmImage(p.wmImage);
        if (["15", "30", "60", "auto"].includes(p.duration)) setDuration(p.duration);
        if (["none", "one", "random"].includes(p.styleMode)) setStyleMode(p.styleMode);
        if (typeof p.styleId === "string") setStyleId(p.styleId);
      }
    } catch { /* private mode */ }
    fetch("/api/motion/rate").then((r) => r.json()).then((d) => setRate(Number(d?.rate) || null)).catch(() => undefined);
  }, []);
  useEffect(() => {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify({ frame, captions, captionLook, captionPos, hookOn, hookSec, hookPin, overlayStyle, overlayNote, overlayMedia, visual, ownClips, music, sfx, jumpcut, coldOpen, polish, wmText, wmImage, duration, styleMode, styleId })); } catch { /* private mode */ }
  }, [frame, captions, captionLook, captionPos, hookOn, hookSec, hookPin, overlayStyle, overlayNote, overlayMedia, visual, ownClips, music, sfx, jumpcut, coldOpen, polish, wmText, wmImage, duration, styleMode, styleId]);
  const osig = overlaySig(overlayStyle, overlayNote);
  const overlay = { style: overlayStyle, note: overlayNote, hook_sec: hookSec, media: overlayStyle === "over" ? [] : overlayMedia };

  // ── the analyses list (polled while something runs) ──
  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/clipper/jobs${projectId ? `?project_id=${projectId}` : ""}`, { cache: "no-store" });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error || "Gagal muat analisa");
      const list: Job[] = d.jobs || [];
      setJobs(list);
      setOpenId((cur) => cur ?? list.find((j) => j.status === "done" && j.analysis?.clips?.length)?.id ?? list[0]?.id ?? null);
    } catch (e: any) {
      setJobs((j) => j ?? []);
      setError(e?.message || "Gagal muat analisa");
    }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);
  const live = !!jobs?.some((j) => j.status === "pending" || j.renders.some((r) => r.status === "pending"));
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void load(), 6000);
    return () => clearInterval(t);
  }, [live, load]);
  // a clip that finishes while the page is open: its player opens in the clip's card
  useEffect(() => {
    const now = new Set<string>();
    let done: { job: string; id: string } | null = null;
    for (const j of jobs ?? []) {
      for (const r of j.renders) {
        if (r.status === "pending") now.add(r.id);
        else if (r.status === "done" && r.url && pendingRef.current.has(r.id)) done = { job: j.id, id: r.id };
      }
    }
    pendingRef.current = now;
    if (done) {
      setOpenId(done.job);
      setPlayed(done.id);
      setNotice(now.size ? `✅ Satu klip siap — main terus di kad klip. ${now.size} lagi sedang dijana.` : "✅ Klip siap — main terus di kad klip, atau muat turun.");
    }
  }, [jobs]);
  // a newly finished analysis: its 3 best clips start ticked
  useEffect(() => {
    for (const j of jobs ?? []) {
      if (j.status === "done" && j.analysis?.clips?.length && !picked[j.id]) {
        setPicked((p) => (p[j.id] ? p : { ...p, [j.id]: j.analysis!.clips.slice(0, 3).map((_, i) => i) }));
      }
    }
  }, [jobs, picked]);

  // ── upload ──
  const abortRef = useRef<AbortController | null>(null);
  async function pickFile(f: File | null) {
    setError(null);
    if (!f) return;
    if (!/^video\//.test(f.type) && !/\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name)) return setError("Pilih fail video.");
    if (f.size > 1024 * 1024 * 1024) return setError("Video terlalu besar (maks 1GB) — guna pautan YouTube / Google Drive untuk video lebih besar.");
    const dur = await readDuration(f);
    setFile({ name: f.name, size: f.size, dur, pct: 0 });
    try {
      // every try gets its own link: the Modal accounts take turns, and a retry skips the one that just failed
      let failedHost = "";
      const url = await withRetry(async () => {
        const r = await fetch("/api/motion/upload-url", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: f.name, size: f.size, kind: "clip", avoid: failedHost || undefined }) })
          .catch(() => { throw Object.assign(new Error("Upload gagal — semak sambungan internet."), { retry: true }); });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d?.upload_url) throw Object.assign(new Error(d?.error || "Tak dapat link upload"), { retry: r.status >= 500 });
        const host = (() => { try { return new URL(d.upload_url).host; } catch { return ""; } })();
        // in parts (a single long POST is cut by Modal at 150 s — a 1 GB source never finished on a normal line)
        const ac = new AbortController();
        abortRef.current = ac;
        return uploadToLink(d.upload_url, f, (pct) => setFile((x) => (x ? { ...x, pct: Math.min(99, pct) } : x)), ac.signal)
          .catch((e) => { failedHost = host; throw e; });
      });
      setFile((x) => (x ? { ...x, url, pct: 100 } : x));
    } catch (e: any) {
      setFile((x) => (x ? { ...x, error: e?.message || "Upload gagal" } : x));
    }
  }

  // ── analyse ──
  async function analyse() {
    setError(null);
    setNotice(null);
    let source: { type: SrcType; url: string; name?: string };
    const recordLive = srcType === "tiktok" && ttMode === "now";
    if (srcType === "upload") {
      if (!file?.url) return setError(file ? "Tunggu upload siap dulu." : "Pilih video untuk diupload.");
      source = { type: "upload", url: file.url, name: file.name };
    } else if (recordLive) {
      const u = link.trim();
      if (!u) return setError("Tampal link LIVE yang sedang berjalan (tiktok.com/@nama/live, link Share, atau @nama).");
      if (/\.m3u8/i.test(u)) return setError("Itu link replay — pilih \"Replay\" di atas untuk LIVE yang sudah tamat.");
      if (!isLivePage(u)) return setError("Link LIVE tidak sah — tampal tiktok.com/@nama/live, link Share dari TikTok, atau @nama.");
      source = { type: "tiktoklive", url: u };
    } else {
      const u = link.trim();
      if (!u) return setError(srcType === "youtube" ? "Tampal pautan YouTube." : srcType === "tiktok" ? "Tampal link replay LIVE (dari butang 📌 Ambil link LIVE)." : "Tampal pautan Google Drive.");
      if (srcType === "youtube" && !ytId(u)) return setError("Pautan YouTube tidak sah.");
      if (srcType === "gdrive" && !/drive\.google\.com|docs\.google\.com/.test(u)) return setError("Tampal pautan fail Google Drive (drive.google.com/file/d/…).");
      if (srcType === "tiktok" && !isLiveLink(u)) return setError("Itu bukan link replay LIVE — guna butang 📌 Ambil link LIVE pada halaman LIVE Dashboard, kemudian tampal di sini.");
      source = srcType === "tiktok"
        ? { type: "tiktok", url: u, name: `TikTok LIVE ${new Date().toLocaleDateString("ms-MY", { day: "numeric", month: "short", year: "numeric" })}` }
        : { type: srcType, url: u };
    }
    let range: { start: number; end: number } | null = null;
    if (more && (rangeFrom.trim() || rangeTo.trim())) {
      const s = parseTime(rangeFrom || "0"), e = parseTime(rangeTo);
      if (!Number.isFinite(s) || !Number.isFinite(e) || e - s < 20) return setError("Julat masa tidak sah (contoh 1:30 hingga 25:00, sekurang-kurangnya 20 saat).");
      range = { start: s, end: e };
    }
    setBusy(true);
    try {
      const r = await fetch("/api/clipper/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source, options: { duration, count, focus: focus.trim() || undefined, range, language },
          ...(recordLive ? { live: { minutes: liveMin } } : {}), project_id: projectId }),
      });
      const d = await r.json();
      if (!r.ok || !d?.ok) throw new Error(d?.error || "Gagal mula analisa");
      setNotice(recordLive
        ? `🔴 Rakaman LIVE bermula — sehingga ${LIVE_MINUTES.find((x) => x.m === liveMin)?.label ?? `${liveMin} min`}, atau sampai LIVE tamat. Tekan "Berhenti & jana klip" bila-bila masa; klip siap beberapa minit selepas rakaman berhenti.`
        : `🔍 Analisa bermula — AI baca transkrip & ${srcType === "youtube" ? "data \"most replayed\"" : "tenaga suara"}, kemudian pilih klip paling viral (biasanya 1–4 minit; video 2–3 jam lebih lama).`);
      setOpenId(d.id);
      setLink("");
      setFile(null);
      await load();
    } catch (e: any) {
      setError(e?.message || "Gagal mula analisa");
    } finally {
      setBusy(false);
    }
  }

  // a LIVE being recorded: stop now — the clips are made from what's recorded
  async function stopLive(id: string) {
    if (!confirm("Berhenti rakam sekarang dan jana klip daripada rakaman setakat ini?")) return;
    setStopping(id);
    try {
      const r = await fetch("/api/clipper/live-stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d?.ok) throw new Error(d?.error || "Gagal hentikan rakaman");
      setNotice("⏹ Rakaman dihentikan — AI sedang pilih klip daripada rakaman ini.");
      await load();
    } catch (e: any) {
      setError(e?.message || "Gagal hentikan rakaman");
    } finally {
      setStopping(null);
    }
  }

  async function removeJob(id: string) {
    if (!confirm("Padam analisa ini? (Klip yang sudah dijana kekal dalam History.)")) return;
    await fetch(`/api/clipper/jobs?id=${id}`, { method: "DELETE" }).catch(() => undefined);
    setJobs((js) => (js ?? []).filter((j) => j.id !== id));
    if (openId === id) setOpenId(null);
  }

  // ── the open analysis ──
  const job = useMemo(() => jobs?.find((j) => j.id === openId) ?? null, [jobs, openId]);
  const clipsOf = (j: Job): Clip[] => (j.analysis?.clips ?? []).map((c, i) => ({ ...c, ...(edits[j.id]?.[i] ?? {}) }));
  const clips = job ? clipsOf(job) : [];
  const pickSet = new Set(job ? picked[job.id] ?? [] : []);
  const editClip = (i: number, patch: Partial<Clip>) => job && setEdits((e) => ({ ...e, [job.id]: { ...(e[job.id] ?? {}), [i]: { ...(e[job.id]?.[i] ?? {}), ...patch } } }));
  const togglePick = (i: number) => {
    if (!job) return;
    const cur = new Set(picked[job.id] ?? []);
    if (cur.has(i)) cur.delete(i);
    else if (cur.size >= MAX_RENDER) return setJobMsg({ err: true, text: `Maksimum ${MAX_RENDER} klip sekali jana — nyahpilih satu dulu.` });
    else cur.add(i);
    setPicked((p) => ({ ...p, [job.id]: [...cur].sort((a, b) => a - b) }));
  };
  // "Pilih semua": every clip, or the 50 best when the analysis has more
  const pickAll = () => {
    if (!job) return;
    const all = clips.map((c, i) => ({ i, s: c.score })).sort((a, b) => b.s - a.s).slice(0, MAX_RENDER).map((x) => x.i).sort((a, b) => a - b);
    setPicked((p) => ({ ...p, [job.id]: all }));
    if (clips.length > MAX_RENDER) setJobMsg({ text: `${MAX_RENDER} klip terbaik dipilih (maksimum sekali jana).` });
  };
  // the latest "➕ Cari lagi klip" round of the open analysis (0 = none yet)
  const newest = Math.max(0, ...clips.map((c) => Number(c.batch) || 0));
  const nudge = (i: number, which: "start" | "end", by: number) => {
    const c = clips[i];
    const dur = job?.analysis?.duration || Infinity;
    const v = Math.round(Math.max(0, Math.min(dur, c[which] + by)) * 10) / 10;
    if (which === "start" && c.end - v < 3) return;
    if (which === "end" && v - c.start < 3) return;
    editClip(i, { [which]: v } as Partial<Clip>);
  };
  const selClips = clips.filter((_, i) => pickSet.has(i));
  // ── originality guard (TikTok "unoriginal content"): how much of each clip was already rendered, and ticked clips
  //    that share moments with each other ──
  const usedOf = (c: Clip) => {
    const len = Math.max(1, clipLength(c));
    let max = 0, full = 0;
    for (const u of job?.used ?? []) {
      const r = partsOverlap(c, u) / len;
      if (r > max) max = r;
      if (r >= 0.9) full++;
    }
    return { pct: Math.round(max * 100), full };
  };
  const clashes: [number, number][] = [];
  {
    const sel = clips.map((c, i) => ({ c, i })).filter(({ i }) => pickSet.has(i));
    for (let a = 0; a < sel.length; a++) for (let b = a + 1; b < sel.length; b++) if (partsOverlap(sel[a].c, sel[b].c) > 1) clashes.push([sel[a].i, sel[b].i]);
  }
  // keep the stronger clip of every overlapping pair
  const dropClashes = () => {
    if (!job) return;
    const drop = new Set<number>();
    for (const [a, b] of clashes) if (!drop.has(a) && !drop.has(b)) drop.add(clips[a].score >= clips[b].score ? b : a);
    setPicked((p) => ({ ...p, [job.id]: [...pickSet].filter((i) => !drop.has(i)) }));
    setJobMsg({ text: `${drop.size} klip yang bertindih dibuang dari pilihan — setiap klip kini momen berbeza.` });
  };
  const selSec = selClips.reduce((a, c) => a + Math.ceil(clipLength(c)), 0);
  const estimate = rate ? Math.round(selSec * rate * 100) / 100 : null;
  const renderOf = (c: Clip) => job?.renders.filter((r) => r.start !== null && Math.abs((r.start as number) - c.start) < 0.05) ?? [];
  const doneRenders = job?.renders.filter((r) => r.status === "done" && r.url) ?? [];

  async function render() {
    if (!job) return;
    setError(null);
    setNotice(null);
    setJobMsg(null);
    if (!selClips.length) return setJobMsg({ err: true, text: "Tick sekurang-kurangnya satu klip." });
    if (selClips.length > MAX_RENDER) return setJobMsg({ err: true, text: `Maksimum ${MAX_RENDER} klip sekali jana.` });
    if (styleMode === "one" && !styleId) return setJobMsg({ err: true, text: "Pilih satu style dulu (atau 🎲 Rawak)." });
    if (visual === "own" && !ownClips.length) return setJobMsg({ err: true, text: "Upload sekurang-kurangnya satu video anda untuk 🎞️ Suara + video saya." });
    setRendering(true);
    try {
      const r = await fetch("/api/clipper/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job_id: job.id,
          project_id: projectId,
          clips: selClips.map((c) => ({
            start: c.start, end: c.end, title: c.title, hook: c.hook, flash: isStitched(c) ? null : c.flash ?? null,
            ...(isStitched(c) ? { parts: c.parts } : {}),
            // the caption corrections, when made on this very clip (not before a start / end nudge)
            ...(c.capFix && c.capFix.key === clipKey(c.start, c.end)
              ? { caption_fix: { words: c.capFix.words, fix: Object.entries(c.capFix.fix).map(([k, v]) => [Number(k), v]) } } : {}),
            // the client's own B-roll, when chosen for this very clip (under the overlay choice it was made on)
            ...((): { broll_fix?: object[] } => {
              const items = brollFixFor(c.brollFix, clipKey(c.start, c.end), osig);
              return items ? { broll_fix: Object.entries(items).map(([k, v]) => ({ i: Number(k), ...v })) } : {};
            })(),
          })),
          settings: { mode, style_mode: styleMode, ...(styleMode === "one" ? { style_id: styleId } : {}),
            frame, captions, captionLook, captionPos, hook: hookOn, hook_sec: hookSec, hook_pin: hookPin, overlay_style: overlayStyle, overlay_note: overlayNote,
            ...(overlayMedia.length && overlayStyle !== "over" ? { overlay_media: overlayMedia } : {}),
            ...(visual !== "speaker" ? { visual: { mode: visual, own: ownClips, roll } } : {}),
            music, sfx, jumpcut, coldOpen, polish, cta, auto_editor: autoEditor, watermark: { text: wmText.trim() || undefined, image: wmImage || undefined } },
        }),
      });
      const d = await r.json();
      if (!r.ok || !d?.ok) throw new Error(d?.error || "Gagal mula render");
      const styled = styleMode === "random" ? " · setiap klip style berbeza" : styleMode === "one" ? " · dalam style pilihan anda" : "";
      setJobMsg({ text: `🎬 ${d.ids.length} klip sedang dijana serentak${styled}${d.failed?.length ? ` (${d.failed.length} gagal dimulakan)` : ""} — setiap klip boleh dimainkan terus di kadnya bila siap.${d.notice ? ` ${d.notice}` : ""}` });
      window.dispatchEvent(new CustomEvent("history:refresh"));
      await load();
    } catch (e: any) {
      setJobMsg({ err: true, text: e?.message || "Gagal mula render" });
    } finally {
      setRendering(false);
    }
  }

  // "🔄 Sambung semula": a failed card goes on from the step it reached (what it already downloaded / transcribed is
  // not done again); the fee is held again and given back if it fails
  async function resumeJob(j: Job) {
    setResumeMsg(null);
    setResuming(j.id);
    try {
      const r = await fetch("/api/clipper/resume", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job_id: j.id }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d?.ok) throw new Error(d?.error || "Gagal sambung analisa — cuba lagi.");
      setResumeMsg({ id: j.id, text: "🔄 Analisa disambung dari langkah terakhir — kad ini akan dikemas kini sendiri." });
      await load();
    } catch (e: any) {
      setResumeMsg({ id: j.id, err: true, text: e?.message || "Gagal sambung analisa — cuba lagi." });
    } finally {
      setResuming(null);
    }
  }

  // "➕ Cari lagi klip": the director reads the same video again for other moments (1–4 min); the new clips join the list
  async function findMore(j: Job) {
    setJobMsg(null);
    setMoreBusy(j.id);
    try {
      const r = await fetch("/api/clipper/more", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job_id: j.id, count: moreCount }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d?.ok) throw new Error(d?.error || "Gagal cari klip baru — cuba lagi.");
      setJobMsg(d.added
        ? { text: `✨ ${d.added} klip baru ditambah (tanda BARU, hijau pada graf) — momen lain daripada klip sebelum ini.` }
        : { text: d.notice || "AI tidak jumpa momen kuat lain dalam video ini." });
      await load();
    } catch (e: any) {
      setJobMsg({ err: true, text: e?.message || "Gagal cari klip baru — cuba lagi." });
    } finally {
      setMoreBusy(null);
    }
  }

  async function zip(j: Job) {
    const ids = j.renders.filter((r) => r.status === "done" && r.url).map((r) => r.id);
    if (!ids.length) return;
    setZipping(j.id);
    setError(null);
    try {
      const r = await fetch("/api/clipper/zip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) });
      const d = await r.json();
      if (!r.ok || !d?.url) throw new Error(d?.error || "ZIP gagal");
      window.open(d.url, "_blank");
    } catch (e: any) {
      setError(e?.message || "ZIP gagal");
    } finally {
      setZipping(null);
    }
  }

  // "Suara + video saya": the client's own videos (each measured here, then kept on our storage)
  async function addOwnClips(files: File[]) {
    const room = MAX_OWN_CLIPS - ownClips.length;
    if (room <= 0) return setJobMsg({ err: true, text: `Maksimum ${MAX_OWN_CLIPS} video.` });
    const got: OwnClip[] = [];
    try {
      for (const f of files.slice(0, room)) {
        if (!/^video\//.test(f.type) && !/\.(mp4|mov|m4v|webm)$/i.test(f.name)) throw new Error("Pilih fail video (MP4 / MOV / WEBM).");
        const dur = await new Promise<number>((res) => {
          const v = document.createElement("video");
          const u = URL.createObjectURL(f);
          const done = (n: number) => { URL.revokeObjectURL(u); res(n); };
          v.preload = "metadata";
          v.onloadedmetadata = () => done(Number.isFinite(v.duration) ? v.duration : 0);
          v.onerror = () => done(0);
          setTimeout(() => done(0), 8000);
          v.src = u;
        });
        if (dur && dur < 2) throw new Error(`"${f.name}" terlalu pendek (minimum 2 saat).`);
        setOwnBusy(0);
        const r = await uploadOwn(f, (n) => setOwnBusy(n), "clipper");
        got.push({ url: r.url, dur: Math.round((dur || 10) * 10) / 10 });
      }
    } catch (e: any) {
      setJobMsg({ err: true, text: e?.message || "Upload video gagal" });
    } finally {
      setOwnBusy(null);
      if (got.length) { setOwnClips((cur) => ownClipsOf([...cur, ...got])); setVisual("own"); }
    }
  }

  // "B-roll sendiri" (Gaya overlay): the client's pictures / videos, kept on our storage, in every clip's B-roll panels
  async function addOverlayMedia(files: File[]) {
    const room = MAX_OVERLAY_MEDIA - overlayMedia.length;
    if (room <= 0) return setJobMsg({ err: true, text: `Maksimum ${MAX_OVERLAY_MEDIA} fail B-roll.` });
    const got: OverlayMedia[] = [];
    try {
      for (const f of files.slice(0, room)) {
        setMediaBusy(0);
        const r = await uploadOwn(f, (n) => setMediaBusy(n), "clipper");
        got.push(r.video ? { url: r.url, video: true } : { url: r.url });
      }
    } catch (e: any) {
      setJobMsg({ err: true, text: e?.message || "Upload B-roll gagal" });
    } finally {
      setMediaBusy(null);
      if (got.length) {
        setOverlayMedia((cur) => overlayMediaOf([...cur, ...got]));
        if (overlayStyle === "over") setOverlayStyle("ai"); // "Atas muka sahaja" has no B-roll panel
      }
    }
  }

  async function pickLogo(f: File | null) {
    if (!f) return;
    setWmBusy(true);
    try {
      const r = await uploadImage(f);
      setWmImage(r.url);
    } catch (e: any) {
      setError(e?.message || "Upload logo gagal");
    } finally {
      setWmBusy(false);
    }
  }

  const copy = async (key: string, text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(key); setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500); } catch { /* blocked */ }
  };

  const yid = srcType === "youtube" ? ytId(link) : null;
  const canAnalyse = srcType === "upload" ? !!file?.url : !!link.trim();

  return (
    <div className="space-y-4 mb-6">
      {/* ── 1. source ── */}
      <div className="rounded-2xl p-4 sm:p-5 space-y-4" style={{ background: "var(--color-bg-elevated, var(--color-bg))", border: "1px solid var(--color-border)" }}>
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" style={{ background: THEME.gradient }}>
            <ScissorsLineDashed className="w-5 h-5 text-white" />
          </div>
          <div>
            <h2 className="text-base font-extrabold text-[var(--color-text-primary)]">CLIPPER — video panjang jadi klip viral</h2>
            <p className="text-[11px] text-[var(--color-text-secondary)] leading-snug mt-0.5">
              Tampal pautan YouTube / TikTok LIVE (sedang live atau replay) atau upload video. AI (Sonnet 5.5) baca transkrip &amp; data &quot;most replayed&quot;, pilih momen paling viral,
              kemudian jana klip 9:16 — kamera ikut muka penutur, caption animasi, kata kunci berwarna &amp; hook. Pratonton gaya dahulu, kemudian jana.
            </p>
          </div>
        </div>

        {/* sources: YouTube, TikTok LIVE replay, Upload (Google Drive hidden from the picker, 2026-10-22 — its code
            path stays for analyses already made from it) */}
        <div className="grid grid-cols-3 gap-2">
          <Chip active={srcType === "youtube"} onClick={() => setSrcType("youtube")}><Play className="w-3.5 h-3.5" />YouTube</Chip>
          <Chip active={srcType === "tiktok"} onClick={() => setSrcType("tiktok")}><Radio className="w-3.5 h-3.5" />TikTok LIVE</Chip>
          <Chip active={srcType === "upload"} onClick={() => setSrcType("upload")}><Upload className="w-3.5 h-3.5" />Upload</Chip>
        </div>

        {srcType === "tiktok" && (
          <div className="grid grid-cols-2 gap-2">
            <Chip active={ttMode === "now"} onClick={() => setTtMode("now")}>🔴 Sedang LIVE sekarang</Chip>
            <Chip active={ttMode === "replay"} onClick={() => setTtMode("replay")}>⏮ Replay (LIVE sudah tamat)</Chip>
          </div>
        )}

        {srcType === "tiktok" && ttMode === "now" && (
          <div className="rounded-xl p-3 space-y-2.5 text-[11px] leading-snug" style={{ background: THEME.faint, border: `1px solid ${THEME.soft}` }}>
            <div className="text-xs font-extrabold text-[var(--color-text-primary)]">Klip terus dari LIVE yang sedang berjalan</div>
            <ol className="list-decimal pl-4 space-y-1 text-[var(--color-text-secondary)]">
              <li>Buka LIVE itu di TikTok → <b>Share</b> → <b>Copy link</b> (atau taip <b>tiktok.com/@nama/live</b>, atau <b>@nama</b> sahaja).</li>
              <li>Tampal di bawah, pilih berapa lama nak rakam, tekan <b>Analisa</b>.</li>
              <li>Kami rakam LIVE <b>mulai saat itu</b>. Bila masa cukup, LIVE tamat, atau anda tekan <b>Berhenti &amp; jana klip</b> — AI terus pilih klip paling viral.</li>
            </ol>
            <div>
              <div className={label}>Rakam selama</div>
              <div className="flex flex-wrap gap-1.5">
                {LIVE_MINUTES.map((x) => <Chip key={x.m} active={liveMin === x.m} onClick={() => setLiveMin(x.m)}>{x.label}</Chip>)}
              </div>
            </div>
            <p className="text-[10px] text-[var(--color-text-muted)]">Bahagian LIVE sebelum anda tekan Analisa tidak termasuk — untuk seluruh LIVE, guna <b>Replay</b> selepas LIVE tamat.</p>
            <p className="text-[10px] text-[var(--color-text-muted)]">Lebih 4 jam? Rakaman dipecah automatik kepada beberapa <b>Bahagian</b> (maks 4 jam setiap satu) — setiap bahagian dianalisa serentak dan keluar sebagai kad sendiri.</p>
          </div>
        )}

        {srcType === "tiktok" && ttMode === "replay" && (
          <div className="rounded-xl p-3 space-y-2 text-[11px] leading-snug" style={{ background: THEME.faint, border: `1px solid ${THEME.soft}` }}>
            <div className="text-xs font-extrabold text-[var(--color-text-primary)]">Cara ambil link replay LIVE (Seller Center) — setup sekali, kemudian 2 klik</div>
            <ol className="list-decimal pl-4 space-y-1.5 text-[var(--color-text-secondary)]">
              <li>
                <b>Sekali sahaja:</b> seret butang ini ke <b>bookmark bar</b> Chrome (tekan <b>Ctrl+Shift+B</b> jika bookmark bar tak nampak):{" "}
                <a ref={(el) => { if (el) el.setAttribute("href", LIVE_BOOKMARKLET); }} draggable
                  onClick={(e) => { e.preventDefault(); setNotice("Seret butang 📌 Ambil link LIVE ke bookmark bar Chrome (jangan klik di sini) — kemudian klik bookmark itu pada halaman LIVE Dashboard."); }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-white font-extrabold cursor-grab align-middle" style={{ background: THEME.gradient }}>
                  📌 Ambil link LIVE
                </a>
              </li>
              <li>Buka <b>Seller Center → LIVE → Performance</b>, klik gambar LIVE yang anda mahu (atau butang <b>LIVE dashboard</b>).</li>
              <li>Pada panel <b>Replay</b> di sebelah kanan, tekan <b>play</b> dan tunggu ~5 saat.</li>
              <li>Klik bookmark <b>📌 Ambil link LIVE</b> — link replay disalin automatik.</li>
              <li>Kembali ke sini, tampal (<b>Ctrl+V</b>) dalam kotak di bawah, kemudian tekan <b>Analisa</b>.</li>
            </ol>
            <p className="text-[10px] text-[var(--color-text-muted)]">
              Link sah ~30 hari selepas LIVE. LIVE sampai 80 jam — lebih 4 jam dipecah automatik kepada beberapa <b>Bahagian</b> (kad sendiri, dianalisa serentak). Tak boleh seret?{" "}
              <button type="button" className="underline font-bold" style={{ color: THEME.primary }}
                onClick={() => { navigator.clipboard.writeText(LIVE_BOOKMARKLET).then(() => setNotice("Kod butang disalin — klik kanan bookmark bar → Add page → nama \"Ambil link LIVE\", tampal kod dalam URL → Save."), () => undefined); }}>
                Salin kod butang
              </button>{" "}
              → klik kanan bookmark bar → <i>Add page</i> → tampal dalam URL.
            </p>
          </div>
        )}

        {srcType !== "upload" ? (
          <div className="space-y-2">
            <label className={label}>{srcType === "youtube" ? "Pautan video YouTube" : srcType === "tiktok" ? (ttMode === "now" ? "Link LIVE yang sedang berjalan" : "Link replay TikTok LIVE") : "Pautan fail Google Drive"}</label>
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-[var(--color-bg)]" style={{ border: `1px solid ${THEME.soft}` }}>
              <Link2 className="w-4 h-4 shrink-0" style={{ color: THEME.primary }} />
              <input className="w-full bg-transparent outline-none text-sm text-[var(--color-text)]" value={link} onChange={(e) => setLink(e.target.value)}
                placeholder={srcType === "youtube" ? "https://www.youtube.com/watch?v=…  /  https://youtu.be/…"
                  : srcType === "tiktok" ? (ttMode === "now" ? "https://www.tiktok.com/@nama/live  /  https://vt.tiktok.com/…  /  @nama" : "Tampal link dari butang 📌 Ambil link LIVE (…m3u8…)")
                  : "https://drive.google.com/file/d/…/view"} />
              {link && <button type="button" onClick={() => setLink("")} aria-label="Kosongkan"><X className="w-4 h-4 text-[var(--color-text-muted)]" /></button>}
            </div>
            {srcType === "gdrive" && <p className="text-[10px] text-[var(--color-text-muted)]">Fail video mesti dikongsi &quot;Anyone with the link&quot; (Share → General access). Sesuai untuk video besar / panjang (sehingga 20GB, 10 jam — lebih 4 jam dipecah automatik kepada beberapa Bahagian).</p>}
            {yid && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={`https://i.ytimg.com/vi/${yid}/mqdefault.jpg`} alt="" className="w-48 rounded-lg" style={{ border: "1px solid var(--color-border)" }} />
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <label className={label}>Video (maks 1GB)</label>
            {!file ? (
              <label className="relative flex flex-col items-center justify-center gap-1.5 py-6 rounded-xl border border-dashed cursor-pointer text-[12px] font-bold"
                style={{ borderColor: THEME.soft, color: "var(--color-text-secondary)" }}>
                <Upload className="w-6 h-6" style={{ color: THEME.primary }} />
                Pilih video panjang (podcast, live, webinar…)
                <input type="file" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv" className="absolute inset-0 opacity-0 cursor-pointer"
                  onChange={(e) => { void pickFile(e.target.files?.[0] ?? null); e.target.value = ""; }} />
              </label>
            ) : (
              <div className="rounded-xl p-3 flex items-center gap-3" style={{ border: "1px solid var(--color-border)", background: "var(--color-bg)" }}>
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-bold text-[var(--color-text-primary)] truncate">{file.name}</div>
                  <div className="text-[10px] text-[var(--color-text-muted)]">{(file.size / 1024 / 1024).toFixed(0)} MB · {fmt(file.dur)}</div>
                  {file.error ? <div className="text-[10px] text-red-400">{file.error}</div> : (
                    <div className="h-1.5 rounded-full mt-1.5 overflow-hidden" style={{ background: "var(--color-border)" }}>
                      <div className="h-full rounded-full transition-all" style={{ width: `${file.pct}%`, background: THEME.gradient }} />
                    </div>
                  )}
                </div>
                <span className="text-[11px] font-bold" style={{ color: file.url ? "#22c55e" : THEME.primary }}>{file.url ? "✓ Siap" : `${file.pct}%`}</span>
                <button type="button" onClick={() => { abortRef.current?.abort(); setFile(null); }} aria-label="Buang"><X className="w-4 h-4 text-[var(--color-text-muted)]" /></button>
              </div>
            )}
          </div>
        )}

        <div className="grid sm:grid-cols-2 gap-4">
          <div>
            <label className={label}>Panjang klip</label>
            <div className="flex flex-wrap gap-1.5">
              {(["15", "30", "60", "auto"] as const).map((d) => (
                <Chip key={d} active={duration === d} onClick={() => setDuration(d)}>{d === "auto" ? "✨ Auto (15–90s)" : `~${d}s`}</Chip>
              ))}
            </div>
          </div>
          <div>
            <label className={label}>Bilangan klip</label>
            <div className="flex flex-wrap gap-1.5">
              {(["auto", 3, 5, 8, 10, 15, 20, 30, 50] as const).map((n) => (
                <Chip key={String(n)} active={count === n} onClick={() => setCount(n)}>{n === "auto" ? "✨ Auto" : n}</Chip>
              ))}
            </div>
          </div>
        </div>

        <button type="button" onClick={() => setMore((v) => !v)} className="flex items-center gap-1.5 text-[11px] font-extrabold" style={{ color: THEME.primary }}>
          <ChevronDown className="w-4 h-4 transition-transform" style={{ transform: more ? "rotate(180deg)" : "none" }} />
          Lagi pilihan — fokus topik, julat masa, bahasa
        </button>
        {more && (
          <div className="space-y-3">
            <div>
              <label className={label}>Fokus (optional)</label>
              <input className={inputCls} style={inputStyle} value={focus} maxLength={300} onChange={(e) => setFocus(e.target.value)}
                placeholder="cth. bahagian tentang duit / tips bisnes / momen lucu" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={label}>Dari (optional)</label>
                <input className={inputCls} style={inputStyle} value={rangeFrom} onChange={(e) => setRangeFrom(e.target.value)} placeholder="0:00" />
              </div>
              <div>
                <label className={label}>Hingga</label>
                <input className={inputCls} style={inputStyle} value={rangeTo} onChange={(e) => setRangeTo(e.target.value)} placeholder="cth. 45:00" />
              </div>
            </div>
            <div>
              <label className={label}>Bahasa video</label>
              <div className="flex flex-wrap gap-1.5">
                {([["auto", "✨ Auto"], ["ms", "Melayu"], ["en", "English"], ["id", "Indonesia"]] as const).map(([k, l]) => (
                  <Chip key={k} active={language === k} onClick={() => setLanguage(k)}>{l}</Chip>
                ))}
              </div>
            </div>
          </div>
        )}

        {error && <div className="text-xs text-red-400 font-bold">{error}</div>}
        {notice && <div className="text-xs font-bold" style={{ color: THEME.primary }}>{notice}</div>}
        <button type="button" onClick={() => void analyse()} disabled={busy || !canAnalyse}
          className="w-full py-3 rounded-xl text-sm font-extrabold text-white disabled:opacity-50 inline-flex items-center justify-center gap-2" style={{ background: THEME.gradient }}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />} Analisa &amp; cari klip viral
        </button>
      </div>

      {/* ── 2. analyses ── */}
      {jobs === null ? (
        <div className="text-xs text-[var(--color-text-muted)] inline-flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Memuat analisa…</div>
      ) : jobs.length > 0 && (
        <div className="space-y-2">
          <div className={label} style={{ marginBottom: 0 }}>Analisa</div>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {jobs.map((j) => {
              const a = j.analysis;
              const title = a?.title || j.source?.name || j.source?.url || "Video";
              const thumb = a?.thumb || (j.source?.video_id ? `https://i.ytimg.com/vi/${j.source.video_id}/mqdefault.jpg` : null);
              const active = j.id === openId;
              return (
                <button key={j.id} type="button" onClick={() => setOpenId(j.id)} className="shrink-0 w-56 text-left rounded-xl overflow-hidden"
                  style={{ border: active ? `2px solid ${THEME.primary}` : "1px solid var(--color-border)", background: "var(--color-bg)" }}>
                  <div className="relative h-24 bg-black/40">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {thumb && <img src={thumb} alt="" className="absolute inset-0 w-full h-full object-cover" />}
                    <span className="absolute top-1.5 left-1.5 text-[10px] font-extrabold px-1.5 py-0.5 rounded-md text-white"
                      style={{ background: j.status === "done" ? "rgba(34,197,94,0.9)" : j.status === "failed" ? "rgba(239,68,68,0.9)" : "rgba(168,85,247,0.95)" }}>
                      {j.status === "done" ? `${a?.clips?.length ?? 0} klip` : j.status === "failed" ? "Gagal"
                        : j.stage === "recording" ? `🔴 Merakam ${fmt(j.rec ?? 0)}` : (STAGE[j.stage || "queued"] || "Sedang analisa")}
                    </span>
                    {j.status === "pending" && <Loader2 className="absolute top-1.5 right-1.5 w-4 h-4 animate-spin text-white" />}
                  </div>
                  <div className="p-2">
                    <div className="text-[11px] font-bold text-[var(--color-text-primary)] line-clamp-2 leading-tight">{title}</div>
                    <div className="text-[10px] text-[var(--color-text-muted)] mt-0.5">{a?.duration ? fmt(a.duration) + " · " : ""}{new Date(j.created_at).toLocaleDateString("ms-MY")}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {job && (
        <div className="rounded-2xl p-4 sm:p-5 space-y-4" style={{ background: "var(--color-bg-elevated, var(--color-bg))", border: "1px solid var(--color-border)" }}>
          <div className="flex items-start gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-sm font-extrabold text-[var(--color-text-primary)] leading-snug">{job.analysis?.title || job.source?.name || job.source?.url}</div>
              <div className="text-[11px] text-[var(--color-text-muted)]">
                {[job.analysis?.channel, job.analysis?.duration ? fmt(job.analysis.duration) : null, job.analysis?.language ? job.analysis.language.toUpperCase() : null,
                  job.analysis?.caption_source === "youtube" ? "transkrip YouTube" : job.analysis?.caption_source === "whisper" ? "transkrip AI" : null].filter(Boolean).join(" · ")}
              </div>
            </div>
            <button type="button" onClick={() => void removeJob(job.id)} title="Padam analisa" className="p-1.5 rounded-lg" style={off}><Trash2 className="w-4 h-4" /></button>
          </div>

          {job.status === "pending" && (() => {
            // a TikTok LIVE on now: recording (with its clock and the stop button), then the usual analysis
            // (a resumed LIVE card no longer records: it goes on from the saved recording)
            const recording = job.source?.type === "tiktoklive" && !job.resumed && !job.autoResumed
              && (job.stage === "recording" || job.stage === "connecting" || job.stage === "queued") && !job.live?.stop_at;
            const maxSec = job.live?.max_sec || 0;
            return (
              <div className="rounded-xl p-4 space-y-3" style={{ background: THEME.faint, border: `1px solid ${THEME.soft}` }}>
                <div className="flex items-center gap-3">
                  {recording && job.stage === "recording"
                    ? <span className="w-3 h-3 rounded-full bg-red-500 animate-pulse shrink-0" />
                    : <Loader2 className="w-5 h-5 animate-spin" style={{ color: THEME.primary }} />}
                  <div className="flex-1">
                    <div className="text-xs font-extrabold text-[var(--color-text-primary)]">
                      {job.stage === "recording" && !job.live?.stop_at
                        ? `🔴 Merakam LIVE · ${fmt(job.rec ?? 0)}${maxSec ? ` / ${fmt(maxSec)}` : ""}`
                        : job.live?.stop_at && job.stage === "recording" ? "Menghentikan rakaman"
                        : STAGE[job.stage || "queued"] || "Sedang analisa"}…
                    </div>
                    <div className="h-1.5 rounded-full mt-1.5 overflow-hidden" style={{ background: "var(--color-border)" }}>
                      <div className="h-full rounded-full transition-all" style={{ width: `${Math.max(5, Math.min(97, job.pct ?? 8))}%`, background: THEME.gradient }} />
                    </div>
                  </div>
                </div>
                {recording && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" disabled={stopping === job.id || job.stage !== "recording" || (job.rec ?? 0) < 60}
                      onClick={() => void stopLive(job.id)}
                      className="px-3 py-1.5 rounded-lg text-[11px] font-extrabold text-white inline-flex items-center gap-1.5 disabled:opacity-50"
                      style={{ background: "linear-gradient(135deg,#ef4444,#ec4899)" }}>
                      {stopping === job.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Square className="w-3.5 h-3.5" />}
                      Berhenti &amp; jana klip
                    </button>
                    <span className="text-[10px] text-[var(--color-text-muted)]">
                      {(job.rec ?? 0) < 60 ? "Boleh berhenti selepas 1 minit rakaman." : "Rakaman berhenti sendiri bila masa cukup atau LIVE tamat. Halaman ini boleh ditutup."}
                    </span>
                  </div>
                )}
              </div>
            );
          })()}
          {job.status === "failed" && (
            <div className="rounded-xl p-3 space-y-2" style={{ background: "rgba(239,68,68,0.06)", border: "1px solid rgba(239,68,68,0.3)" }}>
              <div className="text-xs text-red-400 font-bold">{job.error || "Analisa gagal."}</div>
              {job.canResume && (
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" disabled={resuming === job.id} onClick={() => void resumeJob(job)}
                    className="px-3 py-1.5 rounded-lg text-[11px] font-extrabold text-white inline-flex items-center gap-1.5 disabled:opacity-50"
                    style={{ background: THEME.gradient }}>
                    {resuming === job.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCw className="w-3.5 h-3.5" />}
                    Sambung semula
                  </button>
                  <span className="text-[10px] text-[var(--color-text-muted)]">
                    Teruskan dari langkah terakhir — video yang sudah dimuat turun / ditranskrip tidak diulang.
                  </span>
                </div>
              )}
              {resumeMsg?.id === job.id && <div className={`text-[11px] font-bold ${resumeMsg.err ? "text-red-400" : "text-green-500"}`}>{resumeMsg.text}</div>}
            </div>
          )}

          {job.status === "done" && job.analysis && (
            <>
              {job.analysis.summary && <p className="text-[12px] text-[var(--color-text-secondary)] leading-snug">{job.analysis.summary}</p>}
              {job.error && <div className="text-xs text-amber-400 font-bold">{job.error}</div>}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className={label} style={{ marginBottom: 0 }}>{!job.analysis.heatmap.length ? "Klip AI" : job.source?.type === "youtube" ? "Paling ramai tonton semula + klip AI" : "Tenaga suara + klip AI"}</span>
                  <span className="text-[10px] text-[var(--color-text-muted)]">klik jalur untuk pilih</span>
                </div>
                <Heatmap a={job.analysis} clips={clips} picked={pickSet} onPick={togglePick} newest={newest} />
              </div>

              {/* ── studio: the look first, previewed live on a clip — then tick the clips and render ── */}
              {clips.length > 0 && (
                <div className="rounded-xl p-3 sm:p-4 space-y-4" style={{ border: `1px solid ${THEME.soft}`, background: THEME.faint }}>
                  <div className="text-xs font-extrabold text-[var(--color-text-primary)]">🎬 Studio — cara klip dijana</div>
                  <div className="grid lg:grid-cols-[minmax(0,1fr)_280px] gap-5 items-start">
                    <div className="lg:order-2 lg:sticky lg:top-4">
                      <ClipPreview jobId={job.id} mediaUrl={job.analysis?.media_url} clips={clips} auto={pickSet.size ? Math.min(...pickSet) : 0} autoPicked={pickSet.size > 0}
                        focus={(() => { const o = brollOpen?.startsWith(`${job.id}:`) ? brollOpen : capOpen?.startsWith(`${job.id}:`) ? capOpen : null; return o ? Number(o.split(":")[1]) : null; })()}
                        settings={{ frame, captions, captionLook, captionPos, hookOn, jumpcut, coldOpen, polish, wmText, wmImage, cta, hookSec, overlayStyle, overlayNote, overlayMedia, visual, own: ownClips, roll, hookPin }} theme={THEME} />
                    </div>
                    <div className="lg:order-1 space-y-4 min-w-0">
                      <div>
                        <label className={label}>Style motion</label>
                        <div className="grid sm:grid-cols-3 gap-2">
                          {([
                            ["none", "⚡ Klip + caption", "Kamera ikut muka penutur, caption animasi, kata kunci berwarna, zoom & hook. Paling laju."],
                            ["one", "🎨 Pilih 1 style", "Semua klip diedit AI dalam satu style pilihan anda (40 style)."],
                            ["random", "🎲 Rawak 40 style", "Setiap klip dapat style berbeza — 50 klip pun tak nampak sama."],
                          ] as const).map(([k, t, d]) => (
                            <button key={k} type="button" onClick={() => setStyleMode(k)} className="px-3 py-2.5 rounded-xl text-left transition-all" style={styleMode === k ? on : off}>
                              <span className="block text-xs font-extrabold">{t}</span>
                              <span className="block text-[10px] leading-snug mt-0.5" style={{ color: styleMode === k ? "rgba(255,255,255,0.88)" : "var(--color-text-muted)" }}>{d}</span>
                            </button>
                          ))}
                        </div>
                        {styleMode !== "none" && (
                          <p className="text-[10px] text-[var(--color-text-secondary)] leading-snug mt-2">
                            Dengan style, AI director (Sonnet 5.5) edit penuh setiap klip ikut style itu — skrin grafik, B-roll, warna, font &amp; kesan.
                            Lebih lama (~4–6 minit sekali klip, semua jalan serentak). Pratonton di sebelah tunjuk versi caption sahaja.
                          </p>
                        )}
                        {styleMode === "one" && (
                          <div className="mt-2">
                            <MotionStylePicker value={styleId} onChange={(id) => setStyleId(id)} />
                          </div>
                        )}
                      </div>
    
                      <div className="grid sm:grid-cols-2 gap-4">
                        <div>
                          <label className={label}>Bingkai 9:16</label>
                          <div className="flex flex-wrap gap-1.5">
                            <Chip active={frame === "face"} onClick={() => setFrame("face")} title="Kamera ikut muka; bila 2–3 orang, AI potong ke orang yang sedang bercakap">🎯 Ikut penutur (AI)</Chip>
                            <Chip active={frame === "split"} onClick={() => setFrame("split")} title="Bila 2 orang dalam satu shot: kedua-duanya, atas & bawah">👥 2 orang atas-bawah</Chip>
                            <Chip active={frame === "fit"} onClick={() => setFrame("fit")} title="Seluruh frame atas latar kabur">🖼️ Penuh + latar kabur</Chip>
                            <Chip active={frame === "center"} onClick={() => setFrame("center")}>⬛ Tengah</Chip>
                          </div>
                        </div>
                        <div>
                          <label className={label}>Potong jeda panjang</label>
                          <div className="flex flex-wrap gap-1.5">
                            <Chip active={jumpcut} onClick={() => setJumpcut(true)} title="Jeda lebih 0.6 saat dipendekkan — rentak lebih laju, suara kekal natural">Ya</Chip>
                            <Chip active={!jumpcut} onClick={() => setJumpcut(false)}>Tidak</Chip>
                          </div>
                        </div>
                        <div>
                          <label className={label}>Hook di awal klip</label>
                          <div className="flex flex-wrap gap-1.5">
                            <Chip active={hookOn} onClick={() => setHookOn(true)}>Ada</Chip>
                            <Chip active={!hookOn} onClick={() => setHookOn(false)}>Tiada</Chip>
                            {hookOn && (
                              <>
                                <span className="w-px self-stretch mx-1" style={{ background: "var(--color-border)" }} />
                                {([3, 5, 7] as const).map((n) => (
                                  <Chip key={n} active={hookSec === n} onClick={() => setHookSec(n)} title={`Tajuk hook kekal di skrin ${n} saat pertama`}>{n} saat</Chip>
                                ))}
                              </>
                            )}
                          </div>
                          {hookOn && (
                            <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                              <span className="text-[10px] font-bold text-[var(--color-text-muted)]">📌 Tajuk kekal di atas</span>
                              <Chip active={hookPin === "auto"} onClick={() => setHookPin("auto")} title="AI pilih untuk setiap klip">Auto</Chip>
                              <Chip active={hookPin === "on"} onClick={() => setHookPin("on")} title="Selepas hook, tajuk mengecil ke atas & kekal sepanjang video">Ya</Chip>
                              <Chip active={hookPin === "off"} onClick={() => setHookPin("off")}>Tidak</Chip>
                            </div>
                          )}
                        </div>
                        <div>
                          <label className={label}>Buka dengan punchline</label>
                          <div className="flex flex-wrap gap-1.5">
                            <Chip active={coldOpen} onClick={() => setColdOpen(true)} title="Klip yang AI tanda ⚡ dibuka dengan ayat paling padu (2–3 saat), kemudian main dari awal">Ya</Chip>
                            <Chip active={!coldOpen} onClick={() => setColdOpen(false)}>Tidak</Chip>
                          </div>
                        </div>
                        <div>
                          <label className={label}>CTA penutup</label>
                      <div className="flex flex-wrap gap-1.5 mb-3">
                        <Chip active={cta === "none"} onClick={() => setCta("none")}>Tiada</Chip>
                        <Chip active={cta === "bag"} onClick={() => setCta("bag")} title="3 saat terakhir: butang TEKAN BEG KUNING + anak panah ke bakul">🛒 Beg kuning</Chip>
                        <Chip active={cta === "live"} onClick={() => setCta("live")} title="3 saat terakhir: butang JOM MASUK LIVE">🔴 Masuk LIVE</Chip>
                      </div>
                      <label className={label}>Auto pindah ke Editor bila siap</label>
                      <div className="flex flex-wrap gap-1.5 mb-3">
                        <Chip active={!autoEditor} onClick={() => setAutoEditor(false)}>Tidak</Chip>
                        <Chip active={autoEditor} onClick={() => setAutoEditor(true)} title="Klip yang siap terus masuk tab Editor (caption, cover, frame, post TikTok) — tidak lagi di History Clipper">✂️ Ya</Chip>
                      </div>
                      <label className={label}>Highlight kata kunci + zoom</label>
                          <div className="flex flex-wrap gap-1.5">
                            <Chip active={polish} onClick={() => setPolish(true)} title="Kata penting berwarna + emoji, zoom masuk pada ayat penting, bar progres">Ya</Chip>
                            <Chip active={!polish} onClick={() => setPolish(false)}>Tidak</Chip>
                          </div>
                        </div>
                      </div>
    
                      <div>
                        <label className={label}>Visual klip (elak &quot;unoriginal content&quot;)</label>
                        <div className="flex flex-wrap gap-1.5">
                          <Chip active={visual === "speaker"} onClick={() => setVisual("speaker")} title="Penutur di skrin, macam biasa">🎥 Muka penutur</Chip>
                          <Chip active={visual === "broll"} onClick={() => setVisual("broll")} title="Suara dari klip; video stok yang ikut setiap ayat main penuh skrin — setiap klip nampak lain walaupun dari rakaman yang sama">🎙️ Suara + B-roll AI</Chip>
                          <Chip active={visual === "own"} onClick={() => setVisual("own")} title="Suara dari klip; video anda sendiri (produk, aktiviti) dipotong & disusun atas suara — setiap klip ambil bahagian berbeza">🎞️ Suara + video saya</Chip>
                          {visual !== "speaker" && (
                            <button type="button" onClick={() => setRoll((r) => r + 1)} title="Pilih B-roll / bahagian video lain untuk semua klip"
                              className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold" style={{ border: "1px solid var(--color-border)" }}>🔄 Tukar B-roll</button>
                          )}
                        </div>
                        {visual === "own" && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {ownClips.map((o, i) => (
                              <span key={o.url} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold" style={{ border: "1px solid var(--color-border)" }}>
                                🎞️ Video {i + 1} · {Math.round(o.dur)}s
                                <button type="button" aria-label={`Buang video ${i + 1}`} onClick={() => setOwnClips((cur) => cur.filter((x) => x.url !== o.url))}>
                                  <X className="w-3.5 h-3.5 text-[var(--color-text-muted)]" />
                                </button>
                              </span>
                            ))}
                            {ownClips.length < MAX_OWN_CLIPS && (
                              <label className="relative px-2.5 py-1.5 rounded-lg text-[11px] font-extrabold cursor-pointer inline-flex items-center gap-1.5" style={ownClips.length ? off : on}>
                                {ownBusy !== null ? <><Loader2 className="w-3.5 h-3.5 animate-spin" />{ownBusy}%</> : <><Upload className="w-3.5 h-3.5" />Upload video</>}
                                <input type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm" multiple disabled={ownBusy !== null}
                                  className="absolute inset-0 opacity-0 cursor-pointer" aria-label="Upload video sendiri"
                                  onChange={(e) => { void addOwnClips(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
                              </label>
                            )}
                          </div>
                        )}
                        <p className="text-[10px] leading-snug text-[var(--color-text-muted)] mt-1">
                          {visual === "broll" ? "Suara kekal dari klip; AI pilih video stok ikut setiap ayat (tukar setiap 2–4 saat). Caption, hook, headline & CTA kekal."
                            : visual === "own" ? `Suara kekal dari klip; video anda (maks ${MAX_OWN_CLIPS}, setiap satu sampai 200MB) dipotong ikut ayat. Setiap klip & setiap 🔄 ambil bahagian berbeza.`
                            : "Untuk post banyak klip dari rakaman LIVE yang sama: pilih 🎙️ supaya setiap video nampak berbeza."}
                        </p>
                      </div>

                      <div>
                        <label className={label}>Gaya overlay (headline + B-roll)</label>
                        <div className="flex flex-wrap gap-1.5">
                          <Chip active={overlayStyle === "ai"} onClick={() => setOverlayStyle("ai")} title="AI campur: headline atas orang, separuh skrin & full frame">✨ AI pilih (campur)</Chip>
                          <Chip active={overlayStyle === "split"} onClick={() => setOverlayStyle("split")} title="B-roll di separuh skrin, orang di separuh lagi">◧ Separuh skrin</Chip>
                          <Chip active={overlayStyle === "pip"} onClick={() => setOverlayStyle("pip")} title="B-roll penuh skrin, orang dalam kotak kecil bawah kanan">⛶ Full frame</Chip>
                          <Chip active={overlayStyle === "over"} onClick={() => setOverlayStyle("over")} title="Tulisan headline atas orang, tanpa B-roll">🅰️ Atas muka sahaja</Chip>
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {overlayMedia.map((m, i) => (
                            <span key={m.url} className="relative inline-flex" style={{ opacity: overlayStyle === "over" ? 0.4 : 1 }}>
                              {m.video
                                ? <video src={m.url} muted playsInline preload="metadata" className="w-12 h-12 rounded-lg object-cover" style={{ border: "1px solid var(--color-border)" }} />
                                : <img src={m.url} alt={`B-roll ${i + 1}`} className="w-12 h-12 rounded-lg object-cover" style={{ border: "1px solid var(--color-border)" }} />}
                              <button type="button" aria-label={`Buang B-roll ${i + 1}`} onClick={() => setOverlayMedia((cur) => cur.filter((x) => x.url !== m.url))}
                                className="absolute -top-1.5 -right-1.5 rounded-full p-0.5" style={{ background: "rgba(0,0,0,0.75)" }}>
                                <X className="w-3 h-3 text-white" />
                              </button>
                            </span>
                          ))}
                          {overlayMedia.length < MAX_OVERLAY_MEDIA && (
                            <label className="relative px-2.5 py-1.5 rounded-lg text-[11px] font-extrabold cursor-pointer inline-flex items-center gap-1.5" style={overlayMedia.length ? off : on}>
                              {mediaBusy !== null ? <><Loader2 className="w-3.5 h-3.5 animate-spin" />{mediaBusy}%</> : <><Upload className="w-3.5 h-3.5" />{overlayMedia.length ? "Tambah B-roll" : "Upload B-roll sendiri"}</>}
                              <input type="file" accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm,.jpg,.jpeg,.png,.webp,.mp4,.mov,.m4v,.webm" multiple disabled={mediaBusy !== null}
                                className="absolute inset-0 opacity-0 cursor-pointer" aria-label="Upload B-roll sendiri untuk overlay"
                                onChange={(e) => { void addOverlayMedia(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
                            </label>
                          )}
                        </div>
                        <p className="text-[10px] leading-snug text-[var(--color-text-muted)] mt-1">
                          {!overlayMedia.length ? `Pilihan: upload gambar / video anda (maks ${MAX_OVERLAY_MEDIA}) — panel B-roll setiap klip guna fail anda, bukan pilihan AI.`
                            : overlayStyle === "over" ? "🅰️ Atas muka sahaja tiada panel B-roll — pilih ◧ Separuh skrin atau ⛶ Full frame untuk guna B-roll anda."
                            : overlayStyle === "ai" ? "✓ Panel B-roll setiap klip guna fail anda (bergilir). AI pilih (campur) ada juga headline atas orang tanpa B-roll — pilih ◧ atau ⛶ supaya semua headline tunjuk B-roll anda."
                            : "✓ Setiap headline tunjuk gambar / video anda, bergilir ikut klip."}
                        </p>
                        <label className={`${label} mt-3`}>Arahan overlay (pilihan)</label>
                        <div className="flex flex-col sm:flex-row gap-1.5">
                          <textarea value={noteDraft} maxLength={300} rows={2} onChange={(e) => setNoteDraft(e.target.value)}
                            placeholder="Contoh: fokus pada harga & promosi, tulisan bahasa santai, B-roll tunjuk makanan sihat"
                            aria-label="Arahan overlay"
                            className="flex-1 rounded-lg px-2.5 py-1.5 text-[12px] outline-none resize-y"
                            style={{ background: "var(--color-surface, var(--color-bg))", border: "1px solid var(--color-border)", color: "var(--color-text-primary)" }} />
                          <div className="flex sm:flex-col gap-1.5">
                            <button type="button" onClick={() => setOverlayNote(overlayNoteOf(noteDraft))} disabled={overlayNoteOf(noteDraft) === overlayNote}
                              className="px-3 py-1.5 rounded-lg text-[11px] font-extrabold text-white disabled:opacity-50" style={{ background: THEME.gradient }}>
                              ✨ Guna arahan
                            </button>
                            {overlayNote && (
                              <button type="button" onClick={() => { setOverlayNote(""); setNoteDraft(""); }}
                                className="px-3 py-1.5 rounded-lg text-[11px] font-bold" style={{ border: "1px solid var(--color-border)" }}>
                                Buang arahan
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="text-[10px] leading-snug text-[var(--color-text-muted)] mt-1">
                          {overlayNote ? "✓ Arahan aktif — AI tulis semula headline & cari B-roll ikut arahan ini (pratonton ambil ~30–60 saat)." : "Taip apa anda nak pada overlay, tekan ✨ Guna arahan — AI tulis semula headline & B-roll setiap klip ikut arahan anda."}
                        </p>
                      </div>

                      <div>
                        <label className={label}>Caption</label>
                        <div className="flex flex-wrap gap-1.5">
                          <Chip active={captions} onClick={() => setCaptions(true)}>Ada</Chip>
                          <Chip active={!captions} onClick={() => setCaptions(false)}>Tiada</Chip>
                          {captions && (
                            <>
                              <span className="w-px self-stretch mx-1" style={{ background: "var(--color-border)" }} />
                              <Chip active={!captionLook} onClick={() => setCaptionLook(undefined)}>✨ AI pilih</Chip>
                              {LOCK_CAPTION_LOOKS.map((c) => <Chip key={c.id} active={captionLook === c.id} onClick={() => setCaptionLook(c.id)} title={c.desc}>{c.label}</Chip>)}
                              <span className="w-px self-stretch mx-1" style={{ background: "var(--color-border)" }} />
                              <Chip active={captionPos === "low"} onClick={() => setCaptionPos("low")}>Bawah</Chip>
                              <Chip active={captionPos === "mid"} onClick={() => setCaptionPos("mid")}>Tengah</Chip>
                            </>
                          )}
                        </div>
                      </div>
    
                      <div className="grid sm:grid-cols-2 gap-4">
                        <div className="flex flex-wrap gap-x-5 gap-y-3">
                          <div>
                            <label className={label}>Muzik latar</label>
                            <div className="flex gap-1.5"><Chip active={music} onClick={() => setMusic(true)}>Ada</Chip><Chip active={!music} onClick={() => setMusic(false)}>Tiada</Chip></div>
                          </div>
                          <div>
                            <label className={label}>Bunyi hook / SFX</label>
                            <div className="flex gap-1.5"><Chip active={sfx} onClick={() => setSfx(true)}>Ada</Chip><Chip active={!sfx} onClick={() => setSfx(false)}>Tiada</Chip></div>
                          </div>
                        </div>
                        <div>
                          <label className={label}>Watermark (optional)</label>
                          <div className="flex items-center gap-2">
                            <input className={inputCls} style={inputStyle} value={wmText} maxLength={40} onChange={(e) => setWmText(e.target.value)} placeholder="@akaunanda" />
                            <label className="relative shrink-0 px-2.5 py-2 rounded-lg text-[11px] font-extrabold cursor-pointer inline-flex items-center gap-1.5" style={wmImage ? on : off}>
                              {wmBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}{wmImage ? "Logo ✓" : "Logo"}
                              <input type="file" accept="image/png,image/jpeg,image/webp" className="absolute inset-0 opacity-0 cursor-pointer"
                                onChange={(e) => { void pickLogo(e.target.files?.[0] ?? null); e.target.value = ""; }} />
                            </label>
                            {wmImage && <button type="button" onClick={() => setWmImage("")} aria-label="Buang logo"><X className="w-4 h-4 text-[var(--color-text-muted)]" /></button>}
                          </div>
                        </div>
                      </div>

                      <p className="text-[11px] text-[var(--color-text-secondary)]">Puas hati dengan pratonton? Tanda klip di bawah, kemudian tekan <b>Jana</b>.</p>
                    </div>
                  </div>
                </div>
              )}

              {/* the clips */}
              <div className="flex items-center gap-2 flex-wrap">
                <span className={label} style={{ marginBottom: 0 }}>{clips.length} klip · {pickSet.size} dipilih</span>
                <button type="button" className="text-[11px] font-bold underline" style={{ color: THEME.primary }}
                  onClick={() => (pickSet.size && (pickSet.size === clips.length || pickSet.size === MAX_RENDER) ? setPicked((p) => ({ ...p, [job.id]: [] })) : pickAll())}>
                  {pickSet.size && (pickSet.size === clips.length || pickSet.size === MAX_RENDER) ? "Nyahpilih semua" : clips.length > MAX_RENDER ? `Pilih ${MAX_RENDER} terbaik` : "Pilih semua"}
                </button>
                <span className="inline-flex items-center gap-1 flex-wrap">
                  <button type="button" onClick={() => void findMore(job)} disabled={!!moreBusy}
                    title="AI director cari lagi klip daripada bahagian lain video ini — bukan momen yang sudah diambil"
                    className="px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold inline-flex items-center gap-1.5 disabled:opacity-60" style={on}>
                    {moreBusy === job.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                    {moreBusy === job.id ? "AI cari momen lain… (1–4 minit)" : "Cari lagi klip berbeza"}
                  </button>
                  {moreBusy !== job.id && ([5, 10, 20] as const).map((n) => (
                    <Chip key={n} active={moreCount === n} onClick={() => setMoreCount(n)} title={`Minta ${n} klip baru`}>{n}</Chip>
                  ))}
                </span>
                {doneRenders.length > 0 && (
                  <button type="button" onClick={() => void zip(job)} disabled={zipping === job.id} className="ml-auto px-3 py-1.5 rounded-xl text-[11px] font-extrabold inline-flex items-center gap-1.5" style={off}>
                    {zipping === job.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />} Muat turun {doneRenders.length} klip (ZIP)
                  </button>
                )}
              </div>
              <div className="space-y-2">
                {clips.map((c, i) => {
                  const sel = pickSet.has(i);
                  const rs = renderOf(c);
                  const isPrev = preview?.job === job.id && preview.i === i;
                  return (
                    <div key={i} className="rounded-xl p-3 space-y-2" style={{ border: sel ? `1.5px solid ${THEME.primary}` : "1px solid var(--color-border)", background: sel ? THEME.faint : "var(--color-bg)" }}>
                      <div className="flex items-start gap-2.5">
                        <button type="button" onClick={() => togglePick(i)} aria-pressed={sel} aria-label="Pilih klip"
                          className="w-5 h-5 mt-0.5 rounded-md shrink-0 flex items-center justify-center" style={sel ? { background: THEME.gradient } : { border: "1.5px solid var(--color-border)" }}>
                          {sel && <Check className="w-3.5 h-3.5 text-white" />}
                        </button>
                        <div className="flex-1 min-w-0 space-y-1.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded-md inline-flex items-center gap-1 text-white"
                              style={{ background: c.score >= 85 ? "#ef4444" : c.score >= 70 ? "#f59e0b" : "#64748b" }}>
                              <Flame className="w-3 h-3" />{c.score}
                            </span>
                            {newest > 0 && c.batch === newest && (
                              <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded-md text-white" style={{ background: "#22c55e" }} title="Dijumpai oleh 'Cari lagi klip' yang terakhir">BARU</span>
                            )}
                            {isStitched(c) ? (
                              <>
                                <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded-md text-white" style={{ background: "#8b5cf6" }}
                                  title="Klip gabung: momen dari beberapa tempat dalam video, disambung jadi satu klip">🧩 {clipParts(c).length} momen</span>
                                <span className="text-[11px] font-bold text-[var(--color-text-secondary)]">#{i + 1} · {Math.round(clipLength(c))}s</span>
                              </>
                            ) : (
                              <span className="text-[11px] font-bold text-[var(--color-text-secondary)]">#{i + 1} · {fmt(c.start)}–{fmt(c.end)} · {Math.round(c.end - c.start)}s</span>
                            )}
                            {typeof c.interest === "number" && c.interest > 0 && <span className="text-[10px] text-[var(--color-text-muted)]">{job.source?.type === "youtube" ? "replay" : (job.analysis as { live?: { samples?: number } } | null)?.live?.samples ? "penonton" : "tenaga"} {Math.round(c.interest * 100)}%</span>}
                            {c.scores && (
                              <span className="text-[10px] text-[var(--color-text-muted)]" title="Penilaian AI (0–10): hook 3 saat pertama · faham tanpa konteks · nilai/emosi · penutup padu">
                                Hook {c.scores.hook} · Faham {c.scores.flow} · Nilai {c.scores.value} · Penutup {c.scores.payoff}
                              </span>
                            )}
                            {c.flash && <span className="text-[10px] font-bold" style={{ color: THEME.primary }} title="Dibuka dengan ayat paling padu (cold open)">⚡ cold open</span>}
                            {((u) => (u.full > 0 ? (
                              <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded-md" style={{ background: "rgba(245,158,11,0.15)", color: "#f59e0b" }}
                                title="Momen ini dah pernah dijana (analisa ini atau analisa lain video yang sama). Post klip sama berulang kali boleh dikira unoriginal oleh TikTok — guna 🎙️ Suara + B-roll atau pilih momen lain.">
                                ♻️ Dah dijana {u.full}×
                              </span>
                            ) : u.pct >= 30 ? (
                              <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded-md" style={{ background: "rgba(245,158,11,0.12)", color: "#f59e0b" }}
                                title="Sebahagian momen klip ini dah digunakan dalam klip yang dah dijana">
                                ⚠️ {u.pct}% momen dah digunakan
                              </span>
                            ) : null))(usedOf(c))}
                            {c.visual && (
                              <span className="text-[10px] text-[var(--color-text-muted)]" title={c.visual.note ? `AI tengok klip: ${c.visual.note}` : "AI tengok 6 frame klip ini"}>
                                👁 Visual {c.visual.score}/10{c.visual.note ? ` · ${c.visual.note}` : ""}
                              </span>
                            )}
                            {/* oldest first: a failed attempt hides once a newer one exists (a retry that worked) */}
                            {rs.filter((r, k) => r.status !== "failed" || k === rs.length - 1).map((r) => (
                              <span key={r.id} className="text-[10px] font-extrabold px-1.5 py-0.5 rounded-md"
                                style={{ background: r.status === "done" ? "rgba(34,197,94,0.15)" : r.status === "failed" ? "rgba(239,68,68,0.15)" : THEME.faint,
                                  color: r.status === "done" ? "#22c55e" : r.status === "failed" ? "#ef4444" : THEME.primary }}>
                                {r.status === "done"
                                  ? (r.url ? <button type="button" onClick={() => setPlayed(played === r.id ? null : r.id)}>{played === r.id ? "✓ Siap — tutup" : "✓ Siap — ▶ Main"}</button> : "✓ Siap")
                                  : r.status === "failed" ? "Gagal" : "⏳ Dijana"}
                              </span>
                            ))}
                          </div>
                          <input className={`${inputCls} font-bold`} style={inputStyle} value={c.title} maxLength={90} onChange={(e) => editClip(i, { title: e.target.value })} aria-label="Tajuk klip" />
                          <div className="flex items-center gap-2">
                            <span className="text-[10px] font-bold text-[var(--color-text-muted)] shrink-0 w-10">Hook</span>
                            <input className={inputCls} style={inputStyle} value={c.hook} maxLength={60} onChange={(e) => editClip(i, { hook: e.target.value })} aria-label="Hook klip" />
                          </div>
                          {c.reason && <p className="text-[11px] text-[var(--color-text-secondary)] leading-snug">💡 {c.reason}</p>}
                          {c.quote && <p className="text-[11px] italic text-[var(--color-text-muted)] leading-snug">“{c.quote}”</p>}
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {isStitched(c) ? (
                              // a stitched clip: its moments in play order (each one opens in "Tonton")
                              clipParts(c).map((p, k) => (
                                <Chip key={`p${k}`} active={isPrev && (preview?.part ?? 0) === k} onClick={() => setPreview({ job: job.id, i, part: k })}
                                  title={`Tonton momen ${k + 1}`}>{k + 1}) {fmt(p.start)}–{fmt(p.end)}</Chip>
                              ))
                            ) : (
                              <>
                                <span className="text-[10px] font-bold text-[var(--color-text-muted)]">Mula</span>
                                {[-5, -1, 1, 5].map((x) => <Chip key={`s${x}`} active={false} onClick={() => nudge(i, "start", x)}>{x > 0 ? `+${x}` : x}s</Chip>)}
                                <span className="text-[10px] font-bold text-[var(--color-text-muted)] ml-2">Tamat</span>
                                {[-5, -1, 1, 5].map((x) => <Chip key={`e${x}`} active={false} onClick={() => nudge(i, "end", x)}>{x > 0 ? `+${x}` : x}s</Chip>)}
                              </>
                            )}
                            <span className="ml-auto flex gap-1.5">
                              <Chip active={isPrev} onClick={() => setPreview(isPrev ? null : { job: job.id, i })}><Play className="w-3.5 h-3.5" />{isPrev ? "Tutup" : "Tonton"}</Chip>
                              <Chip active={brollOpen === `${job.id}:${i}`} onClick={() => setBrollOpen(brollOpen === `${job.id}:${i}` ? null : `${job.id}:${i}`)}
                                title="Betulkan teks headline overlay & tukar B-roll dengan gambar / video anda sendiri">
                                🎬 Overlay{((items) => (items ? ` · ${Object.keys(items).length}` : ""))(brollFixFor(c.brollFix, clipKey(c.start, c.end), osig))}
                              </Chip>
                              <Chip active={capOpen === `${job.id}:${i}`} onClick={() => setCapOpen(capOpen === `${job.id}:${i}` ? null : `${job.id}:${i}`)}
                                title="Tengok & betulkan caption (subtitle) klip ini sebelum jana">
                                ✏️ Caption{c.capFix && c.capFix.key === clipKey(c.start, c.end) ? ` · ${Object.keys(c.capFix.fix).length}` : ""}
                              </Chip>
                              {(c.caption || c.hashtags.length > 0) && (
                                <Chip active={copied === `${job.id}:${i}`} onClick={() => void copy(`${job.id}:${i}`, `${c.caption}\n\n${c.hashtags.join(" ")}`.trim())}
                                  title="Salin caption post TikTok + hashtag">
                                  {copied === `${job.id}:${i}` ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}Salin post
                                </Chip>
                              )}
                            </span>
                          </div>
                          {brollOpen === `${job.id}:${i}` && (
                            <ClipBrollEditor jobId={job.id} clip={c} theme={THEME} overlay={overlay} onClose={() => setBrollOpen(null)}
                              onChange={(bf) => editClip(i, { brollFix: bf })} />
                          )}
                          {capOpen === `${job.id}:${i}` && (
                            <ClipCaptionEditor jobId={job.id} clip={c} theme={THEME} onClose={() => setCapOpen(null)}
                              onChange={(cf) => editClip(i, { capFix: cf })} />
                          )}
                          {isPrev && ((pp) => (
                            <div className="rounded-lg overflow-hidden bg-black aspect-video max-w-xl">
                              {job.source?.type === "youtube" && (job.analysis?.video_id || job.source.video_id) ? (
                                <iframe key={`${pp.start}`} className="w-full h-full" title={c.title} allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen
                                  src={`https://www.youtube.com/embed/${job.analysis?.video_id || job.source.video_id}?start=${Math.floor(pp.start)}&end=${Math.ceil(pp.end)}&autoplay=1&rel=0`} />
                              ) : job.analysis?.media_url ? (
                                <video key={`${pp.start}`} className="w-full h-full" controls autoPlay src={`${job.analysis.media_url}#t=${pp.start},${pp.end}`} />
                              ) : null}
                            </div>
                          ))(clipParts(c)[Math.min(clipParts(c).length - 1, preview?.part ?? 0)])}
                          {rs.filter((r) => r.status === "done" && r.url && played === r.id).map((r) => (
                            <div key={r.id} className="flex items-end gap-3 flex-wrap">
                              <video className="rounded-lg bg-black" style={{ width: 220, aspectRatio: "9 / 16" }} controls autoPlay playsInline preload="metadata" src={r.url!} />
                              <a href={r.url!} target="_blank" rel="noreferrer" download
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold text-white" style={{ background: THEME.gradient }}>
                                <Download className="w-3.5 h-3.5" />Muat turun
                              </a>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {clips.length > 0 && (
                <div className="sticky bottom-3 z-10 space-y-1.5">
                    {clashes.length > 0 && (
                      <div className="flex items-center gap-2 px-3 py-2 rounded-xl text-[11px] font-bold shadow-lg"
                        style={{ background: "var(--color-bg)", border: "1px solid rgba(245,158,11,0.6)", color: "#f59e0b" }}>
                        <span className="flex-1">⚠️ {clashes.length} pasang klip yang ditanda berkongsi momen yang sama — TikTok boleh anggap unoriginal.</span>
                        <button type="button" onClick={dropClashes} className="shrink-0 px-2.5 py-1 rounded-lg text-white text-[11px] font-extrabold" style={{ background: "#f59e0b" }}>
                          Buang yang bertindih
                        </button>
                      </div>
                    )}
                    {jobMsg && (
                      <div className="flex items-start gap-2 px-3 py-2 rounded-xl text-[11px] font-bold shadow-lg"
                        style={{ background: "var(--color-bg)", border: `1px solid ${jobMsg.err ? "rgba(239,68,68,0.6)" : THEME.soft}`, color: jobMsg.err ? "#f87171" : THEME.primary }}>
                        <span className="flex-1">{jobMsg.text}</span>
                        <button type="button" onClick={() => setJobMsg(null)} aria-label="Tutup"><X className="w-3.5 h-3.5" /></button>
                      </div>
                    )}
                    <button type="button" onClick={() => void render()} disabled={rendering || !selClips.length}
                      className="w-full py-3 rounded-xl text-sm font-extrabold text-white disabled:opacity-50 inline-flex items-center justify-center gap-2" style={{ background: THEME.gradient }}>
                      {rendering ? <Loader2 className="w-4 h-4 animate-spin" /> : <ScissorsLineDashed className="w-4 h-4" />}
                      Jana {selClips.length} klip{selSec ? ` · ${selSec}s` : ""}{estimate !== null && selSec ? ` · ~RM${estimate.toFixed(2)}` : ""}
                    </button>
                </div>
              )}

            </>
          )}
        </div>
      )}
    </div>
  );
}
