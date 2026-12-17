// google.ts — Google Shopping (via SerpApi) as a second source for live-search.
// Why: only 13 of the site's stores let us query their own search; the others (KIKO, Zalando, Notino, Douglas,
// Zara, Sephora, Farfetch, Amazon…) block automated access. Google Shopping lists almost all of them, so:
//   1. one Shopping search per market (US, UK, DE, IT by default),
//   2. for the product that best matches the query, Google's list of every store that sells it (the comparison),
//   3. only offers from stores that are on our site are kept (matched by web address, then by name).
// Pure functions; the network call is passed in, so the unit tests run it on recorded answers.

export type Store = { name: string; slug: string; base_url: string; country?: string | null };
export type Item = {
  store: string; store_slug: string; country: string; currency: string; title: string; brand: string | null;
  price: number | null; original_price: number | null; url: string; image: string | null; in_stock: boolean; via: string;
};

const CURRENCY: Record<string, string> = { us: "USD", uk: "GBP", gb: "GBP", de: "EUR", it: "EUR", es: "EUR", fr: "EUR", gr: "EUR", nl: "EUR", at: "EUR", ie: "EUR", be: "EUR", pt: "EUR" };
const COUNTRY: Record<string, string> = { uk: "GB" };

export const hostOf = (u: string): string => {
  try { return new URL(u).hostname.replace(/^www\d?\./, "").toLowerCase(); } catch { return ""; }
};
// "Notino.de", "allbeauty.com", "KIKO MILANO Official Store", "Zara Greece" → "notino", "allbeauty", "kikomilano", "zara"
export const nameKey = (s: string): string => String(s || "").toLowerCase()
  .replace(/\.(com|co\.uk|de|it|es|fr|gr|nl|eu|net|at|ie|be|pt|us)\b/g, " ")
  .replace(/\b(official|store|shop|online|outlet|uk|us|usa|germany|deutschland|italy|italia|spain|españa|espana|greece|france|europe)\b/g, " ")
  .replace(/[^a-z0-9]+/g, "");
// the registrable name of a host: zalando.de / zalando.it → "zalando", lookfantastic.co.uk → "lookfantastic"
const siteName = (h: string): string => { const p = h.split("."); const i = p.length >= 3 && /^(co|com)$/.test(p[p.length - 2]) ? p.length - 3 : p.length - 2; return p[i] || ""; };

/** Which of our stores is this offer from? By web address first (also another country's domain of the same shop), then by name. */
export function makeStoreMatcher(stores: Store[]) {
  const hosts = stores.map((s) => ({ s, h: hostOf(s.base_url) })).filter((x) => x.h);
  const names = new Map<string, Store>();
  for (const s of stores) { const k = nameKey(s.name); if (k.length >= 3 && !names.has(k)) names.set(k, s); }
  return (link: string, name: string): Store | null => {
    const h = hostOf(link);
    if (h && !/(^|\.)google\./.test(h)) {
      const exact = hosts.find((x) => h === x.h || h.endsWith("." + x.h) || x.h.endsWith("." + h));
      if (exact) return exact.s;
      const sn = siteName(h);
      if (sn.length >= 4) { const same = hosts.find((x) => siteName(x.h) === sn); if (same) return same.s; }
    }
    const k = nameKey(name);
    return k.length >= 3 ? names.get(k) || null : null;
  };
}

const num = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const isGoogle = (u: string) => /(^|\.)google\./.test(hostOf(u));
/** every query word appears in the title — used to pick the product worth a full store comparison */
export const covers = (terms: string[], title: string): boolean => { const t = String(title || "").toLowerCase(); return terms.every((w) => t.includes(w)); };

/** Listing-level offers from a Shopping search (one store per product card).
    Only offers with the store's own address: the visitor goes from our page straight to the store, never to Google. */
export function parseShopping(json: any, cc: string, match: (link: string, name: string) => Store | null): Item[] {
  const rows = [...(json?.shopping_results || []), ...(json?.inline_shopping_results || [])];
  const out: Item[] = [];
  for (const r of rows) {
    const link = String(r.link || "");
    if (!/^https:\/\//.test(link) || isGoogle(link)) continue;
    const s = match(link, r.source || "");
    const price = num(r.extracted_price);
    if (!s || !price) continue;
    out.push({
      store: s.name, store_slug: s.slug, country: COUNTRY[cc] || cc.toUpperCase(), currency: CURRENCY[cc] || "EUR",
      title: String(r.title || "").slice(0, 200), brand: null, price, original_price: num(r.extracted_old_price),
      url: link, image: r.thumbnail || null, in_stock: true, via: "google"
    });
  }
  return out.filter((x) => /^https:\/\//.test(x.url));
}

/** Every store selling one product (Google's product page) — the real side-by-side comparison. */
export function parseStores(json: any, cc: string, match: (link: string, name: string) => Store | null, fallback: { title?: string; thumbnail?: string } = {}): Item[] {
  const p = json?.product_results || {};
  const title = String(p.title || fallback.title || "").slice(0, 200);
  const image = (Array.isArray(p.thumbnails) && p.thumbnails[0]) || fallback.thumbnail || null;
  const out: Item[] = [];
  for (const st of p.stores || []) {
    const link = String(st.link || "");
    const s = match(link, st.name || "");
    const price = num(st.extracted_price);
    if (!s || !price || !/^https:\/\//.test(link) || isGoogle(link)) continue;
    out.push({
      store: s.name, store_slug: s.slug, country: COUNTRY[cc] || cc.toUpperCase(), currency: CURRENCY[cc] || "EUR",
      title, brand: p.brand || null, price, original_price: num(st.extracted_original_price), url: link, image, in_stock: true, via: "google"
    });
  }
  return out;
}

/**
 * The whole Google step for one query. `get` fetches a SerpApi URL and returns parsed JSON.
 * Cost: one Shopping search per market + one store list per market for the best match (≤ 2 × markets).
 */
export async function googleSearch(opts: { q: string; terms: string[]; stores: Store[]; key: string; countries: string[]; get: (url: string) => Promise<any> }) {
  const { q, terms, stores, key, countries, get } = opts;
  const match = makeStoreMatcher(stores);
  const url = (p: Record<string, string>) => { const u = new URL("https://serpapi.com/search.json"); for (const [k, v] of Object.entries({ ...p, api_key: key })) u.searchParams.set(k, v); return u.toString(); };
  let calls = 0; const errors: string[] = [];
  const perCountry = await Promise.all(countries.map(async (cc) => {
    try {
      calls++;
      const d = await get(url({ engine: "google_shopping", q, gl: cc, hl: "en" }));
      if (d?.error) { errors.push(`${cc}: ${String(d.error).slice(0, 80)}`); return []; }
      const items = parseShopping(d, cc, match);
      const rows = [...(d?.shopping_results || []), ...(d?.inline_shopping_results || [])];
      const best = rows.find((r: any) => r.immersive_product_page_token && covers(terms, r.title));
      if (best) {
        try {
          calls++;
          const p = await get(url({ engine: "google_immersive_product", page_token: best.immersive_product_page_token, more_stores: "true", gl: cc, hl: "en" }));
          if (!p?.error) items.push(...parseStores(p, cc, match, best));
        } catch (e) { errors.push(`${cc} stores: ${String((e as Error).message).slice(0, 60)}`); }
      }
      return items;
    } catch (e) { errors.push(`${cc}: ${String((e as Error).message).slice(0, 60)}`); return []; }
  }));
  // the same offer can come from both the listing and the store list
  const seen = new Set<string>(); const items: Item[] = [];
  for (const it of perCountry.flat()) { const k = it.url.split("?")[0] + "|" + it.currency + "|" + it.price; if (!seen.has(k)) { seen.add(k); items.push(it); } }
  return { items, calls, errors };
}
