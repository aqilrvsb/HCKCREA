import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { priceFor, refundReserved, reserveCredit } from "@/lib/deduct";
import { isTabAllowedForUser } from "@/lib/partner-tab-gate";
import { MOTION_EDIT_MAX_SEC, costFor, motionStart, newPlanToken, round2, siteUrl, type EditInput } from "@/lib/motion";
import { loadRefStyle, refStart, resolveRefLink } from "@/lib/motion-refstyle";

// Motion · "🎯 Tiru Gaya" — the client's own video edited in the style of a TikTok video they paste.
//   GET  ?link=…  → which video the link is and whether its style is already known (shared by every client: a reference
//                  read once is never read again)
//   POST { link, video_url, duration_sec, product?, prompt? (changes: "tukar hijau ke merah"), language?, captions? } → the Edit Video 2-step flow (script review,
//                  then "Jana Video"); step 1 also reads the reference when nobody used it before. Same price as Edit Video.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const str = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const ALLOWED_VIDEO_HOST = /^https:\/\/peninglab-content\.s3\.[a-z0-9-]+\.backblazeb2\.com\/motion-uploads\//;

async function gate() {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!(await isTabAllowedForUser(user.id, "motion"))) {
    return { error: NextResponse.json({ error: "Tab ini tidak tersedia untuk akaun anda." }, { status: 403 }) };
  }
  return { user };
}

export async function GET(req: Request) {
  const g = await gate();
  if (g.error) return g.error;
  const link = new URL(req.url).searchParams.get("link") || "";
  const ref = await resolveRefLink(link);
  if (!ref) return NextResponse.json({ ok: false, error: "Bukan link video TikTok." }, { status: 400 });
  const have = await loadRefStyle(ref.id);
  return NextResponse.json({ ok: true, id: ref.id, url: ref.url, cached: !!have, ...(have ? { author: have.author ?? null, look: have.doc.name ?? null, dur: have.dur } : {}) });
}

export async function POST(req: Request) {
  const g = await gate();
  if (g.error) return g.error;
  const user = g.user!;
  const b = await req.json().catch(() => ({} as any));

  const ref = await resolveRefLink(b?.link);
  if (!ref) return NextResponse.json({ error: "Sila tampal link video TikTok yang sah untuk ditiru." }, { status: 400 });
  const videoUrl = String(b?.video_url || "");
  if (!ALLOWED_VIDEO_HOST.test(videoUrl)) return NextResponse.json({ error: "Sila upload video anda dahulu." }, { status: 400 });
  const declared = Number(b?.duration_sec) || 0;
  if (!(declared > 0.5)) return NextResponse.json({ error: "Tempoh video tidak sah." }, { status: 400 });
  const durationSec = Math.min(declared, MOTION_EDIT_MAX_SEC);

  // the reference: from the shared cache, else our copy of it for step 1 to read (a private / deleted video stops here)
  const rs = await refStart(ref, siteUrl());
  if (!rs.ok) return NextResponse.json({ error: rs.error }, { status: 400 });

  const product = str(b?.product, 80);
  // the client's changes to the copied style ("tukar hijau ke merah", "tajuk guna font tebal") — the director follows them
  const note = str(b?.prompt, 600);
  const input: EditInput = {
    videoUrl,
    durationSec,
    language: b?.language === "en" ? "en" : b?.language === "auto" ? "auto" : "ms",
    ...(product ? { product } : {}),
    ...(note ? { instructions: note } : {}),
    productImages: [],
    captions: b?.captions !== false,
    captionStyle: "pop",
    captionPos: "low",
    music: false,
    sfx: b?.sfx !== false,
    style: "gempak",
    resolution: b?.resolution === "720" ? "720" : "1080",
    jumpcut: b?.jumpcut !== false,
    broll: false,
    facts: false,
    guard: false,
    engine: "laju",
    ref: { id: ref.id, url: ref.url, ...(rs.author ? { author: rs.author } : {}) },
  };
  const projectId = b?.project_id ? String(b.project_id) : null;
  const rate = await priceFor(user.id, "motion", "motion");
  const estimate = round2(costFor(durationSec, rate));
  const planToken = newPlanToken();

  const admin = createAdminClient();
  const { data: hist, error: insErr } = await admin
    .from("history")
    .insert({
      user_id: user.id,
      project_id: projectId,
      type: "video",
      tab: "motion",
      status: "pending",
      prompt: `🎯 Tiru Gaya${rs.author ? ` · @${rs.author}` : ""}${product ? ` · ${product}` : ""}`,
      reference_url: videoUrl,
      task_id: null,
      cost: estimate,
      duration: Math.round(durationSec),
      metadata: {
        feature: "motion-edit",
        model: "motion",
        stage: "queued",
        rate,
        reserved: estimate,
        input,
        plan_token: planToken,
        aspectRatio: "9:16",
        review: true,
        renderer: "hyperframes",
        tiru: { id: ref.id, url: ref.url, cached: rs.cached },
      },
    })
    .select("id")
    .single();
  if (insErr || !hist) return NextResponse.json({ error: "DB insert failed", detail: insErr?.message }, { status: 500 });

  if (!(await reserveCredit(user.id, "motion", estimate, hist.id))) {
    await admin.from("history").delete().eq("id", hist.id);
    return NextResponse.json(
      { error: `Kredit tidak mencukupi — perlu RM${estimate.toFixed(2)} untuk video ${Math.ceil(durationSec)}s.`, needed: estimate },
      { status: 402 },
    );
  }

  const start = await motionStart({
    flow: "edit",
    phase: "draft",
    history_id: hist.id,
    user_id: user.id,
    video_url: videoUrl,
    plan_url: `${siteUrl()}/api/motion/plan`,
    qa_url: `${siteUrl()}/api/motion/qa`,
    guard_url: `${siteUrl()}/api/motion/guard`,
    guard: false,
    plan_token: planToken,
    style: "gempak",
    look: input.style,
    resolution: input.resolution,
    jumpcut: input.jumpcut,
    language: input.language,
    ...(product ? { hint: product } : {}),
    music: false,
    sfx: input.sfx,
    max_sec: MOTION_EDIT_MAX_SEC,
    auto: false,
    captions: input.captions,
    renderer: "hyperframes",
    ref: rs.payload,
  });
  if (!start.ok) {
    await admin.from("history").update({ status: "failed", error_message: start.error, cost: 0 }).eq("id", hist.id);
    await refundReserved(user.id, "motion", estimate, hist.id);
    return NextResponse.json({ error: `Gagal mula: ${start.error}` }, { status: 502 });
  }
  const { data: cur } = await admin.from("history").select("metadata").eq("id", hist.id).maybeSingle();
  await admin.from("history").update({ task_id: start.callId, metadata: { ...(cur?.metadata || {}), stage: "queued", provider: "modal-motion" } }).eq("id", hist.id);
  return NextResponse.json({ ok: true, id: hist.id, estimate, rate, ref: { id: ref.id, cached: rs.cached, author: rs.author ?? null } });
}
