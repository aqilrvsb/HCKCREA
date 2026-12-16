// What a running CLIPPER analysis is doing, in the words its card shows — the client's CLIPPER tab and the admin
// CLIPPER monitor. (Client-safe: no server imports, unlike lib/clipper.ts.)
export const CLIPPER_STAGE_LABEL: Record<string, string> = {
  queued: "Dalam giliran", connecting: "Sambung ke LIVE", recording: "Merakam LIVE",
  source: "Baca video", download: "Muat turun video", split: "Pecah video panjang (Bahagian)", upload: "Simpan video", transcript: "Baca transkrip",
  audio: "Muat turun audio", speakers: "Kenal pasti penutur & bunyi", director: "AI director pilih klip viral", vision: "AI tengok klip terbaik",
  save: "Simpan hasil", done: "Siap", failed: "Gagal",
};

// ── resuming a failed analysis ("🔄 Sambung semula") ──
// Errors no retry can fix: the source itself (too long / too short / no speech / not a video / encrypted) or a
// recording that can't be made again. Everything else can be resumed — from the step it reached (lib/clipper.ts
// resumeClipperJob, modal_motion.py _clip_resume).
const FINAL = /terlalu panjang|terlalu besar|terlalu pendek|Tiada percakapan|disulitkan|bukan video|bukan link|tiada video|tidak dikenali|Rakaman LIVE ini tidak dijumpai|tidak sedang LIVE|Tak dapat buka siaran LIVE/i;
// …and of those, the ones the client must fix first (credit, sharing, a fresh link, a LIVE still on, Drive's quota):
// never retried automatically, only by the client's button.
const CLIENT_FIX = /Kredit tidak mencukupi|tidak sah|peribadi|tamat tempoh|belum tamat|kuota|Anyone with the link/i;

/** A failed analysis the client can resume ("🔄 Sambung semula"). */
export function clipperCanResume(error: string | null | undefined): boolean {
  return !FINAL.test(String(error || ""));
}

/** A failed run worth one automatic retry (a hiccup: download, Modal, saving, the job dying) — not the client's input. */
export function clipperAutoResume(error: string | null | undefined): boolean {
  const e = String(error || "");
  return !FINAL.test(e) && !CLIENT_FIX.test(e);
}
