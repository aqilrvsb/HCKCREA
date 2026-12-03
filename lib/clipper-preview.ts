// CLIPPER live preview — shared by the Studio preview (browser), /api/clipper/preview and the clip render's plan
// (/api/motion/plan), so the preview and the final clip make the same choices: the same "AI pilih" caption look,
// hook style and font (seeded by the clip), and the same keyword colours / zooms (one polish call, reused by the
// render). The timeline steps mirror modal_motion.py (_cold_open, _clip_segments, _remap_words) closely enough
// for a preview; the render stays the source of truth.

export type PWord = { w: string; t: number; e: number };
/** a transcript line of an analysis (B2 transcript.json); "wt" = its words' [start, end] (newer analyses) */
export type TLine = { start: number; end: number; text: string; spk?: string; wt?: [number, number][] };
export type PolishKeyword = { i: number; color: string; emoji?: string };
export type PolishZoom = { at: string; to?: string; scale: number };
/** a required headline layout (lib/motion-headline.ts HeadlinePlan, kept to what the browser needs) */
export type PolishHeadline = {
  kind: "over" | "split" | "pip"; at: string | number; to?: string | number; lead: string; big: string; box?: string;
  query?: string; media?: "video" | "photo"; candidates?: string[];
};
/** the polish made for a preview, kept on the analysis row and reused by the render; `fixes` = the AI's caption
 *  corrections of these words (index → word), shown in the preview and applied by the render the same way */
export type PolishRef = { words: string[]; keywords: PolishKeyword[]; zooms: PolishZoom[]; headlines?: PolishHeadline[]; fixes?: [number, string][]; shots?: PolishShot[];
  /** the headlines in the client's overlay choices (lib/clipper-overlay overlaySig "style|note" → its headlines) */
  variants?: Record<string, { headlines: PolishHeadline[]; at: number }> };
/** a full-frame picture of an ingredient the speaker names (pinned: it always shows, on that word) */
export type PolishShot = { at: string; to?: string; label: string; query?: string; candidates: string[] };

// ── the client's overlay choices (Studio, client request 2026-12-03) — lib/clipper-overlay writes the headlines ──
/** "Gaya overlay": every headline in one layout, or "ai" (the usual mix) */
export type OverlayStyle = "ai" | "over" | "split" | "pip";
/** how long the hook title stays (seconds) */
export const HOOK_SECS = [3, 5, 7] as const;
export type HookSec = (typeof HOOK_SECS)[number];
export const overlayStyleOf = (v: unknown): OverlayStyle => (v === "over" || v === "split" || v === "pip" ? v : "ai");
/** "Arahan overlay": the client's own instructions for the headlines (≤ 300 characters) */
export const overlayNoteOf = (v: unknown): string =>
  (typeof v === "string" ? v : "").replace(/[<>{}]/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
export const hookSecOf = (v: unknown): HookSec => (Number(v) === 5 ? 5 : Number(v) === 7 ? 7 : 3);
/** The hook's end (seconds) for the renderer — undefined keeps its default (≈ 2.4 s: the "3 saat" choice). */
export const hookTo = (sec: number | undefined): number | undefined => (sec === 5 || sec === 7 ? sec : undefined);
/** The key a headline variant is kept under ("" = the AI's own mix: no variant). */
export const overlaySig = (style: OverlayStyle, note: string) => (style === "ai" && !note ? "" : `${style}|${note}`);

// ── "🎙️ Suara sahaja" (client request 2026-12-03): the clip's voice under other pictures, so many posts made from one
//    LIVE recording don't look alike (TikTok "unoriginal content"). lib/clipper-cover writes the shots; the renderer
//    (MotionEditPro props.cover) plays them full-frame over the speaker's video, the voice stays. ──
/** "speaker" = the speaker on camera (as before); "broll" = stock footage matched to what is said; "own" = the
 *  client's own videos (product shots, anything) cut across the clip */
export type VisualMode = "speaker" | "broll" | "own";
export const visualModeOf = (v: unknown): VisualMode => (v === "broll" || v === "own" ? v : "speaker");
/** one of the client's own videos (our storage) and its length in seconds */
export type OwnClip = { url: string; dur: number };
export const MAX_OWN_CLIPS = 6;
export const ownClipsOf = (v: unknown): OwnClip[] => (Array.isArray(v) ? v : [])
  .map((x) => ({ url: String((x as OwnClip)?.url || ""), dur: Math.max(0, Number((x as OwnClip)?.dur) || 0) }))
  .filter((x) => /^https:\/\/[^\s"'<>]+$/.test(x.url) && x.url.length < 600)
  .slice(0, MAX_OWN_CLIPS);
export const rollOf = (v: unknown) => Math.max(0, Math.min(999, Math.floor(Number(v) || 0)));
/** "Gaya overlay" → "B-roll sendiri" (client request via the owner, 2026-12-03): pictures / videos the client uploads
 *  once in the Studio, shown in the B-roll panel (split / pip) of every headline of every clip — each clip starts at
 *  another one. A panel the clip's own overlay editor gave its own B-roll keeps it. Our storage only. */
export type OverlayMedia = { url: string; video?: boolean };
export const MAX_OVERLAY_MEDIA = 10;
const OWN_STORAGE = /^https:\/\/peninglab-content\.s3\.[a-z0-9-]+\.backblazeb2\.com\/(clipper-uploads|motion-images|motion-uploads|motion-broll)\/[^\s?#"'<>]+$/;
export const overlayMediaOf = (v: unknown): OverlayMedia[] => {
  const seen = new Set<string>();
  return (Array.isArray(v) ? v : [])
    .map((x) => ({ url: String((x as OverlayMedia)?.url || "").slice(0, 600), video: (x as OverlayMedia)?.video === true }))
    .filter((x) => OWN_STORAGE.test(x.url) && !seen.has(x.url) && !!seen.add(x.url))
    .slice(0, MAX_OVERLAY_MEDIA)
    .map((x) => (x.video ? x : { url: x.url }));
};
/** The clip's headlines with the client's Studio B-roll in their panels (an "over" headline has none): the k-th panel
 *  takes media[(seed + k) % n] — the clip's seed, so the preview and the render pick the same. */
export function withOverlayMedia<H extends { kind: string; media?: "video" | "photo"; candidates?: string[] }>(heads: H[], media: OverlayMedia[], seed: number): H[] {
  if (!media.length) return heads;
  const off = Math.abs(Math.floor(Number(seed) || 0)) % media.length;
  let k = 0;
  return heads.map((h) => {
    if (h.kind === "over") return h;
    const m = media[(off + k++) % media.length];
    return { ...h, media: m.video ? "video" : "photo", candidates: [m.url], credit: undefined, query: undefined };
  });
}
/** One shot of the cover: from its word ("wN" on the clip's words; the first shot always opens the clip) to the next
 *  shot. `from`: where an own video starts (seconds); `q`: the stock search it came from. */
export type CoverShot = { at: string; src: string; video: boolean; from?: number; q?: string };
/** the cover made for a clip and a choice, kept on the analysis row (`words` = the words it was made on) */
export type CoverRef = { words: string[]; shots: CoverShot[]; at: number };
/** The key a cover is kept under ("" = the speaker: no cover). `roll` = "🔄 Tukar B-roll" presses (another pick). */
export const coverSig = (mode: VisualMode, own: OwnClip[], roll: number) =>
  (mode === "speaker" ? "" : mode === "own" ? `own|${roll}|${own.map((o) => o.url.slice(-24)).join(",")}` : `broll|${roll}`);

/** The cover's shots moved onto other words (index map from alignWords / a timeline); a shot whose word is gone
 *  joins the one before it. */
export function mapCover(shots: CoverShot[], near: (i: number) => number): CoverShot[] {
  const out: CoverShot[] = [];
  for (const [k, s] of shots.entries()) {
    const a = k === 0 ? Math.max(0, near(0)) : near(Number(/^w(\d+)/.exec(s.at)?.[1] ?? -1));
    if (a < 0 || (out.length && Number(out[out.length - 1].at.slice(1)) >= a)) continue;
    out.push({ ...s, at: `w${k === 0 ? 0 : a}` });
  }
  return out;
}

/** Every headline in the chosen layout. A panel (split ↔ pip) keeps its picture; an "over" made into a panel has none
 *  yet (lib/clipper-overlay finds it — candidates undefined); a panel made into an "over" drops its picture. */
export function styleHeadlines<T extends { kind: "over" | "split" | "pip"; query?: string; media?: "video" | "photo"; candidates?: string[] }>(heads: T[], style: OverlayStyle): T[] {
  if (style === "ai") return heads;
  return heads.map((h) => {
    if (h.kind === style) return h;
    if (style === "over") {
      const rest: Record<string, unknown> = { ...h, kind: "over" };
      for (const k of ["query", "media", "candidates", "about", "credit"]) delete rest[k];
      return rest as unknown as T;
    }
    if (h.kind !== "over") return { ...h, kind: style };
    const rest: Record<string, unknown> = { ...h, kind: style, query: "", media: "video" };
    delete rest.candidates;
    return rest as unknown as T;
  });
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** The key a clip's preview data is stored under (start / end as the render route rounds them). */
export const clipKey = (start: number, end: number) => `${(Math.round(start * 100) / 100).toFixed(2)}-${(Math.round(end * 100) / 100).toFixed(2)}`;

/** FNV-1a over the clip's identity: the seed of its "random" picks (caption look, hook style, font, the look). */
export function clipSeed(jobId: string, start: number, end: number): number {
  const s = `${jobId}|${clipKey(start, end)}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
const pickBy = <T>(seed: number, salt: number, xs: readonly T[]): T => xs[(Math.imul((seed ^ Math.imul(salt, 0x9e3779b1)) >>> 0, 0x85ebca6b) >>> 0) % xs.length];

// (the owner's reference looks — editorial twice: the most common look of the 106 references, 2026-12-03)
const AUTO_LOOKS = ["hormozi", "karaoke", "beast", "popline", "fill", "sweep", "editorial", "editorial", "luxe", "minimal", "pastel"] as const;
const HOOK_STYLES = ["headline", "slam", "blocks", "editorial"] as const;
const FONTS = ["montserrat", "archivo", "anton"] as const;

/** "AI pilih": the clip's caption look, hook style and font — the same in the preview and the render. */
export function clipPicks(seed: number, captionLook?: string | null, hookPin?: boolean) {
  return {
    caption_look: captionLook && captionLook !== "tiktok" ? captionLook : pickBy(seed, 1, AUTO_LOOKS),
    hook_style: pickBy(seed, 2, HOOK_STYLES),
    font: pickBy(seed, 3, FONTS),
    // the pinned hook title (the reference set's most common hook): the client's Studio choice, else half the clips
    hook_pin: typeof hookPin === "boolean" ? hookPin : pickBy(seed, 4, [true, false] as const),
  };
}
/** Studio "Tajuk hook kekal di atas": auto (the AI's pick per clip) / on / off → the override for clipPicks. */
export type HookPinChoice = "auto" | "on" | "off";
export const hookPinOf = (v: unknown): HookPinChoice => (v === "on" || v === "off" ? v : "auto");
export const hookPinBool = (c: HookPinChoice): boolean | undefined => (c === "on" ? true : c === "off" ? false : undefined);

// ── stitched clips (2–4 moments of the video in one clip, research 2026-12-03) ──
/** one moment of a stitched clip (source seconds); a stitched clip plays its parts in order (the first opens on the hook) */
export type ClipPart = { start: number; end: number };
export const MAX_PARTS = 4;
/** A clip's moments: its parts when stitched (≥ 2), else its one range. */
export const clipParts = (c: { start: number; end: number; parts?: ClipPart[] | null }): ClipPart[] =>
  (Array.isArray(c.parts) && c.parts.length >= 2 ? c.parts : [{ start: c.start, end: c.end }]);
export const isStitched = (c: { parts?: ClipPart[] | null }) => Array.isArray(c.parts) && c.parts.length >= 2;
/** How long the clip plays (the parts' lengths added up). */
export const clipLength = (c: { start: number; end: number; parts?: ClipPart[] | null }) =>
  clipParts(c).reduce((a, p) => a + Math.max(0, p.end - p.start), 0);
/** Seconds two clips share (any of their parts). */
export function partsOverlap(a: { start: number; end: number; parts?: ClipPart[] | null }, b: { start: number; end: number; parts?: ClipPart[] | null }): number {
  let n = 0;
  for (const x of clipParts(a)) for (const y of clipParts(b)) n += Math.max(0, Math.min(x.end, y.end) - Math.max(x.start, y.start));
  return n;
}
/** Parts from a client / model: 2–4 ranges inside the source (each ≥ 2 s, none overlapping), in play order — else null. */
export function cleanParts(raw: unknown, dur: number): ClipPart[] | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const out: ClipPart[] = [];
  for (const p of raw.slice(0, MAX_PARTS)) {
    const s = Math.max(0, Number((p as ClipPart)?.start)), e = Math.min(dur || Infinity, Number((p as ClipPart)?.end));
    if (!Number.isFinite(s) || !Number.isFinite(e) || e - s < 2) return null;
    if (out.some((q) => Math.min(q.end, e) - Math.max(q.start, s) > 0.3)) return null;
    out.push({ start: Math.round(s * 100) / 100, end: Math.round(e * 100) / 100 });
  }
  return out.length >= 2 ? out : null;
}

/** A stitched clip's words on its own timeline (part after part); `bounds` = where each part starts on it. */
export function stitchedWords(lines: TLine[], parts: ClipPart[]): { words: PWord[]; aligned: boolean; bounds: number[] } {
  const words: PWord[] = [];
  const bounds: number[] = [];
  let aligned = true, acc = 0;
  for (const p of parts) {
    bounds.push(r3(acc));
    const got = previewWords(lines, p.start, p.end);
    aligned &&= got.aligned;
    for (const w of got.words) words.push({ w: w.w, t: r3(w.t + acc), e: r3(w.e + acc) });
    acc += p.end - p.start;
  }
  return { words, aligned, bounds };
}

/** The preview timeline of a stitched clip: each part on its own (pauses cut like any clip), one after another — a
 *  jump cut at every join. Segments are in seconds from `clipStart` (the earliest part), like a plain clip's. */
export function stitchedTimeline(words: PWord[], parts: ClipPart[], clipStart: number, o: { jumpcut: boolean; aligned: boolean }): Timeline {
  const segs: Timeline["segs"] = [];
  const tw: Timeline["words"] = [];
  const cuts: number[] = [];
  let acc = 0, at = 0;
  parts.forEach((p, k) => {
    const len = p.end - p.start;
    const idx: number[] = [];
    const ws: PWord[] = [];
    words.forEach((w, i) => { if (w.t >= acc - 0.01 && w.t < acc + len) { idx.push(i); ws.push({ w: w.w, t: r3(w.t - acc), e: r3(Math.min(len, w.e - acc)) }); } });
    const tl = previewTimeline(ws, len, { flash: null, jumpcut: o.jumpcut, aligned: o.aligned });
    if (k > 0) cuts.push(r3(at));
    for (const sg of tl.segs) segs.push({ a: r3(p.start - clipStart + sg.a), b: r3(p.start - clipStart + sg.b), at: r3(at + sg.at) });
    for (const c of tl.cuts) cuts.push(r3(at + c));
    for (const w of tl.words) tw.push({ ...w, t: r3(w.t + at), e: r3(w.e + at), si: idx[w.si] ?? w.si });
    acc += len;
    at += tl.dur;
  });
  return { segs, words: tw, dur: r3(at), cuts: [...new Set(cuts)].sort((a, b) => a - b), flashAt: null };
}

/** The clip's cold open as the render route accepts it (source seconds), or null. */
export function clipFlash(c: { start: number; end: number; flash?: { start: number; end: number } | null }, coldOpen: boolean) {
  const fs0 = Number(c.flash?.start), fe0 = Number(c.flash?.end);
  return coldOpen && Number.isFinite(fs0) && Number.isFinite(fe0) && fs0 >= c.start + 2 && fe0 <= c.end + 0.5 && fe0 - fs0 >= 0.8
    ? { start: Math.round(fs0 * 100) / 100, end: Math.round(Math.min(fe0, fs0 + 3.2) * 100) / 100 } : null;
}

/** The clip's words (clip seconds) from the analysis transcript: each line's own word timings when it has them,
 *  else the line's time shared out by word length. */
export function previewWords(lines: TLine[], start: number, end: number): { words: PWord[]; aligned: boolean } {
  const out: PWord[] = [];
  let aligned = true;
  for (const ln of lines) {
    if (!(ln && ln.end > start && ln.start < end)) continue;
    const toks = String(ln.text || "").split(/\s+/).filter(Boolean);
    if (!toks.length) continue;
    let tm: [number, number][];
    if (Array.isArray(ln.wt) && ln.wt.length === toks.length) {
      tm = ln.wt.map((x) => [Number(x[0]) || 0, Number(x[1]) || 0]);
    } else {
      aligned = false;
      const span = Math.max(0.2, ln.end - ln.start);
      const wts = toks.map((t) => Math.max(2, t.length) + 1);
      const sum = wts.reduce((a, b) => a + b, 0);
      let acc = 0;
      tm = wts.map((x) => {
        const a = ln.start + (acc / sum) * span;
        acc += x;
        return [a, ln.start + (acc / sum) * span - 0.02];
      });
    }
    toks.forEach((w, k) => {
      const [t, e] = tm[k];
      if (t < start - 0.05 || t >= end) return;
      out.push({ w, t: r3(Math.max(0, t - start)), e: r3(Math.max(t + 0.05, Math.min(end, e)) - start) });
    });
  }
  return { words: out, aligned };
}

// ── the clip's timeline: cold open + shortened pauses (modal_motion.py _cold_open / _clip_segments) ──
type SW = PWord & { si: number; teaser?: boolean };
const FILLER = /^(e+r+m*|e+m+|a{2,}h*|a+h+|u+h+|u+m+|h+m+|m{2,}|e+h+|uh|um)$/;
const wnorm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const isFiller = (w: string) => {
  const n = wnorm(w);
  return !!n && FILLER.test(n) && n !== "eh" && n !== "ehh";
};

function coldOpen(words: SW[], dur: number, fs: number, fe: number) {
  const sents: SW[][] = [];
  let cur: SW[] = [];
  for (const w of words) {
    cur.push(w);
    if (/[.!?…]$/.test(w.w)) {
      sents.push(cur);
      cur = [];
    }
  }
  if (cur.length) sents.push(cur);
  const ov = (s: SW[]) => Math.min(s[s.length - 1].e, fe) - Math.max(s[0].t, fs);
  const best = sents.length ? sents.reduce((a, b) => (ov(b) > ov(a) ? b : a)) : [];
  const inside = best.length && ov(best) > 0.3 && sents.length > 1
    ? best.filter((w) => w.t >= best[best.length - 1].e - 4.0)
    : words.filter((w) => w.t >= fs - 0.2 && w.e <= fe + 0.35);
  if (inside.length < 2 || !dur) return null;
  const a = Math.max(0, inside[0].t - 0.08), b = Math.min(dur, inside[inside.length - 1].e + 0.15);
  return b - a >= 0.8 && b - a <= 4.5 ? { fs: a, fe: b, inside } : null;
}

export type Timeline = {
  /** what plays: clip seconds [a, b) at timeline second `at` */
  segs: { a: number; b: number; at: number; teaser?: boolean }[];
  /** the caption words on the timeline; si = the word's index in the clip's words */
  words: (PWord & { si: number; teaser?: boolean })[];
  dur: number;
  /** timeline seconds where one kept piece joins the next (the composition's jump-cut beat) */
  cuts: number[];
  /** timeline second of the white flash after the cold open (null: none) */
  flashAt: number | null;
};

export function previewTimeline(words: PWord[], clipDur: number, o: { flash?: { start: number; end: number } | null; jumpcut: boolean; aligned: boolean }): Timeline {
  const src: SW[] = words.map((w, si) => ({ ...w, si }));
  let teaser = 0, fs = 0;
  let vw: SW[] = src;
  if (o.flash && src.length) {
    const got = coldOpen(src, clipDur, o.flash.start, o.flash.end);
    if (got) {
      teaser = got.fe - got.fs;
      fs = got.fs;
      vw = [
        ...got.inside.map((w) => ({ ...w, t: r3(w.t - got.fs), e: r3(w.e - got.fs), teaser: true })),
        ...src.map((w) => ({ ...w, t: r3(w.t + teaser), e: r3(w.e + teaser) })),
      ];
    }
  }
  const vdur = teaser + clipDur;
  let vsegs: [number, number][] = [[0, vdur]];
  let tw: SW[] = vw;
  if (o.jumpcut && vw.length) {
    const gap = o.aligned ? 0.45 : 0.6;
    const kept = vw.filter((w) => !isFiller(w.w));
    const segs: [number, number][] = [];
    for (const w of kept) {
      const s = Math.max(0, w.t - 0.12), e = Math.min(vdur, w.e + 0.18);
      if (e <= s) continue;
      if (segs.length && s - segs[segs.length - 1][1] <= gap) segs[segs.length - 1][1] = Math.max(segs[segs.length - 1][1], e);
      else segs.push([s, e]);
    }
    if (segs.length && segs[0][0] < 0.4) segs[0][0] = 0;
    if (segs.length && vdur - segs[segs.length - 1][1] < 0.4) segs[segs.length - 1][1] = vdur;
    if (segs.length && vdur - segs.reduce((a, [s, e]) => a + e - s, 0) > 0.8) {
      vsegs = segs;
      const starts: number[] = [];
      let acc = 0;
      for (const [s, e] of segs) {
        starts.push(acc);
        acc += e - s;
      }
      tw = [];
      for (const w of kept) {
        const k = segs.findIndex(([s, e]) => s - 1e-3 <= w.t && w.t <= e + 1e-3);
        if (k < 0) continue;
        const nt = starts[k] + (w.t - segs[k][0]);
        tw.push({ ...w, t: r3(nt), e: r3(Math.max(starts[k] + (Math.min(w.e, segs[k][1]) - segs[k][0]), nt + 0.05)) });
      }
    }
  }
  // pieces of the virtual timeline (teaser + clip) → the clip's own seconds; a piece across the teaser's end splits
  const toSrc = (v: number) => (v < teaser ? fs + v : v - teaser);
  const segs: Timeline["segs"] = [];
  const cuts: number[] = [];
  let at = 0, flashAt: number | null = null;
  vsegs.forEach(([s, e], i) => {
    if (i > 0) cuts.push(r3(at));
    const parts: [number, number][] = s < teaser && e > teaser ? [[s, teaser], [teaser, e]] : [[s, e]];
    for (const [ps, pe] of parts) {
      if (pe - ps < 0.02) continue;
      if (teaser && flashAt === null && ps >= teaser - 1e-6) flashAt = r3(at);
      segs.push({ a: r3(toSrc(ps)), b: r3(toSrc(ps) + (pe - ps)), at: r3(at), ...(ps < teaser ? { teaser: true } : {}) });
      at += pe - ps;
    }
  });
  return { segs, words: tw, dur: r3(at), cuts, flashAt };
}

/** The polish (made on the clip's words) on the timeline's words: the clip body only, not the teaser copy. */
export function polishOnTimeline(tl: Timeline, keywords: PolishKeyword[], zooms: PolishZoom[], headlines: PolishHeadline[] = [], shots: PolishShot[] = []) {
  const at = new Map<number, number>();
  tl.words.forEach((w, k) => { if (!w.teaser && !at.has(w.si)) at.set(w.si, k); });
  const near = (si: number) => {
    for (let d = 0; d < 6; d++) {
      if (at.has(si + d)) return at.get(si + d)!;
      if (at.has(si - d)) return at.get(si - d)!;
    }
    return -1;
  };
  const kw = keywords.map((k) => (at.has(k.i) ? { ...k, i: at.get(k.i)! } : null)).filter(Boolean) as PolishKeyword[];
  const zm = zooms.map((z) => {
    const a = near(Number(/^w(\d+)/.exec(z.at)?.[1] ?? -1));
    if (a < 0 || tl.words[a].t < 2) return null;
    const b = z.to ? near(Number(/^w(\d+)/.exec(z.to)?.[1] ?? -1)) : -1;
    return { at: `w${a}`, ...(b > a ? { to: `w${b}$` } : {}), scale: z.scale };
  }).filter(Boolean) as PolishZoom[];
  const hd = headlines.map((h) => {
    if (typeof h.at === "number") return h;
    const a = near(Number(/^w(\d+)/.exec(String(h.at))?.[1] ?? -1));
    if (a < 0) return null;
    const b = typeof h.to === "string" ? near(Number(/^w(\d+)/.exec(h.to)?.[1] ?? -1)) : -1;
    return { ...h, at: `w${a}`, ...(b > a ? { to: `w${b}$` } : { to: undefined }) };
  }).filter(Boolean) as PolishHeadline[];
  const sh = shots.map((s) => {
    const a = near(Number(/^w(\d+)/.exec(s.at)?.[1] ?? -1));
    if (a < 0) return null;
    const b = s.to ? near(Number(/^w(\d+)/.exec(s.to)?.[1] ?? -1)) : -1;
    return { ...s, at: `w${a}`, to: b >= a ? `w${b}$` : undefined };
  }).filter(Boolean) as PolishShot[];
  return { keywords: kw, zooms: zm, headlines: hd, shots: sh };
}

/** A word index on the clip's words → the nearest one present in the map (± 5 words), or -1. */
const nearIn = (has: (i: number) => number) => (i: number) => {
  for (let d = 0; d < 6; d++) {
    if (has(i + d) >= 0) return has(i + d);
    if (has(i - d) >= 0) return has(i - d);
  }
  return -1;
};

/** The cover (made on the clip's words) on the preview timeline's words. */
export function coverOnTimeline(tl: Timeline, shots: CoverShot[]): CoverShot[] {
  const at = new Map<number, number>();
  tl.words.forEach((w, k) => { if (!w.teaser && !at.has(w.si)) at.set(w.si, k); });
  return mapCover(shots, nearIn((i) => at.get(i) ?? -1));
}

/** The cover the Studio preview showed, moved onto the render's words (null when they read too differently). */
export function coverOnWords(ref: CoverRef | null | undefined, words: { w: string }[]): CoverShot[] | null {
  if (!ref?.words?.length || !ref.shots?.length || !words.length) return null;
  const map = alignWords(ref.words, words.map((w) => w.w));
  if (map.filter((x) => x >= 0).length / ref.words.length < 0.5) return null;
  const out = mapCover(ref.shots, nearIn((i) => (i >= 0 && i < map.length ? map[i] : -1)));
  return out.length ? out : null;
}

/** Word-by-word alignment (longest common subsequence on letters / digits): index in a → index in b, or -1. */
export function alignWords(a: string[], b: string[]): number[] {
  const na = a.slice(0, 1500).map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""));
  const nb = b.slice(0, 1500).map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""));
  const n = na.length, m = nb.length;
  const dp = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] = na[i] && na[i] === nb[j]
        ? dp[(i + 1) * (m + 1) + j + 1] + 1
        : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
    }
  }
  const map = new Array<number>(a.length).fill(-1);
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (na[i] && na[i] === nb[j]) {
      map[i] = j;
      i++;
      j++;
    } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) i++;
    else j++;
  }
  return map;
}

/** The render's words got their polish from the preview: keywords / zooms moved onto the render's own words
 *  (re-transcribed, with the cold open in front and pauses cut). null: too few words match — polish afresh. */
export function reusePolish(ref: PolishRef, words: { w: string; t: number }[]) {
  if (!ref?.words?.length || !words.length) return null;
  const map = alignWords(ref.words, words.map((w) => w.w));
  if (map.filter((x) => x >= 0).length / ref.words.length < 0.5) return null;
  const near = (i: number) => {
    for (let d = 0; d < 6; d++) {
      if (map[i + d] >= 0) return map[i + d];
      if (map[i - d] >= 0) return map[i - d];
    }
    return -1;
  };
  const keywords = (ref.keywords || []).map((k) => (map[k.i] >= 0 ? { ...k, i: map[k.i] } : null)).filter(Boolean) as PolishKeyword[];
  const zooms = (ref.zooms || []).map((z) => {
    const a = near(Number(/^w(\d+)/.exec(z.at)?.[1] ?? -1));
    if (a < 0 || words[a].t < 2) return null;
    const b = z.to ? near(Number(/^w(\d+)/.exec(z.to)?.[1] ?? -1)) : -1;
    return { at: `w${a}`, ...(b > a ? { to: `w${b}$` } : {}), scale: z.scale };
  }).filter(Boolean) as PolishZoom[];
  const headlines = (ref.headlines || []).map((h) => {
    if (typeof h.at === "number") return h;
    const a = near(Number(/^w(\d+)/.exec(String(h.at))?.[1] ?? -1));
    if (a < 0) return null;
    const b = typeof h.to === "string" ? near(Number(/^w(\d+)/.exec(h.to)?.[1] ?? -1)) : -1;
    return { ...h, at: `w${a}`, ...(b > a ? { to: `w${b}$` } : { to: undefined }) };
  }).filter(Boolean) as PolishHeadline[];
  const shots = (ref.shots || []).map((s) => {
    const a = near(Number(/^w(\d+)/.exec(s.at)?.[1] ?? -1));
    if (a < 0) return null;
    const b = s.to ? near(Number(/^w(\d+)/.exec(s.to)?.[1] ?? -1)) : -1;
    return { ...s, at: `w${a}`, to: b >= a ? `w${b}$` : undefined };
  }).filter(Boolean) as PolishShot[];
  return { keywords, zooms, headlines, shots, hasShots: Array.isArray(ref.shots) };
}

// ── the client's own caption corrections ──
/** Made on the clip's preview words (`words`): word index → its corrected text ("" = the word is dropped; a few
 *  words in one is fine — they share the word's timing). */
export type CaptionFix = { words: string[]; fix: [number, string][] };

/** The clip's caption text with the corrections in (what the editor shows). */
export function fixedText(words: string[], fix: Record<number, string> | null | undefined) {
  return words.map((w, i) => (fix && i in fix ? fix[i] : w)).filter((w) => w.trim()).join(" ");
}

/** The client's edited caption text → per-word corrections of the clip's words (timing stays with each word):
 *  a changed word is replaced, a removed word dropped, added words join the word before them. */
export function captionFixMap(words: string[], text: string): Record<number, string> {
  const ed = String(text || "").split(/\s+/).filter(Boolean).map((w) => w.slice(0, 40));
  const map = alignWords(words, ed);
  const out = words.slice();
  const pre: string[][] = words.map(() => []);
  const post: string[][] = words.map(() => []);
  const gap = (i0: number, i1: number, j0: number, j1: number) => {
    const nb = i1 - i0, ne = j1 - j0;
    if (!nb) { // added words: onto the word before (or the one after, at the very start)
      if (!ne) return;
      if (i0 > 0) post[i0 - 1].push(...ed.slice(j0, j1));
      else if (i1 < words.length) pre[i1].push(...ed.slice(j0, j1));
      return;
    }
    for (let k = 0; k < nb; k++) {
      out[i0 + k] = k >= ne ? "" : k === nb - 1 && ne > nb ? ed.slice(j0 + k, j1).join(" ") : ed[j0 + k];
    }
  };
  let pi = -1, pj = -1;
  map.forEach((j, i) => {
    if (j < 0) return;
    gap(pi + 1, i, pj + 1, j);
    out[i] = ed[j];
    pi = i;
    pj = j;
  });
  gap(pi + 1, words.length, pj + 1, ed.length);
  const fix: Record<number, string> = {};
  words.forEach((w, i) => {
    const t = [...pre[i], out[i], ...post[i]].filter(Boolean).join(" ");
    if (t !== w) fix[i] = t;
  });
  return fix;
}

/** The client's corrections on the render's own words (re-transcribed, so a word may be heard a little
 *  differently): matched word for word; a corrected word nobody matched takes the slot between its matched
 *  neighbours when the count of words in between agrees. */
export function userCaptionFixes(cf: CaptionFix, words: { w: string }[]): [number, string][] {
  if (!cf?.words?.length || !cf.fix?.length || !words.length) return [];
  const map = alignWords(cf.words, words.map((w) => w.w));
  const out: [number, string][] = [];
  const used = new Set<number>();
  for (const [i, text] of cf.fix) {
    if (!(i >= 0 && i < cf.words.length)) continue;
    let r = map[i];
    if (r < 0) {
      let p = 1, q = 1;
      while (i - p >= 0 && map[i - p] < 0 && p < 6) p++;
      while (i + q < map.length && map[i + q] < 0 && q < 6) q++;
      const a = i - p >= 0 ? map[i - p] : null;
      const b = i + q < map.length ? map[i + q] : null;
      if (a !== null && a >= 0 && b !== null && b >= 0 && b - a === p + q) r = a + p;
      else if (a === null && b !== null && b >= 0 && b - q >= 0) r = b - q; // at the start: counted back from the right
      else if (b === null && a !== null && a >= 0 && a + p < words.length) r = a + p; // at the end
    }
    if (r >= 0 && r < words.length && !used.has(r)) {
      used.add(r);
      out.push([r, String(text).slice(0, 60)]);
    }
  }
  return out;
}

/** The source's faces over one clip (Modal clip_faces: largest face 4× a second, source-normalised, clip seconds). */
export type SrcFaces = { w: number; h: number; faces: { t: number; x: number; y: number; w: number; h: number }[] };
const OUT = 9 / 16;

/** The faces on the preview's 9:16 frame and timeline — what the render's face track sees on the framed clip:
 *  "face" centres the speaker (the camera follows them), "center" crops the middle, "fit" shows the whole frame. */
export function previewFaces(src: SrcFaces | null | undefined, tl: Timeline, frame: string) {
  if (!src?.faces?.length || !src.w || !src.h || frame === "split") return [];
  const A = src.w / src.h;
  const map = (f: SrcFaces["faces"][number]) => {
    if (frame === "fit") {
      if (A >= OUT) {
        const hh = OUT / A; // the whole frame's height on the 9:16 canvas
        return { x: f.x, w: f.w, y: (1 - hh) / 2 + f.y * hh, h: f.h * hh };
      }
      const ww = A / OUT;
      return { x: (1 - ww) / 2 + f.x * ww, w: f.w * ww, y: f.y, h: f.h };
    }
    if (A > OUT) {
      const fr = OUT / A; // the part of the width a 9:16 crop keeps
      const w = Math.min(1, f.w / fr);
      return frame === "face" ? { x: 0.5 - w / 2, w, y: f.y, h: f.h } : { x: (f.x - (1 - fr) / 2) / fr, w, y: f.y, h: f.h };
    }
    const fr = A / OUT; // a source taller than 9:16 loses a little top and bottom
    return { x: f.x, w: f.w, y: (f.y - (1 - fr) / 2) / fr, h: Math.min(1, f.h / fr) };
  };
  const out: { t: number; x: number; y: number; w: number; h: number }[] = [];
  for (const s of tl.segs) {
    for (const f of src.faces) {
      if (f.t < s.a - 0.01 || f.t >= s.b) continue;
      const m = map(f);
      out.push({ t: r3(s.at + f.t - s.a), x: r3(Math.max(0, m.x)), y: r3(Math.max(0, m.y)), w: r3(m.w), h: r3(m.h) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** "face" on a wide source: where the camera centres over time (face centre x, clip seconds) — null: no follow. */
export function faceTrack(src: SrcFaces | null | undefined, frame: string) {
  if (frame !== "face" || !src?.faces?.length || !src.w || !src.h || src.w / src.h <= OUT + 0.01) return null;
  return src.faces.map((f) => ({ t: f.t, cx: r3(f.x + f.w / 2) }));
}

/** Google Noto animated emoji (as the render fetches them) for the keywords' emoji: char → Lottie URL. */
export function emojiLottie(keywords: PolishKeyword[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keywords) {
    if (!k.emoji || out[k.emoji]) continue;
    const cp = Array.from(k.emoji).map((c) => c.codePointAt(0)!).filter((c) => c !== 0xfe0f).map((c) => c.toString(16)).join("_");
    out[k.emoji] = `https://fonts.gstatic.com/s/e/notoemoji/latest/${cp}/lottie.json`;
  }
  return out;
}

/** The composition's props — what modal_motion.py _edit_finish gives MotionEditPro for a "Klip + caption" clip. */
export function previewProps(o: {
  video: string; tl: Timeline; seed: number; hook?: string | null;
  /** the hook's end (seconds) — the client's 5 / 7 s choice; unset = the renderer's default */
  hookTo?: number; captions: boolean; captionLook?: string | null;
  captionPos: "low" | "mid"; polish: boolean; keywords: PolishKeyword[]; zooms: PolishZoom[];
  faces?: { t: number; x: number; y: number; w: number; h: number }[];
  /** the required headline layouts; the B-roll is their first found picture / clip (the render downloads the same) */
  headlines?: PolishHeadline[];
  /** the closing CTA the client chose (as the plan sets it) */
  cta?: "bag" | "live" | null;
  /** pinned full-frame pictures of the ingredients the speaker names */
  shots?: PolishShot[];
  /** "Suara sahaja": the pictures over the voice (timeline words) — no speaker on screen, so no face track */
  cover?: CoverShot[];
  /** the client's pinned-hook choice (undefined = the clip's own pick) */
  hookPin?: boolean;
}) {
  const picks = clipPicks(o.seed, o.captionLook, o.hookPin);
  const words = o.tl.words.map((w) => ({ w: w.w, t: w.t, e: w.e }));
  return {
    fps: 30, durationInFrames: Math.max(1, Math.floor(o.tl.dur * 30)), video: o.video, words,
    captions: { on: o.captions, style: o.captionLook === "tiktok" ? "tiktok" : "pop", pos: o.captionPos, maxWords: 3 },
    accent: "#FFD93B", overlays: [], zooms: o.polish ? o.zooms : [], hook: o.hook ? { text: o.hook, ...(o.hookTo ? { to: o.hookTo } : {}) } : null,
    sfx: false, style: "gempak", faces: o.cover?.length ? [] : o.faces ?? [],
    ...(o.cover?.length ? { cover: o.cover.map((c) => ({ at: c.at, src: c.src, video: c.video, ...(c.from ? { from: c.from } : {}) })) } : {}),
    broll: (o.shots ?? []).filter((s) => s.candidates?.[0]).map((s) => ({ at: s.at, ...(s.to ? { to: s.to } : {}), src: s.candidates[0], layout: "full" as const, label: s.label, must: true })),
    facts: [], keywords: o.polish ? o.keywords : [],
    lottie: o.polish ? emojiLottie(o.keywords) : {}, progress: true, cuts: o.tl.cuts,
    direction: { ...picks, end_card: "none", progress: o.polish && o.tl.dur > 35 ? "bar" : "none", fx: "light", captions: "big", camera: "calm" },
    lookSeed: o.seed,
    ...(o.cta ? { cta: { at: Math.max(0, o.tl.dur - 3.2), text: o.cta === "live" ? "Jom masuk LIVE" : "Tekan beg kuning", kind: o.cta } } : {}),
    headlines: (o.headlines ?? []).map((h) => ({
      kind: h.kind, at: h.at, ...(h.to !== undefined ? { to: h.to } : {}), lead: h.lead, big: h.big, ...(h.box ? { box: h.box } : {}),
      ...(h.candidates?.[0] ? { media: { src: h.candidates[0], video: h.media !== "photo" } } : {}),
    })),
  };
}
