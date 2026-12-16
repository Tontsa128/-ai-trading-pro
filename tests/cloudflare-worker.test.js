"use strict";

const assert = require("node:assert/strict");

async function run() {
  const { default: worker } = await import("../cloudflare/worker.mjs");
  const originalFetch = global.fetch;
  const requests = [];
  let assetRequest;

  try {
    global.fetch = async (request) => {
      requests.push(request);
      const url = new URL(request.url);
      if (url.pathname === "/api/market") {
        return new Response(JSON.stringify({ price: "123.45" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "public, max-age=60",
            "set-cookie": "must-not-leak=1"
          }
        });
      }
      if (url.searchParams.get("action") === "rates") {
        return new Response(JSON.stringify({ source: "ETORO", data: [] }), {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" }
        });
      }
      return new Response(JSON.stringify({ source: "ETORO", data: [] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "public, s-maxage=30, stale-while-revalidate=60"
        }
      });
    };

    const market = await worker.fetch(
      new Request("https://preview.example/api/market?endpoint=ticker24hr&symbol=BTCUSDT&url=https%3A%2F%2Fattacker.example%2Fsteal", {
        headers: { authorization: "Bearer browser-secret", cookie: "session=browser-secret", "x-api-key": "browser-secret" }
      }),
      { ASSETS: { fetch: async () => { throw new Error("API must not fall through to assets"); } } }
    );
    assert.equal(market.status, 200);
    const upstreamMarketUrl = new URL(requests[0].url);
    assert.equal(upstreamMarketUrl.origin, "https://ai-trading-pro-azure.vercel.app");
    assert.equal(upstreamMarketUrl.pathname, "/api/market");
    assert.equal(upstreamMarketUrl.search, "?endpoint=ticker24hr&symbol=BTCUSDT&url=https%3A%2F%2Fattacker.example%2Fsteal");
    assert.equal(requests[0].headers.get("authorization"), null);
    assert.equal(requests[0].headers.get("cookie"), null);
    assert.equal(requests[0].headers.get("x-api-key"), null);
    assert.equal(requests[0].redirect, "error");
    assert.match(market.headers.get("cache-control"), /no-store/);
    assert.equal(market.headers.get("set-cookie"), null);
    assert.deepEqual(await market.json(), { price: "123.45" });

    const etoroSearch = await worker.fetch(
      new Request("https://preview.example/api/etoro?action=search&q=Apple"),
      { ASSETS: { fetch: async () => { throw new Error("eToro API must not fall through to assets"); } } }
    );
    assert.equal(etoroSearch.status, 200);
    const upstreamEtoroUrl = new URL(requests[1].url);
    assert.equal(upstreamEtoroUrl.origin, "https://ai-trading-pro-azure.vercel.app");
    assert.equal(upstreamEtoroUrl.pathname, "/api/etoro");
    assert.equal(upstreamEtoroUrl.search, "?action=search&q=Apple");
    assert.match(etoroSearch.headers.get("cache-control"), /s-maxage=30/);

    const etoroRates = await worker.fetch(
      new Request("https://preview.example/api/etoro?action=rates&instrumentIds=1,2"),
      { ASSETS: { fetch: async () => { throw new Error("eToro rates must not fall through to assets"); } } }
    );
    assert.equal(etoroRates.status, 200);
    assert.match(etoroRates.headers.get("cache-control"), /no-store/);

    const deniedMarket = await worker.fetch(
      new Request("https://preview.example/api/market", { method: "POST" }),
      { ASSETS: { fetch: async () => { throw new Error("POST must not fall through to assets"); } } }
    );
    assert.equal(deniedMarket.status, 405);
    const deniedEtoro = await worker.fetch(
      new Request("https://preview.example/api/etoro", { method: "POST" }),
      { ASSETS: { fetch: async () => { throw new Error("eToro POST must not fall through to assets"); } } }
    );
    assert.equal(deniedEtoro.status, 405);

    global.fetch = async () => { throw new Error("upstream offline"); };
    const unavailable = await worker.fetch(
      new Request("https://preview.example/api/etoro?action=search&q=Apple"),
      { ASSETS: { fetch: async () => { throw new Error("upstream failure must not fall through to assets"); } } }
    );
    assert.equal(unavailable.status, 502);
    assert.deepEqual(await unavailable.json(), { error: "eToro read-only upstream unavailable" });

    const assets = await worker.fetch(
      new Request("https://preview.example/"),
      { ASSETS: { fetch: async (request) => { assetRequest = request; return new Response("index"); } } }
    );
    assert.equal(await assets.text(), "index");
    assert.equal(new URL(assetRequest.url).pathname, "/");
  } finally {
    global.fetch = originalFetch;
  }

  console.log("Cloudflare Worker tests passed: fixed-origin market and eToro read-only proxies, safe cache policy, method guards, upstream failure and static asset fallback.");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
