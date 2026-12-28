// Resolve a single pending history row against P2 — used by both the
// browser-driven /api/generate/status route AND the Vercel Cron worker
// (/api/worker/poll-pending). Idempotent: only flips on the
// pending → done|failed transition, deduct fires once.
//
// Side-effect on success: also auto-saves the prompt to saved_prompts so the
// user's library builds up with every generation. Idempotent — only inserts
// once per history_id (history_id has FK so duplicate inserts are caught by
// the dedupe check).

import { createAdminClient } from "@/lib/supabase/admin";
import { p2GetStatus, p2CreateTask } from "@/lib/p2";
import { getP2Config } from "@/lib/settings";
import { deduct, priceFor, reserveCredit, refundReserved, reasonForRow, type PriceModelHint } from "@/lib/deduct";
import { onSegmentSettled } from "@/lib/segment-chain";
import { generateUgcPostMeta } from "@/lib/ugc-post-meta";
import { uploadFromUrlToContent, buildKey, type StorageType } from "@/lib/b2";
import { falExtractFrame } from "@/lib/fal";
import { generateImageWithCascade } from "@/lib/image-cascade";
import { generateVideoWithCascade } from "@/lib/video-cascade";
import {
  getVideoFallbackSlots,
  getGrokFallbackSlots,
  getCinemaFallbackSlots,
  getSora2FallbackSlots,
  getImageFallbackSlots,
  getSeedanceFallbackSlots,
  getGeminiFallbackSlots,
  getGeminiFlashFallbackSlots,
  getHappyWanFallbackSlots,
  getMuse2FallbackSlots,
  type CascadeAsset,
} from "@/lib/cascade-rotation";
import { isInternalError } from "@/lib/retry-eligibility";
import { recoverFlaggedImage } from "@/lib/flagged-image";

// Map a model string (from history.metadata.model) to a per-model rate
// hint. Used at settle time so the live admin rate (rate_<model>) is
// applied even if the row was inserted before the rate was changed.
// Returns undefined when we can't recognise the model — caller falls
// back to the row's stored cost in that case.
function inferModelHint(model?: string | null): PriceModelHint | undefined {
  const m = String(model || "").toLowerCase();
  if (!m) return undefined;
  if (m.includes("sora")) return "sora2";
  if (m.includes("happywan")) return "happywan";
  // Muse 2 (per second) BEFORE the Goyang "muse" match below (Goyang's muse-video is flat per video)
  if (m.includes("muse-video-2") || m.includes("muse2")) return "muse2";
  if (m.includes("seedance")) return "seedance";
  if (m.includes("grok")) return "grok";
  // Gemini check ordered before veo because the model id is
  // "google/gemini-omni" — substring matches neither "sora" nor "grok"
  // but we want to claim it BEFORE the broader "veo" includes pattern
  // in case a future google/veo3-1 string contains a substring overlap.
  // Flash checked BEFORE plain gemini-omni (its id also contains "gemini-omni").
  if (m.includes("gemini-omni-flash") || m.includes("gemini-flash")) return "gemini-flash";
  if (m.includes("gemini-omni")) return "gemini";
  // Goyang runs on Veo 3.1 Lite but has its own flat price — claimed BEFORE the broader "veo" match.
  if (m.includes("veo3.1-lite") || m.includes("muse") || m.includes("goyang")) return "goyang";
  if (m.includes("veo")) return "veo";
  if (m.includes("nano-banana") || m.includes("banana")) return "banana_pro";
  if (m.includes("gpt-image")) return "gpt_image";
  return undefined;
}

// ── B2 auto-upload helpers ────────────────────────────────────────────
// Every successful generation gets rehosted to our peninglab-content B2
// bucket so the file lives on infrastructure we control (consistent CDN,
// 30-day lifecycle via B2 rule, immutable cache headers baked into the
// bucket config). Replaces output_url with the S3-style B2 URL on
// success — keeps the provider URL on failure so the row is never broken.

function storageTypeForHistory(hist: HistoryRow): StorageType | null {
  // Match the layout in lib/b2.ts → buildKey: users/{userId}/{type}/{id}.{ext}
  if (hist.type === "image") return "image";
  if (hist.type === "fairytale-scene") return "fairytale-scene";
  if (hist.type === "fairytale") return "fairytale";
  if (hist.tab === "video" || hist.type === "video") return "ugc";
  if (hist.tab === "auto" || hist.type === "auto-content") return "auto";
  // 'original-video' rows share the cinema B2 storage prefix — same
  // type=video output, just routed from a different tab. Keeps the B2
  // bucket layout consistent and avoids needing a new StorageType.
  if (hist.tab === "cinema" || hist.tab === "original-video") return "cinema";
  if (hist.tab === "seedance") return "seedance";
  if (hist.tab === "clone" || hist.type === "clone") return "clone";
  return null;
}

function extFromUrl(url: string, fallback: string): string {
  const path = url.split("?")[0];
  const m = path.match(/\.([a-zA-Z0-9]{2,5})$/);
  return m ? m[1].toLowerCase() : fallback;
}

function contentTypeFor(ext: string): string {
  const e = ext.toLowerCase();
  if (e === "png") return "image/png";
  if (e === "jpg" || e === "jpeg") return "image/jpeg";
  if (e === "webp") return "image/webp";
  if (e === "mp4") return "video/mp4";
  if (e === "webm") return "video/webm";
  if (e === "mov") return "video/quicktime";
  return "application/octet-stream";
}

async function rehostOutputToB2(
  admin: ReturnType<typeof createAdminClient>,
  hist: HistoryRow,
  providerUrl: string
): Promise<void> {
  try {
    const sType = storageTypeForHistory(hist);
    if (!sType) return; // unknown row type → leave provider URL alone

    const isImage = sType === "image" || sType === "fairytale-scene";
    const fallbackExt = isImage ? "png" : "mp4";
    const ext = extFromUrl(providerUrl, fallbackExt);
    const key = buildKey({
      userId: hist.user_id,
      type: sType,
      historyId: hist.id,
      ext,
    });
    // Uses the SEPARATE B2_CONTENT_* credentials (scoped to peninglab-
    // content bucket). Returns the public S3 URL the bucket serves with
    // `cache-control: public, max-age=2592000, immutable` baked in.
    const { publicUrl: b2Url } = await uploadFromUrlToContent({
      url: providerUrl,
      key,
      contentType: contentTypeFor(ext),
    });

    await admin
      .from("history")
      .update({
        output_url: b2Url,
        thumbnail_url: hist.type === "video" || hist.type === "auto-content" ? b2Url : null,
      })
      .eq("id", hist.id);

    // After the video lands on B2, kick off a fire-and-forget poster
    // generation. Extracts the first frame via fal.ai, rehosts the JPG
    // onto our B2 bucket, then stamps the URL on metadata.poster_url.
    // The extension's View Videos grid + dashboard's history cards
    // both read this — one source of truth, served from B2 CDN cache
    // forever. Runs in background so settle() returns immediately;
    // the row's poster_url just appears ~5-10s later on next fetch.
    if (!isImage && hist.type !== "fairytale") {
      generatePosterAsync(admin, hist, b2Url).catch((e) => {
        console.warn(
          `[settle] poster gen failed for ${hist.id}:`,
          e?.message || e
        );
      });
    }
  } catch (e: any) {
    console.warn(
      `[settle] B2 rehost failed for ${hist.id} (${hist.type}):`,
      e?.message || e
    );
    // Don't throw — the provider URL is still in DB, file will play
    // for as long as the provider keeps it (~7 days for Crun).
  }
}

// Background poster generation. Extracts first frame from a freshly-
// settled video, rehosts the JPG to B2, and stamps the URL on
// metadata.poster_url. Both the extension's auto-post grid AND the
// dashboard's history cards read this field — so generating once gives
// us a permanent, CDN-served thumbnail for every consumer.
//
// Fire-and-forget — caller doesn't await. If extraction fails, the
// row just doesn't get a poster_url and the consumers fall back to
// their own first-frame video-element rendering. Worst case is a
// missing thumb, never a broken settle.
async function generatePosterAsync(
  admin: ReturnType<typeof createAdminClient>,
  hist: HistoryRow,
  videoB2Url: string
): Promise<void> {
  // Extract first frame via fal.ai. Synchronous endpoint (~3s).
  const frame = await falExtractFrame(videoB2Url, "first", hist.duration || 8);
  if (!frame.ok || !frame.url) {
    console.warn(
      `[settle] poster extract failed for ${hist.id}: ${frame.error || "unknown"}`
    );
    return;
  }

  // Rehost the fal JPG onto our B2 so it's served from peninglab-
  // content with the same cache-control as the video. Key uses a
  // -poster suffix so we don't clash with the video object.
  const sType = storageTypeForHistory(hist);
  if (!sType) return;
  const videoKey = buildKey({
    userId: hist.user_id,
    type: sType,
    historyId: hist.id,
    ext: "mp4",
  });
  const posterKey = videoKey.replace(/\.mp4$/i, "-poster.jpg");

  try {
    const { publicUrl: posterB2Url } = await uploadFromUrlToContent({
      url: frame.url,
      key: posterKey,
      contentType: "image/jpeg",
    });

    // Merge into existing metadata (don't clobber other fields).
    const { data: row } = await admin
      .from("history")
      .select("metadata")
      .eq("id", hist.id)
      .maybeSingle();
    const existingMeta = (row?.metadata as Record<string, any>) || {};
    await admin
      .from("history")
      .update({
        metadata: { ...existingMeta, poster_url: posterB2Url },
      })
      .eq("id", hist.id);
  } catch (e: any) {
    console.warn(
      `[settle] poster rehost failed for ${hist.id}:`,
      e?.message || e
    );
  }
}

export type HistoryRow = {
  id: string;
  user_id: string;
  type: string;
  tab?: string | null;
  status: string;
  task_id: string | null;
  duration?: number | null;
  cost?: number | string | null;
  // The fields below aren't always selected at every call site, but settle
  // reads the whole row when it can — these are best-effort for auto-save.
  prompt?: string | null;
  reference_url?: string | null;
  project_id?: string | null;
  metadata?: any;
  // Read for the stale-recovery branch — settle uses this to decide
  // whether a "failed" row was genuinely failed or just stale-cleaned.
  error_message?: string | null;
  // 16s + Extend chain fields (read by onSegmentSettled hook)
  segment_index?: number | null;
  parent_history_id?: string | null;
  frame_anchor?: string | null;
  output_url?: string | null;
  merged_url?: string | null;
};

// Map a history.tab value to the saved_prompts.bucket enum.
function bucketForTab(tab: string | null | undefined): string {
  switch (tab) {
    case "video":
    case "ugc":
      return "ugc";
    case "cinema":
    case "original-video":
      return "cinema";
    case "image":
      return "image";
    case "auto":
      return "auto";
    case "clone":
      return "ugc"; // clone outputs are UGC-style, library it under UGC
    default:
      return "ugc";
  }
}

// Insert into saved_prompts after a successful generation. Best-effort —
// failures here never break the settle path. Dedupes on history_id so the
// poll-worker hitting the same row twice can't create duplicates.
async function autoSavePrompt(
  admin: ReturnType<typeof createAdminClient>,
  hist: HistoryRow & { prompt?: string | null; reference_url?: string | null; project_id?: string | null; metadata?: any }
): Promise<void> {
  try {
    if (!hist.prompt || !hist.prompt.trim()) return;

    // Dedupe — if a row already exists for this history_id, skip
    const { data: existing } = await admin
      .from("saved_prompts")
      .select("id")
      .eq("history_id", hist.id)
      .maybeSingle();
    if (existing) return;

    const meta = hist.metadata || {};
    await admin.from("saved_prompts").insert({
      user_id: hist.user_id,
      project_id: hist.project_id || null,
      history_id: hist.id,
      prompt_text: hist.prompt,
      bucket: bucketForTab(hist.tab),
      model: meta.model || null,
      reference_url: hist.reference_url || null,
      duration: hist.duration ?? null,
      aspect_ratio: meta.aspectRatio || meta.aspect_ratio || null,
      cost: Number(hist.cost || 0),
      outcome: "success",
      source: "auto",
    });
  } catch {
    // Library is a nice-to-have; don't break the settle path on any error.
  }
}

// Errors we treat as transient provider hiccups — auto-retry up to MAX_AUTO_RETRIES
// before letting the row stay failed. The user-visible "Internal Error, Please
// try again later." string from RunningHub/Crun has been the dominant case
// blocking Auto Content batches; rate-limit / 5xx wording covered too.
// Auto-retry / cascade-fallback ONLY fires on internal-server-class
// errors per user direction. Rate-limits, timeouts, content moderation,
// or anything that isn't a clear "upstream broke" signal stays failed
// on first attempt — user can manually retry via the icon.
//
// Matches:
//   • "internal server error" / "Internal Server Error" (HTTP 500-class)
//   • bare "INTERNAL" (Crun's terse error code)
//   • "Service internal exception" (APIMart's phrasing)
//   • bare HTTP 500 / 502 / 503 / 504
const TRANSIENT_ERROR_PATTERNS = [
  /internal server/i,
  /\binternal\b/i,
  /\b50[0234]\b/,
];

// "The Google model was unable to generate audio for this request." —
// Veo's audio-gen failure. Distinct retry path: the dialog text in the
// prompt has TTS-hostile content (template leaks like "CTA LINE HERE:",
// em-dashes inside quoted dialog, alphanumeric units like "1.3KG",
// abbreviations like "COD"). Plain re-fire fails the same way; we
// sanitise the prompt FIRST then retry.
const AUDIO_GEN_FAIL_PATTERNS = [
  /unable to generate audio/i,
  /audio generation failed/i,
  /audio synthesis failed/i,
];

// Floor / ceiling for the dynamic auto-retry cap. The cap itself comes
// from the count of admin-configured fallback slots in the row's
// cascade pool (video/grok/cinema/image). Per user direction: when a
// task errors, immediately fire the next fallback retry; if that errors,
// fire the next one; until all fallback slots have been visited. This
// replaces the old hardcoded "3" with admin-driven configuration.
const MIN_AUTO_RETRIES = 1;
const MAX_AUTO_RETRIES_CEILING = 10;

// Compute the dynamic retry cap from the admin-configured fallback slots
// for the row's cascade pool. Cached per cascade asset so we don't hit
// Supabase 4× per row in a hot loop.
const _capCache = new Map<CascadeAsset | "image", number>();
async function getDynamicRetryCap(
  asset: CascadeAsset | "image"
): Promise<number> {
  if (_capCache.has(asset)) return _capCache.get(asset)!;
  let slots;
  if (asset === "image") slots = await getImageFallbackSlots();
  else if (asset === "grok") slots = await getGrokFallbackSlots();
  else if (asset === "cinema") slots = await getCinemaFallbackSlots();
  else if (asset === "sora2") slots = await getSora2FallbackSlots();
  else if (asset === "seedance") slots = await getSeedanceFallbackSlots();
  // gemini had no branch and silently fell through to the video pool, so its
  // retry cap was computed from the wrong slot list. Fixed 2026-07-15.
  else if (asset === "gemini") slots = await getGeminiFallbackSlots();
  else if (asset === "gemini-flash") slots = await getGeminiFlashFallbackSlots();
  else if (asset === "happywan") slots = await getHappyWanFallbackSlots();
  else if (asset === "muse2") slots = await getMuse2FallbackSlots();
  else slots = await getVideoFallbackSlots();
  const count = slots.filter((s) => s !== "none").length;
  const cap = Math.max(
    MIN_AUTO_RETRIES,
    Math.min(MAX_AUTO_RETRIES_CEILING, count)
  );
  _capCache.set(asset, cap);
  return cap;
}

function isTransientError(err: string | null | undefined): boolean {
  if (!err) return false;
  return TRANSIENT_ERROR_PATTERNS.some((re) => re.test(err));
}

function isAudioGenFailure(err: string | null | undefined): boolean {
  if (!err) return false;
  return AUDIO_GEN_FAIL_PATTERNS.some((re) => re.test(err));
}

// Sanitise a Veo prompt that previously failed audio-gen. Targets the
// known-hostile patterns we've seen in production:
//
//   1. Template-leak text — "CTA LINE HERE:" placeholder that wasn't
//      replaced. Veo tries to speak the meta-instruction.
//   2. Structured timestamp markers in dialog — "0–2s:" / "2–6s:" /
//      "6–8s:" with em-dashes. Veo's TTS chokes on the punctuation.
//   3. Em-dashes inside quoted dialog — same root cause as #2.
//   4. Number+unit abbreviations — "1.3KG", "COD", "RM 47" without
//      spaces or with awkward casing.
//
// Sanitiser is purely additive to existing retry logic: if it finds any
// of these patterns it strips them. If the prompt was already clean,
// the sanitiser is a no-op and we still re-fire (Veo audio-gen is
// occasionally flaky for non-prompt reasons).
function sanitiseForAudioRetry(prompt: string): string {
  let p = prompt;
  // 1. Template leaks
  p = p.replace(/\bCTA LINE HERE:\s*/gi, "");
  p = p.replace(/\b\[?DIALOG (PLACEHOLDER|HERE)\]?:\s*/gi, "");
  // 2. Strip "0-2s:" / "2-6s:" / "6-8s:" timestamp markers (any dash type)
  //    inside the dialog. Replace with a space so the surrounding lines
  //    flow naturally.
  p = p.replace(/\b\d+\s*[-–—]\s*\d+\s*s\s*:\s*/gi, " ");
  // 3. Replace em-dash and en-dash inside quoted dialog with commas. We
  //    only target dashes that sit between two letters (likely inside
  //    speech), not the "—" used to separate prompt sections.
  p = p.replace(/(["'])([^"']{0,400}?)\1/g, (_m, q, body) =>
    q + body.replace(/\s*[—–]\s*/g, ", ") + q
  );
  // 4. Number+unit abbreviations — expand the most common ones so TTS
  //    has something pronounceable. "1.3KG" → "1.3 kilogram",
  //    "COD" → "cash on delivery", "RM 47" stays but loses tight kerning.
  p = p.replace(/(\d+(?:\.\d+)?)\s*(KG|kg)\b/g, "$1 kilogram");
  p = p.replace(/(\d+(?:\.\d+)?)\s*(ML|ml)\b/g, "$1 mililiter");
  p = p.replace(/\bCOD\b/g, "cash on delivery");
  p = p.replace(/\bDM\b/g, "direct message");
  // Trim any double-spaces the substitutions created
  p = p.replace(/[ \t]{2,}/g, " ").replace(/\n[ \t]+/g, "\n");
  return p;
}

// Re-fire the same row's task against the dispatcher when the previous attempt
// failed with a transient error. Same semantics as /api/history/retry but
// invoked automatically. Returns true if a retry was successfully kicked off
// (row is now back in pending), false otherwise.
async function tryAutoRetry(
  admin: ReturnType<typeof createAdminClient>,
  hist: HistoryRow,
  errMsg: string
): Promise<boolean> {
  const meta = (hist.metadata || {}) as Record<string, any>;
  const retryCount = Number(meta.retry_count || 0);
  if (!hist.prompt) return false;

  // Goyang (Original Video → 🎐 Goyang): re-fire Veo 3.1 Lite from the SAME start frame — never the generic video
  // cascade (its model / pool don't apply). 3 attempts in all, like every other ToAPIs row. Free until it succeeds.
  if (meta.modelChoice === "goyang") {
    if (retryCount >= 2 || !meta.start_frame_url) return false;
    const { data: claimed } = await admin
      .from("history")
      .update({ status: "pending", task_id: null, error_message: null, metadata: { ...meta, retry_count: retryCount + 1, last_retry_error: errMsg.slice(0, 300), retried_at: new Date().toISOString() } })
      .eq("id", hist.id)
      .eq("status", "failed") // settle marks the row failed before calling here — atomic gate like the generic path
      .select("id");
    if (!claimed?.length) return false;
    const { fireGoyangVideo } = await import("@/lib/goyang");
    // A failed Muse task (product route) retries on Veo 3.1 Lite from the same start frame — the sturdier model.
    const r = await fireGoyangVideo(hist.id, { forceVeo: /muse/i.test(String(meta.model || "")) || retryCount >= 1 });
    if (!r.ok) {
      await admin.from("history").update({ status: "failed", error_message: r.error || errMsg }).eq("id", hist.id);
      return false;
    }
    return true;
  }

  // Determine the row's cascade asset so we can read the right fallback
  // pool to compute the per-row retry cap. Same detection rules used by
  // the cron worker (auto-resubmit) — kept in sync so both paths use
  // the same cap for any given row.
  const rowModel = String(meta.model || "");
  const isImageRowForCap =
    hist.tab === "image" ||
    hist.type === "image" ||
    hist.type === "fairytale-scene";
  let cascadeAsset: CascadeAsset | "image";
  if (isImageRowForCap) cascadeAsset = "image";
  else if (hist.tab === "sora2") cascadeAsset = "sora2";
  else if (
    meta.modelChoice === "sora2" ||
    /sora/i.test(rowModel)
  ) {
    // Auto Content Sora 2 rows (tab='auto', metadata.modelChoice='sora2')
    // also route through the sora2 cascade.
    cascadeAsset = "sora2";
  }
  else if (
    meta.modelChoice === "gemini-flash" ||
    /gemini-omni-flash|gemini-flash/i.test(rowModel)
  ) {
    // Gemini Omni Flash 1.1 → its own APIPod (p6) pool. Checked BEFORE the
    // plain gemini branch (the flash model id also matches /gemini-omni/).
    cascadeAsset = "gemini-flash";
  }
  else if (
    meta.modelChoice === "gemini" ||
    /gemini-omni/i.test(rowModel)
  ) {
    // GeminiOmni rows route through the dedicated gemini cascade pool
    // so auto-resubmit walks the same Crun-backed slots, not the generic
    // video pool which may include p6 keys that don't accept this model.
    cascadeAsset = "gemini";
  }
  else if (meta.modelChoice === "happywan" || /happywan/i.test(rowModel)) {
    // HappyWan (Original Video, ToAPIs) → its own pool.
    cascadeAsset = "happywan";
  }
  else if (meta.modelChoice === "muse2" || /muse-video-2/i.test(rowModel)) {
    // Muse 2 (Original Video, ToAPIs) → its own pool.
    cascadeAsset = "muse2";
  }
  else if (hist.tab === "seedance") cascadeAsset = "seedance";
  else if (
    meta.modelChoice === "seedance" ||
    /seedance/i.test(rowModel)
  ) {
    // Original Video tab Seedance rows have tab='original-video', not
    // tab='seedance', so match on model/modelChoice too. Both land on the
    // dedicated seedance pool (split out of `cinema` 2026-07-15).
    cascadeAsset = "seedance";
  }
  else if (meta.modelChoice === "grok" || /grok/i.test(rowModel)) {
    // Grok by modelChoice/model REGARDLESS of tab. Dialog UGC grok rows are
    // tab="video" (see /api/generate/video), so the old tab gate
    // (cinema/original-video only) sent them to the Veo 'video' pool on
    // event-driven retry → wrong params + never reached the grok p2 fallback.
    // Matches the manual-retry route + auto-resubmit cron. Fixed 2026-06-19.
    cascadeAsset = "grok";
  } else {
    cascadeAsset = "video";
  }
  const dynamicCap = await getDynamicRetryCap(cascadeAsset);
  if (retryCount >= dynamicCap) return false;

  // RESERVE-AT-FIRE (the credit lock) — a fallback retry that succeeds is paid
  // by the reserve held here, NOT a settle deduct. Atomically HOLD the row's
  // cost before firing; if the client can't afford it, mark the row (top up to
  // resume) and don't fire. The caller (settle failure branch) has already
  // refunded + cleared any reserve from the just-failed attempt, so we reserve
  // fresh here (per-attempt lifecycle). Mirrors the cron + manual route. No-op
  // when cost is unknown (0).
  const retryCost = Number(hist.cost || 0);
  const priorReserved = Number(meta.credit_reserved || 0);
  let reservedNow = 0;
  if (priorReserved <= 0 && retryCost > 0) {
    const reserved = await reserveCredit(hist.user_id, reasonForRow(hist), retryCost, hist.id);
    if (!reserved) {
      await admin
        .from("history")
        .update({
          error_message: "Baki kredit tak cukup untuk jana semula video ni. Top up untuk sambung.",
          metadata: { ...meta, credit_reserved: undefined, blocked_insufficient_credit: true, blocked_credit_at: new Date().toISOString() },
        })
        .eq("id", hist.id)
        .eq("status", "failed");
      return false;
    }
    reservedNow = retryCost;
  }
  // Amount now held against this row; settle resolves it (skip-deduct on
  // success, refund on failure). Stamped into every metadata write below.
  const heldReserve = reservedNow || priorReserved;

  // ATOMIC CLAIM — flip status from "failed" → "pending" before firing
  // the cascade. Guarantees only ONE retry path (event-driven settle,
  // cron worker, admin click) can fire for this row at a time. If two
  // callers race here, only the first succeeds — the update's
  // .eq("status", "failed") filter makes the second one's update match
  // zero rows. Without this lock the same failed row could be retried
  // 2-3 times in parallel = duplicate provider charges.
  const { data: claimed, error: claimErr } = await admin
    .from("history")
    .update({
      status: "pending",
      error_message: null,
      metadata: {
        ...meta,
        // Carry the held reserve so settle resolves it (skip-deduct on
        // success / refund on failure).
        credit_reserved: heldReserve > 0 ? heldReserve : undefined,
        // Stamp who claimed (audit trail). Real metadata update happens
        // at the bottom once the cascade returns.
        last_retry_kind: "settle-claim",
        last_retry_claimed_at: new Date().toISOString(),
      },
    })
    .eq("id", hist.id)
    .eq("status", "failed") // ← atomic gate
    .select("id");
  if (claimErr || !claimed || claimed.length === 0) {
    // Race lost — another retry path (cron tick OR admin click OR a
    // parallel webhook callback) already claimed this row. Bail out
    // silently; the row will be processed by whoever won.
    console.log(
      `[settle/auto-retry] row ${hist.id} race lost — another retry path already claimed it, skipping to prevent duplicate charge`
    );
    return false;
  }

  const refImage = hist.reference_url || "";
  // BUG FIX: previously this branch only passed `refImage` (the first
  // attachment) which dropped the 2nd/3rd product/avatar refs for
  // multi-attachment auto-content + UGC rows. Now reads the full
  // `meta.image_urls` array the wizard stamped on submit, falling back
  // to refImage only for legacy rows that predate the array stamp.
  // Cron worker + manual retry route already do this correctly; this
  // sync brings event-driven retry in line.
  let allImageUrls: string[] =
    Array.isArray(meta.image_urls) && meta.image_urls.length > 0
      ? meta.image_urls.filter((u: any) => typeof u === "string" && u.trim())
      : refImage
        ? [refImage]
        : [];
  // Content-policy recovery: if the failure was APIPod blocking a specific
  // reference image ("image reference N blocked: previously flagged by
  // content policy"), drop THAT image so this auto-retry re-fires without
  // it — slot rotation can't recover a per-image md5 flag. meta.image_urls
  // is updated so both metadata writes below (which spread ...meta) persist
  // the reduced set for subsequent retries.
  const flaggedFix = await recoverFlaggedImage({
    errMsg,
    imageUrls: allImageUrls,
    meta,
    userId: hist.user_id,
    historyId: hist.id,
  });
  if (flaggedFix) {
    allImageUrls = flaggedFix.urls;
    console.log(
      `[settle/auto-retry] row ${hist.id}: ${flaggedFix.action} flagged image reference ${flaggedFix.index + 1} → ${flaggedFix.detail}`
    );
  }
  // GeminiOmni Video Reference source — carry it so event-driven retry
  // re-runs the video→video with the same reference + all attachments.
  const refVideoUrl = String(meta.videoRef || "").trim();
  const aspectRatio = String(meta.aspectRatio || meta.aspect_ratio || "9:16");
  // Preserve the ORIGINAL duration on event-driven retry/fallback (Veo
  // 8/16, Grok 1-15s, Sora 8/12). Old `=== 16 ? "16" : "8"` downgraded a
  // 15s Grok job to 8s when it auto-retried.
  const durationMode: string = String(hist.duration || 8);
  const imageMode: "frame" | "ingredient" | "text" =
    meta.imageMode === "frame" || meta.imageMode === "ingredient"
      ? meta.imageMode
      : refImage
        ? "ingredient"
        : "text";

  let model = String(meta.model || "");
  if (!model) {
    const cfg = await getP2Config();
    if (hist.tab === "image" || hist.type === "image") {
      model = String(meta.image_model || cfg.imageDefault || "google/nano-banana-pro");
    } else if (hist.tab === "cinema" || hist.tab === "original-video") {
      // Both cinema (Viral) and original-video tabs share the same
      // 4-provider routing. Disambiguate by modelChoice when present:
      //   • sora2  → "sora2" (p6.ts maps to sora-2-vip)
      //   • veo    → cfg.videoR2V / cfg.videoT2V
      //   • gemini → "google/gemini-omni" (Crun via p2)
      //   • grok or unset → cfg.grokI2V / cfg.grokT2V
      if (meta.modelChoice === "sora2" || /sora/i.test(model)) {
        model = "sora2";
      } else if (meta.modelChoice === "veo") {
        model = refImage ? cfg.videoR2V : cfg.videoT2V;
      } else if (meta.modelChoice === "gemini-flash") {
        model = "gemini-omni-flash-1.1";
      } else if (meta.modelChoice === "gemini") {
        model = "google/gemini-omni";
      } else if (meta.modelChoice === "seedance") {
        // Seedance — bare "seedance" keyword; p10 maps it to Seedance 2.5 Flash, p2/p6 to their own variant.
        model = "seedance";
      } else if (meta.modelChoice === "happywan") {
        model = "happywan";
      } else if (meta.modelChoice === "muse2") {
        model = "muse2";
      } else {
        model = refImage ? cfg.grokI2V : cfg.grokT2V;
      }
    } else {
      model = refImage ? cfg.videoR2V : cfg.videoT2V;
    }
  }

  // For audio-gen failures, run the prompt through the sanitiser so we
  // strip the patterns Veo's TTS chokes on (template leaks, em-dashes
  // in dialog, alphanumeric units). For transient errors, prompt is
  // unchanged — the failure was provider-side, not prompt-side.
  const audioFail = isAudioGenFailure(errMsg);
  const retryPrompt = audioFail
    ? sanitiseForAudioRetry(hist.prompt)
    : hist.prompt;

  // Route to the right cascade based on row type:
  //   • image / fairytale-scene → image cascade (p2 ↔ p4 bidirectional)
  //   • seedance               → seedance cascade pool (own main/fallback,
  //                              split out of `cinema` 2026-07-15). Was a
  //                              hardcoded single p1 call, which meant a
  //                              failed Seedance row could only ever retry
  //                              on p1 and never used the admin fallback.
  //   • everything else (Veo + Grok across UGC / Auto Content / Cinema /
  //     Talking Object / Extend / AI agent) → video cascade (p2-A → p2-B)
  const isImageRow =
    hist.tab === "image" ||
    hist.type === "image" ||
    hist.type === "fairytale-scene";

  let newTaskId: string | null = null;
  let newProvider: "p1" | "p2" | "p3" | "p4" | "p5" | "p6" | "p7" | "p10" = "p2";
  let newSlot: string | undefined = undefined;
  let newKeyIndex: number | undefined = undefined;
  let newModel: string = model;
  let fallbackUsed = false;
  let tierLog: any = undefined;

  if (isImageRow) {
    const primaryProvider: "p2" | "p3" | "p4" =
      meta.primary_provider === "p4" || meta.provider === "p4"
        ? "p4"
        : meta.primary_provider === "p3" || meta.provider === "p3"
          ? "p3"
          : "p2";
    const r = await generateImageWithCascade({
      primaryProvider,
      primaryModel: model.replace(/^google\//, "").replace(/^openai\//, ""),
      primaryModelP2: model,
      prompt: retryPrompt,
      aspectRatio,
      // Pass ALL attachments, not just refImage. Multi-ref image gen
      // (banana with 2-3 product photos) needs every URL or the
      // retry drops the extras.
      imageUrls: allImageUrls.length > 0 ? allImageUrls : undefined,
      retry: true,
    });
    tierLog = r.tierLog;
    if (!r.ok) {
      // Cascade exhausted all tiers. No task created → no settle coming, so
      // release the reserve we held for this fire and clear the flag. Revert
      // status to "failed" (was set to "pending" by the atomic claim above) +
      // stamp tier_log so the user can see "tried p2, p1, p3 — all failed"
      // instead of an infinite pending spinner.
      if (heldReserve > 0) await refundReserved(hist.user_id, reasonForRow(hist), heldReserve, hist.id);
      await admin
        .from("history")
        .update({
          status: "failed",
          error_message: r.error.slice(0, 300),
          metadata: {
            ...meta,
            credit_reserved: undefined,
            tier_log: tierLog,
            last_retry_error: r.error.slice(0, 300),
            last_retry_at: new Date().toISOString(),
            retry_count: retryCount + 1,
            auto_resubmit_count: Math.max(
              Number(meta.auto_resubmit_count || 0),
              retryCount + 1
            ),
          },
        })
        .eq("id", hist.id);
      return false;
    }
    newTaskId = r.taskId;
    newProvider = r.actualProvider;
    newSlot = r.actualSlot;
    newKeyIndex = (r as any).keyIndex;
    newModel = r.actualModel;
    fallbackUsed = r.fallbackUsed;
  } else {
    // Video cascade for UGC / Auto / Cinema Veo / Talking Object / Extend.
    // Auto-retry must skip tiers that previously accepted but failed
    // downstream during polling — otherwise we'd just re-fire the same
    // broken tier and waste the retry budget. Read the prior tier_log
    // and bump past the highest ok tier.
    // Find the slot that previously accepted at create-time but failed
    // during polling — push it last in the cascade walk so we don't
    // re-fire the same broken backend. tier_log format: "1:p2-a:model".
    const priorLog: Array<{ tier?: string; ok?: boolean }> = Array.isArray(
      meta.tier_log
    )
      ? meta.tier_log
      : [];
    let skipSlot: any = undefined;
    for (const entry of priorLog) {
      if (!entry?.ok) continue;
      const parts = String(entry.tier || "").split(":");
      if (parts.length >= 2) skipSlot = parts[1];
    }
    if (skipSlot) {
      console.warn(
        `[settle/auto-retry] row ${hist.id}: slot ${skipSlot} previously accepted at create but failed during polling — pushing to end of walk`
      );
    }
    // Pass the row's cascade asset (video/grok/cinema/sora2) so the
    // fallback round-robin uses the same pool family. cascadeAsset is
    // detected at the top of this function; here it's narrowed to
    // non-image values (image rows take the dedicated image branch
    // above and never reach this point).
    const videoAsset: "video" | "grok" | "cinema" | "sora2" | "gemini" | "gemini-flash" | "seedance" | "happywan" | "muse2" =
      cascadeAsset === "image" ? "video" : cascadeAsset;
    const r = await generateVideoWithCascade({
      primaryModel: model,
      userId: hist.user_id,
      prompt: retryPrompt,
      // Pass ALL attachments (multi-ref Veo r2v needs every URL — was
      // silently truncated to 1 image on event-driven retries before).
      imageUrls: allImageUrls,
      refVideoUrl: refVideoUrl || undefined,
      durationMode,
      aspectRatio,
      imageMode,
      skipSlot,
      retry: true,
      asset: videoAsset,
    });
    tierLog = r.tierLog;
    if (!r.ok) {
      // Cascade exhausted all fallback tiers. No task created → no settle
      // coming, so release the reserve we held for this fire and clear the
      // flag. Revert status from "pending" (set by the atomic claim above)
      // back to "failed" so the row shows as failed in the UI — otherwise the
      // user would see a spinner forever. Stamp tier_log + error for diagnostics.
      if (heldReserve > 0) await refundReserved(hist.user_id, reasonForRow(hist), heldReserve, hist.id);
      await admin
        .from("history")
        .update({
          status: "failed",
          error_message: r.error.slice(0, 300),
          metadata: {
            ...meta,
            credit_reserved: undefined,
            tier_log: tierLog,
            last_retry_error: r.error.slice(0, 300),
            last_retry_at: new Date().toISOString(),
            retry_count: retryCount + 1,
            // Sync auto_resubmit_count with retry_count so the cron sees
            // the same exhaustion state event-driven retries reached.
            auto_resubmit_count: Math.max(
              Number(meta.auto_resubmit_count || 0),
              retryCount + 1
            ),
          },
        })
        .eq("id", hist.id);
      return false;
    }
    newTaskId = r.taskId;
    newProvider = r.actualProvider;
    newSlot = r.actualSlot;
    newKeyIndex = (r as any).keyIndex;
    newModel = r.actualModel;
    fallbackUsed = r.fallbackUsed;
  }

  await admin
    .from("history")
    .update({
      status: "pending",
      task_id: newTaskId,
      // If we sanitised the prompt, persist the new version so future
      // recheck / extend operations use the cleaner text.
      ...(audioFail ? { prompt: retryPrompt } : {}),
      error_message: null,
      metadata: {
        ...meta,
        provider: newProvider,
        slot: newSlot,
        ...(typeof newKeyIndex === "number" ? { p6_key_index: newKeyIndex } : { p6_key_index: undefined }),
        model: newModel,
        fallback_used: fallbackUsed,
        tier_log: tierLog,
        // Carry the held reserve into the pending row; settle resolves it.
        credit_reserved: heldReserve > 0 ? heldReserve : undefined,
        retried_at: new Date().toISOString(),
        retry_count: retryCount + 1,
        last_retry_error: errMsg.slice(0, 200),
        last_retry_kind: audioFail ? "auto-audio-fix" : "auto",
      },
    })
    .eq("id", hist.id);
  return true;
}

export type SettleResult =
  // "review" = Motion 2-step flow: the script / captions are ready for the client
  | { state: "settled"; status: "done" | "failed" | "review"; outputUrl?: string; error?: string }
  | { state: "pending"; p2Status: string }
  | { state: "skipped"; reason: string };

export async function settleHistoryRow(hist: HistoryRow): Promise<SettleResult> {
  // Genuine done rows never re-settle — output already produced + credit
  // already deducted.
  if (hist.status === "done") {
    return { state: "skipped", reason: "already settled" };
  }

  // Failed rows are usually genuine failures, but stale-cleanup
  // (poll-pending forces 'failed' after 10 min when neither webhook nor
  // cron landed in time) creates rows that look failed even though the
  // upstream provider may have completed the job. We allow re-settling
  // those: if the original task_id is still present and the row was
  // never marked `done`, give it one more shot — credit deduction is
  // gated on the row not already being `done`, so re-settling can't
  // double-charge.
  if (hist.status === "failed") {
    const isStale = String(hist.error_message || "").startsWith("Stale");
    const hasOutput = !!hist.output_url;
    if (!isStale || hasOutput) {
      return { state: "skipped", reason: "already settled" };
    }
    // Fall through — re-query upstream and recover if it succeeded.
  }

  // Motion rows are rendered by Modal (modal_motion.py), polled via its
  // /check endpoint, and billed by their own reserve → true-up logic. Checked
  // before the task_id guard: a Buat Iklan row has no task_id while its
  // script + voice are still being made.
  if (hist.tab === "motion" || hist.tab === "clipper") {
    const { settleMotionRow } = await import("@/lib/motion");
    return settleMotionRow(hist);
  }
  // CLIPPER analyses (a Modal job + the director): settled into metadata.analysis
  if (hist.tab === "clipper-job") {
    const { settleClipperJob } = await import("@/lib/clipper");
    const r = await settleClipperJob(hist as any);
    return r.state === "settled" ? { state: "settled", status: r.status as any } : { state: "pending", p2Status: "analyse" } as any;
  }

  if (!hist.task_id) {
    return { state: "skipped", reason: "no task_id" };
  }

  // Storytelling merge rows are managed end-to-end by Modal, NOT by
  // any Crun/APIPod provider. Their task_id is the sentinel
  // `modal:<timestamp>` we stamp at insert (so poll-pending picks
  // them up at all) — there's no real upstream task to poll. Modal
  // writes status='done' + output_url directly to the row when the
  // render finishes (or status='failed' if it genuinely fails).
  //
  // If we don't skip here, settleHistoryRow falls through to
  // p2GetStatus("modal:...") which Crun answers with HTTP 422
  // ("task not found") — settle then marks the row failed even
  // though Modal is mid-render. The user sees "Failed HTTP 422" in
  // the UI while Modal silently completes the merge in the
  // background. Skipping here lets Modal be the only writer.
  if (
    hist.type === "fairytale" ||
    String(hist.task_id).startsWith("modal:")
  ) {
    return { state: "skipped", reason: "modal-managed (storytelling merge)" };
  }

  // Pick the backend the row was originally created on. Two metadata keys
  // may carry the provider tag depending on which insert path created the
  // row: `provider` is set by the original dispatcher; `webhook_provider`
  // is stamped by the extend/seg2/segment-chain inserts (those rows go
  // through a different code path that historically only wrote
  // webhook_provider). Prefer either — explicit value wins.
  // Defaults to p2 if neither is set (legacy rows from before multi-provider).
  // p3 = Mountsea (Storytelling-only, opt-in via admin setting).
  const metaProvider = String(hist.metadata?.provider || "").toLowerCase();
  const metaWebhookProvider = String(
    hist.metadata?.webhook_provider || ""
  ).toLowerCase();
  const rowProvider: "p1" | "p2" | "p3" | "p4" | "p5" | "p6" | "p7" | "p10" =
    metaProvider === "p10" || metaWebhookProvider === "p10"
      ? "p10"
      : metaProvider === "p7" || metaWebhookProvider === "p7"
      ? "p7"
      : metaProvider === "p6" || metaWebhookProvider === "p6"
      ? "p6"
      : metaProvider === "p5" || metaWebhookProvider === "p5"
        ? "p5"
        : metaProvider === "p4" || metaWebhookProvider === "p4"
          ? "p4"
          : metaProvider === "p3" || metaWebhookProvider === "p3"
            ? "p3"
            : metaProvider === "p1" || metaWebhookProvider === "p1"
              ? "p1"
              : "p2";
  let r: { status: "pending" | "running" | "succeeded" | "failed"; outputUrl?: string; error?: string; raw?: any };
  if (rowProvider === "p10") {
    // ToAPIs (Omni 1.2 + Grok 1.5) — one status address for both (lib/p10.ts).
    const { p10GetStatus } = await import("@/lib/p10");
    r = await p10GetStatus(hist.task_id);
  } else if (rowProvider === "p6") {
    const { p6GetStatus } = await import("@/lib/p6");
    const slot = hist.metadata?.slot as any;
    // image vs video endpoint — APIPod scopes them on different paths
    const isImageRow =
      hist.tab === "image" ||
      hist.type === "image" ||
      hist.type === "fairytale-scene";
    r = await p6GetStatus(
      hist.task_id,
      typeof slot === "string" && slot.startsWith("p6-") ? (slot as any) : undefined,
      isImageRow ? "image" : "video"
    );
  } else if (rowProvider === "p7") {
    const { p7GetStatus } = await import("@/lib/p7");
    r = await p7GetStatus(hist.task_id);
  } else if (rowProvider === "p5") {
    const { p5GetStatus } = await import("@/lib/p5");
    r = await p5GetStatus(hist.task_id);
  } else if (rowProvider === "p4") {
    const { p4GetStatus } = await import("@/lib/p4");
    r = await p4GetStatus(hist.task_id);
  } else if (rowProvider === "p3") {
    const { p3GetStatus } = await import("@/lib/p3");
    r = await p3GetStatus(hist.task_id);
  } else {
    // If this row was fired through slot p2-b, poll with key B —
    // Crun scopes task IDs per account so key A returns empty for
    // tasks submitted via key B.
    let apiKeyOverride: string | undefined;
    const slotLabel = typeof hist.metadata?.slot === "string" ? hist.metadata.slot : "";
    if (rowProvider === "p2" && slotLabel === "p2-b") {
      const { getP2Config } = await import("@/lib/settings");
      const cfg = await getP2Config();
      if (cfg.keyB) apiKeyOverride = cfg.keyB;
    } else if (rowProvider === "p2" && slotLabel.startsWith("kling")) {
      // Livehost "Template Body" (Kling motion-control) rows record a kling
      // slot label; resolve the SAME Crun key that created the task so polls
      // don't hit the wrong account.
      const { getKlingKeyForSlot } = await import("@/lib/kling");
      apiKeyOverride = await getKlingKeyForSlot(slotLabel);
    }
    r = await p2GetStatus(hist.task_id, rowProvider as "p1" | "p2", apiKeyOverride);
  }
  const admin = createAdminClient();

  if (r.status === "succeeded" && r.outputUrl) {
    // 16s clip billing: charge per-segment, NOT the full 16s rate
    // upfront. Seg-1 of a 16s chain bills as video_8s (its half),
    // seg-2 also bills as video_8s. Total = 2 × video_8s only when
    // both segments succeed. If seg-2 fails, user only paid for the
    // 8s they actually got — fair pricing.
    const is16sSeg1 =
      hist.segment_index === 1 &&
      (hist.metadata as any)?.duration_mode === "16s";
    // Billing reason — type='image' is the canonical image-gen marker,
    // but storytelling uses type='fairytale-scene' (per-scene image) and
    // type='fairytale-hero' (auto-generated main character) which are
    // ALSO image generations. Without explicit handling they'd fall
    // through to 'video_8s' (wrong reason → wrong rate lookup, wrong
    // admin/usage Action chip).
    const isImageGen =
      hist.type === "image" ||
      hist.type === "fairytale-scene" ||
      hist.type === "fairytale-hero";
    const reason =
      isImageGen
        ? "image_generate"
        : hist.tab === "template-body"
          ? "template_body"
        : hist.tab === "cinema" || hist.tab === "original-video"
          ? "cinema"
          : hist.tab === "seedance"
            ? "seedance"
            : is16sSeg1
              ? "video_8s"
              : hist.duration === 16
                ? "video_16s"
                : "video_8s";

    // Live cost at the moment of settlement. Inspect the row's recorded
    // model to pick the per-model rate (rate_<model> in app_settings),
    // multiply by duration for per-second models, and use that as the
    // deduct amount. Falls back to the row's stored cost only when we
    // can't infer the model — keeps backward compat with rows from
    // before this wiring landed.
    const modelHint = inferModelHint(hist.metadata?.model);
    let chargeAmount = Number(hist.cost || 0);
    if (modelHint) {
      const baseRate = await priceFor(hist.user_id, reason as any, modelHint);
      const durationSec = Number(hist.duration) || 8;
      // Grok / Seedance / HappyWan / Muse 2 / Sora 2 / Gemini Flash bill per second; Veo + image
      // models + (fixed-10s) GeminiOmni are flat.
      const liveRate =
        modelHint === "grok" ||
        modelHint === "seedance" ||
        modelHint === "happywan" ||
        modelHint === "muse2" ||
        modelHint === "sora2" ||
        modelHint === "gemini-flash"
          ? Number((baseRate * durationSec).toFixed(4))
          : Number(baseRate.toFixed(4));
      // Only override the row's stored cost when we got a positive rate
      // back. priceFor can return 0 when no rate is configured for this
      // (reason, modelHint) pair (e.g. cinema + veo without admin setting)
      // — in that case fall back to the cost the route stamped at insert.
      if (liveRate > 0) chargeAmount = liveRate;
    }

    // IDEMPOTENT SETTLE — atomically claim the pending→done transition BEFORE
    // deducting. Two settle passes can race the SAME completed task (the 2-min
    // poll-pending cron + the resubmit / webhook path). The old order — deduct
    // THEN mark done, with no guard — let BOTH passes deduct → DOUBLE-CHARGE
    // (seen under bulk "Resubmit all"). The .eq("status","pending") gate means
    // only the FIRST pass flips the row + charges; the loser matches 0 rows and
    // returns without deducting.
    // If this row was RESERVED at fire time (a retry through the reserve-at-fire
    // lock), the credit was ALREADY charged when the reserve was held — the
    // settle must NOT deduct again, or it would double-charge. Use the reserved
    // amount as the row's recorded cost, skip the deduct, and clear the flag.
    const reservedHold = Number((hist.metadata as any)?.credit_reserved || 0);
    let finalCost = reservedHold > 0 ? reservedHold : chargeAmount;
    // PARTNER top-up — a reserved retry held the base insert-estimate, so its
    // markup wasn't captured at reserve time. If this client is a PARTNER's
    // client and the partner (settle) rate is higher than what was reserved,
    // charge the delta below so the full partner rate is billed. Non-partner
    // reserved rows are untouched (they keep charging exactly what was held).
    let partnerTopUp = 0;
    if (reservedHold > 0 && chargeAmount > reservedHold) {
      const { clientPartnerGroup } = await import("@/lib/partner-rates");
      if (await clientPartnerGroup(hist.user_id)) {
        partnerTopUp = Number((chargeAmount - reservedHold).toFixed(4));
        finalCost = chargeAmount;
      }
    }
    const clearedMeta =
      reservedHold > 0
        ? (() => { const m = { ...((hist.metadata as any) || {}) }; delete m.credit_reserved; return m; })()
        : undefined;

    const { data: claimedDone } = await admin
      .from("history")
      .update({
        status: "done",
        output_url: r.outputUrl,
        thumbnail_url: hist.type === "video" ? r.outputUrl : null,
        // Persist the actual charged amount so admin reports show what
        // the user was billed (not the stale insert-time estimate).
        cost: finalCost,
        // Clear the reserve flag on a reserved row now that it's charged.
        ...(clearedMeta ? { metadata: clearedMeta } : {}),
        // Wipe any stale error text the row picked up before recovery
        // (e.g. "Stale — exceeded 10m without resolution").
        error_message: null,
      })
      .eq("id", hist.id)
      .eq("status", "pending") // ← atomic race gate: only the first settle wins
      .select("id");

    if (!claimedDone || claimedDone.length === 0) {
      // Another settle pass already finalized + charged this row. Skip the
      // deduct AND the post-processing (rehost / segment chain / meta) so we
      // never double-charge or double-fire the chain.
      return { state: "settled", status: "done", outputUrl: r.outputUrl };
    }

    // Reserved rows were already paid at fire time — skip the deduct. Only
    // charge-at-settle rows (first-attempt generations) deduct the full amount;
    // reserved PARTNER rows deduct just the markup delta (partnerTopUp).
    if (reservedHold <= 0 && chargeAmount > 0) {
      await deduct(hist.user_id, reason as any, chargeAmount, hist.id);
    } else if (partnerTopUp > 0) {
      await deduct(hist.user_id, reason as any, partnerTopUp, hist.id);
    }

    // Auto-rehost the freshly-produced output to our peninglab-content B2
    // bucket. Replaces output_url with the S3 URL so the file lives on
    // our CDN with consistent caching + 30-day B2 lifecycle TTL, instead
    // of dangling on the provider's CDN where it expires after ~7 days.
    // Best-effort — keeps provider URL on any failure.
    await rehostOutputToB2(admin, hist, r.outputUrl);

    // Auto-save the prompt to the user's library. Best-effort — a failure
    // here never breaks the generation path.
    await autoSavePrompt(admin, hist);

    // Segment chain hook — for 16s clips and Extend chains. If this row is
    // seg-1 of a 16s clip, fires seg-2. If it's seg-2 (or an Extend
    // continuation), merges with the parent. No-op for everything else.
    // Best-effort — chain failure never breaks the settle path.
    await onSegmentSettled({ ...hist, output_url: r.outputUrl }, r.outputUrl).catch(
      (e) => console.error("[settle] onSegmentSettled threw:", e)
    );

    // UGC auto-meta — fire-and-forget. When a UGC video row finishes,
    // generate caption + 5 hashtags + cover_title + cover_subtitle so
    // the extension's auto-post step has a complete payload without
    // requiring the user to click "Generate caption + cover" by hand.
    // Auto Content already has these stamped at master-plan generation,
    // so we skip those rows. Skip seg-1 of a 16s chain (seg-2 will trigger
    // onSegmentSettled → merge → meta lands on the merged row instead).
    const isUgcRow = hist.tab === "video";
    const isSeg1 = hist.segment_index === 1 && !hist.parent_history_id;
    if (isUgcRow && !isSeg1) {
      void generateUgcPostMeta(hist.id, { force: false }).catch((e) =>
        console.error("[settle] generateUgcPostMeta threw:", e)
      );
    }

    return { state: "settled", status: "done", outputUrl: r.outputUrl };
  }

  if (r.status === "failed") {
    const errMsg = r.error || "Generation failed";

    // CRITICAL ORDERING: mark the row as 'failed' in DB BEFORE calling
    // tryAutoRetry. tryAutoRetry's atomic claim uses .eq("status", "failed")
    // as its race gate; without this pre-write the row is still 'pending'
    // when the claim runs → claim matches zero rows → event-driven retry
    // silently no-ops. (Previous behaviour: bug — every failure waited 8
    // min for the cron tick instead of retrying immediately.) The brief
    // 'failed' state before tryAutoRetry flips it back to 'pending' is
    // harmless: UI polls at 15s, race window is sub-second; the early-
    // return guard at the top of settleHistoryRow correctly skips genuine
    // failed rows that aren't being actively retried.
    await admin
      .from("history")
      .update({ status: "failed", error_message: errMsg })
      .eq("id", hist.id);
    hist.status = "failed";
    hist.error_message = errMsg;

    // RESERVE RELEASE — this attempt failed, so refund the credit reserved for
    // it and clear the flag (both DB and in-memory hist, so tryAutoRetry below
    // reserves FRESH for the next attempt rather than seeing a stale hold).
    // Per-attempt lifecycle: every reserve is released at its own attempt's
    // failure and re-held for the next, so a reserve is never stranded — and if
    // the row is NOT auto-retryable (permanent error, no tryAutoRetry), this is
    // the terminal release that makes the client whole.
    const failReserved = Number((hist.metadata as any)?.credit_reserved || 0);
    if (failReserved > 0) {
      await refundReserved(hist.user_id, reasonForRow(hist), failReserved, hist.id);
      const m = { ...((hist.metadata as any) || {}) };
      delete m.credit_reserved;
      hist.metadata = m as any;
      await admin.from("history").update({ metadata: m }).eq("id", hist.id);
    }

    // EVENT-DRIVEN AUTO-RETRY: when a task fails, immediately fire a
    // fresh retry through the FALLBACK cascade pool — no waiting for the
    // 8-min cron tick. Walks one fallback slot per retry; auto_resubmit_
    // count caps the loop at the number of fallback slots admin configured
    // in the cascade UI (per-asset: video/grok/cinema). After all
    // fallbacks exhausted, the row stays failed and the cron becomes a
    // pure safety net for cases where settle.ts itself never ran.
    //
    // Per user direction: "if error, it auto go to fallback 1; if error
    // again, fallback two; until finish cascade". Previously only
    // fairytale-scene rows did this; now ALL video tabs (UGC / Auto
    // Content / Cinema / Talking Object / Extend / AI agent /
    // storytelling-scene) get the immediate retry path.
    // Tab-level eligibility: only video-producing tabs use the cascade
    // retry path (image rows go through image-cascade; storytelling-
    // scene shares the video gate).
    const isRetryableTab =
      hist.type === "fairytale-scene" ||
      hist.type === "video" ||
      hist.type === "auto-content" ||
      hist.tab === "video" ||
      hist.tab === "auto" ||
      hist.tab === "cinema" ||
      hist.tab === "original-video" ||
      hist.tab === "seedance";
    // Error-level eligibility: only internal-server-class failures
    // ("Internal Error", 5xx, "Unknown error. Please contact support",
    // etc.) trigger retry. Content moderation, audio-gen failures,
    // rate-limits, validator errors, etc. are permanent failures from
    // the cascade's POV — re-firing the same row won't help. Per user
    // direction: "all the logic resubmit is...only for internal error".
    // Multi-segment Video Reference segments (metadata.videoRefSeg) are
    // retried by /api/worker/video-ref-merge, which re-fires with the
    // per-segment source window + p2 A↔B round-robin gating. The generic
    // cascade retry here would drop the video_list window → skip it.
    const isVideoRefSeg = !!(hist.metadata as any)?.videoRefSeg;
    // ToAPIs (p10) rows retry on ANY failure — the owner's rule (2026-11-20): three ToAPIs attempts (main + the two
    // fallback p10 slots, capped by getDynamicRetryCap), then the error. ToAPIs refunds a failed task itself.
    const isAutoRetryable = isRetryableTab && !isVideoRefSeg && (isInternalError(errMsg) || rowProvider === "p10");
    if (isAutoRetryable) {
      const retried = await tryAutoRetry(admin, hist, errMsg);
      if (retried) {
        console.log(
          `[settle] row ${hist.id} (${hist.tab}/${hist.type}) auto-retried on fallback slot after failure: ${errMsg.slice(0, 120)}`
        );
        // Row is back in pending — the next poll cycle will settle it.
        return { state: "pending", p2Status: "pending" };
      }
      console.warn(
        `[settle] row ${hist.id} (${hist.tab}/${hist.type}) auto-retry exhausted, leaving failed: ${errMsg.slice(0, 120)}`
      );
    }

    return { state: "settled", status: "failed", error: r.error };
  }

  // No logic-based stale auto-fail. Cron / webhook / refresh icon all
  // simply ask the upstream what the real status is and trust the
  // answer. If a task is genuinely stuck on the upstream's queue
  // forever, that's an upstream bug, not ours — the user can click
  // Resubmit to fire a new task on a different slot.
  return { state: "pending", p2Status: r.status };
}
