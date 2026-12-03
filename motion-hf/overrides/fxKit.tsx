// Laju v2 "Pro" motion kit, round 5 (owner, 2026-12-03: "upgrade our motion and clipper style" — the 20 motion-design
// effects every editor knows, plus the explainer looks of the popular Claude animation skills). What the kit had
// already: zoom-through, pop-in, count-up, mask (iris / wipe / clock), kinetic type, glitch, burst, typewriter, line
// draw, overshoot, light sweep (shine), impact shake, chart, map. New here — all pure functions of the frame:
//   scene entrances   liquid (a wobbling blob opens the scene) · shape (a turning diamond) · flip (a 3D card flip) ·
//                     blinds (a striped mask sweeps it in)
//   line entrances    trail (slides in with a motion trail of fading echoes) · flip (rotates in on its X axis) ·
//                     drop (falls in and overshoots, squash & stretch)
//   line effects      particles (a burst of particles as it lands) · shake (an impact shake on landing)
//   backgrounds       blobs (liquid motion: soft morphing blobs) · particles (parallax: three depths of floating dots)
//   scenes            dots — minimal graphics: an icon array where N of M light up ("8 DARI 10 ORANG")
//                     stick — a stick-figure explainer: one figure acting each beat (pose + speech bubble)
//                     breakdown — the product pulled apart: its picture splits into layers, labelled callouts draw out
//   (map: "route" — a dashed route draws between the spoken places with a travelling dot: scenesMap.tsx)
import React from 'react';
import { AbsoluteFill, Easing, Img, interpolate } from 'remotion';
import { W, clamp, fitSize } from '../../motion/src/lib';
import type { Look } from './look';

const H = 1920;
const rnd = (seed: number) => { const x = Math.sin(seed * 91.7 + 13.3) * 43758.5453; return x - Math.floor(x); };
const ease = Easing.out(Easing.cubic);

// ── scene entrances ───────────────────────────────────────────────────────────
export type EnterPlus = 'liquid' | 'shape' | 'flip' | 'blinds';
export const ENTER_PLUS = new Set<string>(['liquid', 'shape', 'flip', 'blinds']);
const ENTER_LEN = 11;

/** A wobbling blob (polygon) of radius r (% of the frame diagonal) around (cx, cy) %. */
const blobPath = (r: number, f: number, seed: number, cx = 50, cy = 44) => {
  const n = 40;
  const pts: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const wob = 1 + 0.11 * Math.sin(a * 3 + f * 0.55 + seed) + 0.07 * Math.sin(a * 5 - f * 0.4 + seed * 2);
    const rr = r * wob;
    // the frame is 9:16 — x is stretched so the blob reads round on screen
    pts.push(`${(cx + Math.cos(a) * rr * (16 / 9)).toFixed(2)}% ${(cy + Math.sin(a) * rr).toFixed(2)}%`);
  }
  return `polygon(${pts.join(', ')})`;
};

/** How a scene arrives with one of the new entrances (null: not one of them, or it has arrived). */
export const sceneEnterPlus = (kind: string | undefined, f: number, seed: number): React.CSSProperties | null => {
  // a blob / shape reveal needs time to read (16 frames, in-out); a flip and the blinds are quick (11, out)
  const slow = kind === 'liquid' || kind === 'shape';
  const len = slow ? 16 : ENTER_LEN;
  if (!kind || !ENTER_PLUS.has(kind) || f >= len) return null;
  const p = interpolate(f, [0, len - 1], [0, 1], { ...clamp, easing: slow ? Easing.inOut(Easing.cubic) : ease });
  if (kind === 'liquid') return { clipPath: blobPath(4 + p * 90, f, seed % 7) };
  if (kind === 'shape') {
    // a diamond turning 45° as it grows over the frame
    const r = p * 150;
    const a = ((1 - p) * 45 * Math.PI) / 180;
    const pt = (k: number) => {
      const t = a + (k * Math.PI) / 2;
      return `${(50 + Math.cos(t) * r * (16 / 9)).toFixed(2)}% ${(44 + Math.sin(t) * r).toFixed(2)}%`;
    };
    return { clipPath: `polygon(${pt(0)}, ${pt(1)}, ${pt(2)}, ${pt(3)})` };
  }
  if (kind === 'flip') {
    return { transform: `perspective(1800px) rotateY(${((1 - p) * -88).toFixed(2)}deg) scale(${(0.9 + 0.1 * p).toFixed(4)})`, transformOrigin: '0% 50%',
      filter: p < 0.97 ? `brightness(${(0.55 + 0.45 * p).toFixed(3)})` : undefined };
  }
  // blinds: diagonal stripes that widen until they meet
  const w = (p * 100).toFixed(1);
  const m = `repeating-linear-gradient(115deg, #000 0 ${w}px, transparent ${w}px 100px)`;
  return p > 0.985 ? {} : { WebkitMaskImage: m, maskImage: m };
};

// ── line entrances ────────────────────────────────────────────────────────────
export type LineEnterPlus = 'trail' | 'flip' | 'drop' | 'blur';
export const LINE_ENTER_PLUS = new Set<string>(['trail', 'flip', 'drop', 'blur']);

/** The line's own entrance transform (d = frames since its word; negative = not yet). */
export const lineEnterPlus = (d: number, kind: LineEnterPlus): React.CSSProperties => {
  if (d < 0) return { opacity: 0 };
  if (kind === 'trail') {
    const p = interpolate(d, [0, 7], [0, 1], { ...clamp, easing: ease });
    return { transform: `translateX(${((1 - p) * -560).toFixed(1)}px) skewX(${((1 - p) * -14).toFixed(2)}deg)` };
  }
  if (kind === 'flip') {
    const p = interpolate(d, [0, 9], [0, 1], { ...clamp, easing: Easing.out(Easing.back(1.6)) });
    return { transform: `perspective(900px) rotateX(${((1 - p) * 92).toFixed(2)}deg)`, transformOrigin: '50% 100%', opacity: Math.min(1, d / 3) };
  }
  if (kind === 'blur') {
    // the reference set's favourite entrance: out of focus → sharp, a small rise
    const p = interpolate(d, [0, 7], [0, 1], { ...clamp, easing: ease });
    return { opacity: Math.min(1, p * 1.5), filter: p < 0.98 ? `blur(${((1 - p) * 16).toFixed(1)}px)` : undefined, transform: `translateY(${((1 - p) * 18).toFixed(1)}px) scale(${(1.06 - 0.06 * p).toFixed(3)})` };
  }
  // drop: falls from above, squashes on landing, settles with an overshoot
  const y = interpolate(d, [0, 5], [-520, 0], { ...clamp, easing: Easing.in(Easing.quad) });
  const sq = d < 5 ? 1 : interpolate(d, [5, 7, 10, 13], [1, 0.78, 1.1, 1], clamp);
  return { transform: `translateY(${y.toFixed(1)}px) scale(${(2 - sq).toFixed(3)}, ${sq.toFixed(3)})`, transformOrigin: '50% 100%' };
};

/** The motion trail behind a "trail" line: fading, blurred echoes that lag behind it and catch up. */
export const TrailEchoes: React.FC<{ text: string; d: number; style: React.CSSProperties }> = ({ text, d, style }) => {
  if (d < 0 || d > 12) return null;
  return (
    <>
      {[1, 2, 3, 4].map((k) => {
        const p = interpolate(d - k * 1.3, [0, 7], [0, 1], { ...clamp, easing: ease });
        const fade = interpolate(d, [7, 12], [1, 0], clamp);
        return (
          <span key={k} aria-hidden style={{ ...style, position: 'absolute', left: 0, top: 0, pointerEvents: 'none', background: 'transparent',
            transform: `translateX(${((p - 1) * 560 - (1 - p) * 0).toFixed(1)}px)`, opacity: (0.5 - k * 0.1) * fade, filter: `blur(${2 + k * 1.5}px)` }}>{text}</span>
        );
      })}
    </>
  );
};

// ── line effects ──────────────────────────────────────────────────────────────
/** An impact shake on landing (decays over ~10 frames). */
export const shakeLine = (d: number): string | undefined => {
  if (d < 0 || d > 11) return undefined;
  const k = (1 - d / 11) ** 2;
  return `translate(${(Math.sin(d * 7.3) * 16 * k).toFixed(1)}px, ${(Math.cos(d * 9.1) * 10 * k).toFixed(1)}px) rotate(${(Math.sin(d * 5.7) * 2.2 * k).toFixed(2)}deg)`;
};

/** A burst of particles flying out of the line as it lands (w × h = the line's box). */
export const ParticleBurst: React.FC<{ w: number; h: number; d: number; seed: number; colors: string[] }> = ({ w, h, d, seed, colors }) => {
  if (d < 1 || d > 26) return null;
  const t = (d - 1) / 25;
  return (
    <svg width={w + 600} height={h + 600} style={{ position: 'absolute', left: -300, top: -300, overflow: 'visible', pointerEvents: 'none' }}>
      {Array.from({ length: 34 }, (_, i) => {
        const a = rnd(seed + i * 3.1) * Math.PI * 2;
        const v = 180 + rnd(seed + i * 7.7) * 320;
        const dist = v * (1 - (1 - t) ** 2.4);
        const x = 300 + w / 2 + Math.cos(a) * (dist + w * 0.3);
        const y = 300 + h / 2 + Math.sin(a) * (dist * 0.7 + h * 0.3) + 160 * t * t; // a little gravity
        const r = (7 + rnd(seed + i) * 12) * (1 - t * 0.7);
        const shape = i % 3;
        const col = colors[i % colors.length];
        return shape === 0
          ? <circle key={i} cx={x} cy={y} r={r} fill={col} opacity={1 - t} />
          : shape === 1
            ? <rect key={i} x={x - r} y={y - r * 0.4} width={r * 2} height={r * 0.8} fill={col} opacity={1 - t} transform={`rotate(${(i * 47 + d * 18) % 360} ${x} ${y})`} />
            : <path key={i} d={`M ${x} ${y - r * 1.4} L ${x + r * 0.45} ${y - r * 0.45} L ${x + r * 1.4} ${y} L ${x + r * 0.45} ${y + r * 0.45} L ${x} ${y + r * 1.4} L ${x - r * 0.45} ${y + r * 0.45} L ${x - r * 1.4} ${y} L ${x - r * 0.45} ${y - r * 0.45} Z`} fill={col} opacity={1 - t} />;
      })}
    </svg>
  );
};

// ── backgrounds ───────────────────────────────────────────────────────────────
export type BgPlus = 'blobs' | 'particles' | 'scrapbook';
export const BG_PLUS = new Set<string>(['blobs', 'particles', 'scrapbook']);

/** blobs: liquid motion — three soft blobs morph and drift on a deep gradient (a goo filter merges them). */
export const BlobsBackground: React.FC<{ f: number; accent: string; seed: number }> = ({ f, accent, seed }) => {
  const cols = [accent, '#FF5FA2', '#4FB3FF'];
  const id = `goo${seed % 9973}`;
  return (
    <AbsoluteFill style={{ background: 'linear-gradient(160deg, #1A1033 0%, #0E1530 55%, #071A24 100%)' }}>
      <svg width={W} height={H} style={{ position: 'absolute', inset: 0 }}>
        <defs>
          <filter id={id}><feGaussianBlur stdDeviation="38" /></filter>
        </defs>
        <g filter={`url(#${id})`} opacity={0.85}>
          {cols.map((c, i) => {
            const t = f / 30 + i * 2.1 + (seed % 17);
            const cx = W * (0.3 + 0.4 * (0.5 + 0.5 * Math.sin(t * 0.37 + i)));
            const cy = H * (0.22 + 0.55 * (0.5 + 0.5 * Math.cos(t * 0.29 + i * 1.7)));
            const r = 300 + 90 * Math.sin(t * 0.8 + i);
            const n = 24;
            const d = Array.from({ length: n }, (_, k) => {
              const a = (k / n) * Math.PI * 2;
              const rr = r * (1 + 0.18 * Math.sin(a * 3 + t * 1.3) + 0.1 * Math.cos(a * 2 - t));
              return `${k ? 'L' : 'M'} ${(cx + Math.cos(a) * rr).toFixed(1)} ${(cy + Math.sin(a) * rr).toFixed(1)}`;
            }).join(' ');
            return <path key={i} d={`${d} Z`} fill={c} />;
          })}
        </g>
      </svg>
      <AbsoluteFill style={{ background: 'radial-gradient(ellipse at 50% 45%, rgba(0,0,0,0) 50%, rgba(0,0,0,0.45) 100%)' }} />
    </AbsoluteFill>
  );
};

/** particles: parallax — three depths of floating dots drift up at different speeds (near = big, fast, soft). */
export const ParticlesBackground: React.FC<{ f: number; accent: string; seed: number }> = ({ f, accent, seed }) => (
  <AbsoluteFill style={{ background: 'radial-gradient(ellipse at 50% 30%, #1d2433 0%, #0b0e14 75%)' }}>
    <svg width={W} height={H} style={{ position: 'absolute', inset: 0 }}>
      {[0, 1, 2].map((layer) => Array.from({ length: [46, 26, 12][layer] }, (_, i) => {
        const s = seed + layer * 101 + i * 13;
        const speed = [0.6, 1.5, 3.2][layer];
        const x = rnd(s) * W + Math.sin(f / 40 + i) * (6 + layer * 8);
        const y = (((rnd(s + 1) * H - f * speed) % H) + H) % H;
        const r = [2.2, 4.5, 9][layer] * (0.7 + rnd(s + 2) * 0.6);
        return <circle key={`${layer}-${i}`} cx={x} cy={y} r={r} fill={i % 5 === 0 ? accent : '#ffffff'} opacity={[0.35, 0.5, 0.28][layer]}
          style={layer === 2 ? { filter: 'blur(3px)' } : undefined} />;
      }))}
    </svg>
  </AbsoluteFill>
);

// ── scene: dots (minimal graphics — an icon array) ────────────────────────────
export type DotsSpec = { f: number; total: number; hit: number; label?: string; icon: 'person' | 'dot'; tone?: string };

const Person: React.FC<{ x: number; y: number; s: number; fill: string; k: number }> = ({ x, y, s, fill, k }) => (
  <g transform={`translate(${x} ${y}) scale(${(s * k).toFixed(3)})`}>
    <circle cx={0} cy={-18} r={11} fill={fill} />
    <path d="M -15 26 L -15 4 Q -15 -4 -7 -4 L 7 -4 Q 15 -4 15 4 L 15 26 Z" fill={fill} />
  </g>
);

/** N of M light up one by one while the count runs; the label lands under it. */
export const DotsBody: React.FC<{ dots: DotsSpec; frame: number; look: Look; ink: string; color: string; title?: string }> = ({ dots, frame, look, ink, color, title }) => {
  const face = look.display;
  const total = dots.total;
  const cols = total <= 10 ? 5 : 10;
  const rows = Math.ceil(total / cols);
  const cell = Math.min(150, Math.floor((W - 160) / cols));
  const gridW = cell * cols;
  const d = frame - dots.f;
  const run = Math.max(10, Math.min(36, dots.hit * (total > 20 ? 0.45 : 3)));
  const lit = d < 0 ? 0 : Math.min(dots.hit, Math.floor(interpolate(d, [4, 4 + run], [0, dots.hit], clamp) + 1e-6));
  const show = interpolate(d, [0, 6], [0, 1], { ...clamp, easing: ease });
  const num = `${lit}/${total}`;
  const off = 'rgba(255,255,255,0.16)';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 30, marginTop: -60 }}>
      {title && <div style={{ fontFamily: face.family, fontWeight: face.weight, color: ink, letterSpacing: face.track,
        fontSize: fitSize(face.upper ? title.toUpperCase() : title, 74, W - 180, 2, face.charW, 30), textAlign: 'center', padding: '0 60px', opacity: show }}>
        {face.upper ? title.toUpperCase() : title}</div>}
      <svg width={gridW} height={cell * rows} style={{ overflow: 'visible', opacity: show }}>
        {Array.from({ length: total }, (_, i) => {
          const cx = (i % cols) * cell + cell / 2;
          const cy = Math.floor(i / cols) * cell + cell / 2;
          const on = i < lit;
          const pop = on ? interpolate(d - 4 - (i / Math.max(1, dots.hit)) * run, [0, 5], [1.5, 1], { ...clamp, easing: Easing.out(Easing.back(2)) }) : 1;
          return dots.icon === 'person'
            ? <Person key={i} x={cx} y={cy} s={cell / 70} fill={on ? color : off} k={pop} />
            : <circle key={i} cx={cx} cy={cy} r={cell * 0.32 * pop} fill={on ? color : off} />;
        })}
      </svg>
      <div style={{ fontFamily: face.family, fontWeight: face.weight, fontSize: 150, lineHeight: 1, color, opacity: d < 4 ? 0 : 1 }}>{num}</div>
      {dots.label && <div style={{ fontFamily: face.family, fontWeight: face.weight, color: ink, letterSpacing: face.track,
        fontSize: fitSize(face.upper ? dots.label.toUpperCase() : dots.label, 62, W - 180, 2, face.charW, 28), textAlign: 'center', padding: '0 70px',
        opacity: interpolate(d, [4 + run, 10 + run], [0, 1], clamp), transform: `translateY(${interpolate(d, [4 + run, 10 + run], [24, 0], clamp)}px)` }}>
        {face.upper ? dots.label.toUpperCase() : dots.label}</div>}
    </div>
  );
};

// ── scene: stick (a stick-figure explainer) ──────────────────────────────────
export type StickPose = 'stand' | 'happy' | 'sad' | 'think' | 'shock' | 'point' | 'run' | 'wave' | 'idea' | 'shrug';
export const STICK_POSES = new Set<string>(['stand', 'happy', 'sad', 'think', 'shock', 'point', 'run', 'wave', 'idea', 'shrug']);
export type StickBeat = { f: number; pose: StickPose; say?: string };

// limb angles (degrees from straight down; + = to the screen's right): upper arm, forearm, thigh, shin (L, R);
// lean = the body's tilt, tilt = the head's, lift = the whole figure up (px), mouth: smile / frown / o / flat
type Pose = { aL: number; fL: number; aR: number; fR: number; tL: number; sL: number; tR: number; sR: number; lean: number; tilt: number; lift: number; mouth: 'smile' | 'frown' | 'o' | 'flat' };
const POSES: Record<Exclude<StickPose, 'run' | 'wave'>, Pose> & { run: Pose; wave: Pose } = {
  stand: { aL: -18, fL: -12, aR: 18, fR: 12, tL: -9, sL: -6, tR: 9, sR: 6, lean: 0, tilt: 0, lift: 0, mouth: 'smile' },
  happy: { aL: -148, fL: -165, aR: 148, fR: 165, tL: -14, sL: -8, tR: 14, sR: 8, lean: 0, tilt: -4, lift: 26, mouth: 'smile' },
  sad: { aL: -5, fL: -2, aR: 5, fR: 2, tL: -6, sL: -4, tR: 6, sR: 4, lean: 7, tilt: 20, lift: -12, mouth: 'frown' },
  think: { aL: -38, fL: 42, aR: 28, fR: 168, tL: -8, sL: -5, tR: 8, sR: 5, lean: -3, tilt: 9, lift: 0, mouth: 'flat' },
  shock: { aL: -125, fL: -165, aR: 125, fR: 165, tL: -24, sL: -16, tR: 24, sR: 16, lean: -4, tilt: 0, lift: 8, mouth: 'o' },
  point: { aL: -16, fL: -8, aR: 92, fR: 90, tL: -9, sL: -6, tR: 11, sR: 7, lean: -3, tilt: -3, lift: 0, mouth: 'smile' },
  idea: { aL: -15, fL: -10, aR: 150, fR: 178, tL: -9, sL: -6, tR: 9, sR: 6, lean: 0, tilt: -6, lift: 10, mouth: 'smile' },
  shrug: { aL: -70, fL: -150, aR: 70, fR: 150, tL: -9, sL: -6, tR: 9, sR: 6, lean: 0, tilt: 12, lift: 0, mouth: 'flat' },
  run: { aL: 0, fL: 0, aR: 0, fR: 0, tL: 0, sL: 0, tR: 0, sR: 0, lean: 12, tilt: -4, lift: 0, mouth: 'smile' },
  wave: { aL: -16, fL: -10, aR: 135, fR: 160, tL: -9, sL: -6, tR: 9, sR: 6, lean: 0, tilt: -5, lift: 0, mouth: 'smile' },
};
/** A pose at local frame t (run swings, wave waves, every pose breathes). */
const poseAt = (name: StickPose, t: number): Pose => {
  const p = { ...POSES[name] };
  if (name === 'run') {
    const ph = Math.sin(t / 3.2);
    Object.assign(p, { tL: 42 * ph, sL: 42 * ph - 38, tR: -42 * ph, sR: -42 * ph - 38, aL: -48 * ph, fL: -48 * ph + 70, aR: 48 * ph, fR: 48 * ph + 70, lift: Math.abs(ph) * 14 });
  }
  if (name === 'wave') p.fR = 160 + 26 * Math.sin(t / 2.6);
  if (name === 'happy') p.lift = 26 + 12 * Math.abs(Math.sin(t / 4));
  return p;
};
const lerpPose = (a: Pose, b: Pose, k: number): Pose => {
  const out = { ...b };
  for (const key of ['aL', 'fL', 'aR', 'fR', 'tL', 'sL', 'tR', 'sR', 'lean', 'tilt', 'lift'] as const) out[key] = a[key] + (b[key] - a[key]) * k;
  out.mouth = k < 0.5 ? a.mouth : b.mouth;
  return out;
};
const seg = (x: number, y: number, deg: number, len: number) => {
  const r = (deg * Math.PI) / 180;
  return { x: x + Math.sin(r) * len, y: y + Math.cos(r) * len };
};

/** One stick figure acting the beats: each beat eases into its pose (6 frames), a speech bubble pops with its words. */
export const StickBody: React.FC<{ beats: StickBeat[]; frame: number; s: number; look: Look; ink: string; accent: string; title?: string }> = ({ beats, frame, s, look, ink, accent, title }) => {
  const face = look.display;
  let bi = -1;
  for (let i = 0; i < beats.length; i++) if (frame >= beats[i].f) bi = i;
  const cur = beats[Math.max(0, bi)];
  const prev = bi > 0 ? beats[bi - 1] : null;
  const t = frame - s;
  const k = prev ? interpolate(frame - cur.f, [0, 6], [0, 1], { ...clamp, easing: ease }) : 1;
  const pose = prev ? lerpPose(poseAt(prev.pose, t), poseAt(cur.pose, t), k) : poseAt(cur.pose, t);
  const breathe = Math.sin(t / 9) * 3;
  const cx = 540;
  // the ground sits above the captions (centred ≈ 1330)
  const groundY = 1170;
  const legLen = 136;
  const hipY = groundY - legLen * 2 * Math.cos((10 * Math.PI) / 180) - pose.lift + breathe * 0.3;
  const hip = { x: cx, y: hipY };
  const neck = seg(hip.x, hip.y, 180 + pose.lean, 205);
  const shoulder = seg(neck.x, neck.y, pose.lean, 24);
  const head = seg(neck.x, neck.y, 180 + pose.lean + pose.tilt * 0.5, 74);
  const limb = (o: { x: number; y: number }, a: number, b: number, l1: number, l2: number) => {
    // (arms 100 + 96, legs legLen each)
    const m = seg(o.x, o.y, a, l1);
    const e = seg(m.x, m.y, b, l2);
    return `M ${o.x.toFixed(1)} ${o.y.toFixed(1)} L ${m.x.toFixed(1)} ${m.y.toFixed(1)} L ${e.x.toFixed(1)} ${e.y.toFixed(1)}`;
  };
  const stroke = { stroke: ink, strokeWidth: 22, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, fill: 'none' };
  const mouth = pose.mouth === 'smile' ? `M -22 14 Q 0 34 22 14` : pose.mouth === 'frown' ? `M -20 28 Q 0 10 20 28` : pose.mouth === 'flat' ? `M -16 20 L 16 20` : '';
  const pop = interpolate(frame - cur.f, [0, 6], [0, 1], { ...clamp, easing: Easing.out(Easing.back(2)) });
  const say = cur.say ? (face.upper ? cur.say.toUpperCase() : cur.say) : '';
  const sayW = Math.min(820, Math.max(300, say.length * 30 + 80));
  const run = cur.pose === 'run';
  return (
    <AbsoluteFill>
      {title && <div style={{ position: 'absolute', top: 205, left: 0, right: 0, textAlign: 'center', fontFamily: face.family, fontWeight: face.weight, letterSpacing: face.track, color: accent,
        textShadow: '0 4px 0 rgba(0,0,0,0.55), 0 0 24px rgba(0,0,0,0.6)',
        fontSize: fitSize(face.upper ? title.toUpperCase() : title, 72, W - 180, 1, face.charW, 32) }}>{face.upper ? title.toUpperCase() : title}</div>}
      <svg width={W} height={H} style={{ position: 'absolute', inset: 0, overflow: 'visible' }}>
        {/* the ground (moving lines while running) */}
        <line x1={160} y1={groundY + 18} x2={W - 160} y2={groundY + 18} stroke={ink} strokeWidth={6} opacity={0.35} strokeLinecap="round" />
        {run && [0, 1, 2].map((i) => {
          const x = W - ((t * 22 + i * 260) % (W + 200));
          return <line key={i} x1={x} y1={groundY - 300 + i * 90} x2={x + 140} y2={groundY - 300 + i * 90} stroke={ink} strokeWidth={8} opacity={0.3} strokeLinecap="round" />;
        })}
        <ellipse cx={cx} cy={groundY + 22} rx={120 - pose.lift} ry={14} fill="#000" opacity={0.25} />
        <path d={limb(hip, pose.tL, pose.sL, legLen, legLen)} {...stroke} />
        <path d={limb(hip, pose.tR, pose.sR, legLen, legLen)} {...stroke} />
        <path d={`M ${hip.x} ${hip.y} L ${neck.x.toFixed(1)} ${neck.y.toFixed(1)}`} {...stroke} />
        <path d={limb(shoulder, pose.aL, pose.fL, 100, 96)} {...stroke} />
        <path d={limb(shoulder, pose.aR, pose.fR, 100, 96)} {...stroke} />
        <g transform={`translate(${head.x.toFixed(1)} ${head.y.toFixed(1)}) rotate(${pose.tilt.toFixed(2)})`}>
          <circle r={70} fill="none" stroke={ink} strokeWidth={20} />
          <circle cx={-24} cy={-10} r={9} fill={ink} />
          <circle cx={24} cy={-10} r={9} fill={ink} />
          {pose.mouth === 'o' ? <circle cx={0} cy={26} r={13} fill="none" stroke={ink} strokeWidth={7} /> : <path d={mouth} stroke={ink} strokeWidth={8} fill="none" strokeLinecap="round" />}
        </g>
        {/* the moment's accent: a light bulb for an idea, sweat for a shock, a question for a thought */}
        {cur.pose === 'idea' && pop > 0 && (
          <g transform={`translate(${head.x + 120} ${head.y - 130}) scale(${pop.toFixed(3)})`}>
            {Array.from({ length: 8 }, (_, i) => { const a = (i / 8) * Math.PI * 2; return <line key={i} x1={Math.cos(a) * 64} y1={Math.sin(a) * 64} x2={Math.cos(a) * 88} y2={Math.sin(a) * 88} stroke="#FFD93B" strokeWidth={8} strokeLinecap="round" />; })}
            <circle r={44} fill="#FFD93B" />
            <rect x={-18} y={38} width={36} height={22} rx={4} fill={ink} />
          </g>
        )}
        {cur.pose === 'shock' && pop > 0 && <path d={`M ${head.x + 92} ${head.y - 40} q 12 26 0 40 q -12 -14 0 -40 Z`} fill="#4FB3FF" opacity={pop} />}
        {cur.pose === 'think' && pop > 0 && (
          <g opacity={pop}><circle cx={head.x + 92} cy={head.y - 52} r={11} fill={ink} /><circle cx={head.x + 124} cy={head.y - 82} r={16} fill={ink} />
            <text x={head.x + 150} y={head.y - 62} fontSize={120} fontWeight={900} fill={accent} fontFamily="'Archivo Black', sans-serif">?</text></g>
        )}
      </svg>
      {say && pop > 0 && (
        <div style={{ position: 'absolute', left: Math.max(60, Math.min(W - 60 - sayW, head.x - sayW / 2)), top: Math.max(title ? 320 : 230, head.y - 300), width: sayW,
          transform: `scale(${pop.toFixed(3)})`, transformOrigin: '50% 100%' }}>
          <div style={{ background: '#fff', color: '#111', borderRadius: 34, padding: '22px 34px', textAlign: 'center', boxShadow: '0 14px 0 rgba(0,0,0,0.22)',
            fontFamily: face.family, fontWeight: face.weight, letterSpacing: face.track, fontSize: fitSize(say, 60, sayW - 70, 2, face.charW, 28), lineHeight: 1.08 }}>{say}</div>
          <div style={{ position: 'absolute', left: '50%', bottom: -26, width: 0, height: 0, borderLeft: '22px solid transparent', borderRight: '22px solid transparent',
            borderTop: '30px solid #fff', transform: 'translateX(-50%)' }} />
        </div>
      )}
    </AbsoluteFill>
  );
};

// ── scene: breakdown (the product pulled apart) ──────────────────────────────
export type BreakPart = { f: number; label: string; sub?: string };

/** The product's picture splits into three layers (an exploded view) as the parts are named; each part's callout
 *  line draws out from the picture to its label, left and right in turn. */
export const BreakdownBody: React.FC<{ parts: BreakPart[]; image?: string; frame: number; s: number; look: Look; ink: string; accent: string; title?: string }> =
  ({ parts, image, frame, s, look, ink, accent, title }) => {
    const face = look.display;
    const f = frame - s;
    const imgW = 560, imgH = 620;
    const ix = (W - imgW) / 2, iy = 520;
    const enter = interpolate(f, [0, 8], [0, 1], { ...clamp, easing: Easing.out(Easing.back(1.4)) });
    const first = parts[0]?.f ?? s;
    const ex = interpolate(frame - first, [0, 10], [0, 1], { ...clamp, easing: ease });
    const layers = [0, 1, 2];
    const rowY = (i: number) => iy + 40 + i * Math.min(170, (imgH - 40) / Math.max(1, Math.ceil(parts.length / 2) - 0.2)) * 1 + (i % 2) * 40;
    return (
      <AbsoluteFill>
        {title && <div style={{ position: 'absolute', top: 260, left: 0, right: 0, textAlign: 'center', fontFamily: face.family, fontWeight: face.weight, letterSpacing: face.track, color: accent,
          fontSize: fitSize(face.upper ? title.toUpperCase() : title, 80, W - 180, 1, face.charW, 32), opacity: Math.min(1, f / 4) }}>{face.upper ? title.toUpperCase() : title}</div>}
        <div style={{ position: 'absolute', left: ix, top: iy, width: imgW, height: imgH, transform: `scale(${(0.6 + 0.4 * enter).toFixed(3)}) rotate(${((1 - enter) * -6).toFixed(2)}deg)`, opacity: Math.min(1, enter * 1.5) }}>
          {layers.map((k) => {
            const dy = (k - 1) * 46 * ex;
            const dx = (k - 1) * 18 * ex;
            const top = (k * 100) / 3, bottom = 100 - ((k + 1) * 100) / 3;
            return (
              <div key={k} style={{ position: 'absolute', inset: 0, clipPath: `inset(${top.toFixed(2)}% 0 ${bottom.toFixed(2)}% 0)`, transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) rotate(${((k - 1) * 2.5 * ex).toFixed(2)}deg)`,
                filter: `drop-shadow(0 ${10 + 10 * ex}px 18px rgba(0,0,0,0.45))` }}>
                {image
                  ? <Img src={image} style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 24 }} />
                  : <div style={{ width: '100%', height: '100%', borderRadius: 32, background: `linear-gradient(160deg, ${accent} 0%, #333 100%)` }} />}
              </div>
            );
          })}
        </div>
        <svg width={W} height={H} style={{ position: 'absolute', inset: 0, overflow: 'visible', pointerEvents: 'none' }}>
          {parts.map((p, i) => {
            const d = frame - p.f;
            if (d < 0) return null;
            const left = i % 2 === 0;
            const y = rowY(i);
            const x0 = left ? ix + 60 : ix + imgW - 60;
            const x1 = left ? 120 : W - 120;
            const draw = interpolate(d, [0, 8], [0, 1], { ...clamp, easing: ease });
            const xm = x0 + (x1 - x0) * 0.4;
            const len = Math.abs(x1 - x0) + 80;
            return (
              <g key={i}>
                <circle cx={x0} cy={y + 40} r={14 * Math.min(1, d / 3)} fill={accent} stroke="#fff" strokeWidth={4} />
                <path d={`M ${x0} ${y + 40} L ${xm} ${y} L ${x1} ${y}`} fill="none" stroke={ink} strokeWidth={6} strokeLinecap="round" strokeLinejoin="round"
                  strokeDasharray={len} strokeDashoffset={len * (1 - draw)} />
              </g>
            );
          })}
        </svg>
        {parts.map((p, i) => {
          const d = frame - p.f;
          if (d < 6) return null;
          const left = i % 2 === 0;
          const y = rowY(i);
          const k = interpolate(d, [6, 12], [0, 1], { ...clamp, easing: Easing.out(Easing.back(1.8)) });
          const label = face.upper ? p.label.toUpperCase() : p.label;
          return (
            <div key={i} style={{ position: 'absolute', top: y - (p.sub ? 124 : 82), ...(left ? { left: 70 } : { right: 70 }), maxWidth: 400, textAlign: left ? 'left' : 'right',
              transform: `scale(${k.toFixed(3)})`, transformOrigin: left ? 'left bottom' : 'right bottom' }}>
              <div style={{ display: 'inline-block', background: accent, color: '#111', padding: '6px 18px', borderRadius: 10, boxShadow: '5px 6px 0 rgba(0,0,0,0.3)',
                fontFamily: face.family, fontWeight: face.weight, letterSpacing: face.track, fontSize: fitSize(label, 50, 380, 1, face.charW, 24), lineHeight: 1.05 }}>{label}</div>
              {p.sub && <div style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800, fontSize: 30, color: ink, marginTop: 8, lineHeight: 1.15 }}>{p.sub}</div>}
            </div>
          );
        })}
      </AbsoluteFill>
    );
  };

// ── round 6 (the owner's reference set, phase 2) ──────────────────────────────
/** scrapbook: cream grid paper with a soft leaf shadow drifting over it (the references' chapter-card surface). */
export const ScrapbookBackground: React.FC<{ f: number; seed: number }> = ({ f, seed }) => {
  const t = f / 30;
  const leaves = Array.from({ length: 5 }, (_, i) => {
    const a = (seed % 7) + i * 1.3;
    return { x: 120 + 210 * i + 20 * Math.sin(t * 0.6 + a), y: 160 + 90 * ((i * 37) % 5) + 14 * Math.cos(t * 0.5 + a), r: -30 + i * 22 + 4 * Math.sin(t + a) };
  });
  return (
    <AbsoluteFill style={{ background: '#F4EDE0' }}>
      <AbsoluteFill style={{ backgroundImage: 'linear-gradient(rgba(60,50,30,0.09) 2px, transparent 2px), linear-gradient(90deg, rgba(60,50,30,0.09) 2px, transparent 2px)',
        backgroundSize: '64px 64px' }} />
      <svg width={W} height={H} style={{ position: 'absolute', inset: 0, filter: 'blur(22px)', opacity: 0.22 }}>
        {leaves.map((l, i) => (
          <g key={i} transform={`translate(${l.x.toFixed(1)} ${l.y.toFixed(1)}) rotate(${l.r.toFixed(1)})`}>
            <path d="M0 0 C 60 -120, 180 -140, 260 -40 C 180 20, 80 40, 0 0 Z" fill="#2f3a24" />
            <path d="M40 30 C 110 -60, 230 -60, 300 30 C 220 80, 120 90, 40 30 Z" fill="#2f3a24" />
          </g>
        ))}
      </svg>
      <AbsoluteFill style={{ background: 'radial-gradient(ellipse at 50% 45%, rgba(0,0,0,0) 60%, rgba(80,60,30,0.16) 100%)' }} />
    </AbsoluteFill>
  );
};

// ── scene: folder (a number made visible: "30 video", "100 resepi") ──
export type FolderSpec = { f: number; total: number; label?: string };

/** A folder taps open and N cards fly out of it into a grid, one every few frames, the counter "n / N" running under it. */
export const FolderBody: React.FC<{ folder: FolderSpec; frame: number; look: Look; ink: string; accent: string; title?: string; image?: string }> = ({ folder, frame, look, ink, accent, title, image }) => {
  const face = look.display;
  const d = frame - folder.f;
  const N = Math.max(3, Math.min(40, folder.total));
  const cols = N <= 10 ? 5 : N <= 24 ? 6 : 8;
  const rows = Math.ceil(N / cols);
  const gap = 14;
  const areaW = W - 140, areaH = 600;
  let cw = (areaW - gap * (cols - 1)) / cols;
  let ch = cw * 1.55;
  if (rows * ch + (rows - 1) * gap > areaH) { ch = (areaH - gap * (rows - 1)) / rows; cw = ch / 1.55; }
  const gridW = cols * cw + (cols - 1) * gap;
  const gx = (W - gridW) / 2, gy = 690;
  const fx = W / 2, fy = 470;
  const every = Math.max(1, Math.min(4, Math.floor(40 / N)));
  const shown = d < 8 ? 0 : Math.min(N, Math.floor((d - 8) / every) + 1);
  const open = interpolate(d, [2, 8], [0, 1], { ...clamp, easing: Easing.out(Easing.back(2)) });
  const tap = d >= 0 && d < 12 ? interpolate(d, [0, 12], [0, 1], clamp) : 1;
  const label = folder.label ? (face.upper ? folder.label.toUpperCase() : folder.label) : '';
  const palette = [accent, '#FF5FA2', '#4FB3FF', '#3DDC97', '#FFB347', '#B388FF'];
  return (
    <AbsoluteFill>
      {title && <div style={{ position: 'absolute', top: 240, left: 0, right: 0, textAlign: 'center', fontFamily: face.family, fontWeight: face.weight, letterSpacing: face.track, color: ink,
        fontSize: fitSize(face.upper ? title.toUpperCase() : title, 72, W - 180, 1, face.charW, 32), opacity: Math.min(1, Math.max(0, d + 4) / 4) }}>{face.upper ? title.toUpperCase() : title}</div>}
      {/* the folder (taps, its flap opens) */}
      <svg width={220} height={170} viewBox="0 0 220 170" style={{ position: 'absolute', left: fx - 110, top: fy - 85, overflow: 'visible',
        transform: `scale(${(0.92 + 0.08 * Math.min(1, tap * 2)).toFixed(3)})` }}>
        <path d="M10 30 Q10 14 26 14 L84 14 L102 34 L194 34 Q210 34 210 50 L210 150 Q210 164 194 164 L26 164 Q10 164 10 150 Z" fill={accent} />
        <path d={`M10 ${62 - 22 * open} L210 ${62 - 22 * open} L210 150 Q210 164 194 164 L26 164 Q10 164 10 150 Z`} fill="#ffffff" opacity={0.25} />
        {tap < 1 && <circle cx={150} cy={120} r={20 + 60 * tap} fill="none" stroke="#fff" strokeWidth={5} opacity={1 - tap} />}
      </svg>
      {label && <div style={{ position: 'absolute', top: fy + 92, left: 0, right: 0, textAlign: 'center', fontFamily: "'Inter', sans-serif", fontWeight: 800, fontSize: 34, color: ink,
        opacity: Math.min(1, Math.max(0, d - 2) / 5) }}>{`(${N} ${label})`}</div>}
      {/* the cards: each flies from the folder to its slot */}
      {Array.from({ length: shown }, (_, i) => {
        const born = 8 + i * every;
        const k = interpolate(d - born, [0, 8], [0, 1], { ...clamp, easing: Easing.out(Easing.back(1.4)) });
        const col = i % cols, row = Math.floor(i / cols);
        const tx = gx + col * (cw + gap), ty = gy + row * (ch + gap);
        const x = fx - cw / 2 + (tx - (fx - cw / 2)) * k, y = fy - ch / 2 + (ty - (fy - ch / 2)) * k;
        const rot = (1 - k) * (i % 2 ? 14 : -14) + (i % 3 - 1) * 2;
        return (
          <div key={i} style={{ position: 'absolute', left: x, top: y, width: cw, height: ch, borderRadius: Math.max(6, cw * 0.08), overflow: 'hidden',
            transform: `rotate(${rot.toFixed(2)}deg) scale(${(0.4 + 0.6 * k).toFixed(3)})`, border: '2px solid rgba(255,255,255,0.85)', boxShadow: '0 8px 18px rgba(0,0,0,0.35)',
            background: image ? '#111' : `linear-gradient(160deg, ${palette[i % palette.length]} 0%, #1b1b1f 100%)` }}>
            {image && <Img src={image} style={{ width: '100%', height: '100%', objectFit: 'cover', filter: `hue-rotate(${(i * 23) % 360}deg)` }} />}
            <svg width="100%" height="100%" viewBox="0 0 100 155" style={{ position: 'absolute', inset: 0 }}>
              <circle cx={50} cy={77} r={15} fill="rgba(0,0,0,0.35)" />
              <path d="M45 69 L58 77 L45 85 Z" fill="#fff" />
            </svg>
          </div>
        );
      })}
      {/* the counter under the folder */}
      {d >= 6 && (
        <div style={{ position: 'absolute', top: fy + 140, left: '50%', transform: 'translateX(-50%)', background: '#fff', color: '#111', borderRadius: 999, padding: '6px 24px',
          fontFamily: "'Inter', sans-serif", fontWeight: 900, fontSize: 40, boxShadow: '0 6px 0 rgba(0,0,0,0.25)' }}>{shown} / {N}</div>
      )}
    </AbsoluteFill>
  );
};

// ── overlay: glass chips (a list / steps / CTA as frosted pills popping in over the speaker) ──
export type ChipItem = { f: number; text: string; emoji?: string };
export type PlacedChips = { s: number; e: number; title?: string; items: ChipItem[]; top: number; align: 'left' | 'right' };

export const GlassChips: React.FC<{ chips: PlacedChips; frame: number; look: Look }> = ({ chips, frame, look }) => {
  const out = interpolate(frame, [chips.e - 6, chips.e], [1, 0], clamp);
  const side = chips.align === 'left' ? { left: 60 } : { right: 60 };
  return (
    <div style={{ position: 'absolute', top: chips.top, ...side, display: 'flex', flexDirection: 'column', alignItems: chips.align === 'left' ? 'flex-start' : 'flex-end', gap: 14, opacity: out }}>
      {chips.title && (
        <div style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800, fontSize: 28, letterSpacing: 3, color: '#fff', textTransform: 'uppercase', textShadow: '0 2px 10px rgba(0,0,0,0.6)',
          opacity: Math.min(1, Math.max(0, frame - chips.s) / 5) }}>{chips.title}</div>
      )}
      {chips.items.map((it, i) => {
        const d = frame - it.f;
        if (d < 0) return null;
        const k = interpolate(d, [0, 7], [0, 1], { ...clamp, easing: Easing.out(Easing.back(1.8)) });
        const from = chips.align === 'left' ? -70 : 70;
        return (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 28px 12px 14px', borderRadius: 999, maxWidth: 760,
            background: 'rgba(14,18,28,0.55)', backdropFilter: 'blur(16px)', border: '1.5px solid rgba(255,255,255,0.28)', boxShadow: '0 10px 30px rgba(0,0,0,0.3)',
            transform: `translateX(${((1 - k) * from).toFixed(1)}px) scale(${(0.85 + 0.15 * k).toFixed(3)})`, opacity: Math.min(1, k * 1.4) }}>
            <div style={{ width: 52, height: 52, borderRadius: 999, background: look.hi && look.hi !== '#111111' ? look.hi : '#FFE600', display: 'flex', alignItems: 'center',
              justifyContent: 'center', fontSize: it.emoji ? 30 : 28, fontFamily: "'Inter', sans-serif", fontWeight: 900, color: '#111', flexShrink: 0 }}>{it.emoji || (i + 1)}</div>
            <span style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700, fontSize: fitSize(it.text, 40, 620, 1, 0.58, 26), color: '#fff', whiteSpace: 'nowrap' }}>{it.text}</span>
          </div>
        );
      })}
    </div>
  );
};
