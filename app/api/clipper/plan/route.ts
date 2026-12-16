import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { motionCancel, newPlanToken, tokenMatches } from "@/lib/motion";
import { withDeadline } from "@/lib/openrouter";
import { CLIP_REPLAY_MAX_SEC, CLIP_SOURCE_MAX_SEC, CLIPPER_JOB_TAB, cleanOptions, clipHms, clipperAnalysisFee, clipperFees, clipperSplitPlan, directClips, type HeatPoint, type Line } from "@/lib/clipper";
import { refundReserved, reserveCredit } from "@/lib/deduct";
import { alertAiDown } from "@/lib/ai-down-alert";

// POST /api/clipper/plan — called BY the Modal analysis job once it has the transcript + heatmap. Auth = the
// row's plan_token (only Modal has it). The master director (model_motion — Sonnet 5.5) picks the clips here,
// so the admin's model / provider settings apply. { phase: "fee", duration } (earlier in the same job, before the
// GPU work): the length-based part of the analysis fee — see chargeByLength. { phase: "split", duration }: a source
// longer than one analysis (4 h, up to 10 h; a LIVE replay 80 h) — the other parts' cards are made here (splitLong);
// the job then starts each part (a file's part is cut and uploaded first; a replay's part downloads its own pieces) and
// reports it with { phase: "split_started", call_id, url } (or "split_failed").
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
const BUDGET_MS = 270_000;

export async function POST(req: Request) {
  const t0 = Date.now();
  const b = await req.json().catch(() => ({} as any));
  const id = String(b?.history_id || "");
  const token = String(b?.token || "");
  if (!id || !token) return NextResponse.json({ ok: false, error: "history_id + token required" }, { status: 400 });
  const admin = createAdminClient();
  const { data: row } = await admin.from("history").select("id, tab, status, user_id, project_id, task_id, metadata").eq("id", id).maybeSingle();
  if (!row || row.tab !== CLIPPER_JOB_TAB || !tokenMatches(token, row.metadata?.plan_token)) {
    return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
  }
  if (row.status !== "pending") return NextResponse.json({ ok: false, error: "row not pending" }, { status: 409 });
  if (b?.phase === "fee") return chargeByLength(row, Number(b?.duration) || 0);
  if (b?.phase === "split") return splitLong(row, Number(b?.duration) || 0);
  if (b?.phase === "split_started" || b?.phase === "split_failed") return splitReport(row, b);

  const num = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;
  const lines: Line[] = (Array.isArray(b?.segments) ? b.segments : []).slice(0, 20000)
    .map((l: any) => {
      // the speaker (diarization) + audio events at the line, when the analysis has them
      const spk = typeof l?.spk === "string" && /^S\d{1,2}$/.test(l.spk) ? l.spk : undefined;
      const tags = Array.isArray(l?.tags) ? l.tags.map((t: unknown) => String(t ?? "").toUpperCase()).filter((t: string) => /^[A-Z ]{3,16}$/.test(t)).slice(0, 4) : [];
      return { start: num(l?.start), end: num(l?.end), text: String(l?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 400), ...(spk ? { spk } : {}), ...(tags.length ? { tags } : {}) };
    })
    .filter((l: Line) => l.text && l.end > l.start);
  const heatmap: HeatPoint[] = (Array.isArray(b?.heatmap) ? b.heatmap : []).slice(0, 400)
    .map((h: any) => ({ start: num(h?.start), end: num(h?.end), value: Math.max(0, Math.min(1, Number(h?.value) || 0)) }))
    .filter((h: HeatPoint) => h.end > h.start);
  if (lines.length < 3) return NextResponse.json({ ok: false, error: "no transcript" }, { status: 400 });
  const m = b?.meta ?? {};
  const meta = {
    title: m.title ? String(m.title).slice(0, 200) : null,
    channel: m.channel ? String(m.channel).slice(0, 120) : null,
    duration: Number(m.duration) || lines[lines.length - 1].end,
    language: m.language ? String(m.language).slice(0, 8) : null,
  };
  const options = cleanOptions(row.metadata?.options);
  try {
    await admin.from("history").update({ metadata: { ...(row.metadata || {}), stage: "director" } }).eq("id", id);
    const res = await withDeadline(t0 + BUDGET_MS, () => directClips({ meta, heatmap, lines, options, deadline: t0 + BUDGET_MS }));
    return NextResponse.json({ ok: true, summary: res.summary, clips: res.clips, director: res.director, fallback: res.fallback });
  } catch (e: any) {
    // the AI director is down: the analysis fails (fee refunded) and the admins hear about it on WhatsApp
    await alertAiDown(`Clipper (analisa ${id.slice(0, 8)})`, e?.message || "director failed");
    return NextResponse.json({ ok: false, error: e?.message || "director failed" }, { status: 502 });
  }
}

const hhmm = (sec: number) => {
  const m = Math.max(1, Math.round(sec / 60));
  return m >= 60 ? `${Math.floor(m / 60)} jam${m % 60 ? ` ${m % 60} minit` : ""}` : `${m} minit`;
};

/** phase "fee" — the Modal job knows the source's length (before any GPU work): the analysis fee is one block per
 *  started hour (clipperAnalysisFee), and the analyse route held one block. Hold the rest now — atomically, refused
 *  when the balance can't cover it (the job then stops, and settle gives the first block back) — and add it to
 *  metadata.reserved, so a failed / empty analysis refunds all of it. Idempotent: a second call changes nothing. */
async function chargeByLength(row: { id: string; user_id: string; metadata: any }, durationSec: number) {
  const meta = row.metadata || {};
  const held = Number(meta.reserved) || 0;
  if (meta.fee_blocks) return NextResponse.json({ ok: true, fee: held, blocks: meta.fee_blocks, again: true });
  const { blocks, total } = clipperAnalysisFee(await clipperFees(), durationSec);
  const extra = Math.round((total - held) * 100) / 100;
  if (extra > 0 && !(await reserveCredit(row.user_id, "clipper", extra, row.id))) {
    return NextResponse.json({
      ok: false, fee_refused: true,
      error: `Kredit tidak mencukupi untuk menganalisa video sepanjang ${hhmm(durationSec)} — sila top up dan cuba lagi.`,
    }, { status: 402 });
  }
  if (extra < 0) await refundReserved(row.user_id, "clipper", -extra, row.id); // held more than this length costs
  const reserved = Math.round((held + extra) * 100) / 100;
  const { data: saved, error } = await createAdminClient().from("history")
    .update({ cost: reserved, metadata: { ...meta, reserved, fee_blocks: blocks, source_sec: Math.round(durationSec) } })
    .eq("id", row.id).eq("status", "pending").select("id");
  if (error || !saved?.length) {
    // not recorded (or the row just settled): give the extra back so nothing is held that settle won't refund
    if (extra > 0) await refundReserved(row.user_id, "clipper", extra, row.id);
    return NextResponse.json({ ok: true, fee: held, blocks: 1, unsaved: true });
  }
  return NextResponse.json({ ok: true, fee: reserved, blocks });
}

type SplitRow = { id: string; user_id: string; project_id: string | null; task_id: string | null; metadata: any };

/** phase "split" — the source is longer than one analysis (4 h; ≤ 10 h): it is cut on fee-block edges
 *  (clipperSplitPlan), this row keeps part 1 and a card is made for every other part, each with its own token and
 *  the first block of its fee held (the part's job holds the rest by its length, like any analysis). Returns the parts
 *  for the job to cut, upload and start. Idempotent: a repeated call returns the same parts. */
async function splitLong(row: SplitRow, durationSec: number) {
  const admin = createAdminClient();
  const meta = row.metadata || {};
  const name = String(meta.source?.name || "Video").replace(/ · Bahagian \d+\/\d+.*$/, "").slice(0, 120);
  if (meta.split?.of > 1) {
    const { data: kids } = await admin.from("history").select("id, status, task_id, metadata").eq("user_id", row.user_id)
      .eq("tab", CLIPPER_JOB_TAB).eq("metadata->split->>group", row.id);
    const parts = [{ part: 1, start: 0, end: Number(meta.split.end) || 0, history_id: row.id, name: meta.split.name }];
    for (const k of (kids ?? []) as any[]) {
      const sp = k.metadata?.split || {};
      parts.push({ part: sp.part, start: sp.start, end: sp.end, history_id: k.id, name: k.metadata?.source?.name,
        ...(k.status === "pending" && !k.task_id ? { plan_token: k.metadata?.plan_token } : { skip: true }) } as any);
    }
    return NextResponse.json({ ok: true, again: true, parts: parts.sort((a, b) => a.part - b.part) });
  }
  // a LIVE replay ("tiktok": its parts download their own pieces of the playlist) goes further than a video file
  const maxSec = meta.source?.type === "tiktok" ? CLIP_REPLAY_MAX_SEC : CLIP_SOURCE_MAX_SEC;
  if (durationSec > maxSec + 300) return NextResponse.json({ ok: false, error: `Video terlalu panjang (maks ${maxSec / 3600} jam).` }, { status: 400 });
  const fees = await clipperFees();
  const plan = clipperSplitPlan(fees, durationSec);
  const n = plan.length;
  if (n < 2) return NextResponse.json({ ok: true, parts: [{ part: 1, start: 0, end: durationSec, history_id: row.id }] });
  const label = (k: number) => `${name} · Bahagian ${k}/${n} (${clipHms(plan[k - 1].start)}–${clipHms(plan[k - 1].end)})`;
  const first = clipperAnalysisFee(fees, 1).total; // each part's first block, held now like the analyse route does
  const parts: any[] = [{ part: 1, start: 0, end: plan[0].end, history_id: row.id, name: label(1) }];
  for (let k = 2; k <= n; k++) {
    const token = newPlanToken();
    const split = { group: row.id, part: k, of: n, start: plan[k - 1].start, end: plan[k - 1].end };
    const { data: kid, error } = await admin.from("history").insert({
      user_id: row.user_id, project_id: row.project_id, type: "clipper", tab: CLIPPER_JOB_TAB, status: "pending",
      prompt: label(k).slice(0, 200), reference_url: meta.source?.url || null, task_id: null, cost: first,
      metadata: { feature: "clipper-analysis", stage: "queued", source: { type: "upload", url: "", name: label(k) }, options: meta.options,
        plan_token: token, reserved: first, split },
    }).select("id").single();
    if (error || !kid) {
      parts.push({ ...split, history_id: null, skip: true });
      continue;
    }
    if (!(await reserveCredit(row.user_id, "clipper", first, kid.id))) {
      await admin.from("history").update({ status: "failed", cost: 0, error_message: `Kredit tidak mencukupi untuk Bahagian ${k}/${n} — sila top up dan analisa semula bahagian ini.`,
        metadata: { feature: "clipper-analysis", stage: "failed", source: { type: "upload", url: "", name: label(k) }, options: meta.options, reserved: 0, split } }).eq("id", kid.id);
      parts.push({ part: k, start: split.start, end: split.end, history_id: kid.id, skip: true });
      continue;
    }
    parts.push({ part: k, start: split.start, end: split.end, history_id: kid.id, plan_token: token, name: label(k) });
  }
  const { error: upErr } = await admin.from("history").update({
    prompt: label(1).slice(0, 200),
    // the card's title while it runs (source.name) says which part it is, like the other parts' cards
    metadata: { ...meta, source: { ...(meta.source || {}), name: label(1) }, split: { group: row.id, part: 1, of: n, start: 0, end: plan[0].end, name: label(1) } },
  }).eq("id", row.id).eq("status", "pending");
  if (upErr) return NextResponse.json({ ok: false, error: upErr.message }, { status: 500 });
  return NextResponse.json({ ok: true, parts });
}

/** phase "split_started" / "split_failed" — called with the PART's own token once part 1's job has cut, uploaded and
 *  started it (its call id lands in task_id, routed to the same Modal account as part 1), or could not. "started"
 *  writes columns only: the part's own job may already be holding its fee in metadata (phase "fee") at that moment. */
async function splitReport(row: SplitRow, b: any) {
  const admin = createAdminClient();
  const meta = row.metadata || {};
  if (!meta.split?.group || Number(meta.split.part) < 2) return NextResponse.json({ ok: false, error: "not a split part" }, { status: 400 });
  if (b.phase === "split_failed") {
    const { data: flipped } = await admin.from("history").update({
      status: "failed", cost: 0, error_message: `Gagal sediakan bahagian ini: ${String(b?.error || "ralat").slice(0, 200)}`,
      metadata: { ...meta, stage: "failed", reserved: 0 },
    // (a part already started again by itself — settle's automatic retry — keeps running)
    }).eq("id", row.id).eq("status", "pending").is("task_id", null).select("id");
    const held = Number(meta.reserved) || 0;
    if (flipped?.length && held > 0) await refundReserved(row.user_id, "clipper", held, row.id);
    return NextResponse.json({ ok: true });
  }
  const callId = String(b?.call_id || "");
  const url = String(b?.url || "");
  if (!/^fc-[A-Za-z0-9]+$/.test(callId) || !/^https:\/\//.test(url)) return NextResponse.json({ ok: false, error: "call_id + url required" }, { status: 400 });
  const { data: parent } = await admin.from("history").select("task_id").eq("id", meta.split.group).maybeSingle();
  const acc = String(parent?.task_id || "").split("@")[1];
  const taskId = acc ? `${callId}@${acc}` : callId;
  const { data: set, error } = await admin.from("history").update({ task_id: taskId, reference_url: url })
    .eq("id", row.id).eq("status", "pending").is("task_id", null).select("id");
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  // the part was already started again by itself (settle's automatic retry, after waiting too long for part 1):
  // this second run must not race it on the same card
  if (!set?.length) await motionCancel(taskId).catch(() => null);
  return NextResponse.json({ ok: true });
}
