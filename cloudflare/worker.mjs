"use strict";

const API_ORIGIN = "https://ai-trading-pro-azure.vercel.app";
const API_ROUTES = new Set(["/api/market", "/api/etoro"]);

function jsonError(status, message) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Both APIs are fixed-origin, read-only Vercel functions. Never accept an
    // upstream host from user input or forward browser credentials/cookies.
    if (API_ROUTES.has(url.pathname)) {
      if (request.method !== "GET") {
        return jsonError(405, "Method not allowed");
      }

      const upstreamUrl = new URL(url.pathname, API_ORIGIN);
      upstreamUrl.search = url.search;
      try {
        const upstream = await fetch(new Request(upstreamUrl, {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error"
        }));
        const responseHeaders = new Headers(upstream.headers);
        responseHeaders.delete("set-cookie");
        responseHeaders.set("x-content-type-options", "nosniff");

        // Market quotes and eToro live rates must never be cached. The eToro
        // read-only social/profile endpoints may retain the upstream's short
        // cache policy to respect provider rate limits.
        if (url.pathname === "/api/market" || url.searchParams.get("action") === "rates") {
          responseHeaders.set("cache-control", "no-store, max-age=0");
        } else if (!responseHeaders.has("cache-control")) {
          responseHeaders.set("cache-control", "no-store");
        }

        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: responseHeaders
        });
      } catch {
        return jsonError(502, url.pathname === "/api/etoro"
          ? "eToro read-only upstream unavailable"
          : "Market data upstream unavailable");
      }
    }

    return env.ASSETS.fetch(request);
  }
};
