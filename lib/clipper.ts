// CLIPPER tab: a long video (YouTube / Google Drive / upload) → its most viral clips → rendered 9:16 clips.
//
// Analyse: a Modal job (modal_motion.py flow "clip-analyze") reads the title, the transcript (YouTube captions or
// Whisper) and YouTube's "most replayed" heatmap (or the loudness curve), then calls /api/clipper/plan, where the
// master director (model_motion = Sonnet 5.5) picks the clips. The analysis is a History row on its own tab key
// ("clipper-job") — never shown in a grid — with the clips in metadata.analysis.
// Render: every chosen clip is a History row on tab "clipper", rendered by the Edit Video pipeline (flow "clip":
// segment → 9:16 reframe around the speaker → captions / hook / full AI edit → HyperFrames).
import { createAdminClient } from "@/lib/supabase/admin";
import { orChat } from "@/lib/openrouter";
import { extractJson, motionCancel, motionCheck, motionStart, newPlanToken, siteUrl, type MotionCheck, type MotionProgress } from "@/lib/motion";
import { refundReserved, reserveCredit } from "@/lib/deduct";
import { MAX_PARTS, clipParts, partsOverlap, type ClipPart } from "@/lib/clipper-preview";
import { clipperAutoResume } from "@/lib/clipper-stage";

export const CLIPPER_JOB_TAB = "clipper-job";

/** Optional YouTube access for the Modal readers when YouTube flags our servers: app_settings.clipper_youtube =
 *  { cookies?: Netscape cookies.txt of a YouTube account, proxy?: "http://user:pass@host:port" }. Anonymous first. */
export async function clipperYoutubeAuth(): Promise<{ cookies?: string; proxy?: string } | null> {
  const { getSetting } = await import("@/lib/settings");
  const v = await getSetting<{ cookies?: unknown; proxy?: unknown }>("clipper_youtube").catch(() => null);
  const cookies = typeof v?.cookies === "string" && v.cookies.includes("youtube.com") ? v.cookies : undefined;
  const proxy = typeof v?.proxy === "string" && /^(https?|socks5h?):\/\//.test(v.proxy) ? v.proxy : undefined;
  return cookies || proxy ? { ...(cookies ? { cookies } : {}), ...(proxy ? { proxy } : {}) } : null;
}

export const CLIPPER_TAB = "clipper";

/** The CLIPPER fees (RM) — app_settings.clipper_pricing { analysis, more, analysis_block_min }: `analysis` per started
 *  block of `analysis_block_min` minutes of source (owner: RM1 flat on 2026-10-26; per hour since 2026-12-04, when
 *  2–4 h LIVE replays cost ~RM0.75 of GPU per hour each), `more` per "➕ Cari lagi klip" round. Both are refunded when
 *  the work fails / finds nothing. A block of 240 (the 4-hour cap) = the old flat fee. */
export async function clipperFees(): Promise<{ analysis: number; more: number; blockMin: number }> {
  const { getSetting } = await import("@/lib/settings");
  const v = await getSetting<{ analysis?: unknown; more?: unknown; analysis_block_min?: unknown }>("clipper_pricing").catch(() => null);
  const fee = (x: unknown, d: number) => {
    const n = Number(x);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : d;
  };
  const block = Number(v?.analysis_block_min);
  return { analysis: fee(v?.analysis, 1), more: fee(v?.more, 1), blockMin: Number.isFinite(block) && block >= 1 ? Math.round(block) : 60 };
}

/** How many analyses one client may have running at once — app_settings.clipper_limits.max_pending_analyses
 *  (default 10 — the owner's pick: stay on the 10-GPU Starter limit; a fixed 3 until 2026-12-04, when a client pasting
 *  many links at once hit it). Past it the analyse
 *  route asks them to wait. The CLIPPER workspace runs ≤ 10 GPUs at once (2 per analysis), so a full batch queues
 *  on Modal — the job / engine timeouts in modal_motion.py and ANALYSE_STALE_MS leave room for that. */
export async function clipperLimits(): Promise<{ maxAnalyses: number }> {
  const { getSetting } = await import("@/lib/settings");
  const v = await getSetting<{ max_pending_analyses?: unknown }>("clipper_limits").catch(() => null);
  const n = Number(v?.max_pending_analyses);
  return { maxAnalyses: Number.isFinite(n) && n >= 1 ? Math.min(50, Math.round(n)) : 10 };
}

/** The analysis fee for a source of `durationSec`: one `analysis` per started block (≥ 1); the first minute past a
 *  block is free, so a 1:00:40 video still counts as one hour. */
export function clipperAnalysisFee(fees: { analysis: number; blockMin: number }, durationSec: number): { blocks: number; total: number } {
  const blocks = Math.max(1, Math.ceil(Math.max(0, (Number(durationSec) || 0) - 60) / (fees.blockMin * 60)));
  return { blocks, total: Math.round(fees.analysis * blocks * 100) / 100 };
}

/** One analysis reads at most 4 h (the GPU audio engine's and the director's proven size). A longer LIVE / video —
 *  up to CLIP_SOURCE_MAX_SEC, 10 h (owner 2026-12-14: a client's 8-hour LIVE) — is split into parts, each analysed
 *  as its own card ("Bahagian k/n") at the same time. A TikTok LIVE replay goes to CLIP_REPLAY_MAX_SEC, 80 h (owner
 *  2026-12-16: a client's 30-hour LIVE → 50 h, then 80 h): split on its playlist first, each part downloads only its
 *  own pieces (80 h = 20 parts). Mirrors CLIP_PART_MAX_SEC / CLIP_MAX_SOURCE_SEC / CLIP_REPLAY_MAX_SEC in modal_motion.py. */
export const CLIP_PART_MAX_SEC = 4 * 3600;
export const CLIP_SOURCE_MAX_SEC = 10 * 3600;
export const CLIP_REPLAY_MAX_SEC = 80 * 3600;

/** Where a long source is cut: on fee-block edges (whole hours by default), the blocks spread evenly, ≤ 4 h a part —
 *  so the parts' fees add up to exactly the whole video's fee (10 h → 4 h + 3 h + 3 h = 10 blocks). A source within
 *  one part (≤ 4 h + the free minute) is not split. */
export function clipperSplitPlan(fees: { blockMin: number }, durationSec: number): { start: number; end: number }[] {
  const dur = Math.max(0, Number(durationSec) || 0);
  if (dur <= CLIP_PART_MAX_SEC + 60) return [{ start: 0, end: dur }];
  const blockSec = fees.blockMin * 60;
  if (blockSec > CLIP_PART_MAX_SEC) {
    // a block longer than a part (an admin setting): equal parts of ≤ 4 h
    const n = Math.ceil((dur - 60) / CLIP_PART_MAX_SEC);
    return Array.from({ length: n }, (_, k) => ({ start: Math.round((dur * k) / n), end: k === n - 1 ? dur : Math.round((dur * (k + 1)) / n) }));
  }
  const blocks = Math.max(1, Math.ceil((dur - 60) / blockSec));
  const perPart = Math.max(1, Math.floor(CLIP_PART_MAX_SEC / blockSec));
  const n = Math.ceil(blocks / perPart);
  const base = Math.floor(blocks / n), extra = blocks % n;
  const out: { start: number; end: number }[] = [];
  let t = 0;
  for (let k = 0; k < n; k++) {
    const end = k === n - 1 ? dur : t + (base + (k < extra ? 1 : 0)) * blockSec;
    out.push({ start: t, end });
    t = end;
  }
  return out;
}

/** "4:00" style for a part's time range on its card. */
export function clipHms(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
}
// > run_job's 60-min timeout (modal_motion.py): a full batch of analyses may wait in Modal's GPU queue
const ANALYSE_STALE_MS = 75 * 60_000;
// a split source's parts (part 1 may fetch the whole video first; many parts queue for the GPUs; analyze_job ≤ 2 h)
const SPLIT_STALE_EXTRA_MS = 75 * 60_000;

/** "tiktok" = a LIVE replay (its HLS playlist); "tiktoklive" = a LIVE on now (recorded first, then analysed). */
export type ClipSourceType = "youtube" | "gdrive" | "upload" | "tiktok" | "tiktoklive";

/** How long a LIVE on now may be recorded (minutes) — up to 10 h; past 4 h the recording is analysed in parts. */
export const LIVE_RECORD_MINUTES = [15, 30, 60, 120, 180, 240, 360, 480, 600] as const;
export function cleanLiveMinutes(raw: unknown): number {
  const n = Math.round(Number(raw));
  return (LIVE_RECORD_MINUTES as readonly number[]).includes(n) ? n : 60;
}

// a TikTok LIVE on now: tiktok.com/@name(/live), a share link (vt./vm.tiktok.com, tiktok.com/t/…), a
// tiktok.com/share/live/<room> link, or just @name
const TT_LIVE_PAGE = /^https?:\/\/(?:www\.|m\.)?tiktok\.com\/@([\w.-]{2,40})(?:\/live)?\/?(?:[?#].*)?$/i;
// share codes carry "-" and "_" too (a phone share link, 2026-11-07: vt.tiktok.com/ZS9f8NfmS2oNV-L69qc/)
const TT_SHARE = /^https?:\/\/(?:(?:vt|vm)\.tiktok\.com\/[\w-]+|(?:www\.)?tiktok\.com\/t\/[\w-]+|(?:www\.|m\.)?tiktok\.com\/share\/live\/\d+)\/?(?:[?#].*)?$/i;
const TT_AT = /^@([\w.-]{2,40})$/;
export function tiktokLiveLink(raw: unknown): { url: string; user?: string } | null {
  const u = String(raw ?? "").trim();
  const m = TT_LIVE_PAGE.exec(u) ?? TT_AT.exec(u);
  if (m) return { url: `https://www.tiktok.com/@${m[1]}/live`, user: m[1] };
  return TT_SHARE.test(u) ? { url: u.split("#")[0] } : null;
}
export type ClipDuration = "15" | "30" | "60" | "auto";
export type ClipperOptions = {
  duration: ClipDuration;
  count: "auto" | number;
  focus?: string;
  range?: { start: number; end: number } | null;
  language: "auto" | "ms" | "en" | "id";
};
export type HeatPoint = { start: number; end: number; value: number };
/** A transcript line; spk = the speaker (diarization, "S1"…), tags = audio events right there ("KETAWA", "TEPUK"…). */
export type Line = { start: number; end: number; text: string; spk?: string; tags?: string[] };
/** The judges' rubric, 0–10 each. */
export type ClipScores = { hook: number; flow: number; value: number; payoff: number };
export type ClipperClip = {
  start: number;
  end: number;
  title: string;
  hook: string;
  score: number;
  reason: string;
  caption: string;
  hashtags: string[];
  quote: string;
  text: string;
  interest?: number;
  scores?: ClipScores;
  /** a 2–3 s cold open: the clip's strongest line teased before it starts (source seconds) */
  flash?: { start: number; end: number } | null;
  speakers?: string[];
  /** the director looked at 6 frames of the clip: 0–10 + what it saw (top candidates only) */
  visual?: { score: number; note: string };
  /** "➕ Cari lagi klip" round that found it (none = the first analysis) */
  batch?: number;
  /** a STITCHED clip: 2–4 moments played as one clip, in this order (source seconds); start / end = their span */
  parts?: ClipPart[];
};
/** Most clips one analysis can hold (the first pick + every "➕ Cari lagi klip" round). */
export const MAX_ANALYSIS_CLIPS = 120;
/** Most clips one Studio render can start at once (one per History row, rendered side by side). */
export const MAX_RENDER_CLIPS = 50;
export type ClipperAnalysis = {
  source_type: ClipSourceType;
  title?: string | null;
  channel?: string | null;
  duration: number;
  thumb?: string | null;
  video_id?: string | null;
  language?: string | null;
  media_url?: string | null;
  heatmap: HeatPoint[];
  caption_source?: string;
  transcript_url?: string | null;
  lines?: number;
  summary: string;
  clips: ClipperClip[];
  director?: string | null;
  plan_error?: string | null;
  /** diarized speaker turns [start, end, "S1"] (source seconds), when the audio engine had speakers */
  turns?: [number, number, string][];
};

const YT_ID = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;
const GD_ID = /(?:\/file\/d\/|[?&]id=|\/open\?id=)([A-Za-z0-9_-]{20,})/;
const UPLOAD_HOST = /^https:\/\/peninglab-content\.s3\.[a-z0-9-]+\.backblazeb2\.com\/clipper-uploads\//;

/** What a clip's overlays must serve: the video's title + summary + why this clip was picked (≤ 600 chars). */
export function clipContext(a: { title?: string | null; summary?: string; clips?: { start: number; end: number; title?: string; reason?: string }[] } | null | undefined, start: number, end: number): string {
  if (!a) return "";
  const c = (a.clips ?? []).find((x) => Math.abs(Number(x.start) - start) < 3 && Math.abs(Number(x.end) - end) < 6);
  return [a.title, a.summary, c ? `Klip ini: ${c.title ?? ""} — ${c.reason ?? ""}` : ""].filter((x) => x && String(x).trim()).join(" · ").replace(/\s+/g, " ").slice(0, 600);
}

/** A client's source, checked and made canonical (null: not a link we can read). */
export function cleanSource(type: unknown, url: unknown, name?: unknown): { type: ClipSourceType; url: string; name?: string; video_id?: string } | null {
  const u = String(url ?? "").trim();
  if (type === "youtube") {
    const m = YT_ID.exec(u);
    return m ? { type, url: `https://www.youtube.com/watch?v=${m[1]}`, video_id: m[1] } : null;
  }
  if (type === "gdrive") {
    const m = GD_ID.exec(u);
    return m && /drive\.google\.com|docs\.google\.com/.test(u) ? { type, url: `https://drive.google.com/file/d/${m[1]}/view` } : null;
  }
  if (type === "upload") {
    return UPLOAD_HOST.test(u) ? { type, url: u, name: String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "Video" } : null;
  }
  // a TikTok LIVE on now (the TikTok LIVE source takes either kind of link: this one, or a replay below)
  if (type === "tiktoklive" || type === "tiktok") {
    const live = tiktokLiveLink(u);
    if (live) return { type: "tiktoklive", url: live.url, name: live.user ? `LIVE @${live.user}` : "TikTok LIVE" };
    if (type === "tiktoklive") return null;
  }
  // a TikTok LIVE replay (Seller Center → LIVE Dashboard → Replay): its HLS playlist on TikTok's CDN — signed, no login
  if (type === "tiktok") {
    let host = "";
    try {
      const x = new URL(u);
      if (x.protocol !== "https:") return null;
      host = x.hostname;
    } catch { return null; }
    const cdn = /(^|\.)(akamaized\.net|tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|byteoversea\.com|tiktokv\.com|tiktokv\.us|ibytedtos\.com)$/;
    return cdn.test(host) && /\.m3u8/i.test(u)
      ? { type, url: u, name: String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "TikTok LIVE" } : null;
  }
  return null;
}

export function cleanOptions(raw: any): ClipperOptions {
  const duration: ClipDuration = ["15", "30", "60", "auto"].includes(String(raw?.duration)) ? String(raw.duration) as ClipDuration : "30";
  const n = Number(raw?.count);
  const count = raw?.count === "auto" || !Number.isFinite(n) ? "auto" : Math.max(1, Math.min(MAX_RENDER_CLIPS, Math.round(n)));
  const s = Number(raw?.range?.start);
  const e = Number(raw?.range?.end);
  const range = Number.isFinite(s) && Number.isFinite(e) && e - s >= 20 && s >= 0 ? { start: s, end: e } : null;
  const language = (["ms", "en", "id"].includes(raw?.language) ? raw.language : "auto") as ClipperOptions["language"];
  const focus = String(raw?.focus ?? "").replace(/\s+/g, " ").trim().slice(0, 300) || undefined;
  return { duration, count, focus, range, language };
}

// ── the director ─────────────────────────────────────────────────────────────

const BOUNDS: Record<ClipDuration, { min: number; max: number; say: string }> = {
  "15": { min: 9, max: 24, say: "about 15 s (10–22 s)" },
  "30": { min: 18, max: 45, say: "about 30 s (20–40 s)" },
  "60": { min: 38, max: 80, say: "about 60 s (45–75 s)" },
  auto: { min: 12, max: 90, say: "whatever each moment needs to land complete — 15 to 90 s, varied (some ~20–30 s, some ~40–60 s, a deep story up to ~90 s)" },
};
const LANG_NAME: Record<string, string> = { ms: "Bahasa Melayu (Malaysia)", id: "Bahasa Indonesia", en: "English" };

function countTarget(o: ClipperOptions, dur: number): { min: number; max: number; say: string } {
  if (o.count !== "auto") {
    const n = o.count;
    return { min: Math.max(1, n - 1), max: n + 1, say: `${n} clips (±1)` };
  }
  const [a, b] = dur <= 300 ? [2, 5] : dur <= 900 ? [4, 8] : dur <= 1800 ? [6, 12] : dur <= 3600 ? [8, 16] : [10, 20];
  return { min: a, max: b, say: `${a}–${b} clips — as many as the video has strong standalone moments, never filler` };
}

const interestOf = (heat: HeatPoint[], s: number, e: number): number => {
  const hit = heat.filter((h) => h.end > s && h.start < e);
  if (hit.length) return hit.reduce((a, h) => a + h.value, 0) / hit.length;
  if (!heat.length) return 0;
  const mid = (s + e) / 2;
  return heat.reduce((best, h) => (Math.abs((h.start + h.end) / 2 - mid) < Math.abs((best.start + best.end) / 2 - mid) ? h : best)).value;
};

const SIGNALS = `SIGNALS IN THE TRANSCRIPT (when present):
- "S1: …", "S2: …" = who is speaking (speaker separation). A strong clip often holds a complete exchange: the question / provocation (one speaker) AND the full answer (the other). Never start in the middle of someone's answer; never end before the answer lands.
- Tags after a line describe the AUDIO right there: [KETAWA] laughter (the line before it landed — a punchline), [TEPUK] applause, [SORAK] cheering, [JERIT] raised / shouting voice (emotion, conflict, excitement), [MUZIK] music (usually intro / outro / transition — avoid). Laughter and applause are evidence the moment works — let them pull the clip's end to include the reaction (1–2 s).`;

const RUBRIC = `SCORE EACH CLIP (honest, not generous — most clips are 5–7):
- "hook" 0–10: do the first 3 seconds stop the scroll on their own?
- "flow" 0–10: does it stand alone — setup inside, no missing context, one idea?
- "value" 0–10: emotion, humour, surprise, controversy, or practical value (a tip, a number, a how-to, a lesson)?
- "payoff" 0–10: does it END on the payoff (answer, punchline, twist, lesson) — a complete sentence?
- "score" 1–100: overall viral potential for TikTok / Reels / Shorts in Malaysia.`;

const SYSTEM = (o: ClipperOptions, langName: string, durSay: string, hasHeat: boolean) => `You are PeningLab's MASTER DIRECTOR for short-form video, working as a viral clip editor: you find the moments in a long video that will perform best as standalone TikTok / Reels / Shorts clips, for a Malaysian audience.

THE VIDEO'S LANGUAGE: ${langName}. Write "title", "hook", "caption", "hashtags" and "quote" 100% in ${langName} — never translate the video into another language, not even when the focus request is written in another one (Arabic / Islamic greetings inside a Malay or Indonesian video stay as they are; the output stays in ${langName}). Write "reason" and "summary" in Bahasa Melayu (Malaysia) — the client reads them.

WHAT MAKES A WINNING CLIP (TikTok 2026):
- It opens on a hook: the first spoken line already pulls — a bold claim, a surprising number, a question, a conflict, a confession, "the mistake everyone makes", a strong opinion. Never open on "so…", a greeting, a filler or the middle of an explanation; start where the hook starts.
- It stands alone: a viewer who never saw the full video understands it — the setup is inside the clip, and it ends on the payoff (the answer, the punchline, the lesson, the twist), on a complete sentence, never mid-thought.
- One idea per clip; every clip a different topic / moment — no near-duplicates, no filler, no intro / outro / sponsor read / "like and subscribe".
- Energy, emotion, humour, controversy, practical value (a tip, a number, a how-to) and story beats rank highest.${hasHeat ? `
- AUDIENCE DATA: each transcript line carries "interest" (0–1) — how much viewers replayed / engaged there (YouTube "most replayed"; for a recorded TikTok LIVE, how many watched and how fast people joined / followed at that moment; else the loudness curve). Prefer moments with high interest, but only when the content there truly works as a clip.` : ""}

${SIGNALS}

CLIP LENGTH: ${durSay}. HARD LIMIT: from the start of "from" to the end of "to" is at most ${BOUNDS[o.duration].max} s and at least ${BOUNDS[o.duration].min} s — count it with the line times. A moment that needs longer: take its strongest stretch (the setup line + the payoff), not the whole story.${o.focus ? `
CLIENT FOCUS: the client wants clips about: "${o.focus}". Prefer moments that fit it — they must still work as strong standalone clips.` : ""}

${RUBRIC}

FIELDS PER CLIP:
- "from" / "to": the transcript line IDs (e.g. "L118") where the clip begins and ends — "from" is the line whose first words already pull (the hook / the setup the clip needs), "to" is the line where the payoff completes (plus the laughter / reaction right after it). Copy IDs exactly from the transcript. Clips never overlap.
- "flash": OPTIONAL line ID inside the clip (not its first lines) — the single most striking line (the punchline / shock / big number) to tease as a 2–3 s cold open BEFORE the clip starts. Only when that line is clearly stronger than the clip's own opening; otherwise omit.
- "parts": OPTIONAL — a STITCHED clip: 2–${MAX_PARTS} moments from different places in the video played as ONE clip, in play order: [{"from": "L…", "to": "L…"}, …]. Only when stitching makes a clearly stronger clip than any single stretch — at most 1 in 4 clips:
  • open on the payoff / punchline / most shocking line (from later in the video), then the setup that leads to it;
  • a question or claim made early + the answer given much later (the rambling in between dropped);
  • a list told across the video ("3 tanda…", "2 kesilapan…") — each point from where it is said.
  Each part is a complete thought (≥ 3 s, whole sentences), parts never overlap, the parts' lengths added up stay within the length limits. A stitched clip gives "parts" INSTEAD of "from" / "to", and no "flash".
  In a part of the video longer than ~8 minutes, include 1–3 stitched candidates whenever the material allows (a payoff-first cut, a question + its answer, a list across the video) — the judges keep only the strong ones.
- "title": ≤ 8 words, the catchy post title. NEVER first person (no "saya / aku / gue / I / my") — the client posting it is not the speaker: name the speaker or their role from the video title / channel ("Dr. X dedah…", "Host bongkar…", "CEO explains…") or use curiosity framing ("Fakta sebenar tentang…", "Kenapa ramai gagal…").
- "hook": ≤ 6 words, the on-screen hook text for the first 2.5 s — the clip's promise, punchy, in the speaker's words or meaning (not a copy of the title).
- "scores": {"hook", "flow", "value", "payoff"} and "score" — see SCORE EACH CLIP.
- "reason": ≤ 20 words, why it will perform.
- "quote": one verbatim line from the clip.
- "caption": a 1–2 sentence social caption that makes people watch.
- "hashtags": 3–6 relevant hashtags (lowercase, with #).

Return ONLY JSON: {"summary": "1–2 sentences: what this part of the video is about", "clips": [{"from": "L…", "to": "L…", "flash"?: "L…", "parts"?: [{"from": "L…", "to": "L…"}], "title": string, "hook": string, "scores": {"hook": n, "flow": n, "value": n, "payoff": n}, "score": number, "reason": string, "quote": string, "caption": string, "hashtags": [string]}]} — sorted by score, best first.`;

/** The lines the prompt shows (≤ ~4000 per part: a longer part is merged pairwise) — their IDs (L1, L2, …) are what
 *  the model answers with, so a boundary is always a real line (no invented seconds). */
function promptLines(lines: Line[]): Line[] {
  let ls = lines;
  while (ls.length > 4000) {
    const m: Line[] = [];
    for (let i = 0; i < ls.length; i += 2) {
      const a = ls[i], b = ls[i + 1];
      m.push(b ? { start: a.start, end: b.end, text: `${a.text} ${b.text}`, spk: a.spk, tags: [...(a.tags ?? []), ...(b.tags ?? [])] } : a);
    }
    ls = m;
  }
  return ls;
}

const lineRow = (l: Line, id: number, heat: HeatPoint[]) =>
  `L${id} ${l.start.toFixed(1)}|${l.end.toFixed(1)}${heat.length ? `|${interestOf(heat, l.start, l.end).toFixed(2)}` : ""} ${l.spk ? `${l.spk}: ` : ""}${l.text}${l.tags?.length ? ` [${[...new Set(l.tags)].join("] [")}]` : ""}`;

const lineAt = (ls: Line[] | undefined, id: unknown): Line | null => {
  const m = /^L?(\d+)$/i.exec(String(id ?? "").trim());
  return ls && m ? ls[Number(m[1]) - 1] ?? null : null;
};
/** A line that continues a thought ("jadi…", "tapi…", "so…") can't open a clip: its setup is the line before. */
const CONTINUES = /^(jadi|tapi|sebab|so|but|and|dan|lepas tu|pastu|then|because|kerana|oleh itu|maka|tu (la|lah)|haa?)\b/i;

const clamp10 = (v: unknown) => Math.max(0, Math.min(10, Math.round((Number(v) || 0) * 10) / 10));
const scoresOf = (v: any): ClipScores | undefined =>
  v && typeof v === "object" && ["hook", "flow", "value", "payoff"].some((k) => Number.isFinite(Number(v[k])))
    ? { hook: clamp10(v.hook), flow: clamp10(v.flow), value: clamp10(v.value), payoff: clamp10(v.payoff) }
    : undefined;

/** The model's clips held to the transcript: lines snapped, length bounds, no overlaps, best first. */
export function validateClips(raw: any, lines: Line[], heat: HeatPoint[], o: ClipperOptions, dur: number, idLines?: Line[], keepAll = false): ClipperClip[] {
  const b = BOUNDS[o.duration];
  const lo = o.range ? o.range.start : 0;
  const hi = o.range ? Math.min(o.range.end, dur || o.range.end) : dur || Infinity;
  const inRange = lines.filter((l) => l.start >= lo - 0.5 && l.end <= hi + 0.5);
  if (!inRange.length) return [];
  const txt = (v: unknown, n: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const out: ClipperClip[] = [];
  const nearestStart = (t: number) => inRange.reduce((best, l, i) => (Math.abs(l.start - t) < Math.abs(inRange[best].start - t) ? i : best), 0);
  const nearestEnd = (t: number) => inRange.reduce((best, l, i) => (Math.abs(l.end - t) < Math.abs(inRange[best].end - t) ? i : best), 0);
  for (const c of Array.isArray(raw?.clips) ? raw.clips : []) {
    // a STITCHED clip: its parts snapped to lines, each a complete stretch, none overlapping, the total within bounds
    if (Array.isArray(c?.parts) && c.parts.length >= 2) {
      const ps: { si: number; ei: number }[] = [];
      for (const rp of c.parts.slice(0, MAX_PARTS)) {
        const pf = lineAt(idLines, rp?.from), pt = lineAt(idLines, rp?.to);
        const ps0 = pf ? pf.start : Number(rp?.start), pe0 = pt ? pt.end : Number(rp?.end);
        if (!Number.isFinite(ps0) || !Number.isFinite(pe0) || pe0 <= ps0) { ps.length = 0; break; }
        let si = nearestStart(ps0);
        const ei = nearestEnd(pe0);
        if (ei < si) { ps.length = 0; break; }
        if (si > 0 && CONTINUES.test(inRange[si].text)) si--;
        ps.push({ si, ei });
      }
      const len = (q: { si: number; ei: number }) => inRange[q.ei].end - inRange[q.si].start;
      const total = () => ps.reduce((a, q) => a + len(q), 0);
      // too long → drop lines from the end of the last part
      while (ps.length >= 2 && total() > b.max && ps[ps.length - 1].ei > ps[ps.length - 1].si) ps[ps.length - 1].ei--;
      const overlapping = ps.some((q, i) => ps.some((r, j) => j > i && Math.min(inRange[q.ei].end, inRange[r.ei].end) - Math.max(inRange[q.si].start, inRange[r.si].start) > 0.3));
      const title = txt(c?.title, 90);
      if (ps.length >= 2 && title && !overlapping && ps.every((q) => len(q) >= 2.5) && total() >= Math.max(8, b.min * 0.6) && total() <= b.max + 8) {
        const parts = ps.map((q) => ({ start: Math.round(inRange[q.si].start * 100) / 100, end: Math.round(inRange[q.ei].end * 100) / 100 }));
        const s = Math.min(...parts.map((x) => x.start)), e = Math.max(...parts.map((x) => x.end));
        const tags = (Array.isArray(c?.hashtags) ? c.hashtags : String(c?.hashtags ?? "").split(/[\s,]+/))
          .map((h: unknown) => String(h ?? "").trim().toLowerCase().replace(/^#?/, "#").replace(/[^#\p{L}\p{N}_]/gu, ""))
          .filter((h: string) => h.length > 1).slice(0, 6);
        const spks = [...new Set(ps.flatMap((q) => inRange.slice(q.si, q.ei + 1).map((l) => l.spk)).filter((x): x is string => !!x))];
        const sc = scoresOf(c?.scores);
        const interest = heat.length ? parts.reduce((a, x) => a + interestOf(heat, x.start, x.end) * (x.end - x.start), 0) / Math.max(1, total()) : null;
        out.push({
          start: s, end: e, parts, title,
          hook: txt(c?.hook, 60) || title.split(" ").slice(0, 6).join(" "),
          score: Math.max(1, Math.min(100, Math.round(Number(c?.score) || 60))),
          reason: txt(c?.reason, 220), caption: txt(c?.caption, 400), hashtags: tags, quote: txt(c?.quote, 240),
          text: ps.map((q) => inRange.slice(q.si, q.ei + 1).map((l) => l.text).join(" ")).join(" … ").slice(0, 2400),
          ...(interest !== null ? { interest: Math.round(interest * 100) / 100 } : {}),
          ...(sc ? { scores: sc } : {}),
          ...(spks.length ? { speakers: spks } : {}),
        });
      }
      continue;
    }
    const fl = lineAt(idLines, c?.from), tl = lineAt(idLines, c?.to);
    const s0 = fl ? fl.start : Number(c?.start), e0 = tl ? tl.end : Number(c?.end);
    if (!Number.isFinite(s0) || !Number.isFinite(e0) || e0 <= s0) continue;
    // the line that starts nearest the given start, the line that ends nearest the given end
    let si = inRange.reduce((best, l, i) => (Math.abs(l.start - s0) < Math.abs(inRange[best].start - s0) ? i : best), 0);
    let ei = inRange.reduce((best, l, i) => (Math.abs(l.end - e0) < Math.abs(inRange[best].end - e0) ? i : best), 0);
    if (ei < si) continue;
    // a clip can't open mid-thought: pull in the line before when it fits
    if (si > 0 && CONTINUES.test(inRange[si].text) && inRange[ei].end - inRange[si - 1].start <= b.max) si--;
    // too long → drop lines from the end; too short → add the next lines
    while (ei > si && inRange[ei].end - inRange[si].start > b.max) ei--;
    while (ei < inRange.length - 1 && inRange[ei].end - inRange[si].start < b.min) ei++;
    const s = inRange[si].start, e = inRange[ei].end;
    if (e - s < Math.max(5, b.min * 0.6) || e - s > b.max + 8) continue;
    const title = txt(c?.title, 90);
    if (!title) continue;
    const tags = (Array.isArray(c?.hashtags) ? c.hashtags : String(c?.hashtags ?? "").split(/[\s,]+/))
      .map((h: unknown) => String(h ?? "").trim().toLowerCase().replace(/^#?/, "#").replace(/[^#\p{L}\p{N}_]/gu, ""))
      .filter((h: string) => h.length > 1).slice(0, 6);
    // the cold-open tease: a line inside the clip, past its opening
    const fz = lineAt(idLines, c?.flash) ?? (c?.flash && typeof c.flash === "object" ? { start: Number(c.flash.start), end: Number(c.flash.end), text: "" } : null);
    const flash = fz && Number.isFinite(fz.start) && Number.isFinite(fz.end) && fz.start >= s + Math.min(4, (e - s) * 0.2) && fz.end <= e + 0.5 && fz.end > fz.start
      ? { start: Math.round(fz.start * 100) / 100, end: Math.round(Math.min(fz.end, fz.start + 3.2) * 100) / 100 } : null;
    const spks = [...new Set(inRange.slice(si, ei + 1).map((l) => l.spk).filter((x): x is string => !!x))];
    const sc = scoresOf(c?.scores);
    out.push({
      start: Math.round(s * 100) / 100, end: Math.round(e * 100) / 100, title,
      hook: txt(c?.hook, 60) || title.split(" ").slice(0, 6).join(" "),
      score: Math.max(1, Math.min(100, Math.round(Number(c?.score) || 60))),
      reason: txt(c?.reason, 220), caption: txt(c?.caption, 400), hashtags: tags, quote: txt(c?.quote, 240),
      text: inRange.slice(si, ei + 1).map((l) => l.text).join(" ").slice(0, 2400),
      ...(heat.length ? { interest: Math.round(interestOf(heat, s, e) * 100) / 100 } : {}),
      ...(sc ? { scores: sc } : {}),
      ...(flash ? { flash } : {}),
      ...(spks.length ? { speakers: spks } : {}),
    });
  }
  // best first; a clip overlapping a better one is dropped (part by part for stitched clips)
  out.sort((a, z) => z.score - a.score);
  const kept: ClipperClip[] = [];
  for (const c of out) if (!kept.some((k) => partsOverlap(c, k) > 0.5)) kept.push(c);
  return keepAll ? kept : kept.slice(0, o.count === "auto" ? 25 : o.count + 2);
}

/** No usable answer from the model: the most-replayed (or loudest) stretches, cut on line boundaries. */
export function fallbackClips(lines: Line[], heat: HeatPoint[], o: ClipperOptions, dur: number, title: string,
  taken: { start: number; end: number }[] = []): ClipperClip[] {
  const target = o.duration === "auto" ? 40 : Number(o.duration);
  const n = o.count === "auto" ? Math.max(3, Math.min(8, Math.round(dur / 600) + 3)) : o.count;
  const scored = lines.map((l, i) => ({ i, v: (heat.length ? interestOf(heat, l.start, l.end) : 0.5) + (l.tags?.some((t) => t === "KETAWA" || t === "TEPUK") ? 0.3 : 0) }))
    .filter(({ i }) => !o.range || (lines[i].start >= o.range.start && lines[i].end <= o.range.end))
    .sort((a, b) => b.v - a.v);
  const raw: any[] = [];
  for (const { i } of scored) {
    if (raw.length >= n) break;
    const s = lines[i].start;
    let j = i;
    while (j < lines.length - 1 && lines[j].end - s < target) j++;
    if (raw.some((c) => s < c.end + 20 && lines[j].end > c.start - 20)) continue;
    if (overlapsTaken({ start: s, end: lines[j].end }, taken)) continue;
    raw.push({ start: s, end: lines[j].end, title: `${title.split(" ").slice(0, 5).join(" ")} · Momen ${raw.length + 1}`, score: 70 - raw.length * 3,
      reason: "Bahagian paling ramai tonton semula / paling bertenaga dalam video.", hook: lines[i].text.split(" ").slice(0, 6).join(" ") });
  }
  return validateClips({ clips: raw }, lines, heat, o, dur).filter((c) => !overlapsTaken(c, taken));
}

/** The video split into parts the director reads in parallel (~25 min each, 60 s overlap) — one pass over a 3-hour
 *  transcript loses the middle; per-part candidates are pooled and ranked by the judges. */
function partsOf(ls: Line[], partSec = 1500, overlap = 60): { a: number; b: number; ids: number[] }[] {
  if (!ls.length) return [];
  const t0 = ls[0].start, t1 = ls[ls.length - 1].end;
  if (t1 - t0 <= partSec * 1.25) return [{ a: t0, b: t1, ids: ls.map((_, i) => i) }];
  const n = Math.ceil((t1 - t0) / partSec);
  const size = (t1 - t0) / n;
  const out: { a: number; b: number; ids: number[] }[] = [];
  for (let k = 0; k < n; k++) {
    const a = t0 + k * size, b = k === n - 1 ? t1 : t0 + (k + 1) * size;
    const ids = ls.map((l, i) => ({ l, i })).filter(({ l }) => l.end > a - overlap && l.start < b + overlap).map(({ i }) => i);
    if (ids.length >= 3) out.push({ a, b, ids });
  }
  return out;
}

/** One source video's identity across analyses (the originality guard): the YouTube id, else the source link / our
 *  copy of the upload — the same video analysed twice shares it. */
export function clipSourceKey(meta: { source?: { type?: string; url?: string } | null; analysis?: { video_id?: string | null; media_url?: string | null } | null } | null | undefined): string {
  const vid = meta?.analysis?.video_id;
  if (vid) return `yt:${vid}`;
  const u = String(meta?.source?.url || meta?.analysis?.media_url || "").trim();
  if (!u) return "";
  try {
    const x = new URL(u);
    return `${x.hostname.replace(/^www\./, "")}${x.pathname}`.toLowerCase().slice(0, 300);
  } catch {
    return u.slice(0, 300);
  }
}

/** A new clip that reuses a moment already taken (any real overlap — a shared half-second at a boundary is fine). */
export function overlapsTaken(c: { start: number; end: number; parts?: ClipPart[] }, taken: { start: number; end: number; parts?: ClipPart[] }[]): boolean {
  return taken.some((t) => partsOverlap(c, t) > 0.5);
}

// words that say nothing about a title's topic (Malay / Indonesian / English)
const TITLE_STOP = new Set(["yang", "dan", "ini", "itu", "dia", "kena", "tak", "tidak", "nak", "boleh", "dengan", "untuk", "dalam", "pada", "kalau",
  "dari", "daripada", "sebab", "macam", "lagi", "je", "jer", "pun", "ada", "akan", "the", "and", "for", "you", "your", "this", "that", "with", "how", "why", "what"]);
const titleWords = (t: string) => new Set(t.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)
  .filter((w) => w.length > 2 && !TITLE_STOP.has(w)));
/** Two titles about the same thing (word overlap ≥ 60 %) — e.g. the same pitch told again later in a LIVE. */
export function similarTitle(a: string, b: string): boolean {
  const x = titleWords(a), y = titleWords(b);
  if (!x.size || !y.size) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.6;
}
/** A clip that is new: not on a taken moment, and not the same story under a near-identical title. */
export function isFreshClip(c: { start: number; end: number; title?: string; parts?: ClipPart[] }, taken: { start: number; end: number; title?: string; parts?: ClipPart[] }[]): boolean {
  return !overlapsTaken(c, taken) && !taken.some((t) => t.title && c.title && similarTitle(t.title, c.title));
}

export async function directClips(opts: {
  meta: { title?: string | null; channel?: string | null; duration: number; language?: string | null };
  heatmap: HeatPoint[];
  lines: Line[];
  options: ClipperOptions;
  deadline?: number;
  /** "➕ Cari lagi klip": the clips already found — new ones are other moments and other topics */
  exclude?: { start: number; end: number; title?: string; parts?: ClipPart[] }[];
}): Promise<{ summary: string; clips: ClipperClip[]; director: string | null; fallback: boolean }> {
  const { meta, heatmap, lines, options: o } = opts;
  const taken = (opts.exclude ?? []).filter((t) => Number.isFinite(t.start) && Number.isFinite(t.end) && t.end > t.start);
  // "➕ Cari lagi klip": off a taken moment, not a taken story again, and within the round no story twice either
  const fresh = (cs: ClipperClip[]) => {
    if (!taken.length) return cs;
    const out: ClipperClip[] = [];
    for (const c of cs) if (isFreshClip(c, taken) && isFreshClip(c, out)) out.push(c);
    return out;
  };
  const lang = (o.language !== "auto" ? o.language : meta.language) || "ms";
  const langName = LANG_NAME[lang] ?? `the video's own language (code "${lang}")`;
  const cnt = countTarget(o, meta.duration);
  const system = SYSTEM(o, langName, BOUNDS[o.duration].say, heatmap.length > 0);
  const ranged = o.range ? lines.filter((l) => l.start >= o.range!.start - 0.5 && l.end <= o.range!.end + 0.5) : lines;
  const shown = promptLines(ranged);
  const parts = partsOf(shown);
  // per part: ~2.5× its share of the final count (min 3) — the judges cut the pool down
  const perPart = Math.max(3, Math.min(16, Math.ceil((cnt.max * 2.5) / Math.max(1, parts.length))));
  // the moments already clipped, as line IDs of this part (+ every title, so the topics differ too)
  const lineIdAt = (t: number, key: "start" | "end") => shown.reduce((best, l, i) => (Math.abs(l[key] - t) < Math.abs(shown[best][key] - t) ? i : best), 0) + 1;
  const takenNote = (a: number, b: number) => {
    if (!taken.length) return "";
    const here = taken.flatMap((t) => clipParts(t).filter((p) => p.end > a - 60 && p.start < b + 60)
      .map((p) => `L${lineIdAt(p.start, "start")}–L${lineIdAt(p.end, "end")}${t.title ? ` "${t.title}"` : ""}`));
    const titles = taken.map((t) => t.title).filter(Boolean).slice(0, 60);
    return `\nALREADY CLIPPED — the client has these clips. Find OTHER moments: never reuse, overlap or lead into these lines (not the setup just before one, not its continuation just after), and never the same story / pitch again when the speaker repeats it at another time — new topics and angles only, not covered by the titles below.${here.length ? `\nTaken in this part: ${here.join("; ")}` : ""}${titles.length ? `\nTitles already used: ${titles.map((x) => `"${x}"`).join(", ")}` : ""}`;
  };
  const head = `VIDEO: "${meta.title || "(no title)"}"${meta.channel ? ` — channel / host: ${meta.channel}` : ""}. Length ${Math.round(meta.duration)} s.${o.range ? ` Only use ${Math.round(o.range.start)}–${Math.round(o.range.end)} s.` : ""}`;
  const partDeadline = opts.deadline ? opts.deadline - 85_000 : undefined;
  let director: string | null = null;
  const summaries: string[] = [];
  const results = await Promise.all(parts.map(async (p, k) => {
    const block = p.ids.map((i) => lineRow(shown[i], i + 1, heatmap)).join("\n");
    const user = `${head}
${parts.length > 1 ? `This is PART ${k + 1} of ${parts.length} (${Math.round(p.a / 60)}–${Math.round(p.b / 60)} min). Find the best clip candidates in THIS part only — up to ${perPart}, real standouts only (fewer is fine when the part is weak).` : `Find the clips: ${cnt.say}.`}${takenNote(p.a, p.b)}
TRANSCRIPT (ID start|end${heatmap.length ? "|interest" : ""} [speaker:] text [audio tags]):
---
${block}
---
JSON only.`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await orChat({
        modelKey: "model_motion",
        systemPrompt: system,
        userPrompt: attempt === 0 ? user : `${user}\n\nYour previous answer was not valid JSON. Return ONLY the JSON object.`,
        temperature: 0.4,
        maxTokens: parts.length > 1 ? 8000 : 10000,
        timeoutMs: parts.length > 1 ? 150_000 : 200_000,
        // a stalled pool (code28 held one for 125 s, then 524) must not hold the analysis: the next provider starts
        // beside it after 60 s (a healthy answer streams well inside that)
        hedgeAfterMs: 60_000,
        stream: true,
        validate: (c) => { try { return Array.isArray(extractJson(c)?.clips); } catch { return false; } },
        ...(partDeadline ? { deadline: partDeadline } : {}),
        logFeature: "clipper_director",
      });
      if (!r.ok || !r.content) continue;
      try {
        const raw = extractJson(r.content);
        director ??= `${(r as any).provider ?? "?"}/${(r as any).model ?? "?"}`;
        if (raw?.summary) summaries[k] = String(raw.summary).replace(/\s+/g, " ").trim();
        const got = fresh(validateClips(raw, lines, heatmap, o, meta.duration, shown, true));
        if (process.env.CLIPPER_DEBUG) {
          const rawParts = (Array.isArray(raw?.clips) ? raw.clips : []).filter((c: any) => Array.isArray(c?.parts));
          console.log(`[clipper] part ${k}: ${raw?.clips?.length ?? 0} raw, ${rawParts.length} stitched raw ${JSON.stringify(rawParts.map((c: any) => c.parts)).slice(0, 400)} → ${got.length} valid, ${got.filter((c) => c.parts).length} stitched`);
        }
        return got;
      } catch { /* retry */ }
    }
    return [] as ClipperClip[];
  }));
  // the pool: every part's candidates, a clip overlapping a better one dropped, the strongest ~30 go to the judges
  const pool: ClipperClip[] = [];
  for (const c of results.flat().sort((a, z) => z.score - a.score)) {
    if (!pool.some((k) => partsOverlap(c, k) > 0.5)) pool.push(c);
  }
  const short = pool.slice(0, Math.min(60, Math.max(cnt.max + 6, Math.ceil(cnt.max * 1.8))));
  // STITCHED clips (research 2026-12-03): one pass over the whole video for 2–4 distant moments that make a stronger
  // clip together — never on lines the picks above use; the judges keep only the strong ones
  if (meta.duration >= 480 && shown.length <= 1500 && short.length && (!opts.deadline || Date.now() < opts.deadline - 120_000)) {
    const extra = await stitchPass({ system, head, shown, lines, heatmap, o, meta, taken: [...taken, ...short], lineIdAt, deadline: opts.deadline }).catch(() => []);
    for (const c of extra) if (!short.some((k) => partsOverlap(c, k) > 0.5)) short.push(c);
  }
  if (!short.length) {
    // no AI picks: the analysis fails and its fee comes back — never the old loudness-only stand-in (the owner's call,
    // 2026-11-11: quality over a weaker result). director null = no model answered at all (DragonAPI down / no balance).
    if (!director) throw new Error("AI director tidak tersedia sekarang — cuba lagi sebentar.");
    return { summary: "", clips: [], director, fallback: false };
  }
  let ranked = short;
  if (short.length > 1 && (!opts.deadline || Date.now() < opts.deadline - 70_000)) {
    ranked = await judgeClips(short, shown, lines, heatmap, o, meta.duration, langName, opts.deadline).catch(() => short);
  }
  // a judge's fix can stretch a clip into a moment already taken
  ranked = fresh(ranked);
  // the final set: best first; "auto" keeps the strong ones within the count range
  ranked.sort((a, z) => z.score - a.score);
  const n = o.count === "auto"
    ? Math.max(cnt.min, Math.min(cnt.max, ranked.filter((c) => c.score >= 60).length))
    : o.count;
  const clips = ranked.slice(0, n);
  // a strong stitched clip keeps a place (it would otherwise fall just under the cut): it takes the weakest slot
  // (judges score an unusual cut a little lower: ≥ 50 and kept by both judges is enough)
  const stitched = ranked.find((c) => c.parts && c.score >= 50);
  if (process.env.CLIPPER_DEBUG) console.log(`[clipper] stitched in the ranking: ${JSON.stringify(ranked.filter((c) => c.parts).map((c) => [c.title, c.score]))}`);
  if (stitched && !clips.includes(stitched) && clips.length) clips[clips.length - 1] = stitched;
  const summary = (summaries.find(Boolean) && parts.length > 1
    ? summaries.filter(Boolean).slice(0, 3).join(" ")
    : summaries[0] || "").slice(0, 400);
  return { summary, clips, director, fallback: false };
}

/** The stitch pass: the whole transcript once more, asking ONLY for stitched clips (2–4 moments ≥ 45 s apart, in play
 *  order) on lines no other candidate uses. Validated like any clip; [] when the model offers none that hold up. */
async function stitchPass(o: {
  system: string; head: string; shown: Line[]; lines: Line[]; heatmap: HeatPoint[]; o: ClipperOptions;
  meta: { duration: number }; taken: { start: number; end: number; parts?: ClipPart[]; title?: string }[];
  lineIdAt: (t: number, key: "start" | "end") => number; deadline?: number;
}): Promise<ClipperClip[]> {
  const used = o.taken.flatMap((t) => clipParts(t).map((p) => `L${o.lineIdAt(p.start, "start")}–L${o.lineIdAt(p.end, "end")}`)).slice(0, 80);
  const block = o.shown.map((l, i) => lineRow(l, i + 1, o.heatmap)).join("\n");
  const r = await orChat({
    modelKey: "model_motion",
    systemPrompt: o.system,
    userPrompt: `${o.head}
TASK: STITCHED CLIPS ONLY. Find up to 3 clips that each join 2–${MAX_PARTS} moments from DIFFERENT places in the video (every part at least 45 s away from the others) into one stronger clip, in play order: a payoff / punchline first then the setup that leads to it, a question or claim + the answer given much later, or a list told across the video. Each part a complete thought (≥ 3 s). Return them with "parts" (no "from" / "to"). None that truly works → {"clips": []}.
NEVER use these lines (other clips already use them): ${used.join("; ") || "none"}
TRANSCRIPT (ID start|end${o.heatmap.length ? "|interest" : ""} [speaker:] text [audio tags]):
---
${block}
---
JSON only.`,
    temperature: 0.4,
    maxTokens: 3000,
    timeoutMs: 150_000,
    hedgeAfterMs: 60_000,
    stream: true,
    validate: (c) => { try { return Array.isArray(extractJson(c)?.clips); } catch { return false; } },
    ...(o.deadline ? { deadline: o.deadline - 75_000 } : {}),
    logFeature: "clipper_director",
  });
  if (!r.ok || !r.content) return [];
  const raw = extractJson(r.content);
  const got = validateClips(raw, o.lines, o.heatmap, o.o, o.meta.duration, o.shown, true)
    .filter((c) => c.parts && c.parts.length >= 2)
    // genuinely stitched: the parts apart (a short gap is just a normal clip with a cut)
    .filter((c) => c.parts!.every((p, i) => c.parts!.every((q, j) => i === j || Math.min(Math.abs(p.start - q.end), Math.abs(q.start - p.end)) >= 30)))
    .filter((c) => !overlapsTaken(c, o.taken));
  if (process.env.CLIPPER_DEBUG) {
    const v = validateClips(raw, o.lines, o.heatmap, o.o, o.meta.duration, o.shown, true);
    console.log(`[clipper] stitch pass: ${(raw?.clips ?? []).length} raw ${JSON.stringify((raw?.clips ?? []).map((c: any) => c.parts)).slice(0, 500)} → valid ${v.length} ${JSON.stringify(v.map((c) => c.parts ?? [c.start, c.end]))} → kept ${got.length}`);
  }
  return got.slice(0, 3);
}

/** Two judges (the same director, the candidates in opposite orders — cancels position bias) score every candidate
 *  on the rubric and keep / fix (line IDs) / reject it. Final score = judges (mostly) + the finder's score + audience
 *  interest. A candidate is dropped only when both judges reject it; judges that fail leave the pool as it was. */
async function judgeClips(clips: ClipperClip[], shown: Line[], lines: Line[], heat: HeatPoint[], o: ClipperOptions, dur: number, langName: string,
  deadline?: number): Promise<ClipperClip[]> {
  const b = BOUNDS[o.duration];
  const idx = (t: number, key: "start" | "end") => shown.reduce((best, l, i) => (Math.abs(l[key] - t) < Math.abs(shown[best][key] - t) ? i : best), 0);
  const blockOf = (c: ClipperClip, k: number) => {
    if (c.parts && c.parts.length >= 2) {
      // a stitched clip: its parts as they play, each with its lines
      const segs = c.parts.map((p, n) => {
        const si = idx(p.start, "start"), ei = idx(p.end, "end");
        const rows: string[] = [];
        for (let i = si; i <= ei; i++) rows.push(`* L${i + 1} ${shown[i].spk ? `${shown[i].spk}: ` : ""}${shown[i].text}`);
        return `  PART ${n + 1} (L${si + 1}–L${ei + 1}):\n${rows.join("\n")}`;
      });
      return `C${k} — STITCHED (${c.parts.length} moments, played in this order) — "${c.title}" — hook "${c.hook}" (${Math.round(c.parts.reduce((a, p) => a + p.end - p.start, 0))} s)\n${segs.join("\n")}`;
    }
    const si = idx(c.start, "start"), ei = idx(c.end, "end");
    const from = Math.max(0, si - 3), to = Math.min(shown.length - 1, ei + 2);
    const rows: string[] = [];
    for (let i = from; i <= to; i++) {
      const l = shown[i];
      rows.push(`${i < si ? "-" : i > ei ? "+" : "*"} L${i + 1} ${l.spk ? `${l.spk}: ` : ""}${l.text}${l.tags?.length ? ` [${[...new Set(l.tags)].join("] [")}]` : ""}`);
    }
    return `C${k} — "${c.title}" — hook "${c.hook}" (L${si + 1}–L${ei + 1}, ${Math.round(c.end - c.start)} s)\n${rows.join("\n")}`;
  };
  const sys = `You are the strict final judge of PeningLab's viral clip candidates (video language: ${langName}; audience: Malaysia; TikTok / Reels / Shorts 2026). You did NOT pick these — be critical. Lines marked * are inside the clip, - are just before it, + just after.

${SIGNALS}

${RUBRIC}

For each candidate also decide:
- "ok": it opens on a line that already pulls (no "jadi / tapi / so…" mid-thought start), the setup it needs is inside, and it ends on the payoff (a complete sentence — plus the laughter / reaction right after it when there is one).
- "fix": give new "from" / "to" line IDs. A missing setup → move FROM earlier; an ending cut mid-thought or before the reaction → move TO later. Keep the clip between ${b.min} and ${b.max} s.
- "reject": no payoff, doesn't stand alone, filler, intro / outro / sponsor read — only when a fix can't save it.
A STITCHED candidate plays its parts in the order shown, as one clip (the jump between them is fine): judge it as a whole — does it open strong, does each part follow from the one before, does it land the payoff? Only "ok" or "reject" for a stitched candidate (never "fix").
Return ONLY JSON: {"clips": [{"c": "C…", "verdict": "ok" | "fix" | "reject", "from"?: "L…", "to"?: "L…", "scores": {"hook": n, "flow": n, "value": n, "payoff": n}, "score": number, "why": "≤ 12 words"}]} — one entry per candidate.`;
  const order = clips.map((_, k) => k);
  const ask = (ord: number[]) => orChat({
    modelKey: "model_motion",
    systemPrompt: sys,
    userPrompt: ord.map((k) => blockOf(clips[k], k)).join("\n\n") + "\n\nJudge every candidate now. JSON only.",
    temperature: 0.2,
    // ~100 tokens a verdict: up to 60 candidates (a 50-clip pick) fit
    maxTokens: Math.min(12_000, 2000 + clips.length * 140),
    timeoutMs: 150_000,
    hedgeAfterMs: 45_000,
    stream: true,
    validate: (c) => { try { return Array.isArray(extractJson(c)?.clips); } catch { return false; } },
    ...(deadline ? { deadline: deadline - 8_000 } : {}),
    logFeature: "clipper_director",
  }).then((r) => {
    if (!r.ok || !r.content) return null;
    try {
      const list: any[] = extractJson(r.content)?.clips ?? [];
      const by = new Map<number, any>();
      for (const v of list) { const m = /^C?(\d+)$/i.exec(String(v?.c ?? "").trim()); if (m) by.set(Number(m[1]), v); }
      return by;
    } catch { return null; }
  }).catch(() => null);
  const [ja, jb] = await Promise.all([ask(order), ask([...order].reverse())]);
  if (!ja && !jb) return clips;
  const out: ClipperClip[] = [];
  for (const [k, c] of clips.entries()) {
    const vs = [ja?.get(k), jb?.get(k)].filter(Boolean) as any[];
    if (!vs.length) { out.push(c); continue; }
    if (vs.every((v) => v.verdict === "reject")) continue;
    let base = c;
    const fx = c.parts ? undefined : vs.find((v) => v.verdict === "fix" && v.from && v.to);
    if (fx) {
      const fl = lineAt(shown, fx.from), tl = lineAt(shown, fx.to);
      const fixed = fl && tl ? validateClips({ clips: [{ ...c, start: fl.start, end: tl.end, flash: c.flash, hashtags: c.hashtags }] }, lines, heat, o, dur, undefined, true)[0] : null;
      if (fixed) base = { ...fixed, reason: c.reason, scores: c.scores, speakers: fixed.speakers ?? c.speakers };
    }
    const js = vs.map((v) => Math.max(1, Math.min(100, Number(v.score) || 0))).filter((x) => x > 1);
    const judge = js.length ? js.reduce((a, x) => a + x, 0) / js.length : base.score;
    const subs = vs.map((v) => scoresOf(v.scores)).filter(Boolean) as ClipScores[];
    const scores = subs.length
      ? (["hook", "flow", "value", "payoff"] as const).reduce((acc, key) => ({ ...acc, [key]: Math.round((subs.reduce((a, s) => a + s[key], 0) / subs.length) * 10) / 10 }), {} as ClipScores)
      : base.scores;
    const interest = typeof base.interest === "number" ? base.interest : null;
    const final = interest !== null ? 0.55 * judge + 0.25 * c.score + 0.2 * interest * 100 : 0.7 * judge + 0.3 * c.score;
    out.push({ ...base, score: Math.max(1, Math.min(100, Math.round(final))), ...(scores ? { scores } : {}) });
  }
  if (process.env.CLIPPER_DEBUG) console.log(`[clipper] judges: ${clips.filter((c) => c.parts).length} stitched in, ${out.filter((c) => c.parts).length} kept`);
  if (!out.length) return clips;
  out.sort((a, z) => z.score - a.score);
  const kept: ClipperClip[] = [];
  for (const c of out) if (!kept.some((k) => partsOverlap(c, k) > 0.5)) kept.push(c);
  return kept;
}

// ── settle an analysis job ───────────────────────────────────────────────────

type JobRow = { id: string; user_id: string; status: string; task_id: string | null; metadata: any; created_at?: string };

/** A pending analysis: check Modal; finished → the analysis lands in metadata, failed → the error. */
export async function settleClipperJob(row: JobRow, pre?: MotionCheck): Promise<{ state: string; status?: string; error?: string; progress?: MotionProgress | null }> {
  if (row.status !== "pending") return { state: "skipped" };
  const meta = row.metadata || {};
  const admin = createAdminClient();
  // a resumed card counts from when it was started again
  const createdMs = new Date(meta.started_at || row.created_at || meta.created_at || Date.now()).getTime();
  // the analysis fee goes back when it fails (or finds nothing) — only the call that flips the row refunds, once
  const fee = Number(meta.reserved) || 0;
  const giveBack = async () => {
    if (fee > 0) await refundReserved(row.user_id, "clipper", fee, row.id);
  };
  const fail = async (msg: string, metadata?: Record<string, unknown>) => {
    const { data: flipped } = await admin.from("history").update({ status: "failed", error_message: msg, cost: 0, ...(metadata ? { metadata } : {}) })
      .eq("id", row.id).eq("status", "pending").select("id");
    if (flipped?.length) await giveBack();
  };
  // a hiccup (download, Modal, saving, the job dying) is retried once by itself, from the step it reached, before the
  // card shows "Gagal" — the client's own fixes (credit, sharing, a fresh link) are left to the "Sambung semula" button
  const retryOnce = async (reason: string): Promise<boolean> => {
    if ((Number(meta.auto_resumed) || 0) >= 1 || !clipperAutoResume(reason)) return false;
    const r = await resumeClipperJob(row, { auto: true, reason }).catch(() => null);
    // 409 = another poller resumed it a moment ago: handled — this one must not fail the card
    return !!r && (r.ok || r.status === 409);
  };
  if (!row.task_id) {
    // a part of a split long video waits while part 1's job cuts and uploads it (a 4-hour cut is GBs)
    if (Date.now() - createdMs > (meta.split ? 40 : 10) * 60_000) {
      const msg = "Analisa tidak bermula — cuba lagi.";
      if (await retryOnce(msg)) return { state: "pending" };
      await fail(msg);
      return { state: "settled", status: "failed" };
    }
    return { state: "pending" };
  }
  const r = pre ?? (await motionCheck(row.task_id));
  if (r.status === "running" || r.status === "unknown") {
    // a LIVE on now is recorded first (up to its chosen length), then analysed
    const liveMs = (Number(meta.live?.max_sec) || 0) * 1000;
    // every part of a split source: part 1 may fetch the whole file first, and a long replay's ~13 parts wait for the
    // GPUs together (Modal's own 2-h ceiling on analyze_job still ends a stuck one first)
    const splitMs = meta.split ? SPLIT_STALE_EXTRA_MS : 0;
    if (Date.now() - createdMs > ANALYSE_STALE_MS + splitMs + (liveMs ? liveMs + 15 * 60_000 : 0)) {
      const msg = "Analisa mengambil masa terlalu lama — cuba lagi.";
      // stuck: stopped first (two runs must not race on one card), then resumed once
      if ((Number(meta.auto_resumed) || 0) < 1) {
        await motionCancel(row.task_id).catch(() => null);
        if (await retryOnce(msg)) return { state: "pending" };
      }
      await fail(msg);
      return { state: "settled", status: "failed" };
    }
    return { state: "pending", progress: r.status === "running" ? r.progress ?? null : null };
  }
  if (r.status === "failed") {
    const msg = String(r.error || "Analisa gagal").slice(0, 500);
    if (await retryOnce(msg)) return { state: "pending" };
    await fail(msg, { ...meta, stage: "failed" });
    return { state: "settled", status: "failed", error: r.error };
  }
  const a = (r.result as any)?.analysis as ClipperAnalysis | undefined;
  if (!a) {
    const msg = "Analisa tidak lengkap — cuba lagi.";
    if (await retryOnce(msg)) return { state: "pending" };
    await fail(msg);
    return { state: "settled", status: "failed" };
  }
  const found = !!a.clips?.length;
  const { data: flipped } = await admin.from("history").update({
    status: "done",
    error_message: found ? null : (a.plan_error ? `AI tidak dapat memilih klip: ${a.plan_error}` : "Tiada klip ditemui."),
    prompt: String(a.title || meta.source?.name || "Video").slice(0, 200),
    thumbnail_url: a.thumb || null,
    duration: Math.round(a.duration || 0),
    ...(found ? {} : { cost: 0 }),
    metadata: { ...meta, stage: "done", analysis: a, settled_at: new Date().toISOString() },
  }).eq("id", row.id).eq("status", "pending").select("id");
  if (!flipped?.length) return { state: "skipped" };
  // no clip found: nothing delivered — the fee goes back
  if (!found) await giveBack();
  return { state: "settled", status: "done" };
}

// ── resume an analysis ("🔄 Sambung semula" / the automatic retry) ──────────

type ResumeRow = JobRow & { reference_url?: string | null };

/** The source a resumed card's job starts from: its own; part 1 of a split source only its own range [0, end] (no
 *  second split); a part 2…n its range of the original (part 1's source — a LIVE replay's playlist, the Drive file,
 *  the upload, the recording). The job itself prefers what the failed run saved — its checkpoint, its copy of the
 *  source (modal_motion.py _clip_resume). */
async function resumeSource(row: ResumeRow): Promise<Record<string, unknown>> {
  const meta = row.metadata || {};
  const src = meta.source || {};
  const sp = meta.split;
  if (!sp?.group || !(Number(sp.of) > 1)) return { type: src.type, url: src.url, name: src.name };
  const range = [Number(sp.start) || 0, Number(sp.end) || 0];
  if (Number(sp.part) <= 1) return { type: src.type, url: src.url, name: src.name, range };
  const { data: g } = await createAdminClient().from("history").select("source:metadata->source").eq("id", sp.group).maybeSingle();
  const gs = ((g as any)?.source || {}) as { type?: string; url?: string };
  return {
    type: gs.type || "upload",
    url: gs.type === "tiktok" ? gs.url || row.reference_url || "" : gs.url || "",
    name: src.name, range, group_id: sp.group,
  };
}

/** Start an analysis card again from where it got to. `auto` (settle's one automatic retry): the row is still pending
 *  and keeps its held fee and token — the dead call is swapped for a new one (claimed first, so several pollers start
 *  only one). Otherwise ("🔄 Sambung semula" on a failed card): its fee was given back, so the first block is held
 *  again and the job holds the rest by its length, like a new analysis. */
export async function resumeClipperJob(row: ResumeRow, opts: { auto?: boolean; reason?: string } = {}): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  const admin = createAdminClient();
  const meta = row.metadata || {};
  const source = await resumeSource(row);
  const now = new Date().toISOString();
  let next: Record<string, any>;
  let held: number;
  if (opts.auto) {
    next = { ...meta, stage: "queued", auto_resumed: (Number(meta.auto_resumed) || 0) + 1, started_at: now,
      resume_reason: String(opts.reason || "").slice(0, 300) };
    held = Number(meta.reserved) || 0;
    let q = admin.from("history").update({ task_id: null, metadata: next }).eq("id", row.id).eq("status", "pending");
    q = row.task_id ? q.eq("task_id", row.task_id) : q.is("task_id", null);
    const { data: claimed } = await q.select("id");
    if (!claimed?.length) return { ok: false, error: "already resumed", status: 409 };
  } else {
    held = (await clipperFees()).analysis;
    if (!(await reserveCredit(row.user_id, "clipper", held, row.id))) {
      return { ok: false, error: "Kredit tidak mencukupi — sila top up.", status: 402 };
    }
    // the length-based fee is worked out again by the job (phase "fee")
    const { fee_blocks: _fb, source_sec: _ss, analysis: _an, resume_reason: _rr, ...rest } = meta;
    void _fb; void _ss; void _an; void _rr;
    next = { ...rest, stage: "queued", reserved: held, plan_token: newPlanToken(), resumed: (Number(meta.resumed) || 0) + 1, started_at: now };
    const { data: flipped } = await admin.from("history").update({ status: "pending", error_message: null, cost: held, task_id: null, metadata: next })
      .eq("id", row.id).eq("status", "failed").select("id");
    if (!flipped?.length) {
      await refundReserved(row.user_id, "clipper", held, row.id);
      return { ok: false, error: "Analisa ini sedang disambung.", status: 409 };
    }
  }
  const start = await motionStart({
    flow: "clip-analyze",
    history_id: row.id,
    user_id: row.user_id,
    source,
    options: cleanOptions(meta.options),
    plan_url: `${siteUrl()}/api/clipper/plan`,
    vision_url: `${siteUrl()}/api/clipper/vision`,
    plan_token: next.plan_token,
    resume: true,
    ...(source.type === "youtube" ? { yt_auth: await clipperYoutubeAuth() } : {}),
  });
  if (!start.ok) {
    const msg = `Gagal sambung analisa: ${start.error}`;
    const { data: flipped } = await admin.from("history").update({ status: "failed", cost: 0, error_message: msg, metadata: { ...next, stage: "failed" } })
      .eq("id", row.id).eq("status", "pending").select("id");
    if (flipped?.length && held > 0) await refundReserved(row.user_id, "clipper", held, row.id);
    return { ok: false, error: msg, status: 502 };
  }
  await admin.from("history").update({ task_id: start.callId }).eq("id", row.id).eq("status", "pending").is("task_id", null);
  return { ok: true };
}
