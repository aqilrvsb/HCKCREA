// Multi-provider AI chat completions helper. Reads provider + model
// from app_settings so admin can rotate without redeploy. Supports
// cascade fallback per model key — main, then walk every fallback in
// order, then fall through to model_auto's cascade.
//
//   model_X setting shape (v3, current):
//     { main: { provider, model }, fallbacks: [{ provider, model }, ...] }
//
//   Legacy shapes (still accepted for back-compat):
//     { main, fallback: { provider, model } }   v2 — single fallback object
//     { model: "..." }                          v1 — treated as openrouter main
//     { model: "...", provider: "..." }         v1 — that provider's main
//
// Providers:
//   • openrouter (https://openrouter.ai/api/v1)
//   • grsai     (https://grsaiapi.com or https://grsai.dakka.com.cn)
//   • dragon    (DragonAPI relay, https://newapi.dragon3api.com — key in app_settings.dragon_key)
//   • code28    (code28 relay, https://code28.ccwu.cc — key in app_settings.code28_key; Claude Kiro pool,
//                ~60% cheaper than DragonAPI on the same Sonnet 5.5 calls, measured 2026-11-20)
// All expose the OpenAI-compatible POST /v1/chat/completions endpoint.
// Add a new provider by extending Provider, asProvider() and providerCreds().

import { AsyncLocalStorage } from "node:async_hooks";
import { getSettings } from "@/lib/settings";
import { createAdminClient } from "@/lib/supabase/admin";

// Wall-clock deadline (epoch ms) for every orChat / orChatVision call made
// inside withDeadline(): each cascade attempt gets at most the time left and
// the cascade stops once it's gone — so a route with a hard platform limit
// (Vercel maxDuration) fails soft instead of being killed mid-request.
const deadlineStore = new AsyncLocalStorage<number>();
export function withDeadline<T>(at: number, fn: () => Promise<T>): Promise<T> {
  return deadlineStore.run(at, fn);
}
/** The active withDeadline() deadline (epoch ms), if any. */
export function currentDeadline(): number | undefined {
  return deadlineStore.getStore();
}
const MIN_ATTEMPT_MS = 4000;
const attemptBudget = (timeoutMs: number | undefined, end: number): number | undefined => {
  if (!Number.isFinite(end)) return timeoutMs;
  const left = end - Date.now();
  return timeoutMs ? Math.min(timeoutMs, left) : left;
};

export type Provider = "openrouter" | "grsai" | "dragon" | "code28" | "toapis";
/** A stored provider name → a known Provider (anything unknown = openrouter). */
export const asProvider = (p: unknown): Provider =>
  p === "grsai" || p === "dragon" || p === "code28" || p === "toapis" ? p : "openrouter";
/** Relays over a pool of upstream Claude accounts (Kiro): a stalled request is rescued by sending the same model again.
 *  ToAPIs is treated the same: its claude-sonnet-5-5 thinks by default and, on a long prompt, often spends all of
 *  max_tokens thinking and answers EMPTY (2026-12-03: whichever backend a call lands on decides — "none", "low",
 *  thinking disabled all hit-and-miss, "low" + temperature → 400). The fix is the short leash (TOAPIS_LEASH_MS). */
const POOLED_PROVIDERS = new Set<Provider>(["dragon", "code28", "toapis"]);
const TOAPIS_LEASH_MS = 15_000;
/** Per-attempt cap on a pooled relay when the caller gives none (8k tokens of Sonnet 5.5 finish well inside it). */
const POOLED_DEFAULT_TIMEOUT_MS = 150_000;

// Feature tag for chat_usage rows. Currently only the Custom Idea
// cascade gets logged — add more buckets here as the admin Usage Chat
// tab grows. Tag is stamped at the call site so the admin UI can
// filter by which surface triggered the call.
export type ChatUsageFeature =
  | "ugc_custom_idea"
  | "auto_with_idea"
  | "auto_only"
  // CLIPPER: the caption polish (keywords / zooms / headlines) and the client's overlay instructions
  | "clipper_polish"
  | "clipper_overlay"
  // CLIPPER "Suara sahaja": the stock searches for the pictures over the voice
  | "clipper_cover"
  // CLIPPER: the director picking clips from a long video, and its two judges
  | "clipper_director"
  // Motion / CLIPPER-style: the director's edit plan (the call whose failure fails a client's video)
  | "motion_director";

type CascadeAttempt = {
  provider: Provider;
  model: string;
  ok: boolean;
  error?: string;
  ms: number;
};

// Fire-and-forget chat_usage insert. Runs on the next tick so the
// caller's response isn't blocked on the DB write. Swallows any error
// so a logging failure can never break a Custom Idea generation.
function logChatUsage(opts: {
  feature: ChatUsageFeature;
  modelKey: string;
  userId?: string | null;
  cascadeTrace: CascadeAttempt[];
  succeeded: boolean;
  promptSnippet?: string;
}) {
  setTimeout(() => {
    void (async () => {
      try {
        const admin = createAdminClient();
        const last = opts.cascadeTrace[opts.cascadeTrace.length - 1];
        const totalLatency = opts.cascadeTrace.reduce((a, x) => a + (x.ms || 0), 0);
        await admin.from("chat_usage").insert({
          user_id: opts.userId || null,
          feature: opts.feature,
          model_key: opts.modelKey,
          cascade_trace: opts.cascadeTrace,
          final_provider: opts.succeeded ? last?.provider : null,
          final_model: opts.succeeded ? last?.model : null,
          succeeded: opts.succeeded,
          total_attempts: opts.cascadeTrace.length,
          total_latency_ms: totalLatency,
          prompt_snippet: opts.promptSnippet?.slice(0, 200) || null,
        });
      } catch {
        // Best-effort logging only — never throw out of the cascade.
      }
    })();
  }, 0);
}

export type ProviderSlot = {
  provider: Provider;
  model: string;
  /** Which of the provider's keys to use (code28 has several — one per account-pool group). Default 0. */
  keyIndex?: number;
};

/** code28 keys in fallback order. Each key is set to a different code28 group (a separate Kiro account pool: 80 ms /
 *  90 ms / 95 ms "lapse" pools, then the pricier "claude special offer" group), so when one pool has no free account
 *  ("当前号池渠道暂时无可用资源", "No available accounts" — 2026-11-28..30) the next key's pool usually does.
 *  app_settings.code28_key = { key, keys?: string[] }; `key` alone still works. */
export function code28Keys(cache: Record<string, any>): string[] {
  const v = cache.code28_key || {};
  const list = (Array.isArray(v.keys) ? v.keys : []).map((k: any) => String(k || "").trim()).filter(Boolean);
  if (list.length) return list;
  const one = String(v.key || "").trim();
  return one ? [one] : [];
}

// A code28 pool that answered "no free account" is skipped for a while. code28 does not refuse fast: it retries
// inside for up to ~30 s before answering 500 "当前号池渠道暂时无可用资源", so on 2026-11-30 (20:34–20:37 MYT) every
// Motion call spent ~1.5 min on the three empty Kiro pools before reaching the one that worked, and the video ran out
// of time. A pool that fails like that goes to the back of the line for POOL_COOLDOWN_MS; a success puts it back.
// In-memory per server instance (one Motion job's calls share the instance) — good enough, no DB round trip.
const POOL_COOLDOWN_MS = 5 * 60_000;
// …and a pool that STALLS (no answer until the attempt's own timeout — 2026-12-03: aia hung 45–90 s on every call, so
// each CLIPPER call, picture check and wording call waited for the hedge, and one layout switch took ~3 min) is just as
// empty: it goes to the back too. (A hedge's cancelled loser is never recorded, so only a real timeout counts.)
const POOL_EMPTY = /无可用资源|no available (accounts|channel)|号池|请重试|status_code=50[023]|\b50[023]\b|aborted due to timeout/i;
const code28Cooling = new Map<number, number>(); // keyIndex → until (epoch ms), this instance
// Shared across Vercel instances through app_settings rows `code28_cooldown_<i>` = { until }: every Motion step can
// land on a fresh instance, and the in-memory note alone let each one walk the empty pools again (2026-11-30 20:41–
// 20:48 MYT: ~225 "无可用资源" on aia/aia2/aia3, two re-run videos still timed out). Read through getSettings (60 s TTL).
const MAX_CODE28_KEYS = 8;
export const CODE28_COOLDOWN_KEYS = [...Array(MAX_CODE28_KEYS).keys()].map((i) => `code28_cooldown_${i}`);
function writeCooldown(i: number, until: number): void {
  void (async () => {
    try {
      await createAdminClient()
        .from("app_settings")
        .upsert({ key: `code28_cooldown_${i}`, value: { until }, updated_at: new Date().toISOString() }, { onConflict: "key" });
    } catch { /* best effort — the in-memory note still works on this instance */ }
  })();
}
export function noteCode28Result(keyIndex: number | undefined, ok: boolean, error?: string): void {
  const i = keyIndex ?? 0;
  const wasCooling = (code28Cooling.get(i) ?? 0) > Date.now();
  if (ok) {
    if (code28Cooling.has(i)) {
      code28Cooling.delete(i);
      writeCooldown(i, 0); // the pool answers again → back to its cheapest-first place everywhere
    }
  } else if (error && POOL_EMPTY.test(error)) {
    const until = Date.now() + POOL_COOLDOWN_MS;
    code28Cooling.set(i, until);
    if (!wasCooling) writeCooldown(i, until); // one write per pool per cooldown window on this instance
  }
}
const code28Cool = (i: number, cache?: Record<string, any>) =>
  Math.max(code28Cooling.get(i) ?? 0, Number(cache?.[`code28_cooldown_${i}`]?.until) || 0) > Date.now();

/** The chain exactly as configured — owner's rule 2026-12-03: code28 (aia) → ToAPIs → DragonAPI for Motion, CLIPPER and
 *  every other AI feature (the others keep their Gemini backups after DragonAPI).
 *  A code28 slot uses the key it names (keyIndex; none = key 0, the cheapest "aia"); no extra keys are added. A code28
 *  pool that just said "no free account" (cooldown, shared across servers) moves to the END of the chain instead of
 *  being tried first, so a video doesn't lose ~30 s per call on an empty pool; it is still tried last, never dropped.
 *  The same model+key twice in one chain (e.g. code28 again in model_auto) is kept once. */
export function expandKeyedSlots(slots: ProviderSlot[], cache: Record<string, any>): ProviderSlot[] {
  const seen = new Set<string>();
  const healthy: ProviderSlot[] = [];
  const cooling: ProviderSlot[] = [];
  for (const slot of slots) {
    if (slot.provider !== "code28") {
      healthy.push(slot);
      continue;
    }
    const i = slot.keyIndex ?? 0;
    const id = `${slot.model}#${i}`;
    if (seen.has(id)) continue;
    seen.add(id);
    (code28Cool(i, cache) ? cooling : healthy).push({ ...slot, keyIndex: i });
  }
  return [...healthy, ...cooling];
}

type ModelSettingValue = {
  // Current shape (v3) — variadic fallbacks array
  main?: ProviderSlot;
  fallbacks?: ProviderSlot[];
  // Older shape (v2) — single fallback object
  fallback?: ProviderSlot;
  // Oldest shape (v1) — bare model string
  model?: string;
  provider?: Provider;
};

export type ParsedModel = {
  main: ProviderSlot;
  fallbacks: ProviderSlot[];
};

// Normalise any historical model_X setting shape into { main, fallbacks[] }.
// Returns null when nothing usable is set so the caller can fall back
// to the next layer in the resolution chain (e.g. model_auto).
//
// Schema evolution:
//   v1 (oldest): { model: "...", provider?: "..." }
//   v2:          { main: {...}, fallback?: {...} }            (single fallback)
//   v3 (now):    { main: {...}, fallbacks: [{...}, {...}, ...] } (variadic)
// All three are accepted on read. Saves write the current schema (v3).
export function parseModelSetting(raw: any): ParsedModel | null {
  if (!raw) return null;
  const v = raw as ModelSettingValue;
  // keyIndex (optional) = which of the provider's keys this slot uses — code28 has one key per account pool, and a
  // chain can name them, e.g. code28 #0 (aia) → DragonAPI → code28 #3 (aia special) → ToAPIs.
  const keyOf = (s: any) => (Number.isInteger(s?.keyIndex) && s.keyIndex >= 0 ? { keyIndex: s.keyIndex as number } : {});
  const toSlot = (s: any): ProviderSlot | null =>
    s && s.model
      ? {
          provider: asProvider(s.provider),
          model: String(s.model),
          ...keyOf(s),
        }
      : null;

  // v3 / v2: main present
  if (v.main && v.main.model) {
    const main: ProviderSlot = {
      provider: asProvider(v.main.provider),
      model: String(v.main.model),
      ...keyOf(v.main),
    };
    const fallbacks: ProviderSlot[] = [];
    if (Array.isArray(v.fallbacks)) {
      for (const f of v.fallbacks) {
        const s = toSlot(f);
        if (s) fallbacks.push(s);
      }
    }
    // v2 single fallback — keep it when v.fallbacks array is absent
    const legacyFb = toSlot(v.fallback);
    if (legacyFb && fallbacks.length === 0) fallbacks.push(legacyFb);
    return { main, fallbacks };
  }

  // v1 legacy bare model
  if (v.model) {
    return {
      main: {
        provider: asProvider(v.provider),
        model: String(v.model),
      },
      fallbacks: [],
    };
  }
  return null;
}

// Fire a single provider call. Same OpenAI-compatible body across
// providers — only base URL + auth header changes. Returns { ok,
// content, error } so the cascade can decide whether to fall through.
async function callProvider(opts: {
  provider: Provider;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  // Vision-mode: when passed, replaces the user message with a
  // multimodal content array (text + image_url parts). Both providers
  // use OpenAI's image_url content-block shape.
  images?: string[];
  textPrompt?: string;
  base: string;
  key: string;
  /** Abort this one attempt after N ms so the cascade can move on (opt-in). */
  timeoutMs?: number;
  /** External abort (a hedged cascade cancels the losers). */
  signal?: AbortSignal;
  /** SSE streaming (opt-in). Long generations through Grsai's gateway get a
   *  502 after ~60 s when not streamed; streaming keeps the connection alive. */
  stream?: boolean;
}): Promise<{ ok: boolean; content?: string; finishReason?: string; error?: string }> {
  if (!opts.base || !opts.key || !opts.model) {
    return { ok: false, error: `${opts.provider} not configured` };
  }
  const messages: any[] = [{ role: "system", content: opts.systemPrompt }];
  if (opts.images && opts.images.length > 0) {
    const content: any[] = [{ type: "text", text: opts.textPrompt ?? opts.userPrompt }];
    for (const img of opts.images) {
      if (img) content.push({ type: "image_url", image_url: { url: img } });
    }
    messages.push({ role: "user", content });
  } else {
    messages.push({ role: "user", content: opts.userPrompt });
  }

  const signals = [opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : null, opts.signal ?? null]
    .filter((x): x is AbortSignal => !!x);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  let res: Response;
  try {
    res = await fetch(`${opts.base}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: opts.model,
        messages,
        temperature: opts.temperature ?? 0.8,
        max_tokens: opts.maxTokens ?? 4000,
        stream: !!opts.stream,
        // DragonAPI's Claude started "thinking out loud" on long prompts (2026-11-14): a 20-s video's director plan
        // ran 19–56k tokens of reasoning, hit the 150-s cut, and 5 Motion videos failed. reasoning_effort "none"
        // turns it off (measured: the same plans in 17–35 s, normal size; `thinking: disabled` does NOT work there).
        // code28 is the same kind of Kiro relay — same switch (verified 2026-11-20: reasoning_tokens 0).
        ...(POOLED_PROVIDERS.has(opts.provider) ? { reasoning_effort: "none" } : {}),
      }),
      ...(signal ? { signal } : {}),
    });
  } catch (e: any) {
    return { ok: false, error: `${opts.provider} network error: ${e?.message || "fetch failed"}` };
  }
  const text = await res.text().catch(() => "");
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  // Streamed reply: rebuild one completion from the SSE "data:" deltas.
  if (!json && opts.stream && res.ok && text.includes("data:")) {
    let content = "";
    let finish: string | undefined;
    let errMsg = "";
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const data = t.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        if (j?.error?.message) errMsg = String(j.error.message);
        content += j?.choices?.[0]?.delta?.content ?? j?.choices?.[0]?.message?.content ?? "";
        finish = j?.choices?.[0]?.finish_reason ?? finish;
      } catch { /* keep-alive / partial line */ }
    }
    if (errMsg && !content) return { ok: false, error: errMsg };
    if (!content) return { ok: false, error: `${opts.provider} empty stream (finish_reason=${finish || "unknown"})` };
    return { ok: true, content, finishReason: finish };
  }
  if (!res.ok || !json) {
    return { ok: false, error: json?.error?.message || `${opts.provider} HTTP ${res.status}` };
  }
  // OpenRouter (and Grsai) sometimes return HTTP 200 with an error
  // object in the body when an upstream provider fails mid-stream.
  if (json?.error?.message || json?.error?.code) {
    return {
      ok: false,
      error: String(json.error.message || `${opts.provider} provider error code ${json.error.code}`),
    };
  }
  const c = json?.choices?.[0]?.message?.content || "";
  if (!c) {
    return {
      ok: false,
      error: `${opts.provider} empty completion (finish_reason=${json?.choices?.[0]?.finish_reason || "unknown"})`,
    };
  }
  return { ok: true, content: c, finishReason: json?.choices?.[0]?.finish_reason };
}

// Look up the {base, key} pair for a given provider. Returns empty
// strings when the provider isn't configured so callProvider's gate
// can surface a clean "not configured" error.
export async function providerCreds(
  provider: Provider,
  cache: Record<string, any>,
  keyIndex = 0
): Promise<{ base: string; key: string }> {
  if (provider === "openrouter") {
    return {
      base: String(cache.or_base?.url || ""),
      key: String(cache.or_key?.key || ""),
    };
  }
  if (provider === "grsai") {
    // Reuse the existing p4_key — p4 is already the Grsai image-gen
    // client (see lib/p4.ts) so admin doesn't need to manage two keys
    // for the same provider. Base URL must include the /v1 prefix —
    // Grsai's chat endpoint is https://grsaiapi.com/v1/chat/completions
    // (verified via the Usage Chat log: requests without /v1 returned
    // HTTP 404 across every model so the cascade always fell through
    // to OpenRouter). The .cn mirror exists but our Vercel egress is
    // geofenced out of China so we'd never use it.
    return {
      base: "https://grsaiapi.com/v1",
      key: String(cache.p4_key?.key || ""),
    };
  }
  if (provider === "dragon") {
    // DragonAPI (new-api relay). Its claude-kiro channel prepends a hidden
    // ~5k-token system prompt of its own — keep a GRSAI fallback after it.
    return {
      base: "https://newapi.dragon3api.com/v1",
      key: String(cache.dragon_key?.key || ""),
    };
  }
  if (provider === "code28") {
    // code28 (new-api relay), key in group claude-kiro-超低价版(80缓) — Motion / CLIPPER's main since 2026-11-20,
    // with DragonAPI as the fallback slots. Its Kiro channel adds a ~600-token hidden system prompt (DragonAPI ~850).
    // Several keys (one per account-pool group) — keyIndex picks one; see code28Keys / expandKeyedSlots.
    const keys = code28Keys(cache);
    return {
      base: "https://code28.ccwu.cc/v1",
      key: keys[keyIndex] || keys[0] || "",
    };
  }
  if (provider === "toapis") {
    // ToAPIs (the P10 video provider) also serves Claude: claude-sonnet-5-5 (~7× code28 per call) and
    // claude-sonnet-5-5-official (Anthropic direct, ~20× code28, no account pool). Used as the LAST Sonnet fallback for
    // Motion / CLIPPER (owner 2026-11-30: clients tired of failures) — only reached when every code28 pool and
    // DragonAPI fail. Same key as video (app_settings.toapis_key).
    const base = String(cache.toapis_key?.base || "https://toapis.com/v1").replace(/\/+$/, "").replace(/\/v1$/, "");
    return { base: `${base}/v1`, key: String(cache.toapis_key?.key || "") };
  }
  return { base: "", key: "" };
}

/** `provider` / `model` = the slot that produced this result (which cascade slot won). */
type ChatResult = { ok: boolean; content?: string; finishReason?: string; error?: string; provider?: Provider; model?: string };

// Walk a cascade of model slots. Default: one after another. With
// hedgeAfterMs (for providers whose latency swings): whenever no running
// attempt has answered for that long — or one fails — the next slot starts
// alongside; the first success wins and the rest are aborted. Either way each
// attempt gets at most timeoutMs and nothing runs past the deadline.
async function runCascade(
  slots: ProviderSlot[],
  attempt: (slot: ProviderSlot, timeoutMs: number | undefined, signal?: AbortSignal) => Promise<ChatResult>,
  o: {
    timeoutMs?: number; deadline?: number; hedgeAfterMs?: number; trace?: CascadeAttempt[]; fallbackError: string;
    validate?: (content: string) => boolean;
  },
): Promise<ChatResult> {
  const end = Math.min(o.deadline ?? Infinity, currentDeadline() ?? Infinity);
  const record = (slot: ProviderSlot, r: ChatResult, t0: number) => {
    // A code28 pool that just said "no free account" is put behind the others for a few minutes (see expandKeyedSlots).
    if (slot.provider === "code28") noteCode28Result(slot.keyIndex, r.ok, r.error);
    o.trace?.push({ provider: slot.provider, model: slot.model, ok: r.ok, error: r.ok ? undefined : r.error, ms: Date.now() - t0 });
  };
  // A pooled relay's request can stall silently (one upstream account hangs): when the caller set no per-attempt
  // timeout, cap it so the next provider still gets its turn instead of the whole call hanging.
  const slotTimeout = (slot: ProviderSlot) => o.timeoutMs ?? (POOLED_PROVIDERS.has(slot.provider) ? POOLED_DEFAULT_TIMEOUT_MS : undefined);
  const run = (slot: ProviderSlot, signal?: AbortSignal) =>
    attempt(slot, attemptBudget(slotTimeout(slot), end), signal)
      .then((r): ChatResult => (r.ok && o.validate && !o.validate(r.content ?? "")
        ? { ok: false, error: `${slot.model}: unusable output (finish_reason=${r.finishReason || "unknown"})` }
        : { ...r, provider: slot.provider, model: slot.model }))
      .catch((e: any): ChatResult => ({ ok: false, error: e?.message || "call failed" }));

  // ToAPIs' Claude answers a good request in ~4 s, but some of its backends ignore "thinking off" and spend the whole
  // max_tokens thinking (2026-12-03: 3 of 5 polish calls, ~40 s each, an EMPTY answer, still billed). Once it has had
  // TOAPIS_LEASH_MS, the next provider starts alongside it — in every call, hedged or not (first usable answer wins).
  const leashOf = (slot: ProviderSlot) => (slot.provider === "toapis" ? TOAPIS_LEASH_MS : undefined);
  if (!o.hedgeAfterMs && !slots.some((s) => leashOf(s))) {
    let lastError = o.fallbackError;
    for (const slot of slots) {
      if (end - Date.now() < MIN_ATTEMPT_MS) return { ok: false, error: `deadline reached (${lastError})` };
      const t0 = Date.now();
      const r = await run(slot);
      record(slot, r, t0);
      if (r.ok) return r;
      lastError = r.error || lastError;
    }
    return { ok: false, error: lastError };
  }

  // The same model twice in one race only doubles the wait — except on a pooled relay (DragonAPI, code28) over many
  // upstream accounts: one request can stall (2026-11-14: Sonnet 5.5 silent for 60+ s on 3 of 5 plans) while a second
  // one, served by another account, answers in ~20 s. There a model listed again is its own backup (the owner: Motion's
  // director must be Sonnet 5.5, never Sonnet 5 / Opus).
  const seen = new Set<string>();
  const queue = slots.filter((x) => POOLED_PROVIDERS.has(x.provider) || (!seen.has(`${x.provider}:${x.model}`) && !!seen.add(`${x.provider}:${x.model}`)));
  // …so a hedged call whose chain lists its main pooled relay once gets one more request to it: when every provider is
  // running and none has answered after another hedge, a second request (another upstream account) races them
  // (2026-12-03: code28 524, ToAPIs empty, DragonAPI silent — all for ~2 min on one video's plan, while DragonAPI
  // answered another plan in 23 s; the video's automatic retry then took 18 s). The main one = the owner's most
  // trusted relay (DragonAPI since 2026-12-03 evening).
  const backup = o.hedgeAfterMs ? queue.find((x) => POOLED_PROVIDERS.has(x.provider) && x.provider !== "toapis") : undefined;
  if (backup && queue.filter((x) => x.provider === backup.provider && x.model === backup.model).length === 1) queue.push(backup);
  return new Promise<ChatResult>((resolve) => {
    const ctrls: AbortController[] = [];
    let next = 0;
    let running = 0;
    let settled = false;
    let lastError = o.fallbackError;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: ChatResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const c of ctrls) c.abort();
      resolve(r);
    };
    const launch = () => {
      clearTimeout(timer);
      if (settled) return;
      if (next >= queue.length || end - Date.now() < MIN_ATTEMPT_MS) {
        if (next < queue.length) lastError = `deadline reached (${lastError})`;
        if (running === 0) finish({ ok: false, error: lastError });
        return;
      }
      const slot = queue[next++];
      const ctrl = new AbortController();
      ctrls.push(ctrl);
      running++;
      const t0 = Date.now();
      void run(slot, ctrl.signal).then((r) => {
        running--;
        if (settled) return;
        record(slot, r, t0);
        if (r.ok) return finish(r);
        lastError = r.error || lastError;
        launch(); // a failure brings the next model in right away
      });
      // the caller's hedge, or ToAPIs' shorter leash (an unhedged call otherwise waits for the attempt to fail)
      const wait = Math.min(o.hedgeAfterMs || Infinity, leashOf(slot) ?? Infinity);
      if (next < queue.length && Number.isFinite(wait)) timer = setTimeout(launch, wait);
    };
    launch();
  });
}

/** Model slots that never fall through to the shared model_auto (a light Gemini): Motion + CLIPPER stay on their own
 *  models (Claude Sonnet 5.5 — code28 first, DragonAPI as fallback since 2026-11-20). When all of those fail, the call
 *  fails — the owner's call (2026-11-11), after the
 *  29 Oct–2 Nov DragonAPI outage put ~110 videos on Gemini Flash Lite plans that clients called "tak cantik". */
const NO_AUTO_FALLBACK = new Set(["model_motion", "model_motion_guard"]);

export async function orChat(opts: {
  // Per-feature model keys. Admin can configure each one independently
  // in /admin/settings, OR leave them empty to fall back to model_auto.
  // The five user-facing buckets:
  //   model_qa          → Q&A chat panel on every tab
  //   model_custom_idea → UGC Custom Idea expansion + Auto Content master plan
  //   model_viral       → Viral Talking Object scene + prompt builder
  //   model_clone       → Clone tab text generation
  //   model_motion      → Motion tab (Buat Iklan scene spec + Edit Video overlay plan)
  //   storytelling_script_model → Storytelling 12-scene JSON (uses modelOverride, not modelKey)
  // Plus internal keys that don't need admin UI:
  //   model_auto        → universal fallback when a specific key is empty
  //   model_product_ocr → product label OCR (vision)
  //   model_vision      → generic vision tasks
  //   model_retry       → failed-prompt retry path
  modelKey?:
    | "model_auto"
    | "model_clone"
    | "model_vision"
    | "model_retry"
    | "model_product_ocr"
    | "model_qa"
    | "model_custom_idea"
    // Editor tab's Generate Text ONLY. Deliberately its own slot so tuning
    // the Editor's copywriting model can't disturb Auto UGC / Auto Content,
    // which share model_custom_idea. Falls back to model_custom_idea when
    // admin hasn't set it.
    | "model_editor_text"
    | "model_viral"
    // Motion tab — script + scene spec (Buat Iklan) and caption/overlay plan
    // (Edit Video). Falls back to model_auto when admin hasn't set it.
    | "model_motion"
    // Motion "Check Guideline TikTok" reviewer (claims to cut / mute / tape,
    // rewrites, product risk). Opt-in: unset → model_motion → model_auto.
    | "model_motion_guard";
  /** Bypass app_settings entirely and use this exact model id.
   *  Callers with a specific model in mind (e.g. Storytelling script
   *  gen using its own storytelling_script_model setting) pass this
   *  to avoid wiring a new modelKey enum value for every dedicated
   *  caller. */
  modelOverride?: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  /** Per-attempt timeout (ms) — a slow model falls through to the next one. */
  timeoutMs?: number;
  /** Whole-cascade deadline (epoch ms); also capped by withDeadline(). */
  deadline?: number;
  /** Hedged cascade: when no model has answered for this long, the next one
   *  starts alongside; first success wins (see runCascade). */
  hedgeAfterMs?: number;
  /** Reject an answer (e.g. not parseable JSON) — counts as that model failing,
   *  so the cascade / race carries on instead of returning it. */
  validate?: (content: string) => boolean;
  /** Stream the completion (see callProvider). */
  stream?: boolean;
  /** Tag for the admin Usage Chat log. When set, every cascade attempt
   *  is captured and written to chat_usage so admin can see how often
   *  each fallback layer is being hit. */
  logFeature?: ChatUsageFeature;
  logUserId?: string | null;
}): Promise<{ ok: boolean; content?: string; finishReason?: string; error?: string; provider?: Provider; model?: string }> {
  const requestedKey = opts.modelKey || "model_auto";
  // Fetch all credential keys + the requested model key + model_auto
  // fallback in ONE round-trip. getSettings batches these via cache.
  const fetchKeys = ["or_base", "or_key", "p4_key", "dragon_key", "code28_key", "toapis_key", ...CODE28_COOLDOWN_KEYS, requestedKey];
  if (requestedKey !== "model_auto") fetchKeys.push("model_auto");
  // model_editor_text is an OPT-IN override. When admin hasn't set it the
  // Editor must behave exactly as before — i.e. fall through to
  // model_custom_idea, not straight to model_auto.
  if (requestedKey === "model_editor_text") fetchKeys.push("model_custom_idea");
  if (requestedKey === "model_motion_guard") fetchKeys.push("model_motion");
  const s = await getSettings(fetchKeys);

  // modelOverride bypasses cascade entirely (legacy callers).
  if (opts.modelOverride) {
    const { base, key } = await providerCreds("openrouter", s);
    return callProvider({
      provider: "openrouter",
      model: opts.modelOverride,
      systemPrompt: opts.systemPrompt,
      userPrompt: opts.userPrompt,
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      base, key,
    });
  }

  // Resolution chain: per-feature setting → model_auto fallback. Each
  // layer parses to {main, fallbacks[]}. The first non-null layer drives
  // the cascade. Returns the first call that succeeds, otherwise the
  // last error message we saw.
  const layers: ParsedModel[] = [];
  const primary = parseModelSetting(s[requestedKey]);
  if (primary) layers.push(primary);
  // Editor slot unset (or set and every attempt failed) → fall through to the
  // shared copywriting slot before the universal model_auto.
  if (requestedKey === "model_editor_text") {
    const shared = parseModelSetting(s["model_custom_idea"]);
    if (shared) layers.push(shared);
  }
  if (requestedKey === "model_motion_guard") {
    const motion = parseModelSetting(s["model_motion"]);
    if (motion) layers.push(motion);
  }
  if (requestedKey !== "model_auto" && !NO_AUTO_FALLBACK.has(requestedKey)) {
    const auto = parseModelSetting(s["model_auto"]);
    if (auto) layers.push(auto);
  }
  if (layers.length === 0) {
    return { ok: false, error: "No model configured (model_auto empty)" };
  }

  // Walk the layers in order, trying main → fallbacks[0] → fallbacks[1]
  // → ... on each layer. Stop at the first success. If every attempt
  // fails return the last error so the caller surfaces something concrete.
  const trace: CascadeAttempt[] = [];
  const r = await runCascade(
    expandKeyedSlots(layers.flatMap((l) => [l.main, ...l.fallbacks]), s),
    async (slot, timeoutMs, signal) => {
      const { base, key } = await providerCreds(slot.provider, s, slot.keyIndex);
      return callProvider({
        provider: slot.provider,
        model: slot.model,
        systemPrompt: opts.systemPrompt,
        userPrompt: opts.userPrompt,
        temperature: opts.temperature,
        maxTokens: opts.maxTokens,
        timeoutMs,
        signal,
        stream: opts.stream,
        base, key,
      });
    },
    { timeoutMs: opts.timeoutMs, deadline: opts.deadline, hedgeAfterMs: opts.hedgeAfterMs, validate: opts.validate, trace, fallbackError: "All providers exhausted" },
  );
  await alertRefusedKeys(trace);
  if (r.ok) {
    if (opts.logFeature) {
      logChatUsage({
        feature: opts.logFeature,
        modelKey: requestedKey,
        userId: opts.logUserId,
        cascadeTrace: trace,
        succeeded: true,
        promptSnippet: opts.userPrompt,
      });
    }
    return r;
  }
  const lastError = r.error || "All providers exhausted";
  if (opts.logFeature) {
    logChatUsage({
      feature: opts.logFeature,
      modelKey: requestedKey,
      userId: opts.logUserId,
      cascadeTrace: trace,
      succeeded: false,
      promptSnippet: opts.userPrompt,
    });
  }
  return { ok: false, error: lastError };
}

// Multimodal vision call. Pass an array of image URLs (data: URLs OR public
// URLs both work). OpenRouter follows OpenAI's image_url content-block shape.
// Used by Clone (frame analysis) and Product OCR.
//
// `modelOverride` bypasses app_settings entirely — use this when the
// caller has a specific model in mind (e.g. scrape-rank pins Gemini
// Flash Lite regardless of what's set in admin).
export async function orChatVision(opts: {
  modelKey?: "model_clone" | "model_vision" | "model_product_ocr" | "model_auto" | "model_motion" | "model_agent_vision";
  modelOverride?: string;
  systemPrompt: string;
  textPrompt: string;
  images: string[]; // data: URLs or https URLs
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** Whole-cascade deadline (epoch ms); also capped by withDeadline(). */
  deadline?: number;
  /** Hedged cascade (see orChat). */
  hedgeAfterMs?: number;
  stream?: boolean;
}): Promise<{ ok: boolean; content?: string; finishReason?: string; error?: string }> {
  const requestedKey = opts.modelKey || "model_clone";
  const fetchKeys = ["or_base", "or_key", "p4_key", "dragon_key", "code28_key", "toapis_key", ...CODE28_COOLDOWN_KEYS, requestedKey];
  if (requestedKey !== "model_auto") fetchKeys.push("model_auto");
  const s = await getSettings(fetchKeys);

  if (opts.modelOverride) {
    const { base, key } = await providerCreds("openrouter", s);
    return callProvider({
      provider: "openrouter",
      model: opts.modelOverride,
      systemPrompt: opts.systemPrompt,
      userPrompt: opts.textPrompt,
      images: opts.images,
      textPrompt: opts.textPrompt,
      temperature: opts.temperature ?? 0.5,
      maxTokens: opts.maxTokens ?? 4000,
      base, key,
    });
  }

  const layers: ParsedModel[] = [];
  const primary = parseModelSetting(s[requestedKey]);
  if (primary) layers.push(primary);
  if (requestedKey !== "model_auto" && !NO_AUTO_FALLBACK.has(requestedKey)) {
    const auto = parseModelSetting(s["model_auto"]);
    if (auto) layers.push(auto);
  }
  if (layers.length === 0) {
    return { ok: false, error: "No vision model configured" };
  }

  const trace: CascadeAttempt[] = [];
  const r = await runCascade(
    expandKeyedSlots(layers.flatMap((l) => [l.main, ...l.fallbacks]), s),
    async (slot, timeoutMs, signal) => {
      const { base, key } = await providerCreds(slot.provider, s, slot.keyIndex);
      return callProvider({
        provider: slot.provider,
        model: slot.model,
        systemPrompt: opts.systemPrompt,
        userPrompt: opts.textPrompt,
        images: opts.images,
        textPrompt: opts.textPrompt,
        temperature: opts.temperature ?? 0.5,
        maxTokens: opts.maxTokens ?? 4000,
        timeoutMs,
        signal,
        stream: opts.stream,
        base, key,
      });
    },
    { timeoutMs: opts.timeoutMs, deadline: opts.deadline, hedgeAfterMs: opts.hedgeAfterMs, trace, fallbackError: "All providers exhausted (vision)" },
  );
  await alertRefusedKeys(trace);
  return r;
}

// A relay that refused our key (balance out, key disabled) — the cascade quietly moves on to the next provider, so
// the client's video still works, but on the dearer one (code28 empty → everything runs on DragonAPI). The admins get a
// WhatsApp (at most every 3 h per provider) to top it up. Image-download errors ("status code: 403") are not key errors.
const KEY_REFUSED = /\b(401|402)\b|quota|insufficient|额度|余额|无效的令牌|令牌已|invalid api key|unauthori[sz]ed/i;
async function alertRefusedKeys(trace: CascadeAttempt[]): Promise<void> {
  const hit = trace.find((t) => (t.provider === "code28" || t.provider === "dragon") && !t.ok && t.error && KEY_REFUSED.test(t.error) && !/download/i.test(t.error));
  if (!hit) return;
  try {
    const { alertProviderKeyRefused } = await import("@/lib/ai-down-alert");
    await alertProviderKeyRefused(hit.provider, hit.error || "");
  } catch { /* alerting must never break a generation */ }
}
