// What a running CLIPPER analysis is doing, in the words its card shows — the client's CLIPPER tab and the admin
// CLIPPER monitor. (Client-safe: no server imports, unlike lib/clipper.ts.)
export const CLIPPER_STAGE_LABEL: Record<string, string> = {
  queued: "Dalam giliran", connecting: "Sambung ke LIVE", recording: "Merakam LIVE",
  source: "Baca video", download: "Muat turun video", split: "Pecah video panjang (Bahagian)", upload: "Simpan video", transcript: "Baca transkrip",
  audio: "Muat turun audio", speakers: "Kenal pasti penutur & bunyi", director: "AI director pilih klip viral", vision: "AI tengok klip terbaik",
  save: "Simpan hasil", done: "Siap", failed: "Gagal",
};
