import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { hostUpload } from "@/lib/upload-host";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/upload/image
// Forwards the user's reference image to RunningHub's binary upload endpoint
// and returns the public download_url RunningHub gives back. That URL is
// what we then pass to Crun.ai as img_urls. Mirrors the creative-hack-auto
// extension's rhUploadImage() flow exactly.
//
// Why server-side proxy (not direct browser → RunningHub)?
//   - Keeps the RH API key out of the browser (key lives in app_settings).
//   - One place to enforce file size + type limits.
//   - Auth gates so only signed-in users burn quota.
//
// Accepts multipart/form-data with field 'file' (Blob). Returns { url }.

const MAX_BYTES = 12 * 1024 * 1024; // 12 MB
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

export async function POST(req: Request) {
  // Auth — only signed-in users can upload
  const sb = await createClient();
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // Parse incoming file
  const ct = req.headers.get("content-type") || "";
  if (!ct.includes("multipart/form-data")) {
    return NextResponse.json(
      { error: "Expected multipart/form-data" },
      { status: 400 }
    );
  }

  let blob: Blob;
  let contentType: string;
  try {
    const form = await req.formData();
    const file = form.get("file");
    if (!file || !(file instanceof Blob)) {
      return NextResponse.json({ error: "No file" }, { status: 400 });
    }
    contentType = file.type || "image/png";
    if (!ALLOWED_TYPES.includes(contentType)) {
      return NextResponse.json(
        { error: `Unsupported type: ${contentType}` },
        { status: 415 }
      );
    }
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: "File too large (max 12MB)" }, { status: 413 });
    }
    blob = file;
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Read failed" }, { status: 400 });
  }

  // our own storage (B2) first, RunningHub only as the fallback (lib/upload-host) — the RunningHub key was deleted on
  // 2026-12-03 ("API Key不存在") and every upload through it failed
  try {
    const url = await hostUpload(blob, contentType, { userId: user.id, kind: "image" });
    return NextResponse.json({ ok: true, url });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Upload gagal" }, { status: 502 });
  }
}
