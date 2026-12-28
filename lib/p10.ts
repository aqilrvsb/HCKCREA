// ToAPIs (toapis.com — JINGSHU INTELLIGENT LIMITED, Hong Kong) — the "p10" provider.
//
// Since 2026-11-20 every PeningLab video runs here: Gemini Omni 1.2 (Storyboard, Dialog UGC, Original Video) and
// Grok Video 1.5 (Dialog UGC, Original Video, the Editor intro). Cascade = main p10 + fallback p10 ×2, so a job gets
// three ToAPIs attempts before the error is shown (owner's rule).
//
//   Omni 1.2  POST /v1/videos               model gemini-omni-1.2-flash-preview · 4–15 s · 720p · 16:9 | 9:16
//             text only | first_image_url (+ last_image_url) | image_urls (≤ 5 references, mutually exclusive)
//             Flat $0.20 per clip whatever the length (verified). References mode carries Google's visible ✦
//             watermark — the owner accepted it.
//   Grok 1.5  POST /v1/videos/generations   model grok-video-1.5 · 1–15 s · 480p / 720p / 1080p
//             video_generation_mode text_to_video | first_frame_image_to_video (image) | reference_images_to_video
//             (1–7, ≥ 4 s). With any image the clip keeps IMAGE 1's shape and ignores aspect_ratio (a landscape
//             photo gives a landscape clip) — so image 1 is fitted to the chosen shape first (lib/frame-fit.ts).
//             Text-to-video honours aspect_ratio.
//             $0.0191/s at 720p (verified 1, 4, 6, 8, 10, 15 s).
//   Seedance  POST /v1/videos/generations   model seedance-2-5-flash · 4–30 s (we cap 15) · 480p / 720p · audio on
//   2.5 Flash image_with_roles first_frame (+ last_frame) | reference_image (≤ 30). Reference mode honours aspect_ratio
//             (landscape photo → 720×1280 at 9:16, measured 2026-12-12); frame mode must send "adaptive", which
//             copies the photo's shape — so the frame is fitted to the chosen shape first.
//             Token-billed: $0.6111 per 4 s at 720p (≈ $0.153/s, measured 2026-12-12).
//   HappyWan  POST /v1/videos/generations   model happywan · 2–45 s (we cap 15) · default 1080p → we send 720p · audio
//             image_with_roles first_frame / last_frame | reference_images (≤ 50, reference_task_type "reference").
//             Reference mode honours the ratio (landscape photo → 720×1280 at 9:16); frames are fitted like Seedance.
//             $0.08/s at 720p (measured $0.16 per 2 s, 2026-12-12; audio on or off costs the same).
//   Muse 2    POST /v1/videos/generations   model muse-video-2 · 4–30 s · 720p only · 24 fps · native audio (on)
//             first_frame_image (+ last_frame_image) | image_urls (≤ 20 references, @Image1… in the prompt) | text.
//             Takes an explicit aspect_ratio in every mode; frames are fitted to the shape too. $0.012/s flat
//             (list price, every shape / length; added 2026-12-28 — owner: own model in Original Video).
//   Status    GET /v1/tasks/{id} — the one address that answers for every model. Do NOT poll an Omni-style
//             /v1/videos/{id} for a Grok task: it answers HTTP 501 "Generation failed" for a task that succeeded.
//
// Key: app_settings.toapis_key = { key, base }. Image URLs must be public (no base64). Outputs stay 30 days on
// files.toapis.com.

import { getSetting } from "@/lib/settings";
import { hideBrand } from "@/lib/hide-brand";

export type P10CreateResult =
  | { ok: true; task_id: string; model: string; raw: any; provider: "p10" }
  | { ok: false; error: string; raw?: any; provider: "p10" };

export type P10StatusResult = {
  status: "pending" | "running" | "succeeded" | "failed";
  outputUrl?: string;
  error?: string;
  raw?: any;
};

export const P10_OMNI_MODEL = "gemini-omni-1.2-flash-preview";
export const P10_GROK_MODEL = "grok-video-1.5";
// Original Video (owner 2026-12-12): Seedance 2.5 Flash + HappyWan standard — both 720p, audio on, 6 shapes.
export const P10_SEEDANCE_MODEL = "seedance-2-5-flash";
export const P10_HAPPYWAN_MODEL = "happywan";
// Muse Video 2 (owner 2026-12-28) — its own Original Video model. NOT Goyang's Muse ("muse-video", kept on purpose).
export const P10_MUSE2_MODEL = "muse-video-2";
const MUSE2_ASPECTS = ["9:16", "16:9", "1:1", "3:4", "4:3", "2:3", "3:2", "21:9"];
const SD_HW_ASPECTS = ["9:16", "16:9", "1:1", "3:4", "4:3", "21:9"];
const GROK_ASPECTS = ["9:16", "16:9", "1:1", "3:4", "4:3", "2:3", "3:2"];
/** Grok reference mode (reference_images_to_video) fails on ToAPIs below 4 s — measured 2026-12-11. */
export const GROK_REF_MIN_SECONDS = 4;
// Veo 3.1 Lite — Original Video "🎐 Goyang" (hand-held product sway). POST /v1/videos/generations, fixed 8 s,
// 720p, 9:16 | 16:9, image_urls[0] = the start frame (mode "frame"). $0.07 per video (measured 2026-12-01).
export const P10_VEO_LITE_MODEL = "veo3.1-lite";
// Muse Video — Goyang "product / TikTok link" route. Reference images only (no first-frame mode), 2–10 s, 720p,
// $0.0024/s ($0.019 per 8 s, measured 2026-12-01). Image 1 = the Nano Banana start frame, the rest = product photos.
export const P10_MUSE_MODEL = "muse-video";

async function p10Config(): Promise<{ base: string; key: string }> {
  const s = await getSetting<{ key?: string; base?: string }>("toapis_key");
  const base = String(s?.base || "https://toapis.com/v1").replace(/\/+$/, "").replace(/\/v1$/, "");
  return { base, key: String(s?.key || "").trim() };
}

/** Which ToAPIs model a cascade model id maps to (null = not served on p10). */
export function p10ModelFor(model: string | undefined): "omni" | "grok" | "veo-lite" | "muse" | "muse2" | "seedance" | "happywan" | null {
  const m = String(model || "").toLowerCase();
  // Muse 2 BEFORE the bare "muse" (Goyang's muse-video) match
  if (m.includes("muse-video-2") || m.includes("muse2")) return "muse2";
  if (m.includes("happywan")) return "happywan";
  if (m.includes("seedance")) return "seedance";
  if (m.includes("muse")) return "muse";
  if (m.includes("veo3.1-lite") || m.includes("goyang")) return "veo-lite";
  if (m.includes("grok")) return "grok";
  if (m.includes("gemini") || m.includes("omni")) return "omni";
  return null;
}

async function p10Fetch(method: "GET" | "POST", url: string, key: string, body?: any, timeoutMs = 60_000) {
  try {
    const r = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    const text = await r.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch { /* non-JSON */ }
    return { ok: r.ok, status: r.status, data, text };
  } catch (e: any) {
    return { ok: false, status: 0, data: null, text: `P10 network error: ${e?.message || "fetch failed"}` };
  }
}

// Clients only ever see "P10" — never the upstream brand (owner 2026-11-22). Every error this adapter returns goes
// through hideBrand, including upstream text that names its own site.

const errOf = (data: any, status: number, text: string) =>
  hideBrand(String(data?.error?.message || data?.message || data?.error || (text && text.slice(0, 200)) || `P10 HTTP ${status}`));

export async function p10CreateVideo(input: {
  prompt: string;
  model?: string;
  aspectRatio?: string;
  imageUrls?: string[];
  imageMode?: "frame" | "ingredient" | "text";
  durationMode?: string | number;
  refVideoUrl?: string;
}): Promise<P10CreateResult> {
  const { base, key } = await p10Config();
  if (!key) return { ok: false, error: "P10 key not configured", provider: "p10" };
  const kind = p10ModelFor(input.model);
  if (!kind) return { ok: false, error: `P10 serves only Omni 1.2, Grok 1.5, Seedance 2.5 Flash, HappyWan, Muse 2, Veo 3.1 Lite and Muse, not "${input.model}"`, provider: "p10" };
  if (input.refVideoUrl) return { ok: false, error: "P10 does not accept a reference video", provider: "p10" };

  const refs = (input.imageUrls || []).filter((u) => typeof u === "string" && /^https?:\/\//i.test(u.trim())).map((u) => u.trim());
  const mode = input.imageMode || (refs.length ? "ingredient" : "text");
  const aspect = input.aspectRatio === "16:9" ? "16:9" : "9:16";
  // Grok takes more shapes than the 16:9 / 9:16 pair the others accept (21:9 left out: reference mode refuses it).
  const grokAspect = GROK_ASPECTS.includes(String(input.aspectRatio)) ? String(input.aspectRatio) : aspect;
  const sdHwAspect = SD_HW_ASPECTS.includes(String(input.aspectRatio)) ? String(input.aspectRatio) : aspect;
  const reqDur = Math.round(Number(input.durationMode));
  const prompt = String(input.prompt || "").slice(0, 4000);

  let path: string;
  let body: Record<string, any>;
  if (kind === "seedance") {
    path = "/v1/videos/generations";
    body = {
      model: P10_SEEDANCE_MODEL,
      prompt,
      duration: Number.isFinite(reqDur) && reqDur >= 4 && reqDur <= 15 ? reqDur : 5,
      resolution: "720p",
      generate_audio: true,
      aspect_ratio: sdHwAspect,
    };
    if (refs.length && mode === "frame") {
      // Frame tasks must say "adaptive" (= the photo's shape), so the photos are fitted to the chosen shape first.
      const { fitFrameToAspect } = await import("@/lib/frame-fit");
      body.aspect_ratio = "adaptive";
      body.image_with_roles = [{ url: await fitFrameToAspect(refs[0], sdHwAspect), role: "first_frame" }];
      if (refs[1]) body.image_with_roles.push({ url: await fitFrameToAspect(refs[1], sdHwAspect), role: "last_frame" });
    } else if (refs.length && mode !== "text") {
      body.image_with_roles = refs.slice(0, 9).map((url) => ({ url, role: "reference_image" }));
    }
  } else if (kind === "happywan") {
    path = "/v1/videos/generations";
    body = {
      model: P10_HAPPYWAN_MODEL,
      prompt,
      duration: Number.isFinite(reqDur) && reqDur >= 2 && reqDur <= 15 ? reqDur : 5,
      resolution: "720p", // its default is 1080p = double the price
      audio: true,
      ratio: sdHwAspect,
    };
    if (refs.length && mode === "frame") {
      const { fitFrameToAspect } = await import("@/lib/frame-fit");
      body.ratio = "adaptive";
      body.reference_task_type = "auto";
      body.image_with_roles = [{ url: await fitFrameToAspect(refs[0], sdHwAspect), role: "first_frame" }];
      if (refs[1]) body.image_with_roles.push({ url: await fitFrameToAspect(refs[1], sdHwAspect), role: "last_frame" });
    } else if (refs.length && mode !== "text") {
      body.reference_task_type = "reference";
      body.reference_images = refs.slice(0, 9);
    } else {
      body.reference_task_type = "auto";
    }
  } else if (kind === "muse2") {
    // Muse 2 (Original Video): text | start (+ end) frame | references; sound on; the chosen shape in every mode.
    const museAspect = MUSE2_ASPECTS.includes(String(input.aspectRatio)) ? String(input.aspectRatio) : aspect;
    path = "/v1/videos/generations";
    body = {
      model: P10_MUSE2_MODEL,
      prompt,
      duration: Number.isFinite(reqDur) && reqDur >= 4 && reqDur <= 30 ? reqDur : 8,
      resolution: "720p",
      generate_audio: true,
      aspect_ratio: museAspect,
    };
    if (refs.length && mode === "frame") {
      const { fitFrameToAspect } = await import("@/lib/frame-fit");
      body.first_frame_image = await fitFrameToAspect(refs[0], museAspect);
      if (refs[1]) body.last_frame_image = await fitFrameToAspect(refs[1], museAspect);
    } else if (refs.length && mode !== "text") {
      body.image_urls = refs.slice(0, 9);
      // Muse 2 reads references by tag (@Image1…) — name them unless the client already did
      if (!/@Image\d/.test(prompt)) {
        const n = body.image_urls.length;
        body.prompt = `${prompt}\n\nReference image${n > 1 ? "s" : ""}: ${Array.from({ length: n }, (_, i) => `@Image${i + 1}`).join(", ")} — keep the product / subject exactly as shown.`;
      }
    }
  } else if (kind === "muse") {
    // Goyang product route: references only — image 1 is the start frame the prompt pins the framing to.
    if (!refs.length) return { ok: false, error: "Goyang needs a start frame image", provider: "p10" };
    path = "/v1/videos/generations";
    // Muse takes 2–10 s (Goyang slider, owner 2026-12-11); the clip keeps image 1's shape (the 9:16 / 16:9 frame).
    body = { model: P10_MUSE_MODEL, prompt, duration: Number.isFinite(reqDur) && reqDur >= 2 && reqDur <= 10 ? reqDur : 8, resolution: "720p", image_urls: refs.slice(0, 4) };
  } else if (kind === "veo-lite") {
    // Goyang: one start frame (the Nano Banana product-in-hand shot), fixed 8 s, 720p.
    if (!refs.length) return { ok: false, error: "Goyang needs a start frame image", provider: "p10" };
    path = "/v1/videos/generations";
    body = { model: P10_VEO_LITE_MODEL, prompt, duration: 8, aspect_ratio: aspect, resolution: "720p", image_urls: refs.slice(0, 1) };
  } else if (kind === "omni") {
    path = "/v1/videos";
    body = {
      model: P10_OMNI_MODEL,
      prompt,
      duration: Number.isFinite(reqDur) && reqDur >= 4 && reqDur <= 15 ? reqDur : 15,
      resolution: "720p",
      aspect_ratio: aspect,
    };
    if (refs.length && mode === "frame") {
      body.first_image_url = refs[0];
      if (refs[1]) body.last_image_url = refs[1];
    } else if (refs.length && mode !== "text") {
      body.image_urls = refs.slice(0, 5);
    }
  } else {
    path = "/v1/videos/generations";
    body = {
      model: P10_GROK_MODEL,
      prompt,
      duration: Number.isFinite(reqDur) && reqDur >= 1 && reqDur <= 15 ? reqDur : 10,
      resolution: "720p",
      aspect_ratio: grokAspect,
    };
    if (refs.length && mode === "ingredient") {
      // Reference mode (1–7 images), measured 2026-12-11: ToAPIs refuses it under 4 s ("task processing failed" at
      // 1–3 s, fine at 4 s), and — like first-frame mode — the clip takes IMAGE 1's shape, so image 1 is fitted to
      // the chosen shape too (lib/frame-fit.ts).
      body.video_generation_mode = "reference_images_to_video";
      const { fitFrameToAspect } = await import("@/lib/frame-fit");
      body.reference_images = [await fitFrameToAspect(refs[0], grokAspect), ...refs.slice(1, 7)];
      if (body.duration < GROK_REF_MIN_SECONDS) body.duration = GROK_REF_MIN_SECONDS;
    } else if (refs.length && mode !== "text") {
      body.video_generation_mode = "first_frame_image_to_video";
      // First-frame mode ignores aspect_ratio and copies the photo's shape, so the photo is fitted to the
      // chosen shape first (lib/frame-fit.ts) — otherwise a landscape photo always gives a landscape clip.
      const { fitFrameToAspect } = await import("@/lib/frame-fit");
      body.image = await fitFrameToAspect(refs[0], grokAspect);
    } else {
      body.video_generation_mode = "text_to_video";
    }
  }

  // Up to 3 submits (owner's rule: ToAPIs three times, then the error). A create-time failure never reaches settle
  // (no task id), so the retries for it live here; a task that fails later is retried by settle on the p10 slots.
  let lastErr = "";
  let lastRaw: any = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { ok, status, data, text } = await p10Fetch("POST", base + path, key, body);
    const id = data?.id || data?.task_id || data?.data?.id;
    if (ok && id) return { ok: true, task_id: String(id), model: body.model, raw: data, provider: "p10" };
    lastErr = errOf(data, status, text);
    lastRaw = data;
    // Out of ToAPIs credit → retrying can't help; WhatsApp the admins now.
    const { isToapisOutOfCredit, alertToapisOutOfCredit } = await import("@/lib/toapis-balance");
    if (status === 402 || isToapisOutOfCredit(lastErr)) {
      await alertToapisOutOfCredit(lastErr);
      return { ok: false, error: `P10: ${lastErr}`, raw: lastRaw, provider: "p10" };
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  return { ok: false, error: `P10: ${lastErr} (3 attempts)`, raw: lastRaw, provider: "p10" };
}

export async function p10GetStatus(taskId: string): Promise<P10StatusResult> {
  const { base, key } = await p10Config();
  if (!key) return { status: "pending", error: "P10 key not configured" };
  const id = encodeURIComponent(taskId);
  // /v1/tasks/{id} answers for every task type; /v1/videos/generations/{id} is the documented video path. Never
  // /v1/videos/{id} for a Grok task (false 501 "Generation failed").
  let res = await p10Fetch("GET", `${base}/v1/tasks/${id}`, key, undefined, 30_000);
  if (!res.data?.status) res = await p10Fetch("GET", `${base}/v1/videos/generations/${id}`, key, undefined, 30_000);
  const d = res.data;
  if (!d?.status) {
    // Network blip / unknown answer — stay pending so the next poll asks again (never fail a row on a glitch).
    return { status: "pending", error: errOf(d, res.status, res.text), raw: d };
  }
  const st = String(d.status).toLowerCase();
  if (st === "completed" || st === "succeeded" || st === "success") {
    const item = Array.isArray(d?.result?.data) ? d.result.data[0] : null;
    // Seedance answers url = the upstream's 24-hour China link and fallback_url = ToAPIs' own 30-day copy → take
    // whichever is on ToAPIs' own host first.
    const own = [item?.url, item?.fallback_url].find((u) => typeof u === "string" && /toapis/i.test(u));
    const url = own || item?.url || item?.fallback_url || d?.video_url || d?.url || "";
    if (!url) return { status: "failed", error: "P10 completed but returned no video url", raw: d };
    return { status: "succeeded", outputUrl: String(url), raw: d };
  }
  if (st === "failed" || st === "cancelled" || st === "canceled" || st === "error") {
    return { status: "failed", error: hideBrand(String(d?.error?.message || d?.error || d?.message || `P10 task ${st}`)), raw: d };
  }
  return { status: st === "in_progress" || st === "processing" || st === "running" ? "running" : "pending", raw: d };
}
