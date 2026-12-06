import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { tokenMatches, type EditInput } from "@/lib/motion";
import { REF_VERSION, analyzeRef, loadRefStyle, saveRefStyle, type RefFrames, type RefWord } from "@/lib/motion-refstyle";
import { REF_FONTS } from "@/lib/motion-ref";

// POST /api/motion/refstyle — called BY the Modal job of the first "🎯 Tiru Gaya" video with a reference nobody used
// before: the reference's frames (on our storage), words, faces and head line → the vision pass writes its RefDoc →
// saved in the shared cache, so every later client with the same TikTok video skips all of this.
// Auth = the job's per-row plan_token (only Modal has it).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const num = (v: unknown, lo: number, hi: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
};
const OUR_FILE = /^https:\/\/peninglab-content\.s3\.[a-z0-9-]+\.backblazeb2\.com\/refstyle\/[^\s?#]+$/;

export async function POST(req: Request) {
  const t0 = Date.now();
  const b = await req.json().catch(() => ({} as any));
  const id = String(b?.history_id || "");
  const token = String(b?.token || "");
  const ref = b?.ref ?? {};
  const rid = String(ref?.id || "");
  if (!id || !token || !/^\d{15,22}$/.test(rid)) return NextResponse.json({ ok: false, error: "bad request" }, { status: 400 });

  const admin = createAdminClient();
  const { data: row } = await admin.from("history").select("id, tab, status, metadata").eq("id", id).maybeSingle();
  const input = row?.metadata?.input as EditInput | undefined;
  if (!row || row.tab !== "motion" || !tokenMatches(token, row.metadata?.plan_token) || input?.ref?.id !== rid) {
    return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
  }
  if (row.status !== "pending") return NextResponse.json({ ok: false, error: "row not pending" }, { status: 409 });

  // another client's job read the same reference meanwhile
  const have = await loadRefStyle(rid);
  if (have) return NextResponse.json({ ok: true, cached: true, els: have.doc.els.length, sec: have.doc.sections.length });

  const dur = num(ref.dur, 0.5, 600) ?? 0;
  const words: RefWord[] = (Array.isArray(ref.words) ? ref.words : []).slice(0, 2500)
    .map((w: any) => ({ w: String(w?.w ?? "").slice(0, 40), t: Number(w?.t) || 0, ...(Number(w?.e) ? { e: Number(w.e) } : {}) }))
    .filter((w: RefWord) => w.w);
  const frames: RefFrames = {
    sheets: (Array.isArray(ref.frames?.sheets) ? ref.frames.sheets : []).slice(0, 10)
      .filter((s: any) => OUR_FILE.test(String(s?.url || "")))
      .map((s: any) => ({ url: String(s.url), t0: Number(s.t0) || 0, step: Number(s.step) || 1, n: Number(s.n) || 12, cols: Number(s.cols) || 4 })),
    keys: (Array.isArray(ref.frames?.keys) ? ref.frames.keys : []).slice(0, 8)
      .filter((k: any) => OUR_FILE.test(String(k?.url || "")))
      .map((k: any) => ({
        url: String(k.url), t: Number(k.t) || 0,
        // the type the job measured on this frame (OCR + font matching)
        type: (Array.isArray(k.type) ? k.type : []).slice(0, 60)
          .filter((w: any) => typeof w?.text === "string" && w.text && typeof w?.font === "string" && w.font in REF_FONTS)
          .map((w: any) => ({
            text: String(w.text).slice(0, 40), x: Math.round(Number(w.x) || 0), y: Math.round(Number(w.y) || 0), w: Math.round(Number(w.w) || 0),
            h: Math.round(Number(w.h) || 0), font: String(w.font), wt: Number(w.wt) || 400, i: w.i ? 1 : 0, size: Math.round(Number(w.size) || 0),
            c: /^#[0-9A-F]{6}$/i.test(String(w.c)) ? String(w.c) : "#000000", bg: /^#[0-9A-F]{6}$/i.test(String(w.bg)) ? String(w.bg) : "#FFFFFF",
            score: Number(w.score) || 0,
          })),
      })),
  };
  if (!frames.sheets.length) return NextResponse.json({ ok: false, error: "no frames" }, { status: 400 });
  const person = ref.person !== false;

  const res = await analyzeRef({ words, dur, frames, person, desc: String(ref.desc || "").slice(0, 400), deadline: t0 + 270_000 });
  if ("error" in res) return NextResponse.json({ ok: false, error: res.error }, { status: 502 });
  const doc = res.doc;
  // the framing the job measured (face box + head line) — never the vision model's guess
  const f = ref.face;
  const cx = num(f?.cx, 0, 1), cy = num(f?.cy, 0, 1), h = num(f?.h, 0.02, 1), top = num(f?.top, 0.02, 0.9);
  if (person && cx !== null && cy !== null && h !== null) doc.face = { cx, cy, h, ...(top !== null ? { top } : {}) };
  else delete doc.face;

  await saveRefStyle({
    v: REF_VERSION, id: rid, url: String(ref.url || input.ref.url || ""), author: String(ref.author || "").slice(0, 60) || undefined,
    desc: String(ref.desc || "").slice(0, 500) || undefined, dur, words, person,
    sheets: frames.sheets.map((s) => s.url), keys: frames.keys.map((k) => k.url), doc, model: res.model, made_at: new Date().toISOString(),
  });
  const { data: cur } = await admin.from("history").select("metadata").eq("id", id).maybeSingle();
  await admin.from("history").update({
    metadata: { ...(cur?.metadata || {}), ref_read: {
      id: rid, els: doc.els.length, sec: doc.sections.length, verified: !!res.verified, ...(res.vnote ? { vnote: res.vnote } : {}),
      typed: frames.keys.reduce((n, k) => n + (k.type?.length ?? 0), 0), ms: Date.now() - t0,
    } },
  }).eq("id", id);
  return NextResponse.json({ ok: true, els: doc.els.length, sec: doc.sections.length });
}
