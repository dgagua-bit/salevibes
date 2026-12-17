// Google Shopping source (supabase/functions/live-search/google.ts), checked offline on answers shaped like SerpApi's.
// Run: node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStoreMatcher, parseShopping, parseStores, googleSearch, nameKey, covers } from "../supabase/functions/live-search/google.ts";

// a slice of the real store list (name, slug, web address)
const STORES = [
  ["KIKO Milano", "kiko-it", "https://www.kikocosmetics.com/it-it/"], ["Notino", "notino-eu", "https://www.notino.com/"],
  ["Douglas", "douglas-de", "https://www.douglas.de/"], ["Zalando", "zalando-de", "https://www.zalando.de/"],
  ["Zalando Lounge", "zalando-lounge-de", "https://www.zalando-lounge.de/"], ["LOOKFANTASTIC", "lookfantastic-uk", "https://www.lookfantastic.com/"],
  ["Mango Greece", "mango-gr", "https://shop.mango.com/gr"], ["Amazon", "amazon-us", "https://www.amazon.com/"],
  ["Zara Greece", "zara-gr", "https://www.zara.com/gr/"], ["NAK", "nak-gr", "https://www.nak.gr/"], ["Flaconi", "flaconi-de", "https://www.flaconi.de/"]
].map(([name, slug, base_url]) => ({ name, slug, base_url }));
const match = makeStoreMatcher(STORES);
const slug = (l, n = "") => match(l, n)?.slug ?? null;

test("an offer is matched to our store by its web address, also on another country's site of the same shop", () => {
  assert.equal(slug("https://www.kikocosmetics.com/de-de/make-up/lippen/lipgloss/3d-hydra"), "kiko-it");
  assert.equal(slug("https://www.notino.de/kiko-milano/3d-hydra-lipgloss/"), "notino-eu");
  assert.equal(slug("https://www.douglas.it/it/p/123"), "douglas-de");
  assert.equal(slug("https://en.zalando.de/nike-air-max-90.html"), "zalando-de");
  assert.equal(slug("https://www.lookfantastic.co.uk/creed-aventus/1234.html"), "lookfantastic-uk");
  assert.equal(slug("https://shop.mango.com/de/damen/jeans"), "mango-gr");
  assert.equal(slug("https://www.amazon.de/dp/B0001"), "amazon-us");
  assert.equal(slug("https://www.zalando-lounge.de/campaigns/ZZO1"), "zalando-lounge-de", "Zalando Lounge is its own shop");
});

test("stores that are not on our site are left out", () => {
  assert.equal(slug("https://www.boots.com/kiko-lipgloss"), null);
  assert.equal(slug("https://www.parfumo.de/x"), null);
  assert.equal(slug("https://www.nakd.com/x"), null, "a 3-letter shop name (nak.gr) is matched only by exact address");
});

test("a Google link carries no shop address — the shop name is used instead", () => {
  assert.equal(slug("https://www.google.com/shopping/product/123", "Douglas.de"), "douglas-de");
  assert.equal(slug("https://www.google.com/shopping/product/123", "KIKO MILANO"), "kiko-it");
  assert.equal(slug("https://www.google.com/shopping/product/123", "Zara"), "zara-gr");
  assert.equal(slug("https://www.google.com/shopping/product/123", "Some Other Shop"), null);
  assert.equal(nameKey("Notino.de"), "notino");
});

const SHOPPING_DE = {
  shopping_results: [
    { title: "KIKO Milano 3D Hydra Lipgloss 05", source: "KIKO MILANO", link: "https://www.kikocosmetics.com/de-de/3d-hydra-lipgloss-05", extracted_price: 9.99, extracted_old_price: 12.99, thumbnail: "https://img.example/k.jpg", immersive_product_page_token: "tok-de" },
    { title: "KIKO Milano 3D Hydra Lipgloss 05", source: "Boots", link: "https://www.boots.com/x", extracted_price: 8.5 },
    { title: "KIKO Milano 3D Hydra Lipgloss", source: "Douglas.de", product_link: "https://www.google.com/shopping/product/77", link: "https://www.google.com/shopping/product/77", extracted_price: 10.95 },
    { title: "No price", source: "Notino.de", link: "https://www.notino.de/x" }
  ]
};
const STORES_DE = {
  product_results: {
    title: "KIKO Milano 3D Hydra Lipgloss 05 Soft Rose", brand: "KIKO Milano", thumbnails: ["https://img.example/p.jpg"],
    stores: [
      { name: "Notino.de", link: "https://www.notino.de/kiko/3d-hydra-05/", extracted_price: 8.9, extracted_original_price: 12.99 },
      { name: "Flaconi", link: "https://www.flaconi.de/kiko/3d-hydra/", extracted_price: 9.49 },
      { name: "KIKO MILANO", link: "https://www.kikocosmetics.com/de-de/3d-hydra-lipgloss-05", extracted_price: 9.99 },
      { name: "Parfumo", link: "https://www.parfumo.de/x", extracted_price: 7 }
    ]
  }
};

test("Shopping results: only our stores, real prices, the market's currency — and never a Google link", () => {
  const items = parseShopping(SHOPPING_DE, "de", match);
  assert.deepEqual(items.map((x) => x.store_slug), ["kiko-it"], "Douglas has only a Google link here, so it is left out");
  assert.ok(items.every((x) => !/google\./.test(new URL(x.url).hostname)));
  assert.equal(items[0].currency, "EUR"); assert.equal(items[0].country, "DE"); assert.equal(items[0].original_price, 12.99);
  assert.ok(items.every((x) => x.via === "google" && x.price > 0));
});

test("the store list of one product: every store of ours that sells it, with its own price and link", () => {
  const items = parseStores(STORES_DE, "de", match);
  assert.deepEqual(items.map((x) => [x.store_slug, x.price]), [["notino-eu", 8.9], ["flaconi-de", 9.49], ["kiko-it", 9.99]]);
  assert.ok(items.every((x) => x.title === "KIKO Milano 3D Hydra Lipgloss 05 Soft Rose"), "one product title for all stores — so they compare as the same product");
});

test("UK market: pounds and country GB", () => {
  const items = parseStores({ product_results: { title: "Creed Aventus 100ml", stores: [{ name: "LOOKFANTASTIC", link: "https://www.lookfantastic.co.uk/p", extracted_price: 245 }] } }, "uk", match);
  assert.equal(items[0].currency, "GBP"); assert.equal(items[0].country, "GB");
});

test("the whole Google step: one search per market, the store list for the best match, a failed market does not stop the others", async () => {
  const calls = [];
  const get = async (url) => {
    const u = new URL(url); calls.push(`${u.searchParams.get("engine")}:${u.searchParams.get("gl")}`);
    assert.equal(u.searchParams.get("api_key"), "KEY");
    if (u.searchParams.get("engine") === "google_shopping") {
      if (u.searchParams.get("gl") === "us") return { error: "Your account has run out of searches." };
      if (u.searchParams.get("gl") === "it") throw new Error("HTTP 500");
      return SHOPPING_DE;
    }
    assert.equal(u.searchParams.get("page_token"), "tok-de");
    return STORES_DE;
  };
  const r = await googleSearch({ q: "kiko 3d hydra lipgloss", terms: ["kiko", "3d", "hydra", "lipgloss"], stores: STORES, key: "KEY", countries: ["us", "de", "it"], get });
  assert.equal(r.calls, 4, "3 searches + 1 store list (only where the best match was found)");
  assert.equal(r.errors.length, 2);
  // listing KIKO 9.99 and store-list KIKO 9.99 with the same link are one offer
  assert.deepEqual(r.items.map((x) => x.store_slug).sort(), ["flaconi-de", "kiko-it", "notino-eu"]);
  assert.ok(r.items.every((x) => !/google\./.test(new URL(x.url).hostname)), "every link goes straight to a store");
});

test("covers: every query word must be in the title to deserve a full store comparison", () => {
  assert.equal(covers(["kiko", "hydra"], "KIKO Milano 3D Hydra Lipgloss"), true);
  assert.equal(covers(["kiko", "xtreme"], "KIKO Milano 3D Hydra Lipgloss"), false);
});
