// "🎯 Tiru Gaya" dev harness (never shipped): draws MotionRef at any time over a prepared video (modal_refbench.py
// output: video.mp4, cut_<k>.webm, prep.json) and a RefDoc (doc.json), so Playwright can screenshot a frame and set it
// beside the reference's. Build + serve: node dev/build-ref-harness.mjs <dir>; then window.__ref.go(seconds).
import { h, render } from "preact";
import { FrameContext, setVideoConfig } from "remotion";
import { MotionRef } from "../overrides/refStyle.tsx";
import { cleanRefDoc } from "../../lib/motion-ref.ts";

const stage = document.getElementById("hf-stage");
const park = document.getElementById("hf-park");
const qs = new URLSearchParams(location.search);
const vids = new Map(); // src → { el, start }
let props = null;
let fps = 30;
let total = 1;

function parkVideo(src, start) {
  const v = document.createElement("video");
  v.className = "hf-parked";
  v.setAttribute("data-hf-src", src);
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  v.src = src;
  park.appendChild(v);
  vids.set(src, { el: v, start });
}

const seek = (v, t) => new Promise((res) => {
  if (Math.abs(v.currentTime - t) < 0.001 && v.readyState >= 2) return res();
  const done = () => { v.removeEventListener("seeked", done); res(); };
  v.addEventListener("seeked", done);
  try { v.currentTime = t; } catch (e) { res(); }
  setTimeout(done, 4000);
});
const ready = (v) => new Promise((res) => (v.readyState >= 2 ? res() : v.addEventListener("loadeddata", () => res(), { once: true })));
const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

async function load() {
  const [prep, raw] = await Promise.all([
    fetch(qs.get("prep") || "prep.json").then((r) => r.json()),
    fetch(qs.get("doc") || "doc.json", { cache: "no-store" }).then((r) => r.json()),
  ]);
  const ref = cleanRefDoc(raw);
  if (!ref) throw new Error("doc.json is not a RefDoc");
  total = Math.round(prep.dur * fps);
  setVideoConfig({ fps, durationInFrames: total, width: 1080, height: 1920, id: "MotionRef" });
  props = {
    video: "video.mp4", words: prep.words, faces: prep.faces, doc: ref,
    cutouts: (prep.cutouts || []).map((c) => ({ src: c.src, s: c.s, e: c.e, top: c.top })),
    avatar: qs.get("avatar") || (prep.avatar ? prep.avatar : undefined), sfx: false,
  };
  parkVideo("video.mp4", 0);
  for (const c of props.cutouts) parkVideo(c.src, c.s);
  await Promise.all([...vids.values()].map((x) => ready(x.el)));
  await document.fonts.ready;
  await Promise.all([...document.fonts].map((f) => f.load().catch(() => null)));
  window.__refDoc = ref;
  return { dur: prep.dur, frames: total };
}

async function go(t) {
  const frame = Math.min(total - 1, Math.max(0, Math.round(t * fps)));
  const tt = frame / fps;
  // a cut-out's window that ended took its element with it: back to the park first
  for (const { el } of vids.values()) if (!el.isConnected) park.appendChild(el);
  await Promise.all([...vids.values()].map(({ el, start }) => seek(el, Math.max(0, Math.min((el.duration || 1e9) - 0.02, tt - start)))));
  render(h(FrameContext.Provider, { value: { frame, abs: 0, dur: Infinity } }, h(MotionRef, props)), stage);
  await raf2();
  return frame;
}

window.__ref = { ready: load(), go };
