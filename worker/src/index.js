/**
 * Backend do visualizador de anúncios do Goofish/Xianyu (Cloudflare Worker).
 *
 * Guarda o token do Apify (secret APIFY_TOKEN), chama os scrapers, traduz
 * os textos para português com o Workers AI e guarda o resultado em cache.
 *
 *   GET /api/search?q=<busca>&sort=&min=&max=&more=1
 *   GET /api/item?id=<id do anúncio ou link>
 *   GET /api/seller?id=<id do vendedor>
 *   GET /api/seller-photos?id=<id do vendedor>   (avaliações com foto, sob demanda)
 *   GET /api/health
 */

const ITEM_ACTOR = "dami_studio/goofish-scraper";
const DETAIL_ACTOR = "zen-studio/goofish-xianyu-item-detail-scraper"; // traz o SKU/modelos
const SELLER_ACTOR = "zen-studio/goofish-xianyu-seller-scraper";
const PHOTO_REVIEW_ACTOR = "unitbytes/goofish-scraper";

// Provedor de reserva (RapidAPI / Techssss "Goofish Xianyu China API"): entra quando o Apify
// fica sem crédito. Cota grátis própria (100 req/mês), independente do Apify. Precisa do
// secret RAPIDAPI_KEY; sem ele o fallback fica desligado e nada muda.
const RAPID_HOST = "goofish-xianyu-china-api.p.rapidapi.com";
const RAPID_SORT = { relevance: "relevance", price_asc: "price_asc", price_desc: "price_desc" }; // "newest" cai no padrão

const LLM_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const FALLBACK_MODEL = "@cf/meta/m2m100-1.2b";

// Every answer is kept in Workers KV (CACHE binding), so the same query is paid to Apify only once per period.
const CACHE_VERSION = "v8";
const CACHE_SECONDS = {
  item: 24 * 3600,
  seller: 3 * 24 * 3600,
  "seller-photos": 3 * 24 * 3600,
  search: 6 * 3600,
};
const SEARCH_ACTOR = "unitbytes/goofish-scraper";
const SEARCH_ITEMS = 20;         // "ver mais" asks for SEARCH_ITEMS_MORE
const SEARCH_ITEMS_MORE = 40;
const SEARCH_SORTS = { relevance: "relevance", newest: "newest", price_asc: "price_asc", price_desc: "price_desc" };
const FETCH_REVIEWS = 25;        // asked from the scraper (many are empty placeholders)
const FETCH_PHOTO_REVIEWS = 20;
const MAX_REVIEWS = 25;          // shown after filtering
const MAX_LISTINGS = 12;

const CONDITION_PT = {
  "brand new": "Novo",
  "new": "Novo",
  "like new": "Seminovo",
  "almost new": "Quase novo",
  "lightly used": "Pouco usado",
  "slightly used": "Pouco usado",
  "used": "Usado",
  "visibly used": "Com marcas de uso",
  "heavily used": "Muito usado",
  "for parts": "Para peças",
};

// Status do anúncio no Xianyu. Ativo = continua à venda; o resto vira aviso na tela.
const ITEM_STATUS_ACTIVE = /在线|在售|出售中|正常|^(online|on ?sale|selling|available|active)$/i;
const ITEM_STATUS_PT = {
  "已售": "Vendido", "已售出": "Vendido", "售出": "Vendido", "已卖出": "Vendido",
  "卖掉了": "Vendido", "已卖掉": "Vendido", "卖掉": "Vendido", "已成交": "Vendido", "成交": "Vendido",
  "交易中": "Em negociação (alguém está comprando)", "已锁定": "Reservado (travado para outro comprador)",
  "锁定": "Reservado (travado para outro comprador)",
  "已下架": "Removido pelo vendedor", "下架": "Removido pelo vendedor", "已删除": "Anúncio apagado",
  "已结束": "Encerrado", "过期": "Expirado", "已过期": "Expirado",
  "sold": "Vendido", "sold out": "Esgotado", "off shelf": "Removido pelo vendedor",
  "removed": "Removido pelo vendedor", "deleted": "Anúncio apagado", "expired": "Expirado",
};
// Variantes = outras unidades/modelos à venda no mesmo anúncio, cada uma com id, link, preço e estado.
// Tolerante aos nomes de campo, já que o scraper não documenta as chaves exatas.
function normalizeVariants(v) {
  if (!Array.isArray(v) || !v.length) return null;
  const out = [];
  const seen = new Set();
  for (const x of v) {
    if (!x || typeof x !== "object") continue;
    const id = x.id != null ? x.id : (x.itemId != null ? x.itemId : (x.skuId != null ? x.skuId : null));
    const idStr = id != null ? String(id) : null;
    const url = x.link || x.url || (idStr ? `https://www.goofish.com/item?id=${idStr}` : null);
    const price = x.price != null ? x.price : (x.soldPrice != null ? x.soldPrice : (x.priceText != null ? x.priceText : null));
    const grade = x.grade || x.conditionText || x.condition || x.gradeText || x.title || x.name || null;
    const key = idStr || `${grade}|${price}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: idStr, url: url || null, price: price != null ? price : null, grade: grade || null });
  }
  return out.length ? out : null;
}

// Busca os modelos/SKU no scraper de detalhe (zen). Best-effort: se falhar, devolve null.
async function getItemVariants(env, id) {
  try {
    const rows = await runActor(env, DETAIL_ACTOR, { startUrls: [`https://www.goofish.com/item?id=${id}`] });
    const r = rows.find((x) => x && (Array.isArray(x.variants) || x.title));
    if (!r) return null;
    const vs = Array.isArray(r.variants) ? r.variants : [];
    const norm = vs.map((v) => {
      if (!v || typeof v !== "object") return null;
      const props = Array.isArray(v.properties) ? v.properties : [];
      const label = props.map((p) => p && p.value).filter(Boolean).join(" / ");
      const price = v.price != null ? v.price : (v.priceInCent != null ? Number(v.priceInCent) / 100 : null);
      const qty = v.quantity != null ? Number(v.quantity) : null;
      return { label: label || null, price: price != null ? price : null, quantity: qty };
    }).filter((v) => v && (v.label || v.price != null));
    const pr = r.priceRange && typeof r.priceRange === "object" && r.priceRange.min != null ? { min: r.priceRange.min, max: r.priceRange.max } : null;
    if (norm.length < 2) return { variants: null, priceRange: pr && pr.min !== pr.max ? pr : null };
    const tr = await translateMany(env, norm.map((v) => v.label || ""));
    const variants = norm.map((v, i) => ({ label: v.label, labelPt: v.label ? (tr[i] || v.label) : null, price: v.price, quantity: v.quantity }));
    return { variants, priceRange: pr };
  } catch (e) {
    diag.push("variants:" + String(e && e.message || e).slice(0, 80));
    return null;
  }
}

function itemAvailability(item) {
  const raw = (item && item.status != null ? String(item.status) : "").trim();
  const qty = item && item.quantity != null ? Number(item.quantity) : null;
  // ativo quando o status diz que está à venda; se não houver status, assume ativo
  let active = raw ? ITEM_STATUS_ACTIVE.test(raw) : true;
  // quantidade 0 (com status ativo) também conta como esgotado
  if (active && qty === 0) active = false;
  let statusPt = null;
  if (!active) statusPt = ITEM_STATUS_PT[raw] || ITEM_STATUS_PT[raw.toLowerCase()] || (qty === 0 ? "Esgotado" : "Indisponível no Xianyu");
  return { active, statusZh: raw || null, statusPt };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowed = (env.ALLOW_ORIGIN || "*").split(",").map((s) => s.trim()).filter(Boolean);
    const allowOrigin = allowed.includes("*") ? "*" : (origin && allowed.includes(origin) ? origin : allowed[0]);
    const cors = {
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "GET,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    const json = (obj, status = 200, extra = {}) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", ...cors, ...extra },
      });

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);

    // Browsers send Origin on cross-site fetches: refuse sites other than ours.
    if (origin && !allowed.includes("*") && !allowed.includes(origin)) {
      return json({ ok: false, error: "forbidden_origin" }, 403);
    }

    if (url.pathname === "/api/health") {
      const out = { ok: true, apifyToken: Boolean(env.APIFY_TOKEN), ai: Boolean(env.AI), rapidApi: Boolean(env.RAPIDAPI_KEY) };
      if (url.searchParams.get("diag")) {
        // Translates one fixed sentence so the model can be checked without spending Apify credit.
        const t0 = Date.now();
        diag.length = 0;
        const sample = await translateMany(env, DIAG_SAMPLE);
        out.sample = sample[0]; out.ms = Date.now() - t0; out.problems = diag.slice(-5);
      }
      return json(out);
    }

    if (url.pathname === "/api/fx") {
      return json(await getFx(env));
    }

    const route = { "/api/item": "item", "/api/seller": "seller", "/api/seller-photos": "seller-photos", "/api/search": "search" }[url.pathname];
    if (!route) return json({ ok: false, error: "not_found" }, 404);
    if (!env.APIFY_TOKEN) return json({ ok: false, error: "server_not_configured" }, 500);

    let id, search;
    if (route === "search") {
      search = parseSearch(url.searchParams);
      if (!search) return json({ ok: false, error: "bad_query" }, 400);
      id = [search.q.toLowerCase(), search.sort, search.min ?? "", search.max ?? "", search.limit].join("|");
    } else {
      id = extractId(url.searchParams.get("id") || "", route === "seller-photos" ? "seller" : route);
      if (!id) return json({ ok: false, error: "bad_id" }, 400);
    }

    // Cache by route + normalized input only, so different query strings share one entry.
    const cacheKey = await cacheKeyFor(route, id);
    const hit = await cacheGet(env, cacheKey);
    if (hit) {
      return new Response(hit, { headers: { "Content-Type": "application/json; charset=utf-8", ...cors, "X-Cache": "HIT" } });
    }

    let result;
    try {
      result = route === "item" ? await withRapidFallback(env, () => getItem(env, id), () => getItemRapid(env, id))
        : route === "seller" ? await getSeller(env, id)
        : route === "seller-photos" ? await getSellerPhotos(env, id)
        : await withRapidFallback(env, () => getSearch(env, search, url.searchParams.get("debug") === "1"), () => getSearchRapid(env, search));
    } catch (err) {
      const e = err instanceof ApifyError ? err : null;
      return json({ ok: false, error: e ? e.code : "internal_error", detail: String(err && err.message || err).slice(0, 300) }, e ? e.status : 500);
    }

    const body = JSON.stringify(result);
    // An empty search is not cached: it may be the Goofish block, which comes and goes.
    if (result.ok && !(route === "search" && (!result.items.length || result.debug))) {
      ctx.waitUntil(cachePut(env, cacheKey, body, CACHE_SECONDS[route]));
    }
    return new Response(body, {
      status: result.ok ? 200 : 404,
      headers: { "Content-Type": "application/json; charset=utf-8", ...cors, "X-Cache": "MISS" },
    });
  },
};

// ---------------------------------------------------------------- cache

// KV keys are limited to 512 bytes and a search can be long Chinese text: hash it.
async function cacheKeyFor(route, id) {
  const bytes = new TextEncoder().encode(`${route}|${id}`);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${CACHE_VERSION}:${route}:${hex}`;
}

async function cacheGet(env, key) {
  try {
    if (env.CACHE) return await env.CACHE.get(key);
    const r = await caches.default.match(new Request(`https://cache.internal/${key}`));
    return r ? await r.text() : null;
  } catch (e) {
    return null;
  }
}

async function cachePut(env, key, body, ttl) {
  try {
    if (env.CACHE) { await env.CACHE.put(key, body, { expirationTtl: ttl }); return; }
    await caches.default.put(new Request(`https://cache.internal/${key}`), new Response(body, {
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${ttl}` },
    }));
  } catch (e) { /* a failed cache write only costs a future Apify call */ }
}

// ---------------------------------------------------------------- câmbio

// Cotação CNY -> BRL, de uma fonte pública grátis, guardada 12h.
async function getFx(env) {
  const key = `${CACHE_VERSION}:fx:CNY:BRL`;
  const cached = await cacheGet(env, key);
  if (cached) { try { return JSON.parse(cached); } catch (e) { /* refetch */ } }
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/CNY");
    const d = await r.json();
    const rate = d && d.rates && d.rates.BRL;
    if (!rate) return { ok: false, error: "fx_unavailable" };
    const out = { ok: true, base: "CNY", quote: "BRL", rate, at: new Date().toISOString() };
    await cachePut(env, key, JSON.stringify(out), 12 * 3600);
    return out;
  } catch (e) {
    return { ok: false, error: "fx_unavailable" };
  }
}

// ---------------------------------------------------------------- input

function extractId(raw, route) {
  raw = String(raw).trim();
  const m = route === "seller"
    ? raw.match(/userId=(\d+)/) || raw.match(/^(\d{5,})$/)
    : raw.match(/[?&]id=(\d+)/) || raw.match(/(\d{8,})/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- Apify

class ApifyError extends Error {
  constructor(code, status, message) { super(message); this.code = code; this.status = status; }
}

async function runActor(env, actor, input) {
  const api = `https://api.apify.com/v2/acts/${actor.replace("/", "~")}/run-sync-get-dataset-items` +
    `?token=${encodeURIComponent(env.APIFY_TOKEN)}&timeout=240`;
  const r = await fetch(api, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (r.status === 401) throw new ApifyError("apify_auth", 502, "Apify token rejected");
  if (r.status === 402) throw new ApifyError("apify_credit", 502, "Apify account out of credit");
  if (r.status === 408) throw new ApifyError("timeout", 504, "Scraper took too long");
  if (!r.ok) throw new ApifyError("apify_error", 502, `Apify ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const data = await r.json();
  return Array.isArray(data) ? data : [data];
}

// ---------------------------------------------------------------- fallback (Techssss / RapidAPI)

// Chama a API de reserva no RapidAPI. Os erros viram ApifyError para reaproveitar o tratamento.
async function rapidFetch(env, path, params) {
  const clean = Object.fromEntries(
    Object.entries(params).filter(([, v]) => v != null && v !== "").map(([k, v]) => [k, String(v)])
  );
  const qs = new URLSearchParams(clean).toString();
  const r = await fetch(`https://${RAPID_HOST}${path}?${qs}`, {
    headers: { "x-rapidapi-host": RAPID_HOST, "x-rapidapi-key": env.RAPIDAPI_KEY },
  });
  if (r.status === 401 || r.status === 403) throw new ApifyError("rapid_auth", 502, "RapidAPI key rejected");
  if (r.status === 429) throw new ApifyError("rapid_quota", 502, "RapidAPI free quota exhausted");
  if (!r.ok) throw new ApifyError("rapid_error", 502, `RapidAPI ${r.status}: ${(await r.text()).slice(0, 160)}`);
  const d = await r.json();
  if (!d || d.ok === false) throw new ApifyError("rapid_error", 502, "RapidAPI returned an error");
  return d;
}

// Roda a função do Apify; se faltar crédito e houver chave do RapidAPI, repete no provedor de reserva.
async function withRapidFallback(env, apifyFn, rapidFn) {
  try {
    return await apifyFn();
  } catch (err) {
    if (err instanceof ApifyError && err.code === "apify_credit" && env.RAPIDAPI_KEY) {
      return await rapidFn();
    }
    throw err;
  }
}

// Molda o item da Techssss com os MESMOS nomes de campo que a página do item (index.html) lê.
function rapidItemRecord(it) {
  const s = it.seller && typeof it.seller === "object" ? it.seller : {};
  const images = Array.isArray(it.images) && it.images.length ? it.images : (it.main_image_url ? [it.main_image_url] : []);
  const regDays = Number(s.reg_days);
  return {
    itemId: it.item_id != null ? String(it.item_id) : null,
    title: it.title || null,
    description: it.description || null,
    price: it.price_cny != null ? it.price_cny : null,
    originalPrice: it.original_price_cny != null ? it.original_price_cny : null,
    images,
    city: it.city || null,
    freeShipping: it.free_shipping === true,
    wantCount: it.want_count != null ? it.want_count : null,
    viewCount: it.browse_count != null ? it.browse_count : null,
    collectCount: it.collect_count != null ? it.collect_count : null,
    sellerId: s.seller_id != null ? String(s.seller_id) : null,
    sellerNick: s.nickname_masked || null,
    sellerZhimaCredit: s.credit_level || null,
    sellerGoodReviewRate: s.good_rate || null,
    sellerSoldCount: s.total_sold != null ? s.total_sold : null,
    sellerReplyRate24h: s.reply_ratio_24h || null,
    // a API dá "dias de cadastro"; a página espera a data de entrada no Xianyu
    sellerSince: Number.isFinite(regDays) && regDays > 0
      ? new Date(Date.now() - regDays * 86400000).toISOString().slice(0, 10) : null,
  };
}

// "Level 4 (Zhima Verified)" -> "Nível 4 (Zhima verificado)"
function rapidCreditPt(s) {
  if (!s) return null;
  return String(s).replace(/Level\s*(\d+)/i, "Nível $1").replace(/Zhima Verified/i, "Zhima verificado");
}

// Palavras da busca, separando chinês de letras/números ("富士X100V" -> ["富士", "x100v"]).
function rapidTokens(q) {
  const parts = String(q || "").toLowerCase().match(/[㐀-鿿豈-﫿]+|[a-z0-9]+/g) || [];
  return [...new Set(parts.filter((t) => t.length >= 2 && !/^\d+$/.test(t)))];
}

// O título precisa conter pelo menos metade das palavras da busca.
function rapidMatches(title, tokens) {
  if (!tokens.length) return true;
  const t = String(title || "").toLowerCase();
  return tokens.filter((k) => t.includes(k)).length >= Math.ceil(tokens.length / 2);
}

// Detalhe do item pela Techssss (sem modelos/variantes nem specs). Mesmo formato de getItem.
async function getItemRapid(env, id) {
  const d = await rapidFetch(env, "/api/v1/goofish/item-detail", { item_id: id });
  const it = d.item && typeof d.item === "object" ? d.item : null;
  if (!it || !(it.title || it.item_id)) return { ok: false, error: "not_found_or_blocked", detail: null };
  const item = rapidItemRecord(it);
  const tr = await translateMany(env, [item.title, item.description, item.city]);
  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    source: "rapidapi",
    item,
    availability: itemAvailability(item),
    variants: null,
    priceRange: null,
    pt: {
      title: tr[0],
      description: tr[1],
      sellerLastSeen: null,
      location: tr[2],
      sellerCredit: rapidCreditPt(item.sellerZhimaCredit),
      sellerReplyTime: null,
      condition: null,
      specs: null,
    },
  };
}

// Molda um item da busca da Techssss no formato de normalizeSearchItem.
function rapidSearchItem(r) {
  const s = r.seller && typeof r.seller === "object" ? r.seller : {};
  return {
    id: r.item_id != null ? String(r.item_id) : null,
    title: shortTitle(r.title),
    price: r.price_cny != null ? r.price_cny : null,
    sellerCredit: rapidCreditPt(s.credit_level),
    originalPrice: r.original_price_cny != null ? r.original_price_cny : null,
    pic: (Array.isArray(r.images) && r.images[0]) || r.main_image_url || null,
    area: r.city || null,
    wantCount: r.want_count != null ? r.want_count : null,
    sellerName: s.nickname_masked || null,
    sellerId: s.seller_id != null ? String(s.seller_id) : null,
    condition: null,
    freeShipping: r.free_shipping === true,
    postedAt: null,
    soldOut: false,
  };
}

// Busca pela Techssss. Mesmo formato de getSearch.
// Ela mistura posts da comunidade (artigos, sem preço) e anúncios de categoria vizinha
// (ex.: celulares numa busca de Switch). Só ficam anúncios com preço cujo título bate com a busca;
// se não sobrar nenhum, devolve um erro claro em vez de mostrar resultado errado.
async function getSearchRapid(env, search) {
  const zh = await toChineseQuery(env, search.q);
  const params = { q: zh, limit: 30, page: 1, enrich: 0 }; // é 1 requisição de qualquer jeito: pede o máximo
  if (RAPID_SORT[search.sort]) params.sort = RAPID_SORT[search.sort];
  if (search.min != null) params.min_price = search.min;
  if (search.max != null) params.max_price = search.max;
  const d = await rapidFetch(env, "/api/v1/goofish/search", params);
  const tokens = rapidTokens(zh);
  const rows = (Array.isArray(d.items) ? d.items : []).filter((r) => r && typeof r === "object"
    && r.match_source !== "community_keyword_search"
    && r.price_cny != null
    && rapidMatches(r.title, tokens));
  const seen = new Set();
  const items = rows.map(rapidSearchItem)
    .filter((it) => it.id && it.title && !seen.has(it.id) && seen.add(it.id))
    .slice(0, search.limit);
  if (!items.length) throw new ApifyError("fallback_search_empty", 502, "Reserve provider found no matching listings");
  const n = items.length;
  const tr = await translateMany(env, [...items.map((it) => it.title), ...items.map((it) => it.area), ...items.map((it) => it.condition)]);
  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    source: "rapidapi",
    query: { q: search.q, zh, sort: search.sort, min: search.min, max: search.max, limit: search.limit },
    hasMore: false, // no modo reserva não pagina, pra não gastar a cota grátis
    items: items.map((it, k) => ({ ...it, pt: { title: tr[k], area: tr[n + k], condition: tr[2 * n + k] } })),
  };
}

// ---------------------------------------------------------------- item

async function getItem(env, id) {
  const rows = await runActor(env, ITEM_ACTOR, {
    itemUrls: [`https://www.goofish.com/item?id=${id}`],
    maxItems: 1,
    includeDescription: true,
  });
  const item = rows.find((r) => r && (r.title || r.itemId));
  if (!item) {
    const note = rows.map((r) => r && (r.note || r.message || r.error || r.reason)).find(Boolean);
    return { ok: false, error: "not_found_or_blocked", detail: note || null };
  }

  const specs = item.specs && typeof item.specs === "object" ? item.specs : {};
  const keys = Object.keys(specs);
  const vals = keys.map((k) => (typeof specs[k] === "string" ? specs[k] : null));
  const base = [
    item.title,
    item.description,
    item.sellerLastSeen,
    [item.city, item.district].filter(Boolean).join(" "),
    item.sellerZhimaCredit,
    item.sellerReplyTime,
  ];
  const tr = await translateMany(env, [...base, ...keys, ...vals]);
  const cond = item.conditionText ? CONDITION_PT[String(item.conditionText).toLowerCase()] || item.conditionText : null;

  // modelos/variantes e faixa de preço, do scraper de detalhe (zen)
  let variants = null, priceRange = null;
  const vx = await getItemVariants(env, id);
  if (vx) { variants = vx.variants; priceRange = vx.priceRange; }
  // reserva: se o zen falhou mas o scraper base trouxe variantes próprias
  if (!variants) {
    const dv = normalizeVariants(item.variants);
    if (dv && dv.length >= 2) {
      const gtr = await translateMany(env, dv.map((v) => v.grade || ""));
      variants = dv.map((v, i) => ({ id: v.id, url: v.url, price: v.price, label: v.grade, labelPt: v.grade ? (gtr[i] || v.grade) : null }));
    }
  }

  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    item,
    availability: itemAvailability(item),
    variants,
    priceRange,
    pt: {
      title: tr[0],
      description: tr[1],
      sellerLastSeen: tr[2],
      location: tr[3],
      sellerCredit: tr[4],
      sellerReplyTime: tr[5],
      condition: cond,
      specs: keys.length ? keys.map((k, i) => ({
        key: tr[base.length + i] || k,
        value: vals[i] == null ? specs[k] : (tr[base.length + keys.length + i] || vals[i]),
      })) : null,
    },
  };
}

// ---------------------------------------------------------------- search

function parseSearch(params) {
  const q = (params.get("q") || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (q.length < 2) return null;
  const num = (v) => { const n = Math.floor(Number(v)); return v != null && v !== "" && Number.isFinite(n) && n >= 0 ? n : null; };
  return {
    q,
    sort: SEARCH_SORTS[params.get("sort")] || "relevance",
    min: num(params.get("min")),
    max: num(params.get("max")),
    limit: params.get("more") === "1" ? SEARCH_ITEMS_MORE : SEARCH_ITEMS,
  };
}

/** Turns what the visitor typed (usually Portuguese) into the Chinese keywords a Xianyu buyer would type. */
async function toChineseQuery(env, q) {
  if (CJK.test(q) || !env.AI) return q;
  try {
    const r = await env.AI.run(LLM_MODEL, {
      messages: [
        { role: "system", content:
          "Você converte buscas de produtos para o chinês simplificado usado no Xianyu (闲鱼). Recebe o que um " +
          "comprador brasileiro digitou e devolve SOMENTE um objeto JSON {\"zh\": \"...\"} com as palavras-chave que " +
          "um comprador chinês digitaria para achar o mesmo produto. Curto, sem explicação. Mantenha marcas, modelos " +
          "e números como são escritos na China (ex.: \"switch 2 zelda\" -> \"Switch2 塞尔达\"; \"tênis nike air max 90\" " +
          "-> \"耐克 Air Max 90\"; \"câmera fujifilm x100v\" -> \"富士 X100V\")." },
        { role: "user", content: q },
      ],
      response_format: { type: "json_object" },
      temperature: 0,
      max_tokens: 200,
      chat_template_kwargs: { enable_thinking: false },
    });
    const obj = parseJsonObject(extractContent(r));
    const zh = obj && typeof obj.zh === "string" ? obj.zh.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    return zh || q;
  } catch (e) {
    return q;
  }
}

function firstImage(r) {
  const c = r.pictureUrl || r.picUrl || r.imageUrl || r.image || r.mainImage || r.coverUrl || r.cover || r.pic
    || (Array.isArray(r.images) && r.images[0]) || (Array.isArray(r.imageUrls) && r.imageUrls[0]);
  return typeof c === "string" ? c : (c && c.url) || null;
}

/**
 * Search cards carry the whole description as "title". A card only needs the opening,
 * and translating 30 full descriptions took minutes.
 */
function shortTitle(s) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  if (s.length <= 44) return s;
  const cut = s.slice(0, 44);
  const stop = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf("，"), cut.lastIndexOf("！"), cut.lastIndexOf(" "), cut.lastIndexOf("】"));
  return (stop >= 20 ? cut.slice(0, stop + (cut[stop] === "】" ? 1 : 0)) : cut) + "…";
}

function normalizeSearchItem(r) {
  const idFromUrl = typeof r.url === "string" ? (r.url.match(/[?&]id=(\d+)/) || [])[1] : null;
  const id = r.itemId || r.id || idFromUrl;
  const seller = r.seller && typeof r.seller === "object" ? r.seller : {};
  const price = r.price != null ? r.price : r.soldPrice != null ? r.soldPrice : r.priceText;
  return {
    id: id != null ? String(id) : null,
    title: shortTitle(r.title || r.itemTitle),
    price: price != null ? price : null,
    sellerCredit: r.sellerCredit || seller.zhimaCredit || null,
    originalPrice: r.originalPrice != null ? r.originalPrice : (r.priceOriginal != null ? r.priceOriginal : null),
    pic: firstImage(r),
    area: r.area || r.location || r.city || r.province || null,
    wantCount: r.wantCount != null ? r.wantCount : (r.wants != null ? r.wants : null),
    sellerName: r.sellerName || r.sellerNick || seller.name || seller.nick || seller.displayName || null,
    sellerId: r.sellerId || seller.id || null,
    condition: r.condition || r.conditionText || null,
    freeShipping: r.freeShipping === true,
    postedAt: r.publishTime || r.postedAt || r.publishedAt || r.listedAt || null,
    soldOut: (function(){ var s = r.status != null ? String(r.status).trim() : ""; return s ? !ITEM_STATUS_ACTIVE.test(s) : false; })(),
  };
}

async function getSearch(env, search, debug) {
  const zh = await toChineseQuery(env, search.q);
  const input = {
    mode: "search",
    keyword: zh,
    maxItems: search.limit,
    sortBy: search.sort,
    detailLevel: "summary",
    outputFormat: "tabular",
  };
  if (search.min != null) input.priceMin = search.min;
  if (search.max != null) input.priceMax = search.max;

  const t0 = Date.now();
  const rows = await runActor(env, SEARCH_ACTOR, input);
  const t1 = Date.now();
  const seen = new Set();
  const items = rows.filter((r) => r && typeof r === "object").map(normalizeSearchItem)
    .filter((it) => it.id && it.title && !seen.has(it.id) && seen.add(it.id))
    .slice(0, search.limit);

  const tr = await translateMany(env, [...items.map((it) => it.title), ...items.map((it) => it.area), ...items.map((it) => it.condition)]);
  const t2 = Date.now();
  const n = items.length;
  const out = {
    ok: true,
    fetchedAt: new Date().toISOString(),
    query: { q: search.q, zh, sort: search.sort, min: search.min, max: search.max, limit: search.limit },
    // a full page suggests Goofish has more
    hasMore: search.limit < SEARCH_ITEMS_MORE && items.length >= search.limit,
    items: items.map((it, k) => ({ ...it, pt: { title: tr[k], area: tr[n + k], condition: tr[2 * n + k] } })),
  };
  if (!n) out.note = rows.map((r) => r && (r.note || r.message || r.error || r.reason || r.rowStatus)).find(Boolean) || null;
  if (debug) out.debug = { rowCount: rows.length, scraperMs: t1 - t0, translateMs: t2 - t1, problems: diag.slice(-3) };
  return out;
}

// ---------------------------------------------------------------- seller

// Goofish fills transactions nobody reviewed with a fixed sentence and folds them away.
const PLACEHOLDER = /未做出评价|系统默认|默认好评/;

function isRealReview(r) {
  if (!r) return false;
  if (r.reviewLane && /folded/.test(r.reviewLane)) return false;
  if (typeof r.text === "string" && PLACEHOLDER.test(r.text)) return false;
  return Boolean(r.text || (r.imageUrls && r.imageUrls.length));
}

/** Maps a row of the photo-review scraper to the shape the main scraper uses. */
function normalizePhotoReview(r) {
  const item = r.tradedItem || r.item || {};
  const images = r.reviewImages || r.imageUrls || r.images || [];
  return {
    rateId: r.reviewId || r.rateId || r.id,
    rating: r.ratingType || r.rating || null,
    text: r.feedbackText || r.text || r.content || "",
    reviewerRole: r.raterRole || r.reviewerRole || null,
    reviewerName: r.raterName || r.reviewerName || r.raterNick || null,
    reviewerAvatarUrl: r.raterAvatar || r.reviewerAvatarUrl || null,
    reviewerIpProvince: r.raterLocation || r.reviewerIpProvince || null,
    dateLabel: r.feedbackDate || r.dateLabel || null,
    at: r.feedbackAt || r.at || null,
    // this scraper puts the reviewer's role ("买家"/"卖家") in tags; the role has its own field
    tags: (Array.isArray(r.tags) ? r.tags : []).filter((t) => typeof t === "string" && !/^(买家|卖家)$/.test(t)),
    itemId: item.id ? String(item.id) : null,
    itemPrice: item.price != null ? item.price : null,
    tradeInfo: item.title ? { itemTitle: item.title, itemPic: item.picUrl || item.image || null } : null,
    imageUrls: (Array.isArray(images) ? images : []).map((x) => (typeof x === "string" ? x : x && x.url)).filter(Boolean),
  };
}

async function getPhotoReviews(env, id) {
  const rows = await runActor(env, PHOTO_REVIEW_ACTOR, {
    mode: "seller",
    sellerInputs: [`https://www.goofish.com/personal?userId=${id}`],
    includeListings: false,
    includeReviews: true,
    maxReviews: FETCH_PHOTO_REVIEWS,
    reviewFilter: "with_photos",
    outputFormat: "nested",
  });
  const nested = rows.flatMap((r) => (r && Array.isArray(r.reviews) ? r.reviews : []));
  // "tabular" style rows, in case the actor ignores outputFormat
  const flat = rows.filter((r) => r && (r.feedbackText || r.reviewImages) && !Array.isArray(r.reviews));
  return [...nested, ...flat].map(normalizePhotoReview).filter((r) => r.imageUrls.length);
}

/** Adds r.pt (text, bought item, province, tags) to each review, in one translation pass. */
async function withReviewTranslations(env, reviews) {
  const n = reviews.length;
  const tagList = [...new Set(reviews.flatMap((r) => (Array.isArray(r.tags) ? r.tags : [])))];
  const tr = await translateMany(env, [
    ...reviews.map((r) => r.text),
    ...reviews.map((r) => r.tradeInfo && r.tradeInfo.itemTitle),
    ...reviews.map((r) => r.reviewerIpProvince),
    ...tagList,
  ]);
  const tagPt = Object.fromEntries(tagList.map((t, i) => [t, tr[3 * n + i] || t]));
  return reviews.map((r, k) => ({
    ...r,
    pt: {
      text: tr[k],
      itemTitle: tr[n + k],
      province: tr[2 * n + k],
      tags: (r.tags || []).map((t) => tagPt[t] || t),
    },
  }));
}

/** Second step of the seller page: reviews with photos, only when the visitor asks for them. */
async function getSellerPhotos(env, id) {
  const reviews = (await getPhotoReviews(env, id)).slice(0, FETCH_PHOTO_REVIEWS);
  return { ok: true, fetchedAt: new Date().toISOString(), reviews: await withReviewTranslations(env, reviews) };
}

async function getSeller(env, id) {
  const rows = await runActor(env, SELLER_ACTOR, {
    sellerInputs: [`https://www.goofish.com/personal?userId=${id}`],
    includeListings: true,
    includeReviews: true,
    deepListings: false,
    maxListings: MAX_LISTINGS,
    maxReviews: FETCH_REVIEWS,
  });
  const seller = rows.find((r) => r && r.rowType === "seller") || rows.find((r) => r && r.displayName);
  if (!seller || seller.rowStatus === "error") {
    return { ok: false, error: "not_found_or_blocked", detail: seller && seller.detailError || null };
  }

  const fetched = Array.isArray(seller.reviews) ? seller.reviews : [];
  const real = fetched.filter(isRealReview);
  const reviews = real.slice(0, MAX_REVIEWS);
  const listings = (Array.isArray(seller.listings) ? seller.listings
    : rows.filter((r) => r && r.rowType === "listing")).slice(0, MAX_LISTINGS);

  const head = [seller.bio, seller.creditBadge && seller.creditBadge.text, seller.ipProvince];
  const [tr, translatedReviews] = await Promise.all([
    translateMany(env, [...head, ...listings.map((l) => l.title)]),
    withReviewTranslations(env, reviews),
  ]);

  // Keep the payload small: drop the nested arrays we re-emit below.
  const { reviews: _r, listings: _l, ...profile } = seller;
  const photoTab = (seller.reviewTabs || []).find((t) => t.type === "with_images");

  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    seller: profile,
    pt: { bio: tr[0], creditText: tr[1], province: tr[2] },
    reviewInfo: {
      fetched: fetched.length,
      withoutComment: fetched.length - real.length,
      withPhotos: reviews.filter((r) => r.imageUrls && r.imageUrls.length).length,
      // how many photo reviews the seller has in total (loaded on demand)
      photoTotal: photoTab && photoTab.count != null ? photoTab.count : null,
    },
    reviews: translatedReviews,
    listings: listings.map((l, k) => ({ ...l, pt: { title: tr[head.length + k] } })),
  };
}

// ---------------------------------------------------------------- translation

const CJK = /[㐀-鿿豈-﫿]/;
// Small batches in parallel: the model's speed is bound by how much text one call has to write.
const BATCH_ITEMS = 8;
const BATCH_CHARS = 900;
const BATCH_PARALLEL = 6;

const SYSTEM_PROMPT =
  "Você é tradutor de chinês para português do Brasil, especializado em anúncios de produtos usados " +
  "(Xianyu/Goofish). Recebe um objeto JSON cujos valores são textos em chinês e devolve SOMENTE um objeto JSON " +
  "com as mesmas chaves e os valores traduzidos. Regras: tradução natural e fiel, sem acrescentar nem omitir " +
  "informação; preserve quebras de linha, números, preços, modelos e códigos; mantenha marcas e nomes de produtos " +
  "na forma usada no Brasil (任天堂 = Nintendo, 塞尔达传说 = The Legend of Zelda, 星之卡比 = Kirby, 苹果 = Apple, " +
  "顺丰 = SF Express); 成色 = estado de conservação; 全新 = novo; 包邮 = frete grátis; 港版/日版/国行 = versão de " +
  "Hong Kong/japonesa/chinesa; 擦亮 = anúncio atualizado (\"刚刚擦亮\" = \"anúncio atualizado agora\"); 来过 = esteve online; 收 no início de um título = \"Compro\". Nomes de províncias e cidades em português " +
  "(上海 = Xangai, 广东 = Guangdong, 北京 = Pequim). Não explique nada.";

const DIAG_SAMPLE = ["全新未拆封，顺丰包邮，多买多省，每多带1台立减5元"];

/** Translates an array of strings zh→pt. Non-Chinese / empty entries pass through. */
async function translateMany(env, list) {
  const out = list.map((s) => (typeof s === "string" ? s : s == null ? null : String(s)));
  if (!env.AI) return out;
  const unique = [...new Set(out.filter((s) => s && CJK.test(s)))];
  if (!unique.length) return out;

  const batches = [];
  let cur = [], size = 0;
  for (const s of unique) {
    if (cur.length && (cur.length >= BATCH_ITEMS || size + s.length > BATCH_CHARS)) { batches.push(cur); cur = []; size = 0; }
    cur.push(s); size += s.length;
  }
  if (cur.length) batches.push(cur);

  const done = new Map();
  await pool(batches, BATCH_PARALLEL, async (batch) => {
    const res = await translateBatch(env, batch);
    batch.forEach((s, k) => { if (res[k]) done.set(s, res[k]); });
  });

  // Anything the LLM missed goes through the plain translation model (bounded).
  const missing = unique.filter((s) => !done.has(s)).slice(0, 20);
  await pool(missing, 5, async (s) => { done.set(s, await translatePlain(env, s)); });

  return out.map((s) => (s && done.has(s) ? done.get(s) : s));
}

async function translateBatch(env, batch) {
  const payload = {};
  batch.forEach((s, k) => { payload["t" + (k + 1)] = s; });
  try {
    const input = {
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify(payload) },
      ],
      response_format: { type: "json_object" },
      temperature: 0.2,
      max_tokens: 6000,
      // Without this the model "thinks" first and a full listing takes minutes instead of seconds.
      chat_template_kwargs: { enable_thinking: false },
    };
    const r = await env.AI.run(LLM_MODEL, input);
    const content = extractContent(r);
    const obj = parseJsonObject(content);
    if (!obj) diag.push("unparsed: " + (content ? content.slice(0, 160) : "empty; keys=" + Object.keys(r || {}).join(",") + " " + JSON.stringify(r).slice(0, 200)));
    return batch.map((_, k) => {
      const v = obj && obj["t" + (k + 1)];
      return typeof v === "string" && v.trim() ? v : null;
    });
  } catch (e) {
    diag.push("error: " + String(e && e.message || e).slice(0, 200));
    return batch.map(() => null);
  }
}

// Last translation problems, exposed by /api/health?diag=1 (no user data beyond short snippets).
const diag = [];

function extractContent(r) {
  if (!r) return "";
  if (typeof r === "string") return r;
  if (r.choices && r.choices[0] && r.choices[0].message) {
    const c = r.choices[0].message.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : p && p.text) || "").join("");
  }
  if (typeof r.response === "string") return r.response;
  if (r.response && typeof r.response === "object") return JSON.stringify(r.response);
  return "";
}

function parseJsonObject(text) {
  if (!text) return null;
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { const o = JSON.parse(text.slice(a, b + 1)); return o && typeof o === "object" ? o : null; }
  catch (e) { return null; }
}

async function translatePlain(env, text) {
  try {
    const parts = text.split(/(\n+)/);
    const res = [];
    for (const part of parts) {
      if (!part || /^\n+$/.test(part) || !CJK.test(part)) { res.push(part); continue; }
      const r = await env.AI.run(FALLBACK_MODEL, { text: part.slice(0, 400), source_lang: "zh", target_lang: "pt" });
      res.push((r && r.translated_text) || part);
    }
    return res.join("");
  } catch (e) {
    return text;
  }
}

async function pool(items, size, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const k = next++; await fn(items[k]); }
  });
  await Promise.all(workers);
}
