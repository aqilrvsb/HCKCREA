import { NextResponse, after } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { p2CreateTask } from "@/lib/p2";
import { getP2Config } from "@/lib/settings";
import { generateImageWithCascade } from "@/lib/image-cascade";
import { generateVideoWithCascade } from "@/lib/video-cascade";
import { recoverFlaggedImage } from "@/lib/flagged-image";
import { reserveCredit, refundReserved, reasonForRow } from "@/lib/deduct";
import { runMergeJob, loadMergeSources, inheritedFrom } from "@/lib/merge-videos";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

// POST /api/history/retry { history_id }
//
// Re-fires the SAME row that previously failed. Updates status pending +
// new task_id in place — no new history row, no double-charge. Works for
// every generation tab (image / video / ugc / cinema / auto-content) by
// reading the original row's prompt + reference_url + metadata and picking
// the right Crun.ai model from app_settings.
//
// Auth model: user must own the row. We re-use whatever was stored on the
// row (prompt, reference_url, metadata.model, imageMode, duration) so the
// retry is byte-identical to the first attempt.
export async function POST(req: Request) {
  const sb = await createClient();
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const historyId = String(body?.history_id || "").trim();
  // Optional prompt override from the failed-card edit textarea. If
  // present (and non-empty), Resubmit uses this instead of the
  // original row.prompt — and persists it back to row.prompt so the
  // edit sticks for future retries / extends.
  const promptOverride = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  // Optional forced provider slot from the History → Original Video "pick
  // provider" dropdown. Whitelisted to the 4 user-selectable slots so a
  // caller can't force an arbitrary/invalid slot. When set, the cascade
  // uses THIS slot for the resubmit fire (then normal cascade on failure).
  const FORCEABLE_SLOTS = ["p2-a", "p2-b", "p6-a", "p6-b", "p7", "p10"] as const;
  const rawForceSlot = String(body?.force_slot || "").trim().toLowerCase();
  const forceSlot = (FORCEABLE_SLOTS as readonly string[]).includes(rawForceSlot)
    ? (rawForceSlot as (typeof FORCEABLE_SLOTS)[number])
    : undefined;
  if (!historyId) {
    return NextResponse.json({ error: "history_id required" }, { status: 400 });
  }

  const admin = createAdminClient();
  const { data: row, error: selErr } = await admin
    .from("history")
    .select(
      "id, user_id, type, tab, status, task_id, prompt, reference_url, duration, cost, metadata, error_message"
    )
    .eq("id", historyId)
    .maybeSingle();

  if (selErr || !row) {
    return NextResponse.json({ error: "History row not found" }, { status: 404 });
  }
  // Owner can retry their own rows. Admins can retry anyone's row (used
  // by /admin/errors). When an admin retries, the cascade still runs
  // under row.user_id so cost / rate-limit / metadata stay attributed
  // to the original owner — admin acting on behalf, not impersonating.
  let actingUserId = user.id;
  if (row.user_id !== user.id) {
    const { data: me } = await sb
      .from("profiles")
      .select("is_admin")
      .eq("id", user.id)
      .maybeSingle();
    if (!me?.is_admin) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    actingUserId = row.user_id;
  }
  if (!row.prompt) {
    return NextResponse.json(
      { error: "Original prompt missing — cannot retry" },
      { status: 400 }
    );
  }

  // CREDIT LOCK — enforced at FIRE time (reserve-at-fire), not here. The
  // reserve happens just before the cascade call below (after the auto-ugc
  // early return) so it atomically HOLDS the row's cost the instant it fires.
  // That's what stops a bulk "Resubmit all" of 70 rows — each an independent
  // HTTP call to this route — from all reading the same balance and overspending
  // it: the first ~N reserve successfully, the rest get blocked. See below.

  // Effective prompt for this retry. promptOverride wins if provided.
  const effectivePrompt = promptOverride || row.prompt;
  if (promptOverride) {
    // Persist the edit on the row so future polls / extends see the
    // updated text and admin tooling shows what was actually sent.
    await admin
      .from("history")
      .update({ prompt: effectivePrompt })
      .eq("id", historyId);
  }

  // Allow retry on FAILED rows and STUCK PENDING rows. Pending is permitted
  // because the auto-resubmit cron (every 8 min) often claims a failed row
  // (failed→pending) between the admin page loading it and the client clicking
  // Resubmit — the old guard rejected those with "only failed rows", so the
  // button looked broken on exactly the errors the user wanted to retry
  // (503 "no available channel", insufficient credits, etc.).
  //
  // Safe from double-charge: settle only ever processes a row's CURRENT
  // task_id. The atomic claim below nulls task_id and the fire sets a new one,
  // so any old in-flight task is orphaned — it can never settle/deduct against
  // this row again. Only genuinely finished rows are off-limits.
  if (row.status === "done" || row.status === "succeeded") {
    return NextResponse.json(
      { error: `Row is "${row.status}" — already finished, nothing to retry` },
      { status: 400 }
    );
  }

  // MANUAL Resubmit approves EVERY failed row — no error-type gate.
  // Per user direction 2026-07-04: the manual button should re-fire any
  // failed row regardless of the original error (client's explicit
  // choice). The isInternalError gate is intentionally NOT applied here.
  // (Auto paths — event-driven settle + auto-resubmit cron — still keep
  // the isInternalError gate; only this manual button is unrestricted.)

  // ATOMIC CLAIM: (re)set status → pending + NULL the task_id BEFORE firing.
  // Gated on the row still holding the task_id we just read, so two concurrent
  // claims can't both win — the first nulls it, the second's `.eq(task_id)`
  // matches 0 rows and aborts. Nulling task_id also orphans any old in-flight
  // task so its later settle can't deduct against this row (see note above).
  // Rows with a null task_id (never fired — e.g. insufficient credits before
  // create) are matched via the is-null branch.
  const priorTaskId = row.task_id || null;
  let claimQ = admin
    .from("history")
    .update({ status: "pending", error_message: null, task_id: null })
    .eq("id", historyId)
    .in("status", ["failed", "pending"]);
  claimQ = priorTaskId ? claimQ.eq("task_id", priorTaskId) : claimQ.is("task_id", null);
  const { data: claimed, error: claimErr } = await claimQ.select("id");
  if (claimErr || !claimed || claimed.length === 0) {
    return NextResponse.json(
      { error: "Already resubmitting — please wait for the in-flight task to finish." },
      { status: 409 }
    );
  }

  const cfg = await getP2Config();
  const meta = (row.metadata || {}) as Record<string, any>;
  const refImage = row.reference_url || "";

  // A failed GOYANG row (Original Video → 🎐 Goyang) re-runs Goyang: Veo 3.1 Lite from its saved start frame, or the
  // start frame first if it never got one. Never the generic video cascade. Charged at settle only if it succeeds.
  if (meta.modelChoice === "goyang") {
    await admin
      .from("history")
      .update({ metadata: { ...meta, retry_count: 0, retried_at: new Date().toISOString(), last_retry_error: null } })
      .eq("id", row.id);
    const { runGoyang } = await import("@/lib/goyang");
    after(() => runGoyang(row.id));
    return NextResponse.json({ ok: true, history_id: row.id, task_id: null, goyang: true });
  }

  // A failed MERGE row ("Merge of N clips") re-runs the MERGE — never the AI video cascade. Sending its prompt to the
  // cascade made an unrelated Grok clip and charged for it (yasierboys, 2026-11-22). Free, like the first run.
  if (Array.isArray(meta.merged_from) && meta.merged_from.length >= 2) {
    const ids = meta.merged_from.map(String);
    const loaded = await loadMergeSources(admin, ids, row.user_id);
    if (!loaded.ok) {
      await admin.from("history").update({ status: "failed", error_message: loaded.error }).eq("id", row.id);
      return NextResponse.json({ error: loaded.error }, { status: loaded.status });
    }
    const inherited = inheritedFrom(loaded.ordered[0]);
    await admin
      .from("history")
      .update({
        metadata: {
          ...meta,
          merge_status: "queued",
          retried_at: new Date().toISOString(),
          retry_count: Number(meta.retry_count || 0) + 1,
        },
      })
      .eq("id", row.id);
    after(() =>
      runMergeJob(admin, {
        historyId: row.id,
        userId: row.user_id,
        tab: row.tab,
        ids,
        sourceUrls: loaded.ordered.map((s: any) => String(s.output_url)),
        inherited,
      })
    );
    return NextResponse.json({ ok: true, history_id: row.id, task_id: null, merge: true });
  }

  // Auto UGC rows that failed BEFORE their Banana start frame existed can't
  // retry through the video cascade (Grok i2v needs the frame). Hand them
  // back to the auto-ugc-recover cron: reset the phase + attempts so the
  // next tick regenerates the frame and fires Grok. Status is already
  // "pending" from the claim above, which is exactly the state the worker
  // scans for (pending + task_id null).
  // (No task_id check needed — if Grok had ever fired, reference_url would
  // carry the start frame; a frameless failed row by definition never fired.)
  if (row.tab === "auto-ugc" && !refImage) {
    await admin
      .from("history")
      .update({
        task_id: null,
        metadata: { ...meta, ugc_phase: "startframe_pending", startframe_attempts: 0 },
      })
      .eq("id", historyId);
    return NextResponse.json({
      ok: true,
      mode: "auto-ugc-recover",
      message: "Dihantar ke auto-recover — frame akan dijana semula dan Grok akan fire dalam beberapa minit.",
    });
  }
  // Prefer the full image_urls array stamped at original-fire time so
  // Resubmit re-fires with ALL attachments (up to 3). Falls back to
  // [reference_url] for legacy rows that didn't stamp the full array.
  let allImageUrls: string[] = Array.isArray(meta.image_urls) && meta.image_urls.length > 0
    ? meta.image_urls.filter((u: any) => typeof u === "string" && u.trim())
    : (refImage ? [refImage] : []);
  // ADMIN OVERRIDE — /admin/errors lets the admin delete a bad attachment
  // (e.g. a content-policy-blocked product photo) and resubmit with the
  // reduced set. When body.image_urls is present, it REPLACES the stored
  // list (must be a subset of the originals) and is persisted to
  // meta.image_urls so the change sticks for future retries/polls.
  if (Array.isArray(body?.image_urls)) {
    const orig = new Set(allImageUrls);
    const override = body.image_urls.filter((u: any) => typeof u === "string" && orig.has(u));
    allImageUrls = override;
    meta.image_urls = override;
    await admin.from("history").update({ metadata: { ...meta } }).eq("id", historyId);
  }
  // Content-policy recovery: if this row failed because APIPod blocked a
  // specific reference image ("image reference N blocked: previously flagged
  // by content policy"), drop THAT image and resubmit without it. The block
  // is per-image and permanent (md5-flagged upstream), so slot rotation can't
  // recover — the only fix is to leave it out. meta.image_urls is updated so
  // the reduced set persists through the metadata writes below (both spread
  // ...meta) and future resubmits don't re-add the flagged image.
  const flagged = await recoverFlaggedImage({
    errMsg: row.error_message,
    imageUrls: allImageUrls,
    meta,
    userId: row.user_id,
    historyId: row.id,
  });
  if (flagged) {
    allImageUrls = flagged.urls;
    console.log(
      `[retry] row ${row.id}: ${flagged.action} flagged image reference ${flagged.index + 1} before resubmit → ${flagged.detail}`
    );
  }
  // GeminiOmni Video Reference — re-fire with the SAME source video so a
  // failed video-ref row RESUBMITS with the full context (video + every
  // product/avatar image), not as a plain image/text gen. Stamped at
  // original-fire time as metadata.videoRef.
  const refVideoUrl = String(meta.videoRef || "").trim();
  const aspectRatio = String(meta.aspectRatio || meta.aspect_ratio || "9:16");
  // Preserve the ORIGINAL duration on resubmit/fallback. Veo = 8 or 16;
  // Grok Imagine = 1-15s; Sora 2 = 8 or 12. The old `=== 16 ? "16" : "8"`
  // collapsed everything else to 8, silently downgrading a 15s Grok job
  // (or 12s Sora job) to 8s on retry. row.duration is stamped at original
  // fire time for every provider, so just carry it through.
  const durationMode: string = String(row.duration || 8);
  const imageMode: "frame" | "ingredient" | "text" =
    meta.imageMode === "frame" || meta.imageMode === "ingredient"
      ? meta.imageMode
      : refImage
        ? "ingredient"
        : "text";

  // Pick the right Crun.ai model based on the tab the row originally ran
  // through. metadata.model wins if it's been recorded (auto-content rows
  // record the resolved model so retry is exact-faithful even if admin
  // rotated the model since the original fire).
  let model = String(meta.model || "");
  if (!model) {
    if (row.tab === "image" || row.type === "image") {
      const imgModel =
        meta.image_model ||
        meta.model_override ||
        cfg.imageDefault ||
        "google/nano-banana-pro";
      model = String(imgModel);
    } else if (row.tab === "cinema" || row.tab === "original-video") {
      // Cinema + Original Video can be Veo, Grok, Sora 2, or GeminiOmni
      // — disambiguate via the row's modelChoice tag stamped at insert
      // time. Falls back to Grok for legacy rows that pre-date the
      // modelChoice metadata.
      if (meta.modelChoice === "veo") {
        model = refImage ? cfg.videoR2V : cfg.videoT2V;
      } else if (meta.modelChoice === "sora2") {
        // p6.ts apipodVideoModel maps "sora2" → "sora-2-vip" regardless
        // of refs (sora-2-vip is a single endpoint).
        model = "sora2";
      } else if (meta.modelChoice === "gemini-flash") {
        // Gemini Omni Flash 1.1 — bare id; p6.ts resolves -t2v/-i2v/-r2v.
        model = "gemini-omni-flash-1.1";
      } else if (meta.modelChoice === "gemini") {
        // GeminiOmni — single Crun model id; p2.ts builds the body
        // shape (img_urls + duration + 1080p) based on imageMode.
        model = "google/gemini-omni";
      } else if (meta.modelChoice === "seedance") {
        // Seedance — bare "seedance" keyword; p10 maps it to Seedance 2.5 Flash.
        model = "seedance";
      } else if (meta.modelChoice === "happywan") {
        model = "happywan";
      } else if (meta.modelChoice === "muse2") {
        model = "muse2";
      } else {
        model = refImage ? cfg.grokI2V : cfg.grokT2V;
      }
    } else {
      // video / ugc / auto-content / clone
      model = refImage ? cfg.videoR2V : cfg.videoT2V;
    }
  }

  // Route through the appropriate cascade:
  //   • image / fairytale-scene → image cascade (p2 ↔ p4 bidirectional)
  //   • seedance                → seedance cascade pool (own main/fallback,
  //                               split out of `cinema` 2026-07-15). Was a
  //                               hardcoded single p1 call, so Resubmit could
  //                               only ever land on p1 and never used the
  //                               admin-configured fallback slots.
  //   • else (video tabs)       → per-asset video cascade
  const isImageRow =
    row.tab === "image" || row.type === "image" || row.type === "fairytale-scene";

  // ---- RESERVE-AT-FIRE (the credit lock) -------------------------------
  // Atomically HOLD the row's cost right now, before firing the cascade. If
  // the client can't afford it, the reserve returns false → revert the row to
  // failed (the atomic claim above flipped it to pending) and stop. Because
  // the hold is a no-overdraw DB update, a batch of independent resubmit calls
  // can never collectively fire more than the balance covers — once it runs
  // out, further reserves fail. The held amount is stamped as
  // metadata.credit_reserved and carried across retry attempts; settle skips
  // its deduct on success (the reserve IS the charge) and refunds on terminal
  // failure. Reserve ONCE — if a prior retry cycle already holds it, reuse it.
  const estCost = Number(row.cost || 0);
  const priorReserved = Number(meta.credit_reserved || 0);
  let reservedThisCall = 0;
  if (priorReserved <= 0 && estCost > 0) {
    const rsn = reasonForRow(row);
    const reserved = await reserveCredit(row.user_id, rsn, estCost, row.id);
    if (!reserved) {
      await admin
        .from("history")
        .update({
          status: "failed",
          error_message: "Baki kredit tak cukup untuk jana semula video ni. Top up untuk sambung.",
          metadata: { ...meta, blocked_insufficient_credit: true, blocked_credit_at: new Date().toISOString() },
        })
        .eq("id", row.id);
      return NextResponse.json(
        { error: "Baki kredit client tak cukup untuk jana semula video ni." },
        { status: 402 }
      );
    }
    reservedThisCall = estCost;
  }
  // The amount now held against this row (whether reserved just now or carried
  // from a prior cycle). Stamped on the row so settle can resolve it.
  const heldReserve = reservedThisCall || priorReserved;

  let newTaskId: string | null = null;
  let newProvider: "p1" | "p2" | "p3" | "p4" | "p5" | "p6" | "p7" | "p10" = "p2";
  let newSlot: string | undefined = undefined;
  let newKeyIndex: number | undefined = undefined;
  let newModel: string = model;
  let fallbackUsed = false;
  let tierLog: any = undefined;
  let retryError: string | null = null;

  if (isImageRow) {
    const primaryProvider: "p2" | "p3" | "p4" =
      meta.primary_provider === "p4" || meta.provider === "p4"
        ? "p4"
        : meta.primary_provider === "p3" || meta.provider === "p3"
          ? "p3"
          : "p2";
    // Resubmit: rotate to a different slot than the last one. Read
    // the prior slot from metadata.slot (preferred) or tier_log[0].tier
    // (legacy rows).
    let imgSkipSlot: any = meta.slot;
    if (!imgSkipSlot) {
      const priorImgLog: any[] = Array.isArray(meta.tier_log) ? meta.tier_log : [];
      const lastImg = priorImgLog[priorImgLog.length - 1];
      const parts = String(lastImg?.tier || "").split(":");
      if (parts.length >= 2) imgSkipSlot = parts[1];
    }
    const r = await generateImageWithCascade({
      primaryProvider,
      primaryModel: model.replace(/^google\//, "").replace(/^openai\//, ""),
      primaryModelP2: model,
      prompt: effectivePrompt,
      aspectRatio,
      imageUrls: allImageUrls.length > 0 ? allImageUrls : undefined,
      skipSlot: imgSkipSlot,
      retry: true,
    });
    if (r.ok) {
      newTaskId = r.taskId;
      newProvider = r.actualProvider;
      newSlot = r.actualSlot;
      newKeyIndex = (r as any).keyIndex;
      newModel = r.actualModel;
      fallbackUsed = r.fallbackUsed;
      tierLog = r.tierLog;
    } else {
      retryError = r.error;
      tierLog = r.tierLog;
    }
  } else {
    // Single-shot video cascade — retry rotates to a different slot.
    // skipSlot tells the cascade to AVOID the slot from the prior
    // attempt (whether it failed at create or during polling). The
    // cascade picks the next valid slot in rotation.
    const priorLog: Array<{ tier?: string; ok?: boolean }> = Array.isArray(
      meta.tier_log
    )
      ? meta.tier_log
      : [];
    let skipSlot: any = undefined;
    const lastEntry = priorLog[priorLog.length - 1];
    if (lastEntry) {
      const parts = String(lastEntry.tier || "").split(":");
      if (parts.length >= 2) skipSlot = parts[1];
    }
    // Fall back to metadata.slot if tier_log is empty (legacy rows).
    if (!skipSlot && meta.slot) skipSlot = meta.slot;
    if (skipSlot) {
      console.warn(
        `[retry] row ${row.id}: avoiding slot ${skipSlot} — cascade will rotate to a different slot`
      );
    }

    // Asset detection — match the cascade pool the row originally
    // fired through so the fallback round-robin uses the same family:
    //   • Sora 2 rows  → tab='sora2' OR modelChoice='sora2' → sora2 cascade
    //   • Seedance rows → tab='seedance' OR modelChoice/model 'seedance' →
    //                     dedicated seedance cascade pool
    //   • Grok rows     → tab='cinema' or 'original-video' or 'grok' +
    //                     modelChoice='grok' (or model has 'grok') → grok cascade
    //   • Everything else (UGC, Auto, Veo viral, clone) → video cascade
    let asset: "video" | "grok" | "cinema" | "sora2" | "gemini" | "gemini-flash" | "seedance" | "happywan" | "muse2" = "video";
    if (row.tab === "sora2") asset = "sora2";
    else if (meta.modelChoice === "sora2" || /sora/i.test(model)) {
      asset = "sora2";
    }
    else if (meta.modelChoice === "gemini-flash" || /gemini-omni-flash|gemini-flash/i.test(model)) {
      // Gemini Omni Flash 1.1 → its own APIPod pool. Checked BEFORE plain
      // gemini (the flash id also matches /gemini-omni/).
      asset = "gemini-flash";
    }
    else if (meta.modelChoice === "gemini" || /gemini-omni/i.test(model)) {
      // GeminiOmni rows route through the dedicated gemini cascade pool
      // so resubmits walk the same provider family (Crun) the original
      // fire used — not the generic video pool which may route p6/p5.
      asset = "gemini";
    }
    else if (meta.modelChoice === "happywan" || /happywan/i.test(model)) asset = "happywan";
    else if (meta.modelChoice === "muse2" || /muse-video-2/i.test(model)) asset = "muse2";
    else if (row.tab === "seedance") asset = "seedance";
    else if (meta.modelChoice === "seedance" || /seedance/i.test(model)) {
      // Original Video tab Seedance rows have tab='original-video', not
      // tab='seedance', so they'd fall through to the default 'video'
      // pool without this branch. Both land on the dedicated seedance pool
      // (split out of `cinema` 2026-07-15).
      asset = "seedance";
    }
    else if (meta.modelChoice === "grok" || /grok/i.test(model)) {
      // Grok Imagine rows route through the dedicated grok cascade pool
      // (p6-a/b/c). modelChoice/model is the authoritative signal — match
      // REGARDLESS of tab. Dialog UGC grok rows are tab="video" (see
      // /api/generate/video), so the old tab gate (cinema/original-video/grok
      // only) sent them to the Veo 'video' pool on resubmit → wrong params →
      // "attempt1: Missing Params or Type Error". Fixed 2026-06-19.
      asset = "grok";
    }

    const r = await generateVideoWithCascade({
      primaryModel: model,
      userId: actingUserId,
      prompt: effectivePrompt,
      imageUrls: allImageUrls,
      // Video Reference: carry the source video so resubmit re-runs the
      // video→video with the same reference (+ all attachments).
      refVideoUrl: refVideoUrl || undefined,
      durationMode,
      aspectRatio,
      imageMode,
      skipSlot,
      retry: true,
      // Admin Resubmit (single + bulk both flow through this route) →
      // start at the FIRST configured fallback slot, not wherever the
      // round-robin counter is. Per user direction. Event-driven retry
      // in settle.ts keeps the normal round-robin so retries naturally
      // spread across slots. Ignored when forceSlot is set (the user
      // picked an exact provider).
      forceFirstFallback: true,
      // User-picked provider (History → Original Video). Overrides all
      // slot selection for this fire.
      forceSlot,
      asset,
    });
    if (r.ok) {
      newTaskId = r.taskId;
      newProvider = r.actualProvider;
      newSlot = r.actualSlot;
      newKeyIndex = (r as any).keyIndex;
      newModel = r.actualModel;
      fallbackUsed = r.fallbackUsed;
      tierLog = r.tierLog;
    } else {
      retryError = r.error;
      tierLog = r.tierLog;
    }
  }

  if (!newTaskId) {
    // All cascade tiers failed (or Grok create failed) — no task was created,
    // so no video will ever settle against this fire. Release the credit we
    // held (a reserve with no settle coming would otherwise be stranded) and
    // clear the flag so a later retry reserves fresh.
    if (heldReserve > 0) {
      await refundReserved(row.user_id, reasonForRow(row), heldReserve, row.id);
    }
    await admin
      .from("history")
      .update({
        status: "failed",
        error_message: retryError || "Retry failed",
        metadata: {
          ...meta,
          credit_reserved: undefined,
          last_retry_error: retryError || "Retry failed",
          last_retry_at: new Date().toISOString(),
          tier_log: tierLog,
        },
      })
      .eq("id", row.id);

    return NextResponse.json(
      { error: retryError || "Retry failed" },
      { status: 502 }
    );
  }

  // Flip the row back to pending with the new task_id so the existing
  // settle / poll path (webhook + cron) picks up the result on the SAME
  // card. Wipe error_message so the failure UI clears immediately.
  //
  // CRITICAL: reset auto_resubmit_count to 0 so the cron + event-driven
  // retry treat this as a FRESH attempt with a full fallback budget.
  // Per user direction: "when admin click resubmit, it starts from
  // first fallback cascade again". Without the reset, an admin click
  // on an already-exhausted row would die after 1 retry because the
  // count was already at the cap.
  await admin
    .from("history")
    .update({
      status: "pending",
      task_id: newTaskId,
      error_message: null,
      metadata: {
        ...meta,
        provider: newProvider,
        slot: newSlot,
        ...(typeof newKeyIndex === "number" ? { p6_key_index: newKeyIndex } : { p6_key_index: undefined }),
        model: newModel,
        fallback_used: fallbackUsed,
        tier_log: tierLog,
        // Carry the held reserve so settle skips its deduct (reserve IS the
        // charge) on success and refunds it on terminal failure.
        credit_reserved: heldReserve > 0 ? heldReserve : undefined,
        // A prior insufficient-credit block is now cleared (we successfully held).
        blocked_insufficient_credit: undefined,
        retried_at: new Date().toISOString(),
        retry_count: Number(meta.retry_count || 0) + 1,
        // Reset auto-resubmit counter so the row gets a fresh full
        // cascade walk on subsequent failures.
        auto_resubmit_count: 0,
        last_retry_error: null,
      },
    })
    .eq("id", row.id);

  return NextResponse.json({
    ok: true,
    history_id: row.id,
    task_id: newTaskId,
  });
}
