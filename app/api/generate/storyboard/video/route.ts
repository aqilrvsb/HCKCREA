import { NextResponse, after } from "next/server";
import { isTabAllowedForUser } from "@/lib/partner-tab-gate";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { orChat } from "@/lib/openrouter";
import { generateVideoWithCascade } from "@/lib/video-cascade";
import { getGeminiRate, getMuse2Rate } from "@/lib/settings";
import { hasEnoughCredits } from "@/lib/deduct";
import { rehostToContent } from "@/lib/b2";
import { MUSLIMAH_VIDEO } from "@/lib/storyboard-locks";

export const runtime = "nodejs";
// 300s so the after() background block (creative LLM + up to two cascade CREATE
// calls for the Seedance small-image retry) always finishes and stamps a
// task_id. At 60s a slow LLM / provider could get the function killed mid-way,
// leaving the row stuck "pending" with a null task_id — which poll-pending
// never settles (it only polls rows that HAVE a task_id).
export const maxDuration = 300;
export const dynamic = "force-dynamic";

// POST /api/generate/storyboard/video  { history_id, provider?: "gemini" | "muse2" }
//
// "Generate Video" from a finished storyboard card. Sends the storyboard grid
// (image 1) + the product photo (image 2) to Omni 1.2 (gemini, flat price) or Muse 2 (muse2, per second) —
// both 15 s, references → P10 (ToAPIs) —
// with a FIXED role-split prefix and a DYNAMIC creative-direction line written
// per the storyboard's sub-style + product. The video lands in the Original
// Video history grid.

const mainLabelOf = (m: string) => (m === "pc" ? "Product Commercial (polished, cinematic)" : "UGC (realistic, TikTok/Reels)");

export async function POST(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await isTabAllowedForUser(user.id, "storyboard"))) {
    return NextResponse.json({ error: "Tab ini tidak tersedia untuk akaun anda." }, { status: 403 });
  }

  const body = await req.json().catch(() => ({}));
  const historyId = String(body?.history_id || "").trim();
  if (!historyId) return NextResponse.json({ error: "history_id diperlukan" }, { status: 400 });
  // A storyboard video is 15 s on ToAPIs (owner's rule since 2026-11-20). Model: Gemini Omni 1.2 (default) or Muse 2
  // (owner 2026-12-31: "add alternative … muse2 also, not only omni 1.2"). Anything else an older client sends = Omni.
  const videoProvider: "gemini" | "muse2" = body?.provider === "muse2" ? "muse2" : "gemini";
  const isMuse2 = videoProvider === "muse2";
  const duration = 15;

  const admin = createAdminClient();
  const { data: row } = await admin
    .from("history")
    .select("id, user_id, project_id, output_url, status, metadata")
    .eq("id", historyId)
    .maybeSingle();
  if (!row || row.user_id !== user.id) return NextResponse.json({ error: "Storyboard tak dijumpai" }, { status: 404 });
  const meta = (row.metadata || {}) as Record<string, any>;
  if (meta.feature !== "storyboard") return NextResponse.json({ error: "Bukan storyboard" }, { status: 400 });
  const storyboardUrl = String(row.output_url || "").trim();
  if (row.status !== "done" || !storyboardUrl) {
    return NextResponse.json({ error: "Storyboard belum siap — tunggu ia render dulu." }, { status: 400 });
  }

  const sub = String(meta.sub || "");
  const main = String(meta.main || "ugc");
  // Carry the "No subtitle" choice from the storyboard image → the video must
  // then render WITHOUT any on-screen captions/subtitles too. Stored on the
  // storyboard row as metadata.no_subtitle (see app/api/generate/storyboard).
  const noSubtitle = meta.no_subtitle === true;
  // The caption clause that gets injected into the provider prompt. When the
  // storyboard was made with "No subtitle", replace it with a hard no-text rule.
  const captionRule = noSubtitle
    ? "ABSOLUTELY NO on-screen captions, subtitles, or any text overlay anywhere in the video — pure imagery only (the ONLY text allowed is the product's own real packaging label)"
    : "on-screen captions short and correctly spelled";
  // "No Person — Product Only" storyboard → the video stays person-free too: product shots only, off-screen voiceover.
  const noPerson = meta.no_person === true;
  // "Model Muslimah" storyboard → the presenter keeps covering her aurat in the video too.
  const muslimah = meta.muslimah === true && !noPerson;
  const productName = String(meta.product_name || "");
  const productDetail = String(meta.product_detail || "");
  let productImage = (Array.isArray(meta.image_urls) ? meta.image_urls : []).filter((u: any) => typeof u === "string" && u.trim())[0] || "";
  // The product reference (image 2) can be a TEMPORARY provider URL — e.g. a
  // Grsai/Crun Tencent COS link (24h signed) — when the storyboard was made
  // before saves rehosted images to B2. Those expire and 403, and the video
  // provider then throws repeated internal-server errors until every retry is
  // burned (the video just fails). Heal it up front: rehost a live non-B2 URL
  // to our own B2 (permanent); if it's ALREADY dead, DROP it and generate from
  // the storyboard grid (image 1) alone rather than failing the whole video on
  // a broken link. B2 / data: URLs pass through untouched.
  if (
    productImage &&
    !productImage.startsWith("data:") &&
    !productImage.includes("peninglab-content") &&
    !productImage.includes("peninglab-storage")
  ) {
    try {
      const hosted = await rehostToContent({
        url: productImage,
        userId: user.id,
        historyId: `sbvid-prodref-${historyId}`,
        type: "image",
        fallbackExt: "webp",
      });
      productImage = hosted && hosted.includes("peninglab-content") ? hosted : "";
    } catch {
      productImage = ""; // dead/expired link — drop image 2, keep image 1 only
    }
  }

  // Omni = flat per-video rate (rate_gemini, whatever the length); Muse 2 = live per-second rate × duration
  // (rate_muse2; settle re-reads the same live rate, so admin price changes apply).
  const cost = isMuse2
    ? Number(((await getMuse2Rate()) * duration).toFixed(4))
    : Number((await getGeminiRate("10")).toFixed(4));
  if (!(await hasEnoughCredits(user.id, cost))) {
    return NextResponse.json({ error: `Kredit tak cukup untuk video (perlu RM ${cost.toFixed(2)}). Top up dulu.` }, { status: 402 });
  }

  // FIXED role-split prefix + creative direction. Build the prompt for a GIVEN
  // creative line — the default line is used for the initial insert so we can
  // return instantly; the LLM-refined line is swapped in inside after() before
  // the cascade fires (so the slow orChat call never blocks the response).
  // Seedance drifts into Indonesian, so it gets the STRICT no-Indon rule (Malay
  // OR English, dynamic). Omni keeps its original forced-Malay line untouched.
  const tail = noPerson
    ? `PRODUCT ONLY — no human appears at any moment (no presenter, model, face, body, hands, fingers, silhouette or reflection of a person); show only the product, its texture, props and the setting, with the product moving on its own. Natural Bahasa Melayu off-screen voiceover narration (no Indonesian slang), ${captionRule}, vertical 9:16, about ${duration} seconds. No on-screen medical or whitening claims.`
    : `${muslimah ? "Malaysian Muslimah presenter. " + MUSLIMAH_VIDEO + " " : "Malaysian presenter, "}natural Bahasa Melayu voiceover (no Indonesian slang), ${captionRule}, vertical 9:16, about ${duration} seconds. No on-screen medical or whitening claims.`;
  const imageUrls = [storyboardUrl, productImage].filter(Boolean).slice(0, 2);

  // Storyboard blueprint (image 1) + separate product ref (image 2) — the same two-image flow for both models.
  // Muse 2 reads its references by tag (@Image1, @Image2), so it gets the tags, and the product line only when a
  // product photo is actually sent. Omni's wording is unchanged.
  const img1 = isMuse2 ? "@Image1" : "image 1";
  const img2 = isMuse2 ? "@Image2" : "image 2";
  const productLine = !isMuse2 || imageUrls.length > 1
    ? `Use ${img2} ONLY as the product identity reference (copy the exact label text, colour, shape and packaging; never redraw or invent the label — if it can't be shown sharply, angle the product away). `
    : "";
  const buildPrompt = (creative: string) =>
    `Use ${img1} as the storyboard blueprint ONLY — follow its panels and actions in order, but do NOT show or display the storyboard grid itself; open directly on live action at 0:00. ` +
    productLine +
    `${creative} ` + tail;

  const defaultCreative = noPerson
    ? `Create a ${main === "pc" ? "premium cinematic" : "natural UGC-style"} 15-second vertical product-only video in a Malaysian setting, with no people on screen.`
    : `Create a ${main === "pc" ? "premium cinematic" : "natural UGC-style"} 15-second vertical video for the product, Malaysian presenter and setting.`;
  const provisionalPrompt = buildPrompt(defaultCreative);

  const { data: hist } = await admin
    .from("history")
    .insert({
      user_id: user.id,
      project_id: (row as any).project_id ?? null,
      type: "video",
      tab: "original-video",
      status: "pending",
      prompt: provisionalPrompt,
      reference_url: imageUrls[0],
      duration,
      cost: 0,
      metadata: {
        feature: "original-video",
        from_storyboard: historyId,
        // Carry the storyboard's campaign position so the Original Video card
        // can show "🎬 N/M · <sub>".
        campaign: meta.campaign || false,
        campaign_index: meta.campaign_index || null,
        campaign_total: meta.campaign_total || null,
        // Model picked in the storyboard popup. model/modelChoice drive the cascade pool + rate lookup on
        // Resubmit and at settle — Muse 2 rows look exactly like the Original Video tab's (modelChoice "muse2").
        model: isMuse2 ? "muse2" : "google/gemini-omni",
        modelChoice: videoProvider,
        cinemaProvider: isMuse2 ? "muse2" : "p10", // both run on P10 (ToAPIs) through their own pools
        imageMode: "ingredient",
        resolution: "720p", // Omni 1.2 and Muse 2 on P10 are 720p only
        aspectRatio: "9:16",
        image_urls: imageUrls,
        sub,
        main,
        // Carried from the storyboard so Resubmit + settle keep the no-subtitle
        // choice (the prompt above already reflects it).
        no_subtitle: noSubtitle || null,
        no_person: noPerson || null,
        muslimah: muslimah || null,
        upload_status: "queued",
      },
    })
    .select("id, metadata")
    .single();
  if (!hist) return NextResponse.json({ error: "DB insert gagal" }, { status: 500 });

  after(async () => {
   try {
    // Dynamic creative-direction line (slow LLM call) — moved here so the
    // request returned instantly. Hard 20s cap (Promise.race) so a hung LLM
    // can NEVER stall the cascade — we just fall back to the provisional
    // prompt and fire immediately. Before this, a hanging orChat could eat the
    // whole function budget and leave the row stuck pending with no task_id.
    let creative = defaultCreative;
    try {
      const llm = await Promise.race([
        orChat({
          modelKey: "model_custom_idea",
          systemPrompt:
            `Write ONE vivid creative-direction sentence (max ~30 words) for a 15-second VERTICAL product video, matched to the given sub-style and product. ` +
            (noPerson
              ? `PRODUCT ONLY — no people, faces or hands; local Malaysian setting. Claim-safe (no medical/whitening words). Describe look, setting, props, lighting, camera motion, mood — NOT a shot list. Output ONLY the sentence.`
              : muslimah
                ? `Malaysian Muslimah talent who fully covers her aurat (hijab over the chest, loose long opaque outfit, only face and hands showing) + local setting. Claim-safe (no medical/whitening words). Describe look, talent, lighting, camera motion, mood — NOT a shot list. Output ONLY the sentence.`
                : `Malaysian talent + local setting. Claim-safe (no medical/whitening words). Describe look, talent, lighting, camera motion, mood — NOT a shot list. Output ONLY the sentence.`),
          userPrompt: `Sub-style: ${sub} (${mainLabelOf(main)}). Product: ${productName || "(unnamed)"} — ${productDetail || "(no detail)"}.`,
          temperature: 0.9,
          maxTokens: 120,
        }),
        new Promise<{ ok: false; content?: string }>((resolve) => setTimeout(() => resolve({ ok: false, content: undefined }), 20_000)),
      ]);
      if (llm.ok && llm.content && llm.content.trim().length > 15) creative = llm.content.trim().replace(/^["']|["']$/g, "");
    } catch {
      /* keep the default creative line */
    }

    const asset = isMuse2 ? "muse2" : "gemini";
    const primaryModel = isMuse2 ? "muse2" : "google/gemini-omni";

    // Omni and Muse 2 use the SAME flow — both send [storyboard, product] as references (ingredient) with the
    // two-image prompt. Each runs through its own admin-configured cascade pool (gemini / muse2 slots).
    const refs = imageUrls;
    const prompt = buildPrompt(creative);
    const baseMeta = { ...(hist.metadata || {}), image_urls: refs };
    await admin.from("history").update({ prompt, metadata: baseMeta }).eq("id", hist.id);

    const r = await generateVideoWithCascade({
      primaryModel,
      userId: user.id,
      prompt,
      imageUrls: refs,
      imageMode: "ingredient",
      durationMode: String(duration),
      aspectRatio: "9:16",
      // Each provider draws from its own admin-configured pool, so a
      // storyboard video cascades/falls back exactly like the same model
      // fired from the Original Video tab.
      asset,
    });

    if (r.ok) {
      await admin
        .from("history")
        .update({
          task_id: r.taskId,
          cost,
          metadata: { ...baseMeta, provider: r.actualProvider, slot: r.actualSlot, ...(typeof (r as any).keyIndex === "number" ? { p6_key_index: (r as any).keyIndex } : {}), model: r.actualModel, fallback_used: r.fallbackUsed, tier_log: r.tierLog },
        })
        .eq("id", hist.id);
    } else {
      // Store the cascade's tier_log + provider on failure too, so the error
      // card shows WHICH provider rejected (not "failure before cascade
      // fired") and Resubmit/settle can route through the right pool — exactly
      // like the Original Video tab. Keeps model/modelChoice/image_urls intact
      // for the retry re-fire.
      await admin
        .from("history")
        .update({
          status: "failed",
          error_message: r.error,
          cost,
          metadata: { ...baseMeta, tier_log: r.tierLog },
        })
        .eq("id", hist.id);
    }
   } catch (e: any) {
      // Any unexpected throw in the background block would otherwise leave the
      // row stuck "pending" with a null task_id forever (poll-pending only
      // polls rows that HAVE a task_id). Mark it failed so the client sees it
      // and can Resubmit.
      await admin
        .from("history")
        .update({ status: "failed", error_message: `Background error: ${e?.message || String(e)}`.slice(0, 300) })
        .eq("id", hist.id)
        .then(() => {}, () => {});
    }
  });

  return NextResponse.json({ ok: true, history_id: hist.id, cost });
}
