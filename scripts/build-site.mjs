// Generates the crawlable pages from data/merchants.json. No dependencies, no token.
// Usage (from the repo root): node scripts/build-site.mjs
//
// Writes:  stores/<slug>/, locations/<city>/ (plus <city>/<category>/ and <city>/<mall>/),
//          merchant/<slug>/, how-koko-works/, sitemap.xml (an index of sitemap-hubs.xml
//          and sitemap-merchants.xml), data/slugs.json (appended, never pruned)
// Updates: the <!-- seo:NAME:start/end --> regions of index.html
//
// Output depends only on the data file (dates come from its generatedAt, never
// the clock), so re-running without new data produces no diff.
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";

const BASE_URL = "https://paradox2405.github.io/koko-merchants"; // no trailing slash
const SITE_NAME = "Koko Partner Merchants Directory (Unofficial)";
const MIN_MERCHANTS = 15; // hubs below this are too thin to publish
const MAX_LIST = 100; // merchants listed on one hub
const HOME_CARDS = 48; // matches PAGE in index.html
const MAX_OUTLETS = 3; // outlets shown per merchant on a city hub
const GROUP_MIN = 5; // a city page shows a "by type" group from this many merchants
const MAX_GROUPS = 8; // groups shown on a city page
const GROUP_NAMES = 5; // merchants named in each group
const MAX_TITLE = 60; // longer titles are cut in search results
const MAX_DESCRIPTION = 155;
const MERCHANT_PAGE_LIMIT = 1500; // phase 1: publish at most about this many merchant pages
const SIMILAR = 6; // "similar shops nearby" on a merchant page
const SLUGS_FILE = "data/slugs.json"; // merchant id -> slug, committed so URLs never change
const GUIDE_CHECKED = "2026-12-25"; // update when re-checking the guide against paykoko.com

const OFFICIAL_SITE = "https://www.paykoko.com/";
const APP_STORE = "https://apps.apple.com/lk/app/koko-buy-now-pay-later/id1568237541";
const PLAY_STORE = "https://play.google.com/store/apps/details?id=com.sl.koko.bnpl";

// Tags people shop by. Left out on purpose: channel and promo tags (socialmedia,
// instore, ecommerce, shoplocal, arrivals, deals, featured_stores, alldeals) and
// "shoes", which would duplicate the footwear hub.
const TAGS = {
  fashion: ["fashion", "Clothing & Fashion Stores"], // people search "clothing shops/stores", not "fashion"
  electronics: ["electronics", "Electronics Stores"],
  women: ["for-women", "Stores for Women"],
  lifestyle: ["lifestyle", "Lifestyle Stores"],
  appliances: ["appliances", "Home Appliance Stores"],
  men: ["for-men", "Stores for Men"],
  mobile: ["mobile-phones", "Mobile Phone Shops"],
  beauty: ["beauty", "Beauty Stores"],
  health: ["health", "Health Stores"],
  cosmetics: ["cosmetics", "Cosmetics Stores"],
  automotive: ["automotive", "Automotive Stores"],
  kokofood: ["food", "Restaurants and Food Shops"],
  footwear: ["footwear", "Footwear and Shoe Stores"],
  travel: ["travel", "Travel Services"],
  kids: ["kids", "Kids' Stores"],
  toys: ["toys", "Toy Shops"],
  watches: ["watches", "Watch Shops"],
  sports: ["sports", "Sports Stores"],
  fitness: ["fitness", "Fitness Stores"],
  grocery: ["grocery", "Grocery Stores"],
  supplement: ["supplements", "Supplement Stores"],
  gaming: ["gaming", "Gaming Stores"],
  pets: ["pets", "Pet Stores"],
};

// Towns shown in a city's "Near ..." section, whether or not they have a page yet.
const NEARBY = {
  kandy: ["peradeniya", "katugastota", "pilimathalawa", "digana", "akurana", "kundasale", "kadugannawa", "gampola"],
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : null);
const hue = (s) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
const num = (n) => n.toLocaleString("en-US");
const listPhrase = (items) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items.join(""));
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? "" : "s"}`;
const fmtDate = (d) => new Date(d).toLocaleDateString("en-GB", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
const byName = (a, b) => a.name.localeCompare(b.name);
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const chans = (m) => [m.offline && "In-store", m.online && "Online", m.social && "Social"].filter(Boolean);
const extLink = (href, text) => `<a href="${esc(href)}" target="_blank" rel="nofollow noopener">${esc(text)}</a>`;
const clip = (s, max) => (s.length <= max ? s : `${s.slice(0, max - 1).replace(/[\s,–-]+\S*$/, "")}…`);
// The first option that fits, else the last one cut at a word boundary.
const fit = (options, max = MAX_TITLE) => options.find((o) => o.length <= max) ?? clip(options.at(-1), max);
const prefixFor = (path) => "../".repeat(path.split("/").filter(Boolean).length);

const data = JSON.parse(await readFile("data/merchants.json", "utf8"));
const ALL = data.merchants || [];
if (!ALL.length || !data.generatedAt) { console.error("data/merchants.json has no merchants; nothing to build"); process.exit(1); }

const refTime = Date.parse(data.generatedAt);
const updated = fmtDate(data.generatedAt);
const lastmod = data.generatedAt.slice(0, 10);

// "Active" means on the data's date, not today's, because these pages stay static until the next refresh.
const isActive = (m) => !!m.discount && (!m.start || refTime >= Date.parse(m.start)) && (!m.end || refTime <= Date.parse(m.end) + 864e5 - 1);
const hasSite = (m) => !!safeUrl(m.siteUrl);
const score = (m) => (isActive(m) ? 4 : 0) + (hasSite(m) ? 2 : 0) + (m.locations.length ? 1 : 0);
const listable = (m) => !/^[\d\s+()-]+$/.test(m.name) && !/^Merchant \d+$/.test(m.name); // skip names that are just phone numbers or ids
const ranked = (ms) => ms.filter(listable).sort((a, b) => score(b) - score(a) || byName(a, b));

// ---------- places ----------
// Every outlet is resolved to one place key. The CMS `branch` field is used when it is set,
// after tidying spellings; outlets without a branch fall back to a known mall, then to a
// curated town named in the address.

// Curated towns: [display name, pattern]. Each pattern merges the CMS spellings of a branch
// ("Rathnapura", "Kegalla", "Katugasthota") and finds the town in addresses that have no
// branch. Add towns here; a town only gets a page at MIN_MERCHANTS or more. The list covers
// the Kandy area (the flagship city) and the provinces where Google Trends shows "koko
// payment" interest but the directory had no page (Sabaragamuwa 91, Uva 88; Dec 2026).
const TOWNS = {
  // Kandy and nearby (Central)
  kandy: ["Kandy", /\bkandy\b/],
  peradeniya: ["Peradeniya", /\bperadeniya\b/],
  katugastota: ["Katugastota", /\bkatugast?h?ota\b/],
  pilimathalawa: ["Pilimathalawa", /\bpilimatha?lawa\b/],
  digana: ["Digana", /\bdigana\b/],
  akurana: ["Akurana", /\bakurana\b/],
  kundasale: ["Kundasale", /\bkundasale\b/],
  kadugannawa: ["Kadugannawa", /\bkadugannawa\b/],
  gampola: ["Gampola", /\bgampola\b/],
  // Sabaragamuwa
  ratnapura: ["Ratnapura", /\brath?napura\b/],
  balangoda: ["Balangoda", /\bbalangoda\b/],
  kegalle: ["Kegalle", /\bkegall[ea]\b/],
  mawanella: ["Mawanella", /\bmawanella\b/],
  // Uva
  badulla: ["Badulla", /\bbadulla\b/],
  bandarawela: ["Bandarawela", /\bbandarawela\b/],
  // Elsewhere, where the CMS spells a town more than one way
  kalutara: ["Kalutara", /\bkaluth?ara\b/],
  polonnaruwa: ["Polonnaruwa", /\bpolonnaruwa\b/],
  dambulla: ["Dambulla", /\bdambulla\b/],
  batticaloa: ["Batticaloa", /\bbatticaloa\b/],
  jaffna: ["Jaffna", /\bjaffna\b/],
};
const TOWN_BRANCH = Object.entries(TOWNS).map(([key, [, re]]) => [key, new RegExp("^(?:" + re.source + ")$")]);

const BRANCH_ALIASES = {
  kcc: "kandy", "kandy city centre": "kandy", "kandy city center": "kandy", "cross st - kandy": "kandy",
  keleniya: "kelaniya",
  ogf: "colombo", "one galle face": "colombo", hcm: "colombo", "havelock city": "colombo", "havelock city mall": "colombo",
  ccc: "colombo", "colombo city centre": "colombo", "cinnamon grand colombo": "colombo",
};

function placeKey(branch) {
  const k = (branch || "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[\s.,]+$/, "");
  // "Colombo 3", "Colombo-06", "Colombo12" and postcodes such as "Colombo 00300" are one area each.
  const area = k.match(/^colombo\s*-?\s*0*(\d{1,2}?)(?:00)?$/);
  if (area && +area[1] >= 1 && +area[1] <= 15) return `colombo ${area[1].padStart(2, "0")}`;
  const bare = k.replace(/,?\s*\d{5}$/, "").trim(); // "Gampola, 20500", "Moratuwa 10400"
  return BRANCH_ALIASES[bare] ?? TOWN_BRANCH.find(([, re]) => re.test(bare))?.[0] ?? bare;
}
const cleanBranch = (b) => (b || "").trim().replace(/\s+/g, " ").replace(/[\s.,]+$/, "").replace(/,?\s*\d{5}$/, "").trim();

// Shopping malls that get their own page once MIN_MERCHANTS merchants have an outlet there.
// Matched on the outlet's address and name (not the branch, which some records use loosely).
const MALLS = [
  { name: "Kandy City Centre", short: "KCC", city: "kandy", re: /kandy\s*city\s*cent(?:re|er)|\bkcc\b/i },
  { name: "One Galle Face", short: "OGF", city: "colombo", re: /one\s*galle\s*face|\bogf\b/i },
  { name: "Liberty Plaza", city: "colombo", re: /liberty\s*plaza/i },
  { name: "Majestic City", city: "colombo", re: /majestic\s*city/i },
  { name: "Colombo City Centre", short: "CCC", city: "colombo", re: /colombo\s*city\s*cent(?:re|er)|\bccc\b/i },
  { name: "Unity Plaza", city: "colombo", re: /unity\s*plaza/i },
  { name: "Havelock City Mall", city: "colombo", re: /havelock\s*city|\bhcm\b/i },
  { name: "Marino Mall", city: "colombo", re: /marino\s*mall/i },
  { name: "Crescat Boulevard", city: "colombo", re: /crescat/i },
];
const mallText = (l) => `${l.address || ""} ${l.outlet || ""}`;

// For addresses, road names are removed first, because "Peradeniya Rd, Kandy" is in Kandy
// and "Kandy Rd, Kadawatha" (or "Badulla Rd, Bandarawela") is not in Kandy (or Badulla).
const ROADS = /\b[a-z]+(?:\s*-\s*[a-z]+)?\s+(?:rd|road|mawatha)\b/gi;
function townFromAddress(address) {
  const text = (address || "").toLowerCase().replace(ROADS, " ");
  let best = "", at = -1;
  for (const [key, [, re]] of Object.entries(TOWNS)) {
    for (const hit of text.matchAll(new RegExp(re.source, "g"))) if (hit.index > at) { at = hit.index; best = key; }
  }
  return best; // the last town named, since addresses end with the town
}

const PLACE = new Map(); // outlet -> place key
for (const m of ALL) {
  for (const l of m.locations) {
    let key = placeKey(l.branch);
    if (!key) key = MALLS.find((x) => x.re.test(mallText(l)))?.city || townFromAddress(l.address);
    PLACE.set(l, key);
  }
}
// The "Colombo" hub also covers the numbered areas, matching what ?loc=Colombo returns in the app.
const inPlace = (key, l) => (key === "colombo" ? /^colombo( \d\d)?$/.test(PLACE.get(l)) : PLACE.get(l) === key);
const isColomboArea = (key) => /^colombo \d\d$/.test(key);

// The outlets of `m` that pass `test`, without the repeats the CMS has for some outlets.
function outletsWhere(m, test) {
  const seen = new Set();
  return m.locations.filter((l) => {
    if (!test(l)) return false;
    const id = (l.address || l.outlet || l.branch || "").toLowerCase().replace(/\s+/g, " ").trim();
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

// A hub that lists outlets in one place: its members, and each member's outlets there.
function placeHub(hub, pool, test) {
  hub.outlets = new Map();
  for (const m of pool) {
    const here = outletsWhere(m, test);
    if (here.length) hub.outlets.set(m, here);
  }
  hub.members = [...hub.outlets.keys()];
  return hub;
}

// ---------- hubs ----------
// Store types people search for (Keyword Planner, Nov 2026: "koko payment tyre shop" gets
// 100-1K searches a month) that have no tag. Matched on whole words in the name and
// keywords, so keep the patterns tight: "mart" alone would catch "Shoe Mart".
const MATCHED = {
  tyres: ["tyre-shops", "Tyre Shops", /\b(tyres?|tires?)\b/, "tyre"],
  hotels: ["hotels", "Hotels and Resorts", /\b(hotels?|resorts?)\b/, "hotel"],
  computers: ["computer-shops", "Computer and Laptop Shops", /\b(computers?|laptops?)\b/, "computer"],
  salons: ["salons", "Salons", /\b(salons?|barbers?)\b/, "salon"],
  furniture: ["furniture", "Furniture Shops", /\b(furniture|mattress(es)?)\b/, "furniture"],
};

const tagHubs = [
  ...Object.entries(TAGS).map(([tag, [slug, label]]) => ({
    kind: "tag", tag, slug, label, path: `stores/${slug}/`,
    filter: `?tag=${encodeURIComponent(tag)}`,
    members: ALL.filter((m) => m.tags.includes(tag)),
  })),
  ...Object.values(MATCHED).map(([slug, label, re, word]) => ({
    kind: "tag", tag: null, slug, label, path: `stores/${slug}/`,
    filter: `?q=${encodeURIComponent(word)}`,
    members: ALL.filter((m) => re.test(`${m.name} ${m.search}`.toLowerCase())),
  })),
]
  .filter((h) => h.members.length >= MIN_MERCHANTS)
  .sort((a, b) => b.members.length - a.members.length);
for (const h of tagHubs) h.set = new Set(h.members);

const spellings = new Map(); // place key -> { spelling: count }
for (const [l, key] of PLACE) {
  const name = key && (TOWNS[key]?.[0] || cleanBranch(l.branch));
  if (!name) continue;
  const s = spellings.get(key) || {};
  s[name] = (s[name] || 0) + 1;
  spellings.set(key, s);
}
const placeName = (key) => TOWNS[key]?.[0] || Object.entries(spellings.get(key) || { [key]: 1 }).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
const cityHubs = [...spellings.keys()]
  .map((key) => {
    const name = placeName(key);
    return placeHub({ kind: "city", key, name, slug: slugify(key), path: `locations/${slugify(key)}/`, filter: `?loc=${encodeURIComponent(name)}` }, ALL, (l) => inPlace(key, l));
  })
  .filter((h) => h.members.length >= MIN_MERCHANTS && h.slug)
  .sort((a, b) => b.members.length - a.members.length || a.name.localeCompare(b.name));
const cityByKey = new Map(cityHubs.map((h) => [h.key, h]));

// Mall pages, under their city: /locations/kandy/kandy-city-centre/.
const mallHubs = MALLS.map((mall) => {
  const city = cityByKey.get(mall.city);
  if (!city) return null;
  const slug = slugify(mall.name);
  const display = mall.short ? `${mall.name} (${mall.short})` : mall.name;
  return placeHub({ kind: "mall", mall, city, slug, name: mall.name, display, path: `${city.path}${slug}/`, filter: city.filter },
    city.members, (l) => mall.re.test(mallText(l)) && inPlace(mall.city, l));
}).filter((h) => h && h.members.length >= MIN_MERCHANTS)
  .sort((a, b) => b.members.length - a.members.length || a.name.localeCompare(b.name));

// City x category pages: /locations/kandy/electronics/. Only for towns and cities (the
// numbered Colombo areas are covered by the Colombo pages), only at MIN_MERCHANTS or more,
// and never for lists that mostly repeat the city page or a bigger list in the same city:
// - "for-women" and "for-men" are audiences that re-slice clothing, so they're left out;
// - any other list whose Jaccard overlap with the city's own list or a bigger kept list is
//   NEAR_DUPLICATE or more (Kandy appliances: 0.66 with electronics; Horana electronics: 0.69
//   with all of Horana).
const AUDIENCE_TAGS = new Set(["women", "men"]);
const NEAR_DUPLICATE = 0.5;
const overlap = (a, b) => { const sb = new Set(b); const both = a.filter((m) => sb.has(m)).length; return both / (a.length + b.length - both); };
const cityCatLog = [];
const cityCatHubs = [];
for (const city of cityHubs.filter((h) => !isColomboArea(h.key))) {
  const candidates = tagHubs
    .filter((t) => !AUDIENCE_TAGS.has(t.tag))
    .map((t) => ({ t, members: city.members.filter((m) => t.set.has(m)) }))
    .filter((c) => c.members.length >= MIN_MERCHANTS)
    .sort((a, b) => b.members.length - a.members.length || a.t.label.localeCompare(b.t.label));
  const kept = [{ t: { slug: `all of ${city.name}` }, members: city.members }];
  for (const c of candidates) {
    const worst = kept.map((k) => ({ k, j: overlap(c.members, k.members) })).sort((a, b) => b.j - a.j)[0];
    const skip = worst.j >= NEAR_DUPLICATE;
    cityCatLog.push(`${city.name} x ${c.t.slug}: ${c.members.length} (max overlap ${worst.j.toFixed(2)} with ${worst.k.t.slug})${skip ? " -> skipped" : ""}`);
    if (skip) continue;
    kept.push(c);
    const hub = { kind: "citycat", city, cat: c.t, slug: c.t.slug, label: c.t.label, name: `${c.t.label} in ${city.name}`, path: `${city.path}${c.t.slug}/`, filter: `${c.t.filter}&loc=${encodeURIComponent(city.name)}` };
    hub.outlets = new Map(c.members.map((m) => [m, city.outlets.get(m)]));
    hub.members = c.members;
    cityCatHubs.push(hub);
  }
}

for (const h of [...cityHubs, ...mallHubs, ...cityCatHubs]) h.set = new Set(h.members);
const hubText = (h) => ({ tag: h.label, city: `Koko shops in ${h.name}`, mall: h.display, citycat: h.name })[h.kind];
const cityCatsOf = (city) => cityCatHubs.filter((h) => h.city === city);
const mallsOf = (city) => mallHubs.filter((h) => h.city === city);
// The city x category page for a city, falling back to Colombo's for the numbered areas.
const cityCatFor = (city, tagHub) => cityCatHubs.find((h) => h.cat === tagHub && (h.city === city || (isColomboArea(city.key) && h.city.key === "colombo")));

// ---------- merchant pages: selection and slugs ----------
// Quality gate: a real name (not a phone number or URL), a website or an outlet with an
// address, and at least one category tag.
const realName = (n) => listable({ name: n }) && /[a-z]{2}/i.test(n) && !/^(https?:|www\.)|:\/\/|\.[a-z]{2,6}\//i.test(n.trim());
const addressed = (m) => outletsWhere(m, (l) => (l.address || "").trim().length >= 5);
const gated = ALL.filter((m) => realName(m.name) && (hasSite(m) || addressed(m).length) && m.tags.some((t) => TAGS[t]));

// Phase 1 publishes the first tier that fits MERCHANT_PAGE_LIMIT, so Search Console can show
// the first batch being indexed before more are added. The priority hubs are where Search
// Console shows people searching for named stores (DSI Tyres, Samoon Tyre Works, Kandy shops).
const PRIORITY_PATHS = ["stores/tyre-shops/", "stores/hotels/", "locations/kandy/"];
const priority = new Set([...tagHubs, ...cityHubs].filter((h) => PRIORITY_PATHS.includes(h.path)).flatMap((h) => h.members));
const TIERS = [
  ["pass the quality gate", () => true],
  ["and have an outlet with an address", (m) => addressed(m).length > 0],
  ["and have 2+ outlets, a website, or are in a priority hub (tyres, hotels, Kandy)", (m) => addressed(m).length > 1 || hasSite(m) || priority.has(m)],
  ["and have 2+ outlets or a website", (m) => addressed(m).length > 1 || hasSite(m)],
  ["and have 2+ outlets", (m) => addressed(m).length > 1],
];
// Stores people searched for together with "koko" (Search Console queries and Google Trends
// rising topics, Dec 2026). They get a page whenever they pass the gate, whatever the tier.
const SEARCHED_STORES = /\b(dsi tyres?|samoon tyre|lady ?j|house of fashions?|pink arcade|tfs|cool planet|sky ?one|ethniqa|kids ?ware ?house|sridhara tyre|barracks clothing|brands ?global|mrf|donz emporium|msk computers|chroma tech|hello mobile|ss ?tech computers|nilantha tyre|ama perfumes|cute (?:&|and) cozy|fabulize|sports kingdom|dubaishopping)\b/i;
const tierLog = [];
let tierPool = gated;
let chosenTier = null;
for (const [label, test] of TIERS) {
  tierPool = tierPool.filter(test);
  const fits = tierPool.length <= MERCHANT_PAGE_LIMIT;
  tierLog.push(`${num(tierPool.length)} merchants ${label}${fits && !chosenTier ? "  <- phase 1" : ""}`);
  if (fits && !chosenTier) chosenTier = new Set(tierPool);
}
chosenTier ||= new Set(tierPool);
const searched = gated.filter((m) => SEARCHED_STORES.test(m.name));
const selected = gated.filter((m) => chosenTier.has(m) || searched.includes(m));
tierLog.push(`${num(searched.length)} searched-for stores pass the gate (${num(searched.filter((m) => !chosenTier.has(m)).length)} added outside the tier): ${searched.map((m) => m.name).join(", ")}`);

// Same-name records share one page, because the CMS has duplicates (Blue Line Collection,
// Raj Fragrances, Sothys...). The record with the most outlets leads; the page lists the
// outlets of every record in the group, and hub cards of any of them link to it.
const nameKey = (m) => slugify(m.name) || `id-${m.id}`;
const leadFirst = (a, b) => addressed(b).length - addressed(a).length || hasSite(b) - hasSite(a) || score(b) - score(a) || a.id - b.id;
const sameName = new Map();
for (const m of selected) sameName.set(nameKey(m), [...(sameName.get(nameKey(m)) || []), m]);
for (const group of sameName.values()) group.sort(leadFirst);
const published = [...sameName.values()].map((group) => group[0]);
const groupOf = (m) => sameName.get(nameKey(m));
tierLog.push(`${num(selected.length - published.length)} same-name duplicates folded into another record's page`);

// Slugs are slugify(name), plus the id only when the slug is taken. Once given, a slug is
// kept forever (also after the merchant leaves the data), so URLs never change or get reused.
const slugs = JSON.parse(await readFile(SLUGS_FILE, "utf8").catch(() => "{}"));
const takenSlugs = new Set(Object.values(slugs));
for (const m of [...published].sort((a, b) => a.id - b.id)) {
  if (slugs[m.id]) continue;
  const base = slugify(m.name) || "merchant";
  let slug = takenSlugs.has(base) ? `${base}-${m.id}` : base;
  while (takenSlugs.has(slug)) slug = `${slug}-${m.id}`;
  slugs[m.id] = slug;
  takenSlugs.add(slug);
}
const merchantPath = new Map(selected.map((m) => [m, `merchant/${slugs[groupOf(m)[0].id]}/`]));

// The pages and wording that already earn clicks in Search Console (Dec 2026), linked high
// on the home page and in every footer. Entries whose page isn't built are skipped.
const POPULAR = [
  ["Koko payment tyre shops", "stores/tyre-shops/"],
  ["Hotels that accept Koko Pay", "stores/hotels/"],
  ["Koko shops in Kandy", "locations/kandy/"],
  ["Koko shops in Colombo", "locations/colombo/"],
  ["Clothing stores that accept Koko", "stores/fashion/"],
  ["How Koko Pay works", "how-koko-works/"],
];
const builtPaths = new Set(["how-koko-works/", ...[...tagHubs, ...cityHubs].map((h) => h.path)]);
const popular = POPULAR.filter(([, path]) => builtPaths.has(path));

// The hubs of `pool` that share the most merchants with `hub`.
function related(hub, pool, limit) {
  return pool
    .filter((o) => o !== hub)
    .map((o) => ({ hub: o, n: hub.members.reduce((c, m) => c + (o.set.has(m) ? 1 : 0), 0) }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n || hubText(a.hub).localeCompare(hubText(b.hub)))
    .slice(0, limit);
}

// ---------- shared markup ----------
const jsonLd = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;

function headMeta({ title, description, path, prefix = "", type = "website" }) {
  const url = `${BASE_URL}/${path}`;
  return `<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(url)}">
<link rel="icon" href="${prefix}assets/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="${prefix}assets/apple-touch-icon.png">
<meta property="og:type" content="${type}">
<meta property="og:site_name" content="${esc(SITE_NAME)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:locale" content="en_LK">
<meta name="twitter:card" content="summary">`;
}

const HOME_CRUMB = "Koko shops in Sri Lanka";
// crumbs: [[name, path], ...] after the home page, ending with the current page.
const breadcrumbs = (crumbs) => jsonLd({
  "@context": "https://schema.org",
  "@type": "BreadcrumbList",
  itemListElement: [[HOME_CRUMB, ""], ...crumbs].map(([name, path], i) => ({ "@type": "ListItem", position: i + 1, name, item: `${BASE_URL}/${path}` })),
});

const DISCLAIMER = "Unofficial directory, not affiliated with Koko or any merchant. Discounts and locations change often, so confirm with the merchant or the Koko app before you buy.";

function footerNav(prefix) {
  const link = (h) => `<a href="${prefix}${h.path}">${esc(hubText(h))}</a>`;
  const popularPaths = new Set(popular.map(([, path]) => path));
  const notPopular = (h) => !popularPaths.has(h.path);
  return `<nav class="foot-nav" aria-label="Browse the directory">
    <a href="${prefix}">All Koko shops</a>
    ${popular.map(([text, path]) => `<a href="${prefix}${path}">${esc(text)}</a>`).join("\n    ")}
    ${tagHubs.filter(notPopular).slice(0, 6).map(link).join("\n    ")}
    ${cityHubs.filter(notPopular).slice(0, 6).map(link).join("\n    ")}
  </nav>`;
}

const lengthWarnings = [];
// Hubs are collections of merchants: CollectionPage + ItemList of the merchant pages listed
// on them (not a rich-result type, but it says what the page is). Merchant pages get no
// business markup, because we don't own or speak for those businesses.
function collectionLd({ name, description, path, members }) {
  const urls = [...new Set(members.filter((m) => merchantPath.has(m)).map((m) => merchantPath.get(m)))];
  const nameOf = new Map(members.filter((m) => merchantPath.has(m)).reverse().map((m) => [merchantPath.get(m), displayName(m.name)]));
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name,
    description,
    url: `${BASE_URL}/${path}`,
    inLanguage: "en",
    isPartOf: { "@type": "WebSite", name: SITE_NAME, url: `${BASE_URL}/` },
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: urls.length,
      itemListElement: urls.map((u, i) => ({ "@type": "ListItem", position: i + 1, url: `${BASE_URL}/${u}`, name: nameOf.get(u) })),
    },
  };
}

function page({ title, description, path, crumbs, body, jsonld = [] }) {
  if (title.length > MAX_TITLE) lengthWarnings.push(`title ${title.length} chars on /${path}: ${title}`);
  if (description.length > MAX_DESCRIPTION) lengthWarnings.push(`description ${description.length} chars on /${path}`);
  const prefix = prefixFor(path);
  const trail = crumbs.map(([name, p], i) => (i < crumbs.length - 1 ? `<a href="${prefix}${p}">${esc(name)}</a>` : esc(name)));
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headMeta({ title, description, path, prefix })}
<link rel="stylesheet" href="${prefix}assets/site.css">
<script>try{if(localStorage.getItem("theme")==="dark")document.documentElement.dataset.theme="dark"}catch{}</script>
${breadcrumbs(crumbs)}${jsonld.map((o) => `\n${jsonLd(o)}`).join("")}
</head>
<body>
<div class="wrap prose">
  <nav class="crumbs" aria-label="Breadcrumb"><a href="${prefix}">${HOME_CRUMB}</a> <span aria-hidden="true">›</span> ${trail.join(' <span aria-hidden="true">›</span> ')}</nav>
  <main>
${body}
  </main>
  <footer>
  ${footerNav(prefix)}
  <p>${DISCLAIMER}</p>
  </footer>
</div>
</body>
</html>
`;
}

// ---------- hub pages ----------
// A merchant's name, linked to its page when it has one.
const merchantName = (m, prefix) => (merchantPath.has(m) ? `<a href="${prefix}${merchantPath.get(m)}">${esc(displayName(m.name))}</a>` : esc(displayName(m.name)));

function merchantRow(m, hub) {
  const badge = isActive(m)
    ? ` <span class="badge">${esc(m.discount)}${m.end ? ` until ${esc(fmtDate(m.end))}` : ""}</span>`
    : "";
  const site = safeUrl(m.siteUrl);
  const tags = m.tags.filter((t) => TAGS[t]).slice(0, 4).map((t) => `<span class="chip">${esc(t === "kokofood" ? "food" : t)}</span>`).join("");
  let outlets = "";
  const here = hub.outlets?.get(m);
  if (here) {
    const items = here.slice(0, MAX_OUTLETS).map((l) => {
      const map = safeUrl(l.map);
      return `<li>${esc(l.address || l.outlet || l.branch)}${map ? ` ${extLink(map, "Map")}` : ""}</li>`;
    }).join("");
    const extra = here.length > MAX_OUTLETS ? `<li>and ${here.length - MAX_OUTLETS} more</li>` : "";
    outlets = `<ul class="outlets">${items}${extra}</ul>`;
  }
  return `<li class="mcard">
      <div class="top">${logoTile(m, { banner: false })}<div><strong>${merchantName(m, prefixFor(hub.path))}</strong>${badge}</div></div>
      <div class="meta">${chans(m).join(" · ")}${site ? ` · ${extLink(site, "Website")}` : ""}</div>
      ${outlets}${tags ? `<div class="chips">${tags}</div>` : ""}
    </li>`;
}

const chipLinks = (prefix, items) => `<div class="hub-links">
      ${items.map(([href, text, n]) => `<a class="chip-link" href="${prefix}${href}">${esc(text)}${n == null ? "" : ` <span>${num(n)}</span>`}</a>`).join("\n      ")}
  </div>`;
const memberList = (hub, list) => `<ul class="mlist">
    ${list.map((m) => merchantRow(m, hub)).join("\n    ")}
  </ul>`;
const listHeading = (shown, n) => (shown < n ? `${num(shown)} of ${num(n)} merchants` : `All ${plural(n, "merchant")}`);
const countsOf = (ms) => ({ online: ms.filter((m) => m.online).length, offline: ms.filter((m) => m.offline).length, social: ms.filter((m) => m.social).length, active: ms.filter(isActive).length });
const updatedLine = (prefix, active) => `<p class="sub">Data updated ${esc(updated)}.${active ? ` ${plural(active, "listing")} had an active discount on that date.` : ""} Koko splits a purchase into 3 instalments: <a href="${prefix}how-koko-works/">see how it works</a>. Confirm with the merchant or the Koko app before you buy.</p>`;
// The most common store types in a list, as tag hubs with their counts there.
const topTypes = (ms, min = 1) => tagHubs
  .filter((t) => !AUDIENCE_TAGS.has(t.tag))
  .map((t) => ({ t, ms: ms.filter((m) => t.set.has(m)) }))
  .filter((g) => g.ms.length >= min)
  .sort((a, b) => b.ms.length - a.ms.length || a.t.label.localeCompare(b.t.label));

// Extra sections for the hubs that already earn clicks (Search Console, Dec 2026).
// Tyre brands are only named where a merchant's own name shows them.
const TYRE_BRANDS = /\b(dsi|mrf|ceat|bridgestone|michelin|yokohama|dunlop|apollo|maxxis|kumho|hankook|continental|goodyear|pirelli|toyo|falken|linglong|giti)\b/gi;
const BIKE_SHOP = /\b(bikes?|motor ?bikes?|motorcycles?|scooters?)\b/i;
// Hotel areas, matched on the outlet's branch and address with road names removed (so
// "Puttalam - Colombo Rd, Negombo" is Negombo). Checked in order; Colombo last.
const HOTEL_AREAS = [
  ["Negombo and the west coast", /negombo|negambo|marawila|waikkal|uswetakeiyawa|wilpattu|chilaw|kalpitiya|puttalam/],
  ["Kalutara, Bentota and the south coast", /wadduwa|kalutara|beruwala|bentota|ahungalla|ambalangoda|hikkaduwa|galle|unawatuna|thalpe|ahangama|weligama|mirissa|matara|dikwella|tangalle|hambantota|tissamaharama|yala|kataragama/],
  ["Kandy and the hill country", /kandy|kundasale|wattegama|nuwara eliya|nuwera eliya|hatton|\bella\b|bandarawela|badulla|haputale|beragala|deniyaya|knuckles/],
  ["Cultural Triangle", /sigiriya|dambulla|habarana|kandalama|anuradhapura|polonnaruwa|minneriya/],
  ["East coast", /pasikuda|pasikudah|passikudah|kalkudah|trincomalee|batticaloa|arugam/],
  ["Colombo", /\bcolombo\b|\bcol \d|\b00[1-9]00\b/],
];
const hotelArea = (l) => {
  const text = `${l.branch || ""} ${l.address || ""} ${l.outlet || ""}`.toLowerCase().replace(ROADS, " ");
  return HOTEL_AREAS.find(([, re]) => re.test(text))?.[0] || "Other areas";
};

// Outlets of a hub's members grouped by an area function, biggest area first.
function outletsByArea(members, areaOf) {
  const areas = new Map();
  for (const m of members) {
    const outlets = outletsWhere(m, () => true);
    if (!outlets.length) { const k = "No outlet listed"; areas.set(k, [...(areas.get(k) || []), { m, l: null }]); continue; }
    for (const l of outlets) { const k = areaOf(l); areas.set(k, [...(areas.get(k) || []), { m, l }]); }
  }
  return [...areas.entries()].sort((x, y) => (x[0] === "No outlet listed") - (y[0] === "No outlet listed") || (x[0] === "Other areas") - (y[0] === "Other areas") || y[1].length - x[1].length || x[0].localeCompare(y[0]));
}
const outletLine = (prefix, m, l, extra = "") => {
  const map = l && safeUrl(l.map);
  return `<li>${merchantName(m, prefix)}${l ? `: ${esc(l.address || l.outlet || l.branch || "")}` : ""}${map ? ` ${extLink(map, "Map")}` : ""}${extra}</li>`;
};

function tyreSections(hub, prefix) {
  const byCity = outletsByArea(hub.members, (l) => (PLACE.get(l) ? placeName(PLACE.get(l)) : "Other areas"));
  const cityLink = (name) => { const h = cityHubs.find((c) => c.name === name); return h ? `<a href="${prefix}${h.path}">${esc(name)}</a>` : esc(name); };
  const brands = new Map();
  for (const m of hub.members) for (const b of m.name.matchAll(TYRE_BRANDS)) brands.set(b[1].toUpperCase(), [...(brands.get(b[1].toUpperCase()) || []), m]);
  const bikes = ALL.filter((m) => m.tags.includes("automotive") && BIKE_SHOP.test(m.name) && listable(m)).sort(byName);
  return `<h2 id="by-city">Tyre shops near you, by city</h2>
  ${byCity.map(([area, rows]) => `<h3>${area === "Other areas" || area === "No outlet listed" ? esc(area) : cityLink(area)} <span class="unit">${plural(rows.length, area === "No outlet listed" ? "shop" : "outlet")}</span></h3>
  <ul class="outlet-list">
    ${rows.map(({ m, l }) => outletLine(prefix, m, l)).join("\n    ")}
  </ul>`).join("\n  ")}
  ${brands.size ? `<h2>Tyre brands</h2>
  <p>Brands named in the merchant list: ${listPhrase([...brands].map(([brand, ms]) => `${esc(brand)} (${listPhrase(ms.map((m) => merchantName(m, prefix)))})`))}. The other shops don't say which brands they sell, so ask before you go.</p>` : ""}
  ${bikes.length ? `<h2 id="bike-tyres">Bike tyres</h2>
  <p>Koko's merchant list doesn't say which tyre shops fit motorbike or bicycle tyres, so call ahead. These automotive shops that accept Koko have "bike" or "motorcycle" in their name:</p>
  <ul class="outlet-list">
    ${bikes.map((m) => { const where = [...new Set(outletsWhere(m, () => true).map((l) => PLACE.get(l)).filter(Boolean))].map(placeName); return `<li>${merchantName(m, prefix)}${where.length ? ` <span class="unit">${esc(where.join(", "))}</span>` : ""}</li>`; }).join("\n    ")}
  </ul>` : ""}`;
}

function hotelSections(hub, prefix) {
  const areas = outletsByArea(hub.members, hotelArea);
  const booking = (m) => { const site = safeUrl(m.siteUrl); return site ? ` · Book online: ${extLink(site, shortUrl(site))}` : " · No booking website listed"; };
  return `<h2 id="by-area">Hotels that accept Koko, by area</h2>
  ${areas.map(([area, rows]) => `<h3>${esc(area)} <span class="unit">${plural(rows.length, "hotel")}</span></h3>
  <ul class="outlet-list">
    ${rows.map(({ m, l }) => outletLine(prefix, m, l, booking(m))).join("\n    ")}
  </ul>`).join("\n  ")}`;
}
const HUB_EXTRAS = { "tyre-shops": tyreSections, hotels: hotelSections };

function tagPage(hub) {
  const n = hub.members.length;
  const { online, offline, social, active } = countsOf(hub.members);
  const list = ranked(hub.members).slice(0, MAX_LIST);
  const prefix = prefixFor(hub.path);
  const phrase = hub.label.toLowerCase();
  const relTags = related(hub, tagHubs, 6);
  const relCities = related(hub, cityHubs, 6);
  const relLinks = (rel) => chipLinks(prefix, rel.map((r) => [r.hub.path, r.hub.kind === "tag" ? r.hub.label : r.hub.name, r.n]));
  const topCities = relCities.slice(0, 3).map((r) => r.hub.name);

  // Search Console, Keyword Planner and Google Trends: "koko payment" beats "koko pay", so it leads.
  let h1 = `${hub.label} That Accept Koko Payment in Sri Lanka`;
  let title = `Koko Payment ${hub.label} in Sri Lanka (${num(n)})`;
  let description = `${num(n)} ${phrase} in Sri Lanka that accept Koko payment: ${num(online)} online, ${num(offline)} in-store. Unofficial directory, updated ${updated}.`;
  let intro = `The directory lists ${plural(n, "merchant")} under ${esc(phrase)} that accept Koko: ${num(online)} sell online, ${num(offline)} have in-store outlets and ${num(social)} sell through social media.${topCities.length ? ` Many have outlets in ${esc(topCities.join(", "))}.` : ""}`;
  if (hub.slug === "tyre-shops") {
    description = fit([
      `${num(n)} tyre shops in Sri Lanka that accept Koko payment, by city with addresses and map links${topCities.length ? `: ${listPhrase(topCities)}` : ""}. Unofficial, updated ${updated}.`,
      `${num(n)} tyre shops in Sri Lanka that accept Koko payment, by city with addresses and map links. Unofficial, updated ${updated}.`,
    ], MAX_DESCRIPTION);
    intro = `Yes — ${num(n)} tyre shops in Sri Lanka accept Koko payment. Find the one nearest you below, by city, with the address and a map link for each outlet. ${num(online)} also sell online.`;
  }
  if (hub.slug === "hotels") {
    const bookable = hub.members.filter(hasSite).length;
    h1 = "Hotels That Accept Koko Payment in Sri Lanka";
    title = fit([`Hotels That Accept Koko Payment in Sri Lanka (${num(n)})`, `Koko Payment Hotels in Sri Lanka (${num(n)})`]);
    description = fit([
      `Koko Pay hotels in Sri Lanka: ${num(n)} hotels and resorts that accept Koko payment, by area, with booking links where listed. Unofficial, updated ${updated}.`,
      `Koko Pay hotels: ${num(n)} hotels and resorts in Sri Lanka that accept Koko payment, by area, with booking links. Unofficial, updated ${updated}.`,
      `${num(n)} hotels in Sri Lanka that accept Koko payment, by area. Unofficial, updated ${updated}.`,
    ], MAX_DESCRIPTION);
    intro = `Yes, you can pay for these hotels with Koko: ${num(n)} hotels and resorts across Sri Lanka accept Koko payment, and ${num(bookable)} list a website where you can book online. They're grouped by area below.`;
  }

  // "Near me" searches: the city pages for this store type are the answer.
  const local = cityCatHubs.filter((h) => h.cat === hub).sort((a, b) => b.members.length - a.members.length || a.city.name.localeCompare(b.city.name));
  const localGroups = local.slice(0, 2).map((h) => `<section class="group">
    <h3>${esc(hub.label)} in ${esc(h.city.name)} <span>${num(h.members.length)}</span></h3>
    <p>${listPhrase(ranked(h.members).slice(0, GROUP_NAMES).map((m) => merchantName(m, prefix)))} and more. <a href="${prefix}${h.path}">See all ${num(h.members.length)} ${esc(phrase)} in ${esc(h.city.name)}</a></p>
  </section>`);
  const extras = HUB_EXTRAS[hub.slug]?.(hub, prefix) || "";

  const body = `  <h1>${esc(h1)}</h1>
  <p class="lede">${intro}</p>
  ${updatedLine(prefix, active)}
  <p><a class="cta" href="${prefix}${hub.filter}">${!hub.tag ? `Search the full directory for "${esc(decodeURIComponent(hub.filter.slice(3)))}"` : `Search and filter all ${esc(phrase)}`}</a></p>
  ${local.length ? `<h2>Find ${esc(phrase)} near you</h2>
  <div class="groups">
  ${localGroups.join("\n  ")}
  </div>
  ${local.length > 2 ? chipLinks(prefix, local.slice(2).map((h) => [h.path, `${hub.label} in ${h.city.name}`, h.members.length])) : ""}` : ""}
  ${extras}
  <h2>${listHeading(list.length, n)}</h2>
  ${memberList(hub, list)}
  ${relTags.length ? `<h2>Related store types</h2>
  ${relLinks(relTags)}` : ""}
  ${relCities.length ? `<h2>Where to find ${esc(phrase)}</h2>
  ${relLinks(relCities)}` : ""}`;

  return page({ title, description, path: hub.path, crumbs: [[hub.label, hub.path]], body, jsonld: [collectionLd({ name: h1, description, path: hub.path, members: list })] });
}

// "Level 3, unit 68" from "No L3-68, Kandy City Centre", "1st floor" from "1st Floro, KCC Mall".
const UNIT = /\b(?:L(?:evel)?\s*\/?\s*-?\s*\d{1,2}(?:\s*[-–,]\s*(?:No:?\s*)?\d{1,3}[A-Z]?)?|(?:lower ground|upper ground|ground|first|second|third|fourth|\d(?:st|nd|rd|th))\s+flo\w*)/i;
function unitOf(l) {
  const hit = mallText(l).match(UNIT);
  if (!hit) return { text: "", level: 99 };
  const lv = hit[0].match(/^L(?:evel)?\s*\/?\s*-?\s*(\d{1,2})(?:\s*[-–,]\s*(?:No:?\s*)?(\d{1,3}[A-Z]?))?$/i);
  if (lv) return { text: `Level ${+lv[1]}${lv[2] ? `, unit ${lv[2]}` : ""}`, level: +lv[1] };
  const words = { ground: 0, "lower ground": 0, "upper ground": 0, first: 1, second: 2, third: 3, fourth: 4 };
  const floor = hit[0].toLowerCase().replace(/\s+flo\w*$/, "");
  const level = words[floor] ?? (parseInt(floor, 10) || 99);
  return { text: `${floor.charAt(0).toUpperCase()}${floor.slice(1)} floor`, level };
}

// A compact list of the outlets in a mall: name, unit or floor, map link.
function mallOutletList(hub, prefix) {
  const rows = [];
  for (const [m, outlets] of hub.outlets) for (const l of outlets) rows.push({ m, l, unit: unitOf(l) });
  rows.sort((a, b) => a.unit.level - b.unit.level || byName(a.m, b.m) || a.unit.text.localeCompare(b.unit.text));
  return `<ul class="outlet-list">
    ${rows.map(({ m, l, unit }) => {
      const map = safeUrl(l.map);
      return `<li><strong>${merchantName(m, prefix)}</strong>${unit.text ? ` <span class="unit">${esc(unit.text)}</span>` : ""}${map ? ` ${extLink(map, "Map")}` : ""}</li>`;
    }).join("\n    ")}
  </ul>`;
}

// Colombo's numbered postal areas and their best-known names.
const COLOMBO_AREAS = { 1: "Fort", 2: "Slave Island", 3: "Kollupitiya", 4: "Bambalapitiya", 5: "Havelock Town", 6: "Wellawatte", 7: "Cinnamon Gardens", 8: "Borella", 9: "Dematagoda", 10: "Maradana", 11: "Pettah", 12: "Hulftsdorp", 13: "Kotahena", 14: "Grandpass", 15: "Mattakkuliya" };

function cityPage(hub) {
  const n = hub.members.length;
  const { online, active } = countsOf(hub.members);
  const list = ranked(hub.members).slice(0, MAX_LIST);
  const prefix = prefixFor(hub.path);
  const malls = mallsOf(hub);
  const types = topTypes(hub.members, GROUP_MIN);

  // Search Console: "kandy koko payment", "koko kandy", "does kandy have koko payment".
  const h1 = `Koko Payment Shops in ${hub.name}`;
  const title = fit([`Koko Payment Shops in ${hub.name} (${num(n)}) – Koko Pay Stores`, `Koko Payment Shops in ${hub.name} (${num(n)})`, `Koko Shops in ${hub.name} (${num(n)})`]);
  const description = fit([
    `Koko payment shops in ${hub.name}: ${plural(n, "merchant")} with outlets there that accept Koko Pay, with addresses and maps. Unofficial, updated ${updated}.`,
    `${plural(n, "shop")} in ${hub.name} that accept Koko Pay, with addresses and maps. Unofficial, updated ${updated}.`,
  ], MAX_DESCRIPTION);

  const inMalls = malls.slice(0, 2).map((x) => `${num(x.members.length)} in ${x.display}`);
  const commonly = types.slice(0, 3).map((g) => g.t.label.toLowerCase());
  const intro = `Yes — ${plural(n, "shop")} in ${esc(hub.name)} accept Koko${inMalls.length ? `, including ${esc(listPhrase(inMalls))}` : ""}.${commonly.length ? ` The most common types are ${esc(listPhrase(commonly))}.` : ""} ${num(online)} of them also sell online. Addresses and map links are below.`;

  const groups = types.slice(0, MAX_GROUPS).map(({ t, ms }) => {
    const sub = cityCatFor(hub, t);
    const names = ranked(ms).slice(0, GROUP_NAMES).map((m) => merchantName(m, prefix));
    const more = sub
      ? `<a href="${prefix}${sub.path}">See all ${sub.city === hub ? num(ms.length) : num(sub.members.length)} ${esc(t.label.toLowerCase())} in ${esc(sub.city.name)}</a>`
      : `<a href="${prefix}${t.path}">${esc(t.label)} across Sri Lanka</a>`;
    return `<section class="group">
    <h3>${esc(t.label)} in ${esc(hub.name)} <span>${num(ms.length)}</span></h3>
    <p>${listPhrase(names)}${ms.length > names.length ? " and more" : ""}. ${more}</p>
  </section>`;
  });

  let mallSection = "";
  if (malls.length === 1) {
    const [mall] = malls;
    mallSection = `<h2 id="${mall.slug}">${esc(mall.display)}</h2>
  <p>${plural(mall.members.length, "shop")} in ${esc(mall.name)} accept Koko. <a href="${prefix}${mall.path}">${esc(mall.name)} directory: shops by floor, with map links</a>.</p>
  ${mallOutletList(mall, prefix)}`;
  } else if (malls.length) {
    mallSection = `<h2>Shopping malls in ${esc(hub.name)}</h2>
  ${chipLinks(prefix, malls.map((x) => [x.path, x.display, x.members.length]))}`;
  }

  let nearSection = "";
  const near = (NEARBY[hub.key] || []).map((key) => {
    const town = cityByKey.get(key) || placeHub({ name: placeName(key) }, ALL, (l) => PLACE.get(l) === key);
    return { key, town, page: cityByKey.get(key) };
  }).filter((x) => x.town.members.length);
  if (near.length) {
    nearSection = `<h2>Near ${esc(hub.name)}</h2>
  <ul class="near">
    ${near.map(({ town, page: p }) => p
      ? `<li><a href="${prefix}${p.path}">Koko shops in ${esc(town.name)}</a> (${plural(town.members.length, "shop")})</li>`
      : `<li><strong>${esc(town.name)}</strong> (${plural(town.members.length, "shop")}): ${listPhrase(ranked(town.members).map((m) => merchantName(m, prefix)))}</li>`).join("\n    ")}
  </ul>`;
  }

  // "koko colombo 3": an index of the numbered areas, linking the ones with a page.
  let areaSection = "";
  if (hub.key === "colombo") {
    const areas = Object.entries(COLOMBO_AREAS).map(([no, area]) => {
      const key = `colombo ${no.padStart(2, "0")}`;
      const count = cityByKey.get(key)?.members.length ?? ALL.filter((m) => m.locations.some((l) => PLACE.get(l) === key)).length;
      return { key, label: `Colombo ${no.padStart(2, "0")} (${area})`, count, page: cityByKey.get(key) };
    }).filter((x) => x.count);
    areaSection = `<h2 id="areas">Colombo 1–15 areas</h2>
  <ul class="near">
    ${areas.map((x) => `<li>${x.page ? `<a href="${prefix}${x.page.path}">${esc(x.label)}</a>` : esc(x.label)} (${plural(x.count, "shop")})</li>`).join("\n    ")}
  </ul>`;
  }
  const parentLink = isColomboArea(hub.key) && cityByKey.get("colombo")
    ? `<p>${esc(hub.name)}${COLOMBO_AREAS[+hub.key.slice(-2)] ? ` (${esc(COLOMBO_AREAS[+hub.key.slice(-2)])})` : ""} is one of Colombo's numbered areas. See also: <a href="${prefix}${cityByKey.get("colombo").path}">all Koko shops in Colombo</a> · <a href="${prefix}${cityByKey.get("colombo").path}#areas">other Colombo areas</a></p>`
    : "";

  const subPages = cityCatsOf(hub);
  const relCities = related(hub, cityHubs, 6);
  const body = `  <h1>${esc(h1)}</h1>
  <p class="lede">${intro}</p>
  ${updatedLine(prefix, active)}
  <p><a class="cta" href="${prefix}${hub.filter}">Search and filter all shops in ${esc(hub.name)}</a></p>
  ${parentLink}
  ${groups.length ? `<h2>Koko shops in ${esc(hub.name)} by type</h2>
  <div class="groups">
  ${groups.join("\n  ")}
  </div>` : ""}
  ${mallSection}
  ${areaSection}
  ${nearSection}
  <h2>Koko shops near you in ${esc(hub.name)}: ${listHeading(list.length, n).replace(/^All/, "all")}</h2>
  ${memberList(hub, list)}
  ${subPages.length ? `<h2>Shop by type in ${esc(hub.name)}</h2>
  ${chipLinks(prefix, subPages.map((h) => [h.path, h.label, h.members.length]))}` : ""}
  ${relCities.length ? `<h2>Nearby and related locations</h2>
  ${chipLinks(prefix, relCities.map((r) => [r.hub.path, r.hub.name, r.n]))}` : ""}`;

  return page({ title, description, path: hub.path, crumbs: [[hub.name, hub.path]], body, jsonld: [collectionLd({ name: h1, description, path: hub.path, members: list })] });
}

function cityCatPage(hub) {
  const { city, cat } = hub;
  const n = hub.members.length;
  const { online, active } = countsOf(hub.members);
  const list = ranked(hub.members).slice(0, MAX_LIST);
  const prefix = prefixFor(hub.path);
  const lower = cat.label.toLowerCase();

  const h1 = `${cat.label} in ${city.name} That Accept Koko Payment`;
  const title = fit([`Koko Payment ${cat.label} in ${city.name} (${num(n)})`, `${cat.label} in ${city.name} (${num(n)}) – Koko`, `${cat.label} in ${city.name} (${num(n)})`]);
  const description = fit([
    `${num(n)} ${lower} in ${city.name} that accept Koko payment, with the address and a map link for each outlet. Unofficial directory, updated ${updated}.`,
    `${num(n)} ${lower} in ${city.name} that accept Koko Pay, with addresses and maps. Unofficial, updated ${updated}.`,
  ], MAX_DESCRIPTION);

  const malls = mallsOf(city).map((x) => ({ x, k: hub.members.filter((m) => x.set.has(m)).length })).filter((r) => r.k);
  const intro = `Yes — ${num(n)} ${esc(lower)} with outlets in ${esc(city.name)} accept Koko payment.${malls.length ? ` ${esc(listPhrase(malls.slice(0, 2).map((r) => `${num(r.k)} are in ${r.x.name}`)))}.` : ""} ${num(online)} of them also sell online. Addresses and map links are below.`;

  const others = cityCatsOf(city).filter((h) => h !== hub);
  const elsewhere = cityCatHubs.filter((h) => h.cat === cat && h !== hub);
  const body = `  <h1>${esc(h1)}</h1>
  <p class="lede">${intro}</p>
  ${updatedLine(prefix, active)}
  <p><a class="cta" href="${prefix}${hub.filter}">Search and filter these ${esc(lower)}</a></p>
  <p>See also: <a href="${prefix}${city.path}">all Koko shops in ${esc(city.name)}</a> · <a href="${prefix}${cat.path}">${esc(cat.label)} across Sri Lanka</a></p>
  <h2>${listHeading(list.length, n)}</h2>
  ${memberList(hub, list)}
  ${others.length ? `<h2>Other shops in ${esc(city.name)}</h2>
  ${chipLinks(prefix, others.map((h) => [h.path, h.label, h.members.length]))}` : ""}
  ${elsewhere.length ? `<h2>${esc(cat.label)} in other cities</h2>
  ${chipLinks(prefix, elsewhere.map((h) => [h.path, h.city.name, h.members.length]))}` : ""}`;

  return page({ title, description, path: hub.path, crumbs: [[city.name, city.path], [hub.name, hub.path]], body, jsonld: [collectionLd({ name: h1, description, path: hub.path, members: list })] });
}

function mallPage(hub) {
  const { mall, city } = hub;
  const n = hub.members.length;
  const { active } = countsOf(hub.members);
  const prefix = prefixFor(hub.path);
  const types = topTypes(hub.members);

  // Search Console: "kandy city centre directory", "kandy shopping complex".
  const h1 = `${hub.display} Shops That Accept Koko Payment`;
  const title = fit([`${hub.display} Shops That Accept Koko Payment (${num(n)})`, `${mall.name} Shops That Accept Koko Payment (${num(n)})`, `${hub.display} Shops That Accept Koko (${num(n)})`, `${mall.name} Shops That Accept Koko (${num(n)})`, `${mall.name} Koko Shops (${num(n)})`]);
  const description = fit([
    `${mall.name} directory: ${num(n)} shops in ${mall.short || mall.name} that accept Koko Pay, with floor or unit and map links. Unofficial, updated ${updated}.`,
    `${mall.name} directory: ${num(n)} shops that accept Koko Pay, with units and maps. Unofficial, updated ${updated}.`,
  ], MAX_DESCRIPTION);
  const intro = `Yes — ${plural(n, "shop")} in ${esc(hub.display)}, ${esc(city.name)}, accept Koko.${types.length ? ` Most are ${esc(listPhrase(types.slice(0, 3).map((g) => `${g.t.label.toLowerCase()} (${num(g.ms.length)})`)))}.` : ""} Floors and units are taken from each outlet's address where it gives one.`;

  const otherMalls = mallsOf(city).filter((h) => h !== hub);
  const subPages = cityCatsOf(city);
  const body = `  <h1>${esc(h1)}</h1>
  <p class="lede">${intro}</p>
  ${updatedLine(prefix, active)}
  <p>See also: <a href="${prefix}${city.path}">all Koko shops in ${esc(city.name)}</a></p>
  <h2>Shops in ${esc(mall.short || mall.name)} that accept Koko payment</h2>
  ${mallOutletList(hub, prefix)}
  ${otherMalls.length ? `<h2>Other malls in ${esc(city.name)}</h2>
  ${chipLinks(prefix, otherMalls.map((h) => [h.path, h.display, h.members.length]))}` : ""}
  ${subPages.length ? `<h2>Shop by type in ${esc(city.name)}</h2>
  ${chipLinks(prefix, subPages.map((h) => [h.path, h.label, h.members.length]))}` : ""}`;

  return page({ title, description, path: hub.path, crumbs: [[city.name, city.path], [mall.name, hub.path]], body, jsonld: [collectionLd({ name: h1, description, path: hub.path, members: [...hub.members].sort(byName) })] });
}

// ---------- merchant pages ----------
// The location page for a place key: its own page, or Colombo's for a numbered area without one.
const hubForPlace = (key) => cityByKey.get(key) || (/^colombo( \d\d)?$/.test(key) ? cityByKey.get("colombo") : null);
const shortUrl = (u) => u.replace(/^https?:\/\/(www\.)?/i, "").replace(/[?#].*$/, "").replace(/\/$/, "");
// Some CMS names are all lower case ("new samoon tyre works"); capitalise those for headings.
const displayName = (n) => (/[A-Z]/.test(n) ? n : n.replace(/(^|[\s(&/-])([a-z])/g, (_, a, b) => a + b.toUpperCase()));

function merchantPage(m) {
  const path = merchantPath.get(m);
  const prefix = prefixFor(path);
  const name = displayName(m.name.trim());
  const group = groupOf(m);
  const outlets = outletsWhere({ locations: group.flatMap((r) => r.locations) }, () => true);
  const n = outlets.length;
  const site = safeUrl(m.siteUrl) || group.map((r) => safeUrl(r.siteUrl)).find(Boolean);
  const social = safeUrl(m.socialUrl) || group.map((r) => safeUrl(r.socialUrl)).find(Boolean);
  const online = group.some((r) => r.online) || !!site;
  const onSocial = group.some((r) => r.social);
  // In-store only when Koko's data says so (the flag or the "In Store" type), not just because an outlet is listed.
  const inStore = n > 0 && group.some((r) => r.offline || r.types.includes("In Store"));

  // Outlets grouped by place, biggest first.
  const byPlace = new Map();
  for (const l of outlets) {
    const key = PLACE.get(l) || "";
    if (!byPlace.has(key)) byPlace.set(key, []);
    byPlace.get(key).push(l);
  }
  const groups = [...byPlace.entries()]
    .map(([key, ls]) => ({ key, ls, name: key ? placeName(key) : "Other locations", hub: key ? hubForPlace(key) : null }))
    .sort((a, b) => !a.key - !b.key || b.ls.length - a.ls.length || a.name.localeCompare(b.name));
  const places = groups.filter((g) => g.key);
  const main = places[0];
  const cityHubsHere = [...new Set(places.map((g) => g.hub).filter(Boolean))];
  const types = tagHubs.filter((h) => group.some((r) => h.set.has(r)));

  const channelText = [online && "online", inStore && `in-store at ${plural(n, "outlet")}`, onSocial && "on social media"].filter(Boolean);
  const chanTitle = online && inStore ? "Online & In-Store" : inStore ? "In-Store" : "Online";
  const fallback = `${clip(name, MAX_TITLE - 15)} – Koko Payment`;
  const title = fit(places.length === 1
    ? [`Does ${name} Accept Koko Payment? (${main.name})`, `Does ${name} Accept Koko? (${main.name})`, `${name} Koko Payment – ${chanTitle}`, `Does ${name} Accept Koko?`, fallback]
    : [`${name} Koko Payment – ${chanTitle}`, `Does ${name} Accept Koko Payment?`, `Does ${name} Accept Koko?`, fallback]);
  const chanDesc = listPhrase([online && "online", inStore && "in-store"].filter(Boolean));
  const where = (k) => (places.length ? ` in ${listPhrase(places.slice(0, k).map((g) => g.name))}${places.length > k ? " and more" : ""}` : "");
  const tail = `Unofficial directory, updated ${updated}.`;
  const description = fit(inStore
    ? [3, 2, 1, 0].map((k) => `${name} accepts Koko Pay ${chanDesc} at ${plural(n, "outlet")}${k ? where(k) : ""}. ${tail}`)
    : [`${name} accepts Koko Pay ${chanDesc || "on social media"}. ${tail}`], MAX_DESCRIPTION);
  const active = group.find(isActive);

  const discount = active
    ? `<dt>Discount</dt><dd>${esc(active.discount)}${active.end ? `, until ${esc(fmtDate(active.end))}` : ""} (as of ${esc(updated)})${active.discountNote ? `<br><small>${esc(active.discountNote)}</small>` : ""}</dd>`
    : "";
  const outletItem = (l, showPlace) => {
    const map = safeUrl(l.map);
    const g = showPlace && groups.find((x) => x.ls.includes(l));
    const named = (l.address || "").toLowerCase().includes((g?.name || "").toLowerCase());
    const placeText = g && g.key && !named ? (g.hub ? ` (<a href="${prefix}${g.hub.path}">${esc(g.name)}</a>)` : ` (${esc(g.name)})`) : "";
    const label = l.outlet && l.outlet.trim() !== name ? `<strong>${esc(l.outlet)}</strong>: ` : "";
    return `<li>${label}${esc(l.address || l.branch || "Address not listed")}${placeText}${map ? ` ${extLink(map, "Map")}` : ""}</li>`;
  };
  const outletHtml = !n ? "" : groups.length > 1 && n > 6
    ? groups.map((g) => `<h3>${g.hub ? `<a href="${prefix}${g.hub.path}">${esc(g.name)}</a>` : esc(g.name)} <span class="unit">${plural(g.ls.length, "outlet")}</span></h3>
  <ul class="outlet-list">
    ${g.ls.map((l) => outletItem(l, false)).join("\n    ")}
  </ul>`).join("\n  ")
    : `<ul class="outlet-list">
    ${outlets.map((l) => outletItem(l, true)).join("\n    ")}
  </ul>`;

  // Similar shops nearby: published merchants with an outlet in the same place and a shared
  // store type, most types in common first.
  let similar = [];
  if (main && types.length) {
    const near = main.hub && main.key === main.hub.key ? main.hub.members : ALL.filter((o) => o.locations.some((l) => PLACE.get(l) === main.key));
    const seen = new Set([path]);
    similar = near
      .filter((o) => merchantPath.has(o) && !group.includes(o))
      .map((o) => ({ o, shared: types.filter((t) => t.set.has(o)).sort((a, b) => a.members.length - b.members.length) }))
      .filter((x) => x.shared.length)
      .sort((a, b) => b.shared.length - a.shared.length || score(b.o) - score(a.o) || byName(a.o, b.o))
      .filter(({ o }) => !seen.has(merchantPath.get(o)) && seen.add(merchantPath.get(o)))
      .slice(0, SIMILAR);
  }

  const logo = SHOW_IMAGES && safeUrl(m.logo) ? `<img class="mlogo" src="${esc(safeUrl(m.logo))}" alt="${esc(name)} logo" width="54" height="54" decoding="async" onerror="this.remove()">` : "";
  const body = `  <h1>Does ${esc(name)} Accept Koko Payment?</h1>
  <p class="lede">${logo}Yes — ${esc(name)} is listed as accepting Koko ${esc(listPhrase(channelText))}, according to Koko's merchant list on ${esc(updated)}.</p>
  <p class="sub">Check with ${esc(name)} or in the Koko app before you buy: merchants, outlets and discounts change. This page is part of an unofficial directory and isn't run by Koko or ${esc(name)}.</p>
  <dl class="facts">
    <dt>Pay with Koko</dt><dd>${esc([online && "Online", inStore && `In-store (${plural(n, "outlet")})`, onSocial && "Social media"].filter(Boolean).join(", "))}</dd>
    ${site ? `<dt>Website</dt><dd>${extLink(site, shortUrl(site))}</dd>` : ""}
    ${social ? `<dt>Social</dt><dd>${extLink(social, shortUrl(social))}</dd>` : ""}
    ${discount}
    ${types.length ? `<dt>Store type</dt><dd>${types.map((t) => `<a href="${prefix}${t.path}">${esc(t.label)}</a>`).join(", ")}</dd>` : ""}
    ${cityHubsHere.length ? `<dt>Locations</dt><dd>${cityHubsHere.map((h) => `<a href="${prefix}${h.path}">Koko shops in ${esc(h.name)}</a>`).join(", ")}</dd>` : ""}
  </dl>
  ${n ? `<h2>${esc(name)} ${inStore ? "outlets that accept Koko" : "locations listed with Koko"} (${num(n)})</h2>
  ${outletHtml}` : ""}
  ${similar.length ? `<h2>Similar shops nearby that accept Koko</h2>
  <ul class="outlet-list">
    ${similar.map(({ o, shared }) => `<li>${merchantName(o, prefix)} <span class="unit">${esc(shared[0].label)}, ${esc(main.name)}</span></li>`).join("\n    ")}
  </ul>` : ""}
  <p>Koko splits a purchase into 3 instalments: <a href="${prefix}how-koko-works/">see how Koko payment works</a>. <a href="${prefix}">Search all Koko shops</a>.</p>`;

  const parent = main?.hub || types[0];
  const crumbs = parent ? [[parent.kind === "tag" ? parent.label : parent.name, parent.path], [name, path]] : [[name, path]];
  return page({ title, description, path, crumbs, body });
}

// ---------- guide ----------
// Every fact here is from Koko's website and terms as checked on GUIDE_CHECKED. Don't add
// limits, fees, interest or contact details without checking paykoko.com and updating it.
// H2s follow the questions people search (Search Console, Dec 2026).
function guidePage() {
  const path = "how-koko-works/";
  const prefix = "../";
  const links = [...tagHubs.slice(0, 6), ...cityHubs.slice(0, 4)]
    .map((h) => `<a class="chip-link" href="${prefix}${h.path}">${esc(h.kind === "tag" ? h.label : h.name)}</a>`).join("\n    ");
  const body = `  <h1>How Koko Payment Works in Sri Lanka</h1>
  <p class="lede">Koko, also called Koko Pay or Koko payment, is a buy now, pay later service in Sri Lanka. It lets you split a purchase into 3 equal instalments over 60 days at 0% interest, online and in participating stores.</p>
  <p class="sub">This is an independent, unofficial guide based on <a href="${OFFICIAL_SITE}" rel="noopener">Koko's website</a> and terms, last checked on ${esc(fmtDate(GUIDE_CHECKED))}. Terms can change, so check the Koko app or website for the current version.</p>
  <nav class="toc" aria-label="On this page">
    <a href="#how-it-works">How it works</a> · <a href="#first-payment">First payment</a> · <a href="#interest">Interest and fees</a> · <a href="#limit">Spending limit</a> · <a href="#late">Paying late</a> · <a href="#refunds">Refunds</a> · <a href="#merchants">For shops</a> · <a href="#contact">Contact</a>
  </nav>

  <h2 id="how-it-works">How does Koko payment work?</h2>
  <ol>
    <li>Download the Koko app (<a href="${APP_STORE}" rel="noopener">App Store</a> or <a href="${PLAY_STORE}" rel="noopener">Google Play</a>).</li>
    <li><strong>Online:</strong> choose Koko as your payment method at checkout.</li>
    <li><strong>In-store:</strong> scan the merchant's QR code with the Koko app and tap to pay.</li>
    <li>Pay the first of 3 instalments at purchase, then the rest over 60 days.</li>
  </ol>

  <h2 id="first-payment">How much is the first Koko payment?</h2>
  <p>The first payment is the first of 3 equal instalments, so it's a third of the price, paid when you buy. For example, a Rs. 9,000 purchase would split into 3 payments of Rs. 3,000 at 0% interest: one at checkout and two more over the next 60 days.</p>

  <h2 id="interest">Does Koko charge interest or fees?</h2>
  <p>Koko advertises 0% interest and says there are "no admin fees, mark-ups or hidden charges". A fee can apply if you reschedule too often, as described under <a href="#late">paying late</a>.</p>

  <h2 id="limit">What is the Koko spending limit?</h2>
  <p>Koko doesn't publish a fixed spending limit. It evaluates each purchase instead. It says new customers have tighter limits, and that a longer history of successful repayments makes higher spending more likely.</p>

  <h2 id="late">What happens if I can't pay on time?</h2>
  <p>Koko says each customer gets 2 free reschedules a year, and each one after that costs a flat Rs. 500, paid when you reschedule. A reschedule extends a payment by up to two weeks. You request it in the app, before the instalment's due date. For anything else about missed payments, check the Koko app or <a href="${OFFICIAL_SITE}terms" rel="noopener">Koko's terms</a>.</p>

  <h2 id="cards">Can I use a debit card with Koko?</h2>
  <p>Yes. Koko says you can use a debit or credit card.</p>

  <h2 id="refunds">How do Koko refunds work?</h2>
  <p>Once the merchant starts a refund, Koko returns the money to the card you paid with. Koko says it takes 3 to 5 working days to reach your account.</p>

  <h2 id="who">Who can use Koko?</h2>
  <p>Koko's terms require you to be at least 18 years old. See <a href="${OFFICIAL_SITE}terms" rel="noopener">the full terms</a> for the other requirements.</p>

  <h2 id="merchants">How can a shop start accepting Koko?</h2>
  <p>This directory only lists shops that already accept Koko and can't sign up merchants. If you run a business, start from <a href="${OFFICIAL_SITE}business" rel="noopener">Koko's page for merchants</a>. Koko says merchants receive their payment within 15 days or less.</p>

  <h2 id="contact">How do I contact Koko?</h2>
  <p>This directory isn't run by Koko and can't help with your account, payments or limits. For support, use the help options in the Koko app or go to <a href="${OFFICIAL_SITE}" rel="noopener">Koko's website</a>.</p>

  <h2 id="where">Where can I use Koko?</h2>
  <p>This directory lists ${plural(ALL.length, "merchant")} that accept Koko, as of ${esc(updated)}. <a href="${prefix}">Search all Koko shops</a>, or start with one of these:</p>
  <div class="hub-links">
    ${links}
  </div>`;
  return page({
    // "how koko payment works", "what is koko payment in sri lanka", "koko first payment limit".
    title: fit(["How Koko Payment Works in Sri Lanka: Limits, Fees & Instalments", "How Koko Payment Works in Sri Lanka: Limits & Fees"]),
    description: fit([
      "What is Koko payment in Sri Lanka? Unofficial guide to how Koko Pay works: 3 interest-free instalments, the first payment, limits, fees and refunds.",
      "How Koko payment works in Sri Lanka: 3 interest-free instalments over 60 days, the first payment, limits, fees and refunds. Unofficial guide.",
    ], MAX_DESCRIPTION),
    path,
    crumbs: [["How Koko works", path]],
    body,
  });
}

// ---------- homepage ----------
function region(html, name, content) {
  const re = new RegExp(`(<!-- seo:${name}:start -->)[\\s\\S]*?(<!-- seo:${name}:end -->)`);
  if (!re.test(html)) throw new Error(`index.html is missing the seo:${name} markers`);
  return html.replace(re, (_, a, b) => `${a}\n${content}\n${b}`);
}

// index.html owns the SHOW_IMAGES switch, so the static pages follow it too.
const SHOW_IMAGES = /const SHOW_IMAGES = true/.test(await readFile("index.html", "utf8"));
const FIRST_ROW = 4; // cards per row on a wide screen; images after these load lazily (same in index.html)

// Same markup as logoHTML() in index.html: logo, then banner, then the letter tile if neither exists or loads.
// Hub pages pass banner: false. Banners are large images cropped to a 54px tile, and most
// merchants only have a banner, so a list of 100 would download ~80 of them for nothing.
// The home grid matches the app and loads its first row eagerly (above the fold).
function logoTile(m, { banner = true, eager = false } = {}) {
  const src = SHOW_IMAGES ? safeUrl(m.logo) || (banner ? safeUrl(m.banner) : null) : null;
  const img = src ? `<img ${safeUrl(m.logo) ? "" : 'class="fill" '}${eager ? "" : 'loading="lazy" '}decoding="async" width="54" height="54" alt="${esc(m.name)}" src="${esc(src)}" onerror="this.remove()">` : "";
  return `<div class="logo" style="--h:${hue(m.name)}"><span>${esc(m.name.charAt(0).toUpperCase())}</span>${img}</div>`;
}

// Same markup as cardHTML() in index.html, but not clickable until the app takes over.
function homeCard(m, i) {
  const chips = m.tags.slice(0, 3).map((t) => `<span class="chip">${esc(t)}</span>`).join("") + (m.tags.length > 3 ? `<span class="chip">+${m.tags.length - 3}</span>` : "");
  const badge = isActive(m) ? `<span class="badge">${esc(m.discount)}</span>` : "";
  return `<article class="card"><div class="top">${logoTile(m, { eager: i < FIRST_ROW })}<div><div class="name">${merchantName(m, "")}</div>${badge}</div></div><div class="ch">${chans(m).map((c) => `<span class="pill">${c}</span>`).join("")}</div><div class="chips">${chips}</div></article>`;
}

async function buildHome() {
  const n = ALL.length;
  const rounded = num(Math.floor(n / 100) * 100);
  const online = ALL.filter((m) => m.online).length;
  const offline = ALL.filter((m) => m.offline).length;
  const social = ALL.filter((m) => m.social).length;
  const links = (hubs, text) => hubs.map((h) => `<a class="chip-link" href="${h.path}">${esc(text(h))} <span>${num(h.members.length)}</span></a>`).join("\n      ");

  let html = await readFile("index.html", "utf8");
  html = region(html, "head", `${headMeta({
    title: `Koko Payment Shops in Sri Lanka | ${rounded}+ Koko Pay Stores`,
    description: `Koko payment available shops in Sri Lanka: ${num(n)} stores that accept Koko Pay online and in-store, by product and city. Unofficial, updated ${updated}.`,
    path: "",
  })}
${jsonLd({ "@context": "https://schema.org", "@type": "WebSite", name: SITE_NAME, url: `${BASE_URL}/`, inLanguage: "en" })}`);
  html = region(html, "updated", `${num(n)} stores that accept Koko. Updated ${esc(updated)}.`);
  html = region(html, "intro", `<p class="lede">Find shops in Sri Lanka that accept Koko buy now, pay later: ${num(online)} online, ${num(offline)} with in-store outlets and ${num(social)} on social media. This is an independent directory, not run by Koko. <a href="how-koko-works/">How Koko works</a>.</p>`);
  html = region(html, "popular", `<nav class="popular" aria-label="Popular searches"><span class="popular-label">Popular searches:</span>
  ${popular.map(([text, path]) => `<a class="chip-link" href="${path}">${esc(text)}</a>`).join("\n  ")}
</nav>`);
  html = region(html, "grid", ranked(ALL).slice(0, HOME_CARDS).sort(byName).map(homeCard).join("\n"));
  html = region(html, "browse", `<section class="browse" aria-label="Browse the directory">
    <h2>Koko shops by product type</h2>
    <div class="hub-links">
      ${links(tagHubs, (h) => h.label)}
    </div>
    <h2>Koko shops by location</h2>
    <div class="hub-links">
      ${links(cityHubs, (h) => h.name)}
    </div>
  </section>
  <section class="prose home-faq" aria-label="Frequently asked questions">
    <h2>Koko Pay shops: frequently asked questions</h2>
    <h3>What is Koko Pay?</h3>
    <p>Koko, also called Koko Pay or Koko payment, is a buy now, pay later service in Sri Lanka. It splits a purchase into 3 instalments over 60 days at 0% interest, according to Koko, and works online and in participating stores. <a href="how-koko-works/">How Koko payment works: limits, fees and instalments</a>.</p>
    <h3>Which shops accept Koko payment in Sri Lanka?</h3>
    <p>As of ${esc(updated)}, this directory lists ${num(n)} merchants that accept Koko: ${num(offline)} with in-store outlets, ${num(online)} that sell online and ${num(social)} that sell through social media. The biggest groups are ${esc(listPhrase(tagHubs.slice(0, 4).map((h) => `${h.label.toLowerCase()} (${num(h.members.length)})`)))}. Use the search box or the store types and locations above to narrow it down.</p>
    <h3>Which cities have the most shops that accept Koko?</h3>
    <p>Counting merchants with an outlet in each place: ${listPhrase(cityHubs.filter((h) => !isColomboArea(h.key)).slice(0, 5).map((h) => `<a href="${h.path}">${esc(h.name)}</a> (${num(h.members.length)})`))}. The Colombo figure includes its numbered areas. Many more sell online.</p>
    <h3>How do I pay with Koko?</h3>
    <p>Download the Koko app. When shopping online, choose Koko at checkout. In a store, scan the merchant's Koko QR code with the app. You pay the first of 3 instalments when you buy and the rest over 60 days, at 0% interest according to Koko. <a href="how-koko-works/">Read the full guide to fees, rescheduling and refunds</a>.</p>
    <h3>Is this the official Koko merchant list?</h3>
    <p>No. This is an independent directory, not run by or affiliated with Koko. For official information and the latest offers, use the Koko app or visit <a href="${OFFICIAL_SITE}" rel="noopener">Koko's website</a>.</p>
    <h3>How up to date is the list?</h3>
    <p>It is refreshed about once a month, and the latest update was ${esc(updated)}. Merchants, discounts and outlets change often, so confirm with the merchant before you buy.</p>
  </section>`);
  await writeFile("index.html", html);
}

// ---------- write everything ----------
for (const dir of ["stores", "locations", "merchant", "how-koko-works"]) await rm(dir, { recursive: true, force: true });

async function writePage(path, html) {
  await mkdir(path, { recursive: true });
  await writeFile(`${path}index.html`, html);
}
for (const hub of tagHubs) await writePage(hub.path, tagPage(hub));
for (const hub of cityHubs) await writePage(hub.path, cityPage(hub));
for (const hub of mallHubs) await writePage(hub.path, mallPage(hub));
for (const hub of cityCatHubs) await writePage(hub.path, cityCatPage(hub));
for (const m of published) await writePage(merchantPath.get(m), merchantPage(m));
await writePage("how-koko-works/", guidePage());
await buildHome();
await writeFile(SLUGS_FILE, `{\n${Object.keys(slugs).map(Number).sort((a, b) => a - b).map((id) => `  "${id}": ${JSON.stringify(slugs[id])}`).join(",\n")}\n}\n`);

// sitemap.xml is an index (it's the URL already submitted to Search Console), so indexing
// can be tracked per page type.
const hubUrls = [
  ["", lastmod],
  ["how-koko-works/", GUIDE_CHECKED],
  ...[...tagHubs, ...cityHubs, ...mallHubs, ...cityCatHubs].map((h) => [h.path, lastmod]),
];
const merchantUrls = published.map((m) => [merchantPath.get(m), lastmod]).sort((a, b) => a[0].localeCompare(b[0]));
const urlset = (urls) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(([p, d]) => `  <url><loc>${esc(`${BASE_URL}/${p}`)}</loc><lastmod>${d}</lastmod></url>`).join("\n")}
</urlset>
`;
await writeFile("sitemap-hubs.xml", urlset(hubUrls));
await writeFile("sitemap-merchants.xml", urlset(merchantUrls));
await writeFile("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${["sitemap-hubs.xml", "sitemap-merchants.xml"].map((f) => `  <sitemap><loc>${BASE_URL}/${f}</loc><lastmod>${lastmod}</lastmod></sitemap>`).join("\n")}
</sitemapindex>
`);

if (process.env.VERBOSE) {
  console.log(`City x category decisions:\n  ${cityCatLog.join("\n  ")}`);
  console.log(`Curated towns (merchants with an outlet there):\n  ${Object.keys(TOWNS).map((k) => `${TOWNS[k][0]} ${ALL.filter((m) => m.locations.some((l) => PLACE.get(l) === k)).length}${cityByKey.has(k) ? " (page)" : ""}`).join(", ")}`);
}
console.log(`Merchant pages:\n  ${tierLog.join("\n  ")}\n  ${num(published.length)} merchant pages published`);
for (const w of lengthWarnings) console.warn(`warning: ${w}`);
console.log(`Built ${tagHubs.length} product hubs, ${cityHubs.length} city hubs, ${mallHubs.length} mall pages, ${cityCatHubs.length} city x category pages, ${published.length} merchant pages, 1 guide; sitemaps: ${hubUrls.length} hub + ${merchantUrls.length} merchant URLs`);
