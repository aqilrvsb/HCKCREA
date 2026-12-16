// Motion tab — AI motion-graphics videos rendered by Remotion on Modal
// (modal_motion.py + ./motion). Two flows:
//
//   Buat Iklan (feature "motion-ad")   brief → LLM script + scene spec
//     (model_motion cascade) → MiniMax voice per line → Modal: Whisper word
//     timings, music + VO mix, product cut-outs, Remotion MotionAd → MP4.
//
//   Edit Video (feature "motion-edit") client video → Modal: normalise +
//     Whisper transcript → calls back /api/motion/plan (LLM caption/overlay
//     plan, model_motion) → Remotion MotionEdit → MP4.
//
// Billing: rate_motion.per_second (partner markup via priceFor "motion").
// An estimate is RESERVED at submit; settleMotionRow trues it up to
// ceil(actual seconds) × rate on success, or refunds it on failure.

import type { CaptionFix, CoverRef, OwnClip, PolishRef, VisualMode } from "@/lib/clipper-preview";
import type { MotionLocks } from "./motion-manual";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { getSetting } from "@/lib/settings";
import { orChat } from "@/lib/openrouter";
import { synthesizeSpeech } from "@/lib/tts";
import { deduct, refundReserved } from "@/lib/deduct";
import type { HistoryRow, SettleResult } from "@/lib/settle";
import { MOTION_MY_TIKTOK_GUIDE } from "@/lib/motion-prompts";
import { motionStyle, styleEnergy, type MotionStyleId } from "@/lib/motion-styles";
import { GUARD_RULES, guardFixSlots, guardHits, guardProductRisk, guardStripQuery } from "@/lib/motion-guard";

export const MOTION_AD_DURATIONS = [15, 30, 45] as const;
export const MOTION_EDIT_MAX_SEC = 180;
export const MOTION_EDIT_MAX_MB = 300;
// Fixed overhead of an ad beyond the spoken words: lead-in, pauses, end card.
const AD_OVERHEAD_SEC = 4;
// Natural Malay narration pace for MiniMax at speed 1.0.
const WORDS_PER_SEC = 2.5;
// A Buat Iklan row still without a Modal call after this long was lost
// (function killed mid-plan) → fail + refund.
const PLANNING_STALE_MS = 12 * 60 * 1000;
// Modal job timeout is 30 min; anything pending long past that is dead.
const RENDER_STALE_MS = 50 * 60 * 1000;
// Custom Style (VGC): Claude Code builds + renders, up to ~60 min on Modal.
const VGC_STALE_MS = 75 * 60 * 1000;
/** Task ids of Custom Style (VGC) jobs: "vgc:<modal call id>[@<account>]". */
export const VGC_TASK_PREFIX = "vgc:";
export const MOTION_PLANNING_TASK = "motion:planning";

export const MOTION_VOICES = [
  { key: "mira", label: "Mira", gender: "f" },
  { key: "afifah", label: "Afifah", gender: "f" },
  { key: "nana", label: "Nana", gender: "f" },
  { key: "mila", label: "Mila", gender: "f" },
  { key: "jamal", label: "Jamal", gender: "m" },
  { key: "aqil", label: "Aqil", gender: "m" },
] as const;

// ── types (mirror motion/src/types.ts) ────────────────────────────────────────
type Cue = string | number;
export type MotionItem = {
  t: string; text?: string; sub?: string; at: Cue; to?: Cue;
  zone?: "top" | "middle" | "bottom"; tone?: string; mark?: "check" | "cross";
  /** gif: sticker URL — set server-side from the sticker search, never by the model. */
  src?: string;
};
export type AdLinePlan = { id: string; act: string; text: string; tts: string; pause: number };
export type AdScenePlan = {
  id: string; from: Cue; bg?: string; endcard?: boolean; items: MotionItem[];
  hero?: { kind: "product" | "presenter" | "none"; image?: number; side?: "L" | "C" | "R" };
};
export type AdPlan = {
  brand: { name: string; tagline?: string; price?: string; oldPrice?: string; cta?: string; handle?: string; accent: string };
  mood: "chill" | "upbeat" | "hype";
  emotion: string;
  lines: AdLinePlan[];
  scenes: AdScenePlan[];
  /** Custom style (no video): the style's own look for the image-to-video render */
  theme?: AdTheme;
};
/** A Custom style's look on the image-to-video render (motion/src/MotionAd.tsx): surface + ink colours, the display
 *  and caption faces (the same faces as the edit render's looks, shipped with the HyperFrames page) and a texture. */
export type AdTheme = {
  name: string; bg: string; ink: string; light: boolean;
  display: string; displayWeight: number; caption: string; captionWeight: number;
  texture: "none" | "paper" | "film" | "crt" | "halftone" | "grid" | "glow";
};
const AD_FACES: Record<string, { family: string; weight: number }> = {
  montserrat: { family: "'Montserrat', sans-serif", weight: 900 }, archivo: { family: "'Archivo Black', sans-serif", weight: 400 },
  anton: { family: "'Anton', sans-serif", weight: 400 }, bebas: { family: "'Bebas Neue', sans-serif", weight: 400 },
  poppins: { family: "'Poppins', sans-serif", weight: 900 }, inter: { family: "'Inter', sans-serif", weight: 900 },
  playfair: { family: "'Playfair Display', serif", weight: 800 }, mono: { family: "'JetBrains Mono', monospace", weight: 800 },
  marker: { family: "'Permanent Marker', cursive", weight: 400 }, pixel: { family: "'Press Start 2P', monospace", weight: 400 },
  comic: { family: "'Bangers', cursive", weight: 400 }, rounded: { family: "'Fredoka', sans-serif", weight: 700 },
};
const AD_TEXTURES = ["none", "paper", "film", "crt", "halftone", "grid", "glow"] as const;
const lumHex = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
/** The theme of a Custom-style ad: the style's own colours (else the director's palette), the director's faces + texture. */
function adTheme(input: AdInput, raw: any): AdTheme | undefined {
  const vs = input.vgcStyle;
  if (!vs) return undefined;
  const look = raw?.look ?? {};
  const bg = HEX.test(vs.colors?.[0] || "") ? vs.colors![0] : HEX.test(look?.palette?.bg || "") ? look.palette.bg : "#111111";
  let ink = HEX.test(vs.colors?.[1] || "") ? vs.colors![1] : HEX.test(look?.palette?.ink || "") ? look.palette.ink : "";
  const bgL = lumHex(bg);
  const ratio = ink ? (Math.max(bgL, lumHex(ink)) + 0.05) / (Math.min(bgL, lumHex(ink)) + 0.05) : 0;
  if (ratio < 3) ink = bgL > 0.4 ? "#111111" : "#ffffff"; // text that can't be read on its surface → black / white
  const d = AD_FACES[String(look?.font || "")] ?? AD_FACES.archivo;
  const c = AD_FACES[String(look?.caption_font || "")] ?? AD_FACES.montserrat;
  const texture = (AD_TEXTURES as readonly string[]).includes(look?.texture) ? look.texture : "none";
  return { name: vs.name, bg, ink, light: bgL > 0.4, display: d.family, displayWeight: d.weight, caption: c.family, captionWeight: c.weight, texture };
}
export type EditPlan = {
  hook: { text: string; sub?: string } | null;
  accent: string;
  mood: "chill" | "upbeat" | "hype";
  captions: { on: boolean; style: "pop" | "karaoke" | "box" | "tiktok"; pos: "low" | "mid"; maxWords: number };
  overlays: MotionItem[];
  zooms: { at: Cue; to?: Cue; scale?: number }[];
};

/** Default Motion engine: "laju" = Remotion templates (fast, concise);
 *  "padat" = Claude Code builds the edit on HyperFrames (slower, richer). */
// "custom" = Custom Style · Edit Footage Sendiri: Default's script step, then the VGC build (lib/motion-custom.ts)
export type MotionEngine = "laju" | "padat" | "custom";
export const asEngine = (v: unknown): MotionEngine => (v === "padat" ? "padat" : "laju");

export type AdInput = {
  product: string;
  description: string;
  /** "Auto pindah ke Editor": the finished video is moved to the Editor tab (metadata.in_editor) */
  autoEditor?: boolean;
  price?: string;
  oldPrice?: string;
  cta?: string;
  handle?: string;
  audience?: string;
  vibe?: string;
  extra?: string;
  language: "ms" | "en";
  seconds: number;
  voice: string;
  speed: number;
  captions: boolean;
  captionStyle: "pop" | "karaoke" | "box" | "tiktok";
  music: boolean;
  sfx: boolean;
  accent?: string;
  images: { url: string; role: "product" | "presenter" }[];
  style?: MotionStyleId;
  resolution?: "1080" | "720";
  /** Variation k of n — the writer takes a different angle per variation. */
  variant?: { index: number; total: number };
  /** "Check Guideline TikTok" — compliant script, tape over risky text on product photos. */
  guard?: boolean;
  engine?: MotionEngine;
  /** Custom without a video: "description" is the client's own story for the video */
  story?: boolean;
  /** Custom: one of the 40 styles (its brief + colours steer the script and the look) */
  vgcStyle?: { id: string; name: string; brief: string; colors?: string[] };
};

export type EditInput = {
  videoUrl: string;
  durationSec: number;
  language: "ms" | "en" | "auto";
  instructions?: string;
  product?: string;
  /** The seller's own product photos (≤ 5) — every product B-roll shot comes from these. */
  productImages?: string[];
  captions: boolean;
  captionStyle: "pop" | "karaoke" | "box" | "tiktok";
  captionPos: "low" | "mid";
  music: boolean;
  sfx: boolean;
  accent?: string;
  style?: MotionStyleId;
  resolution?: "1080" | "720";
  jumpcut?: boolean;
  broll?: boolean;
  facts?: boolean;
  /** "Check Guideline TikTok" — compliant copy, tape over risky printed text, mute risky words. */
  guard?: boolean;
  /** AI Auto: the director decides angle, look, colour, captions, hook sound and
   *  music from the video itself (style / caption / music / accent fields unused). */
  auto?: boolean;
  /** "Saya nak pilih sendiri": AI Auto plus the client's picks as rules (lib/motion-manual.ts); unset = AI decides. */
  locks?: MotionLocks;
  /** AI Auto (no locks): this generation's style from the user's round-robin over the style library
   *  (lib/motion-style-rotation) — the director follows it like a picked style */
  autoStyleId?: string;
  autoStyleName?: string;
  /** the closing call to action the client chose: "bag" = Tekan beg kuning, "live" = Jom masuk LIVE, "none", or
   *  "auto" / unset = the AI decides (CLIPPER: none) */
  ctaKind?: "auto" | "bag" | "live" | "none";
  /** "Auto pindah ke Editor": the finished video is moved to the Editor tab (metadata.in_editor) */
  autoEditor?: boolean;
  /** the client's own headline overlays (review step): slot i of the headline set (over, split, pip, split) —
   *  their words and / or their B-roll; an empty field stays the AI's */
  headlineFix?: { i: number; lead?: string; big?: string; box?: string; url?: string; video?: boolean }[];
  /** engine "custom": the client's Custom Style prompt + materials, built after the script is approved */
  custom?: { prompt: string; title: string; stepId: string; materials: { url: string; name: string }[] };
  engine?: MotionEngine;
  /** "🎯 Tiru Gaya": the TikTok video whose style this edit copies (its analysis is shared by every client —
   *  lib/motion-refstyle.ts); rendered with MotionRef on HyperFrames */
  ref?: { id: string; url: string; author?: string };
  /** CLIPPER: a clip of a long video. mode "captions" = the clip with captions + its hook (no AI edit plan);
   *  "auto" / "style" = the full AI edit (AI Auto, or one of the 40 styles via locks.styleId). */
  clip?: {
    mode: "captions" | "auto" | "style"; title: string; hook?: string; job_id?: string; start?: number; end?: number;
    /** the cold open: the clip's strongest line (source seconds) teased before it starts */
    flash?: { start: number; end: number } | null;
    /** captions mode: keyword colours + emoji, punch-in zooms and a progress bar (one quick AI call) */
    polish?: boolean;
    /** the clip's seed (lib/clipper-preview clipSeed): "AI pilih" makes the same picks the Studio preview showed */
    seed?: number;
    /** the polish the Studio preview made for this clip, reused on the render's own words */
    polish_ref?: PolishRef;
    /** the client's caption corrections (Studio editor), moved onto the render's words by /api/motion/plan "fixes" */
    caption_fix?: CaptionFix;
    /** the client's own overlay for a headline layout (its index in the clip's headlines): words and / or B-roll */
    broll_fix?: { i: number; url?: string; video?: boolean; lead?: string; big?: string; box?: string }[];
    /** the client's Studio B-roll ("Gaya overlay" → "B-roll sendiri"): fills every split / pip panel (lib/clipper-preview withOverlayMedia) */
    overlay_media?: { url: string; video?: boolean }[];
    /** what the clip's overlays must serve: the video's title + summary + why this clip (lib/clipper clipContext) */
    topic?: string;
    /** how long the hook title stays: 5 / 7 s (unset = the renderer's default ≈ 2.4 s) */
    hook_sec?: number;
    /** the client's overlay choice (Studio): every headline in one layout and / or written with their instructions;
     *  `ready` = polish_ref.headlines already are those (the Studio preview made them) */
    overlay?: { style: "ai" | "over" | "split" | "pip"; note: string; ready: boolean };
    /** "🎙️ Suara sahaja": other pictures over the clip's voice (lib/clipper-cover) — stock B-roll or the client's own videos;
     *  `cover` = the shots the Studio preview showed (made on its words), else made by the plan */
    visual?: { mode: VisualMode; own: OwnClip[]; roll: number; cover?: CoverRef };
    /** Studio "Tajuk hook kekal di atas": true / false (unset = the clip's own pick) */
    hook_pin?: boolean;
  };
};

// ── config + Modal client ─────────────────────────────────────────────────────
type MotionCfg = { api_url: string; secret: string };

/** Is Motion's "Buat Iklan" mode switched on for everyone? Admin toggle:
 *  app_settings.motion_features = { ad: boolean } (unset → on). */
export async function motionAdEnabled(): Promise<boolean> {
  const f = await getSetting<any>("motion_features").catch(() => null);
  return f?.ad !== false;
}

/** Default · "Padat" (Claude Code on HyperFrames) for this user: hidden from
 *  clients unless app_settings.motion_padat = { on: true }; admins always keep
 *  it (to compare). A hidden engine request runs as Laju. */
export async function padatAllowed(_userId: string | null | undefined): Promise<boolean> {
  // "Padat · Lambat" is retired (2026-10-21): the Motion tab offers Default (HyperFrames) and Custom Style only.
  // Every request, an old saved choice and a resubmit of an old Padat card all run on Default.
  return false;
}

/** The engine a request may use: Padat only where it is allowed. */
export async function allowedEngine(v: unknown, userId: string | null | undefined): Promise<MotionEngine> {
  const e = asEngine(v);
  return e === "padat" && !(await padatAllowed(userId)) ? "laju" : e;
}

// Several Modal workspaces can share the render load (each has its own
// container limit). app_settings.motion_modal = { api_url, secret } is the main
// one; motion_modal.accounts = [{ id, api_url, secret, enabled? }] adds more.
// A job started on an extra account carries it in its task id —
// "<modal call id>@<account id>" — so status checks / settling reach the right
// one; a plain call id = the main account (every job before multi-account).
// vgc_url = the account's Custom Style (VGC) app (modal_vgc.py), same secret.
// role = the work an account takes (owner's split, 2026-10-26): "motion" (Default, Custom, Custom Style), "clipper"
// (CLIPPER analyses, clips, uploads, Studio faces, ZIPs), none = both. Set in app_settings: motion_modal.role (main),
// motion_modal.accounts[].role.
export type MotionWork = "motion" | "clipper";
type MotionAccount = MotionCfg & { id: string; vgc_url?: string; role?: MotionWork };
const MAIN_ACCOUNT = "main";

/** Accounts that take new jobs; `includeDisabled` also returns switched-off
 *  ones, so jobs already running there can still be checked to the end. */
export async function getMotionAccounts(opts: { includeDisabled?: boolean } = {}): Promise<MotionAccount[]> {
  const c = await getSetting<any>("motion_modal");
  const norm = (a: any, id: string): MotionAccount | null => {
    const api_url = String(a?.api_url || "").replace(/\/+$/, "");
    const secret = String(a?.secret || "");
    const vgc_url = String(a?.vgc_api_url || "").replace(/\/+$/, "") || undefined;
    const role: MotionWork | undefined = a?.role === "motion" || a?.role === "clipper" ? a.role : undefined;
    return api_url && secret ? { id, api_url, secret, vgc_url, role } : null;
  };
  // the main workspace can be switched off too (motion_modal.enabled = false — e.g. its monthly usage ran out);
  // its running jobs are still checked to the end (includeDisabled)
  const main = opts.includeDisabled || c?.enabled !== false ? norm(c, MAIN_ACCOUNT) : null;
  const extra = (Array.isArray(c?.accounts) ? c.accounts : [])
    .filter((a: any) => (opts.includeDisabled || a?.enabled !== false) && /^[a-z0-9-]{1,20}$/.test(String(a?.id || "")) && a.id !== MAIN_ACCOUNT)
    .map((a: any) => norm(a, String(a.id)))
    .filter(Boolean) as MotionAccount[];
  return [...(main ? [main] : []), ...extra];
}

// A workspace Modal has switched off ("modal-http: workspace … is disabled") must not take uploads, Studio previews or
// ZIPs — clients saw "Upload gagal — semak sambungan internet" while the main workspace was disabled. Each account is
// checked (cached a minute per server); a slow answer (a cold start) counts as up, a disabled / 5xx one as down.
const ACCOUNT_UP = new Map<string, { ok: boolean; at: number }>();
async function accountUp(a: MotionAccount): Promise<boolean> {
  const hit = ACCOUNT_UP.get(a.api_url);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  let ok = true;
  try {
    const r = await fetch(`${a.api_url}/upload`, {
      method: "OPTIONS",
      headers: { Origin: "https://peninglab.com", "Access-Control-Request-Method": "POST" },
      signal: AbortSignal.timeout(6_000),
    });
    const text = r.ok ? "" : await r.text().catch(() => "");
    // 429 "Input rate limit (0/s) exceeded" = Modal has throttled the whole workspace to zero (2026-11-24: main + acc2,
    // CLIPPER failed "Modal HTTP 429" because acc2 was its only account) — treat it as down so the others take the job.
    ok = r.status < 500 && r.status !== 429 && !/workspace .* is disabled|app .* (?:not found|stopped)|rate limit \(0\/s\)/i.test(text);
  } catch {
    ok = true; // a timeout is a cold start more often than a dead workspace
  }
  ACCOUNT_UP.set(a.api_url, { ok, at: Date.now() });
  return ok;
}

/** The next turn of the shared counter (the same one on every server); a local count when the database doesn't answer. */
let LOCAL_TURN = Math.floor(Math.random() * 1000);
async function nextTurn(): Promise<number> {
  try {
    const { data, error } = await createAdminClient().rpc("motion_rr_next");
    if (!error && data != null && Number.isFinite(Number(data))) return Number(data);
  } catch { /* fall through */ }
  return LOCAL_TURN++;
}

/** The account that serves an upload, a Studio preview or a ZIP: the accounts that are up for this work take turns
 *  (round robin, one turn per call). `avoidHost` = the workspace a retry just failed on — it sits this one out when
 *  another is up. */
export async function getMotionConfig(opts: { avoidHost?: string; work?: MotionWork } = {}): Promise<MotionCfg | null> {
  const accounts = await getMotionAccounts();
  if (!accounts.length) return null;
  let up = await upAccounts(accounts, opts.work);
  const avoid = String(opts.avoidHost || "").toLowerCase();
  if (avoid && up.length > 1) {
    const rest = up.filter((a) => { try { return new URL(a.api_url).host.toLowerCase() !== avoid; } catch { return true; } });
    if (rest.length) up = rest;
  }
  return up.length === 1 ? up[0] : up[(await nextTurn()) % up.length];
}

/** "fc-…@acc2" → { callId: "fc-…", account: "acc2" }; a plain id → the main account. */
function splitTaskId(taskId: string): { callId: string; account: string } {
  const at = taskId.lastIndexOf("@");
  return at > 0 ? { callId: taskId.slice(0, at), account: taskId.slice(at + 1) } : { callId: taskId, account: MAIN_ACCOUNT };
}

/** The account with the fewest Motion jobs still running, counted per video; ties go round robin (the shared turn
 *  counter), so videos started at the same moment on different servers still land on different accounts.
 *  Every video is its own job (its own container), so they all run side by side. */
async function pickMotionAccount(accounts: MotionAccount[]): Promise<MotionAccount> {
  if (accounts.length < 2) return accounts[0];
  const { data } = await createAdminClient()
    .from("history").select("task_id").in("tab", ["motion", "clipper", "clipper-job"]).eq("status", "pending").not("task_id", "is", null).limit(1000);
  const load = new Map(accounts.map((a) => [a.id, 0]));
  for (const r of data ?? []) {
    const t = String(r.task_id || "");
    if (t.startsWith(MOTION_PLANNING_TASK)) continue;
    const id = splitTaskId(t.startsWith(VGC_TASK_PREFIX) ? t.slice(VGC_TASK_PREFIX.length) : t).account;
    if (load.has(id)) load.set(id, (load.get(id) ?? 0) + 1);
  }
  // jobs this server just handed out count too: a batch started side by side (several CLIPPER clips, several
  // Motion videos) isn't in the table yet when the next one picks — without this they all landed on one account
  const now = Date.now();
  for (const [id, times] of JUST_STARTED) {
    const live = times.filter((t) => now - t < 90_000);
    JUST_STARTED.set(id, live);
    if (load.has(id)) load.set(id, (load.get(id) ?? 0) + live.length);
  }
  // the turn decides the order among equally busy accounts (sort is stable)
  const turn = await nextTurn();
  const order = accounts.map((_, i) => accounts[(i + turn) % accounts.length]);
  const pick = order.sort((a, b) => (load.get(a.id) ?? 0) - (load.get(b.id) ?? 0))[0];
  JUST_STARTED.set(pick.id, [...(JUST_STARTED.get(pick.id) ?? []), now]);
  return pick;
}
const JUST_STARTED = new Map<string, number[]>();

/** The accounts that are up (a disabled workspace sits out); all of them when none answers. With `work`: only the
 *  accounts for that work (its role, or no role); when none of those is up, the others take it — a client never gets
 *  an error because its own accounts are down. */
async function upAccounts(accounts: MotionAccount[], work?: MotionWork): Promise<MotionAccount[]> {
  const up = (await Promise.all(accounts.map(async (a) => ((await accountUp(a)) ? a : null)))).filter(Boolean) as MotionAccount[];
  if (!work) return up.length ? up : accounts;
  const forWork = (list: MotionAccount[]) => list.filter((a) => !a.role || a.role === work);
  const mine = forWork(up);
  if (mine.length) return mine;
  if (up.length) return up;
  return forWork(accounts).length ? forWork(accounts) : accounts;
}

/** CLIPPER flows ("clip-analyze", "clip") run on the CLIPPER accounts; everything else is Motion work. */
const workOf = (payload: Record<string, any>): MotionWork => (String(payload?.flow || "").startsWith("clip") ? "clipper" : "motion");

export async function motionStart(payload: Record<string, any>): Promise<{ ok: true; callId: string } | { ok: false; error: string }> {
  // jobs spread over the accounts that are up for this work — a disabled workspace sits out instead of failing every
  // first try
  const accounts = await upAccounts(await getMotionAccounts(), workOf(payload));
  if (!accounts.length) return { ok: false, error: "Motion renderer not configured (motion_modal)" };
  const first = await pickMotionAccount(accounts);
  // Laju renderer: the admin switch (app_settings.motion_renderer); a payload that
  // names one (an A/B test) keeps it. HyperFrames falls back to Remotion by itself.
  // Buat Iklan follows it only once ads are signed off on HyperFrames (setting.ads).
  const setting = await getSetting<{ renderer?: string; ads?: boolean }>("motion_renderer");
  const hf = setting?.renderer === "hyperframes" && (payload.flow !== "ad" || setting?.ads === true);
  const renderer = payload.renderer === "hyperframes" || payload.renderer === "remotion"
    ? payload.renderer
    : hf ? "hyperframes" : "remotion";
  // the least-busy account first; if it can't start the job, the others in turn — and when every account for this work
  // refuses (e.g. CLIPPER's only account throttled by Modal), the other work's accounts that are up take it, so the
  // client never gets an error while one workspace still runs
  const others = (await upAccounts(await getMotionAccounts())).filter((a) => !accounts.some((x) => x.id === a.id));
  let lastErr = "";
  for (const acc of [first, ...accounts.filter((a) => a.id !== first.id), ...others]) {
    try {
      const r = await fetch(`${acc.api_url}/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, renderer, secret: acc.secret }),
        signal: AbortSignal.timeout(60_000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j?.ok && j?.call_id) {
        const callId = String(j.call_id);
        await keepStartPayload(payload).catch(() => undefined);
        return { ok: true, callId: acc.id === MAIN_ACCOUNT ? callId : `${callId}@${acc.id}` };
      }
      lastErr = j?.error || `Modal HTTP ${r.status}`;
    } catch (e: any) {
      lastErr = `Modal start failed: ${e?.message || "network"}`;
    }
  }
  return { ok: false, error: lastErr };
}

/** The job's start request, kept on its History row (without the account secret / YouTube login) so a job the AI
 *  providers failed can be started again exactly as it was (retryAiDown). Callers re-read metadata after motionStart. */
async function keepStartPayload(payload: Record<string, any>): Promise<void> {
  const id = String(payload.history_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  const { secret: _s, yt_auth: _y, ...rest } = payload;
  void _s; void _y;
  const admin = createAdminClient();
  const { data } = await admin.from("history").select("metadata").eq("id", id).maybeSingle();
  if (!data) return;
  await admin.from("history").update({ metadata: { ...(data.metadata || {}), start_payload: rest } }).eq("id", id);
}

/** Modal's error when the plan route answered that every AI provider failed (modal_motion.py). */
const AI_DOWN = /AI editor sedang tidak tersedia/i;
/** How many times one video is started again after the AI providers failed it (each try waits for a fresh plan). */
export const AI_DOWN_RETRIES = 2;

/** A video the AI providers failed (all of code28 / ToAPIs / DragonAPI down for a few minutes — 2026-12-03, a client's
 *  CLIPPER clip) starts again by itself from its kept start request, instead of failing: same row, the credit stays
 *  held, a fresh plan token. True = restarted (the row stays pending). */
async function retryAiDown(hist: HistoryRow, error: string): Promise<boolean> {
  const meta = hist.metadata || {};
  const tries = Number(meta.ai_retry) || 0;
  const p = meta.start_payload as Record<string, any> | undefined;
  if (!AI_DOWN.test(error) || !p || tries >= AI_DOWN_RETRIES || !hist.task_id) return false;
  const admin = createAdminClient();
  const token = newPlanToken();
  // claim it (a second settle of the same failed call does nothing) and hand the new token over before Modal asks
  const { data: claimed } = await admin.from("history")
    .update({
      task_id: `${MOTION_PLANNING_TASK}:retry`,
      metadata: { ...meta, plan_token: token, ai_retry: tries + 1, stage: "queued", step_started_at: new Date().toISOString(),
        ai_retry_reason: error.slice(0, 200) },
    })
    .eq("id", hist.id).eq("status", "pending").eq("task_id", hist.task_id).select("id");
  if (!claimed?.length) return true; // another settle took it
  let ytAuth: unknown = null;
  if (p.clip?.source_type === "youtube") {
    const { clipperYoutubeAuth } = await import("@/lib/clipper");
    ytAuth = await clipperYoutubeAuth().catch(() => null);
  }
  const start = await motionStart({ ...p, plan_token: token, ...(ytAuth ? { yt_auth: ytAuth } : {}) });
  const { data: cur } = await admin.from("history").select("metadata").eq("id", hist.id).maybeSingle();
  if (!start.ok) {
    await failMotionRow({ ...hist, metadata: cur?.metadata || meta }, `Motion render failed: ${error}`);
    return true;
  }
  await admin.from("history").update({ task_id: start.callId, metadata: { ...(cur?.metadata || meta), stage: "queued" } })
    .eq("id", hist.id).eq("status", "pending");
  return true;
}

/** Start a Custom Style (VGC) run on the least busy account that has the VGC
 *  app (main first on a tie). Task id: "vgc:<call id>[@<account>]". */
export async function vgcStart(payload: Record<string, any>): Promise<{ ok: true; callId: string } | { ok: false; error: string }> {
  const accounts = await upAccounts((await getMotionAccounts()).filter((a) => a.vgc_url), "motion");
  if (!accounts.length) return { ok: false, error: "Custom Style belum disediakan (motion_modal.vgc_api_url)" };
  const first = await pickMotionAccount(accounts);
  // Claude Code on Modal runs on code28 first, DragonAPI after it (modal_vgc.py) — the code28 key travels with the
  // job from app_settings, so rotating it in PeningLab needs no Modal redeploy. No key = DragonAPI only, as before.
  // DragonAPI first (the runner's own key), then code28 keys A–D (owner, 2026-12-03 evening) — sent with the job, so
  // rotating a key in PeningLab needs no Modal redeploy
  const c28 = await getSetting<any>("code28_key");
  const code28Keys = (Array.isArray(c28?.keys) && c28.keys.length ? c28.keys : [c28?.key]).map((k: unknown) => String(k || "")).filter(Boolean).slice(0, 4);
  const llm = code28Keys.length ? { base: "https://code28.ccwu.cc", key: code28Keys[0], keys: code28Keys } : undefined;
  let lastErr = "";
  for (const acc of [first, ...accounts.filter((a) => a.id !== first.id)]) {
    try {
      const r = await fetch(`${acc.vgc_url}/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, ...(llm ? { llm } : {}), secret: acc.secret }),
        signal: AbortSignal.timeout(60_000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j?.ok && j?.call_id) {
        const id = String(j.call_id);
        return { ok: true, callId: VGC_TASK_PREFIX + (acc.id === MAIN_ACCOUNT ? id : `${id}@${acc.id}`) };
      }
      lastErr = j?.error || `Modal HTTP ${r.status}`;
    } catch (e: any) {
      lastErr = `Modal start failed: ${e?.message || "network"}`;
    }
  }
  return { ok: false, error: lastErr };
}

/** A job's progress; a CLIPPER LIVE recording adds rec / max (seconds recorded / the chosen length). */
export type MotionProgress = { stage?: string; pct?: number; rec?: number; max?: number };

export type MotionCheck =
  | { status: "running"; progress?: MotionProgress | null }
  | { status: "done"; result: { url?: string; poster_url?: string | null; duration_sec: number; render_sec?: number; draft?: Record<string, any>; [k: string]: any } }
  | { status: "failed"; error: string; apiError?: string; relayError?: string; relay?: string; relayFrom?: string }
  | { status: "unknown"; error: string };

export async function motionCheck(taskId: string): Promise<MotionCheck> {
  const vgc = taskId.startsWith(VGC_TASK_PREFIX);
  const { callId, account } = splitTaskId(vgc ? taskId.slice(VGC_TASK_PREFIX.length) : taskId);
  const cfg = (await getMotionAccounts({ includeDisabled: true })).find((a) => a.id === account);
  if (!cfg) return { status: "unknown", error: `Motion renderer account "${account}" not configured` };
  const base = vgc ? cfg.vgc_url : cfg.api_url;
  if (!base) return { status: "unknown", error: `Custom Style app not configured on "${account}"` };
  try {
    const u = `${base}/check?call_id=${encodeURIComponent(callId)}&secret=${encodeURIComponent(cfg.secret)}`;
    const r = await fetch(u, { signal: AbortSignal.timeout(30_000), cache: "no-store" });
    const j = await r.json().catch(() => ({}));
    if (j?.status === "running") return { status: "running", progress: j.progress ?? null };
    // a finished render (url) or a finished 2-step draft (draft = the state to review)
    // (a Custom Style step may finish with an answer and no video)
    // (a CLIPPER analysis finishes with its analysis: no video)
    if (j?.status === "done" && (j?.result?.url || j?.result?.draft || j?.result?.analysis || (vgc && j?.result))) return { status: "done", result: j.result };
    if (j?.status === "failed") return { status: "failed", error: String(j.error || "render failed"), apiError: j?.result?.api_error ? String(j.result.api_error) : undefined,
      relayError: j?.result?.relay_error ? String(j.result.relay_error) : undefined,
      relay: j?.result?.relay ? String(j.result.relay) : undefined, relayFrom: j?.result?.relay_error_from ? String(j.result.relay_error_from) : undefined };
    return { status: "unknown", error: `Modal check HTTP ${r.status}` };
  } catch (e: any) {
    // Network blips must never fail a row — the next poll retries.
    return { status: "unknown", error: e?.message || "network" };
  }
}

/** CLIPPER, a TikTok LIVE being recorded: ask its Modal job to stop now (the clips come from what's recorded). */
export async function motionStop(taskId: string): Promise<{ ok: boolean; error?: string }> {
  const { callId, account } = splitTaskId(taskId);
  const cfg = (await getMotionAccounts({ includeDisabled: true })).find((a) => a.id === account);
  if (!cfg) return { ok: false, error: `Motion renderer account "${account}" not configured` };
  try {
    const r = await fetch(`${cfg.api_url}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ call_id: callId, secret: cfg.secret }),
      signal: AbortSignal.timeout(20_000),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok && j?.ok ? { ok: true } : { ok: false, error: j?.error || `Modal HTTP ${r.status}` };
  } catch (e: any) {
    return { ok: false, error: e?.message || "network" };
  }
}

/** CLIPPER: stop a Modal job for good (a stuck analysis, before its card is resumed — two runs must not race on one
 *  card). Best effort: a job that already ended answers ok too. */
export async function motionCancel(taskId: string): Promise<{ ok: boolean; error?: string }> {
  const { callId, account } = splitTaskId(taskId);
  const cfg = (await getMotionAccounts({ includeDisabled: true })).find((a) => a.id === account);
  if (!cfg || !/^fc-[A-Za-z0-9]+$/.test(callId)) return { ok: false, error: "unknown task" };
  try {
    const r = await fetch(`${cfg.api_url}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ call_id: callId, secret: cfg.secret }),
      signal: AbortSignal.timeout(20_000),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok && j?.ok ? { ok: true } : { ok: false, error: j?.error || `Modal HTTP ${r.status}` };
  } catch (e: any) {
    return { ok: false, error: e?.message || "network" };
  }
}

/** Signed one-hour URL the browser POSTs the client video to (Modal → B2).
 *  Vercel caps request bodies at 4.5MB, so the file never touches Next. */
const VGC_EXTS = ["jpg", "jpeg", "png", "webp", "mp4", "mov", "webm", "m4v", "mp3", "wav", "m4a", "aac", "ogg"];

export async function signMotionUpload(userId: string, fileName: string, kind: "video" | "image" | "vgc" | "clip" = "video", avoidHost?: string,
  work: MotionWork = kind === "clip" ? "clipper" : "motion"): Promise<{ uploadUrl: string; key: string } | null> {
  const cfg = await getMotionConfig({ avoidHost, work });
  if (!cfg) return null;
  const extRaw = (fileName.split(".").pop() || "").toLowerCase();
  // videos → motion-uploads/, product photos → motion-images/, Custom Style
  // (VGC) material of any kind → vgc-uploads/ (Modal checks all three)
  const ext = kind === "image"
    ? (["jpg", "jpeg", "png", "webp"].includes(extRaw) ? extRaw : "jpg")
    : kind === "vgc"
      ? (VGC_EXTS.includes(extRaw) ? extRaw : "bin")
      : (["mp4", "mov", "webm", "m4v"].includes(extRaw) ? extRaw : "mp4");
  // CLIPPER sources (long videos, ≤ 1 GB) → clipper-uploads/
  const folder = kind === "image" ? "motion-images" : kind === "vgc" ? "vgc-uploads" : kind === "clip" ? "clipper-uploads" : "motion-uploads";
  const key = `${folder}/${userId.replace(/[^A-Za-z0-9_-]/g, "")}/${randomUUID().replace(/-/g, "")}.${ext}`;
  const exp = String(Math.floor(Date.now() / 1000) + 3600);
  const sig = createHmac("sha256", cfg.secret).update(`${key}|${exp}`).digest("hex");
  const qs = new URLSearchParams({ key, exp, sig }).toString();
  return { uploadUrl: `${cfg.api_url}/upload?${qs}`, key };
}

export function newPlanToken(): string {
  return randomBytes(24).toString("hex");
}

export function tokenMatches(a: string, b: string): boolean {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

export function siteUrl(): string {
  return (process.env.NEXT_PUBLIC_SITE_URL || "https://peninglab.com").replace(/\/+$/, "");
}

// ── pricing helpers ───────────────────────────────────────────────────────────
export const round2 = (n: number) => Math.round(n * 100) / 100;
export const costFor = (seconds: number, rate: number) => round2(Math.ceil(Math.max(0, seconds)) * rate);
/** Seconds an ad of the chosen length really runs (speech + overhead). */
export const adEstimateSec = (target: number) => Math.round(target + 2);

// ── LLM helpers ───────────────────────────────────────────────────────────────
export function extractJson(s: string): any {
  const t = String(s || "").replace(/^﻿/, "").replace(/```(?:json)?/gi, "").trim();
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("model returned no JSON");
  const body = t.slice(a, b + 1);
  try {
    return JSON.parse(body);
  } catch {
    // trailing commas are the usual culprit
    return JSON.parse(body.replace(/,\s*([}\]])/g, "$1"));
  }
}

const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const HEX = /^#[0-9a-f]{6}$/i;
const ITEM_TYPES = new Set(["headline", "note", "tag", "stamp", "chip", "tape", "scribble", "price", "check", "emoji", "counter", "bigword", "callout", "arrow", "stars", "cta",
  "circle", "underline", "point", "gif", "confetti"]);
const ZONES = new Set(["top", "middle", "bottom"]);
const TONES = new Set(["yellow", "white", "red", "green", "accent", "dark"]);
const BGS = new Set(["mat", "paper", "dark", "accent", "blur"]);
const ACTS = new Set(["hook", "pain", "reveal", "benefit", "proof", "price", "cta", "end"]);
const MOODS = new Set(["chill", "upbeat", "hype"]);
const TEXT_MAX: Record<string, number> = {
  headline: 34, note: 48, tag: 22, stamp: 16, chip: 30, tape: 30, scribble: 44, price: 14, check: 32, emoji: 8, counter: 12,
  bigword: 16, callout: 44, arrow: 24, stars: 28, cta: 30,
  circle: 18, underline: 22, point: 20, gif: 40, confetti: 20,
};

const AD_CUE = /^[a-z0-9_]+(?:@[^\s#$+-]{1,30}(?:#\d{1,2})?)?(?:\$)?(?:[+-]\d{0,2}(?:\.\d+)?)?$/i;
const EDIT_CUE = /^w\d{1,4}(?:\$)?(?:[+-]\d{0,2}(?:\.\d+)?)?$/i;

function cleanCue(c: unknown, re: RegExp): Cue | undefined {
  if (typeof c === "number" && Number.isFinite(c) && c >= 0) return Math.round(c * 100) / 100;
  if (typeof c !== "string") return undefined;
  const s = c.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  return re.test(s) ? s : undefined;
}

function cleanItem(raw: any, re: RegExp): MotionItem | null {
  if (!raw || typeof raw !== "object") return null;
  const t = String(raw.t || raw.type || "").toLowerCase();
  if (!ITEM_TYPES.has(t)) return null;
  const at = cleanCue(raw.at, re);
  if (at === undefined) return null;
  const text = clean(raw.text, TEXT_MAX[t] ?? 30);
  if (!text && t !== "emoji" && t !== "confetti") return null;
  const it: MotionItem = { t, text: text || (t === "emoji" ? "✨" : ""), at };
  const to = cleanCue(raw.to, re);
  if (to !== undefined) it.to = to;
  if (raw.sub) it.sub = clean(raw.sub, 28);
  it.zone = ZONES.has(raw.zone) ? raw.zone
    : t === "headline" || t === "tag" || t === "callout" || t === "arrow" || t === "underline" ? "top"
    : t === "check" || t === "chip" || t === "cta" || t === "stars" || t === "point" ? "bottom" : "middle";
  if (TONES.has(raw.tone)) it.tone = raw.tone;
  if (raw.mark === "check" || raw.mark === "cross") it.mark = raw.mark;
  return it;
}

/** Shared item cleaner (used by the Edit Video director). */
export const cleanItemPublic = (raw: any, re: RegExp) => cleanItem(raw, re);

// Keep at most `max` items per zone that are on screen at the same time
// (the renderer packs rows, but a crowded zone still reads badly).
function limitPerZone(items: MotionItem[], max: number): MotionItem[] {
  const count: Record<string, number> = {};
  return items.filter((it) => {
    const z = it.zone || "middle";
    count[z] = (count[z] || 0) + 1;
    return count[z] <= max;
  });
}

// ── Buat Iklan: script + scene spec ──────────────────────────────────────────
const AD_SYSTEM = `You are a senior Malaysian performance-ad copywriter AND motion designer. You write short vertical (9:16) video ads for TikTok / Reels / Shopee, voiced by a narrator and animated as a scrapbook-style motion graphic: sticky notes, marker scribbles, tape labels, price tags and stamps that pop in exactly on the spoken word.

Return ONLY one JSON object (no markdown, no comments):
{
  "brand": {"name": string, "tagline": string, "accent": "#RRGGBB"},
  "mood": "chill" | "upbeat" | "hype",
  "emotion": "happy" | "fluent" | "calm" | "surprised",
  "lines": [{"id": "l1", "act": ACT, "text": string, "tts": string, "pause": number}],
  "scenes": [{"id": "s1", "from": CUE, "bg": BG, "hero": {"kind": "product"|"presenter"|"none", "image": int, "side": "L"|"C"|"R"}, "items": [ITEM], "endcard": boolean}]
}
ACT ∈ hook, pain, reveal, benefit, proof, price, cta, end.

SCRIPT
- Total spoken words ≈ WORD_BUDGET (±10%) — that is what fits the requested length. Count them.
- 5–10 lines, each 4–14 words, one idea per line. Order: hook → pain (optional) → reveal → 1–3 benefit lines → proof (ONLY if the brief gives real proof) → price (ONLY if the brief gives a price) → cta → end (short sign-off, 2–5 words, e.g. "<Brand>. <tagline>").
- Language: natural Malaysian Malay (santai, cara orang Malaysia cakap, bukan bahasa Indonesia; a little English mixing is fine). If language is "en", natural Malaysian English.
- "text" = exactly what the captions show (prices/numbers as digits, e.g. "RM19"). "tts" = the same sentence written for the voice: numbers and prices spelled out in words ("sembilan belas ringgit"), abbreviations expanded, no emoji or symbols, same word order.
- The first line must stop the scroll (relatable pain, bold question, surprising claim) — but never a lie.
- NEVER invent facts: no made-up statistics, ratings, reviews, testimonials, certifications (halal, KKM…), discounts, free gifts, delivery promises or prices. Only use what the brief says.
- "pause" = seconds of silence after the line, 0.15–0.6 (longer after the hook and before the cta).

SCENES
- Usually one scene per line (two short lines may share a scene). scenes[0].from = "l1". Keep scenes in time order.
- The LAST scene is the end card: {"id": "end", "from": "<id of the end line>", "endcard": true, "items": []}. It automatically shows the brand name, tagline, price and CTA — don't repeat them as items there.
- bg ∈ mat (green cutting mat — the scrapbook default), paper (cream paper), dark (dark with an accent glow), accent (brand colour), blur (blurred product photo — ONLY when images exist). Vary it, but keep 2–3 consecutive scenes on one bg for rhythm. dark/accent suit the hook and the reveal.
- hero: when product images exist, show the product (kind "product", image = its index) from the reveal onwards and on benefit/price scenes; side "C" normally, "L"/"R" for variety. Use "presenter" only with an image marked presenter. No images → kind "none" everywhere.
- Keeping the same hero on consecutive scenes keeps it on screen without re-animating.

ITEMS — 1 to 3 per scene, at most 2 per zone:
{"t": TYPE, "text": string, "sub"?: string, "at": CUE, "to"?: CUE, "zone": "top"|"middle"|"bottom", "tone"?: TONE, "mark"?: "check"|"cross"}
TYPE:
  headline — punchy slab, ≤ 4 words (zone top)
  note     — sticky note ≤ 6 words; "sub" = a word shown struck through; "mark" check/cross
  tag      — small ribbon ≤ 3 words ("BARU!", "TERLARIS" only if true)
  stamp    — rubber stamp 1–2 words ("JIMAT")
  chip     — pill ≤ 4 words (a feature/benefit)
  tape     — paper tape label ≤ 4 words
  scribble — handwritten reaction ≤ 6 words ("serius sedap!")
  price    — "text" = the price exactly as in the brief, "sub" = the old price if given
  check    — checklist row ≤ 4 words (benefits; "mark": "cross" for the old way / pain)
  emoji    — a single emoji
  counter  — a real number FROM THE BRIEF only ("text": "1,200+", "sub": label)
  bigword  — the 1–2 strongest words of the line, huge, punched in (zone middle, ~1 s)
  callout  — speech bubble ≤ 6 words (a reaction / aside)
  arrow    — hand-drawn arrow pointing down at the product + ≤ 3-word label
  stars    — 5-star rating row ONLY if the brief gives a real rating ("text": "4.9 · 2k terjual")
  cta      — yellow "Tekan beg kuning" pill with a bouncing arrow (zone bottom, on the cta line)
TONE ∈ yellow, white, red, green, accent, dark (optional).
- With a product hero on screen prefer zones top and bottom; middle only for stamp / emoji / price (they may overlap the product).
- On-screen text is SHORT and highlights the key idea — it is NOT a transcript (captions already show every word).

CUES — when an item pops in:
- "l3" = start of line l3's scene; "l3@pekat" = the moment the first word of line l3's TEXT that starts with "pekat" is spoken (the word must really be in that line's "text"; lowercase, first 4+ letters); "l3@pekat#2" = second occurrence; "l3$" = end of the scene; add offsets like "+0.3" or "-0.2".
- Time each item to the word it illustrates. "to" is optional (default: until the scene ends).

Example item: {"t":"price","text":"RM19","sub":"RM29","at":"l5@rm19","zone":"middle"}

${MOTION_MY_TIKTOK_GUIDE}`;

export async function planAd(input: AdInput): Promise<AdPlan> {
  const speakSec = Math.max(8, input.seconds - AD_OVERHEAD_SEC);
  const budget = Math.round(speakSec * WORDS_PER_SEC);
  const brief = {
    product: input.product,
    description: input.description,
    price: input.price || null,
    old_price: input.oldPrice || null,
    cta: input.cta || null,
    audience: input.audience || null,
    vibe: input.vibe || null,
    extra_instructions: input.extra || null,
    language: input.language,
    target_seconds: input.seconds,
    word_budget: budget,
    images: input.images.map((im, i) => ({ index: i, role: im.role })),
  };
  const userPrompt = `BRIEF (JSON):\n${JSON.stringify(brief, null, 1)}\n\nWORD_BUDGET = ${budget}. Write the ad now. JSON only.`;
  const look = motionStyle(input.style);
  const angles = ["pain-point hook (relatable problem first)", "bold benefit / result hook", "curiosity question hook", "price / promo-first hook", "POV / storytelling hook"];
  const variantNote = input.variant && input.variant.total > 1
    ? `\n\nVARIATION ${input.variant.index + 1} of ${input.variant.total}: use a ${angles[input.variant.index % angles.length]} and a different structure/wording than other variations.`
    : "";
  const vs = input.vgcStyle;
  const styleNote = vs
    ? `\n\nSTYLE = ${vs.name.toUpperCase()} — the client's chosen style: follow it in tone, pacing, wording and visual direction:\n${vs.brief}${vs.colors?.length ? `\nColour palette: background ${vs.colors[0]}, text ${vs.colors[1] ?? ""}, accent ${vs.colors[2] ?? ""}.` : ""}`
    : `\n\nSTYLE = ${look.label.toUpperCase()}: ${look.ad} Colour palette: ${look.palette}.`;
  const lookNote = vs
    ? `\n\nTHE STYLE'S LOOK — add a top-level "look" object to your JSON: {"font": the display face, "caption_font": the caption face, "texture": the surface${vs.colors?.length ? "" : ', "palette": {"bg": "#RRGGBB", "ink": "#RRGGBB"} — the style\'s surface and text colours'}}. Faces: ${Object.keys(AD_FACES).join(", ")} (playfair = editorial serif, mono = code / terminal, marker = hand-drawn, pixel = retro game, comic = comic book, rounded = soft & friendly). Textures: ${AD_TEXTURES.join(", ")}. Pick what the style's brief describes. Scene backgrounds: "paper" and "mat" are drawn on the style's own surface colour, "dark" on its inverse (the ink colour as the background) — alternate them for rhythm; "accent" = the accent colour (the reveal / CTA); "blur" = a blurred product photo.`
    : "";
  const storyNote = input.story
    ? `\n\nTHE CLIENT'S STORY: "description" in the brief is the client's own story for this video — tell THAT story (its scenes in its order, its message, its tone), using the product images; don't turn it into a generic product pitch unless the story is one. Never invent facts beyond it.`
    : "";
  const guardNote = input.guard ? `\n\n${GUARD_RULES}\nThe "tts" voice-over follows the same rules. Use the brand name without medical words.` : "";
  const system = AD_SYSTEM.replace("WORD_BUDGET", String(budget)) + styleNote + lookNote + storyNote + variantNote + guardNote;

  let lastErr = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await orChat({
      modelKey: "model_motion",
      systemPrompt: system,
      userPrompt: attempt === 0 ? userPrompt : `${userPrompt}\n\nYour previous answer was not valid JSON for the schema (${lastErr}). Return ONLY the JSON object.`,
      temperature: input.variant && input.variant.total > 1 ? 0.95 : 0.8,
      maxTokens: 6000,
      timeoutMs: 120_000,
      stream: true,
    });
    if (!r.ok || !r.content) { lastErr = r.error || "empty"; continue; }
    let plan: AdPlan;
    try {
      plan = validateAdPlan(extractJson(r.content), input);
    } catch (e: any) {
      lastErr = e?.message || "invalid";
      continue;
    }
    if (input.guard) await guardAdPlan(plan, input).catch(() => undefined);
    return plan;
  }
  throw new Error(`Script generation failed: ${lastErr}`);
}

/** TikTok guard safety net on the written ad: anything that still hits a
 *  rule is rewritten in one LLM call; what can't be saved loses the phrase
 *  (lines) or is dropped (stickers). The brand loses its medical words. */
async function guardAdPlan(plan: AdPlan, input: AdInput): Promise<void> {
  const name = guardStripQuery(plan.brand.name);
  if (name && name !== plan.brand.name) plan.brand.name = name;
  const slots: { text: string; set: (v: string | null) => void }[] = [];
  const brand = plan.brand;
  if (brand.tagline) slots.push({ text: brand.tagline, set: (v) => { brand.tagline = v ?? undefined; } });
  for (const l of plan.lines) {
    slots.push({ text: l.text, set: (v) => { l.text = v ?? guardStripQuery(l.text); } });
    slots.push({ text: l.tts, set: (v) => { l.tts = v ?? guardStripQuery(l.tts); } });
  }
  for (const sc of plan.scenes) {
    for (const it of sc.items) {
      if (it.text) slots.push({ text: it.text, set: (v) => { it.text = v ?? ""; } });
      if (it.sub) slots.push({ text: it.sub, set: (v) => { it.sub = v ?? undefined; } });
    }
  }
  await guardFixSlots(slots, input.product);
  for (const sc of plan.scenes) sc.items = sc.items.filter((it) => it.t === "emoji" || (!!it.text && guardHits(it.text).length === 0));
  for (const l of plan.lines) if (!l.tts.trim()) l.tts = l.text;
}

export function validateAdPlan(raw: any, input: AdInput): AdPlan {
  const ids = new Set<string>();
  const lines: AdLinePlan[] = [];
  for (const l of Array.isArray(raw?.lines) ? raw.lines : []) {
    let id = String(l?.id || "").toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (!id || ids.has(id)) id = `l${lines.length + 1}`;
    const text = clean(l?.text, 170);
    if (!text) continue;
    ids.add(id);
    const pause = Number(l?.pause);
    lines.push({
      id,
      act: ACTS.has(l?.act) ? l.act : "benefit",
      text,
      tts: clean(l?.tts || l?.text, 260).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ""),
      pause: Number.isFinite(pause) ? Math.min(0.8, Math.max(0.1, pause)) : 0.25,
    });
    if (lines.length >= 14) break;
  }
  if (lines.length < 2) throw new Error("script has fewer than 2 lines");
  const nImg = input.images.length;
  const presenterIdx = input.images.findIndex((im) => im.role === "presenter");

  const scenes: AdScenePlan[] = [];
  for (const s of Array.isArray(raw?.scenes) ? raw.scenes : []) {
    if (scenes.length >= 16) break;
    const endcard = !!s?.endcard;
    const from = cleanCue(s?.from, AD_CUE) ?? (scenes.length === 0 ? lines[0].id : undefined);
    if (from === undefined) continue;
    const sc: AdScenePlan = { id: `s${scenes.length + 1}`, from, items: [] };
    if (endcard) { sc.endcard = true; scenes.push(sc); continue; }
    sc.bg = BGS.has(s?.bg) && !(s.bg === "blur" && nImg === 0) ? s.bg : "mat";
    const h = s?.hero;
    if (h && (h.kind === "product" || h.kind === "presenter") && nImg > 0) {
      let image = Math.min(nImg - 1, Math.max(0, Number(h.image) || 0));
      if (h.kind === "presenter" && presenterIdx >= 0) image = presenterIdx;
      sc.hero = { kind: h.kind === "presenter" && presenterIdx < 0 ? "product" : h.kind, image, side: h.side === "L" || h.side === "R" ? h.side : "C" };
    } else sc.hero = { kind: "none" };
    const items = (Array.isArray(s?.items) ? s.items : []).map((it: any) => cleanItem(it, AD_CUE)).filter(Boolean) as MotionItem[];
    // Never show a price the brief didn't give. With a product on screen the
    // big price goes to the top zone so it doesn't cover the product.
    const heroShown = sc.hero.kind !== "none";
    sc.items = limitPerZone(items
      .filter((it) => it.t !== "price" || !!input.price)
      .map((it) => (heroShown && it.t === "price" && it.zone === "middle" ? { ...it, zone: "top" as const } : it)), 2).slice(0, 4);
    scenes.push(sc);
  }
  if (scenes.length === 0) scenes.push({ id: "s1", from: lines[0].id, bg: "mat", hero: { kind: nImg ? "product" : "none", image: 0, side: "C" }, items: [] });
  scenes[0].from = lines[0].id;

  // Exactly one end card, last.
  const endIdx = scenes.findIndex((s) => s.endcard);
  const endLine = [...lines].reverse().find((l) => l.act === "end");
  const endScene: AdScenePlan = { id: "end", from: endIdx >= 0 ? scenes[endIdx].from : endLine ? endLine.id : `${lines[lines.length - 1].id}$-2.2`, endcard: true, items: [] };
  const body = scenes.filter((s) => !s.endcard);
  if (body.length === 0) body.push({ id: "s1", from: lines[0].id, bg: "dark", hero: { kind: "none" }, items: [] });

  const accent = HEX.test(input.accent || "") ? input.accent! : HEX.test(raw?.brand?.accent) ? raw.brand.accent : "#22c55e";
  return {
    brand: {
      name: clean(input.product || raw?.brand?.name, 40),
      tagline: clean(raw?.brand?.tagline, 60) || undefined,
      // Commercial facts come from the client's brief, never from the model.
      price: clean(input.price, 14) || undefined,
      oldPrice: clean(input.oldPrice, 14) || undefined,
      cta: clean(input.cta, 40) || undefined,
      handle: clean(input.handle, 40) || undefined,
      accent,
    },
    mood: MOODS.has(raw?.mood) ? raw.mood : "upbeat",
    emotion: ["happy", "fluent", "calm", "surprised"].includes(raw?.emotion) ? raw.emotion : "happy",
    lines,
    scenes: [...body, endScene],
    ...(input.vgcStyle ? { theme: adTheme(input, raw) } : {}),
  };
}

// ── Edit Video: caption + overlay plan ───────────────────────────────────────
const EDIT_SYSTEM = `You are a TikTok video editor for Malaysian sellers and creators. You get the timed transcript of the client's own video and plan motion-graphic overlays that make it clearer and more engaging: an opening hook headline, word-synced stickers / labels / ticks / prices, and punch-in zooms. Animated captions are added automatically — don't plan them.

Return ONLY one JSON object (no markdown):
{
  "hook": {"text": string, "sub"?: string} | null,
  "accent": "#RRGGBB",
  "mood": "chill" | "upbeat" | "hype",
  "overlays": [ITEM],
  "zooms": [{"at": CUE, "to": CUE, "scale": number}]
}
ITEM = {"t": TYPE, "text": string, "sub"?: string, "at": CUE, "to"?: CUE, "zone": "top"|"middle"|"bottom", "tone"?: TONE, "mark"?: "check"|"cross"}
TYPE:
  headline — punchy slab ≤ 4 words (top)
  note     — sticky note ≤ 6 words ("sub" = a struck-through word; "mark" check/cross)
  tag      — ribbon ≤ 3 words
  stamp    — 1–2 word stamp
  chip     — pill ≤ 4 words (a feature / benefit)
  tape     — paper label ≤ 4 words
  scribble — handwritten reaction ≤ 6 words
  price    — a price that is SPOKEN in the video ("sub" = old price if spoken)
  check    — checklist row ≤ 4 words (benefits; "mark": "cross" for the old way)
  emoji    — one emoji
  counter  — a number that is SPOKEN ("text": "3", "sub": short label)
TONE ∈ yellow, white, red, green, accent, dark.
CUE: "w12" = when transcript word #12 starts, "w12$" = when it ends, offsets like "w12+0.2"; or plain seconds.

Rules:
- Density: about one overlay every 4–6 seconds; never more than 2 on screen at once; nothing in the last 0.5 s. Each overlay normally lasts 1.5–3 s ("to").
- Place each overlay on the word it emphasises: product names, numbers and prices that are said, key benefits, emotions, the call to action. On-screen text is ≤ 5 words, in the video's language, and is NOT a transcript.
- Zones: top for headlines / tags / tape; bottom for chips / checks (they sit just above the captions); middle only for short emoji / stamp / price (don't cover the speaker's face for long).
- Zooms: one every 5–8 s on emphasis moments, 0.8–2 s long, scale 1.08–1.2. None during the hook.
- Hook: the video's promise in ≤ 5 punchy words (+ optional ≤ 5-word sub); null if the video is shorter than 5 s.
- Never invent facts, prices, claims or numbers that are not in the transcript or the client's notes.
- The client's extra instructions override these style rules (never the no-invented-facts rule).`;

export async function planEdit(opts: {
  words: { i: number; w: string; t: number; e?: number }[];
  duration: number;
  input: EditInput;
}): Promise<EditPlan> {
  const { words, duration, input } = opts;
  const transcript = words.slice(0, 1400).map((w) => `${w.i}@${w.t.toFixed(2)} ${w.w}`).join("\n");
  const userPrompt =
    `VIDEO: ${duration.toFixed(1)} s, ${words.length} words, language ${input.language}.\n` +
    (input.product ? `PRODUCT / CONTEXT: ${clean(input.product, 300)}\n` : "") +
    (input.instructions ? `CLIENT INSTRUCTIONS: ${clean(input.instructions, 600)}\n` : "") +
    (input.accent ? `PREFERRED ACCENT: ${input.accent}\n` : "") +
    `\nTRANSCRIPT (index@seconds word):\n${transcript || "(no speech detected)"}\n\nPlan the overlays now. JSON only.`;

  let raw: any = null;
  let lastErr = "";
  for (let attempt = 0; attempt < 2 && !raw; attempt++) {
    const r = await orChat({
      modelKey: "model_motion",
      systemPrompt: EDIT_SYSTEM,
      userPrompt: attempt === 0 ? userPrompt : `${userPrompt}\n\nYour previous answer was not valid JSON (${lastErr}). Return ONLY the JSON object.`,
      temperature: 0.6,
      maxTokens: 5000,
    });
    if (!r.ok || !r.content) { lastErr = r.error || "empty"; continue; }
    try { raw = extractJson(r.content); } catch (e: any) { lastErr = e?.message || "invalid"; }
  }
  if (!raw) throw new Error(`Overlay plan failed: ${lastErr}`);
  return validateEditPlan(raw, words.length, duration, input);
}

export function validateEditPlan(raw: any, nWords: number, duration: number, input: EditInput): EditPlan {
  const inRange = (c: Cue | undefined) => {
    if (c === undefined) return false;
    if (typeof c === "number") return c >= 0 && c < duration - 0.4;
    const m = /^w(\d+)/i.exec(c);
    return !!m && Number(m[1]) < nWords;
  };
  const maxOverlays = Math.max(2, Math.ceil(duration / 3));
  const overlays = (Array.isArray(raw?.overlays) ? raw.overlays : [])
    .map((it: any) => cleanItem(it, EDIT_CUE))
    .filter((it: MotionItem | null): it is MotionItem => !!it && inRange(it.at))
    .map((it: MotionItem) => (it.to !== undefined && !inRange(it.to) ? { ...it, to: undefined } : it))
    .slice(0, maxOverlays);
  const zooms = (Array.isArray(raw?.zooms) ? raw.zooms : [])
    .map((z: any) => {
      const at = cleanCue(z?.at, EDIT_CUE);
      if (!inRange(at)) return null;
      const to = cleanCue(z?.to, EDIT_CUE);
      const scale = Math.min(1.25, Math.max(1.05, Number(z?.scale) || 1.12));
      return { at: at!, ...(inRange(to) ? { to } : {}), scale };
    })
    .filter(Boolean)
    .slice(0, Math.max(1, Math.ceil(duration / 4))) as EditPlan["zooms"];
  const hookText = clean(raw?.hook?.text, 40);
  const accent = HEX.test(input.accent || "") ? input.accent! : HEX.test(raw?.accent) ? raw.accent : "#FFD93B";
  return {
    hook: hookText && duration >= 5 ? { text: hookText, ...(raw?.hook?.sub ? { sub: clean(raw.hook.sub, 40) } : {}) } : null,
    accent,
    mood: MOODS.has(raw?.mood) ? raw.mood : "chill",
    captions: {
      on: input.captions,
      style: input.captionStyle,
      pos: input.captionPos,
      maxWords: input.captionStyle === "karaoke" ? 4 : 3,
    },
    overlays,
    zooms,
  };
}

// ── Buat Iklan pipeline (runs in the create route's after()) ─────────────────
async function patchMeta(historyId: string, patch: Record<string, any>, extra: Record<string, any> = {}) {
  const admin = createAdminClient();
  const { data } = await admin.from("history").select("metadata").eq("id", historyId).maybeSingle();
  await admin.from("history").update({ ...extra, metadata: { ...(data?.metadata || {}), ...patch } }).eq("id", historyId);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

export async function runAdJob(historyId: string): Promise<void> {
  const admin = createAdminClient();
  const { data: row } = await admin.from("history").select("id, user_id, status, metadata").eq("id", historyId).maybeSingle();
  if (!row || row.status !== "pending") return;
  const input = row.metadata?.input as AdInput;
  try {
    await patchMeta(historyId, { stage: "script" });
    const [plan, risk] = await Promise.all([
      planAd(input),
      input.guard
        ? guardProductRisk(`${input.product}\n${input.description}${input.extra ? `\n${input.extra}` : ""}`).catch(() => null)
        : Promise.resolve(null),
    ]);
    await patchMeta(historyId, {
      stage: "voice",
      plan: { brand: plan.brand, mood: plan.mood, lines: plan.lines.map((l) => ({ id: l.id, act: l.act, text: l.text })) },
      ...(input.guard ? { guard: { risk } } : {}),
    }, { prompt: plan.lines.map((l) => l.text).join(" ").slice(0, 2000) });

    const audio = await mapLimit(plan.lines, 4, async (l) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await synthesizeSpeech({
          text: l.tts, voice: input.voice, emotion: plan.emotion, speed: input.speed,
          language: input.language, keyPrefix: `motion-tts/${row.user_id}`,
        });
        if (r.ok) return r.audioUrl;
        if (attempt === 1) throw new Error(`Voice failed on "${l.text.slice(0, 40)}": ${r.error}`);
      }
      return "";
    });

    const start = await motionStart({
      flow: "ad",
      history_id: historyId,
      user_id: row.user_id,
      language: input.language,
      lines: plan.lines.map((l, i) => ({ id: l.id, act: l.act, text: l.text, pause: l.pause, audio_url: audio[i] })),
      scenes: plan.scenes,
      brand: plan.brand,
      images: input.images.map((im) => ({ url: im.url, cutout: true })),
      captions: input.captions,
      caption_style: input.captionStyle,
      sfx: input.sfx,
      music: input.music,
      mood: plan.mood,
      style: styleEnergy(input.style), // render energy of the chosen look
      look: motionStyle(input.style).id,
      ...(plan.theme ? { theme: plan.theme } : {}),
      resolution: input.resolution ?? "1080",
      guard: !!input.guard,
      ...(input.guard && row.metadata?.plan_token
        ? { guard_url: `${siteUrl()}/api/motion/guard`, plan_token: row.metadata.plan_token }
        : {}),
      // an admin A/B row can pin its renderer; otherwise the admin switch decides (motionStart)
      ...(row.metadata?.renderer === "hyperframes" || row.metadata?.renderer === "remotion" ? { renderer: row.metadata.renderer } : {}),
    });
    if (!start.ok) throw new Error(start.error);
    await patchMeta(historyId, { stage: "queued", provider: "modal-motion", call_started_at: new Date().toISOString() }, { task_id: start.callId });
  } catch (e: any) {
    await failMotionRow({ ...row, task_id: null } as any, e?.message || "Motion pipeline error");
  }
}

// ── settle ────────────────────────────────────────────────────────────────────
// DragonAPI refused the key (balance out, key revoked): every Padat / Custom
// Style run fails until it is topped up, so the admins hear it on WhatsApp —
// at most once every 3 hours.
const DRAGON_FATAL = /\b(401|402|403)\b|quota|authenticate|invalid api key/i;
const DRAGON_ALERT_KEY = "dragon_alert_at";
async function alertDragonFatal(apiError: unknown): Promise<void> {
  const err = String(apiError || "");
  if (!err || !DRAGON_FATAL.test(err)) return;
  try {
    const admin = createAdminClient();
    const { data } = await admin.from("app_settings").select("value").eq("key", DRAGON_ALERT_KEY).maybeSingle();
    const last = Date.parse(String((data?.value as { at?: string } | null)?.at || "")) || 0;
    if (Date.now() - last < 3 * 3600_000) return;
    const now = new Date().toISOString();
    await admin.from("app_settings").upsert({ key: DRAGON_ALERT_KEY, value: { at: now }, category: "motion", updated_at: now });
    const { notifyAdmins } = await import("@/lib/whatsapp");
    await notifyAdmins([
      "⚠️ *PeningLab — DragonAPI menolak permintaan*",
      "Motion Padat / Custom Style tidak boleh berjalan (kredit pelanggan dipulangkan). Biasanya baki DragonAPI habis — sila topup.",
      `Ralat: ${err.replace(/\(request id:[^)]*\)/i, "").replace(/\s+/g, " ").trim().slice(0, 200)}`,
    ].join("\n"));
  } catch (e) {
    console.warn("[motion] DragonAPI alert failed:", (e as Error)?.message);
  }
}

/** A Custom Style / Padat run's relay errors (modal_vgc.py; DragonAPI first, then code28 keys A–D since 2026-12-03):
 *  the error the run ENDED on (api_error, from its last relay `relay`) — DragonAPI's as before, a code28 key's only
 *  when it was refused — plus the relay it moved away from refusing the key (relay_error / relay_error_from; older
 *  Modal builds had code28 first and no "from"). Each means "top up that one". */
async function alertVgcRelays(apiError: unknown, relayError: unknown, relay?: unknown, relayFrom?: unknown): Promise<void> {
  const last = String(relay || "dragon");
  if (last === "dragon") await alertDragonFatal(apiError);
  const tell = async (provider: "dragon" | "code28", err: string) => {
    try {
      const { alertProviderKeyRefused } = await import("@/lib/ai-down-alert");
      await alertProviderKeyRefused(provider, err);
    } catch (e) {
      console.warn(`[motion] ${provider} alert failed:`, (e as Error)?.message);
    }
  };
  const a = String(apiError || "");
  if (last === "code28" && a && DRAGON_FATAL.test(a)) await tell("code28", a);
  const r = String(relayError || "");
  if (r) await tell(String(relayFrom || "code28") === "dragon" ? "dragon" : "code28", r);
}

export async function failMotionRow(hist: Pick<HistoryRow, "id" | "user_id" | "metadata">, error: string): Promise<boolean> {
  const admin = createAdminClient();
  const { data: cur } = await admin.from("history").select("metadata").eq("id", hist.id).maybeSingle();
  const meta = cur?.metadata || hist.metadata || {};
  // A failed free re-render puts the card back to the video it had before.
  const prev = meta.resubmit_prev;
  if (prev?.output_url) {
    const { resubmit_prev: _drop, ...rest } = meta;
    void _drop;
    const { data: restored } = await admin
      .from("history")
      .update({
        status: "done", output_url: prev.output_url, thumbnail_url: prev.output_url, cost: Number(prev.cost) || 0,
        error_message: null,
        metadata: { ...rest, ...(prev.metadata || {}), stage: "done", resubmit_error: String(error).slice(0, 300) },
      })
      .eq("id", hist.id)
      .eq("status", "pending")
      .select("id");
    if (!restored?.length) return false;
    // a paid re-render gives back what it held
    const held = Number(meta.reserved) || 0;
    if (held > 0) await refundReserved(hist.user_id, "motion", held, hist.id);
    return true;
  }
  const { data: flipped } = await admin
    .from("history")
    .update({ status: "failed", error_message: String(error).slice(0, 500), cost: 0, metadata: { ...meta, stage: "failed" } })
    .eq("id", hist.id)
    .eq("status", "pending")
    .select("id");
  if (!flipped?.length) return false; // someone else already settled it
  const reserved = Number(meta.reserved) || 0;
  if (reserved > 0) await refundReserved(hist.user_id, "motion", reserved, hist.id);
  return true;
}

/** Custom Style (VGC) run finished / failed / still going. Each step is added
 *  to the card's project (metadata.vgc.steps); the newest video becomes the
 *  card's video. A failed step leaves earlier results on the card and refunds
 *  its own hold; a build step that ends without a video isn't charged. */
async function settleVgcRow(hist: HistoryRow, r: MotionCheck, startedMs: number): Promise<SettleResult> {
  const admin = createAdminClient();
  const meta = hist.metadata || {};
  const vgc = meta.vgc || {};
  const steps: any[] = Array.isArray(vgc.steps) ? vgc.steps : [];
  const cur = vgc.current || {};
  const reserved = Number(meta.reserved) || 0;
  const fail = async (msg: string): Promise<SettleResult> => {
    if (!steps.length) {
      await failMotionRow(hist, msg);
      return { state: "settled", status: "failed", error: msg };
    }
    const { data: flipped } = await admin
      .from("history")
      .update({ status: "done", error_message: msg.slice(0, 500), metadata: { ...meta, stage: "done", reserved: 0, vgc: { ...vgc, current: null, last_error: msg.slice(0, 300) } } })
      .eq("id", hist.id)
      .eq("status", "pending")
      .select("id");
    if (flipped?.length && reserved > 0) await refundReserved(hist.user_id, "motion", reserved, hist.id);
    return { state: "settled", status: "done", error: msg };
  };

  if (r.status === "running" || r.status === "unknown") {
    if (Date.now() - startedMs > VGC_STALE_MS) return fail("Custom Style: masa tamat — kredit dipulangkan.");
    return { state: "pending", p2Status: r.status === "running" ? String(r.progress?.stage || "work") : "unknown" };
  }
  if (r.status === "failed") {
    await alertVgcRelays(r.apiError, r.relayError, r.relay, r.relayFrom);
    return fail(`Custom Style gagal: ${r.error}`.slice(0, 500));
  }

  const res = r.result;
  await alertVgcRelays(res.api_error, res.relay_error, res.relay, res.relay_error_from); // a later round hit it after the video was made
  const madeVideo = !!res.url;
  const charged = cur.video && !madeVideo ? 0 : reserved;
  const step = {
    id: cur.id ?? null, title: cur.title ?? null, video: !!cur.video,
    url: res.url || null, poster: res.poster_url || null,
    summary: String(res.summary || "").slice(0, 6000), needs_input: !!res.needs_input,
    at: new Date().toISOString(), sec: res.run_sec ?? null, charged,
  };
  const spent = round2((Number(vgc.spent) || 0) + charged);
  const { data: flipped } = await admin
    .from("history")
    .update({
      status: "done",
      cost: spent,
      error_message: null,
      ...(madeVideo ? { output_url: res.url, thumbnail_url: res.url, duration: Math.round(Number(res.duration_sec) || 0) } : {}),
      metadata: {
        ...meta,
        stage: "done",
        reserved: 0,
        poster_url: res.poster_url || meta.poster_url || null,
        vgc: { ...vgc, session_id: res.session_id || vgc.session_id || null, current: null, steps: [...steps, step], spent, last_error: null },
        // "Auto pindah ke Editor": the finished video goes straight to the Editor tab
        ...(madeVideo && meta.input?.autoEditor ? { in_editor: true } : {}),
        settled_at: new Date().toISOString(),
      },
    })
    .eq("id", hist.id)
    .eq("status", "pending")
    .select("id");
  if (!flipped?.length) return { state: "skipped", reason: "settled concurrently" };
  if (reserved - charged >= 0.01) await refundReserved(hist.user_id, "motion", round2(reserved - charged), hist.id);
  return { state: "settled", status: "done", ...(res.url ? { outputUrl: res.url } : {}) };
}

export async function settleMotionRow(hist: HistoryRow, pre?: MotionCheck): Promise<SettleResult> {
  if (hist.status !== "pending") return { state: "skipped", reason: "already settled" };
  const meta = hist.metadata || {};
  // a resubmitted / reviewed-then-rendered job times out from its new start
  const createdMs = new Date(meta.step_started_at || meta.render_started_at || meta.resubmit_started_at || (hist as any).created_at || meta.created_at || Date.now()).getTime();

  // "motion:planning" = Buat Iklan row still in script/voice (stamped at insert
  // so the poll-pending cron, which only scans rows with a task_id, still
  // reaches it and can expire it).
  if (!hist.task_id || hist.task_id.startsWith(MOTION_PLANNING_TASK)) {
    if (Date.now() - createdMs > PLANNING_STALE_MS) {
      await failMotionRow(hist, "Motion: script/voice step timed out — credit refunded. Please try again.");
      return { state: "settled", status: "failed", error: "planning timed out" };
    }
    return { state: "pending", p2Status: String(meta.stage || "planning") };
  }

  const r = pre ?? (await motionCheck(hist.task_id));
  if (meta.feature === "motion-vgc") return settleVgcRow(hist, r, createdMs);
  // a Default · Padat run (Claude Code on HyperFrames + critic rounds) takes longer
  const padatRun = hist.task_id.startsWith(VGC_TASK_PREFIX);
  // the same Claude Code run serves a Custom Style footage card (engine "custom")
  const runName = (meta.input as EditInput | undefined)?.engine === "custom" ? "Custom Style" : "Motion Padat";
  if (r.status === "running" || r.status === "unknown") {
    if (Date.now() - createdMs > (padatRun ? VGC_STALE_MS : RENDER_STALE_MS)) {
      await failMotionRow(hist, "Motion: render timed out — credit refunded.");
      return { state: "settled", status: "failed", error: "render timed out" };
    }
    return { state: "pending", p2Status: r.status === "running" ? String(r.progress?.stage || "render") : "unknown" };
  }
  if (r.status === "failed") {
    if (padatRun) await alertVgcRelays(r.apiError, r.relayError, r.relay, r.relayFrom);
    // the AI providers were all down for a moment: the same job starts again (≤ AI_DOWN_RETRIES) instead of failing
    if (!padatRun && (await retryAiDown(hist, String(r.error || "")))) return { state: "pending", p2Status: "retry" };
    await failMotionRow(hist, (padatRun ? `${runName}: ${r.error} — kredit dipulangkan.` : `Motion render failed: ${r.error}`).slice(0, 500));
    return { state: "settled", status: "failed", error: r.error };
  }

  const res = r.result;
  const admin = createAdminClient();
  if (padatRun) await alertVgcRelays(res.api_error, res.relay_error, res.relay, res.relay_error_from); // a later round hit it after the video was made

  // a Padat run that ended without a video (it asked for missing input, or
  // stopped): nothing to deliver — refund (a resubmit gets its old video back)
  if (padatRun && !res.url) {
    const why = String(res.error || res.summary || "tiada video dihasilkan").replace(/\s+/g, " ").slice(0, 300);
    await failMotionRow(hist, `${runName}: ${why} — kredit dipulangkan.`.slice(0, 500));
    return { state: "settled", status: "failed", error: why };
  }

  // 2-step flow, step 1 finished: the script / captions wait for the client's
  // review. Nothing is charged yet — the credit stays held until the render.
  if (res.draft && !res.url) {
    const { data: drafted } = await admin
      .from("history")
      .update({
        status: "review",
        task_id: null,
        error_message: null,
        metadata: { ...meta, stage: "review", draft: res.draft, review_at: new Date().toISOString() },
      })
      .eq("id", hist.id)
      .eq("status", "pending")
      .select("id");
    if (!drafted?.length) return { state: "skipped", reason: "settled concurrently" };
    return { state: "settled", status: "review" };
  }

  const dur = Number(res.duration_sec) || 0;
  const rate = Number(meta.rate) || 0;
  // Padat: never less than its minimum (the Custom Style video price)
  const finalCost = round2(Math.max(costFor(dur, rate), Number(meta.padat_min) || 0));
  // a free re-render (resubmit) keeps showing what the client paid the first time
  const paidBefore = Number(meta.resubmit_prev?.cost) || 0;
  const { data: flipped } = await admin
    .from("history")
    .update({
      status: "done",
      output_url: res.url,
      thumbnail_url: res.url,
      cost: round2(finalCost + paidBefore),
      duration: Math.round(dur),
      error_message: null,
      metadata: {
        ...meta,
        stage: "done",
        poster_url: res.poster_url || meta.poster_url || null,
        render: { duration_sec: dur, render_sec: res.render_sec ?? res.run_sec ?? null, plan_fallback: !!res.plan_fallback },
        // Padat: what Claude Code did + the critic rounds (verdicts) for the admin
        ...(padatRun ? {
          padat: {
            ...(meta.padat || {}),
            summary: String(res.summary || "").slice(0, 4000),
            gauntlet: Array.isArray(res.gauntlet)
              ? res.gauntlet.map((g: { round?: number; verdict?: string; fix?: string | null }) => ({ round: g.round, verdict: g.verdict, fix: g.fix ?? null }))
              : [],
            session_id: res.session_id ?? null, cost_usd: res.cost_usd ?? null, run_sec: res.run_sec ?? null,
          },
        } : {}),
        ...(res.guard || meta.guard ? { guard: { ...(meta.guard || {}), ...(res.guard || {}) } } : {}),
        // "Auto pindah ke Editor": the finished video goes straight to the Editor tab
        ...(meta.input?.autoEditor ? { in_editor: true } : {}),
        settled_at: new Date().toISOString(),
      },
    })
    .eq("id", hist.id)
    .eq("status", "pending")
    .select("id");
  if (!flipped?.length) return { state: "skipped", reason: "settled concurrently" };

  // True-up the reserved estimate to the real length.
  const diff = round2(finalCost - (Number(meta.reserved) || 0));
  if (diff >= 0.01) await deduct(hist.user_id, "motion", diff, hist.id);
  else if (diff <= -0.01) await refundReserved(hist.user_id, "motion", -diff, hist.id);
  return { state: "settled", status: "done", outputUrl: res.url };
}
