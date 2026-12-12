import { NextResponse } from "next/server";
import { getHappyWanRate } from "@/lib/settings";

// GET /api/happywan/rate — admin-set PER-SECOND rate for HappyWan (rate_happywan.per_second). Used by the Original
// Video tab to show a live cost preview (rate × duration). Non-sensitive pricing info, no auth needed. Mirrors
// /api/gemini-flash/rate.
export const dynamic = "force-dynamic";

export async function GET() {
  const rate = await getHappyWanRate();
  return NextResponse.json({ rate });
}
