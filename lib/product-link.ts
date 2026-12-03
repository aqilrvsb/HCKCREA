// Paste a product link → real name + up to 3 product photos + Detail Product.
// Used by the StoryBoard product form ("⚡ Tarik Info").
//
//   TikTok Shop (beg kuning) — TikHub web/fetch_product_detail_v3 (MY region).
//     TikTok changed the payload in late 2026: product_info now carries
//     title / images / desc_blocks / price directly (the old product_model
//     shape is still read as a fallback).
//   Shopee — Shopee blocks scrapers (Crawlbase only gets the empty shell), so:
//     name   ← the URL slug (Shopee puts the full listing title in the link)
//     photos ← Google Images via Serper (Motion Search key), only hits whose
//              page link is the SAME Shopee item id
//     text   ← Google web snippets for that item
//
// Detail Product is written by the model_product_ocr vision model from the
// photos + whatever text the source gave (facts only, Malay). Photos are
// re-hosted to B2 so they never expire / hotlink-fail later.

import { randomUUID } from "node:crypto";
import { getTikHubConfig } from "@/lib/settings";
import { getMotionConfig } from "@/lib/motion";
import { followShareLink, isTikTokVideoUrl, tikhubShareLinkToProductId } from "@/lib/scraper";
import { getMotionSearchProviders } from "@/lib/motion-search";
import { orChatVision } from "@/lib/openrouter";
import { rehostToContent } from "@/lib/b2";

export type LinkProduct =
  | {
      ok: true;
      source: "tiktok" | "shopee";
      name: string;
      detail: string;
      images: string[];
      price?: string;
      note?: string;
    }
  | { ok: false; error: string };

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export function linkKind(url: string): "tiktok" | "shopee" | null {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) return "tiktok";
  if (/(^|\.)shopee\.[a-z.]+$/.test(host) || host === "shp.ee" || host.endsWith(".shp.ee")) return "shopee";
  return null;
}

// ─── TikTok Shop ──────────────────────────────────────────────────────────

function tiktokProductId(url: string): string | null {
  const m =
    url.match(/(?:product|pdp(?:\/[^/?]+)*)\/(\d{13,20})(?:[/?#]|$)/i) ||
    url.match(/\/(\d{13,20})(?:[/?#]|$)/);
  return m ? m[1] : null;
}

function joinDescBlocks(blocks: any): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((b: any) => (b?.type === "text" ? String(b?.text || "").trim() : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

const NOT_PRODUCT = "Link ni link VIDEO / profil, bukan link produk. Buka produk (tekan beg kuning → produk) → Share → Copy link, dan paste link itu.";
const NO_DATA = "TikTok Shop tak bagi data produk ni — biasanya produk dah tak dijual, disekat untuk Malaysia, atau link dah tamat. Buka produk di TikTok Shop → Share → Copy link baru, atau isi nama & gambar manual.";

type TikTokGot = { name: string; images: string[]; text: string; price?: string };

/** The product as TikTok's own page carries it: the signed URL a share link redirects to (…/view/product/<id>?…&checksum=…)
 *  serves the full product page to a phone browser, with the same product_info block TikHub returns (title, images,
 *  desc_blocks, price) in its __MODERN_ROUTER_DATA__ JSON. Free; null when TikTok answers a security check instead. */
async function fromTikTokPage(pageUrl: string): Promise<TikTokGot | null> {
  try {
    const res = await fetch(pageUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        "Accept-Language": "ms-MY,ms;q=0.9,en;q=0.8",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const m = html.match(/<script[^>]*id="__MODERN_ROUTER_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return null;
    let pi: any = null;
    const walk = (o: any, depth: number) => {
      if (pi || !o || typeof o !== "object" || depth > 14) return;
      if (o.component_name === "product_info") { pi = o.component_data?.product_info ?? null; return; }
      for (const v of Object.values(o)) walk(v, depth + 1);
    };
    walk(JSON.parse(m[1]), 0);
    return pi ? productInfo(pi) : null;
  } catch {
    return null;
  }
}

/** The same signed product page read from Southeast Asia (Modal tt_page): TikTok gives a US server (Vercel) the page
 *  WITHOUT the product of a seller that only sells in Malaysia / the region (2026-12-03: a client's link failed; from
 *  Southeast Asia the page had it all, and TikHub had nothing). Null when that fails too. */
async function fromTikTokPageSEA(pageUrl: string): Promise<TikTokGot | null> {
  try {
    const cfg = await getMotionConfig({ work: "clipper" });
    if (!cfg) return null;
    const r = await fetch(`${cfg.api_url}/tt-page`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: cfg.secret, url: pageUrl }),
      signal: AbortSignal.timeout(45_000),
    });
    const j: any = r.ok ? await r.json().catch(() => null) : null;
    return j?.ok && j.product_info ? productInfo(j.product_info) : null;
  } catch {
    return null;
  }
}

/** TikTok's product_info block (page or TikHub) → name / photos / text / price; null without a name. */
function productInfo(pi: any): TikTokGot | null {
  const pm = pi?.product_model || {}; // pre-late-2026 shape
  const name = String(pi?.title || pm.name || "").trim();
  if (!name) return null;
  const imgs: any[] = Array.isArray(pi.images) && pi.images.length ? pi.images : Array.isArray(pm.images) ? pm.images : [];
  const images = imgs
    .map((im: any) => String(im?.url_list?.[0] || im?.url_list?.[1] || ""))
    .filter((u) => /^https?:\/\//.test(u))
    .slice(0, 3);
  const text = joinDescBlocks(pi.desc_blocks) || String(pm.description || "");
  const price = String(pi.price?.real_price || "").trim() || undefined;
  return { name, images, text, price };
}

async function fromTikTok(url: string): Promise<TikTokGot | { error: string }> {
  if (isTikTokVideoUrl(url)) return { error: NOT_PRODUCT };
  const cfg = await getTikHubConfig();
  let productId = tiktokProductId(url);
  // a signed product page (what a share link lands on, or a link copied from the browser after it) reads for free
  let signed = /[?&]checksum=/.test(url) && productId ? url : "";
  if (!productId) {
    const hop = await followShareLink(url);
    productId = hop.id;
    if (productId && /[?&]checksum=/.test(hop.final)) signed = hop.final;
    if (!productId && isTikTokVideoUrl(hop.final)) return { error: NOT_PRODUCT };
    // TikTok's own redirect gave no id (an affiliate / new-style link): TikHub's web resolver
    if (!productId && cfg.token) productId = await tikhubShareLinkToProductId(url, cfg.base, cfg.token);
  }
  if (!productId) return { error: "Tak jumpa ID produk dalam link TikTok ni (link mungkin dah tamat). Buka produk → Share → Copy link baru." };
  if (signed) {
    const page = await fromTikTokPage(signed);
    if (page) return page;
    // TikTok hides a regional seller's product from a US server: read the same page from Southeast Asia
    const sea = await fromTikTokPageSEA(signed);
    if (sea) return sea;
    console.warn("[product-link] tiktok page gave no product (here or from Southeast Asia)", productId);
  }
  if (!cfg.token) return { error: "TikHub token belum di-set (admin)." };

  // Malaysia first (two tries — TikHub's own hiccups), then the other regions side by side: a seller outside Malaysia
  // answers "Request failed" for MY. A failed call is not charged; an answer without a product is (and ends the search).
  const once = async (region: string): Promise<{ got?: TikTokGot; empty?: true; err?: string }> => {
    try {
      const res = await fetch(`${cfg.base}/api/v1/tiktok/shop/web/fetch_product_detail_v3?product_id=${encodeURIComponent(productId!)}&region=${region}`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(45_000),
      });
      const j: any = await res.json().catch(() => null);
      if (!res.ok || (j?.code && Number(j.code) !== 200)) {
        const why = String(j?.message || j?.detail?.message || "").slice(0, 120);
        console.warn("[product-link] tikhub", res.status, region, productId, why.slice(0, 40));
        return { err: res.status === 400 || /request failed/i.test(why) ? NO_DATA : `TikHub HTTP ${res.status}${why ? `: ${why}` : ""}` };
      }
      const comps: any[] = j?.data?.product_data?.page_config?.components_map || [];
      const got = productInfo(comps.find((c) => c?.component_name === "product_info")?.component_data?.product_info || {});
      return got ? { got } : { empty: true };
    } catch (e: any) {
      return { err: `TikHub: ${e?.message || "network"}` };
    }
  };
  let lastErr = "";
  for (let k = 0; k < 2; k++) {
    const r = await once("MY");
    if (r.got) return r.got;
    if (r.empty) return { error: NO_DATA };
    lastErr = r.err ?? lastErr;
    if (k === 0) await new Promise((res) => setTimeout(res, 1500));
  }
  const others = await Promise.all(["SG", "ID", "TH", "PH", "VN"].map((rg) => once(rg)));
  const hit = others.find((r) => r.got)?.got;
  if (hit) return hit;
  return { error: lastErr || NO_DATA };
}

// ─── Shopee (via Google / Serper) ─────────────────────────────────────────

async function resolveShopeeUrl(url: string): Promise<string> {
  if (/-i\.\d+\.\d+|\/product\/\d+\/\d+/.test(url)) return url;
  try {
    const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) });
    let final = res.url || url;
    // Bot/login wall keeps the real target in ?next=
    const next = new URL(final).searchParams.get("next");
    if (next) final = decodeURIComponent(next);
    return final;
  } catch {
    return url;
  }
}

async function serper(kind: "images" | "search", q: string): Promise<any> {
  const providers = await getMotionSearchProviders();
  const key = providers.find((p) => p.provider === "serper" && p.key)?.key;
  if (!key) throw new Error("Serper key (Motion Search) belum di-set");
  const res = await fetch(`https://google.serper.dev/${kind}`, {
    method: "POST",
    headers: { "X-API-KEY": key, "Content-Type": "application/json" },
    // num 10 max — the Serper plan rejects num 20 ("Query pattern not allowed").
    body: JSON.stringify({ q, gl: "my", hl: "en", num: 10 }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
  return res.json();
}

async function fromShopee(rawUrl: string): Promise<{ name: string; images: string[]; text: string; note?: string } | { error: string }> {
  const url = await resolveShopeeUrl(rawUrl);
  let path = "";
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    return { error: "Link Shopee tak sah." };
  }
  const m = path.match(/-i\.(\d+)\.(\d+)/) || path.match(/\/product\/(\d+)\/(\d+)/);
  if (!m) return { error: "Tak jumpa ID produk dalam link Shopee ni. Buka produk di Shopee → Share → Copy link." };
  const [, shopId, itemId] = m;
  const sameItem = (link: unknown) => String(link || "").includes(itemId);

  // Name from the slug: /<Title-With-Dashes>-i.<shop>.<item>
  const slug = path.split("/").pop() || "";
  let name = /-i\.\d+\.\d+$/.test(slug) ? slug.replace(/-i\.\d+\.\d+$/, "").replace(/-+/g, " ").replace(/\s+/g, " ").trim() : "";

  // Search the link's own Shopee country site (shopee.com.my / .sg / …).
  let site = "shopee.com.my";
  try {
    const h = new URL(url).hostname.replace(/^www\./, "");
    if (/^shopee\./.test(h)) site = h;
  } catch {}

  try {
    // Web search first — gives the listing title (when the link had no slug) + snippets.
    // Slug-less links (/product/<shop>/<item>): Google finds the listing by item id.
    let organic: any[] = [];
    for (const q of name ? [`${name} site:${site}`] : [`site:${site} ${itemId}`, `${site}/product/${shopId}/${itemId}`]) {
      const web = await serper("search", q);
      organic = Array.isArray(web?.organic) ? web.organic : [];
      if (organic.some((o) => sameItem(o?.link))) break;
    }
    const hit = organic.find((o) => sameItem(o?.link));
    if (!name && hit?.title) name = String(hit.title).replace(/\s*[|-]\s*Shopee.*$/i, "").trim();
    if (!name) return { error: "Tak dapat nama produk dari link Shopee ni — isi nama manual." };
    const text = organic.filter((o) => sameItem(o?.link)).map((o) => String(o?.snippet || "")).filter(Boolean).join("\n");

    const img = await serper("images", `${name} site:${site}`);
    const hits: any[] = Array.isArray(img?.images) ? img.images : [];
    const own = hits.filter((h) => sameItem(h?.link) && h?.imageUrl);
    const shop = hits.filter((h) => String(h?.link || "").includes(`i.${shopId}.`) && h?.imageUrl && !sameItem(h?.link));
    const picked = [...own, ...shop].slice(0, 3).map((h) => String(h.imageUrl));
    const note =
      own.length === 0
        ? "Gambar exact listing tak jumpa di Google — semak/ganti gambar."
        : own.length < picked.length
          ? "Sebahagian gambar dari kedai yang sama — semak dulu."
          : undefined;
    return { name, images: picked, text, note };
  } catch (e: any) {
    return { error: `Carian Google gagal: ${e?.message || e}` };
  }
}

// ─── Detail Product writer ────────────────────────────────────────────────

const DETAIL_SYSTEM = `Kau tulis "Detail Product" ringkas untuk content creator TikTok Malaysia.
Guna HANYA fakta dari teks sumber dan apa yang jelas kelihatan pada gambar produk (label, saiz, bahan, jenama).
JANGAN reka harga, claim, sijil atau bahan yang tiada dalam sumber.
Format: 3–7 baris pendek dalam Bahasa Melayu, setiap baris bermula "- ". Masukkan (jika ada): harga, saiz/isi, kegunaan, kelebihan/USP, bahan utama, untuk siapa.
Balas teks detail sahaja — tiada tajuk, tiada markdown lain.`;

async function writeDetail(name: string, text: string, price: string | undefined, images: string[]): Promise<string> {
  const source = [`Nama produk: ${name}`, price ? `Harga: ${price}` : "", text ? `Teks dari listing:\n${text.slice(0, 4000)}` : ""]
    .filter(Boolean)
    .join("\n\n");
  const r = await orChatVision({
    modelKey: "model_product_ocr",
    systemPrompt: DETAIL_SYSTEM,
    textPrompt: source,
    images: images.slice(0, 3),
    temperature: 0.2,
    maxTokens: 500,
    timeoutMs: 60_000,
    // a stalled pool must not hold the form for a minute: the next provider starts beside it after 20 s
    hedgeAfterMs: 20_000,
    deadline: Date.now() + 75_000,
  }).catch(() => ({ ok: false as const, content: "" }));
  const out = String((r as any)?.content || "").trim();
  if (r.ok && out) return out.slice(0, 3000);
  // AI down → raw facts so the form is never empty.
  return [price ? `- Harga: ${price}` : "", text.slice(0, 1500)].filter(Boolean).join("\n").trim();
}

// ─── Entry ────────────────────────────────────────────────────────────────

export async function productFromLink(rawUrl: string, userId: string): Promise<LinkProduct> {
  const url = String(rawUrl || "").trim();
  const kind = linkKind(url);
  if (!kind) return { ok: false, error: "Paste link produk TikTok Shop (beg kuning) atau Shopee." };

  const got = kind === "tiktok" ? await fromTikTok(url) : await fromShopee(url);
  if ("error" in got) return { ok: false, error: got.error };
  if (got.images.length === 0 && !got.text) {
    return { ok: false, error: "Produk jumpa tapi tiada gambar/detail — upload gambar manual." };
  }

  // Re-host to B2 (TikTok CDN links carry expiring signatures; Shopee CDN can
  // hotlink-block). rehostToContent falls back to the source URL on failure.
  const batch = `product-${randomUUID()}`;
  const images = await Promise.all(
    got.images.map((u, i) =>
      rehostToContent({ url: u, userId, historyId: `${batch}-${i + 1}`, type: "image", fallbackExt: "jpg" }).catch(() => u)
    )
  );

  const price = "price" in got ? got.price : undefined;
  const detail = await writeDetail(got.name, got.text, price, images);
  return {
    ok: true,
    source: kind,
    name: got.name.slice(0, 120),
    detail,
    images,
    price,
    note: "note" in got ? got.note : undefined,
  };
}
