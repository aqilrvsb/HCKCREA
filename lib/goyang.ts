// Original Video → 🎐 Goyang (owner 2026-12-01, client request): a hand-held "goyang-goyang" product video — a hand
// (no face) gently sways / tilts the client's product in a warm aesthetic setting, like the IMG_6194 reference.
//
//   1. Start frame: Nano Banana 2.1 (image cascade, 9:16) draws a hand holding THE client's product (product photos as
//      references, label copied exactly) in a cosy vanity scene.
//   2. Video: Veo 3.1 Lite on ToAPIs (p10, "veo3.1-lite") animates that frame for a fixed 8 s at 720p.
//
// Cost ≈ $0.08 per video (Veo 3.1 Lite $0.07 measured 2026-12-01 + the start frame) vs Omni 1.2 $0.20. Billed flat at
// rate_goyang (settle → inferModelHint "veo3.1-lite" → "goyang"), only when the video succeeds.
// The row is ONE Original Video card: while the start frame is drawn it is pending with no task_id; once Veo accepts
// the job the task_id is stamped and the normal p10 settle (poll → rehost → charge) takes over. A failed Veo task is
// re-fired from the SAME start frame (refireGoyangVideo) — never through the generic video cascade.

import { createAdminClient } from "@/lib/supabase/admin";
import { generateImageWithCascade } from "@/lib/image-cascade";
import { rehostToContent } from "@/lib/b2";
import { p10CreateVideo, P10_VEO_LITE_MODEL } from "@/lib/p10";

export const GOYANG_IMAGE_MODEL = "nano-banana-2.1";

export function goyangFramePrompt(productName: string, vibe: string): string {
  const name = productName ? `"${productName}"` : "the product";
  return [
    `Photorealistic vertical smartphone photo, close-up product shot. A woman's hand — only the hand and the cuff of a soft knit sweater sleeve, no face, no body — holds ${name} from the reference photos upright in the centre of the frame, label facing the camera.`,
    `The product must match the reference photos exactly: the same packaging colour, shape, cap, logo and every word of the label copied letter by letter. Never invent or change any text, colour or design.`,
    `Natural, neatly manicured nails. ${vibe ? `Scene and mood: ${vibe}.` : "Background: a soft, aesthetic beige vanity with a round terrazzo tray, a small glass dish of golden capsules, a white towel, a sprig of small white flowers and a green plant, warm morning sunlight with soft leaf shadows on the wall, shallow depth of field."}`,
    `Clean, premium, cosy skincare-ad aesthetic. No text overlays, no captions, no watermark.`,
  ].join(" ");
}

// Owner's choice 2026-12-01 ("A sway only"): one clean 8 s sway — a sway + open-and-use demo in one Veo Lite clip
// came out messy (second hand over the label, smeared text), so no demo. Visual only, NO audio ("i dont want the
// audio"): the prompt asks for silence (live test: mean -63 dB, practically silent).
export function goyangMotionPrompt(productName: string, vibe: string): string {
  const name = productName || "the product";
  return [
    `Start exactly from this image. A soft, satisfying hand-held product showcase of ${name}: the hand gently sways the product side to side in a playful little wiggle (goyang-goyang), with small tilts so the light glides across the label, then settles back facing the camera.`,
    `Keep the label facing the camera the whole time — only small tilts, never turn the product sideways or around. The product, its label, logo, colour and shape stay exactly the same and fully readable in every frame.`,
    `One hand only, smooth, slow, natural motion; the camera stays steady with a very subtle drift. Only the hand and the sleeve cuff are visible, never a face.`,
    vibe ? `Mood: ${vibe}.` : `Warm cosy morning light, soft leaf shadows on the wall.`,
    `Completely silent video — no music, no voice, no speech, no narration, no sound effects. No text on screen.`,
  ].join(" ");
}

type ImageTask = { taskId: string; provider: string; slot: string };

/** Poll an image task (any image-cascade provider) until it has a URL. Mirrors settle's provider switch. */
async function waitForImage(t: ImageTask, timeoutMs = 180_000): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const end = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 4000));
    let r: { status: string; outputUrl?: string; error?: string };
    try {
      if (t.provider === "p4") r = await (await import("@/lib/p4")).p4GetStatus(t.taskId);
      else if (t.provider === "p6") r = await (await import("@/lib/p6")).p6GetStatus(t.taskId, (t.slot.startsWith("p6-") ? t.slot : undefined) as any, "image");
      else if (t.provider === "p5") r = await (await import("@/lib/p5")).p5GetStatus(t.taskId);
      else if (t.provider === "p3") r = await (await import("@/lib/p3")).p3GetStatus(t.taskId);
      else if (t.provider === "p7") r = await (await import("@/lib/p7")).p7GetStatus(t.taskId);
      else if (t.provider === "p10") r = await (await import("@/lib/p10")).p10GetStatus(t.taskId);
      else {
        let keyOverride: string | undefined;
        if (t.slot === "p2-b") {
          const { getP2Config } = await import("@/lib/settings");
          keyOverride = (await getP2Config()).keyB || undefined;
        }
        r = (await (await import("@/lib/p2")).p2GetStatus(t.taskId, t.provider === "p1" ? "p1" : "p2", keyOverride)) as any;
      }
    } catch (e: any) {
      lastErr = e?.message || "status check failed";
      continue; // a network blip never fails the job
    }
    if (r.status === "succeeded" && r.outputUrl) return { ok: true, url: r.outputUrl };
    if (r.status === "failed") return { ok: false, error: r.error || "start frame failed" };
    if (r.error) lastErr = r.error;
  }
  return { ok: false, error: `start frame timed out${lastErr ? ` (${lastErr})` : ""}` };
}

async function failRow(historyId: string, message: string, extra: Record<string, any> = {}) {
  const admin = createAdminClient();
  const { data: cur } = await admin.from("history").select("metadata").eq("id", historyId).single();
  await admin
    .from("history")
    .update({ status: "failed", error_message: message, metadata: { ...((cur?.metadata as any) || {}), ...extra, goyang_stage: "failed" } })
    .eq("id", historyId);
}

/** Fire the Veo 3.1 Lite video for a row that already has its start frame, and stamp the task id (settle polls it). */
export async function fireGoyangVideo(historyId: string): Promise<{ ok: boolean; error?: string }> {
  const admin = createAdminClient();
  const { data: row } = await admin.from("history").select("id, metadata, prompt").eq("id", historyId).single();
  const meta = ((row?.metadata as any) || {}) as Record<string, any>;
  const frame = String(meta.start_frame_url || "");
  if (!row || !frame) return { ok: false, error: "no start frame" };
  const r = await p10CreateVideo({
    prompt: String(row.prompt || goyangMotionPrompt(meta.product_name || "", meta.vibe || "")),
    model: P10_VEO_LITE_MODEL,
    aspectRatio: meta.aspectRatio === "16:9" ? "16:9" : "9:16",
    imageUrls: [frame],
    imageMode: "frame",
    durationMode: 8,
  });
  if (!r.ok) return { ok: false, error: r.error };
  const tierLog = [...(Array.isArray(meta.tier_log) ? meta.tier_log : []), { ok: true, tier: `${(meta.tier_log?.length || 0) + 1}:p10:${P10_VEO_LITE_MODEL}`, imageCount: 1 }];
  await admin
    .from("history")
    .update({
      task_id: r.task_id,
      metadata: { ...meta, provider: "p10", slot: "p10", model: P10_VEO_LITE_MODEL, goyang_stage: "video", tier_log: tierLog },
    })
    .eq("id", historyId);
  return { ok: true };
}

/** Full run for a pending Goyang row: start frame (unless it already has one) → Veo 3.1 Lite. Never throws. */
export async function runGoyang(historyId: string): Promise<void> {
  const admin = createAdminClient();
  try {
    const { data: row } = await admin.from("history").select("id, user_id, metadata").eq("id", historyId).single();
    if (!row) return;
    const meta = ((row.metadata as any) || {}) as Record<string, any>;
    const productImages: string[] = (Array.isArray(meta.image_urls) ? meta.image_urls : []).filter((u: any) => typeof u === "string" && u).slice(0, 3);

    if (!meta.start_frame_url) {
      await admin.from("history").update({ metadata: { ...meta, goyang_stage: "frame" } }).eq("id", historyId);
      const img = await generateImageWithCascade({
        primaryModel: GOYANG_IMAGE_MODEL,
        prompt: goyangFramePrompt(String(meta.product_name || ""), String(meta.vibe || "")),
        aspectRatio: meta.aspectRatio === "16:9" ? "16:9" : "9:16",
        imageUrls: productImages,
      });
      if (!img.ok) return void (await failRow(historyId, `Gambar permulaan gagal: ${img.error}`));
      const done = await waitForImage({ taskId: img.taskId, provider: String(img.actualProvider), slot: String(img.actualSlot) });
      if (!done.ok) return void (await failRow(historyId, `Gambar permulaan gagal: ${done.error}`));
      // Keep the frame on our own storage — provider links expire and Veo (and any retry) must be able to fetch it.
      let frame = done.url;
      try {
        frame = await rehostToContent({ url: done.url, userId: row.user_id, historyId: `goyang-frame-${historyId}`, type: "image", fallbackExt: "png" });
      } catch { /* the provider URL still works for now */ }
      const { data: cur } = await admin.from("history").select("metadata").eq("id", historyId).single();
      await admin
        .from("history")
        .update({ reference_url: frame, metadata: { ...((cur?.metadata as any) || meta), start_frame_url: frame, goyang_stage: "video" } })
        .eq("id", historyId);
    }

    const v = await fireGoyangVideo(historyId);
    if (!v.ok) await failRow(historyId, v.error || "Video gagal dimulakan");
  } catch (e: any) {
    await failRow(historyId, `Ralat: ${e?.message || String(e)}`.slice(0, 300)).catch(() => {});
  }
}
