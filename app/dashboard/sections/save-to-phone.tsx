"use client";

import { useRef, useState } from "react";
import Portal from "./portal";

// Download on an iPhone / iPad → the share sheet ("Save Video" → Photos), not the browser's download manager.
// Chrome on iPhone hands a download to its own manager (often saving to Google Drive) where it failed with
// "Download failed and cannot be retried" (client, 2026-12-09) — and a video in Files is not where a client wants it
// anyway: they post from Photos. The file is fetched here (progress shown); a second tap opens the share sheet,
// because iOS only allows it right after a tap.

/** iPhone / iPad (iPadOS reports a Mac with touch). Every iOS browser is WebKit, so they all share files the same way. */
const onIOS = () =>
  typeof navigator !== "undefined" &&
  (/iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));

type State = { href: string; name: string } & ({ pct: number } | { file: File } | { err: string });

export function useSaveToPhone() {
  const [st, setSt] = useState<State | null>(null);
  const abort = useRef<AbortController | null>(null);
  const close = () => {
    abort.current?.abort();
    abort.current = null;
    setSt(null);
  };

  /** Can this device save a video through the share sheet? (false → download as before) */
  function can(name: string): boolean {
    if (!onIOS() || typeof navigator.canShare !== "function") return false;
    try {
      return navigator.canShare({ files: [new File([new Blob([""], { type: "video/mp4" })], name, { type: "video/mp4" })] });
    } catch {
      return false;
    }
  }

  /** Fetch the video (same-origin download proxy) with progress, then offer the share sheet. */
  async function start(href: string, name: string) {
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setSt({ href, name, pct: 0 });
    try {
      const r = await fetch(href, { signal: ac.signal });
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      const total = Number(r.headers.get("content-length") || 0);
      const rd = r.body.getReader();
      const parts: Uint8Array[] = [];
      let got = 0, shown = -1;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        const pct = total ? Math.min(99, Math.floor((got / total) * 100)) : 0;
        if (pct !== shown) { shown = pct; setSt({ href, name, pct }); }
      }
      if (total && got < total) throw new Error("short");
      if (!ac.signal.aborted) setSt({ href, name, file: new File(parts as BlobPart[], name, { type: "video/mp4" }) });
    } catch {
      if (!ac.signal.aborted) setSt({ href, name, err: "Muat turun terputus — semak internet & cuba lagi." });
    }
  }

  async function share() {
    if (!st || !("file" in st)) return;
    try {
      await navigator.share({ files: [st.file] });
      setSt(null);
    } catch (e) {
      // closed the sheet without saving: keep the button for another try
      if ((e as Error)?.name === "AbortError") return;
      setSt({ href: st.href, name: st.name, err: "Tak dapat buka menu Simpan." });
    }
  }

  const btn: React.CSSProperties = { width: "100%", padding: "12px 14px", borderRadius: 12, fontWeight: 800, fontSize: 15, border: 0, color: "#fff" };
  const sheet = st && (
    <Portal>
      <div style={{ position: "fixed", inset: 0, zIndex: 9999, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "flex-end", justifyContent: "center" }} onClick={close}>
        <div onClick={(e) => e.stopPropagation()}
          style={{ width: "100%", maxWidth: 440, margin: 12, padding: 16, borderRadius: 16, background: "var(--color-bg-card, #1c1c22)", color: "var(--color-text-primary, #fff)", border: "1px solid var(--color-border, #333)", display: "grid", gap: 10 }}>
          {"pct" in st && (
            <>
              <div style={{ fontWeight: 800, fontSize: 14 }}>⏳ Menyediakan video… {st.pct}%</div>
              <div style={{ height: 8, borderRadius: 8, background: "var(--color-border, #333)" }}>
                <div style={{ height: "100%", width: `${st.pct}%`, borderRadius: 8, background: "linear-gradient(135deg, #a855f7, #ec4899)" }} />
              </div>
            </>
          )}
          {"file" in st && (
            <>
              <div style={{ fontWeight: 800, fontSize: 14 }}>✅ Video sedia</div>
              <button type="button" onClick={share} style={{ ...btn, background: "linear-gradient(135deg, #a855f7, #ec4899)" }}>📲 Simpan ke Galeri</button>
              <div style={{ fontSize: 12, opacity: 0.75 }}>Pilih “Save Video” / “Simpan Video” — video masuk ke Photos.</div>
            </>
          )}
          {"err" in st && (
            <>
              <div style={{ fontWeight: 800, fontSize: 14 }}>⚠️ {st.err}</div>
              <button type="button" onClick={() => start(st.href, st.name)} style={{ ...btn, background: "linear-gradient(135deg, #a855f7, #ec4899)" }}>🔁 Cuba lagi</button>
              <a href={st.href} download={st.name} style={{ fontSize: 12, textAlign: "center", textDecoration: "underline", color: "inherit" }}>Muat turun biasa</a>
            </>
          )}
          <button type="button" onClick={close} style={{ ...btn, background: "transparent", color: "inherit", border: "1px solid var(--color-border, #444)", fontWeight: 700 }}>
            {"file" in st ? "Tutup" : "Batal"}
          </button>
        </div>
      </div>
    </Portal>
  );

  return { can, start, sheet };
}
