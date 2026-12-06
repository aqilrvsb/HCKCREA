import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { AI_DOWN_RETRIES, extractJson, tokenMatches, type EditInput } from "@/lib/motion";
import { directEdit, directionSummary, type ProDirection } from "@/lib/motion-director";
import { getSetting } from "@/lib/settings";
import { fixTranscript } from "@/lib/motion-captions";
import { orChat, withDeadline } from "@/lib/openrouter";
import { HOOK_SOUND_COUNT } from "@/lib/motion-hook-sounds";
import { clipPolish } from "@/lib/clipper-polish";
import { alignWords, clipPicks, coverOnWords, overlayMediaOf, reusePolish, userCaptionFixes, withOverlayMedia, type CoverShot } from "@/lib/clipper-preview";
import { coverShots } from "@/lib/clipper-cover";
import { applySpelling, enrichHeadlines, fixPlanText, spellPairs, type HeadlinePlan } from "@/lib/motion-headline";
import { overlayHeadlines } from "@/lib/clipper-overlay";
import { ingredientShots, type IngredientShot } from "@/lib/motion-ingredients";
import { alertAiDown } from "@/lib/ai-down-alert";
import { directRef, loadRefStyle } from "@/lib/motion-refstyle";

type PlanWord = { i: number; w: string; t: number; e?: number };

/** CLIPPER "🎙️ Suara sahaja": the pictures over the clip's voice — the ones the Studio preview showed (moved onto these
 *  words), else made now. [] = the speaker shows (the choice is off, or nothing was found). */
async function clipCover(input: EditInput | undefined, words: PlanWord[], deadline: number): Promise<CoverShot[]> {
  const v = input?.clip?.visual;
  if (!v || (v.mode !== "broll" && v.mode !== "own")) return [];
  const shown = coverOnWords(v.cover, words);
  if (shown?.length) return shown;
  return coverShots({
    words, mode: v.mode, own: v.own ?? [], roll: v.roll ?? 0, seed: input?.clip?.seed ?? 0,
    title: input?.clip?.title ?? "", context: input?.clip?.topic || input?.clip?.title || "", deadline,
  }).catch(() => []);
}

/** CLIPPER "captions" mode: the clip with its hook title and creator captions — no AI edit plan (no stickers,
 *  scenes or B-roll), so it renders fast and stays true to the source; "polish" adds keyword colours / emoji,
 *  punch-in zooms and a progress bar. */
async function clipCaptionPlan(input: EditInput, words: PlanWord[], duration: number, deadline: number) {
  // the clip's seed (render route) makes "AI pilih" the same look the Studio preview showed
  const seed = Number.isInteger(input.clip?.seed) ? (input.clip!.seed as number) : Math.floor(Math.random() * 2 ** 32);
  const picks = clipPicks(seed, input.locks?.captionLook, input.clip?.hook_pin);
  const polish = input.clip?.polish !== false && input.captions !== false;
  // the polish the preview made (keyword colours, zooms, the required headlines), moved onto this render's words;
  // afresh when it doesn't fit or there was none — the headlines are made even with the keyword polish off
  const reused = input.clip?.polish_ref ? reusePolish(input.clip.polish_ref, words) : null;
  const topicText = input.clip?.topic || input.clip?.title || "";
  // the client's overlay choice the Studio preview didn't make yet: made here — with their instructions the headlines
  // are written again beside the polish (the AI's own set is only their fallback, not searched for pictures first)
  const ov = input.clip?.overlay;
  const ovTodo = !!ov && !ov.ready && (ov.style !== "ai" || !!ov.note);
  const polishing = !reused || !reused.headlines.length ? clipPolish(words, duration, input.clip?.title ?? "", deadline, input.clip?.topic ?? "") : Promise.resolve(null);
  const noted = ovTodo && ov!.note
    ? overlayHeadlines({
      base: polishing.then((p) => (p?.headlines ?? reused?.headlines ?? []) as HeadlinePlan[]), words, duration, title: input.clip?.title ?? "",
      context: topicText, style: ov!.style, note: ov!.note, hookSec: input.clip?.hook_sec, deadline,
    }).catch(() => null)
    : Promise.resolve(null);
  // the ingredient pictures the preview showed (pinned) — else found now, beside the polish
  const [fresh, ingFresh, notedHeads] = await Promise.all([
    polishing,
    reused?.hasShots ? Promise.resolve(null)
      : ingredientShots(words, input.clip?.topic || input.clip?.title || "", { deadline: deadline + 15_000 }).catch(() => [] as IngredientShot[]),
    noted,
  ]);
  const shots = reused?.hasShots ? reused.shots
    : (ingFresh ?? []).map((s) => ({ at: s.at, to: s.to, label: s.label, query: s.query, candidates: s.candidates }));
  const broll = shots.filter((s) => s.candidates?.[0])
    .map((s) => ({ at: s.at, ...(s.to ? { to: s.to } : {}), layout: "full" as const, kind: "photo" as const, label: s.label, query: s.query ?? s.label, candidates: s.candidates, must: true }));
  const keywords = !polish ? [] : reused?.keywords.length ? reused.keywords : fresh?.keywords ?? [];
  const zooms = !polish ? [] : reused?.zooms.length ? reused.zooms : fresh?.zooms ?? [];
  // fresh headlines (no Studio preview to reuse): their pictures and their spelling check side by side, like the preview
  const freshHeads = fresh?.headlines ?? [];
  // (headlines reused from an older preview still pass the final text check: no vulgar word on screen)
  let picked = notedHeads?.length ? notedHeads
    : reused?.headlines.length ? applySpelling(reused.headlines, new Map<string, string>())
    : await Promise.all([
      enrichHeadlines(freshHeads, topicText, words).catch(() => freshHeads),
      spellPairs(freshHeads, topicText, deadline + 15_000).catch(() => new Map<string, string>()),
    ]).then(([heads, pairs]) => applySpelling(heads, pairs));
  // a layout alone (or instructions that failed): the set moved into it, every panel with its picture
  if (ovTodo && !notedHeads?.length) {
    const base = picked;
    picked = await overlayHeadlines({
      base: base as HeadlinePlan[], words, duration, title: input.clip?.title ?? "", context: topicText, style: ov!.style, note: "",
      hookSec: input.clip?.hook_sec, deadline: Math.max(deadline, Date.now() + 50_000),
    }).catch(() => base as HeadlinePlan[]);
  }
  // the client's own overlay (Studio "🎬 Overlay"): corrected words and / or their B-roll in place of the AI's
  const own = input.clip?.broll_fix ?? [];
  // first the Studio's B-roll (every panel), then this clip's own per-panel choices on top
  picked = withOverlayMedia(picked as HeadlinePlan[], overlayMediaOf(input.clip?.overlay_media), seed);
  const headlines = picked.map((h, i) => {
    const f = own.find((x) => x.i === i);
    if (!f) return h;
    return {
      ...h,
      ...(f.lead !== undefined ? { lead: f.lead } : {}), ...(f.big ? { big: f.big.toUpperCase() } : {}), ...(f.box !== undefined ? { box: f.box } : {}),
      ...(f.url && h.kind !== "over" ? { media: f.video ? "video" as const : "photo" as const, candidates: [f.url], credit: undefined } : {}),
    };
  });
  return {
    // the client's 5 / 7 s hook (else the renderer's default)
    hook: input.clip?.hook ? { text: input.clip.hook, ...(input.clip.hook_sec ? { to: input.clip.hook_sec } : {}) } : null,
    accent: "#FFD93B",
    mood: "upbeat" as const,
    captions: { on: input.captions !== false, style: input.locks?.captionLook === "tiktok" ? "tiktok" : "pop", pos: input.captionPos ?? "low", maxWords: 3 },
    overlays: [], zooms, broll, facts: [], keywords, headlines,
    // the client's closing CTA (Studio): the yellow basket or the LIVE, over the last ~3 s
    ...(input.ctaKind === "bag" || input.ctaKind === "live"
      ? { cta: { at: Math.max(0, duration - 3.2), text: input.ctaKind === "live" ? "Jom masuk LIVE" : "Tekan beg kuning", kind: input.ctaKind } } : {}),
    music: !!input.music,
    energy: "gempak",
    ...(input.sfx && input.clip?.hook ? { hookSound: seed % HOOK_SOUND_COUNT } : {}),
    direction: {
      ...picks,
      end_card: "none", progress: polish && duration > 35 ? "bar" : "none", fx: "light", captions: "big", camera: "calm",
    },
    director: reused ? "clipper-captions (preview polish)" : "clipper-captions",
  };
}

// POST /api/motion/plan — called BY the Modal Edit Video job once it has the
// (jump-cut) transcript. Auth = the per-row plan_token minted at submit (only
// Modal has it). Runs the director (model_motion cascade) + Serper Google
// image/fact grounding here, so admin's provider/fallback/search settings
// apply, and returns the full edit plan for the render.
//   mode "fixes" — 2-step flow, step 1: caption spelling fixes only (fast)
//   mode "plan"  — step 2: the director only (the words were fixed in step 1
//                  and reviewed by the client)
//   no mode      — both, side by side (one-shot render)
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
// Leaves room for the history update + response inside maxDuration (and
// under Modal's 290 s request timeout).
const PLAN_BUDGET_MS = 265_000;

export async function POST(req: Request) {
  const b = await req.json().catch(() => ({} as any));
  const id = String(b?.history_id || "");
  const token = String(b?.token || "");
  if (!id || !token) return NextResponse.json({ ok: false, error: "history_id + token required" }, { status: 400 });

  const admin = createAdminClient();
  const { data: row } = await admin.from("history").select("id, user_id, tab, status, metadata").eq("id", id).maybeSingle();
  // Motion edits, and CLIPPER clips (rendered by the same pipeline)
  if (!row || (row.tab !== "motion" && row.tab !== "clipper") || !tokenMatches(token, row.metadata?.plan_token)) {
    return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
  }
  if (row.status !== "pending") return NextResponse.json({ ok: false, error: "row not pending" }, { status: 409 });

  const duration = Math.max(0.5, Number(b?.duration) || 0);
  const words = (Array.isArray(b?.words) ? b.words : [])
    .slice(0, 3000)
    .map((w: any, i: number) => ({ i, w: String(w?.w ?? "").slice(0, 40), t: Number(w?.t) || 0, e: Number(w?.e) || undefined }))
    .filter((w: any) => w.w);

  const t0 = Date.now();
  const mode = b?.mode === "fixes" || b?.mode === "plan" ? b.mode : "both";
  const input = row.metadata?.input as EditInput;
  if (mode === "fixes") {
    const ai = await withDeadline(t0 + PLAN_BUDGET_MS, () =>
      fixTranscript(words.map((w: { i: number; w: string }) => ({ i: w.i, w: w.w })), input?.product || undefined, input?.language)).catch(() => [] as [number, string][]);
    // CLIPPER: the client's own caption corrections (Studio editor) come first; the AI's fill in the rest
    const mine = input?.clip?.caption_fix ? userCaptionFixes(input.clip.caption_fix, words) : [];
    const taken = new Set(mine.map((f) => f[0]));
    // CLIPPER: the corrections the Studio preview showed come next — and the render's own AI only guesses words the
    // preview didn't have, so the clip reads exactly as previewed
    const ref = input?.clip?.polish_ref;
    let auto: [number, string][] = [];
    let aiLeft = ai;
    if (ref?.words?.length && Array.isArray(ref.fixes)) {
      auto = (ref.fixes.length ? userCaptionFixes({ words: ref.words, fix: ref.fixes }, words) : []).filter((f) => !taken.has(f[0]));
      for (const f of auto) taken.add(f[0]);
      const seen = new Set(alignWords(ref.words, words.map((w: { w: string }) => w.w)).filter((j) => j >= 0));
      aiLeft = ai.filter((f) => !seen.has(f[0]));
    }
    const fixes = [...mine, ...auto, ...aiLeft.filter((f) => !taken.has(f[0]))];
    const { data: cur } = await admin.from("history").select("metadata").eq("id", id).maybeSingle();
    await admin.from("history").update({ metadata: { ...(cur?.metadata || {}), caption_fixes: fixes.slice(0, 40) } }).eq("id", id);
    return NextResponse.json({ ok: true, fixes });
  }
  // "🎯 Tiru Gaya": the shared reference analysis → the same design on this client's words (MotionRef renders it)
  if (input?.ref?.id) {
    const ref = await loadRefStyle(input.ref.id);
    if (!ref) return NextResponse.json({ ok: false, error: "rujukan belum dibaca" }, { status: 502 });
    const res = await directRef({ ref, words, dur: duration, product: input.product, note: input.instructions, deadline: t0 + PLAN_BUDGET_MS });
    if ("error" in res) {
      const tries = Number(row?.metadata?.ai_retry) || 0;
      if (tries >= AI_DOWN_RETRIES || !row?.metadata?.start_payload) await alertAiDown(`Motion Tiru Gaya (video ${id.slice(0, 8)}, cubaan ${tries + 1})`, res.error);
      return NextResponse.json({ ok: false, error: res.error }, { status: 502 });
    }
    const doc = res.doc;
    if (input.captions === false) doc.captions = { ...doc.captions, on: false };
    const { data: cur } = await admin.from("history").select("metadata").eq("id", id).maybeSingle();
    await admin.from("history").update({
      metadata: {
        ...(cur?.metadata || {}), stage: "render",
        plan: { tiru: ref.id, look: doc.name ?? null, els: doc.els.map((e) => e.k), sections: doc.sections.length, words: words.length, director: res.model ?? null, ms: Date.now() - t0 },
        transcript: words.map((w: { w: string }) => w.w).join(" ").slice(0, 4000),
      },
    }).eq("id", id);
    return NextResponse.json({ ok: true, plan: { ref: doc, captions: { on: doc.captions.on !== false }, fixes: [] } });
  }
  // CLIPPER "captions" mode: no director — the clip, its hook and the captions
  if (input?.clip?.mode === "captions") {
    const [plan, cover] = await Promise.all([clipCaptionPlan(input, words, duration, t0 + 90_000), clipCover(input, words, t0 + 90_000)]);
    const { data: cur } = await admin.from("history").select("metadata").eq("id", id).maybeSingle();
    await admin.from("history").update({
      metadata: { ...(cur?.metadata || {}), stage: "render", plan: { hook: plan.hook, words: words.length, director: plan.director, direction: plan.direction,
        keywords: plan.keywords.length, zooms: plan.zooms.length, ms: Date.now() - t0,
        // the overlays as rendered (layout : punch : picture or not) — admin can see the client's overlay choice landed
        heads: plan.headlines.map((h) => `${h.kind}:${h.big}:${(h as { candidates?: string[] }).candidates?.[0] ? "pic" : "none"}`.slice(0, 60)),
        ...(input.clip?.visual && input.clip.visual.mode !== "speaker" ? { cover: `${input.clip.visual.mode}:${cover.length}` } : {}) } },
    }).eq("id", id);
    return NextResponse.json({ ok: true, plan: { ...plan, fixes: [], ...(cover.length ? { cover } : {}) } });
  }
  // Caption spelling fixes are returned even when the director fails, so the
  // captions-only fallback still reads in the video's language.
  let fixing: Promise<[number, string][]> = Promise.resolve([]);
  try {
    const context = input?.product || undefined;
    // Director + caption spelling clean-up run side by side (no added wait).
    // Every AI call inside honours PLAN_BUDGET_MS, so a slow provider ends in a
    // leaner plan — never in Vercel killing the request (Modal would then fall
    // back to captions only).
    if (mode === "both") {
      fixing = withDeadline(t0 + PLAN_BUDGET_MS, () =>
        fixTranscript(words.map((w: any) => ({ i: w.i, w: w.w })), context, input?.language)).catch(() => [] as [number, string][]);
    }
    // Rendered on HyperFrames (the admin switch, or a job that asked for it): the director also
    // decides the PRO finish, told what this client's last edits looked like so this one differs
    const rendererSetting = await getSetting<{ renderer?: string }>("motion_renderer").catch(() => null);
    const pro = b?.renderer === "hyperframes" || row.metadata?.renderer === "hyperframes" || rendererSetting?.renderer === "hyperframes";
    let recent: string[] = [];
    if (pro && row.user_id) {
      const { data: past } = await admin.from("history").select("metadata->plan->direction")
        .eq("user_id", row.user_id).eq("tab", "motion").neq("id", id).order("created_at", { ascending: false }).limit(12);
      recent = (past ?? []).map((r: any) => directionSummary(r?.direction as ProDirection)).filter((x): x is string => !!x).slice(0, 5);
    }
    const covering = clipCover(input, words, t0 + 120_000);
    const [rawPlan, fixes] = await withDeadline(t0 + PLAN_BUDGET_MS, () => Promise.all([
      directEdit({ words, duration, input, hasFace: b?.has_face !== false, pro, recent }),
      fixing,
    ]));
    const cover = await covering;
    // the director wrote from the raw transcript: the fixer's corrections reach every text it shows too (its own
    // spelling check of those texts ran beside the picture searches, inside directEdit)
    const plan = fixes.length ? fixPlanText(rawPlan, words.map((w: { w: string }) => w.w), fixes) : rawPlan;
    // CLIPPER styled clip: the client's hook length, and every headline in their overlay layout (their instructions
    // already went to the director)
    if (input?.clip) {
      if (input.clip.hook_sec && plan.hook) plan.hook = { ...plan.hook, to: input.clip.hook_sec };
      // the client's pinned-hook choice overrides the director's
      if (typeof input.clip.hook_pin === "boolean" && plan.direction) plan.direction = { ...plan.direction, hook_pin: input.clip.hook_pin };
      const ov = input.clip.overlay;
      if (ov && ov.style !== "ai" && plan.headlines?.length) {
        const heads = plan.headlines;
        plan.headlines = await withDeadline(t0 + PLAN_BUDGET_MS, () => overlayHeadlines({
          base: heads, words, duration, title: input.clip?.title ?? "", context: input.clip?.topic || input.clip?.title || "",
          style: ov.style, note: "", hookSec: input.clip?.hook_sec, deadline: Math.min(t0 + PLAN_BUDGET_MS, Date.now() + 60_000),
        })).catch(() => heads);
      }
      // the client's Studio B-roll in every panel
      const media = overlayMediaOf(input.clip.overlay_media);
      if (media.length && plan.headlines?.length) plan.headlines = withOverlayMedia(plan.headlines, media, Number(input.clip.seed) || 0);
    }
    const { data: cur } = await admin.from("history").select("metadata").eq("id", id).maybeSingle();
    await admin
      .from("history")
      .update({
        metadata: {
          ...(cur?.metadata || {}),
          stage: "render",
          plan: {
            hook: plan.hook, overlays: plan.overlays.length, zooms: plan.zooms.length, broll: plan.broll.length,
            facts: plan.facts.map((f) => `${f.text} (${f.source})`), keywords: plan.keywords.length,
            rehook: plan.rehook?.text ?? null, cta: plan.cta?.text ?? null, words: words.length, ms: Date.now() - t0,
            ...(plan.guard ? { guard: plan.guard } : {}),
            brand: plan.brand ?? null,
            broll_src: plan.broll.map((b) => { try { return new URL(b.candidates[0]).hostname; } catch { return null; } }),
            broll_kinds: plan.broll.map((b) => b.kind ?? "photo"),
            ...(plan.beats ? { beats: plan.beats.slice(0, 24) } : {}),
            broll_must: plan.broll.filter((b) => b.must).length,
            broll_q: plan.broll.map((b) => `${b.must ? "!" : ""}${b.about ?? ""}:${b.query}`.slice(0, 70)),
            head_q: (plan.headlines ?? []).map((h) => `${h.kind}:${h.about ?? ""}:${h.query ?? ""}:${h.candidates?.length ? "pic" : "none"}`.slice(0, 80)),
            stickers: plan.overlays.filter((o) => o.t === "gif").map((o) => (o.src ? "giphy" : "emoji-fallback")),
            caption_fixes: (mode === "plan" ? cur?.metadata?.caption_fixes ?? [] : fixes).slice(0, 40),
            uploads: input?.productImages?.length ?? 0,
            director: plan.director ?? null, // which provider/model wrote the plan
            ...(plan.direction ? { direction: plan.direction } : {}), // the PRO finish it chose (HyperFrames)
            ...(input?.clip?.visual && input.clip.visual.mode !== "speaker" ? { cover: `${input.clip.visual.mode}:${cover.length}` } : {}),
            // AI Auto: what the director chose for this video (admin monitor)
            ...(plan.look ? {
              look: plan.look, angle: plan.angle ?? null, hook_sound: plan.hookSound ?? null, music: plan.music ?? null,
              mood: plan.mood, captions: plan.captions.style, accent: plan.accent,
            } : {}),
          },
          transcript: words.map((w: any) => w.w).join(" ").slice(0, 4000),
        },
      })
      .eq("id", id);
    return NextResponse.json({ ok: true, plan: { ...plan, fixes, ...(cover.length ? { cover } : {}) } });
  } catch (e: any) {
    // No plan: Modal stops the video with an error and the credit comes back (no captions-only video, no GRSAI
    // stand-in — the owner's call, 2026-11-11); the admins hear about it on WhatsApp
    const fixes = await fixing.catch(() => [] as [number, string][]);
    // the video starts again by itself (lib/motion retryAiDown, up to AI_DOWN_RETRIES times) and a retry nearly always
    // works (2026-12-03: 3 of 3) — the admins hear only when the last try failed too (the credit comes back then)
    const tries = Number(row?.metadata?.ai_retry) || 0;
    if (tries >= AI_DOWN_RETRIES || !row?.metadata?.start_payload) {
      await alertAiDown(`Motion (video ${id.slice(0, 8)}, cubaan ${tries + 1})`, e?.message || "plan failed");
    }
    return NextResponse.json({ ok: false, error: e?.message || "plan failed", fixes }, { status: 502 });
  }
}
