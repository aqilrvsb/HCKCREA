// Laju v2 "Pro" hook titles — six styles (the video's look picks one). All
// sit in the band between TikTok's top tabs (y ≥ 250) and the speaker's face,
// show their first word on frame 0, have every word in by ~0.5 s, hold, and
// clear in the last 7 frames of the hook.
//   slam:   words slam in 1.6→1 with a 12→0 px blur, key word on a highlight block
//   rise:   words rise from below, blur-to-sharp cascade, key word in the accent colour
//   blocks: each line on its own colour block, sliding in from alternate sides
//   marker: the line lands at once, then a marker sweeps the key word and an underline draws
//   stack:  one word per line in the display face, popping in turn, colours alternating
//   headline: the news-explainer title — white stroked line(s), then the last part wiped in on a colour box
import React from 'react';
import { AbsoluteFill, Easing, interpolate, spring, useVideoConfig } from 'remotion';
import { W, clamp, fitSize } from '../../motion/src/lib';
import type { Look } from './look';
import { textWidth } from './scenesKit';

const TOP = 260;

/** The word that carries the hook: the longest (ties → the later one). */
const keyIndex = (words: string[]) => {
  let key = 0;
  words.forEach((w, i) => { if (w.replace(/[^\p{L}\p{N}]/gu, '').length >= words[key].replace(/[^\p{L}\p{N}]/gu, '').length) key = i; });
  return key;
};

/** A word's rendered width — measured with the page's font (an "M" is far wider than the average letter), + its stroke. */
const wordW = (w: string, size: number, face: Look['display']) => textWidth(w, face, size) + size * 0.1;

/** Greedy line breaking on measured widths. */
const toLines = (words: string[], size: number, face: Look['display'], maxW: number) => {
  const lines: number[][] = [[]];
  let width = 0;
  words.forEach((w, i) => {
    const ww = wordW(w, size, face);
    const add = (lines[lines.length - 1].length ? size * 0.3 : 0) + ww;
    if (lines[lines.length - 1].length && width + add > maxW) { lines.push([i]); width = ww; } else { lines[lines.length - 1].push(i); width += add; }
  });
  return lines;
};
/** The widest line (px) of a layout. */
const widest = (words: string[], lines: number[][], size: number, face: Look['display']) =>
  Math.max(0, ...lines.map((ln) => ln.reduce((a, i, k) => a + wordW(words[i], size, face) + (k ? size * 0.3 : 0), 0)));

const splitWords = (s: string, upper: boolean) => {
  const raw = s.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  return upper ? raw.map((w) => w.toUpperCase()) : raw;
};

/** "headline": the title in white (stroked) lines, then its last part on a colour box — the news-explainer hook. */
function headlineLayout(text: string, sub: string | undefined, look: Look) {
  const face = look.display;
  const maxW = W - 130;
  let top = splitWords(text, face.upper).slice(0, 12);
  let box = sub ? splitWords(sub, face.upper).slice(0, 6) : [];
  let size = fitSize(top.join(' '), face.charW < 0.5 ? 132 : 104, maxW, 2, face.charW, 52);
  let lines = toLines(top, size, face, maxW);
  while (size > 52 && widest(top, lines, size, face) > maxW) { size -= 4; lines = toLines(top, size, face, maxW); }
  if (!box.length && lines.length > 1) {
    box = lines[lines.length - 1].map((i) => top[i]);
    top = top.slice(0, lines[lines.length - 1][0]);
    lines = toLines(top, size, face, maxW);
  } else if (!box.length && top.length >= 3) {
    const cut = Math.ceil(top.length * 0.55);
    box = top.slice(cut);
    top = top.slice(0, cut);
    lines = toLines(top, size, face, maxW);
  }
  const boxSize = box.length ? Math.max(40, Math.min(size, Math.floor((size * (maxW - 60)) / Math.max(1, textWidth(box.join(' '), face, size))))) : 0;
  return { size, top, lines, box, boxSize, height: lines.length * size * 1.06 + (box.length ? boxSize * 1.24 + 14 : 0) };
}

/** Where the hook's text block ends (y, px): a float card shown during the hook sits below it. */
export function hookBottom(text: string, sub: string | undefined, look: Look, faceTop: number): number {
  if (look.hook === 'headline') return TOP + headlineLayout(text, sub, look).height;
  const face = look.display;
  const words = splitWords(text, face.upper).slice(0, 12);
  const room = Math.max(300, Math.min(600, faceTop - 50 - TOP - (sub ? 96 : 0)));
  if (look.hook === 'stack') return TOP + room + (sub ? 96 : 0);
  const maxW = W - 130;
  let size = fitSize(words.join(' '), face.charW < 0.5 ? 190 : 150, maxW, 3, face.charW, 64);
  let lines = toLines(words, size, face, maxW);
  while (size > 64 && (lines.length * size * 1.06 > room || widest(words, lines, size, face) > maxW)) { size -= 4; lines = toLines(words, size, face, maxW); }
  return TOP + lines.length * size * (look.hook === 'blocks' ? 1.18 : 1.06) + (sub ? 96 : 0);
}

const Headline: React.FC<{ text: string; sub?: string; frame: number; end: number; look: Look }> = ({ text, sub, frame, end, look }) => {
  const { fps } = useVideoConfig();
  const face = look.display;
  const L = headlineLayout(text, sub, look);
  const out = interpolate(frame, [end - 7, end], [0, 1], clamp);
  const stroke = Math.max(6, Math.round(L.size / 10));
  const wipe = interpolate(frame, [5, 12], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  return (
    <AbsoluteFill style={{ pointerEvents: 'none' }}>
      <AbsoluteFill style={{ background: 'linear-gradient(180deg, rgba(0,0,0,0.5) 0%, rgba(0,0,0,0.25) 26%, rgba(0,0,0,0) 42%)', opacity: 1 - out }} />
      <div style={{ position: 'absolute', left: 0, right: 0, top: TOP, display: 'flex', flexDirection: 'column', alignItems: 'center', opacity: 1 - out, transform: `translateY(${-out * 40}px)` }}>
        {L.lines.map((ln, li) => {
          const s = spring({ frame: frame - li * 2 + 3, fps, config: { damping: 16, stiffness: 240, mass: 0.7 } });
          return (
            <div key={li} style={{ display: 'flex', justifyContent: 'center', columnGap: L.size * 0.26, height: L.size * 1.06, opacity: Math.min(1, s * 1.4), transform: `translateY(${(1 - s) * -30}px)` }}>
              {ln.map((i) => (
                <span key={i} style={{ fontFamily: face.family, fontWeight: face.weight, fontSize: L.size, lineHeight: 1.04, letterSpacing: face.track, color: '#fff',
                  WebkitTextStroke: `${stroke}px #000`, paintOrder: 'stroke fill', textShadow: '0 6px 0 rgba(0,0,0,0.3)' } as React.CSSProperties}>{L.top[i]}</span>
              ))}
            </div>
          );
        })}
        {L.box.length > 0 && (
          <div style={{ marginTop: 14, background: look.hi, padding: `${L.boxSize * 0.04}px ${L.boxSize * 0.22}px`, borderRadius: 6, transform: 'rotate(-1deg)',
            clipPath: `inset(0 ${((1 - wipe) * 100).toFixed(1)}% 0 0)`, boxShadow: '0 10px 0 rgba(0,0,0,0.3)' }}>
            <span style={{ fontFamily: face.family, fontWeight: face.weight, fontSize: L.boxSize, lineHeight: 1.1, letterSpacing: face.track, color: '#111', whiteSpace: 'nowrap' }}>{L.box.join(' ')}</span>
          </div>
        )}
      </div>
    </AbsoluteFill>
  );
};

/** "editorial" — the reference set's multi-font title (2026-12-03): the words before the key word small in an italic
 *  serif, the key word HUGE in the condensed display face and the accent colour, the words after it small in a clean
 *  sans — stepped like a staircase (lead left, key centred, tail right); each word blurs in, the key word pops. */
const EditorialHook: React.FC<{ text: string; frame: number; end: number; look: Look }> = ({ text, frame, end, look }) => {
  const raw = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 10);
  const key = keyIndex(raw);
  const lead = raw.slice(0, key).join(' ');
  const tail = raw.slice(key + 1).join(' ');
  const KEYF = { family: "'Anton', sans-serif", weight: 400, charW: 0.47, upper: true, track: 0.5 } as Look['display'];
  const keyText = raw[key].toUpperCase();
  const keySize = Math.max(110, Math.min(230, Math.floor(((W - 140) * 100) / Math.max(1, textWidth(keyText, KEYF, 100)))));
  const small = (s: string, base: number, f: Look['display']) => Math.max(40, Math.min(base, Math.floor(((W - 180) * 100) / Math.max(1, textWidth(s, f, 100)))));
  const SERIF = { family: "'Playfair Display', serif", weight: 800, charW: 0.6, upper: false, track: -0.5 } as Look['display'];
  const SANS = { family: "'Inter', sans-serif", weight: 700, charW: 0.6, upper: false, track: -0.5 } as Look['display'];
  const leadSize = lead ? small(lead, 76, SERIF) : 0;
  const tailSize = tail ? small(tail, 54, SANS) : 0;
  const out = interpolate(frame, [end - 7, end], [0, 1], clamp);
  const accent = look.hi && !/^#(fff|ffffff|111|111111|000|000000)$/i.test(look.hi) ? look.hi : '#FFE600';
  const enter = (delay: number, pop = false): React.CSSProperties => {
    const p = interpolate(frame - delay, [0, pop ? 7 : 6], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
    return { opacity: Math.min(1, p * 1.5) * (1 - out), filter: p < 0.98 ? `blur(${((1 - p) * (pop ? 14 : 10)).toFixed(1)}px)` : undefined,
      transform: pop ? `scale(${(1.2 - 0.2 * p).toFixed(3)}) translateY(${(-40 * out).toFixed(1)}px)` : `translateY(${((1 - p) * 18 - 40 * out).toFixed(1)}px)` };
  };
  return (
    <AbsoluteFill style={{ pointerEvents: 'none' }}>
      <AbsoluteFill style={{ background: 'linear-gradient(180deg, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0.3) 30%, rgba(0,0,0,0) 50%)', opacity: 1 - out }} />
      <div style={{ position: 'absolute', left: 70, right: 70, top: TOP, display: 'flex', flexDirection: 'column' }}>
        {lead && <div style={{ alignSelf: 'flex-start', fontFamily: SERIF.family, fontStyle: 'italic', fontWeight: 500, fontSize: leadSize, color: '#fff', lineHeight: 1.05,
          textShadow: '0 4px 18px rgba(0,0,0,0.55)', whiteSpace: 'nowrap', ...enter(-2) }}>{lead}</div>}
        <div style={{ alignSelf: 'center', fontFamily: KEYF.family, fontSize: keySize, lineHeight: 0.95, color: accent, letterSpacing: 1, whiteSpace: 'nowrap',
          textShadow: '0 8px 0 rgba(0,0,0,0.4), 0 14px 34px rgba(0,0,0,0.45)', ...enter(lead ? 3 : -2, true) }}>{keyText}</div>
        {tail && <div style={{ alignSelf: 'flex-end', fontFamily: SANS.family, fontWeight: 700, fontSize: tailSize, color: '#fff', lineHeight: 1.1, letterSpacing: -0.5,
          textShadow: '0 3px 14px rgba(0,0,0,0.6)', whiteSpace: 'nowrap', ...enter(lead ? 8 : 4) }}>{tail.toLowerCase()}</div>}
      </div>
    </AbsoluteFill>
  );
};

export const HookPro: React.FC<{ text: string; sub?: string; frame: number; end: number; look: Look; faceTop: number }> = ({ text, sub, frame, end, look, faceTop }) => {
  const { fps } = useVideoConfig();
  if (look.hook === 'headline') return <Headline text={text} sub={sub} frame={frame} end={end} look={look} />;
  if (look.hook === 'editorial') return <EditorialHook text={text} frame={frame} end={end} look={look} />;
  const face = look.display;
  const words = splitWords(text, face.upper).slice(0, 12);
  const key = keyIndex(words);
  const room = Math.max(300, Math.min(600, faceTop - 50 - TOP - (sub ? 96 : 0)));
  const maxW = W - 130;
  const stack = look.hook === 'stack';
  let size = stack ? Math.min(200, Math.floor(room / Math.min(words.length, 5) / 1.0)) : fitSize(words.join(' '), face.charW < 0.5 ? 190 : 150, maxW, 3, face.charW, 64);
  let lines = stack ? words.map((_, i) => [i]) : toLines(words, size, face, maxW);
  while (!stack && size > 64 && (lines.length * size * 1.06 > room || widest(words, lines, size, face) > maxW)) { size -= 4; lines = toLines(words, size, face, maxW); }
  if (stack && words.length > 5) { size = Math.floor(room / 5); }
  // a stacked word never runs past the frame either
  if (stack) size = Math.min(size, ...words.map((w) => Math.floor((size * maxW) / Math.max(1, wordW(w, size, face)))));
  const out = interpolate(frame, [end - 7, end], [0, 1], clamp);
  const stroke = Math.max(7, Math.round(size / 9));
  const lineH = size * (stack ? 0.98 : 1.06);

  const wordEl = (i: number, extra: React.CSSProperties = {}, color = '#fff', strokeOn = true) => (
    <span key={i} style={{ position: 'relative', display: 'inline-block', fontFamily: face.family, fontWeight: face.weight, fontSize: size, lineHeight: 1.04,
      letterSpacing: face.track, color, WebkitTextStroke: strokeOn ? `${stroke}px #000` : '0px', paintOrder: 'stroke fill',
      textShadow: strokeOn ? '0 8px 0 rgba(0,0,0,0.32)' : 'none', ...extra } as React.CSSProperties}>{words[i]}</span>
  );
  const exitFor = (i: number) => Math.min(1, Math.max(0, frame - (end - 7) - i * 0.6) / 6);

  let body: React.ReactNode;
  if (look.hook === 'blocks') {
    body = lines.map((ln, li) => {
      const d = frame - li * 4 + 4;
      const s = spring({ frame: d, fps, config: { damping: 15, stiffness: 260, mass: 0.7 } });
      const from = li % 2 ? 1 : -1;
      const hasKey = ln.includes(key);
      const ex = exitFor(li);
      return (
        <div key={li} style={{ display: 'flex', justifyContent: 'center', transform: `translateX(${(1 - s) * from * 700 + ex * from * -200}px) rotate(${from * -1.5}deg)`, opacity: (d >= 0 ? 1 : 0) * (1 - ex) }}>
          <div style={{ display: 'flex', columnGap: size * 0.26, alignItems: 'baseline', background: hasKey ? look.hi : look.second === '#ffffff' ? '#ffffff' : '#111',
            padding: `${size * 0.04}px ${size * 0.22}px`, borderRadius: size * 0.08, boxShadow: '0 12px 0 rgba(0,0,0,0.35)' }}>
            {ln.map((i) => wordEl(i, {}, hasKey || look.second === '#ffffff' ? '#111' : '#fff', false))}
          </div>
        </div>
      );
    });
  } else {
    body = lines.map((ln, li) => (
      <div key={li} style={{ display: 'flex', justifyContent: 'center', columnGap: size * 0.26, height: lineH }}>
        {ln.map((i) => {
          const isKey = i === key;
          const ex = exitFor(i);
          if (look.hook === 'rise') {
            const d = frame - i * 2 + 4;
            const s = spring({ frame: d, fps, config: { damping: 16, stiffness: 220, mass: 0.7 } });
            return wordEl(i, { opacity: (d >= 0 ? Math.min(1, s * 1.3) : 0) * (1 - ex), transform: `translateY(${(1 - s) * 70 - ex * 50}px)`,
              filter: s < 0.96 ? `blur(${(10 * (1 - s)).toFixed(1)}px)` : undefined }, isKey ? look.hi : '#fff');
          }
          if (look.hook === 'marker') {
            const land = spring({ frame: frame + 6, fps, config: { damping: 18, stiffness: 240, mass: 0.7 } });
            const sweep = interpolate(frame, [6, 16], [0, 1], { ...clamp, easing: Easing.out(Easing.quad) });
            const draw = interpolate(frame, [12, 22], [0, 1], { ...clamp, easing: Easing.inOut(Easing.cubic) });
            return (
              <span key={i} style={{ position: 'relative', display: 'inline-block', opacity: (1 - ex), transform: `scale(${0.9 + 0.1 * land}) translateY(${-ex * 50}px)` }}>
                {isKey && <span style={{ position: 'absolute', left: -size * 0.1, right: -size * 0.1, top: size * 0.16, bottom: size * 0.02, background: look.hi,
                  borderRadius: size * 0.1, transform: `scaleX(${sweep}) rotate(-1.5deg)`, transformOrigin: 'left center' }} />}
                {wordEl(i, {}, isKey ? '#111' : '#fff', !isKey)}
                {isKey && (
                  <svg width="100%" height={size * 0.3} viewBox="0 0 100 20" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, bottom: -size * 0.24, overflow: 'visible' }}>
                    <path d="M2 12 C 25 4, 50 18, 98 8" fill="none" stroke={look.second === '#111111' ? '#fff' : look.second} strokeWidth={5} strokeLinecap="round"
                      pathLength={1} strokeDasharray={1} strokeDashoffset={1 - draw} />
                  </svg>
                )}
              </span>
            );
          }
          // slam / stack
          const d = frame - i * 3 + 5;
          const s = spring({ frame: d, fps, config: { damping: 13, stiffness: 330, mass: 0.6 } });
          const vis = d >= 0 ? Math.min(1, (d + 1) / 2) : 0;
          const hl = interpolate(d, [4, 9], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
          const color = stack ? (i % 2 ? look.hi : '#fff') : isKey ? '#111' : '#fff';
          return (
            <span key={i} style={{ position: 'relative', display: 'inline-block', opacity: vis * (1 - ex),
              filter: s < 0.97 ? `blur(${(12 * (1 - s)).toFixed(1)}px)` : undefined,
              transform: `translateY(${(1 - s) * -34 - ex * 60}px) scale(${1.6 - 0.6 * s}) rotate(${isKey && !stack ? -2 : stack ? (i % 2 ? 2 : -2) : 0}deg)` }}>
              {isKey && !stack && <span style={{ position: 'absolute', left: -size * 0.14, right: -size * 0.14, top: size * 0.06, bottom: size * 0.02, background: look.hi,
                borderRadius: size * 0.12, transform: `scaleX(${hl})`, transformOrigin: 'left center', boxShadow: '0 10px 0 rgba(0,0,0,0.3)' }} />}
              {wordEl(i, {}, color, !(isKey && !stack))}
            </span>
          );
        })}
      </div>
    ));
  }

  return (
    <AbsoluteFill style={{ pointerEvents: 'none' }}>
      <AbsoluteFill style={{ background: 'linear-gradient(180deg, rgba(0,0,0,0.6) 0%, rgba(0,0,0,0.34) 28%, rgba(0,0,0,0) 48%)', opacity: 1 - out }} />
      <div style={{ position: 'absolute', left: 0, right: 0, top: TOP, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: look.hook === 'blocks' ? size * 0.12 : 0 }}>
        {body}
        {sub && (
          <div style={{ marginTop: 22, opacity: interpolate(frame, [8, 13], [0, 1], clamp) * (1 - out) }}>
            <div style={{ fontFamily: "'Permanent Marker', cursive", fontSize: fitSize(sub, 52, W - 260, 1, 0.6), color: '#111', background: '#fff', padding: '6px 26px',
              transform: `rotate(-2deg) translateX(${interpolate(frame, [8, 14], [-80, 0], { ...clamp, easing: Easing.out(Easing.back(1.6)) })}px)`,
              boxShadow: '6px 8px 0 rgba(0,0,0,0.35)' }}>{sub}</div>
          </div>
        )}
      </div>
    </AbsoluteFill>
  );
};

/** The hook PINNED (direction.hook_pin): after its big moment the title settles into a small glass title at the top
 *  and stays (the owner's reference set — the most common hook: the promise stays on screen while the video plays).
 *  Two lines at most, the last word in the look's accent; `op` = its visibility (MotionEditPro fades it away while
 *  something else uses the top band), `d` = frames since it pinned. */
export const HookPin: React.FC<{ text: string; look: Look; op: number; d: number }> = ({ text, look, op, d }) => {
  const face = look.display;
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const shown = face.upper ? words.map((w) => w.toUpperCase()) : words;
  const maxW = 760;
  const size = Math.max(34, Math.min(56, fitSize(shown.join(' '), 56, maxW - 56, 2, face.charW, 34)));
  const enter = interpolate(d, [0, 8], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  const accent = look.hi && !/^#(fff|ffffff|111|111111|000|000000)$/i.test(look.hi) ? look.hi : '#FFE600';
  return (
    <AbsoluteFill style={{ pointerEvents: 'none', opacity: op }}>
      <div style={{ position: 'absolute', top: 168, left: '50%', maxWidth: maxW, transform: `translate(-50%, ${((1 - enter) * -26).toFixed(1)}px) scale(${(1.06 - 0.06 * enter).toFixed(3)})`,
        background: 'rgba(10,10,12,0.46)', backdropFilter: 'blur(10px)', border: '1.5px solid rgba(255,255,255,0.18)', borderRadius: 22,
        padding: `${Math.round(size * 0.26)}px ${Math.round(size * 0.55)}px`, boxShadow: '0 10px 30px rgba(0,0,0,0.35)', textAlign: 'center' }}>
        <span style={{ fontFamily: face.family, fontWeight: face.weight, fontSize: size, lineHeight: 1.08, letterSpacing: face.track, color: '#fff' }}>
          {shown.map((w, i) => (
            <span key={i} style={i === shown.length - 1 ? { color: accent } : undefined}>{w}{i < shown.length - 1 ? ' ' : ''}</span>
          ))}
        </span>
      </div>
    </AbsoluteFill>
  );
};
