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
  bookTicker: "/api/v3/ticker/bookTicker",
  trades: "/api/v3/trades"
};
const MAX_TRADE_AGE_MS = 5000;

function one(value) {
  if (Array.isArray(value)) return value.length === 1 ? String(value[0]) : "";
  return value == null ? "" : String(value);
}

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

function finiteNumber(value) {
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && value.trim() === "")) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function validKline(kline, nowMs) {
  if (!Array.isArray(kline) || kline.length < 7) return false;
  const openTime = finiteNumber(kline[0]);
  const open = finiteNumber(kline[1]);
  const high = finiteNumber(kline[2]);
  const low = finiteNumber(kline[3]);
  const close = finiteNumber(kline[4]);
  const volume = finiteNumber(kline[5]);
  const closeTime = finiteNumber(kline[6]);
  if (![openTime, open, high, low, close, volume, closeTime].every(Number.isFinite)) return false;
  if (!Number.isSafeInteger(openTime) || !Number.isSafeInteger(closeTime) ||
      openTime < 0 || openTime > nowMs + 60000 || closeTime <= openTime) return false;
  if (Math.min(open, high, low, close) <= 0 || volume < 0) return false;
  return high >= Math.max(open, close, low) && low <= Math.min(open, close, high);
}

function validKlineSeries(payload, nowMs) {
  if (!Array.isArray(payload) || payload.length === 0) return false;
  let previousOpenTime = -1;
  for (const kline of payload) {
    if (!validKline(kline, nowMs)) return false;
    const openTime = Number(kline[0]);
    if (openTime <= previousOpenTime) return false;
    previousOpenTime = openTime;
  }
  return true;
}

function validTicker(payload, symbol, nowMs) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const lastPrice = finiteNumber(payload.lastPrice);
  const change = finiteNumber(payload.priceChangePercent);
  const closeTime = finiteNumber(payload.closeTime);
  return payload.symbol === symbol && lastPrice !== null && lastPrice > 0 &&
    change !== null && closeTime !== null &&
    Number.isSafeInteger(closeTime) && closeTime >= 0 && closeTime <= nowMs + 60000;
}

function validBookTicker(payload, symbol) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const bid = finiteNumber(payload.bidPrice);
  const ask = finiteNumber(payload.askPrice);
  return payload.symbol === symbol && bid !== null && ask !== null && bid > 0 && ask >= bid;
}

function validLatestTrade(payload, nowMs, maxAgeMs = MAX_TRADE_AGE_MS) {
  if (!Array.isArray(payload) || payload.length === 0) return false;
  const trade = payload[0];
  if (!trade || typeof trade !== "object" || Array.isArray(trade)) return false;
  const price = finiteNumber(trade.price);
  const qty = finiteNumber(trade.qty);
  const time = finiteNumber(trade.time);
  return price !== null && price > 0 && qty !== null && qty > 0 &&
    time !== null && Number.isSafeInteger(time) && time > 0 &&
    time <= nowMs && nowMs - time <= maxAgeMs;
}

module.exports = async function marketProxy(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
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
  if (!SYMBOLS.has(symbol)) return res.status(400).json({ error: "Unsupported trading pair." });

  const params = new URLSearchParams();
  params.set("symbol", symbol);
  if (endpoint === "trades") params.set("limit", "1");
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
      const response = await fetch(origin + ENDPOINTS[endpoint] + "?" + params.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal
      });
      if (response.ok) {
        let payload;
        try {
          // Keep the abort timer active while consuming the response body too.
          payload = await response.json();
        } catch {
          clearTimeout(timeout);
          lastError = "Binance returned invalid JSON or a timed-out response body.";
          lastStatus = 502;
          continue;
        }
        clearTimeout(timeout);
        const nowMs = Date.now();
        const valid = endpoint === "klines" ? validKlineSeries(payload, nowMs)
          : endpoint === "ticker24hr" ? validTicker(payload, symbol, nowMs)
          : endpoint === "bookTicker" ? validBookTicker(payload, symbol)
          : validLatestTrade(payload, nowMs);
        if (!valid) {
          lastError = "Binance returned malformed, invalid, stale or non-monotonic market data.";
          lastStatus = 502;
          continue;
        }
        res.setHeader("X-Market-Data-Source", new URL(origin).hostname);
        if (endpoint === "klines") {
          const latest = payload[payload.length - 1];
          res.setHeader("X-Latest-Candle-Close-Time", new Date(Number(latest[6])).toISOString());
          res.setHeader("X-Latest-Candle-Age-Ms", String(Math.max(0, Date.now() - Number(latest[6]))));
        } else if (endpoint === "trades") {
          res.setHeader("X-Market-Event-Time", new Date(Number(payload[0].time)).toISOString());
        }
        return res.status(200).json(payload);
      }
      clearTimeout(timeout);
      if (response.status === 418 || response.status === 429) {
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
