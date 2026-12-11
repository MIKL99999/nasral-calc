// Калькулятор крон NASRAL 2026 на Cloudflare Workers.
// - статика (public/) отдаётся через ASSETS;
// - /api/search проксирует поиск игр nasral.pro (их API не пускает браузеры с чужих доменов);
// - /api/known отдаёт точные цены игр, которые уже выпадали на ивенте;
// - /api/hltb отдаёт статистику игры с HLTB (прошли / всего / бэклог / оценка) для оценки цены;
// - /api/hepega отдаёт метку сложности игры с hepega.com (Easy / Normal / Tough / Brutal);
// - cron раз в 15 минут запоминает стартовые цены игр, которые сейчас проходят стримеры (KV);
// - /admin и /api/admin/* включают и выключают обновление цен с nasral.pro (нужен ADMIN_TOKEN).
import BUNDLED from "./known.json";

const API = "https://api.nasral.pro/api";
const UA = { "User-Agent": "nasral-calc (cloudflare worker)", Accept: "application/json" };
const SEARCH_TTL = 600; // секунд
const KNOWN_TTL = 300;
const SETTINGS_TTL = 30;
const KV_PRICES = "prices";
const KV_SETTINGS = "settings";
const DEFAULT_SETTINGS = { sync: true, changedAt: null, lastRefreshAt: null, lastRefreshAdded: 0 };

const memory = new Map(); // кэш на время жизни изолята

function json(data, status = 200, maxAge = 0) {
  return new Response(typeof data === "string" ? data : JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store",
    },
  });
}

async function cached(key, ttl, load) {
  const hit = memory.get(key);
  if (hit && Date.now() - hit.at < ttl * 1000) return hit.value;
  const value = await load();
  memory.set(key, { at: Date.now(), value });
  if (memory.size > 500) memory.delete(memory.keys().next().value);
  return value;
}

// ---------- настройки ----------

async function readSettings(env) {
  if (!env.KNOWN) return { ...DEFAULT_SETTINGS };
  return { ...DEFAULT_SETTINGS, ...((await env.KNOWN.get(KV_SETTINGS, "json")) || {}) };
}

const settings = env => cached("settings", SETTINGS_TTL, () => readSettings(env));

async function saveSettings(env, patch) {
  const next = { ...(await readSettings(env)), ...patch };
  await env.KNOWN.put(KV_SETTINGS, JSON.stringify(next));
  memory.delete("settings");
  memory.delete("known");
  return next;
}

// ---------- поиск ----------

async function search(url, ctx) {
  const name = (url.searchParams.get("name") || "").trim().slice(0, 100);
  if (name.length < 2) return json({ data: { array: [] } });

  const cacheKey = new Request(`https://cache.local/search?name=${encodeURIComponent(name.toLowerCase())}`);
  const edge = caches.default;
  const hit = await edge.match(cacheKey);
  if (hit) return hit;

  try {
    const body = await cached("s:" + name.toLowerCase(), SEARCH_TTL, async () => {
      const r = await fetch(`${API}/public/game/search?name=${encodeURIComponent(name)}`, { headers: UA });
      if (!r.ok) throw new Error(`nasral.pro ответил ${r.status}`);
      const text = await r.text();
      JSON.parse(text);
      return text;
    });
    const res = json(body, 200, SEARCH_TTL);
    ctx.waitUntil(edge.put(cacheKey, res.clone()));
    return res;
  } catch (e) {
    return json({ error: String(e.message || e) }, 502);
  }
}

// ---------- статистика HLTB ----------
// Для оценки цены нужны данные со страницы игры на HLTB: сколько игроков её прошли,
// сколько всего её добавили, размер бэклога и оценка. Берём их из __NEXT_DATA__ страницы.

const HLTB_TTL = 86400;
const HLTB_UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36",
  Accept: "text/html",
};

async function hltb(url, ctx) {
  const id = url.searchParams.get("id") || "";
  if (!/^\d{1,9}$/.test(id)) return json({ error: "Нужен числовой id" }, 400);

  const cacheKey = new Request(`https://cache.local/hltb?id=${id}`);
  const edge = caches.default;
  const hit = await edge.match(cacheKey);
  if (hit) return hit;

  try {
    const body = await cached("h:" + id, HLTB_TTL, async () => {
      const r = await fetch(`https://howlongtobeat.com/game/${id}`, { headers: HLTB_UA });
      if (!r.ok) throw new Error(`HLTB ответил ${r.status}`);
      const html = await r.text();
      const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      const g = m && JSON.parse(m[1])?.props?.pageProps?.game?.data?.game?.[0];
      if (!g) throw new Error("на странице HLTB нет данных игры");
      const num = v => (Number.isFinite(v) ? v : 0);
      return JSON.stringify({
        id: Number(id),
        countComp: num(g.count_comp),
        countTotal: num(g.count_total),
        countBacklog: num(g.count_backlog),
        reviewScore: num(g.review_score),
      });
    });
    const res = json(body, 200, HLTB_TTL);
    ctx.waitUntil(edge.put(cacheKey, res.clone()));
    return res;
  } catch (e) {
    return json({ error: String(e.message || e) }, 502);
  }
}

// ---------- сложность с hepega.com ----------
// У hepega.com (колесо игр тех же авторов) есть метка сложности игры: Easy / Normal / Tough / Brutal.
// С ней оценка цены точнее. Ищем игру по названию, выбираем совпадение по имени, году и часам.

const HEP_TTL = 86400;
const norm = s => String(s || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");

async function hepega(url, ctx) {
  const name = (url.searchParams.get("name") || "").trim().slice(0, 100);
  const year = Number(url.searchParams.get("year")) || null;
  const hours = Number(url.searchParams.get("h")) || 0;
  if (name.length < 1) return json({ error: "Нужно название" }, 400);

  const cacheKey = new Request(`https://cache.local/hepega?n=${encodeURIComponent(name.toLowerCase())}&y=${year}&h=${Math.round(hours)}`);
  const edge = caches.default;
  const hit = await edge.match(cacheKey);
  if (hit) return hit;

  try {
    const q = new URLSearchParams({ mode: "games", q: name, limit: "10" });
    const r = await fetch(`https://api.hepega.com/v1/hespin/content/search?${q}`, { headers: UA });
    if (!r.ok) throw new Error(`hepega.com ответил ${r.status}`);
    const items = (await r.json())?.items || [];
    let best = null, bestScore = -Infinity;
    for (const i of items) {
      const s = (norm(i.name) === norm(name) ? 10 : 0) + (year && i.year === year ? 5 : 0)
        - Math.abs((i.hoursToBeat || 0) - hours) / 10;
      if (s > bestScore) { best = i; bestScore = s; }
    }
    const found = best && bestScore >= 5;
    const res = json({ found: !!found, name: found ? best.name : null, difficulty: found ? best.difficulty || null : null },
      200, HEP_TTL);
    ctx.waitUntil(edge.put(cacheKey, res.clone()));
    return res;
  } catch (e) {
    return json({ error: String(e.message || e) }, 502);
  }
}

// ---------- цены ----------

// Стартовые цены игр, которые сейчас проходят. ggpReward у текущей игры = точная стартовая цена.
// Ключ — "c" + id игры в каталоге nasral.pro: у разных игр каталога бывает общий hltbId
// (Shrek 2 и Shrek 2 Remastered), а цены у них разные.
async function currentPrices() {
  const r = await fetch(`${API}/public/player/list`, { headers: UA });
  if (!r.ok) throw new Error(`player/list ${r.status}`);
  const d = await r.json();
  const out = {};
  for (const x of d?.data?.array || []) {
    const c = x.currentAuctionResult;
    if (c && c.type === "game" && c.catalogGameId && Number.isFinite(c.ggpReward)) out["c" + c.catalogGameId] = c.ggpReward;
  }
  return out;
}

async function storedPrices(env) {
  if (!env.KNOWN) return {};
  const all = (await env.KNOWN.get(KV_PRICES, "json")) || {};
  // Старые записи хранились по hltbId без префикса — их пропускаем.
  return Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith("c")));
}

async function knownMap(env) {
  return cached("known", KNOWN_TTL, async () => {
    const { sync } = await settings(env);
    const [stored, live] = await Promise.all([
      storedPrices(env).catch(() => ({})),
      sync ? currentPrices().catch(() => ({})) : {},
    ]);
    return JSON.stringify({ ...BUNDLED, ...stored, ...live });
  });
}

async function refresh(env, { force = false } = {}) {
  if (!env.KNOWN) return { skipped: "нет KV" };
  const s = await readSettings(env);
  if (!s.sync && !force) return { skipped: "обновление выключено" };
  const [stored, live] = await Promise.all([storedPrices(env), currentPrices()]);
  const added = Object.entries(live).filter(([k, v]) => stored[k] !== v && BUNDLED[k] !== v);
  if (added.length) await env.KNOWN.put(KV_PRICES, JSON.stringify({ ...stored, ...live }));
  await saveSettings(env, { lastRefreshAt: new Date().toISOString(), lastRefreshAdded: added.length });
  if (added.length) console.log("Новые цены:", added);
  return { added: added.length };
}

async function status(env) {
  const [s, stored] = await Promise.all([readSettings(env), storedPrices(env)]);
  return {
    sync: s.sync,
    changedAt: s.changedAt,
    lastRefreshAt: s.lastRefreshAt,
    lastRefreshAdded: s.lastRefreshAdded,
    knownBundled: Object.keys(BUNDLED).length,
    knownStored: Object.keys(stored).length,
    adminConfigured: Boolean(env.ADMIN_TOKEN),
  };
}

// ---------- админка ----------

async function sameText(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(x, y);
}

async function authorized(request, env) {
  if (!env.ADMIN_TOKEN) return false;
  const h = request.headers.get("Authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  return token.length > 0 && (await sameText(token, env.ADMIN_TOKEN));
}

async function admin(request, env, path) {
  if (request.method !== "POST") return json({ error: "Нужен POST" }, 405);
  if (!env.ADMIN_TOKEN) return json({ error: "ADMIN_TOKEN не задан на сервере" }, 503);
  if (!(await authorized(request, env))) return json({ error: "Неверный токен" }, 401);
  if (!env.KNOWN) return json({ error: "Нет хранилища KV" }, 503);

  if (path === "/api/admin/sync") {
    const body = await request.json().catch(() => ({}));
    if (typeof body.enabled !== "boolean") return json({ error: "Нужно поле enabled: true/false" }, 400);
    await saveSettings(env, { sync: body.enabled, changedAt: new Date().toISOString() });
    return json(await status(env));
  }
  if (path === "/api/admin/refresh") {
    try {
      const r = await refresh(env, { force: true });
      return json({ ...r, ...(await status(env)) });
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }
  if (path === "/api/admin/check") return json(await status(env));
  return json({ error: "Не найдено" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.startsWith("/api/admin/")) return admin(request, env, path);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    if (path === "/api/search") return search(url, ctx);
    if (path === "/api/hltb") return hltb(url, ctx);
    if (path === "/api/hepega") return hepega(url, ctx);
    if (path === "/api/known") return json(await knownMap(env), 200, KNOWN_TTL);
    if (path === "/api/status") return json(await status(env));
    return env.ASSETS.fetch(request);
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refresh(env).catch(e => console.error("refresh:", e)));
  },
};
