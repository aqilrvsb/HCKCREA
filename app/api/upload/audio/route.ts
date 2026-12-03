import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { hostUpload } from "@/lib/upload-host";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/upload/audio — proxies a local audio file to RunningHub's
// binary upload endpoint and returns the public download_url. Mirrors
// /api/upload/image and /api/upload/video.
//
// Used by the Cinema (Seedance) tab as a reference audio uploader.
// Seedance reference audio limits: mp3/wav, ≤15s, ≤15MB.

const MAX_BYTES = 15 * 1024 * 1024; // 15 MB
const ALLOWED_TYPES = ["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/wave"];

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
    contentType = file.type || "audio/mpeg";
    if (!ALLOWED_TYPES.includes(contentType)) {
      return NextResponse.json({ error: `Unsupported type: ${contentType}` }, { status: 415 });
    }
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: "Audio too large (max 15MB)" }, { status: 413 });
    }
    blob = file;
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Read failed" }, { status: 400 });
  }

  // our own storage (B2) first, RunningHub only as the fallback (lib/upload-host) — the RunningHub key was deleted on
  // 2026-12-03 ("API Key不存在") and every upload through it failed
  try {
    const url = await hostUpload(blob, contentType, { userId: user.id, kind: "audio" });
    return NextResponse.json({ ok: true, url });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Upload gagal" }, { status: 502 });
  }
}
