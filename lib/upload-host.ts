// Where a user's upload (a reference image, a video, a voice clip) is hosted for the AI providers to fetch.
// Our own storage (B2 content bucket, public, the same one every render and rehost uses) first; RunningHub's binary
// upload only when ours fails. RunningHub used to be the only host — when its key was deleted ("API Key不存在",
// 2026-12-03) every StoryBoard / Auto Content / Auto UGC / agent upload failed with it.
import { randomUUID } from "node:crypto";
import { uploadBufferToContent } from "@/lib/b2";
import { getRunningHubConfig } from "@/lib/settings";

const EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/mp4": "m4a",
  "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/webm": "webm",
};

async function toRunningHub(blob: Blob, contentType: string, filename: string): Promise<string> {
  const cfg = await getRunningHubConfig();
  if (!cfg.key || !cfg.uploadUrl) throw new Error("RunningHub not configured");
  const fd = new FormData();
  fd.append("file", blob, filename);
  const res = await fetch(cfg.uploadUrl, { method: "POST", headers: { Authorization: `Bearer ${cfg.key}` }, body: fd, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  let j: any = null;
  try { j = JSON.parse(text); } catch { throw new Error(`RunningHub returned non-JSON: ${text.slice(0, 160)}`); }
  if (!res.ok || (j?.code !== 0 && j?.code !== 200)) throw new Error(`RunningHub error: ${j?.message || j?.msg || `HTTP ${res.status}`}`);
  const url = j?.data?.download_url || j?.data?.url || j?.data?.fileUrl || j?.data?.file_url;
  if (!url) throw new Error("RunningHub returned no download URL");
  return String(url);
}

/** Host an upload; its public URL. Throws only when both hosts fail (the message names both reasons). */
export async function hostUpload(blob: Blob, contentType: string, o: { userId: string; kind: "image" | "video" | "audio" }): Promise<string> {
  const ext = EXT[contentType] || contentType.split("/")[1]?.replace(/[^a-z0-9]/gi, "").slice(0, 5) || "bin";
  let ownErr = "";
  try {
    const body = Buffer.from(await blob.arrayBuffer());
    const key = `uploads/${o.userId.replace(/[^0-9a-f-]/gi, "").slice(0, 40) || "anon"}/${o.kind}/${randomUUID()}.${ext}`;
    return (await uploadBufferToContent({ body, key, contentType })).publicUrl;
  } catch (e: any) {
    ownErr = e?.message || String(e);
    console.warn("[upload-host] own storage failed, trying RunningHub:", ownErr.slice(0, 200));
  }
  try {
    return await toRunningHub(blob, contentType, `${o.kind}.${ext}`);
  } catch (e: any) {
    throw new Error(`Upload gagal — storage: ${ownErr.slice(0, 120)}; ${e?.message || e}`);
  }
}
