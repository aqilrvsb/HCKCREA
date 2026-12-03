// Caption looks from the owner's reference set (106 TikToks studied 2026-12-03 — the creators' "premium" captions,
// the most common pattern in the set: ~50 of 103 videos):
//   editorial  a SIZE HIERARCHY per phrase: small lowercase connector words + ONE huge condensed keyword in the accent
//              colour, stepped like a staircase; each word blurs in on its spoken word, the keyword pops; hard swap
//   luxe       the same grammar with the keyword in a gold italic serif (metallic gradient, soft glow) and twinkling
//              4-point sparkles — the serif + sans "premium creator" look
//   minimal    one small lowercase word (or two) at a time, no box — the aesthetic product-review look
//   pastel     one word at a time, its colour cycling through pastels, four stars twinkling around it
// Same contract as captionsLooks.tsx (pages, centre, the face pushing it down, taped words); pure frame math.
import React from 'react';
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import { TapeStrip } from '../../motion/src/guard';
import { clamp } from '../../motion/src/lib';
import type { CaptionKey, Word } from '../../motion/src/types';
import type { Face, Look } from './look';
import { textWidth } from './scenesKit';

type PWord = Word & { gi: number };
type Page = { words: PWord[]; start: number; end: number };
export type RefLookId = 'editorial' | 'luxe' | 'minimal' | 'pastel';
export const REF_LOOKS = new Set<string>(['editorial', 'luxe', 'minimal', 'pastel']);

const INTER7: Face = { family: "'Inter', sans-serif", weight: 700, charW: 0.6, upper: false, track: -0.5 };
const INTER6: Face = { family: "'Inter', sans-serif", weight: 700, charW: 0.6, upper: false, track: -0.3 };
const ANTON: Face = { family: "'Anton', sans-serif", weight: 400, charW: 0.47, upper: true, track: 0.5 };
const SERIF: Face = { family: "'Playfair Display', serif", weight: 800, charW: 0.6, upper: false, track: -0.5 };
const POP: Face = { family: "'Poppins', sans-serif", weight: 800, charW: 0.66, upper: false, track: -0.5 };
const PASTELS = ['#e9b8ff', '#a9f3e1', '#a9d7ff', '#ffe39b', '#ffc4d6'];

const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}%]/gu, '');
/** The phrase's hero: a director keyword, else a number / price, else the longest word (≥ 4 letters), else the last. */
const heroOf = (page: Page, keys: Set<number>): number => {
  const k = page.words.findIndex((w) => keys.has(w.gi));
  if (k >= 0) return k;
  const n = page.words.findIndex((w) => /\d|^rm/i.test(w.w));
  if (n >= 0) return n;
  let best = page.words.length - 1, len = 3;
  page.words.forEach((w, i) => { const l = norm(w.w).length; if (l > len) { len = l; best = i; } });
  return best;
};

/** A 4-point star (sparkle) at (x, y), size s, twinkling with phase p. */
const Star: React.FC<{ x: number; y: number; s: number; f: number; p: number; color: string }> = ({ x, y, s, f, p, color }) => {
  const k = 0.55 + 0.45 * Math.sin(f / 5 + p);
  const r = s * k;
  return (
    <svg width={r * 2} height={r * 2} style={{ position: 'absolute', left: x - r, top: y - r, overflow: 'visible' }}>
      <path d={`M ${r} 0 Q ${r * 1.12} ${r * 0.88} ${r * 2} ${r} Q ${r * 1.12} ${r * 1.12} ${r} ${r * 2} Q ${r * 0.88} ${r * 1.12} 0 ${r} Q ${r * 0.88} ${r * 0.88} ${r} 0 Z`}
        fill={color} opacity={0.35 + 0.65 * k} />
    </svg>
  );
};

const LEFT = 90;
const MAXW = 830;

export const CaptionsRef: React.FC<{
  pages: Page[]; lookId: RefLookId; look: Look; centerY: number; keywords?: CaptionKey[]; censor?: number[];
  faceBottom?: (t: number) => number | null;
}> = ({ pages, lookId, look, centerY, keywords, censor, faceBottom }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;
  const pi = pages.findIndex((p) => t >= p.start - 0.06 && t < p.end);
  if (pi < 0) return null;
  const page = pages[pi];
  const taped = new Set(censor ?? []);
  const keys = new Set((keywords ?? []).map((k) => k.i));
  const leaveF = Math.round((page.end - t) * fps);
  const leave = leaveF < 3 ? Math.max(0, leaveF / 3) : 1;
  // the keyword takes the look's accent — never white / black (it must stand out from the small words)
  const accent = look.hi && !/^#(fff|ffffff|111|111111|000|000000)$/i.test(look.hi) ? look.hi : '#FFE600';
  const enter = (w: PWord, hero = false): React.CSSProperties => {
    const d = Math.round((t - w.t) * fps);
    if (d < -1) return { opacity: 0 };
    const p = interpolate(d, [-1, hero ? 5 : 4], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
    return { opacity: Math.min(1, p * 1.4), filter: p < 0.98 ? `blur(${((1 - p) * (hero ? 12 : 9)).toFixed(1)}px)` : undefined,
      transform: hero ? `scale(${(1.18 - 0.18 * p).toFixed(3)})` : `translateY(${((1 - p) * 14).toFixed(1)}px)` };
  };
  const fb = faceBottom?.(page.start) ?? null;

  // ── one word (or two) at a time ──
  if (lookId === 'minimal' || lookId === 'pastel') {
    const pastel = lookId === 'pastel';
    const face = pastel ? POP : INTER6;
    const text = page.words.map((w) => w.w.toLowerCase()).join(' ');
    const base = pastel ? 112 : 58;
    const size = Math.max(36, Math.min(base, Math.floor((MAXW * 100) / Math.max(1, textWidth(text, face, 100)))));
    const cy = fb != null ? Math.min(1440, Math.max(centerY, fb + 40 + size / 2)) : centerY;
    const color = pastel ? PASTELS[pi % PASTELS.length] : '#ffffff';
    const w0 = page.words[0];
    const tw = textWidth(text, face, size);
    return (
      <AbsoluteFill style={{ pointerEvents: 'none', opacity: leave }}>
        <div style={{ position: 'absolute', left: LEFT, width: MAXW, top: cy - size * 0.62, textAlign: 'center', ...enter(w0, pastel) }}>
          {page.words.some((w) => taped.has(w.gi))
            ? <div style={{ display: 'inline-block' }}><TapeStrip w={tw} h={size * 0.95} seed={w0.gi + 3} /></div>
            : <span style={{ fontFamily: face.family, fontWeight: face.weight, fontSize: size, letterSpacing: face.track, color, whiteSpace: 'nowrap',
              textShadow: pastel ? '0 6px 0 rgba(0,0,0,0.35), 0 10px 26px rgba(0,0,0,0.45)' : '0 2px 12px rgba(0,0,0,0.65)' }}>{text}</span>}
        </div>
        {pastel && [[-0.62, -0.55, 0], [0.6, -0.7, 1.7], [0.7, 0.45, 3.1], [-0.55, 0.5, 4.4]].map(([dx, dy, ph], i) => (
          <Star key={i} x={LEFT + MAXW / 2 + Math.sign(dx) * (tw / 2 + size * 0.55) + dx * 30} y={cy + dy * size * 1.1} s={size * 0.24} f={frame} p={ph} color={PASTELS[(pi + i + 1) % PASTELS.length]} />
        ))}
      </AbsoluteFill>
    );
  }

  // ── editorial / luxe: small words + ONE huge keyword, stepped ──
  const luxe = lookId === 'luxe';
  const hi = heroOf(page, keys);
  const before = page.words.slice(0, hi), hero = page.words[hi], after = page.words.slice(hi + 1);
  const heroFace = luxe ? SERIF : ANTON;
  const heroText = luxe ? hero.w.replace(/^./, (c) => c.toUpperCase()) : hero.w.toUpperCase();
  const heroSize = Math.max(70, Math.min(luxe ? 150 : 190, Math.floor((MAXW * 0.94 * 100) / Math.max(1, textWidth(heroText, heroFace, 100)))));
  const small = 44;
  const lineOf = (ws: PWord[]) => ws.map((w) => w.w.toLowerCase()).join(' ');
  const bw = textWidth(lineOf(before), INTER7, small), aw = textWidth(lineOf(after), INTER7, small);
  const hw = textWidth(heroText, heroFace, heroSize);
  const blockH = (before.length ? small * 1.15 : 0) + heroSize * (luxe ? 1.12 : 0.98) + (after.length ? small * 1.15 : 0);
  const cy = fb != null ? Math.min(1400, Math.max(centerY - 40, fb + 40 + blockH / 2)) : centerY - 40;
  const top = cy - blockH / 2;
  // the staircase: before-words left, the keyword centred, after-words right (kept inside the safe width)
  const heroX = LEFT + (MAXW - hw) / 2;
  const beforeX = Math.max(LEFT, Math.min(heroX - 10, LEFT + MAXW - bw));
  const afterX = Math.min(LEFT + MAXW - aw, Math.max(LEFT, heroX + hw - aw + 10));
  const smallStyle: React.CSSProperties = { fontFamily: INTER7.family, fontWeight: INTER7.weight, fontSize: small, letterSpacing: INTER7.track, color: '#fff',
    whiteSpace: 'nowrap', textShadow: '0 2px 10px rgba(0,0,0,0.6)' };
  const heroStyle: React.CSSProperties = luxe
    ? { fontFamily: heroFace.family, fontStyle: 'italic', fontWeight: 800, fontSize: heroSize, letterSpacing: heroFace.track, whiteSpace: 'nowrap', lineHeight: 1.05,
      backgroundImage: 'linear-gradient(180deg, #FFF0A8 0%, #F3CF64 45%, #C98F26 75%, #8A5A12 100%)', WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent',
      filter: 'drop-shadow(0 4px 0 rgba(0,0,0,0.35)) drop-shadow(0 0 18px rgba(255,200,90,0.45))' }
    : { fontFamily: heroFace.family, fontWeight: heroFace.weight, fontSize: heroSize, letterSpacing: heroFace.track, whiteSpace: 'nowrap', lineHeight: 0.98,
      color: accent, textShadow: '0 6px 0 rgba(0,0,0,0.45), 0 12px 30px rgba(0,0,0,0.45)' };
  const word = (w: PWord, k: number, style: React.CSSProperties, isHero = false) => (taped.has(w.gi)
    ? <span key={k} style={{ display: 'inline-block', marginRight: small * 0.25 }}><TapeStrip w={textWidth(w.w, INTER7, small)} h={small} seed={w.gi + 3} /></span>
    : <span key={k} style={{ ...style, display: 'inline-block', marginRight: isHero ? 0 : small * 0.25, ...enter(w, isHero) }}>{isHero ? heroText : w.w.toLowerCase()}</span>);
  let y = top;
  const rows: React.ReactNode[] = [];
  if (before.length) { rows.push(<div key="b" style={{ position: 'absolute', left: beforeX, top: y }}>{before.map((w, k) => word(w, k, smallStyle))}</div>); y += small * 1.15; }
  rows.push(<div key="h" style={{ position: 'absolute', left: heroX, top: y - heroSize * 0.04 }}>{word(hero, 99, heroStyle, true)}</div>);
  const heroY = y + heroSize * 0.5;
  y += heroSize * (luxe ? 1.12 : 0.98);
  if (after.length) rows.push(<div key="a" style={{ position: 'absolute', left: afterX, top: y }}>{after.map((w, k) => word(w, k, smallStyle))}</div>);
  const heroOn = t >= hero.t - 0.02;
  return (
    <AbsoluteFill style={{ pointerEvents: 'none', opacity: leave }}>
      {rows}
      {luxe && heroOn && [[-0.55, -0.62, 0], [0.56, -0.5, 2.1], [0.6, 0.48, 4]].map(([dx, dy, ph], i) => (
        <Star key={i} x={heroX + hw / 2 + dx * (hw + 60)} y={heroY + dy * heroSize} s={heroSize * 0.13} f={frame} p={ph} color="#FFE9A8" />
      ))}
    </AbsoluteFill>
  );
};
