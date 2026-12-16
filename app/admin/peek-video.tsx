"use client";

// The admin monitors' hover preview (Motion, CLIPPER): a large player next to the hovered thumbnail.

import { useEffect, useRef, useState } from "react";
import { Volume2, VolumeX } from "lucide-react";

/** Where the hovered thumbnail is on screen (viewport coordinates). */
export type Anchor = { top: number; bottom: number; left: number; right: number };
export type Peek = {
  src: string;
  poster: string | null;
  label: string;
  anchor: Anchor;
  /** width / height until the video's own size is known (default 9:16) */
  aspect?: number;
  /** show the player's controls (long videos: seek / pause) */
  controls?: boolean;
};

export function anchorOf(el: HTMLElement): Anchor {
  const b = el.getBoundingClientRect();
  return { top: b.top, bottom: b.bottom, left: b.left, right: b.right };
}

/** The preview's box: as tall as fits (≤ 560 px), as wide as the video's shape needs (≤ 60% of the window); left of
 *  the thumbnail when there's room (it usually sits in a last column), else right of it. */
function boxFor(a: Anchor, aspect: number): { top: number; left: number; w: number; h: number } {
  let h = Math.min(560, window.innerHeight - 24);
  let w = Math.round(h * aspect);
  const maxW = Math.max(240, Math.round(window.innerWidth * 0.6));
  if (w > maxW) { w = maxW; h = Math.round(w / aspect); }
  const left = a.left - w - 16 >= 8 ? a.left - w - 16 : Math.max(8, Math.min(a.right + 16, window.innerWidth - w - 8));
  const top = Math.max(12, Math.min((a.top + a.bottom) / 2 - h / 2, window.innerHeight - h - 12));
  return { top, left, w, h };
}

/** Large preview of a video, playing while its thumbnail (or the preview itself) is hovered — one shared player, so
 *  sweeping the pointer down a column flips straight from video to video. The box takes the video's own shape
 *  (9:16 clip, 16:9 source…) once it has loaded. Plays with sound (unless turned off). Browsers only allow sound after
 *  the viewer has clicked / pressed a key on the page once — until then it plays muted and says so, and the first
 *  click anywhere turns the sound on. */
export default function PeekVideo({ peek, sound, onSound, onEnter, onLeave }: {
  peek: Peek; sound: boolean; onSound: () => void; onEnter: () => void; onLeave: () => void;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [blocked, setBlocked] = useState(false);
  const unlockedAt = useRef(0); // the click that unlocked sound mustn't also toggle it off
  // the loaded video's real shape (per src, so the next video starts from its own hint)
  const [real, setReal] = useState<{ src: string; aspect: number } | null>(null);
  const aspect = real?.src === peek.src ? real.aspect : peek.aspect ?? 9 / 16;
  const box = boxFor(peek.anchor, aspect);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.muted = !sound;
    v.play().then(() => setBlocked(false)).catch(() => {
      if (!sound) return;
      setBlocked(true);
      v.muted = true;
      void v.play().catch(() => undefined);
    });
  }, [peek.src, sound]);
  // sound blocked: the first click / key press on the page unlocks it
  useEffect(() => {
    if (!blocked) return;
    const unlock = () => {
      const v = ref.current;
      if (!v) return;
      unlockedAt.current = Date.now();
      v.muted = false;
      v.play().then(() => setBlocked(false)).catch(() => { v.muted = true; });
    };
    window.addEventListener("pointerdown", unlock, { once: true, capture: true });
    window.addEventListener("keydown", unlock, { once: true, capture: true });
    return () => {
      window.removeEventListener("pointerdown", unlock, { capture: true });
      window.removeEventListener("keydown", unlock, { capture: true });
    };
  }, [blocked]);
  return (
    <div className="fixed z-[300] rounded-2xl overflow-hidden"
      style={{ top: box.top, left: box.left, width: box.w, height: box.h, background: "#000", border: "1px solid rgba(167,139,250,0.55)", boxShadow: "0 18px 50px rgba(0,0,0,0.6)" }}
      onMouseEnter={onEnter} onMouseLeave={onLeave}>
      <video ref={ref} src={peek.src} poster={peek.poster ?? undefined} playsInline loop preload="auto" controls={!!peek.controls}
        className="w-full h-full object-contain"
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          if (v.videoWidth && v.videoHeight) setReal({ src: peek.src, aspect: v.videoWidth / v.videoHeight });
        }} />
      <span className="absolute top-2 left-2 right-12 truncate text-[10px] font-bold text-white px-2 py-1 rounded-md" style={{ background: "rgba(0,0,0,0.55)" }}>{peek.label}</span>
      <button type="button" onClick={() => { if (Date.now() - unlockedAt.current > 800) onSound(); }} title={sound ? "Tutup bunyi" : "Buka bunyi"}
        className="absolute top-2 right-2 w-8 h-8 rounded-full flex items-center justify-center text-white" style={{ background: "rgba(0,0,0,0.6)" }}>
        {sound && !blocked ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
      </button>
      {sound && blocked && (
        <span className={`absolute ${peek.controls ? "bottom-14" : "bottom-3"} left-1/2 -translate-x-1/2 whitespace-nowrap text-[11px] font-bold text-white px-3 py-1.5 rounded-full`} style={{ background: "rgba(0,0,0,0.7)" }}>
          🔇 Klik sekali untuk bunyi
        </span>
      )}
    </div>
  );
}
