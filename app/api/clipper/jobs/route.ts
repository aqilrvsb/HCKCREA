import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { motionCheck, type MotionProgress } from "@/lib/motion";
import { CLIPPER_JOB_TAB, CLIPPER_TAB, clipSourceKey, settleClipperJob } from "@/lib/clipper";
import { clipperCanResume } from "@/lib/clipper-stage";

// GET /api/clipper/jobs?project_id= — the client's CLIPPER analyses (newest first). Pending ones are checked on
// Modal and settled right here, so the list updates within seconds of the director finishing.
// DELETE /api/clipper/jobs?id= — remove one analysis.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const COLS = "id, user_id, status, task_id, created_at, error_message, prompt, thumbnail_url, duration, project_id, metadata";

export async function GET(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const projectId = url.searchParams.get("project_id");
  const admin = createAdminClient();
  let q = admin.from("history").select(COLS).eq("user_id", user.id).eq("tab", CLIPPER_JOB_TAB).order("created_at", { ascending: false }).limit(20);
  if (projectId && /^[0-9a-f-]{36}$/i.test(projectId)) q = q.eq("project_id", projectId);
  const { data: rows, error } = await q;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const progress: Record<string, MotionProgress | null> = {};
  const pending = (rows ?? []).filter((r: any) => r.status === "pending");
  if (pending.length) {
    await Promise.all(pending.map(async (r: any) => {
      const c = r.task_id ? await motionCheck(r.task_id).catch(() => null) : null;
      const s = await settleClipperJob(r, c ?? undefined).catch(() => null);
      progress[r.id] = s?.progress ?? (c && c.status === "running" ? c.progress ?? null : null);
    }));
  }
  const fresh = pending.length
    ? (await admin.from("history").select(COLS).in("id", (rows ?? []).map((r: any) => r.id)).order("created_at", { ascending: false })).data ?? rows
    : rows;
  // each analysis's rendered clips (History rows on the clipper tab): status chips + the ZIP
  const jobIds = (fresh ?? []).filter((r: any) => r.status === "done").map((r: any) => r.id);
  const renders: Record<string, { id: string; status: string; url: string | null; title: string; start: number | null }[]> = {};
  if (jobIds.length) {
    const { data: rr } = await admin.from("history").select("id, status, output_url, prompt, metadata->clipper")
      .eq("user_id", user.id).eq("tab", CLIPPER_TAB).in("metadata->clipper->>job_id", jobIds).order("created_at", { ascending: true }).limit(400);
    for (const r of (rr ?? []) as any[]) {
      const j = r.clipper?.job_id;
      if (!j) continue;
      (renders[j] ??= []).push({ id: r.id, status: r.status, url: r.output_url ?? null, title: r.prompt || "Klip", start: r.clipper?.start ?? null });
    }
  }
  // ── originality guard: every moment of the same source video the client already rendered (any analysis of it),
  //    so the Studio can warn before a clip reuses one (TikTok "unoriginal content") ──
  type Used = { start: number; end: number; parts?: { start: number; end: number }[]; at: string; job: string };
  const usedBySource: Record<string, Used[]> = {};
  const keyOfJob = new Map<string, string>();
  for (const r of (fresh ?? []) as any[]) { const k = clipSourceKey(r.metadata); if (k) keyOfJob.set(r.id, k); }
  if (keyOfJob.size) {
    const { data: all } = await admin.from("history").select("status, created_at, metadata->clipper")
      .eq("user_id", user.id).eq("tab", CLIPPER_TAB).neq("status", "failed").order("created_at", { ascending: false }).limit(1500);
    const rows2 = (all ?? []) as any[];
    // renders of analyses not on this page: their source key from the render (newer) or their analysis row
    const missing = [...new Set(rows2.filter((r) => r.clipper?.job_id && !r.clipper?.source_key && !keyOfJob.has(r.clipper.job_id)).map((r) => r.clipper.job_id))].slice(0, 200);
    if (missing.length) {
      const { data: js } = await admin.from("history").select("id, metadata->source, metadata->analysis->video_id, metadata->analysis->media_url").in("id", missing);
      for (const j of (js ?? []) as any[]) { const k = clipSourceKey({ source: j.source, analysis: { video_id: j.video_id, media_url: j.media_url } }); if (k) keyOfJob.set(j.id, k); }
    }
    for (const r of rows2) {
      const c = r.clipper;
      const k = c?.source_key || keyOfJob.get(c?.job_id);
      if (!k || !Number.isFinite(Number(c?.start)) || !Number.isFinite(Number(c?.end))) continue;
      (usedBySource[k] ??= []).push({ start: Number(c.start), end: Number(c.end), ...(Array.isArray(c.parts) && c.parts.length >= 2 ? { parts: c.parts } : {}),
        at: r.created_at, job: String(c.job_id || "") });
    }
  }
  return NextResponse.json({
    jobs: (fresh ?? []).map((r: any) => ({
      renders: renders[r.id] ?? [],
      // moments of this video already rendered (this analysis or another one of the same video), newest first
      used: (usedBySource[keyOfJob.get(r.id) ?? ""] ?? []).slice(0, 300),
      id: r.id,
      status: r.status,
      stage: progress[r.id]?.stage ?? r.metadata?.stage ?? null,
      pct: progress[r.id]?.pct ?? null,
      // a TikTok LIVE on now: the chosen length, and while recording the seconds recorded so far
      live: r.metadata?.live ? { max_sec: Number(r.metadata.live.max_sec) || 0, stop_at: r.metadata.live.stop_at ?? null } : null,
      rec: typeof progress[r.id]?.rec === "number" ? progress[r.id]!.rec : null,
      error: r.error_message,
      // a failed card that "🔄 Sambung semula" can start again from where it got to
      canResume: r.status === "failed" && clipperCanResume(r.error_message),
      // started again (by the client / an admin) or retried by itself after a hiccup
      resumed: Number(r.metadata?.resumed) || 0,
      autoResumed: Number(r.metadata?.auto_resumed) || 0,
      created_at: r.created_at,
      source: r.metadata?.source ?? null,
      options: r.metadata?.options ?? null,
      analysis: r.metadata?.analysis ?? null,
    })),
  });
}

export async function DELETE(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const id = new URL(req.url).searchParams.get("id") || "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "id required" }, { status: 400 });
  const { error } = await createAdminClient().from("history").delete().eq("id", id).eq("user_id", user.id).eq("tab", CLIPPER_JOB_TAB);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
