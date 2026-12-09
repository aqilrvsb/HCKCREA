import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

// GET /api/download?url=<b2 url>&name=<filename>
// Same-origin download proxy. Streams the file back with
// Content-Disposition: attachment so the browser SAVES it instead of opening
// it inline. This is the only reliable way to download cross-origin (B2)
// media on iOS Safari, whose native <video> controls have no download button
// and which ignores the <a download> attribute for cross-origin URLs.
//
// Auth-gated + host-allowlisted so it can't be abused as an open proxy.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// a big video to a phone on a slow line can take minutes
export const maxDuration = 300;

const ALLOWED_HOST_SUFFIX = [".backblazeb2.com"];

export async function GET(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const u = new URL(req.url);
  const target = u.searchParams.get("url");
  const name = (u.searchParams.get("name") || "download")
    .replace(/[^a-z0-9_.\-]/gi, "_")
    .slice(0, 80) || "download";
  if (!target) return NextResponse.json({ error: "Missing url" }, { status: 400 });

  let parsed: URL;
  try { parsed = new URL(target); } catch { return NextResponse.json({ error: "Invalid url" }, { status: 400 }); }
  if (parsed.protocol !== "https:" || !ALLOWED_HOST_SUFFIX.some((h) => parsed.hostname.endsWith(h))) {
    return NextResponse.json({ error: "Host not allowed" }, { status: 400 });
  }

  // Resumable: a phone's download that drops halfway asks again with a Range (and If-Range) — passed to B2, its 206
  // passed back. Without it Chrome on iPhone gave up: "Download failed and cannot be retried".
  const fwd = new Headers();
  for (const h of ["range", "if-range"]) { const v = req.headers.get(h); if (v) fwd.set(h, v); }
  const res = await fetch(target, { cache: "no-store", headers: fwd });
  if (res.status === 416) return new Response(null, { status: 416, headers: { "Content-Range": res.headers.get("content-range") || "" } });
  if (!res.ok || !res.body) {
    return NextResponse.json({ error: `Fetch failed HTTP ${res.status}` }, { status: 502 });
  }

  const headers = new Headers();
  headers.set("Content-Type", res.headers.get("content-type") || "application/octet-stream");
  headers.set("Content-Disposition", `attachment; filename="${name}"`);
  for (const h of ["content-length", "content-range", "etag", "last-modified"]) { const v = res.headers.get(h); if (v) headers.set(h, v); }
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "private, no-store");
  return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers });
}
