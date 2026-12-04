import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { isTabAllowedForUser } from "@/lib/partner-tab-gate";
import { motionStart, newPlanToken, siteUrl } from "@/lib/motion";
import { hasEnoughCredits, refundReserved, reserveCredit } from "@/lib/deduct";
import { CLIPPER_JOB_TAB, cleanLiveMinutes, cleanOptions, cleanSource, clipperAnalysisFee, clipperFees, clipperLimits, clipperYoutubeAuth } from "@/lib/clipper";

// POST /api/clipper/analyze { source: {type, url, name?}, options, live?: {minutes}, project_id? } — CLIPPER step 1: a
// Modal job reads the video (title, transcript, "most replayed"), the director picks the clips. A TikTok LIVE on now
// ("tiktoklive") is recorded first for live.minutes (or until it ends / the client stops it), then analysed the same
// way. The fee (clipper_pricing.analysis, RM1 per started hour of source) is held at the start for the first hour,
// the rest by the job once it knows the length, and all of it is given back when the analysis fails; ≤ 10 at a time
// per client (clipperLimits).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BAD_LINK: Record<string, string> = {
  youtube: "Pautan YouTube tidak sah — tampal pautan video (youtube.com/watch?v=… atau youtu.be/…).",
  gdrive: "Pautan Google Drive tidak sah — tampal pautan fail (drive.google.com/file/d/…).",
  upload: "Upload video dahulu.",
  tiktok: "Link TikTok LIVE tidak sah — tampal link LIVE yang sedang berjalan (tiktok.com/@nama/live, link Share, atau @nama), atau link replay dari butang \"Ambil link LIVE\".",
  tiktoklive: "Link LIVE tidak sah — tampal link LIVE yang sedang berjalan (tiktok.com/@nama/live, link Share, atau @nama).",
};

export async function POST(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await isTabAllowedForUser(user.id, "clipper"))) {
    return NextResponse.json({ error: "Tab ini tidak tersedia untuk akaun anda." }, { status: 403 });
  }
  const b = await req.json().catch(() => ({} as any));
  const type = String(b?.source?.type || "");
  const src = cleanSource(type, b?.source?.url, b?.source?.name);
  if (!src) return NextResponse.json({ error: BAD_LINK[type] || "Pilih sumber video." }, { status: 400 });
  const options = cleanOptions(b?.options);
  // a LIVE on now: how long to record (seconds)
  const live = src.type === "tiktoklive" ? { max_sec: cleanLiveMinutes(b?.live?.minutes) * 60 } : undefined;

  const admin = createAdminClient();
  const [{ count }, { maxAnalyses }] = await Promise.all([
    admin.from("history").select("id", { count: "exact", head: true }).eq("user_id", user.id).eq("tab", CLIPPER_JOB_TAB).eq("status", "pending"),
    clipperLimits(),
  ]);
  if ((count ?? 0) >= maxAnalyses) {
    return NextResponse.json({ error: `${maxAnalyses} analisa sedang berjalan — tunggu satu siap dulu.` }, { status: 429 });
  }

  const planToken = newPlanToken();
  const projectId = typeof b?.project_id === "string" && /^[0-9a-f-]{36}$/i.test(b.project_id) ? b.project_id : null;
  // one block (an hour of source) is held now; the job holds the rest once it knows the length (/api/clipper/plan
  // phase "fee"). A LIVE on now must afford the length chosen, or the recording would be wasted.
  const fees = await clipperFees();
  const fee = fees.analysis;
  if (live && !(await hasEnoughCredits(user.id, clipperAnalysisFee(fees, live.max_sec).total))) {
    return NextResponse.json({ error: "Kredit tidak mencukupi untuk rakaman sepanjang itu — pilih masa lebih pendek atau top up." }, { status: 402 });
  }
  const { data: row, error } = await admin.from("history").insert({
    user_id: user.id,
    project_id: projectId,
    type: "clipper",
    tab: CLIPPER_JOB_TAB,
    status: "pending",
    prompt: (src.name || src.url).slice(0, 200),
    reference_url: src.url,
    task_id: null,
    cost: fee,
    metadata: { feature: "clipper-analysis", stage: "queued", source: src, options, ...(live ? { live } : {}), plan_token: planToken, reserved: fee },
  }).select("id").single();
  if (error || !row) return NextResponse.json({ error: error?.message || "Gagal cipta analisa" }, { status: 500 });
  // the analysis fee, held now (the RPC refuses when the balance can't cover it)
  if (!(await reserveCredit(user.id, "clipper", fee, row.id))) {
    await admin.from("history").delete().eq("id", row.id);
    return NextResponse.json({ error: "Kredit tidak mencukupi — sila top up.", needed: fee }, { status: 402 });
  }

  const start = await motionStart({
    flow: "clip-analyze",
    history_id: row.id,
    user_id: user.id,
    source: { type: src.type, url: src.url, name: src.name },
    options,
    plan_url: `${siteUrl()}/api/clipper/plan`,
    vision_url: `${siteUrl()}/api/clipper/vision`,
    plan_token: planToken,
    ...(src.type === "youtube" ? { yt_auth: await clipperYoutubeAuth() } : {}),
    ...(live ? { live } : {}),
  });
  if (!start.ok) {
    await admin.from("history").update({ status: "failed", error_message: `Gagal mula analisa: ${start.error}`, cost: 0,
      metadata: { feature: "clipper-analysis", stage: "failed", source: src, options, ...(live ? { live } : {}), plan_token: planToken, reserved: 0 } }).eq("id", row.id);
    await refundReserved(user.id, "clipper", fee, row.id);
    return NextResponse.json({ error: `Gagal mula analisa: ${start.error}` }, { status: 502 });
  }
  await admin.from("history").update({
    task_id: start.callId,
    metadata: { feature: "clipper-analysis", stage: "queued", source: src, options, ...(live ? { live } : {}), plan_token: planToken, provider: "modal-motion", reserved: fee },
  }).eq("id", row.id);
  return NextResponse.json({ ok: true, id: row.id });
}
