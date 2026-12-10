import { NextResponse, after } from "next/server";
import { isTabAllowedForUser } from "@/lib/partner-tab-gate";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { hasEnoughCredits, priceFor } from "@/lib/deduct";
import { goyangMotionPrompt, runGoyang, GOYANG_MIN_SECONDS, GOYANG_MAX_SECONDS } from "@/lib/goyang";
import { P10_VEO_LITE_MODEL, P10_MUSE_MODEL } from "@/lib/p10";

export const runtime = "nodejs";
// The start frame (Nano Banana) is drawn and waited for inside after() before Veo is fired — give it room.
export const maxDuration = 300;
export const dynamic = "force-dynamic";

// POST /api/generate/goyang { image_urls: string[1..3], product_name?, vibe?, aspect_ratio?, duration? (2–10), project_id? }
// Original Video → 🎐 Goyang: a hand gently sways the client's product, 2–10 s (default 8), silent (lib/goyang.ts). One History card;
// charged flat rate_goyang only when the video is done (settle).
export async function POST(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await isTabAllowedForUser(user.id, "original-video"))) {
    return NextResponse.json({ error: "Tab ini tidak tersedia untuk akaun anda." }, { status: 403 });
  }

  const body = await req.json().catch(() => ({}));
  const imageUrls: string[] = (Array.isArray(body?.image_urls) ? body.image_urls : [])
    .map((u: unknown) => String(u ?? "").trim())
    .filter((u: string) => /^https?:\/\/\S+$/i.test(u))
    .slice(0, 3);
  if (imageUrls.length === 0) {
    return NextResponse.json({ error: body?.mode === "frame" ? "Upload gambar start frame dulu." : "Upload sekurang-kurangnya 1 gambar produk." }, { status: 400 });
  }
  // Two routes (owner 2026-12-01): "frame" = the client's own start frame (image_urls[0]) → Veo 3.1 Lite, a true first
  // frame; "product" (default) = TikTok link / product photos → Nano Banana start frame → Muse (+ product photos).
  const goyangMode: "frame" | "product" = body?.mode === "frame" ? "frame" : "product";
  const productName = String(body?.product_name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  const vibe = String(body?.vibe ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  const aspectRatio = body?.aspect_ratio === "16:9" ? "16:9" : "9:16";
  const projectId = body?.project_id ? String(body.project_id) : null;
  // Length slider (owner 2026-12-11): Muse makes 2–10 s, default 8. The own-start-frame route runs on Veo 3.1 Lite,
  // which only makes 8 s. Price stays flat per video either way.
  const seconds = goyangMode === "frame"
    ? 8
    : Math.min(GOYANG_MAX_SECONDS, Math.max(GOYANG_MIN_SECONDS, Math.round(Number(body?.duration)) || 8));

  const cost = Number((await priceFor(user.id, "cinema", "goyang")).toFixed(4));
  if (!(await hasEnoughCredits(user.id, cost))) {
    return NextResponse.json({ error: `Kredit tak cukup (perlu RM ${cost.toFixed(2)}). Top up dulu.`, needed: cost }, { status: 402 });
  }

  const admin = createAdminClient();
  const { data: hist, error } = await admin
    .from("history")
    .insert({
      user_id: user.id,
      project_id: projectId,
      type: "video",
      tab: "original-video",
      status: "pending",
      prompt: goyangMotionPrompt(productName, vibe),
      reference_url: imageUrls[0],
      task_id: null,
      duration: seconds,
      cost,
      metadata: {
        modelChoice: "goyang",
        model: goyangMode === "frame" ? P10_VEO_LITE_MODEL : P10_MUSE_MODEL,
        featureType: "original-video",
        imageMode: goyangMode === "frame" ? "frame" : "ingredient",
        goyang_mode: goyangMode,
        // the client's own start frame is used as-is (no Nano Banana step)
        ...(goyangMode === "frame" ? { start_frame_url: imageUrls[0] } : {}),
        aspectRatio,
        resolution: "720p",
        image_urls: goyangMode === "frame" ? imageUrls.slice(0, 1) : imageUrls,
        product_name: productName || null,
        vibe: vibe || null,
        goyang_stage: "queued",
        upload_status: "queued",
      },
    })
    .select("id")
    .single();
  if (error || !hist) return NextResponse.json({ error: "DB insert gagal", detail: error?.message }, { status: 500 });

  after(() => runGoyang(hist.id));
  return NextResponse.json({ ok: true, history_id: hist.id, cost });
}
