import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { isTabAllowedForUser } from "@/lib/partner-tab-gate";
import { clipPolish } from "@/lib/clipper-polish";
import { getMotionConfig } from "@/lib/motion";
import { HEADLINE_VERSION, applySpelling, enrichHeadlines, fixHeadlineWords, spellPairs, type HeadlinePlan } from "@/lib/motion-headline";
import { fixTranscript } from "@/lib/motion-captions";
import { ingredientShots } from "@/lib/motion-ingredients";
import { cleanParts, clipKey, clipSeed, previewWords, stitchedWords, type PolishHeadline, type PolishRef, type SrcFaces, type TLine } from "@/lib/clipper-preview";
import { coverShots, coverSig, ownClipsOf, rollOf, visualModeOf, type CoverRef } from "@/lib/clipper-cover";
import { clipContext } from "@/lib/clipper";
import { hookSecOf, overlayHeadlines, overlayNoteOf, overlaySig, overlayStyleOf, styleHeadlines } from "@/lib/clipper-overlay";

// POST /api/clipper/preview { job_id, start, end, title?, polish?, faces?, overlay?: { style, note, hook_sec },
//   visual?: { mode, own, roll }, cover? } — the Studio's live preview of one clip (with `cover`, the "Suara sahaja"
//   pictures over the voice are made once per clip and choice, kept on the row for the render):
// its words (from the analysis transcript, clip seconds); with polish, the keyword colours / emoji / zooms (one
// quick AI call per clip, kept on the analysis row — the render reuses it, so the clip comes out the way the
// preview showed it); with faces, the speaker's face 4× a second (Modal clip_faces — the preview keeps captions
// clear of it and frames the speaker, as the render's face track does). Free, like the analysis.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// the polish (~70 s at most), then the client's overlay variant (an AI call + B-roll) in the same request
export const maxDuration = 300;

// one warm instance serves many previews of the same analysis: its transcript is read once
const TRANSCRIPTS = new Map<string, { at: number; lines: TLine[] }>();
type Polished = PolishRef & { hv: number; at: number };
// the polish being made per clip on this instance (job|clip): a second request waits for the same one
const POLISHING = new Map<string, Promise<Polished>>();
// the overlay variants being made (job|clip|style|note)
type Variant = { headlines: PolishHeadline[]; at: number };
const VARIANTS = new Map<string, Promise<Variant | undefined>>();
// the "Suara sahaja" covers being made (job|clip|choice)
const COVERS = new Map<string, Promise<CoverRef | undefined>>();

async function transcript(url: string): Promise<TLine[] | null> {
  const hit = TRANSCRIPTS.get(url);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.lines;
  const r = await fetch(url, { cache: "no-store" }).catch(() => null);
  if (!r?.ok) return null;
  const j = await r.json().catch(() => null);
  if (!Array.isArray(j)) return null;
  if (TRANSCRIPTS.size > 20) TRANSCRIPTS.delete(TRANSCRIPTS.keys().next().value as string);
  TRANSCRIPTS.set(url, { at: Date.now(), lines: j as TLine[] });
  return j as TLine[];
}

/** The speaker's face over one clip of the source (Modal clip_faces, ≤ 100 s), or undefined. */
async function sourceFaces(url: string, start: number, end: number): Promise<(SrcFaces & { at: number }) | undefined> {
  const cfg = await getMotionConfig({ work: "clipper" });
  if (!cfg) return undefined;
  const r = await fetch(`${cfg.api_url}/faces`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: cfg.secret, url, start, end }),
    signal: AbortSignal.timeout(100_000),
  }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  if (!j?.ok || !Array.isArray(j.faces)) return undefined;
  return { w: Number(j.w) || 0, h: Number(j.h) || 0, faces: j.faces.slice(0, 600), at: Date.now() };
}

export async function POST(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await isTabAllowedForUser(user.id, "clipper"))) {
    return NextResponse.json({ error: "Tab ini tidak tersedia untuk akaun anda." }, { status: 403 });
  }
  const b = await req.json().catch(() => ({} as any));
  const jobId = String(b?.job_id || "");
  let start = Number(b?.start), end = Number(b?.end);
  // a stitched clip (2–4 moments): its parts in play order; start / end = their span
  const parts = cleanParts(b?.parts, Infinity);
  if (parts) { start = Math.min(...parts.map((p) => p.start)); end = Math.max(...parts.map((p) => p.end)); }
  const clipDur = parts ? parts.reduce((a, p) => a + p.end - p.start, 0) : end - start;
  if (!/^[0-9a-f-]{36}$/i.test(jobId) || !Number.isFinite(start) || !Number.isFinite(end) || clipDur < 3 || clipDur > 130) {
    return NextResponse.json({ error: "Klip tidak sah." }, { status: 400 });
  }
  const admin = createAdminClient();
  const { data: job } = await admin.from("history").select("id, user_id, status, metadata").eq("id", jobId).maybeSingle();
  if (!job || job.user_id !== user.id || (job as any).metadata?.feature !== "clipper-analysis" || job.status !== "done") {
    return NextResponse.json({ error: "Analisa tidak dijumpai." }, { status: 404 });
  }
  const url = String((job as any).metadata?.analysis?.transcript_url || "");
  const lines = url.startsWith("https://") ? await transcript(url) : null;
  if (!lines) return NextResponse.json({ error: "Transkrip analisa ini tiada — pratonton tak dapat dibuat." }, { status: 409 });
  const { words, aligned } = parts ? stitchedWords(lines, parts) : previewWords(lines, start, end);

  const key = clipKey(start, end);
  const meta = (job as any).metadata ?? {};
  let ref = (meta.previews ?? {})[key] as (PolishRef & { at?: number }) | undefined;
  if (ref && (!Array.isArray(ref.headlines) || (ref as { hv?: number }).hv !== HEADLINE_VERSION)) ref = undefined; // older headline logic: polish again
  let fx = (meta.preview_faces ?? {})[key] as (SrcFaces & { at?: number }) | undefined;
  const mediaUrl = String(meta.analysis?.media_url || "");
  const context = clipContext(meta.analysis, start, end);
  const language = meta.analysis?.language === "en" ? "en" as const : "ms" as const;
  // the polish and the caption corrections side by side: the preview shows the corrected captions (the render
  // applies these same corrections) and no headline carries a misheard word
  const makePolish = (): Promise<Polished> => Promise.all([
    clipPolish(words.map((w, i) => ({ i, ...w })), clipDur, String(b?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 90), Date.now() + 90_000, context),
    fixTranscript(words.map((w, i) => ({ i, w: w.w })), context || undefined, language).catch(() => [] as [number, string][]),
    // every ingredient the speaker names gets its picture on that word (required)
    ingredientShots(words, context || String(b?.title ?? ""), { deadline: Date.now() + 70_000 }).catch(() => []),
  ]).then(async ([p, fixes, ing]) => {
    const raw = words.map((w) => w.w);
    // the caption fixes, then the pictures and one spelling check of the headline words side by side (a merged /
    // misheard token never shows big; the check adds no wait)
    const fixedHeads = fixHeadlineWords(p.headlines, raw, fixes);
    const [enriched, pairs] = await Promise.all([
      enrichHeadlines(fixedHeads, context || String(b?.title ?? ""), words.map((w, i) => ({ w: fixes.find((f) => f[0] === i)?.[1] ?? w.w, t: w.t }))).catch(() => fixedHeads),
      spellPairs(fixedHeads, context || String(b?.title ?? ""), Date.now() + 45_000).catch(() => new Map<string, string>()),
    ]);
    const headlines = applySpelling(enriched, pairs);
    const shots = ing.map((s) => ({ at: s.at, to: s.to, label: s.label, query: s.query, candidates: s.candidates }));
    return { words: raw, keywords: p.keywords, zooms: p.zooms, headlines, fixes, shots, hv: HEADLINE_VERSION, at: Date.now() };
  });
  // one polish per clip: the Studio preview and the Overlay editor ask at the same time — they share it
  const pkey = `${jobId}|${key}`;
  let polishing: Promise<Polished> | undefined;
  if (b?.polish && !ref && words.length >= 8) {
    polishing = POLISHING.get(pkey);
    if (!polishing) {
      polishing = makePolish().finally(() => POLISHING.delete(pkey));
      POLISHING.set(pkey, polishing);
    }
  }
  // the client's overlay choices (Studio "Gaya overlay" / "Arahan overlay"): the headlines in that layout / written
  // with their instructions — made once per clip and choice (with polish), kept beside the polish for the render.
  // Made beside the polish: with instructions they don't wait for it (written from the words; the polish's set is only
  // their fallback), a layout alone moves the polish's set once it is there.
  const style = overlayStyleOf(b?.overlay?.style);
  const note = overlayNoteOf(b?.overlay?.note);
  const sig = overlaySig(style, note);
  const refFits = !!ref && ref.words.length === words.length && Array.isArray(ref.headlines);
  let variantP: Promise<Variant | undefined> | undefined;
  if (sig && b?.polish && words.length >= 8 && (polishing || (refFits && !ref!.variants?.[sig]))) {
    const vkey = `${pkey}|${sig}`;
    variantP = VARIANTS.get(vkey);
    if (!variantP) {
      const fx0 = new Map(refFits && Array.isArray(ref!.fixes) ? ref!.fixes : []);
      variantP = overlayHeadlines({
        base: polishing ? polishing.then((p) => (p.headlines ?? []) as HeadlinePlan[]) : (ref!.headlines ?? []) as HeadlinePlan[],
        words: words.map((w, i) => ({ i, w: fx0.has(i) ? String(fx0.get(i)) : w.w, t: w.t })), duration: clipDur,
        title: String(b?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 90), context, style, note,
        hookSec: hookSecOf(b?.overlay?.hook_sec), deadline: Date.now() + 90_000,
      }).then((h) => ({ headlines: h as PolishHeadline[], at: Date.now() })).catch(() => undefined).finally(() => VARIANTS.delete(vkey));
      VARIANTS.set(vkey, variantP);
    }
  }
  // "🎙️ Suara sahaja": the pictures over the voice — made once per clip and choice ("🔄" = another roll), kept on the row
  const vmode = visualModeOf(b?.visual?.mode);
  const own = ownClipsOf(b?.visual?.own);
  const csig = coverSig(vmode, own, rollOf(b?.visual?.roll));
  const coverAll = ((meta.preview_covers ?? {})[key] ?? {}) as Record<string, CoverRef>;
  let coverRef: CoverRef | undefined = csig && coverAll[csig]?.words?.length === words.length ? coverAll[csig] : undefined;
  let coverP: Promise<CoverRef | undefined> | undefined;
  if (csig && !coverRef && b?.cover && words.length >= 3 && (vmode !== "own" || own.length)) {
    const ckey = `${pkey}|${csig}`;
    coverP = COVERS.get(ckey);
    if (!coverP) {
      const fx0 = new Map(refFits && Array.isArray(ref!.fixes) ? ref!.fixes : []);
      coverP = coverShots({
        words: words.map((w, i) => ({ ...w, w: fx0.has(i) ? String(fx0.get(i)) : w.w })), mode: vmode, own, roll: rollOf(b?.visual?.roll),
        seed: clipSeed(jobId, start, end), title: String(b?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 90), context, deadline: Date.now() + 80_000,
      }).then((shots) => (shots.length ? { words: words.map((w) => w.w), shots, at: Date.now() } : undefined))
        .catch(() => undefined).finally(() => COVERS.delete(ckey));
      COVERS.set(ckey, coverP);
    }
  }
  const [polished, newFx, made, madeCover] = await Promise.all([
    polishing ?? Promise.resolve(undefined),
    b?.faces && !fx && mediaUrl.startsWith("https://")
      ? (parts
        // a stitched clip: each part's faces, in seconds from the clip's start (the timeline maps them like a plain clip's)
        ? Promise.all(parts.map((p) => sourceFaces(mediaUrl, p.start, p.end))).then((got) => {
          const ok = got.filter(Boolean) as (SrcFaces & { at: number })[];
          if (!ok.length) return undefined;
          return { w: ok[0].w, h: ok[0].h, at: Date.now(),
            faces: got.flatMap((g, k) => (g?.faces ?? []).map((f) => ({ ...f, t: Math.round((f.t + parts[k].start - start) * 100) / 100 }))).slice(0, 600) };
        })
        : sourceFaces(mediaUrl, start, end))
      : Promise.resolve(undefined),
    variantP ?? Promise.resolve(undefined),
    coverP ?? Promise.resolve(undefined),
  ]);
  if (madeCover) {
    coverRef = madeCover;
    // kept per clip (the newest 6 choices), merged into the row's latest metadata (≤ 3 tries, like the variants)
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: cur } = await admin.from("history").select("metadata").eq("id", jobId).maybeSingle();
      const m = (cur?.metadata as any) ?? {};
      const mine = ((m.preview_covers ?? {})[key] ?? {}) as Record<string, CoverRef>;
      if (mine[csig]?.at === madeCover.at) break;
      if (attempt > 0) await new Promise((res) => setTimeout(res, 150 + Math.random() * 350));
      const kept = Object.fromEntries(Object.entries({ ...mine, [csig]: madeCover }).sort((x, y) => (y[1].at ?? 0) - (x[1].at ?? 0)).slice(0, 6));
      const all = Object.fromEntries(Object.entries({ ...(m.preview_covers ?? {}), [key]: kept })
        .sort((x, y) => Math.max(0, ...Object.values(y[1] as Record<string, CoverRef>).map((c) => c.at ?? 0)) - Math.max(0, ...Object.values(x[1] as Record<string, CoverRef>).map((c) => c.at ?? 0)))
        .slice(0, 30));
      await admin.from("history").update({ metadata: { ...m, preview_covers: all } }).eq("id", jobId);
    }
  }
  let newRef = polished;
  if (newRef || newFx) {
    // kept on the analysis row (the newest 40 clips) — read fresh so a parallel preview isn't lost
    const { data: cur } = await admin.from("history").select("metadata").eq("id", jobId).maybeSingle();
    const m = (cur?.metadata as any) ?? {};
    // a polish another request (another server) stored meanwhile stands: what the preview shows is what renders
    const prior = (m.previews ?? {})[key] as Polished | undefined;
    if (newRef && prior && prior.hv === HEADLINE_VERSION && Array.isArray(prior.headlines) && prior.at !== newRef.at) {
      ref = prior;
      newRef = undefined;
    } else {
      ref = newRef ?? ref;
    }
    fx = newFx ?? fx;
    const newest = <T extends { at?: number }>(all: Record<string, T>) =>
      Object.fromEntries(Object.entries(all).sort((x, y) => (y[1].at ?? 0) - (x[1].at ?? 0)).slice(0, 40));
    await admin.from("history").update({
      metadata: {
        ...m,
        ...(newRef ? { previews: newest({ ...(m.previews ?? {}), [key]: newRef }) } : {}),
        ...(newFx ? { preview_faces: newest({ ...(m.preview_faces ?? {}), [key]: newFx }) } : {}),
      },
    }).eq("id", jobId);
  }
  // the polish was made on these very words; a transcript read differently (rare) drops it rather than misplace it
  // an older cache (made before the headlines) is made again, so every clip gets them
  const fits = ref && ref.words.length === words.length && Array.isArray(ref.headlines);
  // the AI's caption corrections in the words (each keeps its timing; the client's own edits go on top)
  const fixes = new Map(fits && Array.isArray(ref!.fixes) ? ref!.fixes : []);
  const shown = fixes.size ? words.map((w, i) => (fixes.has(i) ? { ...w, w: String(fixes.get(i)) } : w)) : words;

  let variant = sig && fits ? ref!.variants?.[sig] : undefined;
  if (made && fits && !variant) {
    // the analysis row's metadata is one JSON value: two previews saving at once (another layout, the Overlay editor)
    // can overwrite each other — read back, and merge again when ours is gone (≤ 3 tries), so a variant isn't made twice
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: cur } = await admin.from("history").select("metadata").eq("id", jobId).maybeSingle();
      const m = (cur?.metadata as any) ?? {};
      const prior = (m.previews ?? {})[key] as Polished | undefined;
      // kept only on the polish it was made from (another server's polish won meanwhile: made again for that one)
      if (!prior || prior.at !== (ref as Polished).at) break;
      variant = made;
      if (prior.variants?.[sig]) break; // saved (by this request, or the same variant by another)
      if (attempt > 0) await new Promise((res) => setTimeout(res, 150 + Math.random() * 350));
      const kept = Object.fromEntries(Object.entries({ ...(prior.variants ?? {}), [sig]: made })
        .sort((x, y) => (y[1].at ?? 0) - (x[1].at ?? 0)).slice(0, 6));
      await admin.from("history").update({ metadata: { ...m, previews: { ...(m.previews ?? {}), [key]: { ...prior, variants: kept } } } }).eq("id", jobId);
    }
  }
  // until the variant is made, the AI's set moved into the chosen layout (no new pictures yet)
  const heads = !fits ? [] : !sig ? ref!.headlines : variant ? variant.headlines : styleHeadlines(ref!.headlines ?? [], style);
  return NextResponse.json({
    ok: true, words: shown, aligned, autofixed: fixes.size,
    keywords: fits ? ref!.keywords : [], zooms: fits ? ref!.zooms : [], headlines: heads, shots: fits ? ref!.shots ?? [] : [],
    // with a choice the client made, "polished" waits for its headlines too (the Studio then asks with polish)
    polished: !!fits && (!sig || !!variant || !!b?.polish),
    faces: fx ? { w: fx.w, h: fx.h, faces: fx.faces } : null, faced: !!fx,
    // "Suara sahaja": the shots on the clip's words (null = none yet); `covered` = nothing more to make for this choice
    cover: coverRef ? coverRef.shots : null, covered: !csig || !!coverRef || (!!b?.cover && !coverP),
  });
}
