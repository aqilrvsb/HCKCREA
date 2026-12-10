// Fit a start-frame photo to the aspect ratio the client picked.
//
// Grok Video 1.5's first-frame mode ignores aspect_ratio — the clip takes the photo's own shape (measured
// 2026-12-11: a 2752×1536 photo sent with aspect_ratio 9:16 came back 1280×704). So the photo is reshaped before
// it is sent: the whole photo stays in the middle (scaled to fit, nothing cut off) and the empty bands are a
// blurred, slightly darkened copy of the same photo. A photo that already has the right shape goes out untouched.
// Any failure returns the original URL, so generation is never blocked by this step.

import sharp from "sharp";
import { createHash } from "crypto";
import { uploadBufferToStoragePublic } from "@/lib/b2";

const LONG_SIDE = 1280;

/** "9:16" → 0.5625; null for anything that isn't W:H. */
function ratioOf(aspect: string): number | null {
  const m = /^(\d+):(\d+)$/.exec(String(aspect || "").trim());
  const r = m ? Number(m[1]) / Number(m[2]) : NaN;
  return Number.isFinite(r) && r > 0 ? r : null;
}

/** The photo reshaped to `aspect` as a JPEG, or null when it already has that shape (or the aspect is unknown). */
export async function fitImageBuffer(input: Buffer, aspect: string): Promise<Buffer | null> {
  const target = ratioOf(aspect);
  if (!target) return null;
  // rotate() bakes in the EXIF orientation, so a phone photo is measured the way it is seen.
  const src = await sharp(input).rotate().toBuffer();
  const { width = 0, height = 0 } = await sharp(src).metadata();
  if (!width || !height || Math.abs(width / height / target - 1) < 0.04) return null;

  const W = target >= 1 ? LONG_SIDE : Math.round((LONG_SIDE * target) / 2) * 2;
  const H = target >= 1 ? Math.round(LONG_SIDE / target / 2) * 2 : LONG_SIDE;
  const [bg, fg] = await Promise.all([
    sharp(src).resize(W, H, { fit: "cover" }).blur(28).modulate({ brightness: 0.8 }).toBuffer(),
    sharp(src).resize(W, H, { fit: "inside" }).toBuffer(),
  ]);
  return sharp(bg).composite([{ input: fg, gravity: "center" }]).jpeg({ quality: 92 }).toBuffer();
}

/** Public URL of the photo fitted to `aspect` (the original URL when it already fits or anything fails). */
export async function fitFrameToAspect(url: string, aspect: string): Promise<string> {
  if (!url || !ratioOf(aspect)) return url;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000), cache: "no-store" });
    if (!res.ok) return url;
    const out = await fitImageBuffer(Buffer.from(await res.arrayBuffer()), aspect);
    if (!out) return url;
    const key = `p10-frames/fit-${createHash("sha1").update(`${url}|${aspect}`).digest("hex").slice(0, 24)}.jpg`;
    const { publicUrl } = await uploadBufferToStoragePublic({ body: out, key, contentType: "image/jpeg" });
    return publicUrl || url;
  } catch (e) {
    console.warn("[frame-fit] kept the original photo:", e instanceof Error ? e.message : e);
    return url;
  }
}
