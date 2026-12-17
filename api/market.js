"use strict";

const SYMBOLS = new Set(["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"]);
const INTERVALS = new Set(["1m", "3m", "5m", "15m", "1h", "4h", "1d", "3d", "1w"]);
const SOURCES = [
  "https://data-api.binance.vision",
  "https://api.binance.com",
  "https://api1.binance.com"
];
const ENDPOINTS = {
  klines: "/api/v3/klines",
  ticker24hr: "/api/v3/ticker/24hr",
  bookTicker: "/api/v3/ticker/bookTicker"
};

function one(value) {
  if (Array.isArray(value)) return value.length === 1 ? String(value[0]) : "";
  return value == null ? "" : String(value);
}

// Time budget: the browser clients give up after 8-10 s, so the proxy must
// finish (success or failure) well inside that window instead of trying
// three sources for 7 s each. Both limits can be tuned via the environment
// (also used by tests); values are clamped to sane bounds.
function budgetMs(name, fallback, min, max) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0
    ? Math.max(min, Math.min(max, Math.floor(value)))
    : fallback;
}

function retryAfterSeconds(response) {
  const raw = response && response.headers && typeof response.headers.get === "function"
    ? response.headers.get("retry-after")
    : null;
  if (raw == null || raw === "") return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(3600, Math.ceil(seconds));
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) return Math.max(0, Math.min(3600, Math.ceil((dateMs - Date.now()) / 1000)));
  return null;
}

function integer(value, min, max) {
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

module.exports = async function marketProxy(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  // Live prices and candles must never be served from a stale browser, CDN, or proxy cache.
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Only GET is supported." });
  }

  const endpoint = one(req.query && req.query.endpoint);
  if (!Object.prototype.hasOwnProperty.call(ENDPOINTS, endpoint)) {
    return res.status(400).json({ error: "Unsupported market-data endpoint." });
  }

  const symbol = one(req.query && req.query.symbol);
  if (!SYMBOLS.has(symbol)) {
    return res.status(400).json({ error: "Unsupported trading pair." });
  }

  const params = new URLSearchParams();
  params.set("symbol", symbol);
  if (endpoint === "klines") {
    const interval = one(req.query && req.query.interval);
    const limitText = one(req.query && req.query.limit);
    const endTimeText = one(req.query && req.query.endTime);
    const limit = integer(limitText || "500", 1, 1000);
    if (!INTERVALS.has(interval) || limit === null) {
      return res.status(400).json({ error: "Invalid interval or candle limit." });
    }
    params.set("interval", interval);
    params.set("limit", String(limit));
    if (endTimeText) {
      const endTime = integer(endTimeText, 1, Date.now() + 60000);
      if (endTime === null) return res.status(400).json({ error: "Invalid endTime." });
      params.set("endTime", String(endTime));
    }
  }

  const totalBudgetMs = budgetMs("MARKET_PROXY_BUDGET_MS", 7000, 100, 15000);
  const perSourceMs = budgetMs("MARKET_PROXY_PER_SOURCE_MS", 3500, 50, 7000);
  const deadline = Date.now() + totalBudgetMs;
  let lastError = "No Binance data source responded.";
  let lastStatus = 502;
  let lastRetryAfter = null;
  for (const origin of SOURCES) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      lastError = "Binance data request exceeded the proxy time budget.";
      lastStatus = 504;
      break;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(perSourceMs, remainingMs));
    try {
      const url = origin + ENDPOINTS[endpoint] + "?" + params.toString();
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal
      });
      clearTimeout(timeout);
      if (response.ok) {
        const payload = await response.json();
        if ((endpoint === "klines" && !Array.isArray(payload)) ||
            (endpoint !== "klines" && (!payload || typeof payload !== "object" || Array.isArray(payload)))) {
          lastError = "Binance returned an unexpected response shape.";
          lastStatus = 502;
          continue;
        }
        res.setHeader("X-Market-Data-Source", new URL(origin).hostname);
        return res.status(200).json(payload);
      }
      if (response.status === 418 || response.status === 429) {
        // Rate limiting is IP-based: hammering the remaining hosts from the
        // same egress IP only extends the ban. Stop and tell the client how
        // long to back off instead.
        lastStatus = 429;
        lastRetryAfter = retryAfterSeconds(response);
        lastError = "Binance rate limit reached. Back off before retrying.";
        break;
      }
      lastStatus = 502;
      lastError = "Binance source returned HTTP " + response.status + ".";
    } catch (error) {
      clearTimeout(timeout);
      lastStatus = error && error.name === "AbortError" && Date.now() >= deadline ? 504 : 502;
      lastError = error && error.name === "AbortError"
        ? "Binance data request timed out."
        : "Unable to reach the Binance public market-data source.";
    }
  }

  if (lastStatus === 429) {
    const retryAfter = lastRetryAfter == null ? 5 : lastRetryAfter;
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({ error: lastError, retryAfterSeconds: retryAfter });
  }
  return res.status(lastStatus).json({ error: lastError });
};
