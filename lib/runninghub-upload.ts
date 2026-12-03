import { hostUpload } from "@/lib/upload-host";

// Server-side helper for re-hosting an image on RunningHub. Used by:
//   - /api/upload/image (browser → RH passthrough)
//   - /api/extend/video (re-host stale product image refs at extend time
//     so Crun's seg-2 fetch always succeeds, even when the source row's
//     reference_url has expired Tencent q-sign signatures)
//
// Returns the fresh RH download_url. Throws on any failure — caller decides
// whether to fall back or surface the error.

export async function uploadBlobToRunningHub(
  blob: Blob,
  contentType: string,
  _filename = "image.png"
): Promise<string> {
  // (kept under its old name for its callers) our own storage first, RunningHub only as the fallback — the
  // RunningHub key was deleted on 2026-12-03 (lib/upload-host)
  void _filename;
  return hostUpload(blob, contentType || "image/png", { userId: "rehost", kind: "image" });
}

// Convenience wrapper: fetch a remote image URL, then re-upload its bytes
// to RunningHub. Used by extend to rehost stale product images. Returns
// null on any failure (download or upload) — caller falls back gracefully.
export async function rehostUrlOnRunningHub(
  url: string
): Promise<string | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) {
      console.warn(
        `[runninghub-upload] source fetch failed: ${url.slice(0, 80)} → HTTP ${r.status}`
      );
      return null;
    }
    const blob = await r.blob();
    const contentType = blob.type || r.headers.get("content-type") || "image/png";
    if (blob.size === 0) {
      console.warn("[runninghub-upload] source returned 0 bytes");
      return null;
    }
    const ext = contentType.split("/")[1] || "png";
    return await uploadBlobToRunningHub(blob, contentType, `rehost.${ext}`);
  } catch (e: any) {
    console.warn(`[runninghub-upload] rehost threw: ${e?.message || e}`);
    return null;
  }
}
