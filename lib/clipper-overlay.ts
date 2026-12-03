// CLIPPER Studio — the client's say over the overlays (client request via the owner, 2026-12-03):
//   • "Hook" length: the hook title stays 3 s (the renderer's default ≈ 2.4 s), 5 s or 7 s;
//   • "Gaya overlay": the required headline layouts all in ONE layout — "over" (headline over the speaker), "split"
//     (B-roll in half the frame) or "pip" (B-roll full frame, the speaker small) — or "ai" (the usual mix);
//   • "Arahan overlay": the client's own words on what the headlines say / show — the headlines are written again
//     with them (one AI call), their B-roll found again.
// Used by the Studio preview (/api/clipper/preview, kept per clip as a "variant" of its polish) and by the render's
// plan (/api/motion/plan), so the clip comes out the way the preview showed it.
import { extractJson } from "@/lib/motion";
import { orChat } from "@/lib/openrouter";
import {
  HEADLINE_SPEC, applySpelling, cleanHeadlines, enrichHeadlines, pickHeadlineBroll, spellPairs,
  type HeadKind, type HeadlinePlan,
} from "@/lib/motion-headline";
import { styleHeadlines, type OverlayStyle } from "@/lib/clipper-preview";

// the pure parts (the browser uses them too) live in lib/clipper-preview
export { HOOK_SECS, hookSecOf, hookTo, overlayNoteOf, overlaySig, overlayStyleOf, styleHeadlines, type HookSec, type OverlayStyle } from "@/lib/clipper-preview";

const LAYOUT: Record<HeadKind, string> = {
  over: `"over" — the speaker stays full-frame and the headline animates over them (no B-roll, no "query")`,
  split: `"split" — a B-roll panel in one half of the frame, the speaker in the other half (each with its own "query")`,
  pip: `"pip" — the B-roll fills the frame, the speaker shrinks into a small box (each with its own "query")`,
};

type Head = HeadlinePlan & { credit?: unknown };

/** A B-roll for every split / pip panel that has none — an "over" made into a panel, or one whose search found
 *  nothing (searched again from the panel's own words, not the query that failed): a stock search → the vision pick,
 *  kept on our storage. None found → the look's own surface. */
async function fillPanels(heads: Head[], topic: string): Promise<Head[]> {
  return Promise.all(heads.map(async (h) => {
    if (h.kind === "over" || h.candidates?.length) return h;
    const tried = h.candidates !== undefined; // searched before with h.query, nothing fit
    const r = await pickHeadlineBroll({ kind: h.kind, text: [h.lead, h.big, h.box].filter(Boolean).join(" "), query: (!tried && h.query) || undefined, topic })
      .catch(() => null);
    return r && "url" in r ? { ...h, query: r.query, media: r.video ? "video" as const : "photo" as const, candidates: [r.url] }
      : { ...h, ...(r?.query ? { query: r.query } : {}), candidates: [] };
  }));
}

/** The headlines written again with the client's instructions (and layout): one AI call, checked like every
 *  headline (cleanHeadlines: the required count, numbers the speaker says), then their B-roll + a spelling check.
 *  Null when the AI call fails. */
async function noteHeadlines(o: {
  words: { i: number; w: string; t: number }[]; duration: number; title: string; context: string; style: OverlayStyle;
  note: string; hookSec?: number; deadline: number;
}): Promise<Head[] | null> {
  if (o.words.length < 8) return null;
  const layout = o.style === "ai" ? ""
    : `LAYOUT — the client's choice, a RULE: every headline is ${LAYOUT[o.style]}. Keep the number of headlines and their spread from the spec; only the layout changes.\n`;
  const r = await orChat({
    modelKey: "model_motion",
    systemPrompt: `You write the headline overlays of a short podcast / talking clip for TikTok / Reels (Malaysia). The words are numbered.
${HEADLINE_SPEC.replace(/CUE/g, '"wN"')}
   The clip's first ~${Math.max(2.5, o.hookSec ?? 0)} s carry its hook title: no headline there.
${layout}THE CLIENT'S OVERLAY INSTRUCTIONS (in the message) — a RULE: follow them for what the headlines say and what their B-roll shows (the words, the topic of each, the tone, the language, the pictures). Where they conflict with the spec's wording or topic choices, the instructions win. They never override the facts rule (only facts / numbers the speaker says, or the client wrote) and never put words in the speaker's mouth.
Return ONLY JSON: {"headlines": [{"kind": "over" | "split" | "pip", "at": "wN", "to"?: "wM$", "lead": "...", "big": "...", "box": "...", "query"?: "...", "media"?: "video" | "photo", "about"?: "product" | "story"}]}`,
    userPrompt: `${o.context ? `THE VIDEO (what it is about and why): ${o.context.slice(0, 600)}\n` : ""}CLIENT'S OVERLAY INSTRUCTIONS: ${o.note}\nCLIP: "${o.title}" (${Math.round(o.duration)} s)\nWORDS (index:word@second):\n${o.words.map((w) => `${w.i}:${w.w}@${w.t.toFixed(1)}`).join(" ")}\nJSON only.`,
    temperature: 0.3,
    maxTokens: 1600,
    timeoutMs: 45_000,
    hedgeAfterMs: 20_000, // a busy pool fails slowly: the next provider starts beside it
    stream: true,
    deadline: o.deadline,
    validate: (c) => { try { return Array.isArray(extractJson(c)?.headlines); } catch { return false; } },
    logFeature: "clipper_overlay",
  }).catch(() => null);
  if (!r?.ok || !r.content) return null;
  let raw: any = null;
  try { raw = extractJson(r.content); } catch { return null; }
  if (!Array.isArray(raw?.headlines) || !raw.headlines.length) return null;
  // the client's numbers count as said (they wrote them)
  return cleanHeadlines(raw.headlines, o.words, o.duration, o.title, o.note, [], o.style === "ai" ? undefined : o.style);
}

/** The clip's headlines in the client's overlay choice: written again with their instructions (when given), else the
 *  AI's own set (`base`) moved into the chosen layout; every panel with its B-roll. `base` is returned unchanged when
 *  nothing was chosen. */
export async function overlayHeadlines(o: {
  /** the AI's own set — a promise when it is still being made (with instructions it is only the fallback) */
  base: HeadlinePlan[] | Promise<HeadlinePlan[]>; words: { i: number; w: string; t: number }[]; duration: number; title: string;
  context: string; style: OverlayStyle; note: string; hookSec?: number; deadline: number;
}): Promise<HeadlinePlan[]> {
  if (o.style === "ai" && !o.note) return o.base;
  const topic = o.context || o.title;
  if (o.note) {
    const fresh = await noteHeadlines(o);
    if (fresh?.length) {
      const [heads, pairs] = await Promise.all([
        enrichHeadlines(fresh, topic, o.words).catch(() => fresh),
        spellPairs(fresh, topic, o.deadline + 15_000).catch(() => new Map<string, string>()),
      ]);
      // the client's own words are never "corrected"; a panel whose search found nothing tries once more from its words
      return fillPanels(applySpelling(heads, pairs, new Set([o.note])), topic);
    }
  }
  return fillPanels(styleHeadlines(await o.base as Head[], o.style), topic);
}
