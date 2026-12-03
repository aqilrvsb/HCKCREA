import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { hostUpload } from "@/lib/upload-host";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/upload/video — proxies a local video file to RunningHub's
// binary upload endpoint and returns the public download_url. Same flow
// as /api/upload/image, just relaxed type/size constraints for video.
//
// Used by the Cinema (Seedance) tab as a reference video uploader so the
// user can drop an mp4/webm from their machine instead of pasting a URL.
//
// Seedance reference video limits: mp4/webm, ≤15s, ≤60MB. RH itself
// caps a bit higher; we cap at 60MB here to match Seedance's intake.

const MAX_BYTES = 60 * 1024 * 1024; // 60 MB
const ALLOWED_TYPES = ["video/mp4", "video/webm", "video/quicktime"];

export async function POST(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const ct = req.headers.get("content-type") || "";
  if (!ct.includes("multipart/form-data")) {
    return NextResponse.json({ error: "Expected multipart/form-data" }, { status: 400 });
  }

  let blob: Blob;
  let contentType: string;
  try {
    const form = await req.formData();
    const file = form.get("file");
    if (!file || !(file instanceof Blob)) {
      return NextResponse.json({ error: "No file" }, { status: 400 });
    }
    contentType = file.type || "video/mp4";
    if (!ALLOWED_TYPES.includes(contentType)) {
      return NextResponse.json({ error: `Unsupported type: ${contentType}` }, { status: 415 });
    }
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: "Video too large (max 60MB)" }, { status: 413 });
    }
    blob = file;
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Read failed" }, { status: 400 });
  }

  // our own storage (B2) first, RunningHub only as the fallback (lib/upload-host) — the RunningHub key was deleted on
  // 2026-12-03 ("API Key不存在") and every upload through it failed
  try {
    const url = await hostUpload(blob, contentType, { userId: user.id, kind: "video" });
    return NextResponse.json({ ok: true, url });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Upload gagal" }, { status: 502 });
  }
}
