"use client";

import { useEffect, useMemo, useState } from "react";
import LivehostSettings from "./livehost-settings";
import KlingSettings from "./kling-settings";
import {
  Loader2,
  Save,
  KeyRound,
  Wallet,
  Cpu,
  Package,
  MessageCircle,
  Image as ImageIcon,
  Video,
  Film,
  Puzzle,
  Megaphone,
  Search,
} from "lucide-react";

type Setting = { key: string; value: any; description: string | null; category: string };
type Provider = "p1" | "p2";
type AssetKind = "image" | "video" | "cinema" | "seedance";

const CATEGORY_INFO: Record<string, { label: string; icon: any; color: string }> = {
  provider: { label: "Provider Keys & URLs", icon: KeyRound, color: "text-orange" },
  model:    { label: "AI Models",            icon: Cpu,      color: "text-blue-600" },
  plan:     { label: "Plans",                icon: Package,  color: "text-emerald-600" },
  pricing:  { label: "Pricing",              icon: Package,  color: "text-violet-600" },
  general:  { label: "General",              icon: Cpu,      color: "text-gray-600" },
};

// ── Motion Search (Google) card helpers ──────────────────────────────
// app_settings.motion_search = { providers: [{ provider, key }] } — ordered,
// first = main. Read by lib/motion-search.ts. The UI keeps the saved key
// per row (masked) and only overwrites it when the admin types a new one.
type MotionSearchProvider = "serper" | "brave" | "tavily";
type MotionSearchRow = {
  provider: MotionSearchProvider | "none"; // "none" = unused fallback row
  newKey: string; // what the admin typed (blank = keep saved key)
  savedProvider: MotionSearchProvider | null;
  savedKey: string;
};
type MotionSearchTestResult = {
  ok?: boolean;
  query?: string;
  images?: {
    provider: string | null;
    count: number;
    cached?: boolean;
    first?: { url: string; thumb?: string; width?: number; height?: number; domain?: string };
  };
  web?: {
    provider: string | null;
    count: number;
    cached?: boolean;
    first?: { title: string; url: string; snippet: string; domain: string };
  };
  errors?: string[];
  error?: string;
};
const MOTION_SEARCH_LABEL: Record<MotionSearchProvider, string> = {
  serper: "Serper",
  brave: "Brave",
  tavily: "Tavily",
};
const MOTION_SEARCH_ROWS = 3; // main + up to 2 fallbacks
function parseMotionSearchRows(val: any): MotionSearchRow[] {
  const list: any[] = Array.isArray(val?.providers) ? val.providers : [];
  const rows: MotionSearchRow[] = [];
  for (const p of list) {
    const prov = String(p?.provider || "").toLowerCase();
    if (prov !== "serper" && prov !== "brave" && prov !== "tavily") continue;
    const key = typeof p?.key === "string" ? p.key : "";
    rows.push({ provider: prov, newKey: "", savedProvider: prov, savedKey: key });
    if (rows.length >= MOTION_SEARCH_ROWS) break;
  }
  // Default when unset: one Serper row with an empty key.
  if (rows.length === 0) {
    rows.push({ provider: "serper", newKey: "", savedProvider: null, savedKey: "" });
  }
  while (rows.length < MOTION_SEARCH_ROWS) {
    rows.push({ provider: "none", newKey: "", savedProvider: null, savedKey: "" });
  }
  return rows;
}

export default function AdminSettings() {
  const [rows, setRows] = useState<Setting[]>([]);
  const [loading, setLoading] = useState(true);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [waInstance, setWaInstance] = useState("");
  const [waLabel, setWaLabel] = useState("Default");
  const [savingWa, setSavingWa] = useState(false);

  // Active provider per asset class — surfaced as plain dropdowns in
  // the top card so admin doesn't have to edit JSON to flip backends.
  const [providers, setProviders] = useState<Record<AssetKind, Provider>>({
    image: "p2",
    video: "p2",
    cinema: "p2",
    seedance: "p2",
  });
  const [savingProvider, setSavingProvider] = useState<AssetKind | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  // Extension settings — surfaced as a dedicated card (matches the
  // image 3 reference). Stored under app_settings keys
  // `extension_version` and `extension_download_url`.
  const [extVersion, setExtVersion] = useState("");
  const [extDownloadUrl, setExtDownloadUrl] = useState("");
  const [savingExt, setSavingExt] = useState(false);
  const [extMsg, setExtMsg] = useState<string | null>(null);

  // p7 (PixelByte) Seedance API key — app_settings.p7_key = { key }.
  const [p7Key, setP7Key] = useState("");
  const [savingP7, setSavingP7] = useState(false);
  const [p7Msg, setP7Msg] = useState<string | null>(null);

  // Touch 'n Go manual top-up destination (shown to clients on the top-up page).
  const [tngNumber, setTngNumber] = useState("");
  const [tngName, setTngName] = useState("");
  const [tngQr, setTngQr] = useState("");
  const [savingTng, setSavingTng] = useState(false);
  const [uploadingQr, setUploadingQr] = useState(false);
  const [tngMsg, setTngMsg] = useState<string | null>(null);

  // Per-model pricing — one editable knob per model (rate_<model>).
  // Loaded from app_settings on mount; saved on Apply.
  const [rateBananaPro, setRateBananaPro] = useState("");
  const [rateGptImage, setRateGptImage] = useState("");
  const [rateVeo8, setRateVeo8] = useState("");
  const [rateVeo16, setRateVeo16] = useState("");
  const [rateGrok, setRateGrok] = useState("");
  const [rateSora2, setRateSora2] = useState("");
  const [rateSeedance, setRateSeedance] = useState("");
  const [rateHappyWan, setRateHappyWan] = useState("");
  const [rateMuse2, setRateMuse2] = useState("");
  // GeminiOmni flat per-10s-video rate. Stored as
  // app_settings.rate_gemini = { per_video_10s: number }. /api/gemini/rate
  // serves this to the Original Video tab's GeminiOmni cost preview.
  const [rateGemini, setRateGemini] = useState("");
  // Gemini Omni Flash 1.1 — PER-SECOND rate. Stored as
  // app_settings.rate_gemini_flash = { per_second: number }.
  // /api/gemini-flash/rate serves it to the Original Video "Omni Flash" chip.
  const [rateGeminiFlash, setRateGeminiFlash] = useState("");
  // Motion (Buat Iklan + Edit Video) — PER-SECOND rate of the output video.
  // Stored as app_settings.rate_motion = { per_second: number }.
  const [rateMotion, setRateMotion] = useState("");
  const [savingRates, setSavingRates] = useState(false);
  const [ratesMsg, setRatesMsg] = useState<string | null>(null);

  // Storytelling (fairytale) generator pricing + model. Reads/writes:
  //   fairytale_image_model:  { model: "z-image" | "nano-banana-pro" | ... }
  //   storytelling_pricing:   { per_image: 0.07, per_audio_sec: 0.02 }
  // Total per render: per_image × scene_count + per_audio_sec × scene_dur × scene_count.
  // Wizard reads this to show an estimated cost; route deducts the same.
  const [storytellingModel, setStorytellingModel] = useState("");
  // Storytelling-only image provider: p2 (Crun), p3 (Mountsea), or p1
  // (GeminiGen — pass-through fallback). Stored in app_settings as
  // storytelling_provider = { provider: "p2" | "p3" | "p1" }.
  const [storytellingProvider, setStorytellingProvider] = useState<"p1" | "p2" | "p3" | "p4" | "p5">("p4");
  const [storytellingPerImage, setStorytellingPerImage] = useState("");
  const [storytellingPerAudioSec, setStorytellingPerAudioSec] = useState("");
  // MiniMax narration playback speed — clamped 0.5–2.0. 1.2 default
  // matches the AI Call project's tuned value. See
  // app_settings.storytelling_voice_speed.
  const [storytellingVoiceSpeed, setStorytellingVoiceSpeed] = useState("");
  // Independent LLM for Storytelling script generation. Separate from
  // model_auto (which powers Auto Content's master plan) because the
  // Storytelling JSON output is 6-10K tokens — needs a stronger model
  // than Auto Content's 1-2-scene plans. Empty string falls back to
  // model_auto for backward compatibility. Stored as
  // app_settings.storytelling_script_model = { model: "openrouter-id" }.
  const [storytellingScriptModel, setStorytellingScriptModel] = useState("");
  const [savingStorytelling, setSavingStorytelling] = useState(false);
  const [storytellingMsg, setStorytellingMsg] = useState<string | null>(null);

  // Viral (Talking Object) image provider + model. Reads/writes:
  //   viral_provider     = { provider: "p1" | "p2" | "p3" }
  //   viral_image_model  = { model: "nano-banana-pro" | ... }
  // Independent from global image_default so admin can route Viral to a
  // different backend without affecting Image / Storytelling tabs.
  const [viralProvider, setViralProvider] = useState<"p1" | "p2" | "p3" | "p4" | "p5">("p4");
  const [viralImageModel, setViralImageModel] = useState("");
  const [savingViral, setSavingViral] = useState(false);
  const [viralMsg, setViralMsg] = useState<string | null>(null);

  // Affiliate commission rate (percent). Read by webhook on every paid
  // subscription. Saved to app_settings.referral_commission_rate.
  const [referralRate, setReferralRate] = useState("");
  const [savingReferral, setSavingReferral] = useState(false);
  const [referralMsg, setReferralMsg] = useState<string | null>(null);

  // Free credits granted to a NEWLY-approved affiliate signup. Read by
  // /api/admin/affiliate on approval. Saved to app_settings.affiliate_signup_credits.
  // Defaults to 10 when unset (matches the pre-config hardcoded behaviour).
  const [affiliateCredits, setAffiliateCredits] = useState("");
  const [savingAffiliateCredits, setSavingAffiliateCredits] = useState(false);
  const [affiliateCreditsMsg, setAffiliateCreditsMsg] = useState<string | null>(null);

  // Cascade slot rotation (admin-configurable provider chain).
  //   video_cascade_slots = { slots: [main, second, third] }
  //   image_cascade_slots = { slots: [main, second, third] }
  // Each slot can be: p1 / p2-a / p2-b / p4 (image only) / p5.
  // Round-robin starting slot is computed atomically by Postgres seq;
  // walk hits all 3 + retries starting slot once (4 attempts total).
  type SlotV =
    | "p1" | "p2-a" | "p2-b" | "p5"
    | "p6-a" | "p6-b" | "p6-c" | "p6-d" | "p6-e" | "p6-f" | "p6-g" | "p6-h"
    | "p7"
    | "p10"
    | "none";
  type SlotI =
    | "p1" | "p2-a" | "p2-b" | "p4" | "p5"
    | "p6-a" | "p6-b" | "p6-c" | "p6-d" | "p6-e" | "p6-f" | "p6-g" | "p6-h"
    | "none";
  // Legacy 3-slot state (kept for backwards compat with old setting keys
  // — no longer used by the cascade since main+fallback rewrite).

  // ────── New main+fallback architecture (dynamic count) ──────
  const [videoMainCount, setVideoMainCount] = useState(10);
  const [videoFallbackCount, setVideoFallbackCount] = useState(10);
  const [videoMainSlots, setVideoMainSlots] = useState<SlotV[]>([]);
  const [videoFallbackSlots, setVideoFallbackSlots] = useState<SlotV[]>([]);
  const [imageMainCount, setImageMainCount] = useState(10);
  const [imageFallbackCount, setImageFallbackCount] = useState(10);
  const [imageMainSlots, setImageMainSlots] = useState<SlotI[]>([]);
  const [imageFallbackSlots, setImageFallbackSlots] = useState<SlotI[]>([]);
  // Grok + Cinema cascades — same pool of providers as video (Grok and
  // Seedance both go through video-shaped slots).
  const [grokMainCount, setGrokMainCount] = useState(10);
  const [grokFallbackCount, setGrokFallbackCount] = useState(10);
  const [grokMainSlots, setGrokMainSlots] = useState<SlotV[]>([]);
  const [grokFallbackSlots, setGrokFallbackSlots] = useState<SlotV[]>([]);
  const [cinemaMainCount, setCinemaMainCount] = useState(10);
  const [cinemaFallbackCount, setCinemaFallbackCount] = useState(10);
  const [cinemaMainSlots, setCinemaMainSlots] = useState<SlotV[]>([]);
  const [cinemaFallbackSlots, setCinemaFallbackSlots] = useState<SlotV[]>([]);
  // Sora 2 cascade — APIPod-only (only p6 slots make sense) but uses
  // the same SlotV allowed list so admin can theoretically pick other
  // providers (those will fail at submit time, kept as forward-compat).
  const [sora2MainCount, setSora2MainCount] = useState(10);
  const [sora2FallbackCount, setSora2FallbackCount] = useState(10);
  const [sora2MainSlots, setSora2MainSlots] = useState<SlotV[]>([]);
  const [sora2FallbackSlots, setSora2FallbackSlots] = useState<SlotV[]>([]);
  // GeminiOmni cascade — Crun is currently the only Gemini host so
  // MAIN defaults seed p2-a / p2-b; FALLBACK is empty until a second
  // provider is wired in.
  const [geminiMainCount, setGeminiMainCount] = useState(10);
  const [geminiFallbackCount, setGeminiFallbackCount] = useState(10);
  const [geminiMainSlots, setGeminiMainSlots] = useState<SlotV[]>([]);
  const [geminiFallbackSlots, setGeminiFallbackSlots] = useState<SlotV[]>([]);
  // Gemini Omni Flash 1.1 cascade — APIPod (p6) only, its own pool.
  const [geminiFlashMainCount, setGeminiFlashMainCount] = useState(10);
  const [geminiFlashFallbackCount, setGeminiFlashFallbackCount] = useState(10);
  const [geminiFlashMainSlots, setGeminiFlashMainSlots] = useState<SlotV[]>([]);
  const [geminiFlashFallbackSlots, setGeminiFlashFallbackSlots] = useState<SlotV[]>([]);
  // Seedance 2.0 — own cascade pool (split out of `cinema` 2026-07-15).
  const [seedanceMainCount, setSeedanceMainCount] = useState(10);
  const [seedanceFallbackCount, setSeedanceFallbackCount] = useState(10);
  const [seedanceMainSlots, setSeedanceMainSlots] = useState<SlotV[]>([]);
  const [seedanceFallbackSlots, setSeedanceFallbackSlots] = useState<SlotV[]>([]);
  // HappyWan (2026-12-12) — own cascade pool, ToAPIs only.
  const [happywanMainCount, setHappywanMainCount] = useState(10);
  const [happywanFallbackCount, setHappywanFallbackCount] = useState(10);
  const [happywanMainSlots, setHappywanMainSlots] = useState<SlotV[]>([]);
  const [happywanFallbackSlots, setHappywanFallbackSlots] = useState<SlotV[]>([]);
  // Muse 2 (2026-12-28) — own cascade pool, ToAPIs only.
  const [muse2MainCount, setMuse2MainCount] = useState(10);
  const [muse2FallbackCount, setMuse2FallbackCount] = useState(10);
  const [muse2MainSlots, setMuse2MainSlots] = useState<SlotV[]>([]);
  const [muse2FallbackSlots, setMuse2FallbackSlots] = useState<SlotV[]>([]);
  const [savingMfSlots, setSavingMfSlots] = useState<"video" | "image" | "grok" | "cinema" | "sora2" | "gemini" | "gemini-flash" | "seedance" | "happywan" | "muse2" | null>(null);
  const [mfSlotsMsg, setMfSlotsMsg] = useState<string | null>(null);

  // Per-feature model overrides — cascade with main + fallback. Admin
  // configures each knob with two slots; orChat tries main first, falls
  // back to fallback on error, then falls through to model_auto cascade.
  // Each slot is {provider: "openrouter"|"grsai", model: "..."}.
  //
  //   - model_qa          → Q&A chat panel on every tab
  //   - model_custom_idea → UGC Custom Idea + Auto Content master plan
  //   - model_viral       → Viral Talking Object scene + prompt builder
  //   - model_clone       → Clone tab text generation
  //   - model_motion      → Motion tab (Buat Iklan scene spec + Edit Video overlay plan)
  //   - model_auto        → universal fallback (last layer of every cascade)
  //   - storytelling_script_model → Storytelling 12-scene JSON (separate card)
  type ModelSlotProvider = "openrouter" | "grsai" | "dragon" | "code28";
  type ModelSlot = { provider: ModelSlotProvider; model: string };
  type ModelKnobState = {
    main: ModelSlot;
    fallbacks: ModelSlot[]; // variadic; UI exposes as many rows as the knob's maxFallbacks
  };
  const emptySlot = (): ModelSlot => ({ provider: "openrouter", model: "" });
  // Default knob — most features need just 1 fallback. Custom Idea
  // bumps this to 3 below via parseKnob padding + ModelKnob maxFallbacks.
  const emptyKnob = (maxFallbacks: number = 1): ModelKnobState => ({
    main: emptySlot(),
    fallbacks: Array.from({ length: maxFallbacks }, () => emptySlot()),
  });
  // Per-knob max fallback slots — Custom Idea is the heaviest user
  // of the cascade (Auto Content fires many parallel LLM calls so the
  // cost of an OpenRouter rate-limit miss is high) so it gets 3
  // fallbacks. Since 2026-11-20 every text knob runs code28 → DragonAPI → GRSAI
  // (→ OpenRouter), so they all get 3 rows — fewer would drop slots on save.
  const QA_MAX_FB = 3;
  const CUSTOM_IDEA_MAX_FB = 3;
  const VIRAL_MAX_FB = 3;
  const CLONE_MAX_FB = 3;
  const AUTO_MAX_FB = 3;
  const [qaKnob, setQaKnob] = useState<ModelKnobState>(emptyKnob(QA_MAX_FB));
  const [savingQa, setSavingQa] = useState(false);
  const [qaMsg, setQaMsg] = useState<string | null>(null);
  const [customIdeaKnob, setCustomIdeaKnob] = useState<ModelKnobState>(emptyKnob(CUSTOM_IDEA_MAX_FB));
  const [savingCustomIdea, setSavingCustomIdea] = useState(false);
  const [customIdeaMsg, setCustomIdeaMsg] = useState<string | null>(null);
  // Editor tab's Generate Text — its own slot so tuning it can't disturb
  // Auto UGC / Auto Content / the extension (all on model_custom_idea).
  const EDITOR_TEXT_MAX_FB = 3;
  const [editorTextKnob, setEditorTextKnob] = useState<ModelKnobState>(emptyKnob(EDITOR_TEXT_MAX_FB));
  const [savingEditorText, setSavingEditorText] = useState(false);
  const [editorTextMsg, setEditorTextMsg] = useState<string | null>(null);
  // Motion tab — script + scene spec (Buat Iklan) and caption/overlay plan
  // (Edit Video). Its own slot; empty falls through to model_auto.
  const MOTION_MAX_FB = 3;
  const [motionKnob, setMotionKnob] = useState<ModelKnobState>(emptyKnob(MOTION_MAX_FB));
  const [savingMotion, setSavingMotion] = useState(false);
  const [motionMsg, setMotionMsg] = useState<string | null>(null);
  // Motion "Check Guideline TikTok" reviewer — own slot so it can run a
  // faster model than the director; empty → reuses the Motion model.
  const [motionGuardKnob, setMotionGuardKnob] = useState<ModelKnobState>(emptyKnob(MOTION_MAX_FB));
  const [savingMotionGuard, setSavingMotionGuard] = useState(false);
  const [motionGuardMsg, setMotionGuardMsg] = useState<string | null>(null);
  // Motion Search (Google) — app_settings.motion_search =
  //   { providers: [{ provider: "serper"|"brave"|"tavily", key }] }
  // Ordered main → fallbacks; read by lib/motion-search.ts.
  const [motionSearchRows, setMotionSearchRows] = useState<MotionSearchRow[]>(() =>
    parseMotionSearchRows(null)
  );
  const [savingMotionSearch, setSavingMotionSearch] = useState(false);
  // B-roll sources: brand's own sales site first; never these sites.
  const [motionExcludeSites, setMotionExcludeSites] = useState("shopee, facebook, tiktok, lazada, mudah.my, youtube");
  const [motionBrandFirst, setMotionBrandFirst] = useState(true);
  // Motion "Buat Iklan" for everyone — app_settings.motion_features.ad
  const [motionAdOn, setMotionAdOn] = useState(true);
  const [motionAdMsg, setMotionAdMsg] = useState<string | null>(null);
  async function saveMotionAd(on: boolean) {
    setMotionAdMsg(null);
    const res = await fetch("/api/admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "motion_features", value: { ad: on } }),
    }).catch(() => null);
    if (res?.ok) {
      setMotionAdOn(on);
      setMotionAdMsg(on ? "✓ Buat Iklan dibuka untuk semua." : "✓ Buat Iklan disorok untuk semua.");
    } else {
      setMotionAdMsg("✗ Gagal simpan.");
    }
  }
  // Motion Default (Laju) renderer — app_settings.motion_renderer = { renderer, ads }.
  // "hyperframes" falls back to Remotion by itself if a render fails; Buat Iklan follows it only with ads: true.
  const [motionRenderer, setMotionRenderer] = useState<"remotion" | "hyperframes">("remotion");
  const [motionRendererAds, setMotionRendererAds] = useState(false);
  const [motionRendererMsg, setMotionRendererMsg] = useState<string | null>(null);
  async function saveMotionRenderer(renderer: "remotion" | "hyperframes", ads = motionRendererAds) {
    setMotionRendererMsg(null);
    const res = await fetch("/api/admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "motion_renderer", value: { renderer, ads } }),
    }).catch(() => null);
    if (res?.ok) {
      setMotionRenderer(renderer);
      setMotionRendererAds(ads);
      setMotionRendererMsg(renderer === "hyperframes"
        ? `✓ Edit Video${ads ? " dan Buat Iklan" : ""} kini dirender dengan HyperFrames (Remotion sebagai sandaran).`
        : "✓ Default (Laju) kini dirender dengan Remotion.");
    } else {
      setMotionRendererMsg("✗ Gagal simpan.");
    }
  }
  // Moving media keys (lib/motion-media.ts): stock clips + animated stickers.
  // saved* = what's stored (kept unless a new key is typed).
  const [mediaKeys, setMediaKeys] = useState({ pexels: "", pixabay: "", giphy: "" });
  const [savedMediaKeys, setSavedMediaKeys] = useState({ pexels: "", pixabay: "", giphy: "" });
  const [motionSearchMsg, setMotionSearchMsg] = useState<string | null>(null);
  const [motionSearchQuery, setMotionSearchQuery] = useState("");
  const [testingMotionSearch, setTestingMotionSearch] = useState(false);
  const [motionSearchTest, setMotionSearchTest] = useState<MotionSearchTestResult | null>(null);
  const [viralKnob, setViralKnob] = useState<ModelKnobState>(emptyKnob(VIRAL_MAX_FB));
  const [savingViralModel, setSavingViralModel] = useState(false);
  const [viralModelMsg, setViralModelMsg] = useState<string | null>(null);
  const [cloneKnob, setCloneKnob] = useState<ModelKnobState>(emptyKnob(CLONE_MAX_FB));
  const [savingClone, setSavingClone] = useState(false);
  const [cloneMsg, setCloneMsg] = useState<string | null>(null);
  const [autoKnob, setAutoKnob] = useState<ModelKnobState>(emptyKnob(AUTO_MAX_FB));
  const [savingAuto, setSavingAuto] = useState(false);
  const [autoMsg, setAutoMsg] = useState<string | null>(null);

  // Grsai credentials: the chat cascade reuses the existing p4_key
  // (Grsai image-gen client) so admin doesn't need a separate gr_key
  // card. State + save handler for gr_base/gr_key removed.

  // Facebook Conversions API config (single app_settings.fb_capi row).
  // pixel_id is also served publicly via /api/fb-pixel/config to bootstrap
  // the browser snippet — access_token stays server-only.
  const [fbPixelId, setFbPixelId] = useState("");
  const [fbAccessToken, setFbAccessToken] = useState("");
  const [fbTestEventCode, setFbTestEventCode] = useState("");
  const [fbCapiEnabled, setFbCapiEnabled] = useState(true);
  const [savingFbCapi, setSavingFbCapi] = useState(false);
  const [fbCapiMsg, setFbCapiMsg] = useState<string | null>(null);

  useEffect(() => {
    void load();
    void loadAdminDevice();
  }, []);

  async function load() {
    setLoading(true);
    try {
      const r = await fetch("/api/admin/settings", { cache: "no-store" });
      const d = await r.json();
      const list: Setting[] = d?.rows || [];
      setRows(list);
      // Derive the currently-active provider per asset from the
      // gen_provider_<asset> rows so the top dropdowns reflect reality.
      const next = {
        image: "p2" as Provider,
        video: "p2" as Provider,
        cinema: "p2" as Provider,
        seedance: "p2" as Provider,
      };
      for (const row of list) {
        if (row.key === "gen_provider_image") next.image = row.value?.provider === "p1" ? "p1" : "p2";
        if (row.key === "gen_provider_video") next.video = row.value?.provider === "p1" ? "p1" : "p2";
        if (row.key === "gen_provider_cinema") next.cinema = row.value?.provider === "p1" ? "p1" : "p2";
        if (row.key === "gen_provider_seedance") next.seedance = row.value?.provider === "p1" ? "p1" : "p2";
      }
      setProviders(next);
      // Hydrate the extension card from app_settings.
      for (const row of list) {
        if (row.key === "extension_version") {
          setExtVersion(String(row.value?.value || row.value?.version || ""));
        }
        if (row.key === "tng_account") {
          setTngNumber(String(row.value?.number || ""));
          setTngName(String(row.value?.name || ""));
        }
        if (row.key === "tng_qr_url") setTngQr(String(row.value?.url || ""));
        if (row.key === "p7_key") {
          setP7Key(String(row.value?.key || ""));
        }
        if (row.key === "extension_download_url") {
          setExtDownloadUrl(String(row.value?.url || ""));
        }
      }
      // Hydrate the per-model pricing card.
      const fmt = (n: any) =>
        Number.isFinite(Number(n)) ? Number(n).toFixed(2) : "";
      for (const row of list) {
        if (row.key === "rate_banana_pro") setRateBananaPro(fmt(row.value?.per_image));
        if (row.key === "rate_gpt_image") setRateGptImage(fmt(row.value?.per_image));
        if (row.key === "rate_veo") {
          setRateVeo8(fmt(row.value?.per_video_8s));
          setRateVeo16(fmt(row.value?.per_video_16s));
        }
        if (row.key === "rate_grok") setRateGrok(fmt(row.value?.per_second));
        if (row.key === "sora2_rate") setRateSora2(fmt(row.value?.rate));
        if (row.key === "rate_gemini") setRateGemini(fmt(row.value?.per_video_10s));
        if (row.key === "rate_gemini_flash") setRateGeminiFlash(fmt(row.value?.per_second));
        if (row.key === "rate_motion") setRateMotion(fmt(row.value?.per_second));
        if (row.key === "rate_seedance") setRateSeedance(fmt(row.value?.per_second));
        if (row.key === "rate_happywan") setRateHappyWan(fmt(row.value?.per_second));
        if (row.key === "rate_muse2") setRateMuse2(fmt(row.value?.per_second));
        if (row.key === "fairytale_image_model") {
          setStorytellingModel(String(row.value?.model || ""));
        }
        if (row.key === "storytelling_script_model") {
          setStorytellingScriptModel(String(row.value?.model || ""));
        }
        if (row.key === "storytelling_pricing") {
          setStorytellingPerImage(fmt(row.value?.per_image));
          setStorytellingPerAudioSec(fmt(row.value?.per_audio_sec));
        }
        if (row.key === "storytelling_voice_speed") {
          const s = Number(row.value?.speed ?? row.value?.value);
          setStorytellingVoiceSpeed(Number.isFinite(s) ? s.toFixed(2) : "");
        }
        if (row.key === "storytelling_provider") {
          const p = row.value?.provider;
          if (p === "p1" || p === "p2" || p === "p3" || p === "p4") setStorytellingProvider(p);
        }
        if (row.key === "viral_provider") {
          const p = row.value?.provider;
          if (p === "p1" || p === "p2" || p === "p3" || p === "p4") setViralProvider(p);
        }
        if (row.key === "viral_image_model") {
          setViralImageModel(String(row.value?.model || ""));
        }
        if (row.key === "referral_commission_rate") {
          const r = Number(row.value?.rate);
          setReferralRate(Number.isFinite(r) ? String(r) : "");
        }
        if (row.key === "affiliate_signup_credits") {
          const n = Number(row.value?.credits);
          setAffiliateCredits(Number.isFinite(n) ? String(n) : "");
        }
        if (row.key === "fb_capi") {
          setFbPixelId(String(row.value?.pixel_id || ""));
          setFbAccessToken(String(row.value?.access_token || ""));
          setFbTestEventCode(String(row.value?.test_event_code || ""));
          setFbCapiEnabled(row.value?.enabled !== false);
        }
        // Parse a model_X row into the {main, fallbacks[]} cascade
        // shape. Accepts all 3 historical schemas (bare model, single
        // fallback, fallbacks array). `maxFallbacks` pads or truncates
        // the fallbacks array so the UI always renders the expected
        // number of input rows.
        const parseKnob = (val: any, maxFallbacks: number): ModelKnobState => {
          const out = emptyKnob(maxFallbacks);
          if (!val) return out;
          const toSlot = (s: any): ModelSlot | null =>
            s && s.model
              ? {
                  provider: slotProvider(s.provider),
                  model: String(s.model),
                }
              : null;
          // main
          if (val.main && val.main.model) {
            out.main = {
              provider: slotProvider(val.main.provider),
              model: String(val.main.model),
            };
          } else if (val.model) {
            // v1 legacy
            out.main = {
              provider: slotProvider(val.provider),
              model: String(val.model),
            };
          }
          // fallbacks — v3 array → v2 single → v1 none
          const fbs: ModelSlot[] = [];
          if (Array.isArray(val.fallbacks)) {
            for (const f of val.fallbacks) {
              const s = toSlot(f);
              if (s) fbs.push(s);
            }
          }
          const legacy = toSlot(val.fallback);
          if (legacy && fbs.length === 0) fbs.push(legacy);
          // Pad / truncate to the knob's maxFallbacks so the UI is
          // stable regardless of what's stored.
          while (fbs.length < maxFallbacks) fbs.push(emptySlot());
          out.fallbacks = fbs.slice(0, maxFallbacks);
          return out;
        };
        if (row.key === "model_qa") setQaKnob(parseKnob(row.value, QA_MAX_FB));
        if (row.key === "model_custom_idea") setCustomIdeaKnob(parseKnob(row.value, CUSTOM_IDEA_MAX_FB));
        if (row.key === "model_editor_text") setEditorTextKnob(parseKnob(row.value, EDITOR_TEXT_MAX_FB));
        if (row.key === "model_motion") setMotionKnob(parseKnob(row.value, MOTION_MAX_FB));
        if (row.key === "model_motion_guard") setMotionGuardKnob(parseKnob(row.value, MOTION_MAX_FB));
        if (row.key === "motion_features") setMotionAdOn(row.value?.ad !== false);
        if (row.key === "motion_renderer") {
          setMotionRenderer(row.value?.renderer === "hyperframes" ? "hyperframes" : "remotion");
          setMotionRendererAds(row.value?.ads === true);
        }
        if (row.key === "motion_search") {
          setMotionSearchRows(parseMotionSearchRows(row.value));
          if (Array.isArray(row.value?.exclude_sites)) setMotionExcludeSites(row.value.exclude_sites.join(", "));
          setMotionBrandFirst(row.value?.brand_site_first !== false);
          const keyOf = (list: any, p: string) =>
            String((Array.isArray(list) ? list : []).find((x: any) => x?.provider === p)?.key || "");
          setSavedMediaKeys({
            pexels: keyOf(row.value?.video_providers, "pexels"),
            pixabay: keyOf(row.value?.video_providers, "pixabay"),
            // GIPHY may hold several keys (each free key = 100 searches / hour): kept comma-joined here
            giphy: (Array.isArray(row.value?.sticker_providers) ? row.value.sticker_providers : [])
              .filter((x: any) => x?.provider === "giphy" && x?.key).map((x: any) => String(x.key)).join(", "),
          });
        }
        if (row.key === "model_viral") setViralKnob(parseKnob(row.value, VIRAL_MAX_FB));
        if (row.key === "model_clone") setCloneKnob(parseKnob(row.value, CLONE_MAX_FB));
        if (row.key === "model_auto") setAutoKnob(parseKnob(row.value, AUTO_MAX_FB));
        // gr_base / gr_key reads removed — Grsai chat uses p4_key now.
        // Main+fallback architecture
        const allowedV: string[] = [
          "p1", "p2-a", "p2-b", "p5",
          "p6-a", "p6-b", "p6-c", "p6-d", "p6-e", "p6-f", "p6-g", "p6-h",
          "p7",
          "p10",
          "none",
        ];
        const allowedI: string[] = [
          "p1", "p2-a", "p2-b", "p4", "p5",
          "p6-a", "p6-b", "p6-c", "p6-d", "p6-e", "p6-f", "p6-g", "p6-h",
          "none",
        ];
        const fitArr = <T,>(arr: any[], n: number, allowed: string[]): T[] => {
          const out: T[] = [];
          for (let i = 0; i < n; i++) {
            const v = String(arr?.[i] || "none");
            out.push((allowed.includes(v) ? v : "none") as T);
          }
          return out;
        };
        if (row.key === "video_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setVideoMainCount(Math.floor(n));
        }
        if (row.key === "video_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setVideoFallbackCount(Math.floor(n));
        }
        if (row.key === "image_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setImageMainCount(Math.floor(n));
        }
        if (row.key === "image_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setImageFallbackCount(Math.floor(n));
        }
        if (row.key === "video_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "video_main_count")?.value?.count) || 10;
          setVideoMainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "video_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "video_fallback_count")?.value?.count) || 10;
          setVideoFallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "image_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "image_main_count")?.value?.count) || 10;
          setImageMainSlots(fitArr<SlotI>(arr, cnt, allowedI));
        }
        if (row.key === "image_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "image_fallback_count")?.value?.count) || 10;
          setImageFallbackSlots(fitArr<SlotI>(arr, cnt, allowedI));
        }
        // Grok cascade
        if (row.key === "grok_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setGrokMainCount(Math.floor(n));
        }
        if (row.key === "grok_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setGrokFallbackCount(Math.floor(n));
        }
        if (row.key === "grok_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "grok_main_count")?.value?.count) || 10;
          setGrokMainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "grok_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "grok_fallback_count")?.value?.count) || 10;
          setGrokFallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        // Cinema (Seedance) cascade
        if (row.key === "cinema_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setCinemaMainCount(Math.floor(n));
        }
        if (row.key === "cinema_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setCinemaFallbackCount(Math.floor(n));
        }
        if (row.key === "cinema_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "cinema_main_count")?.value?.count) || 10;
          setCinemaMainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "cinema_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "cinema_fallback_count")?.value?.count) || 10;
          setCinemaFallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        // Sora 2 cascade
        if (row.key === "sora2_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setSora2MainCount(Math.floor(n));
        }
        if (row.key === "sora2_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setSora2FallbackCount(Math.floor(n));
        }
        if (row.key === "sora2_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "sora2_main_count")?.value?.count) || 10;
          setSora2MainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "sora2_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "sora2_fallback_count")?.value?.count) || 10;
          setSora2FallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        // GeminiOmni cascade
        if (row.key === "gemini_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setGeminiMainCount(Math.floor(n));
        }
        if (row.key === "gemini_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setGeminiFallbackCount(Math.floor(n));
        }
        if (row.key === "gemini_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "gemini_main_count")?.value?.count) || 10;
          setGeminiMainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "gemini_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "gemini_fallback_count")?.value?.count) || 10;
          setGeminiFallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        // Gemini Omni Flash 1.1 cascade (hyphenated keys — match the asset name)
        if (row.key === "gemini-flash_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setGeminiFlashMainCount(Math.floor(n));
        }
        if (row.key === "gemini-flash_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setGeminiFlashFallbackCount(Math.floor(n));
        }
        if (row.key === "gemini-flash_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "gemini-flash_main_count")?.value?.count) || 10;
          setGeminiFlashMainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "gemini-flash_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "gemini-flash_fallback_count")?.value?.count) || 10;
          setGeminiFlashFallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        // Seedance 2.0 cascade
        if (row.key === "seedance_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setSeedanceMainCount(Math.floor(n));
        }
        if (row.key === "seedance_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setSeedanceFallbackCount(Math.floor(n));
        }
        if (row.key === "seedance_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "seedance_main_count")?.value?.count) || 10;
          setSeedanceMainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "seedance_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "seedance_fallback_count")?.value?.count) || 10;
          setSeedanceFallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        // HappyWan cascade
        if (row.key === "happywan_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setHappywanMainCount(Math.floor(n));
        }
        if (row.key === "happywan_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setHappywanFallbackCount(Math.floor(n));
        }
        if (row.key === "happywan_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "happywan_main_count")?.value?.count) || 10;
          setHappywanMainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "happywan_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "happywan_fallback_count")?.value?.count) || 10;
          setHappywanFallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        // Muse 2 cascade
        if (row.key === "muse2_main_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setMuse2MainCount(Math.floor(n));
        }
        if (row.key === "muse2_fallback_count") {
          const n = Number(row.value?.count);
          if (Number.isFinite(n) && n >= 1) setMuse2FallbackCount(Math.floor(n));
        }
        if (row.key === "muse2_main_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "muse2_main_count")?.value?.count) || 10;
          setMuse2MainSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
        if (row.key === "muse2_fallback_slots") {
          const arr = Array.isArray(row.value?.slots) ? row.value.slots : [];
          const cnt = (list.find((r) => r.key === "muse2_fallback_count")?.value?.count) || 10;
          setMuse2FallbackSlots(fitArr<SlotV>(arr, cnt, allowedV));
        }
      }
    } finally {
      setLoading(false);
    }
  }

  async function saveMainFallback(asset: "video" | "image" | "grok" | "cinema" | "sora2" | "gemini" | "gemini-flash" | "seedance" | "happywan" | "muse2") {
    setSavingMfSlots(asset);
    setMfSlotsMsg(null);
    try {
      const mainCount =
        asset === "video" ? videoMainCount
        : asset === "image" ? imageMainCount
        : asset === "grok" ? grokMainCount
        : asset === "sora2" ? sora2MainCount
        : asset === "gemini" ? geminiMainCount
        : asset === "gemini-flash" ? geminiFlashMainCount
        : asset === "seedance" ? seedanceMainCount
        : asset === "happywan" ? happywanMainCount
        : asset === "muse2" ? muse2MainCount
        : cinemaMainCount;
      const fbCount =
        asset === "video" ? videoFallbackCount
        : asset === "image" ? imageFallbackCount
        : asset === "grok" ? grokFallbackCount
        : asset === "sora2" ? sora2FallbackCount
        : asset === "gemini" ? geminiFallbackCount
        : asset === "gemini-flash" ? geminiFlashFallbackCount
        : asset === "seedance" ? seedanceFallbackCount
        : asset === "happywan" ? happywanFallbackCount
        : asset === "muse2" ? muse2FallbackCount
        : cinemaFallbackCount;
      const main =
        asset === "video" ? videoMainSlots
        : asset === "image" ? imageMainSlots
        : asset === "grok" ? grokMainSlots
        : asset === "sora2" ? sora2MainSlots
        : asset === "gemini" ? geminiMainSlots
        : asset === "gemini-flash" ? geminiFlashMainSlots
        : asset === "seedance" ? seedanceMainSlots
        : asset === "happywan" ? happywanMainSlots
        : asset === "muse2" ? muse2MainSlots
        : cinemaMainSlots;
      const fb =
        asset === "video" ? videoFallbackSlots
        : asset === "image" ? imageFallbackSlots
        : asset === "grok" ? grokFallbackSlots
        : asset === "sora2" ? sora2FallbackSlots
        : asset === "gemini" ? geminiFallbackSlots
        : asset === "gemini-flash" ? geminiFlashFallbackSlots
        : asset === "seedance" ? seedanceFallbackSlots
        : asset === "happywan" ? happywanFallbackSlots
        : asset === "muse2" ? muse2FallbackSlots
        : cinemaFallbackSlots;
      const calls = [
        { key: `${asset}_main_count`, value: { count: mainCount } },
        { key: `${asset}_fallback_count`, value: { count: fbCount } },
        { key: `${asset}_main_slots`, value: { slots: main.slice(0, mainCount) } },
        { key: `${asset}_fallback_slots`, value: { slots: fb.slice(0, fbCount) } },
      ];
      for (const c of calls) {
        const r = await fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(c),
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          throw new Error(err?.error || `HTTP ${r.status} on ${c.key}`);
        }
      }
      setMfSlotsMsg(`✓ ${asset} main+fallback saved. Takes effect on next task (60s cache).`);
      setTimeout(() => setMfSlotsMsg(null), 6000);
    } catch (e: any) {
      setMfSlotsMsg(`✗ Save failed: ${e?.message || "unknown"}`);
    } finally {
      setSavingMfSlots(null);
    }
  }

  async function saveModelRates() {
    setSavingRates(true);
    setRatesMsg(null);
    try {
      const num = (s: string, fb: number) => {
        const n = Number(s);
        return Number.isFinite(n) && n >= 0 ? n : fb;
      };
      await Promise.all([
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_banana_pro",
            value: { per_image: num(rateBananaPro, 0.15) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_gpt_image",
            value: { per_image: num(rateGptImage, 0.30) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_veo",
            value: {
              per_video_8s: num(rateVeo8, 0.40),
              per_video_16s: num(rateVeo16, 0.80),
            },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_grok",
            value: { per_second: num(rateGrok, 0.10) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "sora2_rate",
            value: { rate: num(rateSora2, 0.20) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_gemini",
            value: { per_video_10s: num(rateGemini, 0.40) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_gemini_flash",
            value: { per_second: num(rateGeminiFlash, 0.05) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_motion",
            value: { per_second: num(rateMotion, 0.05) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_seedance",
            value: { per_second: num(rateSeedance, 0.76) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_happywan",
            value: { per_second: num(rateHappyWan, 0.40) },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "rate_muse2",
            value: { per_second: num(rateMuse2, 0.06) },
          }),
        }),
      ]);
      setRatesMsg("✓ Rates saved. New generations will use these immediately.");
      void load();
      setTimeout(() => setRatesMsg(null), 5000);
    } finally {
      setSavingRates(false);
    }
  }

  async function saveStorytellingSettings() {
    setSavingStorytelling(true);
    setStorytellingMsg(null);
    try {
      const trimmedModel = storytellingModel.trim();
      const num = (s: string, fb: number) => {
        const n = Number(s);
        return Number.isFinite(n) && n >= 0 ? n : fb;
      };
      const perImage = num(storytellingPerImage, 0.07);
      const perAudioSec = num(storytellingPerAudioSec, 0.02);
      // Clamp speed to the playable range. Empty input falls back to 1.2
      // (the documented default — matches AI Call's tuned value).
      const rawSpeed = Number(storytellingVoiceSpeed);
      const voiceSpeed = Number.isFinite(rawSpeed)
        ? Math.max(0.5, Math.min(2.0, rawSpeed))
        : 1.2;
      const responses = await Promise.all([
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "fairytale_image_model",
            value: { model: trimmedModel },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "storytelling_pricing",
            value: { per_image: perImage, per_audio_sec: perAudioSec },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "storytelling_voice_speed",
            value: { speed: voiceSpeed },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "storytelling_provider",
            value: { provider: storytellingProvider },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "storytelling_script_model",
            value: { model: storytellingScriptModel.trim() },
          }),
        }),
      ]);
      const failed = responses.find((r) => !r.ok);
      if (failed) {
        const err = await failed.json().catch(() => ({}));
        throw new Error(err?.error || `HTTP ${failed.status}`);
      }
      setStorytellingMsg("✓ Saved. New Storytelling renders use these immediately.");
      void load();
      setTimeout(() => setStorytellingMsg(null), 5000);
    } catch (e: any) {
      setStorytellingMsg(`✗ Save failed: ${e?.message || "unknown error"}`);
    } finally {
      setSavingStorytelling(false);
    }
  }

  async function saveViralSettings() {
    setSavingViral(true);
    setViralMsg(null);
    try {
      const responses = await Promise.all([
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "viral_provider",
            value: { provider: viralProvider },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "viral_image_model",
            value: { model: viralImageModel.trim() },
          }),
        }),
      ]);
      const failed = responses.find((r) => !r.ok);
      if (failed) {
        const err = await failed.json().catch(() => ({}));
        throw new Error(err?.error || `HTTP ${failed.status}`);
      }
      setViralMsg("✓ Saved. New Talking Object generations use these immediately.");
      void load();
      setTimeout(() => setViralMsg(null), 5000);
    } catch (e: any) {
      setViralMsg(`✗ Save failed: ${e?.message || "unknown error"}`);
    } finally {
      setSavingViral(false);
    }
  }

  async function saveAffiliateCredits() {
    setSavingAffiliateCredits(true);
    setAffiliateCreditsMsg(null);
    try {
      const n = Number(affiliateCredits);
      const clamped = Number.isFinite(n) ? Math.max(0, Math.min(10000, Math.round(n))) : 10;
      const r = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: "affiliate_signup_credits",
          value: { credits: clamped },
        }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err?.error || `HTTP ${r.status}`);
      }
      setAffiliateCreditsMsg(`✓ Saved. New affiliates approved from now on will receive ${clamped} credits.`);
      void load();
      setTimeout(() => setAffiliateCreditsMsg(null), 5000);
    } catch (e: any) {
      setAffiliateCreditsMsg(`✗ Save failed: ${e?.message || "unknown error"}`);
    } finally {
      setSavingAffiliateCredits(false);
    }
  }

  async function saveReferralRate() {
    setSavingReferral(true);
    setReferralMsg(null);
    try {
      const n = Number(referralRate);
      const clamped = Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 20;
      const r = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: "referral_commission_rate",
          value: { rate: clamped },
        }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err?.error || `HTTP ${r.status}`);
      }
      setReferralMsg(`✓ Saved. Future payments will pay ${clamped}% commission.`);
      void load();
      setTimeout(() => setReferralMsg(null), 5000);
    } catch (e: any) {
      setReferralMsg(`✗ Save failed: ${e?.message || "unknown error"}`);
    } finally {
      setSavingReferral(false);
    }
  }

  async function uploadTngQr(file: File) {
    setUploadingQr(true);
    setTngMsg(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const r = await fetch("/api/upload/image", { method: "POST", body: fd });
      const d = await r.json();
      if (!r.ok || !d?.url) { setTngMsg(`✗ Upload failed: ${d?.error || "unknown"}`); return; }
      setTngQr(String(d.url));
      setTngMsg("✓ QR uploaded — tekan Save untuk simpan.");
    } catch (e: any) {
      setTngMsg(`✗ Upload failed: ${e?.message || "unknown"}`);
    } finally {
      setUploadingQr(false);
    }
  }

  async function saveTng() {
    setSavingTng(true);
    setTngMsg(null);
    try {
      await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "tng_account", value: { number: tngNumber.trim(), name: tngName.trim() } }),
      });
      await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "tng_qr_url", value: { url: tngQr.trim() } }),
      });
      setTngMsg("✓ Saved. Clients akan nampak akaun + QR ni di page top-up.");
      void load();
      setTimeout(() => setTngMsg(null), 5000);
    } finally {
      setSavingTng(false);
    }
  }

  async function saveP7Key() {
    setSavingP7(true);
    setP7Msg(null);
    try {
      await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "p7_key", value: { key: p7Key.trim() } }),
      });
      setP7Msg("✓ Saved. Seedance jobs on slot p7 will use this key.");
      void load();
      setTimeout(() => setP7Msg(null), 5000);
    } finally {
      setSavingP7(false);
    }
  }

  async function saveExtensionSettings() {
    setSavingExt(true);
    setExtMsg(null);
    try {
      await Promise.all([
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "extension_version",
            value: { value: extVersion.trim() },
          }),
        }),
        fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "extension_download_url",
            value: { url: extDownloadUrl.trim() },
          }),
        }),
      ]);
      setExtMsg("✓ Saved. Extension will read the new values on its next /api/extension/verify call.");
      void load();
      setTimeout(() => setExtMsg(null), 5000);
    } finally {
      setSavingExt(false);
    }
  }

  async function saveProvider(asset: AssetKind, next: Provider) {
    setSavingProvider(asset);
    try {
      await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: `gen_provider_${asset}`,
          value: { provider: next },
        }),
      });
      setProviders((p) => ({ ...p, [asset]: next }));
      // Refetch so the bottom JSON editors stay in sync with the new value.
      void load();
    } finally {
      setSavingProvider(null);
    }
  }

  // Wipe every client's video_provider override so they all fall back to
  // the admin's gen_provider_video setting. Used when admin wants to
  // force a platform-wide video provider switch.
  async function syncVideoProviderToAll() {
    const target = providers.video === "p1" ? "P1" : "P2";
    if (
      !confirm(
        `Apply "${target}" to ALL clients?\n\n` +
          `This clears every client's per-user video provider override. ` +
          `Their next video generation will use ${target}. ` +
          `In-flight gens are unaffected.`
      )
    ) {
      return;
    }
    setSyncing(true);
    setSyncMsg(null);
    try {
      const r = await fetch("/api/admin/sync-video-provider", { method: "POST" });
      const d = await r.json();
      if (!r.ok || !d?.ok) {
        setSyncMsg(`✗ ${d?.error || "Sync failed"}`);
        return;
      }
      setSyncMsg(`✓ Cleared ${d.cleared} override${d.cleared === 1 ? "" : "s"}. All clients now on ${target}.`);
    } finally {
      setSyncing(false);
      // Auto-clear the message after a few seconds.
      setTimeout(() => setSyncMsg(null), 4500);
    }
  }

  async function loadAdminDevice() {
    const r = await fetch("/api/admin/whatsapp-device", { cache: "no-store" });
    const d = await r.json();
    if (d?.device) {
      setWaInstance(d.device.instance || "");
      setWaLabel(d.device.label || "Default");
    }
  }

  async function save(key: string) {
    const raw = edits[key];
    if (raw === undefined) return;
    setSavingKey(key);
    try {
      let parsed: any;
      try {
        parsed = JSON.parse(raw);
      } catch {
        alert("Invalid JSON for " + key);
        return;
      }
      await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, value: parsed }),
      });
      await load();
      setEdits((e) => {
        const c = { ...e };
        delete c[key];
        return c;
      });
    } finally {
      setSavingKey(null);
    }
  }

  async function saveWa() {
    setSavingWa(true);
    try {
      await fetch("/api/admin/whatsapp-device", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instance: waInstance.trim(), label: waLabel.trim() }),
      });
      await loadAdminDevice();
      alert("WhatsApp device saved.");
    } finally {
      setSavingWa(false);
    }
  }

  // Generic save for a model_X cascade setting. Serializes the knob's
  // {main, fallbacks[]} into the wire shape:
  //   { main: {provider, model}, fallbacks: [{provider, model}, ...] }
  // Empty main = "fall back to model_auto"; empty fallback rows are
  // skipped so the cascade only walks the configured providers.
  async function saveCascadeKnob(opts: {
    key: string;
    knob: ModelKnobState;
    label: string;
    setSaving: (v: boolean) => void;
    setMsg: (v: string | null) => void;
  }) {
    opts.setSaving(true);
    opts.setMsg(null);
    try {
      const main = opts.knob.main.model.trim();
      const fbs = opts.knob.fallbacks
        .map((f) => ({ provider: f.provider, model: f.model.trim() }))
        .filter((f) => f.model);
      const value: any = {};
      if (main) {
        value.main = { provider: opts.knob.main.provider, model: main };
      }
      if (fbs.length > 0) {
        value.fallbacks = fbs;
      }
      const res = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: opts.key, value }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d?.error || `HTTP ${res.status}`);
      }
      const parts: string[] = [];
      if (main) parts.push(`main: ${opts.knob.main.provider}/${main}`);
      for (let i = 0; i < fbs.length; i++) {
        parts.push(`fb${i + 1}: ${fbs[i].provider}/${fbs[i].model}`);
      }
      opts.setMsg(
        parts.length
          ? `✓ Saved. ${opts.label} → ${parts.join(" → ")}.`
          : `✓ Cleared. ${opts.label} falls back to model_auto.`
      );
      await load();
      setTimeout(() => opts.setMsg(null), 6000);
    } catch (e: any) {
      opts.setMsg(`✗ Save failed: ${e?.message || "unknown"}`);
    } finally {
      opts.setSaving(false);
    }
  }
  function saveQaModel() {
    return saveCascadeKnob({
      key: "model_qa",
      knob: qaKnob,
      label: "Q&A chat",
      setSaving: setSavingQa,
      setMsg: setQaMsg,
    });
  }
  function saveCustomIdeaModel() {
    return saveCascadeKnob({
      key: "model_custom_idea",
      knob: customIdeaKnob,
      label: "Custom Idea",
      setSaving: setSavingCustomIdea,
      setMsg: setCustomIdeaMsg,
    });
  }
  function saveEditorTextModel() {
    return saveCascadeKnob({
      key: "model_editor_text",
      knob: editorTextKnob,
      label: "Editor Text",
      setSaving: setSavingEditorText,
      setMsg: setEditorTextMsg,
    });
  }
  function saveMotionModel() {
    return saveCascadeKnob({
      key: "model_motion",
      knob: motionKnob,
      label: "Motion",
      setSaving: setSavingMotion,
      setMsg: setMotionMsg,
    });
  }
  function saveMotionGuardModel() {
    return saveCascadeKnob({
      key: "model_motion_guard",
      knob: motionGuardKnob,
      label: "Motion Guideline Check",
      setSaving: setSavingMotionGuard,
      setMsg: setMotionGuardMsg,
    });
  }

  // Motion Search (Google) — serialise rows to { providers: [...] }.
  // A row's key is only overwritten when the admin typed a new one; else
  // the saved key is kept (if the row still uses the same provider).
  async function saveMotionSearch() {
    setSavingMotionSearch(true);
    setMotionSearchMsg(null);
    try {
      const providers = motionSearchRows
        .filter((r, i) => i === 0 || r.provider !== "none")
        .map((r) => ({
          provider: r.provider === "none" ? "serper" : r.provider,
          key:
            r.newKey.trim() ||
            (r.savedKey && r.savedProvider === r.provider ? r.savedKey : ""),
        }));
      const res = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: "motion_search",
          value: {
            providers,
            exclude_sites: motionExcludeSites.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
            brand_site_first: motionBrandFirst,
            video_providers: (["pexels", "pixabay"] as const)
              .map((p) => ({ provider: p, key: mediaKeys[p].trim() || savedMediaKeys[p] }))
              .filter((x) => x.key),
            sticker_providers: [...new Set((mediaKeys.giphy.trim() || savedMediaKeys.giphy).split(/[\s,]+/).map((k) => k.trim()).filter(Boolean))]
              .map((key) => ({ provider: "giphy", key })),
          },
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d?.error || `HTTP ${res.status}`);
      }
      const chain = providers
        .map((p) => `${MOTION_SEARCH_LABEL[p.provider]}${p.key ? "" : " (tiada kunci — skip)"}`)
        .join(" → ");
      setMotionSearchMsg(`✓ Saved. ${chain}.`);
      await load();
      setTimeout(() => setMotionSearchMsg(null), 6000);
    } catch (e: any) {
      setMotionSearchMsg(`✗ Save failed: ${e?.message || "unknown"}`);
    } finally {
      setSavingMotionSearch(false);
    }
  }

  // Runs the saved config live via /api/admin/motion-search-test.
  async function testMotionSearch() {
    setTestingMotionSearch(true);
    setMotionSearchTest(null);
    try {
      const r = await fetch("/api/admin/motion-search-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: motionSearchQuery.trim() || undefined }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setMotionSearchTest({ error: d?.error || `HTTP ${r.status}` });
        return;
      }
      setMotionSearchTest(d as MotionSearchTestResult);
    } catch (e: any) {
      setMotionSearchTest({ error: e?.message || "Request failed" });
    } finally {
      setTestingMotionSearch(false);
    }
  }
  function saveViralModel() {
    return saveCascadeKnob({
      key: "model_viral",
      knob: viralKnob,
      label: "Viral Talking Object",
      setSaving: setSavingViralModel,
      setMsg: setViralModelMsg,
    });
  }
  function saveCloneModel() {
    return saveCascadeKnob({
      key: "model_clone",
      knob: cloneKnob,
      label: "Clone",
      setSaving: setSavingClone,
      setMsg: setCloneMsg,
    });
  }
  function saveAutoModel() {
    return saveCascadeKnob({
      key: "model_auto",
      knob: autoKnob,
      label: "Model Auto (universal fallback)",
      setSaving: setSavingAuto,
      setMsg: setAutoMsg,
    });
  }
  // saveGrsai removed — Grsai chat cascade reads the existing p4_key
  // setting now, so there's nothing separate to save here.

  // Saves the fb_capi setting blob. Sent as a single JSON object so the
  // generic /api/admin/settings handler can upsert it like any other key.
  async function saveFbCapi() {
    setSavingFbCapi(true);
    setFbCapiMsg(null);
    try {
      const value: Record<string, any> = {
        enabled: fbCapiEnabled,
      };
      if (fbPixelId.trim()) value.pixel_id = fbPixelId.trim();
      if (fbAccessToken.trim()) value.access_token = fbAccessToken.trim();
      if (fbTestEventCode.trim()) value.test_event_code = fbTestEventCode.trim();
      const res = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "fb_capi", value }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d?.error || `HTTP ${res.status}`);
      }
      setFbCapiMsg("Saved. Ads conversion tracking active.");
      await load();
    } catch (e: any) {
      setFbCapiMsg(`Save failed: ${e?.message || "unknown"}`);
    } finally {
      setSavingFbCapi(false);
    }
  }

  // Keys hidden from the raw category cards because they're either
  // dead/orphan or already exposed via a friendlier dedicated UI above.
  // - price_video_16s: legacy orphan, no code reads it.
  // - rate_*: covered by the Model Pricing card.
  // - seedance_rate / cinema_rate_per_sec: legacy fallbacks for the new
  //   rate_seedance / rate_grok keys; admin shouldn't need to touch them
  //   directly anymore.
  const HIDDEN_KEYS = new Set<string>([
    // Motion renderer endpoint + shared secret (modal_motion.py) — server-only.
    "motion_modal",
    // Motion Search provider keys — dedicated "Motion Search (Google)" card.
    "motion_search",
    // Motion "Buat Iklan" on/off — dedicated "Motion — mod" card.
    "motion_features",
    // Manual Touch 'n Go top-up — edited via the dedicated card above.
    "tng_account",
    "tng_qr_url",
    // ToAPIs out-of-credit alert bookkeeping (lib/toapis-balance.ts).
    "toapis_balance_alert_state",
    "price_video_16s",
    "rate_banana_pro",
    "rate_gpt_image",
    "rate_veo",
    "rate_grok",
    "rate_seedance",
    "rate_happywan",
    "rate_muse2",
    "seedance_rate",
    "cinema_rate_per_sec",
    // Sora 2 rate — exposed via the dedicated "Model Pricing" card above.
    "sora2_rate",
    "rate_gemini",
    "rate_gemini_flash",
    "rate_motion",
    // FB CAPI — exposed via the dedicated "Facebook Conversions API"
    // card above. Hiding the raw JSON because the access_token field is
    // a secret and shouldn't be visible in plain text in the generic list.
    "fb_capi",
    // Per-feature model overrides — each has its own dedicated card.
    // Hidden from raw JSON to prevent two-place conflicting edits.
    "model_qa",
    "model_custom_idea",
    "model_editor_text",
    "model_motion",
    "model_motion_guard",
    "model_viral",
    "model_clone",
    "model_auto",
    // gr_base / gr_key removed — Grsai chat reuses the existing
    // p4_key from the Grsai image-gen client (lib/p4.ts). Admin
    // manages one key total for Grsai across image + chat.
    // Internal cascade state — automatically managed by
    // lib/cascade-rotation.ts (round-robin counters) + the cron worker
    // (last_auto_resubmit_run heartbeat). Admin never needs to edit
    // these manually; if a counter drifts, it self-corrects on the
    // next rotation. Showing them in the raw JSON list creates risk
    // of accidental edits without any upside.
    "video_rotation_counter",
    "video_fallback_counter",
    "grok_rotation_counter",
    "grok_fallback_counter",
    "cinema_rotation_counter",
    "cinema_fallback_counter",
    "sora2_rotation_counter",
    "sora2_fallback_counter",
    "gemini_rotation_counter",
    "gemini_fallback_counter",
    "gemini-flash_rotation_counter",
    "gemini-flash_fallback_counter",
    "seedance_rotation_counter",
    "seedance_fallback_counter",
    "happywan_rotation_counter",
    "happywan_fallback_counter",
    "muse2_rotation_counter",
    "muse2_fallback_counter",
    "image_rotation_counter",
    "image_fallback_counter",
    "last_auto_resubmit_run",
    // Both pricing keys below are noise in the admin UI — credit_topup_price
    // is an unused orphan (only seeded in 0001_init, no code reads it),
    // and credit_costs is consumed only as a fallback for auto_plan /
    // clone_plan reasons in priceFor() with sensible defaults; admin
    // shouldn't need to touch the JSON directly.
    "credit_topup_price",
    "credit_costs",
    // Already exposed via the dedicated "Chrome Extension" card above —
    // editing them as raw JSON in the General section is duplication.
    "extension_version",
    "extension_download_url",
    // All four gen_provider_<asset> rows are controlled by the
    // "AI Generation Providers" card at the top of the page; showing
    // them again as raw JSON in the provider section is duplication.
    "gen_provider_image",
    "gen_provider_video",
    "gen_provider_cinema",
    "gen_provider_seedance",
    // Already exposed via the dedicated "Viral — Talking Object" card.
    "viral_provider",
    "viral_image_model",
    // Already exposed via the dedicated "Affiliate Commission" card.
    "referral_commission_rate",
    "affiliate_signup_credits",
    // All five Storytelling settings have dedicated inputs in the
    // Storytelling card above — raw JSON would just duplicate them
    // and risk inconsistent saves.
    "fairytale_image_model",
    "storytelling_pricing",
    "storytelling_voice_speed",
    "storytelling_provider",
    "storytelling_script_model",
    // OpenRouter base URL + key — exposed via the API Keys card.
    // Raw JSON exposure of the key would leak the secret in the
    // generic list (no password-masking on that input).
    "or_base",
    "or_key",
    // P6 (APIPod) keys — exposed via dedicated APIPod section per
    // slot. Raw JSON would leak the secret + risk per-slot drift.
    "p6_key_a",
    "p6_key_b",
    "p6_key_c",
    "p6_key_d",
    "p6_key_e",
    "p6_key_f",
    "p6_key_g",
    "p6_key_h",
    "p7_key",
    // Per-slot cascade configuration — managed via the Cascade
    // section above (slot count + per-slot provider selectors).
    "video_main_count",
    "video_main_slots",
    "video_fallback_count",
    "video_fallback_slots",
    "image_main_count",
    "image_main_slots",
    "image_fallback_count",
    "image_fallback_slots",
    "grok_main_count",
    "grok_main_slots",
    "grok_fallback_count",
    "grok_fallback_slots",
    "cinema_main_count",
    "cinema_main_slots",
    "cinema_fallback_count",
    "cinema_fallback_slots",
    "sora2_main_count",
    "sora2_main_slots",
    "sora2_fallback_count",
    "sora2_fallback_slots",
    "gemini_main_count",
    "gemini_main_slots",
    "gemini_fallback_count",
    "gemini_fallback_slots",
    "gemini-flash_main_count",
    "gemini-flash_main_slots",
    "gemini-flash_fallback_count",
    "gemini-flash_fallback_slots",
    "seedance_main_count",
    "seedance_main_slots",
    "seedance_fallback_count",
    "seedance_fallback_slots",
    "happywan_main_count",
    "happywan_main_slots",
    "happywan_fallback_count",
    "happywan_fallback_slots",
    "muse2_main_count",
    "muse2_main_slots",
    "muse2_fallback_count",
    "muse2_fallback_slots",
  ]);

  const grouped = useMemo(() => {
    const m = new Map<string, Setting[]>();
    for (const r of rows) {
      if (HIDDEN_KEYS.has(r.key)) continue;
      const cat = r.category || "general";
      if (!m.has(cat)) m.set(cat, []);
      m.get(cat)!.push(r);
    }
    return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [rows]);

  return (
    <div>
      <div className="mb-8">
        <h1 className="font-display font-extrabold text-3xl tracking-tight">
          App Settings
        </h1>
        <p className="text-sm text-[var(--color-text-secondary)] mt-1">
          Edit values directly. Changes apply immediately on next request.
        </p>
      </div>

      <LivehostSettings />

      {/* Main + Fallback Cascade (new architecture).
          Each asset has TWO independent lists with dynamic length:
            - Main slots: round-robin source, walked cyclically
            - Fallback slots: tried in order after all mains fail
          'none' entries are skipped entirely.
          Admin can grow / shrink each list with + / - buttons. */}
      {(() => {
        const assets: Array<{
          asset: "video" | "image" | "grok" | "cinema" | "sora2" | "gemini" | "gemini-flash" | "seedance" | "happywan" | "muse2";
          color: string;
          options: { value: string; label: string }[];
          mainCount: number;
          setMainCount: (n: number) => void;
          fbCount: number;
          setFbCount: (n: number) => void;
          mainSlots: string[];
          setMainSlots: (s: string[]) => void;
          fbSlots: string[];
          setFbSlots: (s: string[]) => void;
        }> = [
          {
            asset: "video",
            color: "#a855f7",
            options: [
              { value: "p1", label: "P1 — GeminiGen" },
              { value: "p2-a", label: "P2 — Crun (key A)" },
              { value: "p2-b", label: "P2 — Crun (key B)" },
              { value: "p5", label: "P5 — APIMart" },
              { value: "p6-a", label: "P6 — APIPod (A)" },
              { value: "p6-b", label: "P6 — APIPod (B)" },
              { value: "p6-c", label: "P6 — APIPod (C)" },
              { value: "p6-d", label: "P6 — APIPod (D)" },
              { value: "p6-e", label: "P6 — APIPod (E)" },
              { value: "p6-f", label: "P6 — APIPod (F)" },
              { value: "p6-g", label: "P6 — APIPod (G)" },
              { value: "p6-h", label: "P6 — APIPod (H)" },
              { value: "none", label: "— None —" },
            ],
            mainCount: videoMainCount,
            setMainCount: setVideoMainCount,
            fbCount: videoFallbackCount,
            setFbCount: setVideoFallbackCount,
            mainSlots: videoMainSlots,
            setMainSlots: (s) => setVideoMainSlots(s as SlotV[]),
            fbSlots: videoFallbackSlots,
            setFbSlots: (s) => setVideoFallbackSlots(s as SlotV[]),
          },
          {
            asset: "image",
            color: "#ec4899",
            options: [
              { value: "p1", label: "P1 — GeminiGen" },
              { value: "p2-a", label: "P2 — Crun (key A)" },
              { value: "p2-b", label: "P2 — Crun (key B)" },
              { value: "p4", label: "P4 — Grsai" },
              { value: "p5", label: "P5 — APIMart" },
              { value: "p6-a", label: "P6 — APIPod (A)" },
              { value: "p6-b", label: "P6 — APIPod (B)" },
              { value: "p6-c", label: "P6 — APIPod (C)" },
              { value: "p6-d", label: "P6 — APIPod (D)" },
              { value: "p6-e", label: "P6 — APIPod (E)" },
              { value: "p6-f", label: "P6 — APIPod (F)" },
              { value: "p6-g", label: "P6 — APIPod (G)" },
              { value: "p6-h", label: "P6 — APIPod (H)" },
              { value: "none", label: "— None —" },
            ],
            mainCount: imageMainCount,
            setMainCount: setImageMainCount,
            fbCount: imageFallbackCount,
            setFbCount: setImageFallbackCount,
            mainSlots: imageMainSlots,
            setMainSlots: (s) => setImageMainSlots(s as SlotI[]),
            fbSlots: imageFallbackSlots,
            setFbSlots: (s) => setImageFallbackSlots(s as SlotI[]),
          },
          {
            asset: "grok",
            color: "#fb923c",
            options: [
              { value: "p10", label: "P10 — ToAPIs (Grok 1.5) ★" },
              { value: "p1", label: "P1 — GeminiGen" },
              { value: "p2-a", label: "P2 — Crun (key A)" },
              { value: "p2-b", label: "P2 — Crun (key B)" },
              { value: "p5", label: "P5 — APIMart" },
              { value: "p6-a", label: "P6 — APIPod (A)" },
              { value: "p6-b", label: "P6 — APIPod (B)" },
              { value: "p6-c", label: "P6 — APIPod (C)" },
              { value: "p6-d", label: "P6 — APIPod (D)" },
              { value: "p6-e", label: "P6 — APIPod (E)" },
              { value: "p6-f", label: "P6 — APIPod (F)" },
              { value: "p6-g", label: "P6 — APIPod (G)" },
              { value: "p6-h", label: "P6 — APIPod (H)" },
              { value: "none", label: "— None —" },
            ],
            mainCount: grokMainCount,
            setMainCount: setGrokMainCount,
            fbCount: grokFallbackCount,
            setFbCount: setGrokFallbackCount,
            mainSlots: grokMainSlots,
            setMainSlots: (s) => setGrokMainSlots(s as SlotV[]),
            fbSlots: grokFallbackSlots,
            setFbSlots: (s) => setGrokFallbackSlots(s as SlotV[]),
          },
          {
            asset: "cinema",
            color: "#22d3ee",
            options: [
              { value: "p1", label: "P1 — GeminiGen" },
              { value: "p2-a", label: "P2 — Crun (key A)" },
              { value: "p2-b", label: "P2 — Crun (key B)" },
              { value: "p5", label: "P5 — APIMart" },
              { value: "p6-a", label: "P6 — APIPod (A)" },
              { value: "p6-b", label: "P6 — APIPod (B)" },
              { value: "p6-c", label: "P6 — APIPod (C)" },
              { value: "p6-d", label: "P6 — APIPod (D)" },
              { value: "p6-e", label: "P6 — APIPod (E)" },
              { value: "p6-f", label: "P6 — APIPod (F)" },
              { value: "p6-g", label: "P6 — APIPod (G)" },
              { value: "p6-h", label: "P6 — APIPod (H)" },
              { value: "none", label: "— None —" },
            ],
            mainCount: cinemaMainCount,
            setMainCount: setCinemaMainCount,
            fbCount: cinemaFallbackCount,
            setFbCount: setCinemaFallbackCount,
            mainSlots: cinemaMainSlots,
            setMainSlots: (s) => setCinemaMainSlots(s as SlotV[]),
            fbSlots: cinemaFallbackSlots,
            setFbSlots: (s) => setCinemaFallbackSlots(s as SlotV[]),
          },
          {
            // Sora 2 (OpenAI) cascade — APIPod-only model. We expose the
            // full p6-a..h pool plus non-p6 options for forward compat
            // (if APIMart/Crun add Sora 2 later, admin can switch
            // without a code change), but realistically only p6 keys
            // will actually accept sora-2-vip today.
            asset: "sora2",
            color: "#4ade80", // light green — matches Sora 2 tab theme
            options: [
              { value: "p1", label: "P1 — GeminiGen" },
              { value: "p2-a", label: "P2 — Crun (key A)" },
              { value: "p2-b", label: "P2 — Crun (key B)" },
              { value: "p5", label: "P5 — APIMart" },
              { value: "p6-a", label: "P6 — APIPod (A)" },
              { value: "p6-b", label: "P6 — APIPod (B)" },
              { value: "p6-c", label: "P6 — APIPod (C)" },
              { value: "p6-d", label: "P6 — APIPod (D)" },
              { value: "p6-e", label: "P6 — APIPod (E)" },
              { value: "p6-f", label: "P6 — APIPod (F)" },
              { value: "p6-g", label: "P6 — APIPod (G)" },
              { value: "p6-h", label: "P6 — APIPod (H)" },
              { value: "none", label: "— None —" },
            ],
            mainCount: sora2MainCount,
            setMainCount: setSora2MainCount,
            fbCount: sora2FallbackCount,
            setFbCount: setSora2FallbackCount,
            mainSlots: sora2MainSlots,
            setMainSlots: (s) => setSora2MainSlots(s as SlotV[]),
            fbSlots: sora2FallbackSlots,
            setFbSlots: (s) => setSora2FallbackSlots(s as SlotV[]),
          },
          {
            // GeminiOmni cascade — Crun is the primary backend (p2-a /
            // p2-b). VIDEO_ALLOWED is the same pool other video assets
            // use; non-p2 slots will fail at create today (Crun is the
            // only host) but the option list stays consistent so admin
            // can wire in a second provider later without code changes.
            asset: "gemini",
            color: "#06b6d4", // cyan — matches GeminiOmni chip theme
            options: [
              { value: "p10", label: "P10 — ToAPIs (Omni 1.2) ★" },
              { value: "p1", label: "P1 — GeminiGen" },
              { value: "p2-a", label: "P2 — Crun (key A)" },
              { value: "p2-b", label: "P2 — Crun (key B)" },
              { value: "p5", label: "P5 — APIMart" },
              { value: "p6-a", label: "P6 — APIPod (A)" },
              { value: "p6-b", label: "P6 — APIPod (B)" },
              { value: "p6-c", label: "P6 — APIPod (C)" },
              { value: "p6-d", label: "P6 — APIPod (D)" },
              { value: "p6-e", label: "P6 — APIPod (E)" },
              { value: "p6-f", label: "P6 — APIPod (F)" },
              { value: "p6-g", label: "P6 — APIPod (G)" },
              { value: "p6-h", label: "P6 — APIPod (H)" },
              { value: "none", label: "— None —" },
            ],
            mainCount: geminiMainCount,
            setMainCount: setGeminiMainCount,
            fbCount: geminiFallbackCount,
            setFbCount: setGeminiFallbackCount,
            mainSlots: geminiMainSlots,
            setMainSlots: (s) => setGeminiMainSlots(s as SlotV[]),
            fbSlots: geminiFallbackSlots,
            setFbSlots: (s) => setGeminiFallbackSlots(s as SlotV[]),
          },
          {
            // Gemini Omni Flash 1.1 cascade — APIPod (p6) only, its own pool so
            // admin rotates it independently of the (Crun-based) GeminiOmni pool.
            asset: "gemini-flash",
            color: "#22d3ee", // cyan — matches the Omni Flash chip theme
            options: [
              { value: "p6-a", label: "P6 — APIPod (A)" },
              { value: "p6-b", label: "P6 — APIPod (B)" },
              { value: "p6-c", label: "P6 — APIPod (C)" },
              { value: "p6-d", label: "P6 — APIPod (D)" },
              { value: "p6-e", label: "P6 — APIPod (E)" },
              { value: "p6-f", label: "P6 — APIPod (F)" },
              { value: "p6-g", label: "P6 — APIPod (G)" },
              { value: "p6-h", label: "P6 — APIPod (H)" },
              { value: "none", label: "— None —" },
            ],
            mainCount: geminiFlashMainCount,
            setMainCount: setGeminiFlashMainCount,
            fbCount: geminiFlashFallbackCount,
            setFbCount: setGeminiFlashFallbackCount,
            mainSlots: geminiFlashMainSlots,
            setMainSlots: (s) => setGeminiFlashMainSlots(s as SlotV[]),
            fbSlots: geminiFlashFallbackSlots,
            setFbSlots: (s) => setGeminiFlashFallbackSlots(s as SlotV[]),
          },
          {
            // Seedance cascade — Original Video's Seedance 2.5 Flash runs on P10 (ToAPIs) since 2026-12-12; the
            // other slots serve older Seedance variants (P7 2.0 mini, P6 2.0 mini lite, P2 2.0 fast).
            asset: "seedance",
            color: "#f43f5e", // rose — matches the Seedance chip theme
            options: [
              { value: "p10", label: "P10 — ToAPIs (Seedance 2.5 Flash) ★" },
              { value: "p7", label: "P7 — PixelByte (Seedance 2.0 mini, NO face filter)" },
              { value: "p1", label: "P1 — GeminiGen" },
              { value: "p2-a", label: "P2 — Crun (key A)" },
              { value: "p2-b", label: "P2 — Crun (key B)" },
              { value: "p5", label: "P5 — APIMart" },
              { value: "p6-a", label: "P6 — APIPod (A)" },
              { value: "p6-b", label: "P6 — APIPod (B)" },
              { value: "p6-c", label: "P6 — APIPod (C)" },
              { value: "p6-d", label: "P6 — APIPod (D)" },
              { value: "p6-e", label: "P6 — APIPod (E)" },
              { value: "p6-f", label: "P6 — APIPod (F)" },
              { value: "p6-g", label: "P6 — APIPod (G)" },
              { value: "p6-h", label: "P6 — APIPod (H)" },
              { value: "none", label: "— None —" },
            ],
            mainCount: seedanceMainCount,
            setMainCount: setSeedanceMainCount,
            fbCount: seedanceFallbackCount,
            setFbCount: setSeedanceFallbackCount,
            mainSlots: seedanceMainSlots,
            setMainSlots: (s) => setSeedanceMainSlots(s as SlotV[]),
            fbSlots: seedanceFallbackSlots,
            setFbSlots: (s) => setSeedanceFallbackSlots(s as SlotV[]),
          },
          {
            // HappyWan (Original Video, 2026-12-12) — only ToAPIs sells it.
            asset: "happywan",
            color: "#10b981", // emerald — matches the HappyWan chip theme
            options: [
              { value: "p10", label: "P10 — ToAPIs (HappyWan) ★" },
              { value: "none", label: "— None —" },
            ],
            mainCount: happywanMainCount,
            setMainCount: setHappywanMainCount,
            fbCount: happywanFallbackCount,
            setFbCount: setHappywanFallbackCount,
            mainSlots: happywanMainSlots,
            setMainSlots: (s) => setHappywanMainSlots(s as SlotV[]),
            fbSlots: happywanFallbackSlots,
            setFbSlots: (s) => setHappywanFallbackSlots(s as SlotV[]),
          },
          {
            // Muse 2 (Original Video, 2026-12-28) — ToAPIs only.
            asset: "muse2",
            color: "#6366f1", // indigo — matches the Muse 2 chip theme
            options: [
              { value: "p10", label: "P10 — ToAPIs (Muse 2) ★" },
              { value: "none", label: "— None —" },
            ],
            mainCount: muse2MainCount,
            setMainCount: setMuse2MainCount,
            fbCount: muse2FallbackCount,
            setFbCount: setMuse2FallbackCount,
            mainSlots: muse2MainSlots,
            setMainSlots: (s) => setMuse2MainSlots(s as SlotV[]),
            fbSlots: muse2FallbackSlots,
            setFbSlots: (s) => setMuse2FallbackSlots(s as SlotV[]),
          },
        ];
        return (
          <div className="card p-6 mb-6 border-2 border-emerald-200 bg-emerald-50/40">
            <div className="flex items-center gap-2 mb-1">
              <Cpu className="w-5 h-5 text-emerald-600" />
              <h2 className="font-display font-bold text-lg">Cascade — Main + Fallback</h2>
            </div>
            <p className="text-sm text-[var(--color-text-secondary)] mb-4">
              Each task starts at a round-robin position in MAIN. If it fails,
              walks remaining mains, then all fallbacks in order. 'None' rows
              are skipped. + / − adjusts each list independently.
            </p>
            {assets.map((a) => (
              <div key={a.asset} className="mb-5 pb-5 border-b border-[var(--color-border)] last:border-0">
                <div className="text-xs font-mono uppercase tracking-widest font-bold mb-3" style={{ color: a.color }}>
                  {a.asset.toUpperCase()} CASCADE
                </div>

                {/* Main slots */}
                <div className="mb-3">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="text-[10px] font-mono uppercase tracking-wider opacity-70">
                      Main ({a.mainCount} slots) — round-robin source
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const n = Math.max(1, a.mainCount - 1);
                        a.setMainCount(n);
                        a.setMainSlots(a.mainSlots.slice(0, n));
                      }}
                      className="text-[10px] px-1.5 rounded font-bold"
                      style={{ background: "#e5e7eb", color: "#374151" }}
                    >
                      −
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const n = Math.min(50, a.mainCount + 1);
                        a.setMainCount(n);
                        a.setMainSlots([...a.mainSlots, "none"]);
                      }}
                      className="text-[10px] px-1.5 rounded font-bold"
                      style={{ background: "#e5e7eb", color: "#374151" }}
                    >
                      +
                    </button>
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                    {Array.from({ length: a.mainCount }).map((_, i) => (
                      <select
                        key={`${a.asset}-main-${i}`}
                        value={a.mainSlots[i] || "none"}
                        onChange={(e) => {
                          const next = [...a.mainSlots];
                          next[i] = e.target.value;
                          a.setMainSlots(next);
                        }}
                        className="input text-[11px]"
                        style={{ color: "white" }}
                      >
                        {a.options.map((o) => (
                          <option key={o.value} value={o.value}>{o.label}</option>
                        ))}
                      </select>
                    ))}
                  </div>
                </div>

                {/* Fallback slots */}
                <div className="mb-3">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="text-[10px] font-mono uppercase tracking-wider opacity-70">
                      Fallback ({a.fbCount} slots) — tried after all mains fail
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const n = Math.max(1, a.fbCount - 1);
                        a.setFbCount(n);
                        a.setFbSlots(a.fbSlots.slice(0, n));
                      }}
                      className="text-[10px] px-1.5 rounded font-bold"
                      style={{ background: "#e5e7eb", color: "#374151" }}
                    >
                      −
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const n = Math.min(50, a.fbCount + 1);
                        a.setFbCount(n);
                        a.setFbSlots([...a.fbSlots, "none"]);
                      }}
                      className="text-[10px] px-1.5 rounded font-bold"
                      style={{ background: "#e5e7eb", color: "#374151" }}
                    >
                      +
                    </button>
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                    {Array.from({ length: a.fbCount }).map((_, i) => (
                      <select
                        key={`${a.asset}-fb-${i}`}
                        value={a.fbSlots[i] || "none"}
                        onChange={(e) => {
                          const next = [...a.fbSlots];
                          next[i] = e.target.value;
                          a.setFbSlots(next);
                        }}
                        className="input text-[11px]"
                        style={{ color: "white" }}
                      >
                        {a.options.map((o) => (
                          <option key={o.value} value={o.value}>{o.label}</option>
                        ))}
                      </select>
                    ))}
                  </div>
                </div>

                <button
                  onClick={() => void saveMainFallback(a.asset)}
                  disabled={savingMfSlots === a.asset}
                  className="btn-primary text-xs disabled:opacity-50"
                >
                  {savingMfSlots === a.asset ? (
                    <Loader2 className="w-3 h-3 animate-spin inline" />
                  ) : (
                    <Save className="w-3 h-3 inline" />
                  )}{" "}
                  Save {a.asset} cascade
                </button>
              </div>
            ))}
            {mfSlotsMsg && (
              <div className="text-xs mt-2" style={{ color: mfSlotsMsg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                {mfSlotsMsg}
              </div>
            )}
          </div>
        );
      })()}

      {/* Per-model pricing — one editable knob per generation model so
          admin can tune costs without editing JSON. Values persist as
          app_settings rows (rate_<model>); priceFor() reads them with
          plan-tier fallback so unset fields keep working as before. */}
      <div className="card p-6 mb-6 border-2 border-violet-100 bg-violet-50/40">
        <div className="flex items-center gap-2 mb-1">
          <Package className="w-5 h-5 text-violet-600" />
          <h2 className="font-display font-bold text-lg">Model Pricing</h2>
        </div>
        <p className="text-xs text-[var(--color-text-secondary)] mb-4">
          Per-model rates for image and video generation. RM (Malaysian Ringgit). Changes apply to new generations immediately.
        </p>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <ImageIcon className="w-3.5 h-3.5" /> Banana Pro <span className="text-[10px] font-normal text-[var(--color-text-muted)]">/ image</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateBananaPro}
                onChange={(e) => setRateBananaPro(e.target.value)}
                className="input !pl-10"
                placeholder="0.15"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <ImageIcon className="w-3.5 h-3.5" /> GPT Image <span className="text-[10px] font-normal text-[var(--color-text-muted)]">/ image</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateGptImage}
                onChange={(e) => setRateGptImage(e.target.value)}
                className="input !pl-10"
                placeholder="0.30"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Video className="w-3.5 h-3.5" /> Veo 8s <span className="text-[10px] font-normal text-[var(--color-text-muted)]">/ video</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateVeo8}
                onChange={(e) => setRateVeo8(e.target.value)}
                className="input !pl-10"
                placeholder="0.40"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Video className="w-3.5 h-3.5" /> Veo 16s <span className="text-[10px] font-normal text-[var(--color-text-muted)]">/ video</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateVeo16}
                onChange={(e) => setRateVeo16(e.target.value)}
                className="input !pl-10"
                placeholder="0.80"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> Grok <span className="text-[10px] font-normal text-[var(--color-text-muted)]">(Story) / second</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateGrok}
                onChange={(e) => setRateGrok(e.target.value)}
                className="input !pl-10"
                placeholder="0.10"
              />
            </div>
          </div>
          {/* Sora 2 (OpenAI via APIPod) — per-second rate. Used by:
              standalone Sora 2 tab + Auto Content when Sora 2 picker
              selected. Defaults to 0.20/sec (~2x Grok rate per APIPod
              docs: "more stable but higher unit price"). */}
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> Sora 2 <span className="text-[10px] font-normal text-[var(--color-text-muted)]">(OpenAI) / second</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateSora2}
                onChange={(e) => setRateSora2(e.target.value)}
                className="input !pl-10"
                placeholder="0.20"
              />
            </div>
          </div>
          {/* GeminiOmni (Google via Crun) — flat per-10s-video rate.
              Original Video tab fixes duration at 10s + resolution at
              1080p so admin only sets one number. Default RM 0.40 mirrors
              Veo's 8s rate (Gemini's compute footprint is similar). */}
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> GeminiOmni <span className="text-[10px] font-normal text-[var(--color-text-muted)]">(Google) / 10s video</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateGemini}
                onChange={(e) => setRateGemini(e.target.value)}
                className="input !pl-10"
                placeholder="0.40"
              />
            </div>
          </div>
          {/* Gemini Omni Flash 1.1 (APIPod p6) — PER-SECOND rate (duration is
              selectable 4/6/8/10, so cost = rate × duration). */}
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> Omni Flash <span className="text-[10px] font-normal text-[var(--color-text-muted)]">(Gemini 1.1) / second</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateGeminiFlash}
                onChange={(e) => setRateGeminiFlash(e.target.value)}
                className="input !pl-10"
                placeholder="0.05"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> Seedance 2.5 Flash <span className="text-[10px] font-normal text-[var(--color-text-muted)]">/ second (cost ≈ RM0.625)</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateSeedance}
                onChange={(e) => setRateSeedance(e.target.value)}
                className="input !pl-10"
                placeholder="0.76"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> HappyWan <span className="text-[10px] font-normal text-[var(--color-text-muted)]">/ second (cost ≈ RM0.328)</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateHappyWan}
                onChange={(e) => setRateHappyWan(e.target.value)}
                className="input !pl-10"
                placeholder="0.40"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> Muse 2 <span className="text-[10px] font-normal text-[var(--color-text-muted)]">/ second (cost ≈ RM0.049)</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateMuse2}
                onChange={(e) => setRateMuse2(e.target.value)}
                className="input !pl-10"
                placeholder="0.06"
              />
            </div>
          </div>
          {/* Motion (Buat Iklan + Edit Video) — PER-SECOND rate of the output
              video, so cost = rate × duration (recomputed at settle). */}
          <div>
            <label className="block text-xs font-mono uppercase tracking-wider text-[var(--color-text-muted)] font-bold mb-1.5 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> Motion — RM per saat video
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rateMotion}
                onChange={(e) => setRateMotion(e.target.value)}
                className="input !pl-10"
                placeholder="0.05"
              />
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3 mt-5">
          <button
            type="button"
            onClick={() => void saveModelRates()}
            disabled={savingRates}
            className="px-5 py-2 rounded-lg bg-violet-600 text-white font-bold text-sm hover:bg-violet-700 disabled:opacity-50 flex items-center gap-2"
          >
            {savingRates && <Loader2 className="w-4 h-4 animate-spin" />}
            <Save className="w-4 h-4" /> Save Rates
          </button>
          {ratesMsg && (
            <span className="text-xs text-emerald-700 font-semibold">{ratesMsg}</span>
          )}
        </div>
      </div>

      <KlingSettings />

      {/* Storytelling (fairytale) image generator — dedicated card so admin
          can pick which Crun.ai model is used to render the 10 scene images
          + override the per-image rate. Falls back to global image_default
          + rate_<model> when both are blank. */}
      <div className="card p-6 mb-6 border-2 border-purple-100 bg-purple-50/40">
        <div className="flex items-center gap-2 mb-1">
          <ImageIcon className="w-5 h-5 text-purple-600" />
          <h2 className="font-display font-bold text-lg">Storytelling — Scene Images</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Pick the image model the Storytelling wizard uses for each scene
          + per-image cost override. Provider is decided by the Cascade
          Slot Rotation at the top of this page.
        </p>

        <div className="grid md:grid-cols-2 gap-4 mb-3">
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
              Image Model
            </label>
            <select
              value={storytellingModel}
              onChange={(e) => setStorytellingModel(e.target.value)}
              className="input"
              style={{ color: "white" }}
            >
              {/* Inline option styles so text stays readable on the
                  browser's native dropdown panel regardless of theme. */}
              <option value=""                style={{ color: "#1a1a1a", background: "white" }}>— use global default —</option>
              <option value="z-image"         style={{ color: "#1a1a1a", background: "white" }}>z-image (Alibaba — fastest, cheapest)</option>
              <option value="nano-banana-v2"  style={{ color: "#1a1a1a", background: "white" }}>nano-banana (Google — balanced)</option>
              <option value="nano-banana-pro" style={{ color: "#1a1a1a", background: "white" }}>nano-banana-pro (Google — best quality)</option>
              <option value="gpt-image-2"     style={{ color: "#1a1a1a", background: "white" }}>gpt-image-2 (OpenAI — most expensive)</option>
            </select>
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              Currently active: <strong>{storytellingModel || "global default (likely nano-banana-pro)"}</strong>
            </p>
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
              Per-image rate
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={storytellingPerImage}
                onChange={(e) => setStorytellingPerImage(e.target.value)}
                className="input !pl-10"
                placeholder="0.07"
              />
            </div>
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              Charged per scene image (slide_count × this rate).
            </p>
          </div>
        </div>
        {/* AI script model — INDEPENDENT from Auto Content's model_auto.
            Storytelling script gen demands a strong JSON producer (12
            scenes × ~800 chars each = 6-10K output tokens, strict
            schema), so admin sets a dedicated model here. Empty falls
            back to model_auto for backward compat. Free-text input so
            admin can paste any OpenRouter model id without waiting
            for a code change to add it to a dropdown. */}
        <div className="grid grid-cols-1 gap-4 mb-3 mt-3">
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
              AI Script Model (independent from Auto Content)
            </label>
            <input
              type="text"
              value={storytellingScriptModel}
              onChange={(e) => setStorytellingScriptModel(e.target.value)}
              placeholder="e.g. google/gemini-3.1-pro, anthropic/claude-haiku-4-5, openai/gpt-5.4"
              className="input"
              style={{ color: "white" }}
            />
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              {storytellingScriptModel.trim()
                ? <>Currently active: <strong>{storytellingScriptModel.trim()}</strong></>
                : <>Empty = falls back to <strong>model_auto</strong> (shared with Auto Content). Set this when Storytelling script gen fails with &quot;invalid JSON&quot; — Flash-Lite-tier models often truncate the 6–10K token JSON. Use a stronger model (gemini-3.1-pro / claude-haiku-4-5 / gpt-5.4) here without making Auto Content more expensive.</>
              }
            </p>
          </div>
        </div>
        <div className="grid md:grid-cols-2 gap-4 mb-3 mt-3">
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
              Per-second audio rate
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">RM</span>
              <input
                type="number"
                min="0"
                step="0.001"
                value={storytellingPerAudioSec}
                onChange={(e) => setStorytellingPerAudioSec(e.target.value)}
                className="input !pl-10"
                placeholder="0.02"
              />
            </div>
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              Charged per second of MiniMax narration
              (sec/slide × slide_count × this rate).
            </p>
          </div>
          <div className="text-xs text-[var(--color-text-secondary)] flex items-end pb-1">
            <div>
              <div className="font-bold text-[var(--color-text-primary)] mb-1">Example</div>
              <div className="font-mono">10 slides × 5s each, 0.07 + 0.02:</div>
              <div className="font-mono opacity-80">
                (0.07 × 10) + (0.02 × 5 × 10) = <strong>RM 1.70</strong>
              </div>
            </div>
          </div>
        </div>

        {/* Narration playback speed — admin-tunable. AI Call uses 1.2x;
            slow-listeners may prefer 1.0; fast-scrollers might want 1.3.
            Applied client-side in live preview AND server-side in Modal
            ffmpeg merge — TTS itself always synthesizes at 1.0x natural
            speed so the cached MP3 stays reusable across speed changes. */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
          <div>
            <label className="block text-xs font-bold text-[var(--color-text-secondary)] mb-1.5">
              Narration playback speed
            </label>
            <div className="relative">
              <input
                type="number"
                min="0.5"
                max="2.0"
                step="0.05"
                value={storytellingVoiceSpeed}
                onChange={(e) => setStorytellingVoiceSpeed(e.target.value)}
                className="input !pr-8"
                placeholder="1.2"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">
                x
              </span>
            </div>
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              Range 0.5–2.0. Default 1.2x (matches AI Call). 1.0 = natural.
              Applies to live preview + final video; TTS is always
              cached at natural speed so changes are zero-cost.
            </p>
          </div>
          <div className="text-xs text-[var(--color-text-secondary)] flex items-end pb-1">
            <div>
              <div className="font-bold text-[var(--color-text-primary)] mb-1">Tip</div>
              <div>1.0 = natural pace (slower, breathing room)</div>
              <div>1.2 = energetic (recommended for short-form)</div>
              <div>1.5 = rushed (use sparingly for hooks)</div>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3 mt-5">
          <button
            type="button"
            onClick={() => void saveStorytellingSettings()}
            disabled={savingStorytelling}
            className="px-5 py-2 rounded-lg bg-purple-600 text-white font-bold text-sm hover:bg-purple-700 disabled:opacity-50 flex items-center gap-2"
          >
            {savingStorytelling && <Loader2 className="w-4 h-4 animate-spin" />}
            <Save className="w-4 h-4" /> Save Storytelling Settings
          </button>
          {storytellingMsg && (
            <span className="text-xs text-emerald-700 font-semibold">{storytellingMsg}</span>
          )}
        </div>
      </div>

      {/* Viral (Talking Object) — dedicated card so admin can pick the
          backend provider + image model the Talking Object pipeline uses
          for the start-frame banana-pro image. Independent from global
          image_default so Viral can run on a different model than the
          Image / Storytelling tabs. */}
      <div className="card p-6 mb-6 border-2 border-pink-100 bg-pink-50/40">
        <div className="flex items-center gap-2 mb-1">
          <Film className="w-5 h-5 text-pink-600" />
          <h2 className="font-display font-bold text-lg">Viral — Talking Object</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Pick the image model the Talking Object pipeline uses for the
          start-frame image. Provider is decided by the Cascade Slot
          Rotation at the top of this page.
        </p>

        <div className="mb-3">
          <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
            Image Model
          </label>
          <select
            value={viralImageModel}
            onChange={(e) => setViralImageModel(e.target.value)}
            className="input"
            style={{ color: "white" }}
          >
            <option value=""                  style={{ color: "#1a1a1a", background: "white" }}>— use global default —</option>
            {/* Cross-provider models */}
            <option value="nano-banana-pro"   style={{ color: "#1a1a1a", background: "white" }}>nano-banana-pro (Google — best quality, P2 + P3)</option>
            {/* P3 / Mountsea exclusive (nano-banana-2 = no "v") */}
            <option value="nano-banana-2"     style={{ color: "#1a1a1a", background: "white" }}>nano-banana-2 (Mountsea — P3 only)</option>
            <option value="nano-banana-fast"  style={{ color: "#1a1a1a", background: "white" }}>nano-banana-fast (Mountsea — P3 only, cheap+fast)</option>
            {/* P2 / Crun exclusive */}
            <option value="z-image"           style={{ color: "#1a1a1a", background: "white" }}>z-image (Alibaba — P2 only, fastest+cheapest)</option>
            <option value="nano-banana-v2"    style={{ color: "#1a1a1a", background: "white" }}>nano-banana-v2 (Google via Crun — P2 only, balanced)</option>
            <option value="gpt-image-2"       style={{ color: "#1a1a1a", background: "white" }}>gpt-image-2 (OpenAI — P2 only, most expensive)</option>
          </select>
          <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
            Currently active: <strong>{viralImageModel || "global default (likely nano-banana-pro)"}</strong>
          </p>
        </div>

        <div className="flex items-center gap-3 mt-5">
          <button
            type="button"
            onClick={() => void saveViralSettings()}
            disabled={savingViral}
            className="px-5 py-2 rounded-lg bg-pink-600 text-white font-bold text-sm hover:bg-pink-700 disabled:opacity-50 flex items-center gap-2"
          >
            {savingViral && <Loader2 className="w-4 h-4 animate-spin" />}
            <Save className="w-4 h-4" /> Save Viral Settings
          </button>
          {viralMsg && (
            <span className="text-xs text-emerald-700 font-semibold">{viralMsg}</span>
          )}
        </div>
      </div>

      {/* Affiliate commission rate — % of every paid subscription that
          gets paid out to the referrer. Read by the payment webhook
          handlers. Applies only to type=subscription / checkout_signup;
          credit pack topups do NOT earn commission. */}
      <div className="card p-6 mb-6 border-2 border-rose-100 bg-rose-50/40">
        <div className="flex items-center gap-2 mb-1">
          <Package className="w-5 h-5 text-rose-600" />
          <h2 className="font-display font-bold text-lg">Affiliate Commission</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Percentage of every subscription payment paid out to the referrer.
          Applies to first purchase + every renewal. Topups don't earn commission.
        </p>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
              Commission rate
            </label>
            <div className="relative">
              <input
                type="number"
                min="0"
                max="100"
                step="0.5"
                value={referralRate}
                onChange={(e) => setReferralRate(e.target.value)}
                className="input !pr-8"
                placeholder="20"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">
                %
              </span>
            </div>
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              Default 20%. Clamped 0–100. Change applies to the NEXT paid
              subscription — in-flight payments use whatever rate was
              active when they were created.
            </p>
          </div>
          <div className="text-xs text-[var(--color-text-secondary)] flex items-end pb-1">
            <div>
              <div className="font-bold text-[var(--color-text-primary)] mb-1">Example</div>
              <div className="font-mono">User pays RM 75 subscription:</div>
              <div className="font-mono opacity-80">
                referrer earns RM {((Number(referralRate) || 20) * 0.75).toFixed(2)}
              </div>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3 mt-5">
          <button
            type="button"
            onClick={() => void saveReferralRate()}
            disabled={savingReferral}
            className="px-5 py-2 rounded-lg bg-rose-600 text-white font-bold text-sm hover:bg-rose-700 disabled:opacity-50 flex items-center gap-2"
          >
            {savingReferral && <Loader2 className="w-4 h-4 animate-spin" />}
            <Save className="w-4 h-4" /> Save Commission Rate
          </button>
          {referralMsg && (
            <span className="text-xs text-emerald-700 font-semibold">{referralMsg}</span>
          )}
        </div>
      </div>

      {/* Affiliate Signup Credits — how many free credits to grant when
          an affiliate application is approved. Read by
          /api/admin/affiliate at approval time. Default 10. */}
      <div className="card p-6 mb-6 border-2 border-amber-100 bg-amber-50/40">
        <div className="flex items-center gap-2 mb-1">
          <Package className="w-5 h-5 text-amber-600" />
          <h2 className="font-display font-bold text-lg">Affiliate Signup Bonus</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Free credits granted to each NEWLY-approved affiliate. They land
          on Pro Plan for 30 days and start with this credit balance. Set
          to 0 to disable the bonus.
        </p>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
              Credits on approval
            </label>
            <div className="relative">
              <input
                type="number"
                min="0"
                max="10000"
                step="1"
                value={affiliateCredits}
                onChange={(e) => setAffiliateCredits(e.target.value)}
                className="input !pr-16"
                placeholder="10"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[var(--color-text-muted)]">
                credits
              </span>
            </div>
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              Default 10. Clamped 0–10000. Only NEW approvals from now on
              are affected — already-approved affiliates keep whatever
              balance they have.
            </p>
          </div>
          <div className="text-xs text-[var(--color-text-secondary)] flex items-end pb-1">
            <div>
              <div className="font-bold text-[var(--color-text-primary)] mb-1">Worth</div>
              <div className="font-mono">
                1 credit = RM 1 of generations
              </div>
              <div className="font-mono opacity-80">
                {Number(affiliateCredits) || 10} credits ≈ RM {Number(affiliateCredits) || 10} of value
              </div>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3 mt-5">
          <button
            type="button"
            onClick={() => void saveAffiliateCredits()}
            disabled={savingAffiliateCredits}
            className="px-5 py-2 rounded-lg bg-amber-600 text-white font-bold text-sm hover:bg-amber-700 disabled:opacity-50 flex items-center gap-2"
          >
            {savingAffiliateCredits && <Loader2 className="w-4 h-4 animate-spin" />}
            <Save className="w-4 h-4" /> Save Signup Bonus
          </button>
          {affiliateCreditsMsg && (
            <span className="text-xs text-emerald-700 font-semibold">{affiliateCreditsMsg}</span>
          )}
        </div>
      </div>

      {/* Chrome Extension settings — dedicated card so admin can rotate
          the version + download URL the extension reads. The extension
          calls /api/extension/verify on launch; if its bundled version
          doesn't match this, it tells the user to update. */}
      {/* Touch 'n Go manual top-up — account + QR shown to clients. */}
      <div className="card p-6 mb-6 border-2 border-amber-200 bg-amber-50/40">
        <div className="flex items-center gap-2 mb-1">
          <Wallet className="w-5 h-5 text-amber-600" />
          <h2 className="font-display font-bold text-lg">Touch &apos;n Go Top-Up (manual)</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          <b>Tidak digunakan sejak 2026-11-20</b> — client bayar top-up &amp; langganan melalui
          CHIP (FPX / DuitNow QR), kredit masuk automatik. Butiran TnG di bawah hanya untuk
          rujukan; permohonan TnG lama masih boleh di-approve di Transactions.
        </p>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">TnG Account Number</label>
            <input value={tngNumber} onChange={(e) => setTngNumber(e.target.value)} placeholder="e.g. 0123456789" className="input" autoComplete="off" />
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mt-3 mb-2">Holder Name</label>
            <input value={tngName} onChange={(e) => setTngName(e.target.value)} placeholder="e.g. AHMAD BIN ALI" className="input" autoComplete="off" />
          </div>
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">QR Code Image</label>
            {tngQr ? (
              <img src={tngQr} alt="TnG QR" className="w-40 h-40 object-contain rounded-lg border border-[var(--color-border)] bg-white mb-2" />
            ) : (
              <div className="w-40 h-40 rounded-lg border border-dashed border-[var(--color-border)] flex items-center justify-center text-[10px] text-[var(--color-text-muted)] mb-2">No QR yet</div>
            )}
            <label className="btn-secondary cursor-pointer inline-flex items-center gap-2 text-xs">
              {uploadingQr ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              {tngQr ? "Replace QR" : "Upload QR"}
              <input type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadTngQr(f); }} />
            </label>
          </div>
        </div>
        <button onClick={saveTng} disabled={savingTng} className="btn-primary disabled:opacity-50 mt-4">
          {savingTng ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Save TnG details
        </button>
        {tngMsg && <div className="text-xs mt-2 text-emerald-700">{tngMsg}</div>}
      </div>

      {/* p7 (PixelByte) — Seedance 2.0 mini gateway with NO face filter. */}
      <div className="card p-6 mb-6 border-2 border-rose-200 bg-rose-50/40">
        <div className="flex items-center gap-2 mb-1">
          <KeyRound className="w-5 h-5 text-rose-600" />
          <h2 className="font-display font-bold text-lg">P7 — PixelByte (Seedance 2.0)</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Seedance 2.0 mini gateway (api.muvi.video) that runs WITHOUT ByteDance&apos;s
          &quot;may contain real person&quot; face filter — so AI-face storyboards pass.
          Set p7 as the primary slot in the Seedance cascade above.
        </p>
        <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
          PixelByte API Key
        </label>
        <input
          type="password"
          value={p7Key}
          onChange={(e) => setP7Key(e.target.value)}
          placeholder="pk_..."
          className="input"
          autoComplete="off"
        />
        <p className="text-[10px] text-[var(--color-text-muted)] mt-1 mb-3">
          Stored in app_settings.p7_key. Used as the Bearer token for
          POST /v1/jobs/submit + GET /v1/jobs/&#123;id&#125;.
        </p>
        <button
          onClick={saveP7Key}
          disabled={savingP7}
          className="btn-primary disabled:opacity-50"
        >
          {savingP7 ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Save p7 key
        </button>
        {p7Msg && <div className="text-xs mt-2 text-emerald-700">{p7Msg}</div>}
      </div>

      <div className="card p-6 mb-6 border-2 border-blue-100 bg-blue-50/40">
        <div className="flex items-center gap-2 mb-1">
          <Puzzle className="w-5 h-5 text-blue-600" />
          <h2 className="font-display font-bold text-lg">Chrome Extension</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Bump the version when you ship a new build. Clients with an
          older bundled version will see an update prompt on their next
          extension load.
        </p>

        <div className="grid md:grid-cols-2 gap-4 mb-3">
          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
              Extension Version
            </label>
            <input
              value={extVersion}
              onChange={(e) => setExtVersion(e.target.value)}
              placeholder="3.0.0"
              className="input"
            />
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              Semver string shown to users in Profile and SOP modal.
            </p>
          </div>

          <div>
            <label className="block text-xs font-mono uppercase tracking-widest text-[var(--color-text-muted)] font-bold mb-2">
              Chrome Extension Download URL
            </label>
            <input
              value={extDownloadUrl}
              onChange={(e) => setExtDownloadUrl(e.target.value)}
              placeholder="https://drive.google.com/..."
              className="input"
            />
            <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
              Google Drive or direct download link clients install from.
            </p>
          </div>
        </div>

        <button
          onClick={saveExtensionSettings}
          disabled={savingExt || !extVersion.trim()}
          className="btn-primary disabled:opacity-50"
        >
          {savingExt ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Save extension settings
        </button>
        {extMsg && (
          <div className="text-xs mt-2 text-emerald-700">{extMsg}</div>
        )}
      </div>

      {/* Grsai Credentials card removed — the chat cascade reuses the
          existing p4_key (Grsai image-gen client, see lib/p4.ts) so
          admin manages one key total for Grsai across image + chat. */}

      {/* Model Routing — per-feature cascade with main + fallback.
          Each knob can mix providers (e.g. OpenRouter main + Grsai
          fallback for reliability across vendors). Empty knob falls
          through to model_auto cascade. */}
      <div
        className="card p-6 mb-6 border-2"
        style={{
          borderColor: "rgba(139,92,246,0.3)",
          boxShadow: "inset 0 0 80px rgba(139,92,246,0.06)",
        }}
      >
        <div className="flex items-center gap-2 mb-4">
          <Cpu className="w-5 h-5" style={{ color: "#a78bfa" }} />
          <h2 className="font-display font-bold text-lg text-[var(--color-text-primary)]">
            Model Routing
          </h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Per-feature OpenRouter model overrides. Setiap field{" "}
          <strong className="text-[var(--color-text-primary)]">
            kosong = fallback ke{" "}
            <code style={{ color: "#a78bfa" }}>model_auto</code>
          </strong>{" "}
          (backward compat). Set untuk route feature tertentu ke model yang
          berbeza — example: Q&A pakai cheap fast model, Custom Idea pakai
          stronger model untuk quality prompt generation.
        </p>
        <GrsaiModelOptions />
        <div className="space-y-4">
          <ModelKnob
            label="Q&A Chat Model"
            value={qaKnob}
            onChange={setQaKnob}
            onSave={saveQaModel}
            saving={savingQa}
            msg={qaMsg}
            usedBy="Floating Q&A panel on every tab (UGC / Auto / Cinema / Story / Image / Sora 2)"
            recommendation="Fast + cheap (Q&A doesn't need master-plan reasoning)"
          />
          <ModelKnob
            label="Custom Idea Model"
            value={customIdeaKnob}
            onChange={setCustomIdeaKnob}
            onSave={saveCustomIdeaModel}
            saving={savingCustomIdea}
            msg={customIdeaMsg}
            usedBy="UGC tab Custom Idea expansion + Auto Content master plan (the heavy-lifting prompt generators)"
            recommendation="Strong model — drives prompt quality across batches"
          />
          <ModelKnob
            label="Editor Generate Text Model"
            value={editorTextKnob}
            onChange={setEditorTextKnob}
            onSave={saveEditorTextModel}
            saving={savingEditorText}
            msg={editorTextMsg}
            usedBy="Editor tab → Generate Text ONLY (caption + Main Text + Sub Text). Leave empty to reuse Custom Idea Model."
            recommendation="Isolated on purpose — changing this cannot affect Auto UGC / Auto Content / the extension. Fast model is fine; it writes short hooks in Malaysian Malay."
          />
          <ModelKnob
            label="Motion Model (Buat Iklan + Edit Video)"
            value={motionKnob}
            onChange={setMotionKnob}
            onSave={saveMotionModel}
            saving={savingMotion}
            msg={motionMsg}
            usedBy="Motion tab — script + scene spec (Buat Iklan) and caption/overlay plan (Edit Video)"
            recommendation="grsai/gpt-5.6-sol (closest to GPT-6 at ~half the cost) → grsai/gpt-5.6-terra → grsai/gemini-3.8-flash → grsai/gpt-6-astra"
          />
          <ModelKnob
            label="Motion Guideline Check Model (Check Guideline TikTok)"
            value={motionGuardKnob}
            onChange={setMotionGuardKnob}
            onSave={saveMotionGuardModel}
            saving={savingMotionGuard}
            msg={motionGuardMsg}
            usedBy="Motion tab ✅ Check Guideline TikTok — claim sentences to cut, words to mute, printed box text to tape, rewrites of risky copy, product-risk warning. Empty → reuses the Motion Model."
            recommendation="grsai/gpt-5.6-terra (benchmark: 8 s, 18/18 claim words, 0 false cuts) → grsai/gemini-3.8-flash → grsai/gpt-5.6-sol"
          />
          <ModelKnob
            label="Viral Talking Object Model"
            value={viralKnob}
            onChange={setViralKnob}
            onSave={saveViralModel}
            saving={savingViralModel}
            msg={viralModelMsg}
            usedBy="Viral Talking Object scene inference + main prompt builder"
            recommendation="Stronger model — Viral content needs creative scene-building"
          />
          <ModelKnob
            label="Clone Model"
            value={cloneKnob}
            onChange={setCloneKnob}
            onSave={saveCloneModel}
            saving={savingClone}
            msg={cloneMsg}
            usedBy="Clone tab text generation"
            recommendation="Mid-tier model for tone-matching variations"
          />
          <ModelKnob
            label="Model Auto (universal fallback)"
            value={autoKnob}
            onChange={setAutoKnob}
            onSave={saveAutoModel}
            saving={savingAuto}
            msg={autoMsg}
            usedBy="Last layer of every cascade. Used when a per-feature knob's main + fallback both fail (or aren't set). Also the default for any code path that doesn't pass a specific modelKey."
            recommendation="A reliable cheap workhorse (e.g. google/gemini-2.5-flash) — the safety net for everything else"
          />
        </div>
        <p
          className="text-xs mt-4 pt-3 border-t"
          style={{
            color: "var(--color-text-secondary)",
            borderColor: "var(--color-border)",
          }}
        >
          ℹ️{" "}
          <strong className="text-[var(--color-text-primary)]">Storytelling</strong>{" "}
          has its own dedicated model setting in the Storytelling section above
          (<code style={{ color: "#a78bfa" }}>storytelling_script_model</code>).{" "}
          <strong className="text-[var(--color-text-primary)]">
            Vision / OCR / Retry
          </strong>{" "}
          internals share <code style={{ color: "#a78bfa" }}>model_auto</code> —
          no per-feature override needed.
        </p>
        {/* legacy single-card stub kept hidden — UI now lives in the
            ModelKnob children above. The msg state vars still drive the
            inline status messages inside each card. */}
        {false && (
          <div
            className={`text-xs mt-2 ${
              qaMsg?.startsWith("✓") ? "text-violet-700" : "text-red-600"
            }`}
          >
            {qaMsg}
          </div>
        )}
      </div>

      {/* Motion — which modes clients see. "Buat Iklan" off → the chip is
          hidden for everyone and /api/motion/create refuses it. */}
      <div className="card p-6 mb-6 border-2" style={{ borderColor: "rgba(139,92,246,0.3)" }}>
        <h2 className="font-display font-bold text-lg text-[var(--color-text-primary)] mb-1">Motion — mod</h2>
        <p className="text-sm text-[var(--color-text-secondary)] mb-3">
          Edit Video sentiasa dibuka. &quot;Buat Iklan&quot; boleh disorok untuk semua orang buat sementara.
        </p>
        <label className="flex items-center gap-3 cursor-pointer select-none">
          <input type="checkbox" checked={motionAdOn} onChange={(e) => saveMotionAd(e.target.checked)} className="w-4 h-4" />
          <span className="text-sm font-bold text-[var(--color-text-primary)]">Buka &quot;Buat Iklan&quot; untuk semua</span>
        </label>
        {motionAdMsg && <p className="text-xs mt-2 text-[var(--color-text-secondary)]">{motionAdMsg}</p>}
        <div className="mt-4 pt-4 border-t border-[var(--color-border)]">
          <div className="text-sm font-bold text-[var(--color-text-primary)] mb-1">Enjin render Default (Laju)</div>
          <p className="text-xs text-[var(--color-text-secondary)] mb-2">
            HyperFrames: edit Pro (adegan explainer, AI director pilih gaya setiap video), render secara teragih; kalau gagal, kerja itu dirender semula dengan Remotion secara automatik.
          </p>
          {(["remotion", "hyperframes"] as const).map((r) => (
            <label key={r} className="flex items-center gap-3 cursor-pointer select-none mb-1">
              <input type="radio" name="motion-renderer" checked={motionRenderer === r} onChange={() => saveMotionRenderer(r)} className="w-4 h-4" />
              <span className="text-sm text-[var(--color-text-primary)]">{r === "remotion" ? "Remotion" : "HyperFrames"}</span>
            </label>
          ))}
          {motionRenderer === "hyperframes" && (
            <label className="flex items-center gap-3 cursor-pointer select-none mt-2">
              <input type="checkbox" checked={motionRendererAds} onChange={(e) => saveMotionRenderer("hyperframes", e.target.checked)} className="w-4 h-4" />
              <span className="text-sm text-[var(--color-text-primary)]">Buat Iklan juga guna HyperFrames</span>
            </label>
          )}
          {motionRendererMsg && <p className="text-xs mt-2 text-[var(--color-text-secondary)]">{motionRendererMsg}</p>}
        </div>
      </div>

      {/* Motion Search (Google) — B-roll images + fact-card snippets for
          the Motion director (lib/motion-search.ts). Ordered cascade:
          main → fallback 1 → fallback 2; a row with no key is skipped. */}
      <div
        className="card p-6 mb-6 border-2"
        style={{
          borderColor: "rgba(139,92,246,0.3)",
          boxShadow: "inset 0 0 80px rgba(139,92,246,0.06)",
        }}
      >
        <div className="flex items-center gap-2 mb-1">
          <Search className="w-5 h-5" style={{ color: "#a78bfa" }} />
          <h2 className="font-display font-bold text-lg text-[var(--color-text-primary)]">
            Motion Search (Google)
          </h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-1">
          Motion tab cari gambar B-roll (Google Images) + fakta (Google Search)
          untuk perkataan dalam video klien. Main dulu, kalau gagal / tiada
          hasil → fallback ikut turutan.
        </p>
        <p className="text-xs text-[var(--color-text-muted)] mb-4">
          Serper.dev = Google Images + Google Search (~USD0.30–1 / 1,000 carian).
          Kunci disimpan di server sahaja.
        </p>
        <div className="space-y-3">
          {motionSearchRows.map((row, i) => {
            const hasSaved =
              !!row.savedKey && row.provider !== "none" && row.savedProvider === row.provider;
            const update = (next: Partial<MotionSearchRow>) =>
              setMotionSearchRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...next } : r)));
            return (
              <div key={i}>
                <div
                  className="text-[10px] font-mono uppercase tracking-widest font-bold mb-1.5 flex items-center gap-2"
                  style={{ color: "var(--color-text-muted)" }}
                >
                  {i === 0 ? "🎯 Main" : `🛟 Fallback ${i} (optional)`}
                  {hasSaved && (
                    <span
                      className="normal-case tracking-normal px-1.5 py-0.5 rounded"
                      style={{ background: "rgba(34,197,94,0.12)", color: "#16a34a" }}
                    >
                      •••• set
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-[120px_1fr] gap-2">
                  <select
                    value={row.provider}
                    onChange={(e) =>
                      update({ provider: e.target.value as MotionSearchRow["provider"], newKey: "" })
                    }
                    className="px-2 py-2 rounded-lg text-xs font-bold cursor-pointer outline-none"
                    style={{
                      background: "rgba(139,92,246,0.12)",
                      color: "#a78bfa",
                      border: "1px solid rgba(139,92,246,0.4)",
                    }}
                  >
                    {i > 0 && (
                      <option value="none" style={{ background: "#1a1a1a", color: "#ffffff" }}>
                        — Tiada —
                      </option>
                    )}
                    <option value="serper" style={{ background: "#1a1a1a", color: "#ffffff" }}>Serper</option>
                    <option value="brave" style={{ background: "#1a1a1a", color: "#ffffff" }}>Brave</option>
                    <option value="tavily" style={{ background: "#1a1a1a", color: "#ffffff" }}>Tavily</option>
                  </select>
                  <input
                    type="password"
                    value={row.newKey}
                    onChange={(e) => update({ newKey: e.target.value })}
                    disabled={row.provider === "none"}
                    placeholder={
                      row.provider === "none"
                        ? "Tiada fallback"
                        : hasSaved
                        ? "•••• set — taip kunci baru untuk tukar"
                        : `${MOTION_SEARCH_LABEL[row.provider]} API key`
                    }
                    className="input w-full disabled:opacity-50"
                    autoComplete="off"
                    style={{ color: "var(--color-text-primary)" }}
                  />
                </div>
              </div>
            );
          })}
        </div>
        <div className="mt-4 space-y-2">
          <label className="flex items-start gap-2 text-xs cursor-pointer" style={{ color: "var(--color-text-primary)" }}>
            <input type="checkbox" checked={motionBrandFirst} onChange={(e) => setMotionBrandFirst(e.target.checked)} className="mt-0.5" />
            <span>
              <b>Cari website jualan produk dulu</b> — Google cari laman jualan / laman brand produk (cth. website Gluvera),
              ambil gambar produk dari situ dulu; kalau tak cukup baru fallback ke carian Google biasa.
            </span>
          </label>
          <div>
            <div className="text-[10px] font-mono uppercase tracking-widest font-bold mb-1" style={{ color: "var(--color-text-muted)" }}>
              Jangan ambil dari laman ini (gambar + fakta)
            </div>
            <input
              value={motionExcludeSites}
              onChange={(e) => setMotionExcludeSites(e.target.value)}
              placeholder="shopee, facebook, tiktok, lazada, mudah.my, youtube"
              className="input w-full text-xs"
              style={{ color: "var(--color-text-primary)" }}
            />
            <p className="text-[10px] mt-1" style={{ color: "var(--color-text-muted)" }}>
              Pisahkan dengan koma. Nama (shopee) atau domain (mudah.my) — CDN gambar laman itu juga dikecualikan.
            </p>
          </div>
          <div className="pt-2 space-y-2">
            <div className="text-[10px] font-mono uppercase tracking-widest font-bold" style={{ color: "var(--color-text-muted)" }}>
              B-roll video bergerak + sticker animasi
            </div>
            {([
              ["pexels", "Pexels API key — klip video stok (utama). Percuma: pexels.com/api — lesen OK untuk iklan, tiada kredit diperlukan."],
              ["pixabay", "Pixabay API key — klip video stok (fallback). Percuma: pixabay.com/api/docs"],
              ["giphy", "GIPHY API key — sticker / GIF reaksi (pilihan). Boleh lebih dari satu kunci, pisahkan dengan koma (setiap kunci percuma = 100 carian / jam; sistem bergilir antara kunci). Kosong = guna emoji animasi."],
            ] as const).map(([k, hint]) => (
              <div key={k}>
                <input
                  type="password"
                  value={mediaKeys[k]}
                  onChange={(e) => setMediaKeys((m) => ({ ...m, [k]: e.target.value }))}
                  placeholder={savedMediaKeys[k]
                    ? `•••• ${k === "giphy" ? `${savedMediaKeys[k].split(/[\s,]+/).filter(Boolean).length} ` : ""}${k} key set — taip kunci baru untuk tukar`
                    : `${k[0].toUpperCase()}${k.slice(1)} API key`}
                  className="input w-full text-xs"
                  autoComplete="off"
                  style={{ color: "var(--color-text-primary)" }}
                />
                <p className="text-[10px] mt-0.5" style={{ color: "var(--color-text-muted)" }}>{hint}</p>
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 mt-4">
          <button
            onClick={saveMotionSearch}
            disabled={savingMotionSearch}
            className="btn-primary disabled:opacity-50 text-xs"
          >
            {savingMotionSearch ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Save className="w-3.5 h-3.5" />
            )}
            Save
          </button>
          <input
            type="text"
            value={motionSearchQuery}
            onChange={(e) => setMotionSearchQuery(e.target.value)}
            placeholder="Query ujian (default: kopi pracampur arabica)"
            className="input flex-1 min-w-[200px] text-xs"
            style={{ color: "var(--color-text-primary)" }}
          />
          <button
            onClick={testMotionSearch}
            disabled={testingMotionSearch}
            className="btn-secondary disabled:opacity-50 text-xs inline-flex items-center gap-1.5"
          >
            {testingMotionSearch ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Search className="w-3.5 h-3.5" />
            )}
            Test
          </button>
        </div>
        <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
          Test guna tetapan yang sudah disimpan. Query yang pernah dicari dalam
          30 hari dijawab dari cache — tukar query untuk uji provider secara live.
        </p>
        {motionSearchMsg && (
          <div
            className="text-xs mt-2"
            style={{ color: motionSearchMsg.startsWith("✓") ? "#a78bfa" : "#ef4444" }}
          >
            {motionSearchMsg}
          </div>
        )}
        {motionSearchTest && (
          <div
            className="mt-3 rounded-xl p-3 border text-xs space-y-1.5"
            style={{
              background: "var(--color-bg-card)",
              borderColor: "var(--color-border)",
              color: "var(--color-text-secondary)",
            }}
          >
            {motionSearchTest.error ? (
              <div style={{ color: "#ef4444" }}>✗ {motionSearchTest.error}</div>
            ) : (
              <>
                <div style={{ color: motionSearchTest.ok ? "#16a34a" : "#ef4444" }}>
                  {motionSearchTest.ok ? "✓ OK" : "✗ Sebahagian / semua gagal"}
                  {motionSearchTest.query ? ` — “${motionSearchTest.query}”` : ""}
                </div>
                {(["images", "web"] as const).map((k) => {
                  const s = motionSearchTest[k];
                  if (!s) return null;
                  return (
                    <div key={k}>
                      <strong style={{ color: "var(--color-text-primary)" }}>
                        {k === "images" ? "Images" : "Web"}:
                      </strong>{" "}
                      {s.provider ? (
                        <code style={{ color: "#a78bfa" }}>{s.provider}</code>
                      ) : (
                        <span style={{ color: "#ef4444" }}>tiada provider berjaya</span>
                      )}{" "}
                      · {s.count} hasil{s.cached ? " · dari cache" : ""}
                    </div>
                  );
                })}
                {motionSearchTest.images?.first && (
                  <a
                    href={motionSearchTest.images.first.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2 hover:underline"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={motionSearchTest.images.first.thumb || motionSearchTest.images.first.url}
                      alt=""
                      className="w-12 h-12 object-cover rounded"
                    />
                    <span>
                      {motionSearchTest.images.first.domain || "image"}
                      {motionSearchTest.images.first.width
                        ? ` · ${motionSearchTest.images.first.width}×${motionSearchTest.images.first.height ?? "?"}`
                        : ""}
                    </span>
                  </a>
                )}
                {motionSearchTest.web?.first && (
                  <div>
                    <a
                      href={motionSearchTest.web.first.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:underline"
                      style={{ color: "var(--color-text-primary)" }}
                    >
                      {motionSearchTest.web.first.title || motionSearchTest.web.first.url}
                    </a>{" "}
                    <span style={{ color: "var(--color-text-muted)" }}>
                      ({motionSearchTest.web.first.domain})
                    </span>
                    {motionSearchTest.web.first.snippet && (
                      <div className="line-clamp-2">{motionSearchTest.web.first.snippet}</div>
                    )}
                  </div>
                )}
                {(motionSearchTest.errors?.length ?? 0) > 0 && (
                  <ul className="list-disc pl-4" style={{ color: "#ef4444" }}>
                    {motionSearchTest.errors!.map((e, i) => (
                      <li key={i}>{e}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Facebook Conversions API (CAPI) — for Sales-objective FB Ads */}
      <div className="card p-6 mb-6 border-2 border-sky-100 bg-sky-50/40">
        <div className="flex items-center gap-2 mb-4">
          <Megaphone className="w-5 h-5 text-sky-600" />
          <h2 className="font-display font-bold text-lg">Facebook Conversions API</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-2">
          Browser Pixel <strong>1511282347248812</strong> dah hardcoded
          sebagai default — auto-fire <code>PageView</code> /{" "}
          <code>InitiateCheckout</code> / <code>Purchase</code> di landing +
          checkout + success page. Tak perlu paste apa-apa untuk Pixel browser
          jalan.
        </p>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Untuk dapat <strong>server-side CAPI</strong> (capture conversion
          yang iOS Safari / ad-blocker block) — paste <strong>Access Token</strong>{" "}
          dari Meta Events Manager → Settings → Conversions API → Generate
          access token. Pixel ID + Test Event Code optional.
        </p>
        <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--color-text-muted)]">Quick links:</span>
          <a
            href={`https://business.facebook.com/events_manager2/list/pixel/${
              fbPixelId.trim() || "1511282347248812"
            }/settings`}
            target="_blank"
            rel="noopener noreferrer"
            className="px-2 py-1 rounded-md bg-sky-100 text-sky-700 hover:bg-sky-200 font-semibold"
          >
            → Generate Access Token
          </a>
          <a
            href={`https://business.facebook.com/events_manager2/list/pixel/${
              fbPixelId.trim() || "1511282347248812"
            }/test_events`}
            target="_blank"
            rel="noopener noreferrer"
            className="px-2 py-1 rounded-md bg-amber-100 text-amber-700 hover:bg-amber-200 font-semibold"
          >
            → Test Events (get Test Code)
          </a>
          <a
            href={`https://business.facebook.com/events_manager2/list/pixel/${
              fbPixelId.trim() || "1511282347248812"
            }/overview`}
            target="_blank"
            rel="noopener noreferrer"
            className="px-2 py-1 rounded-md bg-emerald-100 text-emerald-700 hover:bg-emerald-200 font-semibold"
          >
            → Events Overview
          </a>
        </div>
        <div className="grid md:grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-bold text-[var(--color-text-secondary)] mb-1 block">
              Pixel ID{" "}
              <span className="text-[var(--color-text-muted)] font-normal">
                (kosong = guna default 1511282347248812)
              </span>
            </label>
            <input
              name="fb_pixel_id_override"
              autoComplete="off"
              inputMode="numeric"
              value={fbPixelId}
              onChange={(e) => setFbPixelId(e.target.value.replace(/[^0-9]/g, ""))}
              placeholder="1511282347248812"
              className="input font-mono text-xs w-full"
            />
          </div>
          <div>
            <label className="text-xs font-bold text-[var(--color-text-secondary)] mb-1 block">
              Test Event Code{" "}
              <span className="text-[var(--color-text-muted)] font-normal">
                (kosong untuk production)
              </span>
            </label>
            <input
              name="fb_test_event_code"
              autoComplete="off"
              value={fbTestEventCode}
              onChange={(e) => setFbTestEventCode(e.target.value)}
              placeholder="TEST12345"
              className="input font-mono text-xs w-full"
            />
          </div>
          <div className="md:col-span-2">
            <label className="text-xs font-bold text-[var(--color-text-secondary)] mb-1 block">
              Access Token{" "}
              <span className="text-red-600 font-normal">(server-only, jangan share)</span>
            </label>
            <input
              type="password"
              name="fb_capi_access_token"
              autoComplete="new-password"
              value={fbAccessToken}
              onChange={(e) => setFbAccessToken(e.target.value)}
              placeholder="EAAxxxx..."
              className="input font-mono text-xs w-full"
            />
          </div>
        </div>
        <label className="flex items-center gap-2 mt-3 text-sm cursor-pointer">
          <input
            type="checkbox"
            checked={fbCapiEnabled}
            onChange={(e) => setFbCapiEnabled(e.target.checked)}
            className="w-4 h-4 accent-sky-500"
          />
          <span>Enabled (uncheck untuk pause tracking sementara)</span>
        </label>
        <button
          onClick={saveFbCapi}
          disabled={savingFbCapi}
          className="btn-primary mt-3 disabled:opacity-50"
        >
          {savingFbCapi ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Save Facebook config
        </button>
        {fbCapiMsg && (
          <div className="text-xs mt-2 text-sky-700">{fbCapiMsg}</div>
        )}
      </div>

      {/* WhatsApp device — special case (separate table) */}
      <div className="card p-6 mb-6 border-2 border-emerald-100 bg-emerald-50/40">
        <div className="flex items-center gap-2 mb-4">
          <MessageCircle className="w-5 h-5 text-emerald-600" />
          <h2 className="font-display font-bold text-lg">WhatsApp Gateway Device</h2>
        </div>
        <p className="text-sm text-[var(--color-text-secondary)] mb-4">
          Device ID dari PeningBot gateway (Baileys). Outbound WhatsApp messages
          (admin alerts, login info, password reset) gunakan device ini.
          Jangan tekan &quot;Refresh Device&quot; pada device admin.
        </p>
        <div className="grid md:grid-cols-3 gap-3">
          <input
            value={waInstance}
            onChange={(e) => setWaInstance(e.target.value)}
            placeholder="Device instance UUID"
            className="input md:col-span-2 font-mono text-xs"
          />
          <input
            value={waLabel}
            onChange={(e) => setWaLabel(e.target.value)}
            placeholder="Label"
            className="input"
          />
        </div>
        <button
          onClick={saveWa}
          disabled={savingWa || !waInstance.trim()}
          className="btn-primary mt-3 disabled:opacity-50"
        >
          {savingWa ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Save device
        </button>
      </div>

      {loading ? (
        <div className="card p-12 text-center">
          <Loader2 className="w-5 h-5 animate-spin inline text-orange" />
        </div>
      ) : (
        <div className="space-y-6">
          {grouped.map(([cat, items]) => {
            const info = CATEGORY_INFO[cat] || CATEGORY_INFO.general;
            const Icon = info.icon;
            return (
              <div key={cat} className="card p-6">
                <div className="flex items-center gap-2 mb-5 pb-4 border-b border-[var(--color-border)]">
                  <Icon className={`w-5 h-5 ${info.color}`} />
                  <h2 className="font-display font-bold text-lg">{info.label}</h2>
                  <span className="font-mono text-[10px] uppercase tracking-widest text-[var(--color-text-muted)] font-bold ml-2">
                    {items.length} keys
                  </span>
                </div>
                <div className="space-y-4">
                  {items.map((s) => {
                    const editing = edits[s.key];
                    const display =
                      editing !== undefined
                        ? editing
                        : JSON.stringify(s.value, null, 2);
                    const isLong = display.length > 80;
                    return (
                      <div key={s.key}>
                        <div className="flex items-baseline justify-between mb-1.5">
                          <code className="font-mono text-xs font-bold text-[var(--color-text-primary)]">
                            {s.key}
                          </code>
                          {s.description && (
                            <span className="text-xs text-[var(--color-text-muted)] truncate ml-3">
                              {s.description}
                            </span>
                          )}
                        </div>
                        <div className="flex gap-2">
                          {isLong ? (
                            <textarea
                              rows={Math.min(8, Math.max(2, Math.ceil(display.length / 80)))}
                              value={display}
                              onChange={(e) =>
                                setEdits({ ...edits, [s.key]: e.target.value })
                              }
                              className="input flex-1 font-mono text-xs resize-y"
                            />
                          ) : (
                            <input
                              value={display}
                              onChange={(e) =>
                                setEdits({ ...edits, [s.key]: e.target.value })
                              }
                              className="input flex-1 font-mono text-xs"
                            />
                          )}
                          <button
                            disabled={editing === undefined || savingKey === s.key}
                            onClick={() => save(s.key)}
                            className="btn-primary text-xs px-4 disabled:opacity-30"
                          >
                            {savingKey === s.key ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Save className="w-3.5 h-3.5" />
                            )}
                            Save
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Cascade model knob — main + N fallbacks. Each slot has a provider
// dropdown (OpenRouter / Grsai) + a model text input. On save, the
// {main, fallbacks: []} cascade shape is written to app_settings.model_X.
// Empty main = "no override, fall back to model_auto cascade".
// Empty fallback rows are skipped at save time.
type ModelKnobSlot = { provider: "openrouter" | "grsai" | "dragon" | "code28"; model: string };
/** A stored provider name → one the model knobs know (unknown = openrouter). */
function slotProvider(p: unknown): "openrouter" | "grsai" | "dragon" | "code28" {
  return p === "grsai" || p === "dragon" || p === "code28" ? p : "openrouter";
}
type ModelKnobValue = {
  main: ModelKnobSlot;
  fallbacks: ModelKnobSlot[];
};
// Grsai text models verified against /v1/chat/completions (2026-10-11).
// Suggestions only — the input stays free text, so any new Grsai model
// name works without a code change. Grsai has no /v1/models endpoint.
const GRSAI_TEXT_MODELS = [
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.5",
  "gemini-3.1-pro",
  "gemini-3-pro",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3-flash",
  "gemini-3.1-flash-lite",
];

function GrsaiModelOptions() {
  return (
    <datalist id="grsai-text-models">
      {GRSAI_TEXT_MODELS.map((m) => (
        <option key={m} value={m} />
      ))}
    </datalist>
  );
}

function ModelKnob({
  label,
  value,
  onChange,
  onSave,
  saving,
  msg,
  usedBy,
  recommendation,
}: {
  label: string;
  value: ModelKnobValue;
  onChange: (v: ModelKnobValue) => void;
  onSave: () => void | Promise<void>;
  saving: boolean;
  msg: string | null;
  usedBy: string;
  recommendation: string;
}) {
  const providerStyle = (p: "openrouter" | "grsai" | "dragon" | "code28") =>
    p === "openrouter"
      ? { bg: "rgba(139,92,246,0.12)", fg: "#a78bfa", bd: "rgba(139,92,246,0.4)" }
      : p === "dragon"
        ? { bg: "rgba(249,115,22,0.12)", fg: "#f97316", bd: "rgba(249,115,22,0.4)" }
        : p === "code28"
          ? { bg: "rgba(14,165,233,0.12)", fg: "#0ea5e9", bd: "rgba(14,165,233,0.4)" }
          : { bg: "rgba(34,197,94,0.12)", fg: "#16a34a", bd: "rgba(34,197,94,0.4)" };
  const summary = (() => {
    const parts: string[] = [];
    if (value.main.model.trim()) {
      parts.push(`${value.main.provider}/${value.main.model.trim()}`);
    }
    for (const f of value.fallbacks) {
      if (f.model.trim()) {
        parts.push(`${f.provider}/${f.model.trim()}`);
      }
    }
    return parts;
  })();
  const updateMain = (next: Partial<ModelKnobSlot>) =>
    onChange({ ...value, main: { ...value.main, ...next } });
  const updateFallback = (idx: number, next: Partial<ModelKnobSlot>) => {
    const fbs = value.fallbacks.map((f, i) => (i === idx ? { ...f, ...next } : f));
    onChange({ ...value, fallbacks: fbs });
  };
  const fbLabel = (idx: number) =>
    value.fallbacks.length === 1
      ? "🛟 Fallback (optional)"
      : `🛟 Fallback ${idx + 1} (optional)`;
  return (
    <div
      className="rounded-xl p-4 border"
      style={{
        background: "var(--color-bg-card)",
        borderColor: "var(--color-border)",
      }}
    >
      <label
        className="block text-xs font-mono uppercase tracking-widest font-bold mb-3"
        style={{ color: "var(--color-text-secondary)" }}
      >
        {label}
      </label>

      {/* Main slot */}
      <div className="mb-2">
        <div
          className="text-[10px] font-mono uppercase tracking-widest font-bold mb-1.5"
          style={{ color: "var(--color-text-muted)" }}
        >
          🎯 Main
        </div>
        <div className="grid grid-cols-[120px_1fr] gap-2">
          <select
            value={value.main.provider}
            onChange={(e) =>
              updateMain({ provider: e.target.value as "openrouter" | "grsai" | "dragon" | "code28" })
            }
            className="px-2 py-2 rounded-lg text-xs font-bold cursor-pointer outline-none"
            style={{
              background: providerStyle(value.main.provider).bg,
              color: providerStyle(value.main.provider).fg,
              border: `1px solid ${providerStyle(value.main.provider).bd}`,
            } satisfies React.CSSProperties}
          >
            <option value="openrouter" style={{ background: "#1a1a1a", color: "#ffffff" }}>OpenRouter</option>
            <option value="grsai" style={{ background: "#1a1a1a", color: "#ffffff" }}>Grsai</option>
            <option value="dragon" style={{ background: "#1a1a1a", color: "#ffffff" }}>DragonAPI</option>
            <option value="code28" style={{ background: "#1a1a1a", color: "#ffffff" }}>code28</option>
          </select>
          <input
            type="text"
            value={value.main.model}
            list={value.main.provider === "grsai" ? "grsai-text-models" : undefined}
            onChange={(e) => updateMain({ model: e.target.value })}
            placeholder={
              value.main.provider === "grsai"
                ? "e.g. gemini-3.1-pro"
                : "e.g. google/gemini-flash-1.5-8b"
            }
            className="input w-full"
            style={{ color: "var(--color-text-primary)" }}
          />
        </div>
      </div>

      {/* Fallback slots — N rows, all optional */}
      {value.fallbacks.map((fb, i) => (
        <div key={i} className="mb-2">
          <div
            className="text-[10px] font-mono uppercase tracking-widest font-bold mb-1.5"
            style={{ color: "var(--color-text-muted)" }}
          >
            {fbLabel(i)}
          </div>
          <div className="grid grid-cols-[120px_1fr] gap-2">
            <select
              value={fb.provider}
              onChange={(e) =>
                updateFallback(i, {
                  provider: e.target.value as "openrouter" | "grsai" | "dragon" | "code28",
                })
              }
              className="px-2 py-2 rounded-lg text-xs font-bold cursor-pointer outline-none"
              style={{
                background: providerStyle(fb.provider).bg,
                color: providerStyle(fb.provider).fg,
                border: `1px solid ${providerStyle(fb.provider).bd}`,
              } satisfies React.CSSProperties}
            >
              <option value="openrouter" style={{ background: "#1a1a1a", color: "#ffffff" }}>OpenRouter</option>
              <option value="grsai" style={{ background: "#1a1a1a", color: "#ffffff" }}>Grsai</option>
            <option value="dragon" style={{ background: "#1a1a1a", color: "#ffffff" }}>DragonAPI</option>
            <option value="code28" style={{ background: "#1a1a1a", color: "#ffffff" }}>code28</option>
            </select>
            <input
              type="text"
              value={fb.model}
              list={fb.provider === "grsai" ? "grsai-text-models" : undefined}
              onChange={(e) => updateFallback(i, { model: e.target.value })}
              placeholder={
                i === 0
                  ? "Empty = no fallback (skip straight to model_auto cascade)"
                  : "Empty = skip this fallback layer"
              }
              className="input w-full"
              style={{ color: "var(--color-text-primary)" }}
            />
          </div>
        </div>
      ))}

      <div
        className="text-xs mt-2 space-y-1"
        style={{ color: "var(--color-text-secondary)" }}
      >
        <div>
          <strong style={{ color: "var(--color-text-primary)" }}>Used by:</strong>{" "}
          {usedBy}
        </div>
        {summary.length > 0 ? (
          <div>
            <strong style={{ color: "var(--color-text-primary)" }}>
              Active cascade:
            </strong>{" "}
            {summary.map((s, i) => (
              <span key={i}>
                {i > 0 && (
                  <span style={{ color: "var(--color-text-muted)" }}> → </span>
                )}
                <code style={{ color: "#a78bfa" }}>{s}</code>
              </span>
            ))}
          </div>
        ) : (
          <div>
            Empty = falls back to{" "}
            <code style={{ color: "#a78bfa" }}>model_auto</code>. Recommended:{" "}
            {recommendation}.
          </div>
        )}
      </div>
      <button
        onClick={onSave}
        disabled={saving}
        className="btn-primary mt-3 disabled:opacity-50 text-xs"
      >
        {saving ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : (
          <Save className="w-3.5 h-3.5" />
        )}
        Save
      </button>
      {msg && (
        <div
          className="text-xs mt-2"
          style={{ color: msg.startsWith("✓") ? "#a78bfa" : "#ef4444" }}
        >
          {msg}
        </div>
      )}
    </div>
  );
}

