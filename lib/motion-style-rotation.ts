// Motion "AI pilih" (Auto): every generation of a user follows the NEXT of the library's styles (the VGC vault, 40
// styles), so two generations never look alike (owner, 2026-12-03: "round robin based on user, so each generate
// becomes different"). Each user walks their own shuffled order of the styles (seeded by the user id — users don't share
// one sequence); the k-th Auto job of a user takes order[k % n], k = the user's earlier Auto jobs counted AFTER this job's
// row exists (two jobs sent at the same moment still get different styles). A resubmit of a job takes the style after
// the one it had. Server-only.
import { createAdminClient } from "@/lib/supabase/admin";
import { vgcVault } from "@/lib/vgc-styles";

export type RotatedStyle = { id: string; name: string };

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
}

/** The user's own order of the library's styles (stable while the library is unchanged). */
export async function userStyleOrder(userId: string): Promise<RotatedStyle[]> {
  const v = await vgcVault().catch(() => null);
  const styles = (v?.styles ?? []).map((s) => ({ id: s.id, name: s.name })).sort((a, b) => a.id.localeCompare(b.id));
  let seed = hash(userId) || 1;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = styles.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [styles[i], styles[j]] = [styles[j], styles[i]];
  }
  return styles;
}

/** The style of a NEW Auto job (its history row already inserted): the user's next one in their order. */
export async function nextAutoStyle(userId: string, historyId: string): Promise<RotatedStyle | null> {
  const order = await userStyleOrder(userId);
  if (!order.length) return null;
  const admin = createAdminClient();
  const { data: me } = await admin.from("history").select("created_at").eq("id", historyId).maybeSingle();
  if (!me?.created_at) return order[0];
  const { count } = await admin.from("history").select("id", { count: "exact", head: true })
    .eq("user_id", userId).eq("tab", "motion").eq("metadata->>feature", "motion-edit")
    .eq("metadata->input->>auto", "true").is("metadata->input->locks", null)
    .lt("created_at", me.created_at);
  return order[(count ?? 0) % order.length];
}

/** The style of a RESUBMITTED Auto job: the one after the style it had (else the user's first). */
export async function followingStyle(userId: string, currentId: string | undefined): Promise<RotatedStyle | null> {
  const order = await userStyleOrder(userId);
  if (!order.length) return null;
  const at = order.findIndex((s) => s.id === currentId);
  return order[(at + 1) % order.length];
}
