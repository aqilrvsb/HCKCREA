// Motion · "🎯 Tiru Gaya" — the reference side, on the server: a pasted TikTok link → its video id, the shared analysis
// cache (one per reference video, for every client: the second time anyone pastes the same video it is not read again),
// the vision pass that transcribes the reference into a RefDoc (lib/motion-ref.ts) and the director that rewrites that
// RefDoc on a client's own words.
//
// Cache: peninglab-content (public) refstyle/v<REF_VERSION>/<video id>.json + the frames the vision pass read and the
// reference video itself under refstyle/v<REF_VERSION>/<video id>/. Bump REF_VERSION when the analysis improves enough
// that every reference should be read again.
import { uploadBufferToContent } from "@/lib/b2";
import { extractJson, siteUrl } from "@/lib/motion";
import { REF_FONTS, cleanRefDoc, type RefDoc } from "@/lib/motion-ref";
import { orChat, orChatVision } from "@/lib/openrouter";
import { followShareLink } from "@/lib/scraper";
import { getTikHubConfig } from "@/lib/settings";
import { createAdminClient } from "@/lib/supabase/admin";

export const REF_VERSION = 6;

export type RefWord = { w: string; t: number; e?: number };
export type RefCache = {
  v: number;
  id: string;
  url: string;
  author?: string;
  desc?: string;
  dur: number;
  /** the reference's own words (the RefDoc's cues point at these) */
  words: RefWord[];
  /** a real person on camera (false: a faceless / cartoon reference) */
  person: boolean;
  /** what the vision pass read (public frames) */
  sheets: string[];
  keys: string[];
  doc: RefDoc;
  model?: string;
  made_at: string;
};

// ── the link ────────────────────────────────────────────────────────────────────────────────────────────────────────
const VIDEO_ID = /\/(?:video|photo|v)\/(\d{15,22})/;

/** The TikTok video a pasted link points at: tiktok.com/@name/video/<id>, m.tiktok.com/v/<id>, or a share link
 *  (vt. / vm.tiktok.com, tiktok.com/t/…) followed to it. null = not a TikTok video link. */
export async function resolveRefLink(raw: unknown): Promise<{ id: string; url: string } | null> {
  const txt = String(raw ?? "").trim();
  let s = txt.match(/https?:\/\/[^\s"'<>]+/i)?.[0] ?? "";
  if (!s && /^(www\.|m\.|vt\.|vm\.)?tiktok\.com\//i.test(txt)) s = `https://${txt.split(/\s/)[0]}`;
  if (!s) return null;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (!/(^|\.)tiktok\.com$/i.test(u.hostname)) return null;
  let id = u.pathname.match(VIDEO_ID)?.[1] ?? null;
  let final = `${u.origin}${u.pathname}`;
  if (!id) {
    const f = await followShareLink(s);
    id = f.final.match(VIDEO_ID)?.[1] ?? null;
    try { const fu = new URL(f.final); final = `${fu.origin}${fu.pathname}`; } catch { /* keep */ }
  }
  return id ? { id, url: final } : null;
}

// ── the shared cache ────────────────────────────────────────────────────────────────────────────────────────────────
const contentBase = () => {
  const endpoint = (process.env.B2_CONTENT_ENDPOINT || process.env.B2_ENDPOINT || "").trim();
  const bucket = (process.env.B2_CONTENT_BUCKET || "peninglab-content").trim();
  return `https://${bucket}.${new URL(endpoint).host}`;
};
export const refDir = (id: string) => `refstyle/v${REF_VERSION}/${id}`;
const cacheKey = (id: string) => `refstyle/v${REF_VERSION}/${id}.json`;

/** The saved analysis of reference video `id` (every client shares it), or null when it was never read. */
export async function loadRefStyle(id: string): Promise<RefCache | null> {
  if (!/^\d{15,22}$/.test(id)) return null;
  try {
    const r = await fetch(`${contentBase()}/${cacheKey(id)}?t=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return null;
    const j = (await r.json()) as RefCache;
    const doc = cleanRefDoc(j?.doc);
    if (!doc || !Array.isArray(j.words)) return null;
    return { ...j, doc };
  } catch {
    return null;
  }
}

export async function saveRefStyle(c: RefCache): Promise<void> {
  await uploadBufferToContent({ body: Buffer.from(JSON.stringify(c)), key: cacheKey(c.id), contentType: "application/json" });
}

// ── the reference video (TikHub) ────────────────────────────────────────────────────────────────────────────────────
/** The reference's facts and a copy of its video on our storage (TikTok's CDN links expire and refuse some hosts). */
export async function fetchRefVideo(id: string): Promise<{ video: string; desc: string; author: string; dur: number; aigc: boolean } | { error: string }> {
  const { base, token } = await getTikHubConfig();
  if (!token) return { error: "TikHub belum disetup" };
  let aw: any = null;
  try {
    const r = await fetch(`${base}/api/v1/tiktok/app/v3/fetch_one_video?aweme_id=${id}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    const j: any = await r.json().catch(() => ({}));
    aw = j?.data?.aweme_detail || j?.data?.aweme_details?.[0] || null;
  } catch { /* below */ }
  if (!aw?.video) return { error: "Video rujukan tidak dijumpai (private / dipadam?)" };
  const v = aw.video;
  const urls: string[] = [...(v.play_addr?.url_list || []), ...(v.download_addr?.url_list || []),
    ...((v.bit_rate || []).flatMap((b: any) => b?.play_addr?.url_list || []))].filter((u: unknown) => typeof u === "string");
  const dur = (Number(v.duration) || 0) / 1000;
  if (dur > 180) return { error: "Video rujukan terlalu panjang (maks 3 minit)." };
  for (const u of urls.slice(0, 8)) {
    try {
      const res = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0", Referer: "https://www.tiktok.com/" }, signal: AbortSignal.timeout(40_000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 100_000) continue;
      const up = await uploadBufferToContent({ body: buf, key: `${refDir(id)}/source.mp4`, contentType: "video/mp4" });
      return { video: up.publicUrl, desc: String(aw.desc || "").slice(0, 500), author: String(aw.author?.unique_id || ""), dur, aigc: !!aw.aigc_info?.created_by_ai };
    } catch { /* the next link */ }
  }
  return { error: "Gagal muat turun video rujukan" };
}

/** The `ref` part of a step-1 Modal start request: already in the shared cache → nothing to read; otherwise our copy
 *  of the reference video and where the job sends what it measured (/api/motion/refstyle). */
export async function refStart(ref: { id: string; url: string }, site: string):
  Promise<{ ok: true; cached: boolean; author?: string; payload: Record<string, unknown> } | { ok: false; error: string }> {
  const have = await loadRefStyle(ref.id);
  if (have) return { ok: true, cached: true, author: have.author, payload: { id: ref.id, url: ref.url, cached: true } };
  const v = await fetchRefVideo(ref.id);
  if ("error" in v) return { ok: false, error: v.error };
  // another job is reading this reference right now (e.g. several videos sent at once with a new link): this one waits
  // for its result (cache_url) and reads the reference itself only if that never comes
  const admin = createAdminClient();
  const { data: busy } = await admin.from("history").select("id")
    .eq("tab", "motion").eq("status", "pending")
    .contains("metadata", { tiru: { id: ref.id, cached: false } })
    .gte("created_at", new Date(Date.now() - 25 * 60_000).toISOString())
    .limit(1);
  return {
    ok: true, cached: false, author: v.author || undefined,
    payload: {
      id: ref.id, url: ref.url, cached: false, video: v.video, desc: v.desc, author: v.author, analyze_url: `${site}/api/motion/refstyle`, dir: refDir(ref.id),
      cache_url: `${contentBase()}/${cacheKey(ref.id)}`, ...(busy?.length ? { wait: true } : {}),
    },
  };
}

// ── the vision pass: the reference → its RefDoc ─────────────────────────────────────────────────────────────────────
const FONT_LIST = Object.entries(REF_FONTS).map(([k, v]) => {
  const f = v as { w: readonly number[]; iw?: readonly number[]; look: string };
  return `  ${k}: weights ${f.w.join("/")}${f.iw ? `, italic ${f.iw.join("/")}` : ""} — ${f.look}`;
}).join("\n");

const DSL = `THE RefDoc (JSON) — every size / position in px on a 1080 × 1920 canvas
{
 "name": "2–4 word name of the look",
 "palette": {"name": "#RRGGBB", ...} — the video's colours, sampled from the frames (use the names anywhere a colour goes),
 "sections": [...], "captions": {...}, "keys": [...], "els": [...],
 "push": 0 (camera locked off) … 0.08 (a slow push-in inside each section)
}

CUES (timing): "w12" = when word 12 starts, "w12$" = when word 12 ends, "w12+0.4" / "w12$-0.2" = offsets in seconds; a plain number = seconds.

sections — a new one every time the BACKGROUND or the speaker's framing changes: {"at": cue, "bg": {...}, "spk": {...}, "tr": "cut"|"fade"}
 bg.k: "video" (the camera picture itself, background not replaced) | "solid" (c) | "grad" (radial: lighter centre c → edges c2) | "vgrad" (top c → bottom c2) | "grid" (c + thin grid lines c2) | "glow" (c + a soft light blob c2 behind the speaker) | "blur" (the camera picture blurred behind a cut-out)
 bg.fx (optional texture): "lines" (horizontal scanlines) | "grain" | "vignette"
 spk.m: "full" (the camera picture fills the frame) | "cut" (the speaker cut out, no original background, over bg) | "pip" (in a window: "shape" "circle" (s = diameter) or "round" (s = width, ar = height ÷ width, r = corner radius); centred on x / y; border bw / bc) | "none"
 spk.z: zoom on the face (1 = as filmed, 1.25 = punched in). spk.s (cut only, < 1): the cut-out shrunk toward the bottom edge = a small presenter (e.g. 0.42) centred on spk.x.
 A reference with NO real person (a cartoon / mascot / avatar presenter): "spk": {"m": "cut", "s": mascot height ÷ 1920, "x": its centre x} — the client's own cut-out will stand where the mascot stands.

captions — the spoken words written on screen in sync (word-by-word subtitles, NOT titles):
 {"on": bool, "f": font, "sz": px, "c": colour, "y": centre y of the caption block, "max": most words on screen at once (1–8), "w": max line width,
  "box": {"bg","r","px","py","bw","bc","op"} (a box behind each line), "st": outline px, "sc": outline colour, "sh": true (soft shadow),
  "key": {"c","f","hl" (highlight box colour),"u" (underline colour)} = how a KEYWORD differs, "dim": 0–1 opacity of words not yet spoken (1 = none),
  "anim": "none"|"pop"|"rise", "lh": line height, "off": [[cue, cue], ...] spans with no captions}
keys — the word indices drawn in the keyword style; [index, "#colour"] when that keyword has its own highlight colour.

fonts — {"f": key, "w": weight, "i": true (italic), "up": true (UPPERCASE), "ls": letter-spacing em}. Keys (closest look):
${FONT_LIST}

els — every graphic other than the captions, in order of appearance. Common fields: "at" cue, "to" cue (when it leaves; else it stays until replaced), "lay": "back" when the speaker's head / body passes IN FRONT of it, "in": none|fade|rise|drop|pop|slide-l|slide-r|wipe|type|blur|ghost (faint first, then solid), "out": "fade"|"cut", "rot" degrees.
 text: {"k":"text","x","y" (top),"w" (max width),"al":"l"|"c"|"r" (x = left edge / centre / right edge),
   "lines":[{"runs":[{"t","c","f","hl" (highlighter),"u" (underline),"s" (strike),"op"}],"sz","f","c","at" (this line comes in later),"lh"}],
   "box":{"bg","r","px","py","bw","bc","sh" (shadow 1–3),"op","glass"},"gap" (px between lines, negative = tighter),"icon":"dot" (+ "ic" colour, "pulse") or an emoji}
   — one run per style change inside a line ("3" serif + "benda." gold italic). sz = font size px (capitals: cap height ÷ 0.72).
 list: {"k":"list","x","y","w","box","head":{"runs","sz","f","c"},"count":{"f","c","sz"} (done/total right of the head),"line" (rule under the head),
   "items":[{"at","done" (checked / crossed / lit),"t","r" (right-column text)}],"mark":"check"|"cross"|"dot"|"num"|"none"|"fill","mc","cb" (box border),
   "num":{"f","c"} (01 02 numbers),"f","c","sz","dim" (earlier items' opacity while it runs),"strike" (done items struck through),"gapY",
   "itemBox":{...} (each item its own card),"rf","rc" (right column),"stamp":{"at","t","c","f","sz"} (a round stamp like "3/3 ✓" on the card's corner)}
 draw: {"k":"draw","shape":"circle"|"underline"|"arrow"|"check"|"cross"|"line"|"box"|"fill"|"burst"|"corners","x","y","w","h","pts":[[x,y],…],"c","c2","sw","dur","r","op"}
   (fill = a colour / gradient panel c → c2; burst = manga focus lines; corners = viewfinder brackets, r = arm length)
 follow: {"k":"follow","x","y","w","box","ring","name":{"t","f","c","sz"},"sub":{"t","f","c","sz"},"btn":{"t","f","sz","c","bg","dt" (after the tap),"dc","dbg","at"}} (avatar = the speaker's face)
 tiles: {"k":"tiles","x","y","w","cols","th" (tile height),"gap","r","f","sz","c","bg","bw","bc","items":[{"at","t","on" (lights up),"bg","c" (lit colours)}]}
 comment: {"k":"comment","x","y","w","box","handle":{"t","f","c","sz"},"text":{"t","f","c","sz"},"type": true (typed, cursor),"heart","reply":{"at","t","f","c","bg","sz"}} (avatar = the speaker's face)
 image: {"k":"image","q":"what it shows — stock search words in English","x","y","w","h","r","bw","bc"}`;

// The font specimen (public/refstyle-specimen.jpg): every RefDoc font key written in its own face, so the vision pass
// matches letterforms instead of guessing a default sans.
const SPECIMEN = () => `${siteUrl()}/refstyle-specimen.jpg`;

const MEASURE = `HOW TO MEASURE (this is what makes the copy exact)
- MEASURED TYPE (in the request, per key frame) comes from OCR + matching every word's shape against these very fonts on the real pixels: its font key / weight / italic, size (= the RefDoc "sz"), position (x, y = top-left of the ink, canvas px) and colours are FACTS — use them as they are, over your own impression. Words close together on one line in the same face = one line / run. A word it lists in a different face inside a line = its own run. "around #hex" is the colour AROUND the letters (usually just the background) — it is NOT a box: give a text a "box" only when the frame shows a visible panel / pill / card shape behind it. Text it does not list (missed by OCR): judge it yourself as below.
- ONE VISUAL LINE = ONE text element: words that sit side by side on one baseline (even in two faces or colours, "Angin terperangkap.", "PUNCA ANGIN") are ONE line of that element with a run per style — never two elements placed side by side, never two stacked lines. Two stacked lines only when the frame shows them stacked.
- ALIGNMENT comes from the frames, not taste: texts that start at the same left x (a left margin — tags, headers and titles stacked at x ≈ 80) are "al":"l" with x = that left edge; a text is "c" only when its middle sits at the canvas centre (x ≈ 540) in the frame; "r" only when right edges line up. Then x: "l" → the LEFT edge, "c" → the CENTRE, "r" → the RIGHT edge.
- FONTS: compare every text with image 1, the FONT SPECIMEN (each row = a font key in red, then text in that face). Decide by letterforms: serif (feet, thick/thin strokes) or sans; condensed or wide; italic; handwriting; monospace. A serif caption is "instrument"/"playfair"/"dmserif", never a sans. A heavy wide grotesk title is "archivo". Never fall back to "inter"/"montserrat" unless the letters really are those.
- POSITIONS and SIZES: the key frames have RULERS outside the picture (red numbers = 1080×1920 canvas px: y down the left edge, x along the top). Read every element's top / left / centre and its cap height from the rulers. Font size sz = cap height ÷ 0.72 (lower-case text: x-height ÷ 0.5).
- CAPTIONS: the subtitles of the speech (they change with every few words, same place and look throughout). Read their centre y on the ruler, their font from the specimen, their size, box colour / radius / padding, and how a key word differs (colour, italic font). A video whose frames show NO subtitles of the speech (only titles, labels and cards that summarise it) has "captions": {"on": false} — never invent captions the frames do not show; MEASURED TYPE with no line that changes every few words at one place is a strong sign of that.
- BACKGROUNDS: flat ("solid"), radial ("grad": centre lighter than the edges), top-to-bottom ("vgrad"), or the real room ("video"). Sample both ends of a gradient.
- COLOURS: sample exact hex from the key frames (text, boxes, backgrounds, accents).`;

const ANALYZE_SYSTEM = `You are a motion-graphics forensic analyst. You get frames of a short vertical video and its transcript (every spoken word with its index and start time). Transcribe the video's EDIT — every background and section, how the speaker is framed, every on-screen graphic, and the caption style — into a RefDoc JSON, so a renderer can redraw THE SAME DESIGN element for element over other footage. Fidelity is everything: the same fonts, sizes, colours, positions, boxes, entrances, the same number of elements and the same rhythm. Do not simplify, do not invent, do not skip.

THE IMAGES: image 1 = the font specimen; then contact sheets (frames left → right, top → bottom, each stamped with its time in seconds — the stamp is not part of the video); then full-size key frames at the listed times, with rulers (for exact fonts, colours, positions and sizes).

${DSL}

${MEASURE}

RULES
- Transcribe EVERY graphic, in order, with its true timing: pick the word each one appears on from the frame times and the word times. Count them on the contact sheets — a title, a sub-title, a card, a note, a stamp, a counter are separate elements.
- On-screen text exactly as shown (spelling, case, punctuation, emoji).
- A title partly hidden by the speaker's head is "lay": "back".
- The captions are the subtitles of the speech; a summarising title is an element.
- Output ONLY the JSON object.`;

const VERIFY_SYSTEM = `You check a RefDoc (a motion-graphics edit written as JSON) against the real video it was transcribed from, and correct it so the renderer redraws that video EXACTLY.

${DSL}

${MEASURE}

PROCEDURE: for every key frame, take the elements the RefDoc shows at that time and compare them with the picture: is each one there, same text, same font key (check the specimen), same size and position (read the rulers), same colours and box, same layer; is anything in the picture MISSING from the RefDoc (add it with its timing); is the caption look / y right; is the background right. Fix the speaker framing only if it is clearly wrong.
OUTPUT: first a short list of the mismatches you fixed (≤ 40 lines), then a line with exactly ===JSON=== and then the complete corrected RefDoc JSON (all of it, not a diff).`;

/** One word of on-screen type, measured by the Modal job (OCR box + the best-matching font of the renderer). */
export type TypeFact = { text: string; x: number; y: number; w: number; h: number; font: string; wt: number; i: number; size: number; c: string; bg: string; score: number };
export type RefFrames = { sheets: { url: string; t0: number; step: number; n: number; cols: number }[]; keys: { url: string; t: number; type?: TypeFact[] }[] };

/** The measured type of the key frames as text lines for the vision passes: words on one line in one face merged. */
function typeFacts(keys: RefFrames["keys"]): string {
  const out: string[] = [];
  for (const k of keys) {
    const ws = [...(k.type ?? [])].sort((a, b) => (Math.abs(a.y - b.y) < Math.max(10, Math.min(a.h, b.h) * 0.5) ? a.x - b.x : a.y - b.y));
    const lines: { text: string; x: number; y: number; x1: number; font: string; wt: number; i: number; size: number; c: string; bg: string; cs: string[] }[] = [];
    for (const w of ws) {
      const last = lines[lines.length - 1];
      if (last && last.font === w.font && last.i === w.i && Math.abs(last.y - w.y) < Math.max(10, w.h * 0.5) && w.x - last.x1 < w.size * 0.9) {
        last.text += ` ${w.text}`;
        last.x1 = w.x + w.w;
        last.cs.push(`${w.text} ${w.c}`);
      } else lines.push({ text: w.text, x: w.x, y: w.y, x1: w.x + w.w, font: w.font, wt: w.wt, i: w.i, size: w.size, c: w.c, bg: w.bg, cs: [`${w.text} ${w.c}`] });
    }
    if (!lines.length) continue;
    // a line whose words differ in colour ("PUNCA" white + "ANGIN" cyan): the colour of each word
    const hex = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
    const differ = (l: (typeof lines)[number]) => l.cs.length > 1 && l.cs.some((x) => {
      const a = hex(x.split(" ").pop() || l.c), b = hex(l.c);
      return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 70;
    });
    out.push(`t=${k.t.toFixed(2)} s: ` + lines.map((l) =>
      `"${l.text}" ${l.font}${l.i ? " italic" : ""} ${l.wt} sz ${l.size} at x ${l.x}–${l.x1} y ${l.y}, ${differ(l) ? `colours ${l.cs.join(", ")}` : l.c} around ${l.bg}`).join(" | "));
  }
  return out.join("\n");
}

const wordList = (words: RefWord[]) => words.map((w, i) => `${i}:${w.w}@${w.t.toFixed(2)}`).join(" ");

/** Read the reference: frames + transcript → its RefDoc (on its own words), then a second look that checks it against
 *  the key frames and fixes what is off. The second look is best effort (the first RefDoc stands if it fails). */
export async function analyzeRef(o: { words: RefWord[]; dur: number; frames: RefFrames; person: boolean; desc?: string; deadline: number }):
  Promise<{ doc: RefDoc; model?: string; verified?: boolean; vnote?: string } | { error: string }> {
  const list = wordList(o.words);
  const legend = [
    "image 1: FONT SPECIMEN",
    ...o.frames.sheets.map((s, k) => `image ${k + 2}: contact sheet, ${s.n} frames, ${s.cols} per row, at t = ${s.t0.toFixed(1)} s, then every ${s.step} s`),
    ...o.frames.keys.map((x, k) => `image ${o.frames.sheets.length + k + 2}: key frame at t = ${x.t.toFixed(2)} s (rulers in canvas px)`),
  ].join("\n");
  const measured = typeFacts(o.frames.keys);
  const facts = `Video: ${o.dur.toFixed(1)} s, 9:16.${o.person ? "" : " NO real person on camera (a faceless / cartoon video)."}${o.desc ? `\nIts caption: ${o.desc.slice(0, 300)}` : ""}
Transcript (index:word@seconds): ${list || "(no speech)"}${measured ? `\nMEASURED TYPE (facts — see HOW TO MEASURE):\n${measured}` : ""}`;
  const t0 = Date.now();
  const first = await orChatVision({
    modelKey: "model_motion",
    systemPrompt: ANALYZE_SYSTEM,
    textPrompt: `${facts}
Images:
${legend}
Write the RefDoc. JSON only.`,
    images: [SPECIMEN(), ...o.frames.sheets.map((s) => s.url), ...o.frames.keys.map((k) => k.url)],
    temperature: 0.2,
    maxTokens: 14000,
    timeoutMs: 170_000,
    deadline: Math.min(o.deadline, t0 + 175_000),
    hedgeAfterMs: 80_000,
    stream: true,
  });
  if (!first.ok || !first.content) return { error: first.error || "vision failed" };
  const doc = cleanRefDoc(extractJson(first.content));
  if (!doc || !doc.els.length) return { error: "the vision pass returned no usable RefDoc" };
  // the second look — only when there is time left for it
  if (o.deadline - Date.now() < 45_000 || !o.frames.keys.length) return { doc, vnote: "no time" };
  const keyLegend = ["image 1: FONT SPECIMEN", ...o.frames.keys.map((x, k) => `image ${k + 2}: key frame at t = ${x.t.toFixed(2)} s (rulers in canvas px)`)].join("\n");
  const check = await orChatVision({
    modelKey: "model_motion",
    systemPrompt: VERIFY_SYSTEM,
    textPrompt: `${facts}
Images:
${keyLegend}

THE RefDoc TO CHECK (cues "wN" = word N of the transcript above):
${JSON.stringify(doc)}

Check it against every key frame and write the corrected RefDoc after ===JSON===.`,
    images: [SPECIMEN(), ...o.frames.keys.map((k) => k.url)],
    temperature: 0.1,
    maxTokens: 16000,
    timeoutMs: Math.max(30_000, o.deadline - Date.now() - 5_000),
    deadline: o.deadline,
    stream: true,
  }).catch(() => null);
  const body = check?.ok && check.content ? check.content.split("===JSON===").pop() ?? "" : "";
  const fixed = body ? cleanRefDoc(extractJson(body)) : null;
  // a fix that lost most of the elements is a truncated answer: keep the first look
  if (fixed && fixed.els.length >= Math.ceil(doc.els.length * 0.7)) return { doc: fixed, verified: true };
  const vnote = !check ? "error" : !check.ok ? `failed: ${String(check.error || "").slice(0, 80)}`
    : !fixed ? `unparsed (${check.content?.length ?? 0} chars)` : `kept the first look (${fixed.els.length}/${doc.els.length} els)`;
  return { doc, vnote };
}

// ── the director: the reference's RefDoc → the client's ─────────────────────────────────────────────────────────────
const DIRECT_SYSTEM = `You are the art director of "Tiru Gaya": a client wants THEIR talking video edited in exactly the style of a reference video. You get the reference's RefDoc (its edit, element by element, cued on the reference's own words), the reference transcript and the client's transcript (indexed words with times). Write the CLIENT's RefDoc: the SAME design — the same sections and colours in the same order, the same element kinds in the same order and rhythm, the same fonts / sizes / boxes / positions / entrances / marks / stamps, the same caption look — carrying the CLIENT's content.

${DSL}

RULES
- Keep "palette", "captions" (except "off"), "push" and every style field exactly as in the reference. Copy "face" unchanged if present.
- CLIENT'S CHANGES (when given) override the reference, and ONLY what they name changes:
  · a colour change ("tukar hijau ke merah", "tema biru") = recolour through the palette: every swatch of that colour family becomes the matching shade of the new colour (same lightness / darkness — dark green → deep red, light sage → light rose), then every literal "#hex" in the doc of that family the same way; colours that sit ON it (text, gold accents) stay unless they lose contrast. Rename the palette keys if you like but keep every reference consistent.
  · a font / size / caption / position change: only that field. Text wording ("tajuk guna 'X'"): use it.
  · everything else stays exactly the reference.
- Every element keeps its role and shape: a hook title stays a hook title with the same structure (one heavy word + an italic phrase stays that), a checklist stays a checklist (2–5 items from the client's content, same marks, counter and stamp), a crossed list stays crossed, a note stays a short handwritten note, the follow card stays at the end with the same button flip.
- Texts come from what the CLIENT says, in their language (Bahasa Melayu as spoken), as short as the reference's (a 1-word title → a 1-word title; an item of 3–4 words → 3–4 words). Fix obvious transcription slips. The product name is spelled exactly as given.
- NOTHING of the reference's own wording survives: every on-screen text is rewritten from the client's speech. An element that only repeats a line of the reference's subtitles (a boxed caption line) is a caption, not a graphic — drop it (the captions already show the client's words).
- Keep the reference's density: about as many graphics per 10 s as the reference, spread over the whole video (no long stretch with captions only when the reference has none).
- Cues point at the CLIENT's words (w<i> of the client transcript) at the moment they say the matching idea; keep the reference's rhythm (a new section / title about as often as the reference has them, scaled to the client's length). Every index must exist in the client transcript.
- Sections: the same backgrounds in the same order, repeated or trimmed to fit the client's length.
- keys: the client's words that carry the meaning (about the same share of words as the reference marks).
- Follow / profile cards: the client's own brand line in the same shape (e.g. "Tips kesihatan / setiap hari"), never the reference creator's name.
- Output ONLY the JSON object.`;

/** The client's RefDoc: the reference's design on the client's words. */
export async function directRef(o: { ref: RefCache; words: { w: string; t: number }[]; dur: number; product?: string; note?: string; deadline: number }):
  Promise<{ doc: RefDoc; model?: string } | { error: string }> {
  const refList = o.ref.words.map((w, i) => `${i}:${w.w}@${w.t.toFixed(2)}`).join(" ");
  const list = o.words.map((w, i) => `${i}:${w.w}@${w.t.toFixed(2)}`).join(" ");
  const r = await orChat({
    modelKey: "model_motion",
    systemPrompt: DIRECT_SYSTEM,
    userPrompt: `REFERENCE (${o.ref.dur.toFixed(1)} s) RefDoc:
${JSON.stringify(o.ref.doc)}
Reference transcript: ${refList}

CLIENT video: ${o.dur.toFixed(1)} s, ${o.words.length} words.${o.product ? ` Product: "${o.product}".` : ""}${o.note ? `
CLIENT'S CHANGES (follow exactly): ${o.note.slice(0, 600)}` : ""}
Client transcript (index:word@seconds): ${list}

Write the client's RefDoc. JSON only.`,
    temperature: 0.4,
    maxTokens: 12000,
    timeoutMs: 180_000,
    deadline: o.deadline,
    hedgeAfterMs: 80_000,
    stream: true,
    validate: (c) => !!cleanRefDoc(extractJson(c))?.els.length,
  });
  if (!r.ok || !r.content) return { error: r.error || "director failed" };
  const doc = cleanRefDoc(extractJson(r.content));
  if (!doc) return { error: "the director returned no usable RefDoc" };
  // the reference's measured framing (its face / head line) — never the AI's guess
  if (o.ref.doc.face) doc.face = o.ref.doc.face;
  return { doc, model: r.model };
}
