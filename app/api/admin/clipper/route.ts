import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { malaysiaDayToUtcRange } from "@/lib/date-util";
import { motionCheck, type MotionProgress } from "@/lib/motion";
import { CLIPPER_JOB_TAB, CLIPPER_TAB, settleClipperJob } from "@/lib/clipper";

// GET /api/admin/clipper?start=YYYY-MM-DD&end=YYYY-MM-DD — admin CLIPPER monitor (like /api/admin/motion): every
// CLIPPER analysis and every rendered clip (all clients) in the Malaysia-day range — running / done / failed.
// Running analyses are checked on Modal and settled here, the same as the client's own tab does
// (/api/clipper/jobs), so their stage + % are live even when the client has closed the tab.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- rows of JSON-path selections (shapes vary by tab)
type Row = Record<string, any>;

// only the fields the monitor shows (an analysis keeps its whole transcript-derived clip list; a render its plan)
const JOB_COLS = "id, user_id, status, cost, duration, created_at, task_id, error_message, prompt, thumbnail_url, "
  + "source:metadata->source, stage:metadata->>stage, reserved:metadata->>reserved, fee_blocks:metadata->>fee_blocks, "
  + "source_sec:metadata->>source_sec, split:metadata->split, live:metadata->live, a_title:metadata->analysis->>title, "
  + "a_duration:metadata->analysis->>duration, a_cap:metadata->analysis->>caption_source, a_director:metadata->analysis->>director, "
  + "a_plan_error:metadata->analysis->>plan_error, a_clips:metadata->analysis->clips, a_thumb:metadata->analysis->>thumb, "
  + "a_lang:metadata->analysis->>language";
const CLIP_COLS = "id, user_id, status, cost, duration, created_at, task_id, error_message, output_url, prompt, "
  + "clipper:metadata->clipper, render:metadata->render, stage:metadata->>stage, reserved:metadata->>reserved, "
  + "poster:metadata->>poster_url, director:metadata->plan->>director";

async function inRange(tab: string, cols: string, start: string | null, end: string | null): Promise<Row[]> {
  const admin = createAdminClient();
  const PAGE = 1000;
  const out: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    let q = admin.from("history").select(cols).eq("tab", tab).order("created_at", { ascending: false }).range(offset, offset + PAGE - 1);
    if (start) q = q.gte("created_at", malaysiaDayToUtcRange(start, "start"));
    if (end) q = q.lte("created_at", malaysiaDayToUtcRange(end, "end"));
    const { data, error } = await q;
    if (error || !data?.length) break;
    out.push(...(data as unknown as Row[]));
    if (data.length < PAGE) break;
  }
  return out;
}

export async function GET(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { data: me } = await sb.from("profiles").select("is_admin").eq("id", user.id).single();
  if (!me?.is_admin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const url = new URL(req.url);
  const start = url.searchParams.get("start");
  const end = url.searchParams.get("end");
  const admin = createAdminClient();

  let jobs = await inRange(CLIPPER_JOB_TAB, JOB_COLS, start, end);
  // running analyses: check Modal + settle (needs the whole row — settle writes the analysis into metadata)
  const progress: Record<string, MotionProgress | null> = {};
  const pendingIds = jobs.filter((j) => j.status === "pending").map((j) => String(j.id)).slice(0, 60);
  if (pendingIds.length) {
    const { data: full } = await admin.from("history").select("id, user_id, status, task_id, created_at, metadata").in("id", pendingIds);
    await Promise.all(((full ?? []) as Row[]).map(async (r) => {
      const c = r.task_id ? await motionCheck(String(r.task_id)).catch(() => null) : null;
      const s = await settleClipperJob(r as Parameters<typeof settleClipperJob>[0], c ?? undefined).catch(() => null);
      progress[r.id] = s?.progress ?? (c && c.status === "running" ? c.progress ?? null : null);
    }));
    jobs = await inRange(CLIPPER_JOB_TAB, JOB_COLS, start, end);
  }
  const clips = await inRange(CLIPPER_TAB, CLIP_COLS, start, end);

  // clips rendered from each analysis (any date — a client may render days later)
  const rendered = new Map<string, { done: number; total: number }>();
  const ids = jobs.map((j) => String(j.id));
  for (let i = 0; i < ids.length; i += 100) {
    const { data } = await admin.from("history").select("status, job:metadata->clipper->>job_id").eq("tab", CLIPPER_TAB)
      .in("metadata->clipper->>job_id", ids.slice(i, i + 100)).limit(5000);
    for (const r of (data ?? []) as Row[]) {
      const k = String(r.job || "");
      const cur = rendered.get(k) ?? { done: 0, total: 0 };
      cur.total += 1;
      if (r.status === "done") cur.done += 1;
      rendered.set(k, cur);
    }
  }

  const emailById = new Map<string, string>();
  for (let page = 1; ; page++) {
    const { data } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    const users = data?.users ?? [];
    users.forEach((u) => emailById.set(u.id, u.email || ""));
    if (users.length < 1000) break;
  }

  const num = (v: unknown) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const obj = (v: unknown): Row | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : null);
  // Modal account the job ran on ("<call id>@<account>"; plain id = main)
  const account = (t: unknown) => {
    const s = str(t) ?? "";
    if (!s || s.startsWith("motion:")) return null;
    const at = s.lastIndexOf("@");
    return at > 0 ? s.slice(at + 1) : "main";
  };

  // parts 2…n of a split source are stored as "upload" (their own file / pieces): show part 1's source
  const typeOf = new Map(jobs.map((j) => [String(j.id), str(obj(j.source)?.type)]));
  const analyses = jobs.map((j) => {
    const src = obj(j.source) ?? {};
    const split = obj(j.split);
    const p = progress[j.id];
    const fromPart1 = split && Number(split.part) >= 2 ? typeOf.get(String(split.group)) : null;
    return {
      id: j.id,
      email: emailById.get(String(j.user_id)) || "—",
      created_at: j.created_at,
      status: j.status,
      stage: p?.stage ?? str(j.stage),
      pct: num(p?.pct),
      rec: num(p?.rec),
      account: account(j.task_id),
      error: str(j.error_message),
      sourceType: fromPart1 || str(src.type),
      title: str(j.a_title) || str(src.name) || str(j.prompt) || "Video",
      // a link worth opening (a LIVE replay's playlist is not)
      sourceUrl: src.type === "tiktok" ? null : str(src.url),
      split: split && num(split.of) ? { part: num(split.part), of: num(split.of) } : null,
      liveMin: num(obj(j.live)?.max_sec) !== null ? Math.round(Number(obj(j.live)!.max_sec) / 60) : null,
      lengthSec: num(j.a_duration) ?? num(j.source_sec) ?? num(j.duration),
      cost: num(j.cost),
      reserved: num(j.reserved),
      blocks: num(j.fee_blocks),
      clipsFound: Array.isArray(j.a_clips) ? j.a_clips.length : null,
      caption: str(j.a_cap),
      director: str(j.a_director),
      planError: str(j.a_plan_error),
      language: str(j.a_lang),
      thumb: str(j.a_thumb) || str(j.thumbnail_url),
      rendered: rendered.get(String(j.id)) ?? { done: 0, total: 0 },
    };
  });

  const clipRows = clips.map((c) => {
    const k = obj(c.clipper) ?? {};
    const r = obj(c.render) ?? {};
    return {
      id: c.id,
      email: emailById.get(String(c.user_id)) || "—",
      created_at: c.created_at,
      status: c.status,
      stage: str(c.stage),
      account: account(c.task_id),
      error: str(c.error_message),
      title: str(k.title) || str(c.prompt) || "Klip",
      hook: str(k.hook),
      style: str(k.style),
      mode: str(k.mode),
      start: num(k.start),
      end: num(k.end),
      parts: Array.isArray(k.parts) ? k.parts.length : 0,
      sourceTitle: str(k.source_title),
      jobId: str(k.job_id),
      cost: num(c.cost),
      reserved: num(c.reserved),
      duration: num(r.duration_sec) ?? num(c.duration),
      renderSec: num(r.render_sec),
      fallback: !!r.plan_fallback,
      director: str(c.director),
      output: str(c.output_url),
      poster: str(c.poster),
    };
  });

  return NextResponse.json({ analyses, clips: clipRows });
}
