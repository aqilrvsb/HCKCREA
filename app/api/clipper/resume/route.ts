import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { isTabAllowedForUser } from "@/lib/partner-tab-gate";
import { CLIPPER_JOB_TAB, clipperLimits, resumeClipperJob } from "@/lib/clipper";
import { clipperCanResume } from "@/lib/clipper-stage";

// POST /api/clipper/resume { job_id } — "🔄 Sambung semula" on a failed CLIPPER analysis card: the same card starts
// again from the step it reached (its saved transcript → straight to the AI director; its saved copy of the source →
// no download; else the source again — a split part only its own range). The fee is held again like a new analysis
// and given back if it fails. The client's own cards; an admin may resume any client's (charged to that client).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const b = await req.json().catch(() => ({} as any));
  const id = String(b?.job_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Analisa tidak dijumpai." }, { status: 404 });

  const admin = createAdminClient();
  const [{ data: row }, { data: me }] = await Promise.all([
    admin.from("history").select("id, tab, user_id, status, task_id, created_at, error_message, reference_url, metadata").eq("id", id).maybeSingle(),
    sb.from("profiles").select("is_admin").eq("id", user.id).maybeSingle(),
  ]);
  const isAdmin = !!me?.is_admin;
  if (!row || row.tab !== CLIPPER_JOB_TAB || (row.user_id !== user.id && !isAdmin)) {
    return NextResponse.json({ error: "Analisa tidak dijumpai." }, { status: 404 });
  }
  if (row.user_id === user.id && !isAdmin && !(await isTabAllowedForUser(user.id, "clipper"))) {
    return NextResponse.json({ error: "Tab ini tidak tersedia untuk akaun anda." }, { status: 403 });
  }
  if (row.status !== "failed") return NextResponse.json({ error: row.status === "pending" ? "Analisa ini sedang berjalan." : "Analisa ini sudah siap." }, { status: 409 });
  if (!clipperCanResume(row.error_message)) {
    return NextResponse.json({ error: "Analisa ini tidak boleh disambung — masalahnya pada video itu sendiri. Cuba video / link lain." }, { status: 409 });
  }
  // the same limit as a new analysis, on the card owner's running ones
  const [{ count }, { maxAnalyses }] = await Promise.all([
    admin.from("history").select("id", { count: "exact", head: true }).eq("user_id", row.user_id).eq("tab", CLIPPER_JOB_TAB).eq("status", "pending"),
    clipperLimits(),
  ]);
  if ((count ?? 0) >= maxAnalyses) {
    return NextResponse.json({ error: `${maxAnalyses} analisa sedang berjalan — tunggu satu siap dulu.` }, { status: 429 });
  }
  const r = await resumeClipperJob(row as any);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ok: true });
}
