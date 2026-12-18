"use strict";

const assert = require("node:assert/strict");
const marketProxy = require("../api/market.js");

async function invoke(query, mockFetch, method) {
  const originalFetch = global.fetch;
  global.fetch = mockFetch || (async () => ({ ok: true, status: 200, json: async () => ({ lastPrice: "123" }) }));
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  try {
    await marketProxy({ method: method || "GET", query: query || {} }, res);
    return res;
  } finally {
    global.fetch = originalFetch;
  }
}

(async function main() {
  let calls = [];
  const fallback = await invoke(
    { endpoint: "ticker24hr", symbol: "BTCUSDT" },
    async url => {
      calls.push(String(url));
      if (calls.length === 1) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ symbol: "BTCUSDT", lastPrice: "65000", priceChangePercent: "1.2", closeTime: Date.now() }) };
    }
  );
  assert.equal(fallback.statusCode, 200);
  assert.equal(fallback.body.lastPrice, "65000");
  assert.equal(calls.length, 2, "proxy must try the backup Binance source");
  assert.match(fallback.headers["Cache-Control"], /no-store/i, "live market data must not be cached");
  assert.equal(fallback.headers.Pragma, "no-cache");
  assert.equal(fallback.headers.Expires, "0");

  let fetched = false;
  const badSymbol = await invoke({ endpoint: "ticker24hr", symbol: "NOTREAL" }, async () => {
    fetched = true;
    return { ok: true, status: 200, json: async () => ({}) };
  });
  assert.equal(badSymbol.statusCode, 400);
  assert.equal(fetched, false, "unsupported pair must not reach upstream");
  assert.match(badSymbol.headers["Cache-Control"], /no-store/i, "error responses must not be cached");

  const badInterval = await invoke({ endpoint: "klines", symbol: "BTCUSDT", interval: "10m", limit: "500" });
  assert.equal(badInterval.statusCode, 400);

  const badEndpoint = await invoke({ endpoint: "anything", symbol: "BTCUSDT" });
  assert.equal(badEndpoint.statusCode, 400);

  const wrongShape = await invoke({ endpoint: "klines", symbol: "BTCUSDT", interval: "1h", limit: "10" },
    async () => ({ ok: true, status: 200, json: async () => ({ unexpected: true }) }));
  assert.equal(wrongShape.statusCode, 502, "invalid upstream payload must fail closed");

  const wrongMethod = await invoke({ endpoint: "ticker24hr", symbol: "BTCUSDT" }, undefined, "POST");
  assert.equal(wrongMethod.statusCode, 405);

  const now = Date.now();
  const validCandle = [now - 3600000, "100", "110", "95", "105", "12", now - 1];
  const validKlines = await invoke({ endpoint: "klines", symbol: "BTCUSDT", interval: "1h", limit: "10" },
    async () => ({ ok: true, status: 200, json: async () => [validCandle] }));
  assert.equal(validKlines.statusCode, 200, "valid OHLCV candle must pass");

  const invalidKlines = await invoke({ endpoint: "klines", symbol: "BTCUSDT", interval: "1h", limit: "10" },
    async () => ({ ok: true, status: 200, json: async () => [[...validCandle.slice(0, 2), "99", ...validCandle.slice(3)]] }));
  assert.equal(invalidKlines.statusCode, 502, "impossible OHLC geometry must fail closed");

  const duplicateKlines = await invoke({ endpoint: "klines", symbol: "BTCUSDT", interval: "1h", limit: "10" },
    async () => ({ ok: true, status: 200, json: async () => [validCandle, validCandle] }));
  assert.equal(duplicateKlines.statusCode, 502, "duplicate candle timestamps must fail closed");

  const wrongTickerSymbol = await invoke({ endpoint: "ticker24hr", symbol: "BTCUSDT" },
    async () => ({ ok: true, status: 200, json: async () => ({
      symbol: "ETHUSDT", lastPrice: "100", priceChangePercent: "1", closeTime: now
    }) }));
  assert.equal(wrongTickerSymbol.statusCode, 502, "ticker symbol mismatch must fail closed");

  const validTrade = await invoke({ endpoint: "trades", symbol: "BTCUSDT" },
    async url => {
      assert.match(String(url), /\/api\/v3\/trades\?symbol=BTCUSDT&limit=1$/);
      return { ok: true, status: 200, json: async () => [
        { id: 7, price: "65000", qty: "0.01", time: Date.now() - 1000 }
      ] };
    });
  assert.equal(validTrade.statusCode, 200, "fresh latest trade must pass");
  assert.ok(validTrade.headers["X-Market-Event-Time"], "latest trade time is exposed separately");

  const staleTrade = await invoke({ endpoint: "trades", symbol: "BTCUSDT" },
    async () => ({ ok: true, status: 200, json: async () => [
      { id: 7, price: "65000", qty: "0.01", time: Date.now() - 6000 }
    ] }));
  assert.equal(staleTrade.statusCode, 502, "stale last trade must fail closed");

  const futureTrade = await invoke({ endpoint: "trades", symbol: "BTCUSDT" },
    async () => ({ ok: true, status: 200, json: async () => [
      { id: 7, price: "65000", qty: "0.01", time: Date.now() + 1000 }
    ] }));
  assert.equal(futureTrade.statusCode, 502, "future-dated last trade must fail closed");

  const invalidBook = await invoke({ endpoint: "bookTicker", symbol: "BTCUSDT" },
    async () => ({ ok: true, status: 200, json: async () => ({
      symbol: "BTCUSDT", bidPrice: "101", askPrice: "100"
    }) }));
  assert.equal(invalidBook.statusCode, 502, "crossed book must fail closed");

  const validBook = await invoke({ endpoint: "bookTicker", symbol: "BTCUSDT" },
    async () => ({ ok: true, status: 200, json: async () => ({
      symbol: "BTCUSDT", bidPrice: "100", askPrice: "101"
    }) }));
  assert.equal(validBook.statusCode, 200, "valid order book must pass");

  // 429/418: stop at the first rate-limited source (the limit is IP-based,
  // so trying the remaining hosts only extends it) and forward Retry-After.
  let rateCalls = 0;
  const rateLimited = await invoke({ endpoint: "ticker24hr", symbol: "BTCUSDT" }, async () => {
    rateCalls++;
    return { ok: false, status: 429, headers: { get: name => name === "retry-after" ? "17" : null }, json: async () => ({}) };
  });
  assert.equal(rateLimited.statusCode, 429);
  assert.equal(rateCalls, 1, "rate-limited proxy must not hammer the backup sources");
  assert.equal(rateLimited.headers["Retry-After"], "17", "upstream Retry-After must be forwarded");
  assert.equal(rateLimited.body.retryAfterSeconds, 17);

  const bannedNoHeader = await invoke({ endpoint: "ticker24hr", symbol: "BTCUSDT" },
    async () => ({ ok: false, status: 418, json: async () => ({}) }));
  assert.equal(bannedNoHeader.statusCode, 429, "Binance 418 IP ban maps to 429");
  assert.ok(Number(bannedNoHeader.headers["Retry-After"]) > 0, "a default backoff is supplied without an upstream header");

  // Time budget: hanging sources must not keep the client waiting past the
  // configured budget (clients give up at 8-10 s; default budget is 7 s).
  process.env.MARKET_PROXY_BUDGET_MS = "120";
  process.env.MARKET_PROXY_PER_SOURCE_MS = "50";
  try {
    let hangCalls = 0;
    const started = Date.now();
    const timedOut = await invoke({ endpoint: "klines", symbol: "BTCUSDT", interval: "5m", limit: "10" },
      (url, options) => new Promise((resolve, reject) => {
        hangCalls++;
        options.signal.addEventListener("abort", () => {
          const error = new Error("aborted"); error.name = "AbortError"; reject(error);
        });
      }));
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, "proxy must respect its total time budget, took " + elapsed + " ms");
    assert.ok(hangCalls >= 1 && hangCalls <= 3, "at most the three known sources are tried");
    assert.ok([502, 504].includes(timedOut.statusCode), "timeout fails closed, got " + timedOut.statusCode);
  } finally {
    delete process.env.MARKET_PROXY_BUDGET_MS;
    delete process.env.MARKET_PROXY_PER_SOURCE_MS;
  }

  process.env.MARKET_PROXY_BUDGET_MS = "120";
  process.env.MARKET_PROXY_PER_SOURCE_MS = "50";
  try {
    const started = Date.now();
    const bodyTimeout = await invoke(
      { endpoint: "trades", symbol: "BTCUSDT" },
      (url, options) => ({
        ok: true, status: 200,
        json: () => new Promise((resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            const error = new Error("body aborted"); error.name = "AbortError"; reject(error);
          });
        })
      })
    );
    assert.ok(Date.now() - started < 1000, "proxy body read must obey abort timeout");
    assert.ok([502, 504].includes(bodyTimeout.statusCode), "stalled JSON body must fail closed");
  } finally {
    delete process.env.MARKET_PROXY_BUDGET_MS;
    delete process.env.MARKET_PROXY_PER_SOURCE_MS;
  }

  console.log("Market proxy tests passed: latest-trade freshness, strict payload validation, source failover, 429 backoff and fetch/body time budgets.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
