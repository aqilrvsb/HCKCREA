// CLIPPER "🎙️ Suara sahaja" (client request via the owner, 2026-12-03): the clip keeps its voice (the LIVE / podcast
// recording) while other pictures run full-frame over it, so many posts cut from ONE recording don't look alike to
// TikTok ("unoriginal content"). Two sources:
//   "broll" — stock footage (Pexels / Pixabay, free licence) matched to what is said: the clip is cut into 2.5–4 s
//             shots on its natural pauses, one AI call writes a concrete stock search per shot, every shot gets its
//             own clip (none repeats; "🔄 Tukar B-roll" = `roll` reads further down the results);
//   "own"   — the client's own videos (product shots, anything), cut across the clip at seeded offsets: every clip
//             and every "🔄" gets other moments of them.
// The shots are kept on the analysis row by the Studio preview (/api/clipper/preview) and reused by the render's plan
// (/api/motion/plan), so the clip comes out as previewed; the renderer (motion-hf MotionEditPro props.cover) plays
// them over the speaker's video — the voice, captions, hook, headlines and CTA stay as they are.
import { extractJson } from "@/lib/motion";
import { orChat } from "@/lib/openrouter";
import { searchClips, searchPhotos, type ClipHit } from "@/lib/motion-media";
import { keepMedia } from "@/lib/motion-headline";
import type { CoverShot, OwnClip, VisualMode } from "@/lib/clipper-preview";

export { coverSig, ownClipsOf, rollOf, visualModeOf, type CoverRef, type CoverShot, type OwnClip, type VisualMode } from "@/lib/clipper-preview";

type W = { w: string; t: number; e?: number };

const MIN_SHOT = 2.2; // a shot never cuts before this (s)…
const MAX_SHOT = 4.2; // …and never runs past this without a cut
const MAX_SHOTS = 40;

/** The clip cut into shots on its natural pauses: a new shot starts on a word after ≥ MIN_SHOT s when there is a
 *  breath before it (≥ 0.22 s, or the sentence ended), and at the latest after MAX_SHOT s. Word indexes. */
export function coverBeats(words: W[]): number[] {
  if (!words.length) return [];
  const starts = [0];
  let from = words[0].t;
  for (let i = 1; i < words.length; i++) {
    const el = words[i].t - from;
    if (el < MIN_SHOT) continue;
    const prev = words[i - 1];
    const gap = words[i].t - (prev.e ?? prev.t + 0.25);
    const ends = /[.!?…,;:]$/.test(prev.w);
    if (gap >= 0.22 || ends || el >= MAX_SHOT) {
      starts.push(i);
      from = words[i].t;
      if (starts.length >= MAX_SHOTS) break;
    }
  }
  return starts;
}

/** mulberry32 — a seeded 0..1 */
const rnd = (seed: number) => {
  let t = (seed + 0x6d2b79f5) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** One concrete stock-footage search per shot (one AI call), or null. */
async function shotQueries(texts: string[], o: { title: string; context: string; deadline: number }): Promise<string[] | null> {
  const r = await orChat({
    modelKey: "model_motion",
    systemPrompt: `You pick the B-roll that plays FULL-SCREEN over a Malaysian TikTok clip's voice-over (the speaker is never shown). The voice-over is cut into numbered shots of 2–4 seconds. For EACH shot write 2–5 plain English stock-footage keywords (Pexels / Pixabay) for ONE clean, real, filmable scene that shows what that shot says — a person doing it, the object, the place, the feeling (e.g. "woman checking blood sugar", "doctor talking to patient", "tired man rubbing eyes", "pouring coffee into cup", "busy night market"). Abstract talk → a fitting real scene, never text, graphics, logos or brands. Make the shots VARIED (people, close-ups of things, places, hands) and never the same keywords twice; keep them on the clip's topic and its audience (Malaysian, Asian people where people show). Answer ONLY JSON: {"q": ["...", "..."]} — exactly one entry per shot, in order.`,
    userPrompt: `${o.context ? `THE VIDEO: ${o.context.slice(0, 500)}\n` : ""}CLIP: "${o.title}"\nSHOTS:\n${texts.map((t, i) => `${i}: ${t}`).join("\n")}\nJSON only, ${texts.length} entries.`,
    temperature: 0.5,
    maxTokens: 120 + texts.length * 24,
    timeoutMs: 40_000,
    hedgeAfterMs: 18_000,
    deadline: o.deadline,
    validate: (c) => { try { const q = extractJson(c)?.q; return Array.isArray(q) && q.length >= Math.ceil(texts.length * 0.8); } catch { return false; } },
    logFeature: "clipper_cover",
  }).catch(() => null);
  if (!r?.ok || !r.content) return null;
  try {
    const q = (extractJson(r.content)?.q ?? []) as unknown[];
    const clean = q.map((x) => String(x ?? "").replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80));
    return texts.map((_, i) => clean[i] || clean[i - 1] || clean[0] || "");
  } catch {
    return null;
  }
}

/** Stock B-roll over the voice: a shot per beat, each with its own clip (photos only where no clip is found). */
async function stockCover(words: W[], beats: number[], o: { title: string; context: string; roll: number; deadline: number }): Promise<CoverShot[]> {
  const texts = beats.map((b, k) => words.slice(b, beats[k + 1] ?? words.length).map((w) => w.w).join(" ").slice(0, 160));
  const topic = (o.title || o.context || texts.slice(0, 3).join(" ")).slice(0, 120);
  const qs = (await shotQueries(texts, o)) ?? texts.map(() => "");
  // a shot whose query came back empty searches the clip's topic
  const fallbackQ = await (async () => {
    if (qs.every(Boolean)) return "";
    const one = await shotQueries([topic], o).catch(() => null);
    return one?.[0] || "people talking city life";
  })();
  const queries = qs.map((q) => q || fallbackQ);
  const uniq = [...new Set(queries)];
  const clips = new Map<string, ClipHit[]>();
  // stock searches are cached 30 days (motion_search_cache) — a few at a time, gentle on the provider's rate limit
  for (let i = 0; i < uniq.length; i += 6) {
    await Promise.all(uniq.slice(i, i + 6).map(async (q) => { clips.set(q, await searchClips(q).catch(() => [])); }));
  }
  const used = new Set<string>();
  const shots: (CoverShot | null)[] = queries.map((q, k) => {
    const hits = clips.get(q) ?? [];
    if (!hits.length) return null;
    // portrait clips first (already sorted), each shot its own; the roll reads further down the list
    const start = (o.roll * 3) % hits.length;
    for (let j = 0; j < hits.length; j++) {
      const h = hits[(start + j) % hits.length];
      if (used.has(h.url)) continue;
      used.add(h.url);
      return { at: `w${beats[k]}`, src: h.url, video: true, q };
    }
    return null;
  });
  // no clip: a stock photo for that shot (kept on our storage — Pixabay photo links expire)
  await Promise.all(shots.map(async (s, k) => {
    if (s || Date.now() > o.deadline - 5_000) return;
    const photos = await searchPhotos(queries[k]).catch(() => [] as ClipHit[]);
    const p = photos.find((x) => !used.has(x.url));
    if (!p) return;
    used.add(p.url);
    const kept = await keepMedia(p.url, false);
    if (/^https:\/\/peninglab-content\.s3\./.test(kept)) shots[k] = { at: `w${beats[k]}`, src: kept, video: false, q: queries[k] };
  }));
  // still nothing: the shot borrows another shot's clip (never the one right before it)
  const have = shots.filter((s): s is CoverShot => !!s);
  if (!have.length) return [];
  return shots.map((s, k) => {
    if (s) return s;
    const prev = shots[k - 1];
    const pick = have.find((h) => h.src !== prev?.src) ?? have[0];
    return { ...pick, at: `w${beats[k]}` };
  });
}

/** The client's own videos over the voice: cycled shot by shot (never the same one twice in a row when there are
 *  more), each shot from a seeded moment of it. */
function ownCover(words: W[], beats: number[], own: OwnClip[], o: { roll: number; seed: number }): CoverShot[] {
  if (!own.length) return [];
  const order = own.map((_, i) => i).sort((a, b) => rnd(o.seed + o.roll * 31 + a) - rnd(o.seed + o.roll * 31 + b));
  return beats.map((b, k) => {
    const clip = own[order[k % order.length]];
    const len = (words[beats[k + 1]]?.t ?? (words[words.length - 1].e ?? words[words.length - 1].t) + 0.5) - words[b].t;
    const room = Math.max(0, clip.dur - len - 0.3);
    const from = room > 0.5 ? Math.round(rnd(o.seed * 7 + o.roll * 101 + k * 13) * room * 10) / 10 : 0;
    return { at: `w${b}`, src: clip.url, video: true, ...(from ? { from } : {}) };
  });
}

/** The pictures over a clip's voice, or [] (the clip then shows the speaker, as before). */
export async function coverShots(o: {
  words: W[]; mode: VisualMode; own: OwnClip[]; roll: number; seed: number; title: string; context: string; deadline: number;
}): Promise<CoverShot[]> {
  if (o.mode === "speaker" || o.words.length < 3) return [];
  const beats = coverBeats(o.words);
  if (o.mode === "own") return ownCover(o.words, beats, o.own, o);
  return stockCover(o.words, beats, o);
}
