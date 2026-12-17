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

function validTicker(payload, nowMs) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const lastPrice = finiteNumber(payload.lastPrice);
  const change = finiteNumber(payload.priceChangePercent);
  const closeTime = finiteNumber(payload.closeTime);
  return lastPrice !== null && lastPrice > 0 &&
    change !== null && closeTime !== null &&
    Number.isSafeInteger(closeTime) && closeTime >= 0 && closeTime <= nowMs + 60000;
}

function validBookTicker(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const bid = finiteNumber(payload.bidPrice);
  const ask = finiteNumber(payload.askPrice);
  return bid !== null && ask !== null && bid > 0 && ask >= bid;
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

  let lastError = "No Binance data source responded.";
  let lastStatus = 502;
  for (const origin of SOURCES) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);
    try {
      const url = origin + ENDPOINTS[endpoint] + "?" + params.toString();
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal
      });
      clearTimeout(timeout);
      if (response.ok) {
        let payload;
        try {
          payload = await response.json();
        } catch (error) {
          lastError = "Binance returned invalid JSON.";
          lastStatus = 502;
          continue;
        }
        const nowMs = Date.now();
        const valid = endpoint === "klines" ? validKlineSeries(payload, nowMs)
          : endpoint === "ticker24hr" ? validTicker(payload, nowMs)
          : validBookTicker(payload);
        if (!valid) {
          lastError = "Binance returned malformed, invalid or non-monotonic market data.";
          lastStatus = 502;
          continue;
        }
        res.setHeader("X-Market-Data-Source", new URL(origin).hostname);
        if (endpoint === "klines") {
          const latest = payload[payload.length - 1];
          res.setHeader("X-Latest-Candle-Close-Time", new Date(Number(latest[6])).toISOString());
          res.setHeader("X-Latest-Candle-Age-Ms", String(Math.max(0, Date.now() - Number(latest[6]))));
        } else if (endpoint === "ticker24hr") {
          res.setHeader("X-Market-Event-Time", new Date(Number(payload.closeTime)).toISOString());
        }
        return res.status(200).json(payload);
      }
      lastStatus = response.status === 418 || response.status === 429 ? 429 : 502;
      lastError = "Binance source returned HTTP " + response.status + ".";
    } catch (error) {
      clearTimeout(timeout);
      lastStatus = 502;
      lastError = error && error.name === "AbortError"
        ? "Binance data request timed out."
        : "Unable to reach the Binance public market-data source.";
    }
  }

  return res.status(lastStatus).json({ error: lastError });
};
