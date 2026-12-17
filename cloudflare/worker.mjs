"use strict";

import { readLatestMonitor, runMonitor } from "./monitor.mjs";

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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/monitor") {
      if (request.method !== "GET") return jsonError(405, "Method not allowed");
      try {
        const report = await readLatestMonitor(env);
        return new Response(JSON.stringify(report || {
          status: "not-initialized",
          message: "First scheduled monitor run has not completed."
        }), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store, max-age=0",
            "x-content-type-options": "nosniff"
          }
        });
      } catch {
        return jsonError(503, "Monitor status unavailable");
      }
    }

    // Fixed-origin, read-only API proxy. Browser credentials and cookies are
    // deliberately not forwarded; user input cannot select an upstream host.
    if (API_ROUTES.has(url.pathname)) {
      if (request.method !== "GET") return jsonError(405, "Method not allowed");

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

        // Live Binance quotes and eToro rates are never cached. Public eToro
        // social/profile responses may use the short cache policy from Vercel.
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
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runMonitor(env, controller.scheduledTime).catch(error => {
      console.error("Rahasampo scheduled monitor failed:", String(error && error.message || error));
    }));
  }
};
