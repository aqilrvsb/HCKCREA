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
import { orChat, orChatVision } from "@/lib/openrouter";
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
    systemPrompt: `You pick the B-roll that plays FULL-SCREEN over a Malaysian TikTok clip's voice-over (the speaker is never shown). The voice-over is cut into numbered shots of 2–4 seconds. For EACH shot write 2–5 plain English stock-footage keywords (Pexels / Pixabay) for ONE clean, real, filmable scene that shows what that shot says — a person doing it, the object, the place, the feeling (e.g. "woman checking blood sugar", "doctor talking to patient", "tired man rubbing eyes", "pouring coffee into cup", "busy night market"). Show what the words MEAN, read as a Malaysian means them — "kencing manis" / "masalah gula" = diabetes / blood sugar (never sweets), "loan lulus" = a bank loan approved (a happy person signing papers / shaking hands at a bank), "buat dono" = acting like you don't know, "madu" about a marriage = a co-wife (never honey). Literal, never a metaphor (a shrugging person for "tak ambil tahu", not a storm). Abstract talk → a fitting real scene, never text, graphics, logos or brands. Make the shots VARIED (people, close-ups of things, places, hands) and never the same keywords twice; keep them on the clip's topic and its audience (Malaysian, Asian people where people show). Answer ONLY JSON: {"q": ["...", "..."]} — exactly one entry per shot, in order.`,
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

/** The vision check of the cover (like the director's B-roll pick): per shot, which of its candidates shows what the
 *  voice SAYS there — the index into its own candidates, or -1 when none does. Up to 8 shots (24 images) a call, the
 *  calls side by side. null for a shot whose call failed. */
async function pickCover(items: { said: string; q: string; opts: ClipHit[] }[], topic: string, deadline: number): Promise<(number | null)[]> {
  const out: (number | null)[] = items.map(() => null);
  const batches: number[][] = [];
  for (let i = 0; i < items.length; i += 8) batches.push(items.map((_, k) => k).slice(i, i + 8).filter((k) => items[k].opts.length));
  await Promise.all(batches.filter((b) => b.length).map(async (ks) => {
    const images: string[] = [];
    const lines = ks.map((k, n) => {
      const opts = items[k].opts.slice(0, 3);
      const ids = opts.map((_, j) => `#${images.length + j}`);
      for (const h of opts) images.push(h.thumb || h.url);
      return `Shot ${n} — VOICE SAYS: "${items[k].said}" (search "${items[k].q}"): images ${ids.join(", ")}`;
    });
    const r = await orChatVision({
      modelKey: "model_motion",
      systemPrompt: "You pick the B-roll that plays FULL-SCREEN over a Malaysian TikTok voice-over (the speaker is never shown). For each shot choose the image (a still of a stock clip) that shows EXACTLY what the voice says there, in the sense a Malaysian means it — the search words only help. A related-but-different thing is WRONG (an aerial road for 'loan jangan risau', candy for 'kencing manis', a random street for a price). Read Malay in its MEANING: 'kencing manis' / 'gula' = diabetes / blood sugar, 'loan lulus' = an approved bank loan, 'buat dono' = acting like you don't know, 'madu' about marriage = a co-wife. Clean, real, no big watermark, no text-heavy poster, no other brand's logo or packaging, safe for ads; people should look like the audience (Malaysian / Asian) when it matters. When no image clearly shows it, answer -1 for that shot." +
        (topic ? ` THE VIDEO: ${topic.slice(0, 240)}.` : "") +
        " Answer ONLY JSON: {\"picks\":[n0,n1,...]} — one per shot, n = 0-based position WITHIN that shot's own images (0..2), or -1.",
      textPrompt: lines.join("\n") + "\nImages are attached in order #0, #1, …",
      images,
      temperature: 0.2,
      maxTokens: 300,
      timeoutMs: 60_000,
      hedgeAfterMs: 25_000,
      deadline,
      stream: true,
    }).catch(() => null);
    if (!r?.ok || !r.content) return;
    try {
      const picks = extractJson(r.content)?.picks;
      if (!Array.isArray(picks)) return;
      ks.forEach((k, n) => {
        const v = Number(picks[n]);
        out[k] = Number.isInteger(v) && v >= -1 && v < Math.min(3, items[k].opts.length) ? v : null;
      });
    } catch { /* the shot keeps its first candidate */ }
  }));
  return out;
}

/** Stock B-roll over the voice: a shot per beat, each with its own clip — the vision check picks the candidate that
 *  shows what is said (a second round with fresh candidates / photos for a shot nothing fit), else its first one. */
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
  // each shot its own 3 candidates (portrait clips first; the roll reads further down the list), none shared
  const cands = (round: number) => queries.map((q) => {
    const hits = clips.get(q) ?? [];
    const opts: ClipHit[] = [];
    const start = hits.length ? (o.roll * 3 + round * 3) % hits.length : 0;
    for (let j = 0; j < hits.length && opts.length < 3; j++) {
      const h = hits[(start + j) % hits.length];
      if (!used.has(h.url)) { opts.push(h); used.add(h.url); }
    }
    return opts;
  });
  const first = cands(0);
  const shots: (CoverShot | null)[] = queries.map(() => null);
  const firstPick = first.map((opts) => opts[0] ?? null);
  if (Date.now() < o.deadline - 25_000) {
    const picks = await pickCover(first.map((opts, k) => ({ said: texts[k], q: queries[k], opts })), topic, o.deadline - 15_000);
    const again: number[] = [];
    picks.forEach((v, k) => {
      if (v === null) { if (first[k][0]) shots[k] = { at: `w${beats[k]}`, src: first[k][0].url, video: true, q: queries[k] }; }
      else if (v >= 0) shots[k] = { at: `w${beats[k]}`, src: first[k][v].url, video: true, q: queries[k] };
      else again.push(k);
    });
    // nothing fit: fresh clips of the same search, else stock photos of it — checked once more
    if (again.length && Date.now() < o.deadline - 25_000) {
      const next = cands(1);
      const second = await Promise.all(again.map(async (k) => {
        if (next[k].length) return next[k];
        const ph = (await searchPhotos(queries[k]).catch(() => [] as ClipHit[])).filter((x) => !used.has(x.url)).slice(0, 3);
        for (const x of ph) used.add(x.url);
        return ph;
      }));
      const p2 = await pickCover(again.map((k, n) => ({ said: texts[k], q: queries[k], opts: second[n] })), topic, o.deadline - 8_000);
      for (const [n, k] of again.entries()) {
        const v = p2[n];
        const h = v !== null && v !== undefined && v >= 0 ? second[n][v] : null;
        if (h) {
          if (h.duration > 0) shots[k] = { at: `w${beats[k]}`, src: h.url, video: true, q: queries[k] };
          else {
            const kept = await keepMedia(h.url, false);
            if (/^https:\/\/peninglab-content\.s3\./.test(kept)) shots[k] = { at: `w${beats[k]}`, src: kept, video: false, q: queries[k] };
          }
        }
        // still nothing fits: the first candidate stands (a loose picture beats a black frame)
        if (!shots[k] && firstPick[k]) shots[k] = { at: `w${beats[k]}`, src: firstPick[k]!.url, video: true, q: queries[k] };
      }
    }
  }
  // no vision time left (or no answer): the first candidates
  for (const [k, h] of firstPick.entries()) if (!shots[k] && h) shots[k] = { at: `w${beats[k]}`, src: h.url, video: true, q: queries[k] };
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
