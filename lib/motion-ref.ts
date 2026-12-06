// Motion · "🎯 Tiru Gaya" (copy a reference video's style): the design language a reference is transcribed into and an
// edit is drawn from. The vision pass (lib/motion-ref-ai.ts) writes the REFERENCE as a RefDoc on the reference's own
// words (its exact colours, faces, sizes, positions, cards, sections), the director rewrites that same RefDoc on the
// client's words — same components, same styles, their content — and the renderer (motion-hf/overrides/refStyle.tsx)
// draws it over the client's video, the speaker cut out over the whole length.
//
// Pure module (no imports): the Next.js server and the HyperFrames bundle both import it.

export type Cue = string | number; // seconds, or "w12" (word 12 starts) / "w12$" (ends) / "w12+0.3"

/** The faces a RefDoc may use — every one ships with the page (motion-hf/build/page.mjs) or is auto-embedded by
 *  HyperFrames. `m` = its row in motion/src/fontMetrics.ts (an italic face: `mi`). */
export const REF_FONTS = {
  archivo: { css: "'Archivo Black', sans-serif", w: [400], m: "archivo black", look: "very heavy wide grotesk (BUKAN, MANIS)" },
  inter: { css: "'Inter', sans-serif", w: [700, 800, 900], m: "inter", look: "neutral heavy sans" },
  montserrat: { css: "'Montserrat', sans-serif", w: [800, 900], m: "montserrat", look: "geometric heavy sans (TikTok captions)" },
  poppins: { css: "'Poppins', sans-serif", w: [800, 900], m: "poppins", look: "round geometric heavy sans" },
  anton: { css: "'Anton', sans-serif", w: [400], m: "anton", look: "tall condensed heavy sans (big titles)" },
  bebas: { css: "'Bebas Neue', sans-serif", w: [400], m: "bebas neue", look: "condensed caps, lighter than Anton" },
  oswald: { css: "'Oswald', sans-serif", w: [600], m: "oswald", look: "condensed sans, mixed case possible" },
  instrument: { css: "'Instrument Serif', serif", w: [400], m: "instrument serif", mi: "instrument serif italic", look: "condensed high-contrast editorial serif (Sarapan., captions); has a true italic" },
  playfair: { css: "'Playfair Display', serif", w: [800], iw: [500, 700], m: "playfair display", mi: "playfair display italic", look: "classic high-contrast serif; bold italic 700 for elegant headers (Kurangkan gula, disiplin.)" },
  dmserif: { css: "'DM Serif Display', serif", w: [400], m: "dm serif display", mi: "dm serif display italic", look: "chunky display serif; has italic" },
  mono: { css: "'JetBrains Mono', monospace", w: [500, 800], m: "jetbrains mono", look: "monospace (counters 0/3, numbers 01, small tags)" },
  caveat: { css: "'Caveat', cursive", w: [700], m: "caveat", look: "casual handwriting (notes like dahaga ≈ lapar)" },
  marker: { css: "'Permanent Marker', cursive", w: [400], m: "permanent marker", look: "thick marker caps (scribbled labels)" },
  hand: { css: "'Patrick Hand', cursive", w: [400], m: "patrick hand", look: "neat handwriting" },
  fredoka: { css: "'Fredoka', sans-serif", w: [700], m: "fredoka", look: "rounded friendly" },
  bangers: { css: "'Bangers', cursive", w: [400], m: "bangers", look: "comic" },
} as const;
export type FontKey = keyof typeof REF_FONTS;

export type RFont = { f: FontKey; w?: number; i?: boolean; up?: boolean; ls?: number };
/** A piece of text in one style (inside a line): colour, own face, highlighter / underline / strike. */
export type Run = { t: string; c?: string; f?: RFont; hl?: string; u?: string; s?: string; op?: number };
export type Line = { runs: Run[]; sz: number; f: RFont; c: string; at?: Cue; lh?: number };
export type Box = { bg?: string; r?: number; px?: number; py?: number; bw?: number; bc?: string; sh?: number; op?: number; glass?: boolean };
export type Enter = "none" | "fade" | "rise" | "drop" | "pop" | "slide-l" | "slide-r" | "wipe" | "type" | "blur" | "ghost";
export type Layer = "back" | "front";
type Base = { at: Cue; to?: Cue; lay?: Layer; in?: Enter; out?: "fade" | "cut"; rot?: number };

export type TextEl = Base & { k: "text"; x: number; y: number; w?: number; al?: "l" | "c" | "r"; lines: Line[]; box?: Box; gap?: number;
  icon?: string; ic?: string; pulse?: boolean };
export type ListEl = Base & { k: "list"; x: number; y: number; w: number; box?: Box;
  head?: { runs: Run[]; sz: number; f: RFont; c: string }; count?: { f: RFont; c: string; sz?: number }; line?: string;
  items: { at: Cue; done?: Cue; t: string; r?: string }[]; mark: "check" | "cross" | "dot" | "num" | "none" | "fill"; mc: string; cb?: string;
  num?: { f: RFont; c: string }; f: RFont; c: string; sz: number; dim?: number; strike?: string; gapY?: number;
  stamp?: { at: Cue; t: string; c: string; f: RFont; sz?: number };
  /** every item in its own box (numbered cards); `r` = an item's right-hand column (a two-column table) in rf / rc */
  itemBox?: Box; rf?: RFont; rc?: string };
/** A grid of labelled tiles (cols across, th tall) that appear on `at` and light up on `on` (their own bg / c). */
export type TilesEl = Base & { k: "tiles"; x: number; y: number; w: number; cols: number; th: number; gap?: number; r?: number;
  f: RFont; sz: number; c: string; bg: string; bw?: number; bc?: string; box?: Box;
  items: { at: Cue; t: string; on?: Cue; bg?: string; c?: string }[] };
/** A comment / reply card: the speaker's avatar, a small handle line, the comment typed out (cursor), a heart, a reply pill. */
export type CommentEl = Base & { k: "comment"; x: number; y: number; w: number; box?: Box;
  handle?: { t: string; f: RFont; c: string; sz: number }; text: { t: string; f: RFont; c: string; sz: number }; type?: boolean; heart?: string;
  reply?: { at: Cue; t: string; f: RFont; c: string; bg: string; sz: number } };
/** Hand-drawn marks (drawn on over `dur`), a filled panel ("fill": a colour block / wipe, `c2` = a vertical gradient to
 *  it) or "burst" (manga focus lines around the box). */
export type DrawEl = Base & { k: "draw"; shape: "circle" | "underline" | "arrow" | "check" | "cross" | "line" | "box" | "fill" | "burst" | "corners";
  x: number; y: number; w: number; h: number; pts?: [number, number][]; c: string; c2?: string; sw?: number; dur?: number; r?: number; op?: number };
export type FollowEl = Base & { k: "follow"; x: number; y: number; w: number; box?: Box; ring?: string;
  name: { t: string; f: RFont; c: string; sz: number }; sub?: { t: string; f: RFont; c: string; sz: number };
  btn: { t: string; f: RFont; sz: number; c: string; bg: string; dt: string; dc: string; dbg: string; at?: Cue } };
export type ImageEl = Base & { k: "image"; q: string; src?: string; video?: boolean; x: number; y: number; w: number; h: number; r?: number; bw?: number; bc?: string };
export type RefEl = TextEl | ListEl | DrawEl | FollowEl | ImageEl | TilesEl | CommentEl;

/** grad = radial (lighter centre), vgrad = top c → bottom c2; fx = a texture over it (scanlines / grain / vignette) */
export type Bg = { k: "video" | "solid" | "grad" | "vgrad" | "grid" | "glow" | "blur"; c?: string; c2?: string; fx?: "lines" | "grain" | "vignette" };
/** The speaker in a section: the whole frame ("full"), cut out over the background ("cut" — `s` < 1 shrinks the cut-out
 *  toward the bottom edge, centred on x: a small presenter in a corner), in a window ("pip": a circle, or a rounded frame
 *  `s` wide with height `ar` × s, centred on x / y) or not at all. z = zoom on the face. */
export type Spk = { m: "full" | "cut" | "pip" | "none"; z?: number; shape?: "circle" | "round"; x?: number; y?: number; s?: number; ar?: number; r?: number; bw?: number; bc?: string };
export type Section = { at: Cue; bg: Bg; spk: Spk; tr?: "cut" | "fade" };
export type Captions = { on: boolean; f: RFont; sz: number; c: string; y: number; max: number; w?: number; box?: Box; st?: number; sc?: string;
  sh?: boolean; key?: { c?: string; f?: RFont; hl?: string; u?: string }; dim?: number; anim?: "none" | "pop" | "rise"; lh?: number;
  off?: [Cue, Cue][] };
export type Sfx = { at: Cue; s: string; v?: number };

export type RefDoc = {
  /** short name of the look (shown to the client) */
  name?: string;
  palette?: Record<string, string>;
  /** where the speaker's face sits in the reference (0..1 of the frame) and the top of their head (`top`, 0..1): the
   *  cut-out is framed so the client's head line meets it, and the captions keep the reference's distance below the chin */
  face?: { cx: number; cy: number; h: number; top?: number };
  sections: Section[];
  captions: Captions;
  /** the words the caption keyword style marks: an index, or [index, colour] for that word's own highlight colour */
  keys?: (number | [number, string])[];
  els: RefEl[];
  sfx?: Sfx[];
  /** the edit's camera: gentle push inside a section (0 = locked off) */
  push?: number;
};

// ── sanitising (AI output → a RefDoc the renderer can trust) ──────────────────────────────────────────────────────
const HEX = /^#[0-9a-f]{6}$/i;
const W = 1080, H = 1920;
const num = (v: unknown, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const str = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
const arr = (v: unknown): any[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const CUE = /^w\d{1,4}(\$)?([+-]\d*\.?\d+)?$/i;
const cue = (v: unknown): Cue | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100
  : typeof v === "string" && (CUE.test(v.trim()) || /^\d+(\.\d+)?$/.test(v.trim())) ? v.trim() : undefined);

function colorOf(v: unknown, pal: Record<string, string>, d: string): string {
  if (typeof v !== "string") return d;
  const s = v.trim();
  if (HEX.test(s)) return s.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toUpperCase();
  if (pal[s]) return pal[s];
  if (/^rgba?\(/.test(s) && s.length < 40) return s;
  if (s === "transparent") return s;
  return d;
}

// every way a model names a font → its key ("instrument", "Instrument Serif", "playfair display italic", "jetbrains")
const FONT_ALIAS: [string, FontKey][] = (() => {
  const out: [string, FontKey][] = [];
  for (const [k, s] of Object.entries(REF_FONTS) as [FontKey, { m: string; mi?: string }][]) {
    out.push([k, k], [s.m, k]);
    if (s.mi) out.push([s.mi, k]);
  }
  out.push(["dm serif", "dmserif"], ["jetbrains", "mono"], ["monospace", "mono"], ["patrick", "hand"], ["bebas", "bebas"], ["playfair", "playfair"]);
  return out.sort((a, b) => b[0].length - a[0].length);
})();
function fontKeyOf(s: string): FontKey | null {
  const t = ` ${s.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim()} `;
  for (const [a, k] of FONT_ALIAS) if (t.includes(` ${a} `) || t.trim() === a) return k;
  return null;
}

function fontOf(v: any, d: RFont): RFont {
  // a font written as a bare string ("instrument", "playfair 700 italic") — the models do this often
  if (typeof v === "string" && v.trim()) {
    const s = v.toLowerCase();
    const k = fontKeyOf(s);
    if (!k) return d;
    const w = s.match(/\b([1-9]00)\b/);
    v = { f: k, ...(w ? { w: Number(w[1]) } : {}), ...(/\bitalic\b/.test(s) ? { i: true } : {}), ...(/\b(upper(case)?|caps)\b/.test(s) ? { up: true } : {}) };
  }
  if (!v || typeof v !== "object") return d;
  const f = (typeof v.f === "string" ? (v.f in REF_FONTS ? v.f : fontKeyOf(v.f) ?? d.f) : d.f) as FontKey;
  if (v.i === undefined && (v.style === "italic" || (typeof v.f === "string" && /\bitalic\b/i.test(v.f)))) v = { ...v, i: true };
  const spec = REF_FONTS[f] as { w: readonly number[]; iw?: readonly number[] };
  const want = Number(v.w) || d.w || spec.w[spec.w.length - 1];
  const ws = v.i && spec.iw ? spec.iw : spec.w;
  const w = ws.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a), ws[0]);
  return { f, w, ...(v.i ? { i: true } : {}), ...(v.up ? { up: true } : {}), ...(Number.isFinite(Number(v.ls)) && Number(v.ls) !== 0 ? { ls: num(v.ls, -0.1, 0.4, 0) } : {}) };
}

function boxOf(v: any, pal: Record<string, string>): Box | undefined {
  if (!v || typeof v !== "object") return undefined;
  const b: Box = {};
  if (v.bg) b.bg = colorOf(v.bg, pal, "#000000");
  if (v.r !== undefined) b.r = num(v.r, 0, 200, 0);
  b.px = num(v.px, 0, 120, 24);
  b.py = num(v.py, 0, 120, 14);
  if (v.bw) { b.bw = num(v.bw, 0, 16, 0); b.bc = colorOf(v.bc, pal, "#FFFFFF"); }
  if (v.sh) b.sh = num(v.sh, 0, 3, 1);
  if (v.op !== undefined) b.op = num(v.op, 0.05, 1, 1);
  if (v.glass) b.glass = true;
  return b;
}

function runsOf(v: unknown, pal: Record<string, string>, base: RFont): Run[] {
  const list = typeof v === "string" ? [{ t: v }] : arr(v);
  return list.slice(0, 8).map((r: any) => {
    const t = str(r.t, 60);
    if (!t) return null;
    const run: Run = { t };
    if (r.c) run.c = colorOf(r.c, pal, "#FFFFFF");
    if (r.f) run.f = fontOf(r.f, base);
    if (r.hl) run.hl = colorOf(r.hl, pal, "#FFE600");
    if (r.u) run.u = colorOf(r.u, pal, "#FFE600");
    if (r.s) run.s = colorOf(r.s, pal, "#E5484D");
    if (r.op !== undefined) run.op = num(r.op, 0.1, 1, 1);
    return run;
  }).filter((x): x is Run => !!x);
}

const ENTERS = new Set(["none", "fade", "rise", "drop", "pop", "slide-l", "slide-r", "wipe", "type", "blur", "ghost"]);
function baseOf(v: any): Base | null {
  const at = cue(v.at);
  if (at === undefined) return null;
  const b: Base = { at };
  const to = cue(v.to);
  if (to !== undefined) b.to = to;
  if (v.lay === "back") b.lay = "back";
  if (ENTERS.has(v.in)) b.in = v.in;
  if (v.out === "cut" || v.out === "fade") b.out = v.out;
  if (v.rot) b.rot = num(v.rot, -30, 30, 0);
  return b;
}

const DEF_TEXT: RFont = { f: "inter", w: 900 };

/** The RefDoc an AI wrote, cleaned: unknown fields dropped, numbers clamped, colours resolved to hex. null = unusable. */
export function cleanRefDoc(raw: unknown): RefDoc | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as any;
  const pal: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.palette && typeof r.palette === "object" ? r.palette : {}).slice(0, 16)) {
    if (typeof v === "string" && HEX.test(v.trim()) && /^[a-z0-9_-]{1,20}$/i.test(k)) pal[k] = v.trim().toUpperCase();
  }
  const sections: Section[] = arr(r.sections).slice(0, 40).map((s: any) => {
    const at = cue(s.at);
    if (at === undefined) return null;
    const bk = ["video", "solid", "grad", "vgrad", "grid", "glow", "blur"].includes(s.bg?.k) ? s.bg.k : "solid";
    const bg: Bg = { k: bk, ...(s.bg?.c ? { c: colorOf(s.bg.c, pal, "#111111") } : {}), ...(s.bg?.c2 ? { c2: colorOf(s.bg.c2, pal, "#000000") } : {}),
      ...(["lines", "grain", "vignette"].includes(s.bg?.fx) ? { fx: s.bg.fx } : {}) };
    const m = ["full", "cut", "pip", "none"].includes(s.spk?.m) ? s.spk.m : bk === "video" ? "full" : "cut";
    const spk: Spk = { m, z: num(s.spk?.z, 0.6, 1.6, 1) };
    if (m === "cut" && s.spk?.s !== undefined && Number(s.spk.s) < 0.98) {
      spk.s = num(s.spk.s, 0.3, 1, 1);
      spk.x = num(s.spk?.x, 0, W, W / 2);
    }
    if (m === "pip") {
      spk.shape = s.spk?.shape === "round" ? "round" : "circle";
      spk.x = num(s.spk?.x, 0, W, W / 2);
      spk.y = num(s.spk?.y, 0, H, H * 0.62);
      spk.s = num(s.spk?.s, 120, 1080, 420);
      if (spk.shape === "round") { spk.ar = num(s.spk?.ar, 0.4, 2.2, 1.6); spk.r = num(s.spk?.r, 0, 200, 36); }
      if (s.spk?.bw) { spk.bw = num(s.spk.bw, 0, 30, 6); spk.bc = colorOf(s.spk.bc, pal, "#FFFFFF"); }
    }
    const sec: Section = { at, bg, spk, ...(s.tr === "fade" ? { tr: "fade" as const } : {}) };
    return sec;
  }).filter((x: Section | null): x is Section => !!x);
  if (!sections.length) sections.push({ at: 0, bg: { k: "video" }, spk: { m: "full", z: 1 } });

  const c = r.captions && typeof r.captions === "object" ? r.captions : {};
  const captions: Captions = {
    on: c.on !== false,
    f: fontOf(c.f, { f: "montserrat", w: 900 }),
    sz: num(c.sz, 24, 140, 64),
    c: colorOf(c.c, pal, "#FFFFFF"),
    y: num(c.y, 300, 1800, 1330),
    max: Math.round(num(c.max, 1, 8, 3)),
    ...(c.w ? { w: num(c.w, 300, 1040, 900) } : {}),
    ...(c.box ? { box: boxOf(c.box, pal) } : {}),
    ...(c.st ? { st: num(c.st, 0, 16, 0), sc: colorOf(c.sc, pal, "#000000") } : {}),
    ...(c.sh ? { sh: true } : {}),
    ...(c.key && typeof c.key === "object" ? { key: {
      ...(c.key.c ? { c: colorOf(c.key.c, pal, "#FFE600") } : {}), ...(c.key.f ? { f: fontOf(c.key.f, fontOf(c.f, { f: "montserrat", w: 900 })) } : {}),
      ...(c.key.hl ? { hl: colorOf(c.key.hl, pal, "#FFE600") } : {}), ...(c.key.u ? { u: colorOf(c.key.u, pal, "#FFE600") } : {}),
    } } : {}),
    ...(c.dim !== undefined ? { dim: num(c.dim, 0, 1, 1) } : {}),
    anim: c.anim === "pop" || c.anim === "rise" ? c.anim : "none",
    ...(c.lh ? { lh: num(c.lh, 0.8, 1.8, 1.15) } : {}),
    ...(arr(c.off).length || Array.isArray(c.off) ? { off: (Array.isArray(c.off) ? c.off : []).slice(0, 20)
      .map((p: unknown) => (Array.isArray(p) && cue(p[0]) !== undefined && cue(p[1]) !== undefined ? [cue(p[0]) as Cue, cue(p[1]) as Cue] as [Cue, Cue] : null))
      .filter((x: unknown): x is [Cue, Cue] => !!x) } : {}),
  };

  const els: RefEl[] = [];
  for (const e of arr(r.els).slice(0, 80)) {
    const b = baseOf(e);
    if (!b) continue;
    if (e.k === "text") {
      const lines: Line[] = arr(e.lines).slice(0, 6).map((l: any) => {
        const f = fontOf(l.f, DEF_TEXT);
        const runs = runsOf(l.runs ?? l.t, pal, f);
        if (!runs.length) return null;
        const at = cue(l.at);
        return { runs, f, sz: num(l.sz, 14, 420, 90), c: colorOf(l.c, pal, "#FFFFFF"), ...(at !== undefined ? { at } : {}), ...(l.lh ? { lh: num(l.lh, 0.7, 1.35, 1.05) } : {}) };
      }).filter((x): x is Line => !!x);
      if (!lines.length) continue;
      els.push({ ...b, k: "text", x: num(e.x, -200, W + 200, W / 2), y: num(e.y, -100, H, 300), ...(e.w ? { w: num(e.w, 80, 1080, 960) } : {}),
        al: e.al === "l" || e.al === "r" ? e.al : "c", lines, ...(e.box ? { box: boxOf(e.box, pal) } : {}), ...(e.gap ? { gap: num(e.gap, -60, 80, 0) } : {}),
        ...(typeof e.icon === "string" && e.icon.length <= 8 ? { icon: e.icon, ic: colorOf(e.ic, pal, "#E5484D") } : {}), ...(e.pulse ? { pulse: true } : {}) });
    } else if (e.k === "list") {
      const f = fontOf(e.f, { f: "inter", w: 700 });
      const items = arr(e.items).slice(0, 8).map((it: any) => {
        const at = cue(it.at), t = str(it.t, 48);
        if (at === undefined || !t) return null;
        const done = cue(it.done);
        const rt = str(it.r, 32);
        return { at, t, ...(done !== undefined ? { done } : {}), ...(rt ? { r: rt } : {}) };
      }).filter((x): x is { at: Cue; t: string; done?: Cue; r?: string } => !!x);
      if (!items.length) continue;
      const hf = e.head ? fontOf(e.head.f, { f: "playfair", w: 700, i: true }) : null;
      const st = e.stamp && typeof e.stamp === "object" && cue(e.stamp.at) !== undefined && str(e.stamp.t, 12) ? e.stamp : null;
      els.push({ ...b, k: "list", x: num(e.x, 0, W, 54), y: num(e.y, 0, H, 200), w: num(e.w, 200, 1080, 972), ...(e.box ? { box: boxOf(e.box, pal) } : {}),
        ...(hf ? { head: { runs: runsOf(e.head.runs ?? e.head.t, pal, hf), sz: num(e.head.sz, 20, 140, 54), f: hf, c: colorOf(e.head.c, pal, "#111111") } } : {}),
        ...(e.count ? { count: { f: fontOf(e.count.f, { f: "mono", w: 500 }), c: colorOf(e.count.c, pal, "#111111"), ...(e.count.sz ? { sz: num(e.count.sz, 16, 120, 48) } : {}) } } : {}),
        ...(e.line ? { line: colorOf(e.line, pal, "#CCCCCC") } : {}),
        items, mark: ["check", "cross", "dot", "num", "none", "fill"].includes(e.mark) ? e.mark : "check", mc: colorOf(e.mc, pal, "#C79E57"),
        ...(e.itemBox ? { itemBox: boxOf(e.itemBox, pal) } : {}), ...(e.rf ? { rf: fontOf(e.rf, f) } : {}), ...(e.rc ? { rc: colorOf(e.rc, pal, "#888888") } : {}),
        ...(e.cb ? { cb: colorOf(e.cb, pal, "#133025") } : {}),
        ...(e.num ? { num: { f: fontOf(e.num.f, { f: "mono", w: 500 }), c: colorOf(e.num.c, pal, "#C79E57") } } : {}),
        f, c: colorOf(e.c, pal, "#111111"), sz: num(e.sz, 18, 120, 50), ...(e.dim !== undefined ? { dim: num(e.dim, 0.15, 1, 1) } : {}),
        ...(e.strike ? { strike: colorOf(e.strike, pal, "#E5484D") } : {}), ...(e.gapY ? { gapY: num(e.gapY, 0, 80, 18) } : {}),
        ...(st ? { stamp: { at: cue(st.at) as Cue, t: str(st.t, 12), c: colorOf(st.c, pal, "#C79E57"), f: fontOf(st.f, { f: "caveat", w: 700 }), ...(st.sz ? { sz: num(st.sz, 20, 120, 56) } : {}) } } : {}) });
    } else if (e.k === "draw") {
      const shape = ["circle", "underline", "arrow", "check", "cross", "line", "box", "fill", "burst", "corners"].includes(e.shape) ? e.shape : null;
      if (!shape) continue;
      const pts = arr(e.pts).length || Array.isArray(e.pts) ? (e.pts as unknown[]).slice(0, 16)
        .map((p) => (Array.isArray(p) ? [num(p[0], -100, W + 100, 0), num(p[1], -100, H + 100, 0)] as [number, number] : null)).filter((x): x is [number, number] => !!x) : undefined;
      els.push({ ...b, k: "draw", shape, x: num(e.x, -100, W, 100), y: num(e.y, -100, H, 300), w: num(e.w, 4, W, 300), h: num(e.h, 4, H, 120),
        ...(pts && pts.length >= 2 ? { pts } : {}), c: colorOf(e.c, pal, "#E5484D"), ...(e.c2 ? { c2: colorOf(e.c2, pal, "#000000") } : {}),
        sw: num(e.sw, 2, 40, 9), ...(e.dur ? { dur: num(e.dur, 0.1, 2, 0.45) } : {}), ...(e.r ? { r: num(e.r, 0, 400, 0) } : {}),
        ...(e.op !== undefined ? { op: num(e.op, 0.05, 1, 1) } : {}) });
    } else if (e.k === "follow") {
      const nf = fontOf(e.name?.f, { f: "instrument", w: 400 });
      const name = str(e.name?.t, 30);
      const bf = fontOf(e.btn?.f, { f: "inter", w: 800 });
      if (!name) continue;
      // a cue is never the button's text: "dt": "w63" meant WHEN it turns (the button read "w63" after the tap)
      const bt = str(e.btn?.t, 16), dt = str(e.btn?.dt, 18);
      const bat = cue(e.btn?.at) ?? (CUE.test(dt) ? cue(dt) : undefined);
      els.push({ ...b, k: "follow", x: num(e.x, 0, W, 54), y: num(e.y, 0, H, 160), w: num(e.w, 300, 1080, 972), ...(e.box ? { box: boxOf(e.box, pal) } : {}),
        ...(e.ring ? { ring: colorOf(e.ring, pal, "#C79E57") } : {}),
        name: { t: name, f: nf, c: colorOf(e.name?.c, pal, "#111111"), sz: num(e.name?.sz, 20, 120, 52) },
        ...(e.sub && str(e.sub.t, 30) ? { sub: { t: str(e.sub.t, 30), f: fontOf(e.sub.f, { f: "playfair", w: 700, i: true }), c: colorOf(e.sub.c, pal, "#C79E57"), sz: num(e.sub.sz, 16, 100, 36) } } : {}),
        btn: { t: (CUE.test(bt) ? "" : bt) || "Follow", f: bf, sz: num(e.btn?.sz, 16, 80, 34), c: colorOf(e.btn?.c, pal, "#FFFFFF"), bg: colorOf(e.btn?.bg, pal, "#111111"),
          dt: (CUE.test(dt) ? "" : dt) || "Following ✓", dc: colorOf(e.btn?.dc, pal, "#111111"), dbg: colorOf(e.btn?.dbg, pal, "#C79E57"), ...(bat !== undefined ? { at: bat } : {}) } });
    } else if (e.k === "image") {
      const q = str(e.q, 80);
      if (!q && !e.src) continue;
      els.push({ ...b, k: "image", q, ...(typeof e.src === "string" && /^https:\/\//.test(e.src) ? { src: e.src.slice(0, 1000), video: !!e.video } : {}),
        x: num(e.x, -200, W, 0), y: num(e.y, -200, H, 0), w: num(e.w, 60, 1400, W), h: num(e.h, 60, 2200, 800), ...(e.r ? { r: num(e.r, 0, 600, 0) } : {}),
        ...(e.bw ? { bw: num(e.bw, 0, 30, 6), bc: colorOf(e.bc, pal, "#FFFFFF") } : {}) });
    } else if (e.k === "tiles") {
      const items = arr(e.items).slice(0, 12).map((it: any) => {
        const at = cue(it.at), t = str(it.t, 24);
        if (at === undefined || !t) return null;
        const on = cue(it.on);
        return { at, t, ...(on !== undefined ? { on } : {}), ...(it.bg ? { bg: colorOf(it.bg, pal, "#FF3FA4") } : {}), ...(it.c ? { c: colorOf(it.c, pal, "#FFFFFF") } : {}) };
      }).filter((x): x is { at: Cue; t: string; on?: Cue; bg?: string; c?: string } => !!x);
      if (!items.length) continue;
      els.push({ ...b, k: "tiles", x: num(e.x, 0, W, 40), y: num(e.y, 0, H, 600), w: num(e.w, 200, 1080, 1000), cols: Math.round(num(e.cols, 1, 4, 2)),
        th: num(e.th, 40, 600, 110), ...(e.gap !== undefined ? { gap: num(e.gap, 0, 60, 12) } : {}), ...(e.r !== undefined ? { r: num(e.r, 0, 80, 8) } : {}),
        f: fontOf(e.f, { f: "inter", w: 800 }), sz: num(e.sz, 16, 120, 40), c: colorOf(e.c, pal, "#FFFFFF"), bg: colorOf(e.bg, pal, "#1A1A2E"),
        ...(e.bw ? { bw: num(e.bw, 0, 12, 3), bc: colorOf(e.bc, pal, "#FFFFFF") } : {}), ...(e.box ? { box: boxOf(e.box, pal) } : {}), items });
    } else if (e.k === "comment") {
      const tf = fontOf(e.text?.f, { f: "inter", w: 800 });
      const t = str(e.text?.t, 60);
      if (!t) continue;
      const rp = e.reply && typeof e.reply === "object" && cue(e.reply.at) !== undefined && str(e.reply.t, 40) ? e.reply : null;
      els.push({ ...b, k: "comment", x: num(e.x, 0, W, 54), y: num(e.y, 0, H, 600), w: num(e.w, 300, 1080, 972), ...(e.box ? { box: boxOf(e.box, pal) } : {}),
        ...(e.handle && str(e.handle.t, 30) ? { handle: { t: str(e.handle.t, 30), f: fontOf(e.handle.f, { f: "mono", w: 500 }), c: colorOf(e.handle.c, pal, "#AAAAAA"), sz: num(e.handle.sz, 14, 60, 24) } } : {}),
        text: { t, f: tf, c: colorOf(e.text?.c, pal, "#FFFFFF"), sz: num(e.text?.sz, 18, 120, 48) }, ...(e.type ? { type: true } : {}),
        ...(e.heart ? { heart: colorOf(e.heart, pal, "#FF3FA4") } : {}),
        ...(rp ? { reply: { at: cue(rp.at) as Cue, t: str(rp.t, 40), f: fontOf(rp.f, { f: "inter", w: 700 }), c: colorOf(rp.c, pal, "#111111"), bg: colorOf(rp.bg, pal, "#3FE0F0"), sz: num(rp.sz, 14, 60, 26) } } : {}) });
    }
  }
  const sfx: Sfx[] = arr(r.sfx).slice(0, 40).map((s: any) => {
    const at = cue(s.at);
    return at !== undefined && /^[a-z_]{2,16}$/.test(String(s.s)) ? { at, s: String(s.s), ...(s.v ? { v: num(s.v, 0.05, 1, 0.5) } : {}) } : null;
  }).filter((x): x is Sfx => !!x);
  const keys = (Array.isArray(r.keys) ? r.keys : []).slice(0, 400).map((k: unknown): number | [number, string] | null => {
    const i = Math.round(Number(Array.isArray(k) ? k[0] : k));
    if (!Number.isInteger(i) || i < 0 || i >= 5000) return null;
    return Array.isArray(k) && k[1] ? [i, colorOf(k[1], pal, "#FFE600")] : i;
  }).filter((x: unknown): x is number | [number, string] => x !== null);
  const face = r.face && typeof r.face === "object" ? { cx: num(r.face.cx, 0.1, 0.9, 0.5), cy: num(r.face.cy, 0.1, 0.9, 0.42), h: num(r.face.h, 0.04, 0.6, 0.14),
    ...(Number.isFinite(Number(r.face.top)) && r.face.top !== null ? { top: num(r.face.top, 0.02, 0.9, 0.3) } : {}) } : undefined;
  return {
    ...(str(r.name, 40) ? { name: str(r.name, 40) } : {}),
    ...(Object.keys(pal).length ? { palette: pal } : {}),
    ...(face ? { face } : {}),
    sections, captions, keys, els, sfx,
    push: num(r.push, 0, 0.08, 0.02),
  };
}
