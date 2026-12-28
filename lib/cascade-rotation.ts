// Admin-configured slot rotation — main + fallback architecture.
//
// Each asset class has TWO independent slot lists:
//   <asset>_main_slots     — round-robin source, walks all on failure
//   <asset>_fallback_slots — tried in order after all mains fail
//
// Plus dynamic counts (admin can grow / shrink the lists):
//   <asset>_main_count, <asset>_fallback_count   (defaults 10 each)
//
// Walk order on each task:
//   1. Round-robin picks main start index S
//   2. Try main[S] → main[S+1] → ... wrap around all mains
//   3. If all mains fail → fallback[0] → fallback[1] → ... in order
//   4. "none" entries skipped (don't count)
//   5. All entries failed → row stays failed
//
// Round-robin counter is a Postgres app_settings row (atomic
// read-modify-write under typical load).

import { createAdminClient } from "@/lib/supabase/admin";
import { getSetting } from "@/lib/settings";

// Slot identifiers — each maps to a specific provider + key combination.
// p4 is image-only (Grsai). "none" = slot disabled (admin chose to skip
// it) — excluded from both round-robin rotation AND fallback walk.
export type SlotProvider =
  | "p1"
  | "p2-a" | "p2-b"
  | "p4"
  | "p5"
  | "p6-a" | "p6-b" | "p6-c" | "p6-d" | "p6-e" | "p6-f" | "p6-g" | "p6-h"
  | "p7"
  | "p10"
  | "none";

export const VIDEO_ALLOWED: SlotProvider[] = [
  "p1", "p2-a", "p2-b", "p5",
  "p6-a", "p6-b", "p6-c", "p6-d", "p6-e", "p6-f", "p6-g", "p6-h",
  "p7",
  // p10 = ToAPIs (lib/p10.ts) — Omni 1.2, Grok 1.5, Seedance 2.5 Flash, HappyWan, Muse 2 (+ Goyang's Muse / Veo Lite).
  // Listed several times in a pool on purpose: each listing is one
  // more ToAPIs attempt (2026-11-20: main p10 + fallback p10 ×2 = 3 tries, then the error).
  "p10",
  "none",
];

export const IMAGE_ALLOWED: SlotProvider[] = [
  "p1", "p2-a", "p2-b", "p4", "p5",
  "p6-a", "p6-b", "p6-c", "p6-d", "p6-e", "p6-f", "p6-g", "p6-h",
  "none",
];

const DEFAULT_COUNT = 10;
const DEFAULT_VIDEO_MAIN: SlotProvider[] = ["p6-a", "p6-b", "p6-c", "p2-a", "p2-b", "none", "none", "none", "none", "none"];
const DEFAULT_VIDEO_FALLBACK: SlotProvider[] = ["p5", "p1", "none", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_IMAGE_MAIN: SlotProvider[] = ["p4", "p5", "p6-a", "p2-a", "none", "none", "none", "none", "none", "none"];
const DEFAULT_IMAGE_FALLBACK: SlotProvider[] = ["p2-b", "p1", "none", "none", "none", "none", "none", "none", "none", "none"];
// Grok runs on ToAPIs (p10) since 2026-11-20: one main try + two fallback tries, all ToAPIs (owner's rule).
const DEFAULT_GROK_MAIN: SlotProvider[] = ["p10", "none", "none", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_GROK_FALLBACK: SlotProvider[] = ["p10", "p10", "none", "none", "none", "none", "none", "none", "none", "none"];
// Cinema/Seedance runs on GeminiGen (p1) + APIPod (p6).
const DEFAULT_CINEMA_MAIN: SlotProvider[] = ["p1", "p6-a", "none", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_CINEMA_FALLBACK: SlotProvider[] = ["p6-b", "p6-c", "none", "none", "none", "none", "none", "none", "none", "none"];
// Sora 2 (OpenAI) is APIPod-only — only p6 slots are valid. Main pool
// rotates across multiple p6 keys for parallel throughput; fallback
// pool covers the remaining p6 keys so retries land on a different
// APIPod account when the primary key hits a rate limit / 5xx.
const DEFAULT_SORA2_MAIN: SlotProvider[] = ["p6-a", "p6-b", "p6-c", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_SORA2_FALLBACK: SlotProvider[] = ["p6-d", "p6-e", "none", "none", "none", "none", "none", "none", "none", "none"];
// GeminiOmni (Crun /api/v1/client/job/CreateTask, model="google/gemini-omni")
// — Crun is the only provider currently supporting this model, so MAIN
// rotates between the two Crun accounts (p2-a / p2-b). FALLBACK is empty
// at launch; when a second GeminiOmni-capable provider is wired in, admin
// adds its slot id here.
// Since 2026-11-20 Omni = Gemini Omni 1.2 on ToAPIs (p10): main p10 + fallback p10 ×2 = 3 tries, then the error.
const DEFAULT_GEMINI_MAIN: SlotProvider[] = ["p10", "none", "none", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_GEMINI_FALLBACK: SlotProvider[] = ["p10", "p10", "none", "none", "none", "none", "none", "none", "none", "none"];
// Seedance 2.0 Fast — its OWN pool (split out of `cinema` 2026-07-15 so admin
// can rotate Seedance independently of the Cinema tab). APIPod (p6) resolves
// seedance-2.0-fast-{t2v,i2v,r2v}; GeminiGen (p1) resolves seedance-2-omni;
// Crun (p2) resolves bytedance/seedance2-0-fast-*. Main rotates p6 keys for
// throughput, fallback drops to a different vendor.
// p7 (PixelByte) FIRST — it runs Seedance mini WITHOUT the "real person" face
// filter, so it's the only slot that works for AI-face storyboards. p6 slots
// (APIPod) are fallback only (they still 403 on faces, but survive if p7 is
// down and the content has no faces).
// Since 2026-12-12 Seedance = Seedance 2.5 Flash on ToAPIs (p10): main p10 + fallback p10 ×2 = 3 tries, then the
// error — same rule as Omni / Grok. (p6 / p7 would quietly swap in Seedance 2.0 mini — a different model.)
const DEFAULT_SEEDANCE_MAIN: SlotProvider[] = ["p10", "none", "none", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_SEEDANCE_FALLBACK: SlotProvider[] = ["p10", "p10", "none", "none", "none", "none", "none", "none", "none", "none"];
// HappyWan (2026-12-12) — ToAPIs only (no other provider sells it): main p10 + fallback p10 ×2.
const DEFAULT_HAPPYWAN_MAIN: SlotProvider[] = ["p10", "none", "none", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_HAPPYWAN_FALLBACK: SlotProvider[] = ["p10", "p10", "none", "none", "none", "none", "none", "none", "none", "none"];
// Muse 2 (2026-12-28) — ToAPIs only: main p10 + fallback p10 ×2, like HappyWan.
const DEFAULT_MUSE2_MAIN: SlotProvider[] = ["p10", "none", "none", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_MUSE2_FALLBACK: SlotProvider[] = ["p10", "p10", "none", "none", "none", "none", "none", "none", "none", "none"];
// Gemini Omni Flash 1.1 — APIPod-only (p6). Its OWN pool so admin can rotate it
// independently of the (Crun-based) GeminiOmni pool above. Main rotates two p6
// keys for throughput; fallback covers another key for retries.
const DEFAULT_GEMINI_FLASH_MAIN: SlotProvider[] = ["p6-a", "p6-b", "none", "none", "none", "none", "none", "none", "none", "none"];
const DEFAULT_GEMINI_FLASH_FALLBACK: SlotProvider[] = ["p6-c", "none", "none", "none", "none", "none", "none", "none", "none", "none"];

function sanitizeSlotList(
  raw: unknown,
  count: number,
  allowed: SlotProvider[],
  defaults: SlotProvider[]
): SlotProvider[] {
  const out: SlotProvider[] = [];
  const arr = Array.isArray(raw) ? raw : [];
  for (let i = 0; i < count; i++) {
    const v = String(arr[i] || defaults[i] || "none").toLowerCase() as SlotProvider;
    out.push(allowed.includes(v) ? v : "none");
  }
  return out;
}

async function getSlotCount(key: string): Promise<number> {
  const s = await getSetting<{ count: number }>(key);
  const n = Number(s?.count);
  return Number.isFinite(n) && n >= 1 && n <= 50 ? Math.floor(n) : DEFAULT_COUNT;
}

export async function getVideoMainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("video_main_count"),
    getSetting<{ slots: SlotProvider[] }>("video_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_VIDEO_MAIN);
}

export async function getVideoFallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("video_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("video_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_VIDEO_FALLBACK);
}

export async function getImageMainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("image_main_count"),
    getSetting<{ slots: SlotProvider[] }>("image_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, IMAGE_ALLOWED, DEFAULT_IMAGE_MAIN);
}

export async function getImageFallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("image_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("image_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, IMAGE_ALLOWED, DEFAULT_IMAGE_FALLBACK);
}

export async function getGrokMainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("grok_main_count"),
    getSetting<{ slots: SlotProvider[] }>("grok_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_GROK_MAIN);
}

export async function getGrokFallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("grok_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("grok_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_GROK_FALLBACK);
}

export async function getCinemaMainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("cinema_main_count"),
    getSetting<{ slots: SlotProvider[] }>("cinema_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_CINEMA_MAIN);
}

export async function getCinemaFallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("cinema_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("cinema_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_CINEMA_FALLBACK);
}

// Sora 2 (OpenAI via APIPod) — only p6 slots are valid since other
// providers (Crun, APIMart, GeminiGen) don't host Sora 2. The slot
// validation still uses VIDEO_ALLOWED so admin can theoretically pick
// other slots, but they'll fail at the create step — kept this way
// for forward compat if APIMart/Crun add Sora 2 support later.
export async function getSora2MainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("sora2_main_count"),
    getSetting<{ slots: SlotProvider[] }>("sora2_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_SORA2_MAIN);
}

export async function getSora2FallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("sora2_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("sora2_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_SORA2_FALLBACK);
}

// GeminiOmni cascade — uses VIDEO_ALLOWED so admin can pick any video-
// capable slot (today only p2-a/p2-b actually accept google/gemini-omni
// at the provider; the rest fail at create and the cascade walks on).
// Once a second provider supports Gemini, no code change needed — admin
// just adds its slot to the FALLBACK list in /admin/settings.
export async function getGeminiMainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("gemini_main_count"),
    getSetting<{ slots: SlotProvider[] }>("gemini_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_GEMINI_MAIN);
}

export async function getGeminiFallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("gemini_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("gemini_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_GEMINI_FALLBACK);
}

// Gemini Omni Flash 1.1 cascade — its own APIPod (p6) pool, separate from the
// Crun-based GeminiOmni pool above so admin rotates them independently.
export async function getGeminiFlashMainSlots(): Promise<SlotProvider[]> {
  // Keys use the hyphenated asset name ("gemini-flash") so they match the
  // admin cascade save path (`${asset}_main_count`) and the round-robin
  // counters ("gemini-flash_rotation_counter").
  const [count, raw] = await Promise.all([
    getSlotCount("gemini-flash_main_count"),
    getSetting<{ slots: SlotProvider[] }>("gemini-flash_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_GEMINI_FLASH_MAIN);
}

export async function getGeminiFlashFallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("gemini-flash_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("gemini-flash_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_GEMINI_FLASH_FALLBACK);
}

// Seedance 2.0 cascade — its own pool so admin can rotate Seedance slots
// independently of the Cinema tab (split out 2026-07-15). VIDEO_ALLOWED, so
// any video-capable slot can be picked; p6/p1/p2 all resolve a Seedance model.
export async function getSeedanceMainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("seedance_main_count"),
    getSetting<{ slots: SlotProvider[] }>("seedance_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_SEEDANCE_MAIN);
}

export async function getSeedanceFallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("seedance_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("seedance_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_SEEDANCE_FALLBACK);
}

// HappyWan cascade — its own pool (happywan_main_slots / happywan_fallback_slots), same shape as the others.
export async function getHappyWanMainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("happywan_main_count"),
    getSetting<{ slots: SlotProvider[] }>("happywan_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_HAPPYWAN_MAIN);
}

export async function getHappyWanFallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("happywan_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("happywan_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_HAPPYWAN_FALLBACK);
}

// Muse 2 cascade — its own pool (muse2_main_slots / muse2_fallback_slots).
export async function getMuse2MainSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("muse2_main_count"),
    getSetting<{ slots: SlotProvider[] }>("muse2_main_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_MUSE2_MAIN);
}

export async function getMuse2FallbackSlots(): Promise<SlotProvider[]> {
  const [count, raw] = await Promise.all([
    getSlotCount("muse2_fallback_count"),
    getSetting<{ slots: SlotProvider[] }>("muse2_fallback_slots"),
  ]);
  return sanitizeSlotList(raw?.slots, count, VIDEO_ALLOWED, DEFAULT_MUSE2_FALLBACK);
}

export type CascadeAsset = "video" | "image" | "grok" | "cinema" | "sora2" | "gemini" | "gemini-flash" | "seedance" | "happywan" | "muse2";

// Atomic round-robin counter for either MAIN or FALLBACK slot list.
// Two separate counters per asset so main/fallback rotation are
// independent. Skips "none" entries — counter only advances across
// enabled slots so distribution stays even regardless of how many
// are disabled.
async function nextRoundRobinIndex(
  asset: CascadeAsset,
  kind: "main" | "fallback",
  slots: SlotProvider[]
): Promise<number> {
  const validIdxs = slots
    .map((s, i) => (s === "none" ? -1 : i))
    .filter((i) => i >= 0);
  if (validIdxs.length === 0) return 0;

  const admin = createAdminClient();
  const counterKey =
    kind === "main"
      ? `${asset}_rotation_counter`
      : `${asset}_fallback_counter`;
  let counter = 0;

  try {
    const { data: row } = await admin
      .from("app_settings")
      .select("value")
      .eq("key", counterKey)
      .maybeSingle();
    const currentCount = Number((row?.value as any)?.count) || 0;
    const newCount = currentCount + 1;
    await admin
      .from("app_settings")
      .upsert(
        {
          key: counterKey,
          value: { count: newCount },
          description: `Round-robin counter for ${asset} ${kind} slots.`,
          category: "internal",
        },
        { onConflict: "key" }
      );
    counter = newCount - 1;
  } catch (e: any) {
    console.warn(`[cascade-rotation] nextRoundRobinIndex(${kind}) exception: ${e?.message}`);
    return validIdxs[0];
  }

  return validIdxs[counter % validIdxs.length];
}

export async function nextMainStartIndex(
  asset: CascadeAsset,
  mainSlots: SlotProvider[]
): Promise<number> {
  return nextRoundRobinIndex(asset, "main", mainSlots);
}

export async function nextFallbackStartIndex(
  asset: CascadeAsset,
  fallbackSlots: SlotProvider[]
): Promise<number> {
  return nextRoundRobinIndex(asset, "fallback", fallbackSlots);
}

// Build the full walk order for a task:
//   1. Mains starting at startIdx, wrapping cyclically through ALL mains
//   2. Then fallbacks in order 0..M-1
//   3. "none" entries skipped throughout
//
// No retry-on-start tail — with up to 20 entries the user gets plenty
// of attempts already.
export function walkOrder(
  mainSlots: SlotProvider[],
  fallbackSlots: SlotProvider[],
  startIdx: number
): SlotProvider[] {
  const walk: SlotProvider[] = [];
  const N = mainSlots.length;
  const start = N > 0 ? ((startIdx % N) + N) % N : 0;
  for (let i = 0; i < N; i++) {
    const slot = mainSlots[(start + i) % N];
    if (slot !== "none") walk.push(slot);
  }
  for (const slot of fallbackSlots) {
    if (slot !== "none") walk.push(slot);
  }
  return walk;
}

// Map a slot back to the "real" provider id stamped on history.metadata.provider
// so settle.ts knows which client to poll with. p2-a and p2-b both poll
// via p2GetStatus (same endpoint, just different API keys at submit time).
// "none" should never reach here (filtered earlier) but fall back to p2
// just in case.
export function slotToProvider(slot: SlotProvider): "p1" | "p2" | "p4" | "p5" | "p6" | "p7" | "p10" {
  if (slot === "p2-a" || slot === "p2-b") return "p2";
  if (slot.startsWith("p6-")) return "p6";
  if (slot === "p7") return "p7";
  if (slot === "p10") return "p10";
  if (slot === "none") return "p2";
  return slot as "p1" | "p4" | "p5";
}

// ─────────────────────────────────────────────────────────────────
// Legacy wrappers — old callers (3-slot CascadeSlots tuple) keep
// working by collapsing the new main+fallback lists into a 3-tuple
// for type compatibility. video-cascade.ts + image-cascade.ts use
// the new helpers directly so these are admin-UI-only shims.
// ─────────────────────────────────────────────────────────────────
export type CascadeSlots = [SlotProvider, SlotProvider, SlotProvider];
