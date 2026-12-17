// live-search — finds a specific product in the site's stores right now, with real prices.
// Two sources, run together: (1) the stores whose own search is open (Shopify suggest), (2) Google Shopping via
// SerpApi for all the others — only offers from stores on our site are kept (see google.ts).
// Public:  POST { q }                 -> { items: [...], stores_searched, cached }
// Admin:   POST { task: "detect" }    -> marks which stores expose Shopify's public product search
// Only public storefront endpoints are used (/search/suggest.json, /cart.js). Complete answers are cached 30 min;
// answers where stores did not respond (rate limits, outages) only 2 min, so a bad moment is never served for long.
// A store that answers 429/5xx/timeout is retried once. Each store's currency is remembered in the stores table.
// Fresh searches are capped at 40 per minute in total. Every query is logged (text + result count only) for the admin panel.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { googleSearch } from "./google.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const TTL_MIN = 30, MAX_STORES = 40, PER_STORE = 10; // 10 = the most Shopify's predictive search returns per store
// Google Shopping (SerpApi) covers the stores whose own search is closed. On only when the SERPAPI_KEY secret is set.
// Markets: SEARCH_COUNTRIES secret (comma list of Google country codes), default US, UK, Germany, Italy.
// Answers are kept 24 h — the same query again costs nothing.
const SERPAPI_KEY = Deno.env.get("SERPAPI_KEY") || "";
const G_COUNTRIES = (Deno.env.get("SEARCH_COUNTRIES") || "us,uk,de,it").split(",").map((c) => c.trim().toLowerCase()).filter((c) => /^[a-z]{2}$/.test(c)).slice(0, 6);
const G_TTL_MIN = 24 * 60;

async function authorized(req: Request) {
  const secret = req.headers.get("x-radar-secret");
  if (secret) { const { data } = await db.rpc("verify_radar_secret", { p: secret }); return data === true; }
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token || token.startsWith("sb_")) return false;
  const { data: { user } } = await db.auth.getUser(token);
  if (!user?.email || !user.email_confirmed_at) return false;
  const { data } = await db.from("admins").select("email").eq("email", user.email.toLowerCase()).maybeSingle();
  return !!data;
}

async function getJson(url: string, ms = 7000) {
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, redirect: "follow", signal: AbortSignal.timeout(ms) });
  if (!r.ok) { await r.body?.cancel(); throw new Error(`HTTP ${r.status}`); }
  const t = await r.text();
  if (!/^\s*[{\[]/.test(t)) throw new Error("not json");
  return JSON.parse(t);
}
/** One retry after a short pause for answers that are usually temporary (rate limit, server error, timeout). */
async function getJsonRetry(url: string, ms = 6000) {
  try { return await getJson(url, ms); }
  catch (e) {
    const m = String((e as Error).message);
    if (!/HTTP (429|5\d\d)|timed? ?out|aborted/i.test(m)) throw e;
    await new Promise((r) => setTimeout(r, 900));
    return await getJson(url, ms);
  }
}

function bases(baseUrl: string) {
  const u = new URL(baseUrl);
  const prefix = u.pathname.replace(/\/+$/, "");
  return [...new Set([u.origin + prefix, u.origin])];
}

async function detect(s: any) {
  for (const b of bases(s.base_url)) {
    try {
      const d = await getJson(`${b}/search/suggest.json?q=a&resources[type]=product&resources[limit]=1`);
      if (d?.resources?.results) return { platform: "shopify", search_base: b };
    } catch { /* try next */ }
  }
  return { platform: "other", search_base: null };
}

function num(v: unknown) { const n = Number(String(v ?? "").replace(",", ".")); return Number.isFinite(n) && n > 0 ? n : null; }

// Shopify answers in the currency of the visitor's location (our servers' location), so ask each store which one it uses.
// Remembered in stores.search_currency and refreshed weekly — one request less per store per search.
const WEEK = 7 * 86400_000;
async function storeCurrency(s: any) {
  if (s.search_currency && s.search_currency_at && Date.now() - new Date(s.search_currency_at).getTime() < WEEK) return s.search_currency;
  const cart = await getJsonRetry(`${new URL(s.search_base).origin}/cart.js`, 6000).catch(() => null);
  const c = /^[A-Z]{3}$/.test(cart?.currency || "") ? cart.currency : (s.search_currency || null);
  if (c && c !== s.search_currency) await db.from("stores").update({ search_currency: c, search_currency_at: new Date().toISOString() }).eq("slug", s.slug);
  else if (c) await db.from("stores").update({ search_currency_at: new Date().toISOString() }).eq("slug", s.slug);
  return c;
}

async function searchStore(s: any, q: string) {
  const [d, currency] = await Promise.all([
    getJsonRetry(`${s.search_base}/search/suggest.json?q=${encodeURIComponent(q)}&resources[type]=product&resources[limit]=${PER_STORE}&resources[options][unavailable_products]=last`, 6000),
    storeCurrency(s)
  ]);
  if (!currency) throw new Error("currency unknown");
  const origin = new URL(s.search_base).origin;
  return (d?.resources?.results?.products || []).map((p: any) => {
    const price = num(p.price) ?? num(p.price_min);
    const orig = num(p.compare_at_price_max) ?? num(p.compare_at_price_min);
    let url = String(p.url || ""); if (url.startsWith("/")) url = origin + url; url = url.split("?")[0];
    let image = String(p.image || p.featured_image?.url || ""); if (image.startsWith("//")) image = "https:" + image;
    return { store: s.name, store_slug: s.slug, country: s.country, currency, title: String(p.title || "").slice(0, 200), brand: p.vendor || null,
      price, original_price: orig && price && orig > price ? orig : null, url, image: image || null, in_stock: p.available !== false };
  }).filter((x: any) => x.price && x.url.startsWith("https://"));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: any = {}; try { body = await req.json(); } catch { /* none */ }

  if (body.task === "detect") {
    if (!(await authorized(req))) return json({ error: "unauthorized" }, 401);
    const { data: stores } = await db.from("stores").select("id,name,base_url").order("sort_order");
    const out: any[] = []; let i = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (i < (stores || []).length) {
        const s = stores![i++]; const r = await detect(s);
        await db.from("stores").update({ ...r, platform_checked_at: new Date().toISOString() }).eq("id", s.id);
        out.push({ name: s.name, ...r });
      }
    }));
    return json({ ok: true, shopify: out.filter(x => x.platform === "shopify").map(x => x.name), checked: out.length });
  }

  const q = String(body.q || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (q.length < 2) return json({ error: "query_too_short" }, 400);
  const key = q.toLowerCase();
  const terms = key.split(" ");
  const fresh = (row: any, minutes: number) => row && Date.now() - new Date(row.created_at).getTime() < minutes * 60_000;

  // (1) stores with an open search — 30 min cache, a partial answer (stores busy) only ~2 min
  const shopifyPart = (async () => {
    const { data: hit } = await db.from("search_cache").select("payload,created_at").eq("key", key).maybeSingle();
    if (fresh(hit, TTL_MIN)) return { ...(hit!.payload as any), cached: true };
    // protect the stores and our quota: at most 40 fresh (uncached) searches per minute in total
    const { count } = await db.from("search_log").select("id", { count: "exact", head: true }).eq("cached", false).gte("created_at", new Date(Date.now() - 60_000).toISOString());
    if ((count ?? 0) >= 40) return { q, items: [], stores_searched: 0, stores_answered: 0, partial: true, busy: true, at: new Date().toISOString(), cached: false };
    const { data: stores } = await db.from("stores").select("name,slug,country,currency,search_base,search_currency,search_currency_at,brands,sort_order").eq("platform", "shopify").not("search_base", "is", null);
    const ranked = (stores || []).map(s => ({ s, w: (s.brands || []).some((b: string) => terms.some(t => b.toLowerCase().includes(t) && t.length > 2)) ? 0 : 1 }))
      .sort((a, b) => a.w - b.w || (a.s.sort_order ?? 999) - (b.s.sort_order ?? 999)).slice(0, MAX_STORES).map(x => x.s);
    const results = await Promise.allSettled(ranked.map(s => searchStore(s, q)));
    const items = results.flatMap(r => r.status === "fulfilled" ? r.value : []);
    const answered = results.filter(r => r.status === "fulfilled").length;
    const partial = answered < Math.ceil(ranked.length * 0.7);
    const payload = { q, items, stores_searched: ranked.length, stores_answered: answered, partial, at: new Date().toISOString() };
    const createdAt = partial ? new Date(Date.now() - (TTL_MIN - 2) * 60_000) : new Date();
    await db.from("search_cache").upsert({ key, payload, created_at: createdAt.toISOString() });
    return { ...payload, cached: false };
  })();

  // (2) every other store on the site, through Google Shopping — 24 h cache; if some markets failed, ~10 min
  const googlePart = !SERPAPI_KEY ? Promise.resolve(null) : (async () => {
    const gkey = "g:" + key;
    const { data: hit } = await db.from("search_cache").select("payload,created_at").eq("key", gkey).maybeSingle();
    if (fresh(hit, G_TTL_MIN)) return { ...(hit!.payload as any), cached: true };
    const { data: all } = await db.from("stores").select("name,slug,base_url,country");
    const r = await googleSearch({ q, terms, stores: all || [], key: SERPAPI_KEY, countries: G_COUNTRIES, get: (u) => getJson(u, 25_000) });
    const payload = { items: r.items, calls: r.calls, markets: G_COUNTRIES, errors: r.errors };
    if (r.errors.length < G_COUNTRIES.length) {
      const createdAt = r.errors.length ? new Date(Date.now() - (G_TTL_MIN - 10) * 60_000) : new Date();
      await db.from("search_cache").upsert({ key: gkey, payload, created_at: createdAt.toISOString() });
    }
    return { ...payload, cached: false };
  })().catch((e) => ({ items: [], calls: 0, markets: G_COUNTRIES, errors: [String((e as Error).message).slice(0, 120)], cached: false }));

  const [sp, gp] = await Promise.all([shopifyPart, googlePart]);
  const items = [...(sp.items || []), ...((gp as any)?.items || [])];
  if (!body.test) await db.from("search_log").insert({ q, results: items.length, cached: !!sp.cached && (!gp || !!(gp as any).cached) });
  return json({
    ...sp, items,
    stores_searched: (sp.stores_searched || 0), stores_answered: (sp.stores_answered || 0),
    google: gp ? { on: true, markets: (gp as any).markets, offers: (gp as any).items?.length || 0, cached: !!(gp as any).cached, failed_markets: ((gp as any).errors || []).length } : { on: false }
  });
});
