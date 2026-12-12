import { NextResponse } from "next/server";
import { getSeedanceRate } from "@/lib/settings";

// GET /api/seedance/rate — admin-set RM-per-second rate for Seedance (Seedance 2.5 Flash since 2026-12-12).
// Used by the Original Video tab to show live cost preview as the user
// drags the duration slider. Non-sensitive pricing info, no auth needed.
export const dynamic = "force-dynamic";

export async function GET() {
  const rate = await getSeedanceRate();
  return NextResponse.json({ per_second: rate });
}
