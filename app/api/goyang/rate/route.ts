import { NextResponse } from "next/server";
import { getGoyangRate } from "@/lib/settings";

// GET /api/goyang/rate — flat per-video price of Original Video → 🎐 Goyang (rate_goyang.per_video). Shown on the
// Generate button. Non-sensitive pricing info, no auth (mirrors /api/gemini/rate).
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ rate: await getGoyangRate() });
}
