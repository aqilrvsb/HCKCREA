// "🎯 Tiru Gaya" — the composition that draws a RefDoc (lib/motion-ref.ts): a reference video's own design language
// (its sections, faces, colours, sizes, cards, hand-drawn marks, captions) over the client's video, the speaker cut out
// over the whole length (props.cutouts). Every element lands on a word (cues "w12" / "w12$"), every size is px on the
// 1080 × 1920 frame. A pure function of the frame (HyperFrames seeks any frame; the Node planner renders every frame).
import React, { useMemo } from 'react';
import { AbsoluteFill, Audio, Easing, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import { REF_FONTS, type Box, type Captions, type CommentEl, type DrawEl, type FollowEl, type ImageEl, type Line, type ListEl, type RFont, type RefDoc, type RefEl, type Run, type Section, type TextEl, type TilesEl } from '../../lib/motion-ref';
import { tableWidth } from '../../motion/src/fontMetrics';
import { makeEditCue } from '../../motion/src/lib';
import { toPages } from '../../motion/src/layers';
import type { Face, Word } from '../../motion/src/types';

type Cut = { src: string; s: number; e: number; top?: number };
export type RefProps = {
  video: string; words: Word[]; faces?: Face[]; cutouts?: Cut[]; doc: RefDoc;
  /** the speaker's face as a still (the follow card's avatar) */
  avatar?: string; music?: string; musicVolume?: number; sfx?: boolean;
};

const W = 1080, H = 1920;
const rgbOf = (c?: string) => { const m = /^#([0-9a-f]{6})$/i.exec(c ?? ''); if (!m) return null; const n = parseInt(m[1], 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
/** a colour within a hair of the section's background (c / c2) */
const nearBg = (c: string | undefined, bg: Section['bg']) => {
  const a = rgbOf(c);
  return !!a && [bg.c, bg.c2].some((x) => { const v = rgbOf(x); return !!v && Math.hypot(a[0] - v[0], a[1] - v[1], a[2] - v[2]) < 42; });
};
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (x: number) => { const t = clamp01(x); return t * t * (3 - 2 * t); };
const backOut = Easing.out(Easing.back(1.7));

// ── type ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const spec = (f: RFont) => REF_FONTS[f.f] as unknown as { css: string; w: readonly number[]; iw?: readonly number[]; m: string; mi?: string };
const weightOf = (f: RFont) => f.w ?? spec(f).w[spec(f).w.length - 1];
export const fontCss = (f: RFont): React.CSSProperties => ({
  fontFamily: spec(f).css, fontWeight: weightOf(f), fontStyle: f.i ? 'italic' : 'normal',
  textTransform: f.up ? 'uppercase' : 'none', ...(f.ls ? { letterSpacing: `${f.ls}em` } : {}),
});
/** Width (px) of `t` in face f at size sz — the measured tables (motion/src/fontMetrics.ts), so Node and Chrome agree. */
export const textW = (t: string, f: RFont, sz: number) => {
  const s = f.up ? t.toUpperCase() : t;
  const m = f.i && spec(f).mi ? (spec(f).mi as string) : spec(f).m;
  const base = tableWidth(s, m, weightOf(f), sz) ?? s.length * sz * 0.6;
  return base + (f.ls ? s.length * f.ls * sz : 0);
};

// ── the SFX library (motion/public/sfx-lib, CC0): category → files ─────────────────────────────────────────────────
const SFX_N: Record<string, number> = { whoosh: 5, swipe: 2, pop: 6, click: 2, ding: 4, cash: 3, riser: 2, impact: 2, glitch: 4, typing: 1, sparkle: 1,
  tick: 1, stamp: 1, paper: 1, scratch: 3, boing: 3, notify: 3, circle: 3, underline: 3, point: 3, twinkle: 3, transition: 3, slide: 2, thud: 2, camera: 2 };

// ── enter / exit ────────────────────────────────────────────────────────────────────────────────────────────────────
/** Style of an element `d` frames after it starts (`left` frames before it ends). */
function motion(kind: string | undefined, d: number, left: number, out: string | undefined): { style: React.CSSProperties; p: number } {
  const len = kind === 'ghost' ? 16 : kind === 'fade' ? 8 : 9;
  const p = kind === 'none' ? 1 : clamp01(d / len);
  const e = smooth(p);
  let o = kind === 'none' ? 1 : e;
  let tf = '';
  let filter: string | undefined;
  let clip: string | undefined;
  switch (kind) {
    case 'rise': tf = `translateY(${(1 - e) * 36}px)`; break;
    case 'drop': tf = `translateY(${-(1 - e) * 36}px)`; break;
    case 'pop': { const b = interpolate(d, [0, 8], [0.82, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: backOut }); tf = `scale(${b.toFixed(4)})`; o = clamp01(d / 4); break; }
    case 'slide-l': tf = `translateX(${-(1 - e) * 90}px)`; break;
    case 'slide-r': tf = `translateX(${(1 - e) * 90}px)`; break;
    case 'wipe': clip = `inset(0 ${((1 - e) * 100).toFixed(2)}% 0 0)`; o = 1; break;
    case 'blur': filter = `blur(${((1 - e) * 14).toFixed(1)}px)`; break;
    case 'ghost': o = d < 6 ? 0.35 * clamp01(d / 3) : 0.35 + 0.65 * smooth((d - 6) / 10); break;
    default: break;
  }
  if (out === 'fade') o *= clamp01(left / 6);
  return { style: { opacity: o, ...(tf ? { transform: tf } : {}), ...(filter ? { filter } : {}), ...(clip ? { clipPath: clip } : {}) }, p };
}

// ── hand-drawn strokes ──────────────────────────────────────────────────────────────────────────────────────────────
const jit = (k: number) => Math.sin(k * 12.9898) * 0.5; // a fixed wobble per point (no randomness between frames)
function pathFor(el: DrawEl): string {
  const { x, y, w, h } = el;
  switch (el.shape) {
    case 'circle': {
      const cx = x + w / 2, cy = y + h / 2, rx = w / 2 * 1.06, ry = h / 2 * 1.12;
      const pts: string[] = [];
      for (let i = 0; i <= 40; i++) {
        const a = (-100 + (i / 40) * 385) * Math.PI / 180;
        const k = 1 + 0.035 * Math.sin(3 * a + 1.3) + (i > 34 ? (i - 34) * 0.012 : 0);
        pts.push(`${(cx + Math.cos(a) * rx * k).toFixed(1)},${(cy + Math.sin(a) * ry * k).toFixed(1)}`);
      }
      return `M${pts.join(' L')}`;
    }
    case 'underline': return `M${x},${y + h} Q${x + w * 0.5},${y + h + h * 0.12 + 6} ${x + w},${y + h - h * 0.08}`;
    case 'check': return `M${x},${y + h * 0.55} L${x + w * 0.36},${y + h} L${x + w},${y}`;
    case 'cross': return `M${x},${y} L${x + w},${y + h} M${x + w},${y} L${x},${y + h}`;
    case 'box': return `M${x + 2},${y + 3} L${x + w - 1},${y - 2} L${x + w + 2},${y + h + 1} L${x - 2},${y + h - 2} Z`;
    case 'corners': {
      // four L brackets (a viewfinder) on the box, arms r long
      const a = el.r ?? Math.min(w, h) * 0.08;
      return `M${x},${y + a} L${x},${y} L${x + a},${y} M${x + w - a},${y} L${x + w},${y} L${x + w},${y + a} `
        + `M${x + w},${y + h - a} L${x + w},${y + h} L${x + w - a},${y + h} M${x + a},${y + h} L${x},${y + h} L${x},${y + h - a}`;
    }
    case 'line': {
      const pts = el.pts ?? [[x, y + h], [x + w, y]];
      return `M${pts.map((pt, i) => `${(pt[0] + jit(i) * 3).toFixed(1)},${(pt[1] + jit(i + 7) * 3).toFixed(1)}`).join(' L')}`;
    }
    case 'arrow': {
      const pts = el.pts ?? [[x, y], [x + w * 0.55, y + h * 0.15], [x + w, y + h]];
      const [ax, ay] = pts[pts.length - 1];
      const [bx, by] = pts[pts.length - 2];
      const ang = Math.atan2(ay - by, ax - bx);
      const L = Math.max(24, (el.sw ?? 9) * 3.6);
      const h1 = [ax - L * Math.cos(ang - 0.5), ay - L * Math.sin(ang - 0.5)];
      const h2 = [ax - L * Math.cos(ang + 0.5), ay - L * Math.sin(ang + 0.5)];
      const body = pts.length === 3
        ? `M${pts[0][0]},${pts[0][1]} Q${pts[1][0]},${pts[1][1]} ${ax},${ay}`
        : `M${pts.map((pt) => `${pt[0]},${pt[1]}`).join(' L')}`;
      return `${body} M${h1[0].toFixed(1)},${h1[1].toFixed(1)} L${ax},${ay} L${h2[0].toFixed(1)},${h2[1].toFixed(1)}`;
    }
    default: return '';
  }
}

const DrawMark: React.FC<{ el: DrawEl; d: number; left: number; fps: number; frame: number }> = ({ el, d, left, fps, frame }) => {
  const m = motion(el.in ?? 'none', d, left, el.out);
  if (el.shape === 'fill') {
    const bg = el.c2 ? `linear-gradient(180deg, ${el.c} 0%, ${el.c2} 100%)` : el.c;
    return <div style={{ position: 'absolute', left: el.x, top: el.y, width: el.w, height: el.h, background: bg, borderRadius: el.r ?? 0,
      opacity: (el.op ?? 1) * (m.style.opacity as number ?? 1), transform: [m.style.transform, el.rot ? `rotate(${el.rot}deg)` : ''].filter(Boolean).join(' ') || undefined,
      clipPath: m.style.clipPath }} />;
  }
  if (el.shape === 'burst') {
    // manga focus lines: thin wedges from the frame edge toward the box, flickering every 2 frames
    const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
    const tick = Math.floor(frame / 2);
    const lines = Array.from({ length: 44 }, (_, i) => {
      const a = (i / 44) * Math.PI * 2 + jit(i + tick) * 0.05;
      const inner = 1 + 0.25 * (0.5 + jit(i * 3 + tick));
      const rx = el.w / 2 * inner, ry = el.h / 2 * inner;
      const x1 = cx + Math.cos(a) * rx, y1 = cy + Math.sin(a) * ry;
      const x2 = cx + Math.cos(a) * 1600, y2 = cy + Math.sin(a) * 1600;
      return <line key={i} x1={x1.toFixed(1)} y1={y1.toFixed(1)} x2={x2.toFixed(1)} y2={y2.toFixed(1)} stroke={el.c} strokeWidth={(el.sw ?? 6) * (0.6 + 0.8 * (0.5 + jit(i + 2 * tick)))} strokeLinecap="round" />;
    });
    return <svg width={W} height={H} style={{ position: 'absolute', left: 0, top: 0, opacity: (el.op ?? 0.9) * clamp01(d / 3) * (el.out === 'fade' ? clamp01(left / 6) : 1) }}>{lines}</svg>;
  }
  const dur = Math.max(3, Math.round((el.dur ?? 0.45) * fps));
  const p = smooth(d / dur);
  const fade = el.out === 'fade' ? clamp01(left / 6) : 1;
  return (
    <svg width={W} height={H} style={{ position: 'absolute', left: 0, top: 0, opacity: (el.op ?? 1) * fade, overflow: 'visible' }}>
      <path d={pathFor(el)} fill="none" stroke={el.c} strokeWidth={el.sw ?? 9} strokeLinecap="round" strokeLinejoin="round"
        pathLength={1} strokeDasharray="1 1" strokeDashoffset={(1 - p).toFixed(4)}
        transform={el.rot ? `rotate(${el.rot} ${el.x + el.w / 2} ${el.y + el.h / 2})` : undefined} />
    </svg>
  );
};

// ── boxes and runs ──────────────────────────────────────────────────────────────────────────────────────────────────
const SHADOWS = ['none', '0 6px 18px rgba(0,0,0,0.18)', '0 12px 36px rgba(0,0,0,0.28)', '0 18px 60px rgba(0,0,0,0.42)'];
const boxCss = (b: Box | undefined): React.CSSProperties => (!b ? {} : {
  ...(b.bg ? { background: b.bg } : {}), borderRadius: b.r ?? 0, ...(b.bw ? { border: `${b.bw}px solid ${b.bc ?? '#fff'}` } : {}),
  ...(b.sh ? { boxShadow: SHADOWS[Math.min(3, Math.round(b.sh))] } : {}), ...(b.op !== undefined ? { opacity: b.op } : {}),
  ...(b.glass ? { backdropFilter: 'blur(18px) saturate(1.2)' } : {}),
});

/** One run of text: its face / colour, a highlighter that sweeps in, an underline / strike that draws on. */
const RunSpan: React.FC<{ run: Run; base: RFont; sz: number; color: string; d: number; space: boolean }> = ({ run, base, sz, color, d, space }) => {
  const f = run.f ?? base;
  const sweep = smooth((d - 2) / 8);
  const draw = smooth((d - 6) / 9);
  const deco = (run.u || run.s) ? (
    <svg viewBox="0 0 100 20" preserveAspectRatio="none" style={{ position: 'absolute', left: '-2%', width: '104%', height: run.s ? '0.22em' : '0.24em',
      top: run.s ? '48%' : undefined, bottom: run.s ? undefined : '-0.16em', overflow: 'visible' }}>
      <path d={run.s ? 'M0,10 L100,9' : 'M0,8 Q50,18 100,6'} fill="none" stroke={run.s ?? run.u} strokeWidth={run.s ? 7 : 6} strokeLinecap="round"
        vectorEffect="non-scaling-stroke" pathLength={1} strokeDasharray="1 1" strokeDashoffset={(1 - draw).toFixed(4)} />
    </svg>
  ) : null;
  return (
    <span style={{ ...fontCss(f), color: run.c ?? color, position: 'relative', display: 'inline-block', whiteSpace: 'pre', ...(run.op !== undefined ? { opacity: run.op } : {}),
      ...(run.hl ? { backgroundImage: `linear-gradient(${run.hl}, ${run.hl})`, backgroundRepeat: 'no-repeat', backgroundSize: `${(sweep * 100).toFixed(1)}% 100%`,
        padding: '0 0.14em', borderRadius: '0.06em' } : {}),
      fontSize: sz }}>
      {run.t}{deco}{space ? ' ' : ''}
    </span>
  );
};

// ── text blocks ─────────────────────────────────────────────────────────────────────────────────────────────────────
type LineLay = { line: Line; sz: number; w: number; f0: number };
function layText(el: TextEl, cueF: (c: unknown, d: number) => number): { lines: LineLay[]; w: number; h: number } {
  const maxW = el.w ?? 1000;
  const lines = el.lines.map((ln) => {
    const nat = ln.runs.reduce((a, r, i) => a + textW(r.t, r.f ?? ln.f, ln.sz) + (i ? textW(' ', ln.f, ln.sz) : 0), 0);
    const k = nat > maxW ? maxW / nat : 1;
    return { line: ln, sz: ln.sz * k, w: nat * k, f0: ln.at !== undefined ? cueF(ln.at, -1) : -1 };
  });
  const gap = el.gap ?? 0;
  const h = lines.reduce((a, l, i) => a + l.sz * (l.line.lh ?? 1.08) + (i ? gap : 0), 0);
  return { lines, w: Math.max(...lines.map((l) => l.w)) + (el.icon ? lines[0].sz * 0.9 : 0), h };
}

const TextBlock: React.FC<{ el: TextEl; lay: { lines: LineLay[]; w: number; h: number }; s: number; e: number; frame: number }> = ({ el, lay, s, e, frame }) => {
  const d = frame - s;
  const al = el.al ?? 'c';
  const left = al === 'l' ? el.x : al === 'r' ? el.x - lay.w : el.x - lay.w / 2;
  const whole = motion(el.in ?? 'fade', d, e - frame, el.out);
  const pad = el.box ? { px: el.box.px ?? 24, py: el.box.py ?? 14 } : { px: 0, py: 0 };
  const pulse = el.pulse ? 0.55 + 0.45 * Math.abs(Math.sin((frame / 30) * Math.PI)) : 1;
  return (
    <div style={{ position: 'absolute', left: left - pad.px, top: el.y - pad.py, width: lay.w + pad.px * 2, padding: `${pad.py}px ${pad.px}px`, boxSizing: 'border-box',
      textAlign: al === 'l' ? 'left' : al === 'r' ? 'right' : 'center', ...boxCss(el.box), ...whole.style,
      transform: [whole.style.transform, el.rot ? `rotate(${el.rot}deg)` : ''].filter(Boolean).join(' ') || undefined,
      transformOrigin: al === 'l' ? '0% 50%' : al === 'r' ? '100% 50%' : '50% 50%' }}>
      {lay.lines.map((l, i) => {
        // a line on its own word comes in then (the block's entrance, per line)
        if (l.f0 >= 0 && frame < l.f0) return <div key={i} style={{ height: l.sz * (l.line.lh ?? 1.08) + (i ? el.gap ?? 0 : 0) }} />;
        const ld = l.f0 >= 0 ? frame - l.f0 : d;
        const lm = l.f0 >= 0 ? motion(el.in ?? 'fade', ld, e - frame, undefined) : { style: {} as React.CSSProperties };
        const typed = el.in === 'type' ? Math.ceil(clamp01(ld / Math.max(6, l.line.runs.reduce((a, r) => a + r.t.length, 0) * 1.1)) * 999) : 999;
        let budget = typed;
        return (
          <div key={i} style={{ fontSize: l.sz, lineHeight: l.line.lh ?? 1.08, whiteSpace: 'nowrap', marginTop: i ? el.gap ?? 0 : 0, ...(lm.style),
            ...(el.in === 'type' ? { opacity: 1, transform: undefined } : {}) }}>
            {i === 0 && el.icon && (el.icon === 'dot'
              ? <span style={{ display: 'inline-block', width: l.sz * 0.5, height: l.sz * 0.5, borderRadius: '50%', background: el.ic ?? '#E5484D', marginRight: l.sz * 0.3, verticalAlign: '0.12em', opacity: pulse }} />
              : <span style={{ marginRight: l.sz * 0.25, fontSize: l.sz * 0.9 }}>{el.icon}</span>)}
            {l.line.runs.map((r, j) => {
              if (budget <= 0) return null;
              const t = r.t.slice(0, budget);
              budget -= r.t.length + 1;
              return <RunSpan key={j} run={{ ...r, t }} base={l.line.f} sz={l.sz} color={l.line.c} d={ld} space={j < l.line.runs.length - 1} />;
            })}
          </div>
        );
      })}
    </div>
  );
};

// ── list cards (checklists, crossed-out lists) ──────────────────────────────────────────────────────────────────────
const ListCard: React.FC<{ el: ListEl; s: number; e: number; frame: number; items: { f: number; done: number; t: string; r?: string }[]; stampF: number }> = ({ el, s, e, frame, items, stampF }) => {
  const d = frame - s;
  const shown = items.filter((it) => frame >= it.f);
  const doneN = items.filter((it) => frame >= it.done).length;
  const allDone = doneN === items.length;
  const pad = { px: el.box?.px ?? 36, py: el.box?.py ?? 30 };
  const m = motion(el.in ?? 'pop', d, e - frame, el.out);
  const rowH = el.sz * 1.32 + (el.gapY ?? 16);
  const markS = el.sz * 0.74;
  // numbered cards: each item its own box, the number above its text
  const cards = !!el.itemBox;
  const ib = el.itemBox;
  return (
    <div style={{ position: 'absolute', left: el.x, top: el.y, width: el.w, padding: `${pad.py}px ${pad.px}px`, boxSizing: 'border-box', ...boxCss(el.box), ...m.style,
      transform: [m.style.transform, el.rot ? `rotate(${el.rot}deg)` : ''].filter(Boolean).join(' ') || undefined, transformOrigin: '50% 0%' }}>
      {el.head && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', paddingBottom: el.sz * 0.36,
          ...(el.line ? { borderBottom: `2px solid ${el.line}`, marginBottom: el.sz * 0.42 } : { marginBottom: el.sz * 0.2 }) }}>
          <div style={{ fontSize: el.head.sz, lineHeight: 1.1, whiteSpace: 'nowrap' }}>
            {el.head.runs.map((r, j) => <RunSpan key={j} run={r} base={el.head!.f} sz={el.head!.sz} color={el.head!.c} d={d} space={j < el.head!.runs.length - 1} />)}
          </div>
          {el.count && <div style={{ ...fontCss(el.count.f), color: el.count.c, fontSize: el.count.sz ?? el.head.sz * 0.78 }}>{doneN}/{items.length}</div>}
        </div>
      )}
      {shown.map((it, i) => {
        const rd = frame - it.f;
        const done = frame >= it.done;
        const dd = frame - it.done;
        const latest = i === shown.length - 1;
        const op = !allDone && !latest && el.dim !== undefined ? el.dim : 1;
        const draw = smooth(dd / 7);
        const rowStyle: React.CSSProperties = cards
          ? { display: 'flex', flexDirection: el.num ? 'column' : 'row', alignItems: el.num ? 'flex-start' : 'center', ...boxCss(ib), padding: `${ib?.py ?? 14}px ${ib?.px ?? 22}px`,
            marginBottom: el.gapY ?? 16, boxSizing: 'border-box', ...(done && el.mc && el.mark === 'none' ? { borderColor: el.mc } : {}) }
          : { display: 'flex', alignItems: 'center', height: rowH };
        return (
          <div key={i} style={{ ...rowStyle, opacity: op * smooth(rd / 6), transform: `translateX(${((1 - smooth(rd / 7)) * -16).toFixed(1)}px)` }}>
            {el.mark !== 'none' && el.mark !== 'num' && (
              <svg width={markS} height={markS} viewBox="0 0 40 40" style={{ flex: 'none', marginRight: el.sz * 0.42, overflow: 'visible' }}>
                {(el.mark === 'check' || el.mark === 'fill') && <rect x={2} y={2} width={36} height={36} rx={4} fill="none" stroke={el.cb ?? el.c} strokeWidth={3.2} />}
                {done && el.mark === 'fill' && <rect x={7} y={7} width={26} height={26} rx={3} fill={el.mc} opacity={smooth(dd / 4)} />}
                {el.mark === 'dot' && <circle cx={20} cy={20} r={8} fill={el.mc} />}
                {done && el.mark === 'check' && <path d="M9,21 L17,30 L33,9" fill="none" stroke={el.mc} strokeWidth={5.5} strokeLinecap="round" strokeLinejoin="round"
                  pathLength={1} strokeDasharray="1 1" strokeDashoffset={(1 - draw).toFixed(4)} />}
                {done && el.mark === 'cross' && <path d="M8,8 L32,33 M33,7 L9,32" fill="none" stroke={el.mc} strokeWidth={5} strokeLinecap="round"
                  pathLength={1} strokeDasharray="1 1" strokeDashoffset={(1 - draw).toFixed(4)} />}
              </svg>
            )}
            {el.num && <span style={{ ...fontCss(el.num.f), color: el.num.c, fontSize: cards ? el.sz * 1.25 : el.sz * 0.62, marginRight: cards ? 0 : el.sz * 0.5, flex: 'none',
              lineHeight: 1.05 }}>{String(i + 1).padStart(2, '0')}</span>}
            <span style={{ ...fontCss(el.f), color: el.c, fontSize: el.sz, whiteSpace: 'nowrap', position: 'relative', lineHeight: 1.1 }}>
              {it.t}
              {done && el.strike && (
                <svg viewBox="0 0 100 10" preserveAspectRatio="none" style={{ position: 'absolute', left: '-3%', top: '46%', width: '106%', height: el.sz * 0.16, overflow: 'visible' }}>
                  <path d="M0,6 L100,4" fill="none" stroke={el.strike} strokeWidth={5} vectorEffect="non-scaling-stroke" strokeLinecap="round"
                    pathLength={1} strokeDasharray="1 1" strokeDashoffset={(1 - smooth((dd - 3) / 8)).toFixed(4)} />
                </svg>
              )}
            </span>
            {it.r && <span style={{ ...fontCss(el.rf ?? el.f), color: el.rc ?? el.c, fontSize: el.sz * 0.82, marginLeft: 'auto', paddingLeft: el.sz * 0.5, whiteSpace: 'nowrap' }}>{it.r}</span>}
          </div>
        );
      })}
      {el.stamp && stampF >= 0 && frame >= stampF && (() => {
        const sd = frame - stampF;
        const k = interpolate(sd, [0, 9], [1.5, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: backOut });
        const sz = el.stamp.sz ?? el.sz * 1.1;
        const D = sz * 3.4;
        return (
          <div style={{ position: 'absolute', right: -D * 0.18, bottom: -D * 0.32, width: D, height: D, borderRadius: '50%', border: `${Math.max(3, sz * 0.06)}px solid ${el.stamp.c}`,
            display: 'flex', alignItems: 'center', justifyContent: 'center', transform: `rotate(${(-10 + (1 - clamp01(sd / 9)) * -25).toFixed(1)}deg) scale(${k.toFixed(3)})`,
            opacity: clamp01(sd / 4), background: 'transparent' }}>
            <span style={{ ...fontCss(el.stamp.f), color: el.stamp.c, fontSize: sz, whiteSpace: 'nowrap' }}>{el.stamp.t}</span>
          </div>
        );
      })()}
    </div>
  );
};

// ── follow card ─────────────────────────────────────────────────────────────────────────────────────────────────────
const FollowCard: React.FC<{ el: FollowEl; s: number; e: number; frame: number; btnF: number; avatar?: string }> = ({ el, s, e, frame, btnF, avatar }) => {
  const d = frame - s;
  const m = motion(el.in ?? 'drop', d, e - frame, el.out);
  const pad = { px: el.box?.px ?? 30, py: el.box?.py ?? 22 };
  const A = el.name.sz * (el.sub ? 1.95 : 1.5);
  const done = btnF >= 0 && frame >= btnF;
  const bd = frame - btnF;
  const bk = done ? interpolate(bd, [0, 4, 9], [1, 1.1, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) : 1;
  // wide enough for its name and both button labels (a narrow reference card hid the name under the button)
  const textCol = Math.max(textW(el.name.t, el.name.f, el.name.sz), el.sub ? textW(el.sub.t, el.sub.f, el.sub.sz) : 0);
  const btnW = Math.max(textW(el.btn.t, el.btn.f, el.btn.sz), textW(el.btn.dt, el.btn.f, el.btn.sz)) + el.btn.sz * 2.1;
  const width = Math.min(W - 48, Math.max(el.w, pad.px * 2 + A + el.name.sz * 0.5 + textCol + el.name.sz * 0.5 + btnW));
  const left = Math.min(Math.max(24, el.x), W - 24 - width);
  return (
    <div style={{ position: 'absolute', left, top: el.y, width, padding: `${pad.py}px ${pad.px}px`, boxSizing: 'border-box', display: 'flex', alignItems: 'center',
      ...boxCss(el.box), ...m.style }}>
      <div style={{ width: A, height: A, borderRadius: '50%', flex: 'none', overflow: 'hidden', border: el.ring ? `${Math.max(3, A * 0.04)}px solid ${el.ring}` : undefined,
        background: '#ccc', marginRight: el.name.sz * 0.5, boxSizing: 'border-box' }}>
        {avatar && <Img src={avatar} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ ...fontCss(el.name.f), color: el.name.c, fontSize: el.name.sz, lineHeight: 1.05, whiteSpace: 'nowrap' }}>{el.name.t}</div>
        {el.sub && <div style={{ ...fontCss(el.sub.f), color: el.sub.c, fontSize: el.sub.sz, lineHeight: 1.15, whiteSpace: 'nowrap' }}>{el.sub.t}</div>}
      </div>
      <div style={{ ...fontCss(el.btn.f), fontSize: el.btn.sz, color: done ? el.btn.dc : el.btn.c, background: done ? el.btn.dbg : el.btn.bg, borderRadius: 999,
        padding: '0.42em 1.05em', whiteSpace: 'nowrap', flex: 'none', marginLeft: el.name.sz * 0.4, transform: `scale(${bk.toFixed(3)})` }}>{done ? el.btn.dt : el.btn.t}</div>
    </div>
  );
};

const ImageCard: React.FC<{ el: ImageEl; s: number; e: number; frame: number }> = ({ el, s, e, frame }) => {
  if (!el.src) return null;
  const d = frame - s;
  const m = motion(el.in ?? 'pop', d, e - frame, el.out);
  const kb = 1 + 0.06 * clamp01(d / Math.max(1, e - s));
  return (
    <div style={{ position: 'absolute', left: el.x, top: el.y, width: el.w, height: el.h, overflow: 'hidden', borderRadius: el.r ?? 0, boxSizing: 'border-box',
      ...(el.bw ? { border: `${el.bw}px solid ${el.bc ?? '#fff'}` } : {}), ...m.style,
      transform: [m.style.transform, el.rot ? `rotate(${el.rot}deg)` : ''].filter(Boolean).join(' ') || undefined }}>
      {el.video
        ? <OffthreadVideo src={el.src} muted style={{ width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${kb.toFixed(4)})` }} />
        : <Img src={el.src} style={{ width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${kb.toFixed(4)})` }} />}
    </div>
  );
};

// ── tiles (a grid of labels that light up) ─────────────────────────────────────────────────────────────────────────
const Tiles: React.FC<{ el: TilesEl; s: number; e: number; frame: number; t: { f: number; on: number }[] }> = ({ el, s, e, frame, t }) => {
  const m = motion(el.in ?? 'fade', frame - s, e - frame, el.out);
  const gap = el.gap ?? 12;
  const tw = (el.w - gap * (el.cols - 1)) / el.cols;
  return (
    <div style={{ position: 'absolute', left: el.x, top: el.y, width: el.w, ...boxCss(el.box), ...m.style }}>
      {el.items.map((it, i) => {
        const p = t[i];
        if (!p || frame < p.f) return null;
        const lit = p.on >= 0 && frame >= p.on;
        const ld = frame - p.on;
        const k = lit ? interpolate(ld, [0, 4, 9], [1, 1.06, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) : 1;
        const col = i % el.cols, row = Math.floor(i / el.cols);
        return (
          <div key={i} style={{ position: 'absolute', left: col * (tw + gap), top: row * (el.th + gap), width: tw, height: el.th, borderRadius: el.r ?? 6,
            background: lit ? it.bg ?? el.bg : el.bg, ...(el.bw ? { border: `${el.bw}px solid ${lit ? it.bg ?? el.bc ?? '#fff' : el.bc ?? '#fff'}` } : {}), boxSizing: 'border-box',
            display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: smooth((frame - p.f) / 6), transform: `scale(${k.toFixed(3)})`,
            ...(lit ? { boxShadow: `0 0 28px ${it.bg ?? el.bg}66` } : {}) }}>
            <span style={{ ...fontCss(el.f), color: lit ? it.c ?? el.c : el.c, fontSize: el.sz, whiteSpace: 'nowrap' }}>{it.t}</span>
          </div>
        );
      })}
    </div>
  );
};

// ── comment card (avatar, handle, the comment typed out, heart, a reply pill) ─────────────────────────────────────
const CommentCard: React.FC<{ el: CommentEl; s: number; e: number; frame: number; replyF: number; avatar?: string }> = ({ el, s, e, frame, replyF, avatar }) => {
  const d = frame - s;
  const m = motion(el.in ?? 'rise', d, e - frame, el.out);
  const pad = { px: el.box?.px ?? 24, py: el.box?.py ?? 18 };
  const A = el.text.sz * 1.5;
  const n = el.type ? Math.min(el.text.t.length, Math.max(0, Math.floor((d - 4) / 2))) : el.text.t.length;
  const cursor = el.type && Math.floor(frame / 8) % 2 === 0;
  const rd = frame - replyF;
  return (
    <div style={{ position: 'absolute', left: el.x, top: el.y, width: el.w, ...m.style }}>
      <div style={{ display: 'flex', alignItems: 'center', padding: `${pad.py}px ${pad.px}px`, boxSizing: 'border-box', ...boxCss(el.box) }}>
        <div style={{ width: A, height: A, borderRadius: '50%', overflow: 'hidden', flex: 'none', background: '#ccc', marginRight: el.text.sz * 0.45 }}>
          {avatar && <Img src={avatar} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          {el.handle && <div style={{ ...fontCss(el.handle.f), color: el.handle.c, fontSize: el.handle.sz, lineHeight: 1.2 }}>{el.handle.t}</div>}
          <div style={{ ...fontCss(el.text.f), color: el.text.c, fontSize: el.text.sz, lineHeight: 1.1, whiteSpace: 'nowrap' }}>
            {el.text.t.slice(0, n)}{el.type && <span style={{ opacity: cursor ? 1 : 0 }}>|</span>}
          </div>
        </div>
        {el.heart && <span style={{ color: el.heart, fontSize: el.text.sz * 0.8, marginLeft: el.text.sz * 0.4, flex: 'none' }}>♥</span>}
      </div>
      {el.reply && replyF >= 0 && frame >= replyF && (
        <div style={{ display: 'inline-block', marginTop: 12, ...fontCss(el.reply.f), fontSize: el.reply.sz, color: el.reply.c, background: el.reply.bg, borderRadius: 999,
          padding: '0.35em 0.9em', opacity: clamp01(rd / 4), transform: `scale(${interpolate(rd, [0, 6], [0.85, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: backOut }).toFixed(3)})`,
          transformOrigin: '0% 50%' }}>{el.reply.t}</div>
      )}
    </div>
  );
};

// ── background of a section ─────────────────────────────────────────────────────────────────────────────────────────
const FX: Record<string, string> = {
  lines: 'repeating-linear-gradient(0deg, rgba(255,255,255,0.045) 0px, rgba(255,255,255,0.045) 2px, transparent 2px, transparent 6px)',
  grain: 'repeating-radial-gradient(circle at 17% 32%, rgba(255,255,255,0.03) 0px, transparent 1px, transparent 3px)',
  vignette: 'radial-gradient(ellipse 85% 70% at 50% 45%, rgba(0,0,0,0) 55%, rgba(0,0,0,0.38) 100%)',
};
const Background: React.FC<{ sec: Section }> = ({ sec }) => {
  const fx = sec.bg.fx ? <AbsoluteFill style={{ backgroundImage: FX[sec.bg.fx] }} /> : null;
  return <>{bgLayer(sec)}{fx}</>;
};
const bgLayer = (sec: Section) => {
  const { k, c = '#111111', c2 } = sec.bg;
  if (k === 'video' || k === 'blur') return <AbsoluteFill style={{ background: c ?? '#000' }} />;
  if (k === 'grad') return <AbsoluteFill style={{ background: `radial-gradient(ellipse 95% 75% at 50% 28%, ${c} 0%, ${c2 ?? c} 100%)` }} />;
  if (k === 'vgrad') return <AbsoluteFill style={{ background: `linear-gradient(180deg, ${c} 0%, ${c2 ?? c} 100%)` }} />;
  if (k === 'grid') {
    const line = c2 ?? 'rgba(255,255,255,0.07)';
    return <AbsoluteFill style={{ background: c, backgroundImage: `linear-gradient(${line} 2px, transparent 2px), linear-gradient(90deg, ${line} 2px, transparent 2px)`, backgroundSize: '72px 72px' }} />;
  }
  if (k === 'glow') return <AbsoluteFill style={{ background: `radial-gradient(circle 520px at 50% 46%, ${c2 ?? 'rgba(255,255,255,0.18)'} 0%, rgba(0,0,0,0) 100%), ${c}` }} />;
  return <AbsoluteFill style={{ background: c }} />;
};

const median = (xs: number[]) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

export const MotionRef: React.FC<RefProps> = (p) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const doc = p.doc;
  const plan = useMemo(() => {
    const words = p.words ?? [];
    const cue = makeEditCue(words);
    const last = durationInFrames - 1;
    const fr = (sec: number) => Math.max(0, Math.round(sec * fps));
    const cueF = (c: unknown, d: number) => { const v = cue(c as string | number | undefined, d); return v < 0 ? -1 : fr(v); };

    // the speaker's face over the whole video (its median box): the framing and the caption height plan against it
    const faces = p.faces ?? [];
    const face = faces.length ? { x: median(faces.map((f) => f.x)), y: median(faces.map((f) => f.y)), w: median(faces.map((f) => f.w)), h: median(faces.map((f) => f.h)) }
      : { x: 0.32, y: 0.3, w: 0.36, h: 0.2 };
    const fcx = (face.x + face.w / 2) * W, fcy = (face.y + face.h / 2) * H;
    // the top of the client's head (the matte's own measure, else above the face box)
    const tops = (p.cutouts ?? []).map((c) => c.top).filter((v): v is number => typeof v === 'number' && v >= 0);
    const headTop = tops.length ? median(tops) : (face.y - face.h * 0.45) * H;
    // cut-out framing: the head moved down to the reference's head line (never up — the body would leave the bottom
    // edge), so the titles behind / above the head get the room they had in the reference
    const dy = doc.face?.top !== undefined
      ? Math.round(Math.min(0.17 * H, Math.max(0, doc.face.top * H - headTop)))
      : Math.round(Math.min(0.17 * H, Math.max(0, ((doc.face ? doc.face.cy - doc.face.h / 2 : face.y) - face.y) * H * 0.8)));

    const secs = (doc.sections.length ? doc.sections : [{ at: 0, bg: { k: 'video' as const }, spk: { m: 'full' as const } }])
      .map((sc, i) => ({ sc, s: i === 0 ? 0 : cueF(sc.at, -1) })).filter((x, i) => i === 0 || x.s > 0).sort((a, b) => a.s - b.s);
    const cuts = (p.cutouts ?? []).map((c) => ({ src: c.src, s: Math.round(c.s * fps), e: Math.round(c.e * fps), top: typeof c.top === 'number' && c.top >= 0 ? c.top : null }))
      .filter((c) => c.src && c.e > c.s);
    // where the client's face / head are on screen at a frame (that frame's section: cut-out moved by dy, zoom about the face)
    // (the head line over [f, f2]: the highest the matte saw in the windows it spans)
    const geoAt = (f: number, f2 = f) => {
      let sc = secs[0].sc;
      for (const x of secs) if (f >= x.s) sc = x.sc;
      if (sc.spk.m === 'pip' || sc.spk.m === 'none') return null;
      const wt = cuts.filter((c) => c.top !== null && c.s < f2 + 1 && c.e > f).map((c) => c.top as number);
      const top = wt.length ? Math.min(...wt) : headTop;
      // a small presenter: the cut-out shrunk toward the bottom edge, centred on spk.x
      if (sc.spk.m === 'cut' && cuts.length && (sc.spk.s ?? 1) < 1) {
        const k = sc.spk.s as number, tx = (sc.spk.x ?? W / 2) - W / 2;
        const X = (v: number) => W / 2 + (v - W / 2) * k + tx, Y = (v: number) => H + (v - H) * k;
        const hw = face.w * W / 2, hh = face.h * H / 2;
        return { fx0: X(fcx - hw), fx1: X(fcx + hw), fy0: Y(fcy - hh), fy1: Y(fcy + hh), ht: Y(top), hx0: X(fcx - hw * 1.5), hx1: X(fcx + hw * 1.5) };
      }
      const d = sc.spk.m === 'cut' && cuts.length ? dy : 0;
      const z = Math.max(1, sc.spk.z ?? 1);
      const hw = (face.w * W / 2) * z, hh = (face.h * H / 2) * z;
      return { fx0: fcx - hw, fx1: fcx + hw, fy0: fcy - hh + d, fy1: fcy + hh + d, ht: fcy - (fcy - top) * z + d, hx0: fcx - hw * 1.5, hx1: fcx + hw * 1.5 };
    };
    const over = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
    // a card's height as laid out (estimate)
    const cardH = (el: ListEl | FollowEl | TilesEl | CommentEl) => el.k === 'list'
      ? (el.head ? el.head.sz * 1.1 + el.sz * 0.8 : 0) + el.items.length * (el.itemBox ? el.sz * (el.num ? 2.6 : 1.4) + (el.itemBox.py ?? 14) * 2 + (el.gapY ?? 16) : el.sz * 1.32 + (el.gapY ?? 16)) + (el.box?.py ?? 30) * 2
      : el.k === 'tiles' ? Math.ceil(el.items.length / el.cols) * (el.th + (el.gap ?? 12))
      : el.k === 'comment' ? el.text.sz * 2.4 + (el.box?.py ?? 20) * 2 + (el.reply ? el.reply.sz * 2 : 0)
      : el.name.sz * 2 + (el.box?.py ?? 22) * 2;
    const secAt = (f: number) => { let sc = secs[0].sc; for (const q of secs) if (q.s <= f) sc = q.sc; return sc; };

    const els = doc.els.map((el, k) => {
      let s = cueF(el.at, -1);
      if (s < 0 || s > last) return null;
      const dflt = el.k === 'list' ? 6 : el.k === 'follow' || el.k === 'tiles' || el.k === 'comment' ? 4 : el.k === 'draw' ? 2.5 : 3;
      let e = el.to !== undefined ? cueF(el.to, s / fps + dflt) : s + fr(dflt);
      e = Math.min(durationInFrames, Math.max(e, s + 6));
      let lay: ReturnType<typeof layText> | null = null;
      let items: { f: number; done: number; t: string; r?: string }[] = [];
      let stampF = -1, btnF = -1;
      if (el.k === 'text') lay = layText(el, cueF);
      if (el.k === 'list') {
        items = el.items.map((it) => { const f = Math.max(s, cueF(it.at, s / fps)); return { f, done: it.done !== undefined ? Math.max(f + 4, cueF(it.done, f / fps + 0.8)) : f + fr(0.8), t: it.t, ...(it.r ? { r: it.r } : {}) }; });
        if (el.to === undefined) e = Math.min(durationInFrames, Math.max(...items.map((it) => it.done)) + fr(2));
        // a card with no header comes in with its first item (an empty box was showing before it)
        if (!el.head && items.length) { s = Math.max(s, Math.min(...items.map((it) => it.f)) - 4); e = Math.min(durationInFrames, Math.max(e, s + 6)); }
        if (el.stamp) stampF = cueF(el.stamp.at, -1);
      }
      if (el.k === 'follow' && el.btn.at !== undefined) btnF = cueF(el.btn.at, -1);
      let tiles: { f: number; on: number }[] = [];
      let replyF = -1;
      if (el.k === 'tiles') {
        tiles = el.items.map((it) => { const f = Math.max(s, cueF(it.at, s / fps)); return { f, on: it.on !== undefined ? Math.max(f, cueF(it.on, -1)) : -1 }; });
        if (el.to === undefined) e = Math.min(durationInFrames, Math.max(...tiles.map((x) => Math.max(x.f, x.on))) + fr(2));
      }
      if (el.k === 'comment' && el.reply) replyF = cueF(el.reply.at, -1);

      // ── a text block stays on the canvas: an x that is plainly the block's LEFT edge while it is centred / right-aligned
      // (it would start off-screen) is read as that; then it is pushed inside the frame. A "box" in the section's own
      // colour is the background measured around the letters, not a panel — dropped.
      let x = 'x' in el ? el.x : 0;
      let tbox = el.k === 'text' ? el.box : undefined;
      if (el.k === 'text' && lay) {
        const al = el.al ?? 'c';
        const padX = tbox ? tbox.px ?? 24 : 0;
        const span = el.w ?? lay.w;
        if (al === 'c' && x - lay.w / 2 - padX < 0 && x + span <= W) x += span / 2;
        else if (al === 'r' && x - lay.w - padX < 0 && x + span <= W) x += span;
        const left = (al === 'l' ? x : al === 'r' ? x - lay.w : x - lay.w / 2) - padX;
        const right = left + lay.w + padX * 2;
        if (left < 24) x += 24 - left;
        else if (right > W - 24) x -= Math.min(right - (W - 24), left - 24);
        if (tbox?.bg && !tbox.bw && (nearBg(tbox.bg, secAt(s).bg) || (!tbox.px && !tbox.py))) tbox = undefined;
      }

      // ── the client's speaker is not the reference's: keep each element's relation to the head ──
      let y = 'y' in el ? el.y : 0;
      let layer = el.lay;
      const g = geoAt(s, e);
      if (g && el.k === 'text' && lay) {
        const bl = el.al === 'l' ? x : el.al === 'r' ? x - lay.w : x - lay.w / 2;
        // a title behind the head: the share of its worst line the head hides
        const hidden = (yy: number) => {
          let top = yy, worst = 0;
          lay.lines.forEach((l, i) => {
            top += i ? el.gap ?? 0 : 0;
            const lh = l.sz * (l.line.lh ?? 1.08);
            const x0 = el.al === 'l' ? bl : el.al === 'r' ? bl + lay.w - l.w : bl + (lay.w - l.w) / 2;
            worst = Math.max(worst, (over(x0, x0 + l.w, g.hx0, g.hx1) * over(top, top + lh, g.ht, H)) / Math.max(1, l.w * lh));
            top += lh;
          });
          return worst;
        };
        if (el.lay === 'back' && hidden(y) > 0.2) {
          // up until it only tucks behind the head as in the reference (an eighth of its last line), not into the top UI
          const last = lay.lines[lay.lines.length - 1];
          y = Math.max(150, Math.min(y, g.ht + last.sz * 0.12 - lay.h));
          if (hidden(y) > 0.3) layer = 'front';
        }
      }
      // a card / text in front never sits on the face: above it when there is room, else below the chin
      if (g && layer !== 'back' && (el.k === 'text' || el.k === 'list' || el.k === 'follow' || el.k === 'tiles' || el.k === 'comment')) {
        const bw = el.k === 'text' && lay ? lay.w + (el.box ? (el.box.px ?? 24) * 2 : 0) : (el as ListEl | FollowEl | TilesEl | CommentEl).w;
        const bh = el.k === 'text' && lay ? lay.h + (el.box ? (el.box.py ?? 14) * 2 : 0) : cardH(el as ListEl | FollowEl | TilesEl | CommentEl);
        const bx = el.k === 'text' ? (el.al === 'l' ? x : el.al === 'r' ? x - bw : x - bw / 2) : (el as ListEl | FollowEl | TilesEl | CommentEl).x;
        const fa = (g.fx1 - g.fx0) * (g.fy1 - g.fy0);
        if ((over(bx, bx + bw, g.fx0, g.fx1) * over(y, y + bh, g.fy0, g.fy1)) / Math.max(1, fa) > 0.2) {
          if (g.fy0 - 16 - bh >= 150) y = g.fy0 - 16 - bh;
          else if (g.fy1 + 16 + bh <= H - 300) y = g.fy1 + 16;
          else if (el.k === 'text' && lay) {
            // no room either side (a big two-line title): behind the speaker, its last line tucked behind the head —
            // as the reference's big titles sit — never over the face
            layer = 'back';
            y = Math.max(150, Math.min(y, g.ht + lay.lines[lay.lines.length - 1].sz * 0.12 - lay.h));
          }
        }
      }
      const placed = { ...el, ...('y' in el ? { y } : {}), ...(el.k === 'text' ? { x, box: tbox } : {}), ...(layer ? { lay: layer } : {}) } as RefEl;
      return { el: placed, k, s, e, lay, items, stampF, btnF, tiles, replyF };
    }).filter((x): x is NonNullable<typeof x> => !!x);
    // one line in two faces read as two texts side by side ("Angin" + "terperangkap."): the second follows the first's
    // real width (the client's words are not the reference's length — fixed x's collide or leave a hole)
    const oneLine = els.filter((q) => q.el.k === 'text' && q.lay && q.lay.lines.length === 1 && ((q.el as TextEl).al ?? 'c') === 'l')
      .sort((a, b) => (a.el as TextEl).x - (b.el as TextEl).x);
    for (const b of oneLine) {
      const bsz = b.lay!.lines[0].sz;
      for (const a of oneLine) {
        const be = b.el as TextEl, ae = a.el as TextEl, asz = a.lay!.lines[0].sz;
        if (a === b || ae.x >= be.x || a.e <= b.s || b.e <= a.s || Math.abs(ae.y - be.y) > 0.6 * Math.min(asz, bsz)) continue;
        const aEnd = ae.x + a.lay!.w + (ae.box ? (ae.box.px ?? 24) * 2 : 0);
        if (be.x - aEnd > 3 * asz) continue;
        b.el = { ...be, x: Math.round(aEnd + 0.28 * Math.max(asz, bsz)) };
      }
    }
    // two texts in front at once that collide (the director's later text over an earlier title): the later one goes
    // under the earlier when it fits, else the earlier leaves as the later comes in
    const rectOf = (q: (typeof els)[number]) => {
      const te = q.el as TextEl, L = q.lay!;
      const px = te.box ? te.box.px ?? 24 : 0, py = te.box ? te.box.py ?? 14 : 0;
      const al = te.al ?? 'c', left = (al === 'l' ? te.x : al === 'r' ? te.x - L.w : te.x - L.w / 2) - px;
      return { x0: left, x1: left + L.w + px * 2, y0: te.y - py, y1: te.y + L.h + py };
    };
    const fronts = els.filter((q) => q.el.k === 'text' && q.lay && (q.el as TextEl).lay !== 'back').sort((a, b) => a.s - b.s);
    for (let j = 0; j < fronts.length; j++) {
      for (let i = 0; i < j; i++) {
        const a = fronts[i], b = fronts[j];
        if (a.e <= b.s || b.e <= a.s) continue;
        const ra = rectOf(a), rb = rectOf(b);
        const ov = over(ra.x0, ra.x1, rb.x0, rb.x1) * over(ra.y0, ra.y1, rb.y0, rb.y1);
        if (ov / Math.max(1, Math.min((ra.x1 - ra.x0) * (ra.y1 - ra.y0), (rb.x1 - rb.x0) * (rb.y1 - rb.y0))) < 0.12) continue;
        const dy2 = ra.y1 + 20 - rb.y0;
        if (rb.y1 + dy2 <= H - 320) b.el = { ...(b.el as TextEl), y: Math.round((b.el as TextEl).y + dy2) };
        else a.e = Math.max(a.s + 6, b.s);
      }
    }
    // the follow card is the ending (the director sometimes cues it on an early "follow")
    for (const q of els) {
      if (q.el.k !== 'follow' || q.s >= durationInFrames * 0.6) continue;
      const len = Math.min(q.e - q.s, fr(5));
      const s2 = Math.max(0, durationInFrames - len - fr(0.3));
      if (q.btnF >= 0) q.btnF = Math.min(s2 + len - 10, s2 + Math.max(0, q.btnF - q.s));
      q.s = s2;
      q.e = Math.min(durationInFrames, s2 + len + fr(0.3));
    }
    // a text in the section's own colour is invisible: in the reference it sat on a card ("KAN" pink inside a dark list
    // box) that the client's shorter content no longer puts under it. With no card / panel / own box behind it, such a
    // run takes the section's most contrasting text colour.
    const backing = (q: (typeof els)[number]) => {
      const el = q.el;
      if (el.k === 'draw') return el.shape === 'fill' ? { x0: el.x, x1: el.x + el.w, y0: el.y, y1: el.y + el.h } : null;
      if (el.k === 'list' || el.k === 'tiles' || el.k === 'comment' || el.k === 'follow') return { x0: el.x, x1: el.x + el.w, y0: el.y, y1: el.y + cardH(el) };
      return null;
    };
    for (const q of els) {
      const te = q.el as TextEl;
      if (te.k !== 'text' || !q.lay || te.box?.bg) continue;
      const bg = secAt(q.s).bg;
      // practically the same colour (a designed tone-on-tone word, e.g. a faint big "03", is further off and stays)
      const ghost = (c?: string) => { const a = rgbOf(c); return !!a && [bg.c, bg.c2].some((x) => { const v = rgbOf(x); return !!v && Math.hypot(a[0] - v[0], a[1] - v[1], a[2] - v[2]) < 16; }); };
      if (!te.lines.some((l) => ghost(l.c) || l.runs.some((r) => !r.hl && ghost(r.c)))) continue;
      const rt = rectOf(q), area = Math.max(1, (rt.x1 - rt.x0) * (rt.y1 - rt.y0));
      const card = els.find((o) => { const b = o !== q && o.s < q.e && q.s < o.e ? backing(o) : null; return !!b && over(rt.x0, rt.x1, b.x0, b.x1) * over(rt.y0, rt.y1, b.y0, b.y1) / area > 0.5; });
      // on its card: it comes in with the card (it is unreadable on the bare background before)
      if (card) { if (card.s > q.s) q.s = Math.min(card.s, q.e - 6); continue; }
      // the section's other text colours, the farthest from its background
      const ref = rgbOf(bg.c) ?? [128, 128, 128];
      let best = '', bd = 0;
      for (const o of els) {
        if (o.el.k !== 'text' || secAt(o.s) !== secAt(q.s)) continue;
        for (const l of (o.el as TextEl).lines) for (const c of [l.c, ...l.runs.map((r) => r.c)]) {
          const v = rgbOf(c);
          const dd = v ? Math.hypot(v[0] - ref[0], v[1] - ref[1], v[2] - ref[2]) : 0;
          if (dd > bd) { bd = dd; best = c!; }
        }
      }
      if (bd < 120) best = ref[0] * 0.299 + ref[1] * 0.587 + ref[2] * 0.114 > 150 ? '#111111' : '#FFFFFF';
      const fix = (l: TextEl['lines'][number]) => ({ ...l, c: ghost(l.c) ? best : l.c, runs: l.runs.map((r) => (!r.hl && ghost(r.c) ? { ...r, c: best } : r)) });
      q.el = { ...te, lines: te.lines.map(fix) };
      // (the text is drawn from its layout's lines)
      q.lay = { ...q.lay, lines: q.lay.lines.map((l) => ({ ...l, line: fix(l.line) })) };
    }

    // captions
    const cap = doc.captions;
    const keyOf = new Map<number, string | true>();
    for (const k of doc.keys ?? []) Array.isArray(k) ? keyOf.set(k[0], k[1]) : keyOf.set(k, true);
    const offs = (cap.off ?? []).map(([a, b]) => [cueF(a, -1), cueF(b, -1)] as [number, number]).filter(([a, b]) => a >= 0 && b > a);
    const pages = cap.on ? toPages(words, Math.max(1, cap.max)) : [];

    const sfx = (p.sfx !== false ? doc.sfx ?? [] : []).map((x, k) => {
      const n = SFX_N[x.s];
      const f = cueF(x.at, -1);
      return n && f >= 0 ? { f, src: staticFile(`sfx-lib/${x.s}_${(k % n) + 1}.mp3`), v: x.v ?? 0.45 } : null;
    }).filter((x): x is { f: number; src: string; v: number } => !!x);
    // captions under the face in the reference keep its distance below the chin (px)
    const capGap = doc.face && cap.y > doc.face.cy * H ? cap.y - (doc.face.cy + doc.face.h / 2) * H : null;
    return { cue, cueF, face, fcx, fcy, dy, secs, cuts, els, cap, keyOf, offs, pages, sfx, capGap };
  }, [p.words, p.faces, p.cutouts, doc, fps, durationInFrames]);

  // ── this frame ──
  let cur = plan.secs[0];
  for (const x of plan.secs) if (frame >= x.s) cur = x;
  const sec = cur.sc;
  const secD = frame - cur.s;
  const haveCut = plan.cuts.length > 0;
  const mode = sec.spk.m === 'cut' && !haveCut ? 'full' : sec.spk.m;
  const z = Math.max(1, sec.spk.z ?? 1);
  const push = 1 + (doc.push ?? 0) * smooth(secD / (fps * 6));
  const dy = mode === 'cut' ? plan.dy : 0;
  const camT = `translate(0px, ${dy}px) scale(${(z * push).toFixed(4)})`;
  const camO = `${plan.fcx.toFixed(0)}px ${plan.fcy.toFixed(0)}px`;
  // the cut-out: framed like the camera, or a small presenter (shrunk toward the bottom edge, its cut sides faded)
  const small = mode === 'cut' && (sec.spk.s ?? 1) < 1 ? (sec.spk.s as number) : 0;
  const cutT = small ? `translate(${((sec.spk.x ?? W / 2) - W / 2).toFixed(0)}px, 0px) scale(${small.toFixed(4)})` : camT;
  const cutO = small ? `${W / 2}px ${H}px` : camO;
  const cutMask = small ? 'linear-gradient(90deg, rgba(0,0,0,0) 0%, #000 8%, #000 92%, rgba(0,0,0,0) 100%)' : undefined;
  const fadeIn = sec.tr === 'fade' ? clamp01(secD / 8) : 1;

  const live = plan.els.filter((x) => frame >= x.s && frame < x.e);
  const back = live.filter((x) => x.el.lay === 'back');
  const front = live.filter((x) => x.el.lay !== 'back');
  // the speaker over the words behind them: in a cut section always, over the full frame while a "back" element is up
  const showCut = haveCut && (mode === 'cut' || (mode === 'full' && back.length > 0));

  // raw video window: the full frame, or the pip
  let wrap: React.CSSProperties = { position: 'absolute', left: 0, top: 0, width: W, height: H, overflow: 'hidden' };
  let inner: React.CSSProperties = { position: 'absolute', left: 0, top: 0, width: W, height: H, transform: camT, transformOrigin: camO,
    ...(sec.bg.k === 'blur' && mode === 'cut' ? { filter: 'blur(28px) brightness(0.75)' } : {}) };
  let rawOn = mode === 'full' || mode === 'pip' || (mode === 'cut' && sec.bg.k === 'blur');
  if (mode === 'pip') {
    const S = sec.spk.s ?? 420;
    const isCircle = (sec.spk.shape ?? 'circle') === 'circle';
    const ww = S, hh = isCircle ? S : S * (sec.spk.ar ?? 1.6);
    const cx = sec.spk.x ?? W / 2, cy = sec.spk.y ?? H * 0.62;
    const fh = plan.face.h * H;
    const cover = Math.max(ww / W, hh / H);
    const k = Math.max(cover, isCircle ? (hh * 0.42) / Math.max(1, fh) : cover) * z;
    let tx = ww / 2 - plan.fcx * k, ty = hh / 2 - plan.fcy * k;
    tx = Math.min(0, Math.max(ww - W * k, tx));
    ty = Math.min(0, Math.max(hh - H * k, ty));
    wrap = { position: 'absolute', left: cx - ww / 2, top: cy - hh / 2, width: ww, height: hh, overflow: 'hidden', borderRadius: isCircle ? '50%' : sec.spk.r ?? 36,
      boxSizing: 'border-box', ...(sec.spk.bw ? { border: `${sec.spk.bw}px solid ${sec.spk.bc ?? '#fff'}` } : {}), boxShadow: '0 18px 50px rgba(0,0,0,0.35)' };
    inner = { position: 'absolute', left: 0, top: 0, width: W, height: H, transformOrigin: '0 0', transform: `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${k.toFixed(4)})` };
  }
  if (mode === 'none') rawOn = false;

  // captions
  const cap = plan.cap;
  const t = frame / fps;
  const page = cap.on && !plan.offs.some(([a, b]) => frame >= a && frame < b) ? plan.pages.find((pg) => t >= pg.start && t < pg.end) : undefined;

  return (
    <AbsoluteFill style={{ background: '#000', overflow: 'hidden' }}>
      <AbsoluteFill style={{ opacity: fadeIn }}>
        <Background sec={sec} />
      </AbsoluteFill>
      {/* the raw video: one element for the whole edit (full frame / blurred backdrop / pip window), never re-parented */}
      <div style={{ ...wrap, opacity: rawOn ? 1 : 0 }}>
        <div style={inner}>
          <OffthreadVideo src={p.video} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        </div>
      </div>
      {back.map((x) => <El key={`b${x.k}`} x={x} frame={frame} fps={fps} avatar={p.avatar} />)}
      {/* the speaker cut out (one element per window, never re-parented) */}
      {plan.cuts.map((c, i) => (
        <Sequence key={`cut${i}`} from={c.s} durationInFrames={c.e - c.s}>
          <AbsoluteFill style={{ transform: cutT, transformOrigin: cutO, opacity: showCut ? 1 : 0, ...(cutMask ? { WebkitMaskImage: cutMask, maskImage: cutMask } : {}) }}>
            <OffthreadVideo src={c.src} muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          </AbsoluteFill>
        </Sequence>
      ))}
      {front.map((x) => <El key={`f${x.k}`} x={x} frame={frame} fps={fps} avatar={p.avatar} />)}
      {page && <CaptionLine page={page} cap={cap} keyOf={plan.keyOf} t={t} frame={frame} fps={fps}
        faceBottom={!small && (mode === 'full' || mode === 'cut') ? plan.fcy + (plan.face.h * H / 2) * z * push + dy : -1}
        gap={small ? null : plan.capGap} />}
      {plan.sfx.map((x, k) => (
        <Sequence key={`sfx${k}`} from={x.f} durationInFrames={Math.round(fps * 1.6)} layout="none">
          <Audio src={x.src} volume={x.v} />
        </Sequence>
      ))}
      {p.music && <Audio src={p.music} volume={p.musicVolume ?? 0.18} />}
    </AbsoluteFill>
  );
};

type Planned = { el: RefEl; k: number; s: number; e: number; lay: ReturnType<typeof layText> | null; items: { f: number; done: number; t: string; r?: string }[]; stampF: number; btnF: number;
  tiles: { f: number; on: number }[]; replyF: number };
const El: React.FC<{ x: Planned; frame: number; fps: number; avatar?: string }> = ({ x, frame, fps, avatar }) => {
  const { el, s, e } = x;
  if (el.k === 'text' && x.lay) return <TextBlock el={el} lay={x.lay} s={s} e={e} frame={frame} />;
  if (el.k === 'list') return <ListCard el={el} s={s} e={e} frame={frame} items={x.items} stampF={x.stampF} />;
  if (el.k === 'draw') return <DrawMark el={el} d={frame - s} left={e - frame} fps={fps} frame={frame} />;
  if (el.k === 'follow') return <FollowCard el={el} s={s} e={e} frame={frame} btnF={x.btnF} avatar={avatar} />;
  if (el.k === 'image') return <ImageCard el={el} s={s} e={e} frame={frame} />;
  if (el.k === 'tiles') return <Tiles el={el} s={s} e={e} frame={frame} t={x.tiles} />;
  if (el.k === 'comment') return <CommentCard el={el} s={s} e={e} frame={frame} replyF={x.replyF} avatar={avatar} />;
  return null;
};

// ── captions ────────────────────────────────────────────────────────────────────────────────────────────────────────
type PWord = Word & { gi: number };
const CaptionLine: React.FC<{ page: { words: PWord[]; start: number; end: number }; cap: Captions; keyOf: Map<number, string | true>; t: number; frame: number; fps: number; faceBottom: number; gap: number | null }> =
  ({ page, cap, keyOf, t, frame, fps, faceBottom, gap }) => {
    const maxW = cap.w ?? 900;
    const sp = textW(' ', cap.f, cap.sz);
    const lines: PWord[][] = [[]];
    let lw = 0;
    for (const w of page.words) {
      const ww = textW(w.w, keyOf.has(w.gi) && cap.key?.f ? cap.key.f : cap.f, cap.sz);
      if (lines[lines.length - 1].length && lw + sp + ww > maxW) { lines.push([w]); lw = ww; } else { lines[lines.length - 1].push(w); lw += (lw ? sp : 0) + ww; }
    }
    const lh = cap.lh ?? 1.15;
    const py = cap.box?.py ?? 0;
    const lineBox = cap.sz * lh + py * 2;
    const blockH = lines.length * lineBox + (lines.length - 1) * (cap.box ? 8 : 0);
    // the captions keep clear of the speaker's chin (they sat below the face in the reference)
    let cy = cap.y;
    if (faceBottom > 0) {
      if (gap !== null) cy = Math.max(cy, faceBottom + gap);
      else if (cy - blockH / 2 < faceBottom + 18 && cap.y > faceBottom - 200) cy = faceBottom + 18 + blockH / 2;
      // never down into TikTok's own caption / buttons
      cy = Math.min(Math.max(cap.y, H - 440), cy);
    }
    const pd = Math.round((t - page.start) * fps);
    const k = cap.anim === 'pop' ? interpolate(pd, [0, 5], [0.88, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: backOut }) : 1;
    const ry = cap.anim === 'rise' ? (1 - smooth(pd / 5)) * 16 : 0;
    const textStyle: React.CSSProperties = {
      ...(cap.st ? { WebkitTextStroke: `${cap.st}px ${cap.sc ?? '#000'}`, paintOrder: 'stroke fill' } as React.CSSProperties : {}),
      ...(cap.sh ? { textShadow: '0 4px 16px rgba(0,0,0,0.5)' } : {}),
    };
    return (
      <div style={{ position: 'absolute', left: 0, width: W, top: cy - blockH / 2, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: cap.box ? 8 : 0,
        transform: `translateY(${ry.toFixed(1)}px) scale(${k.toFixed(3)})`, transformOrigin: '50% 50%', opacity: clamp01((frame - Math.round(page.start * fps) + 2) / 2) }}>
        {lines.map((ln, i) => (
          <div key={i} style={{ ...boxCss(cap.box), padding: cap.box ? `${cap.box.py ?? 10}px ${cap.box.px ?? 22}px` : 0, fontSize: cap.sz, lineHeight: lh, whiteSpace: 'nowrap', ...textStyle }}>
            {ln.map((w, j) => {
              const key = keyOf.get(w.gi);
              const isKey = key !== undefined;
              const f = isKey && cap.key?.f ? cap.key.f : cap.f;
              const own = typeof key === 'string' ? key : undefined;
              const hl = isKey ? (cap.key?.hl ? own ?? cap.key.hl : undefined) : undefined;
              const color = isKey ? (cap.key?.hl ? cap.c : own ?? cap.key?.c ?? cap.c) : cap.c;
              const said = t >= w.t - 0.02;
              const op = cap.dim !== undefined && cap.dim < 1 && !said ? cap.dim : 1;
              return (
                <span key={j} style={{ ...fontCss(f), color, opacity: op, ...(hl ? { background: hl, padding: '0 0.16em', borderRadius: '0.08em' } : {}),
                  ...(isKey && cap.key?.u ? { textDecoration: 'underline', textDecorationColor: cap.key.u, textDecorationThickness: '0.08em', textUnderlineOffset: '0.12em' } : {}) }}>
                  {w.w}{j < ln.length - 1 ? ' ' : ''}
                </span>
              );
            })}
          </div>
        ))}
      </div>
    );
  };
