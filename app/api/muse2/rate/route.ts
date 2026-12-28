import { NextResponse } from "next/server";
import { getMuse2Rate } from "@/lib/settings";

// GET /api/muse2/rate — admin-set PER-SECOND rate for Muse 2 (rate_muse2.per_second). Used by the Original Video tab
// to show a live cost preview (rate × duration). Non-sensitive pricing info, no auth needed. Mirrors
// /api/happywan/rate.
export const dynamic = "force-dynamic";

export async function GET() {
  const rate = await getMuse2Rate();
  return NextResponse.json({ rate });
}
