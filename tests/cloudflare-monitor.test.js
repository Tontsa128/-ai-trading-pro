"use strict";

const assert = require("node:assert/strict");

async function run() {
  const { runMonitor, readLatestMonitor, parseClosedCandle } = await import("../cloudflare/monitor.mjs");
  const now = Date.now();
  const originalFetch = global.fetch;
  const written = [];
  const env = {
    MONITOR_DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async run() { written.push({ sql, args }); return { success: true }; },
              async first() {
                if (!written.length) return null;
                return { id: 1, checked_at: written[0].args[0], overall_status: written[0].args[1], payload_json: written[0].args[2] };
              }
            };
          }
        };
      }
    }
  };
  const closed = [now - 3_600_000, "100", "102", "99", "101", "12", now - 1];
  assert.equal(parseClosedCandle([closed], now).close, 101);
  assert.throws(() => parseClosedCandle([[now, "100", "99", "101", "100", "1", now + 60_000]], now));

  try {
    global.fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.hostname.endsWith("binance.vision") || url.hostname.endsWith("binance.com")) {
        if (url.pathname.endsWith("/ticker/24hr")) {
          return Response.json({ symbol: url.searchParams.get("symbol"), lastPrice: "101", closeTime: now - 24 * 60 * 60_000, priceChangePercent: "1" });
        }
        if (url.pathname.endsWith("/ticker/bookTicker")) {
          return Response.json({ symbol: url.searchParams.get("symbol"), bidPrice: "100.95", askPrice: "101.05" });
        }
        if (url.pathname.endsWith("/klines")) {
          return Response.json([[now - 3_600_000, "100", "102", "99", "101", "12", now - 1]]);
        }
        if (url.pathname.endsWith("/trades")) {
          return Response.json([{ id: 1, price: "101", qty: "0.1", time: now - 1000, isBuyerMaker: false, isBestMatch: true }]);
        }
      }
      if (url.hostname === "ai-trading-pro-azure.vercel.app") return Response.json({ ok: true });
      if (url.hostname === "api.github.com") {
        const names = [
          "Trading engine tests",
          "Paper trading data collection (2-hour cycle)",
          "Forward signal quality evaluation",
          "Binance historical candle archive"
        ];
        return Response.json({ workflow_runs: names.map((name, i) => ({
          name, status: "completed", conclusion: "success", run_number: i + 1,
          created_at: new Date(now - 60_000).toISOString(), html_url: "https://github.com/example/run"
        })) });
      }
      if (url.hostname === "raw.githubusercontent.com" && url.pathname.endsWith("/data/paper-state.json")) {
        return Response.json({ lastSuccessfulCycleAt: new Date(now - 60 * 60_000).toISOString(), cycles: [], positions: {}, trades: [] });
      }
      if (url.hostname === "raw.githubusercontent.com" && url.pathname.endsWith("/forward-test/summary.json")) {
        return Response.json({ generatedAtUtc: new Date(now - 30 * 60_000).toISOString(), signalCount: 20, maturedOutcomeCount: 10 });
      }
      throw new Error("Unexpected request " + url.href);
    };

    const report = await runMonitor(env, now);
    assert.equal(report.overallStatus, "healthy");
    assert.equal(report.markets.length, 6);
    assert.ok(report.markets.every(item => item.status === "ok"));
    assert.ok(report.markets.every(item => item.lastTradeAgeMs >= 0 && item.lastTradeAgeMs <= 60_000));
    assert.ok(report.markets.every(item => item.lastTradeTimeUtc));
    assert.equal(report.githubActions.status, "ok");
    assert.equal(report.paperData.status, "ok");
    assert.equal(written.filter(item => item.sql.startsWith("INSERT")).length, 1);
    assert.equal(written.filter(item => item.sql.startsWith("DELETE")).length, 1);
    const latest = await readLatestMonitor(env);
    assert.equal(latest.overallStatus, "healthy");
    assert.equal(latest.markets.length, 6);

    const worker = (await import("../cloudflare/worker.mjs")).default;
    const methodGuard = await worker.fetch(
      new Request("https://worker.example/api/monitor", { method: "POST" }), env, {}
    );
    assert.equal(methodGuard.status, 405);
    const latestResponse = await worker.fetch(
      new Request("https://worker.example/api/monitor"), env, {}
    );
    assert.equal(latestResponse.status, 200);
    assert.equal((await latestResponse.json()).overallStatus, "healthy");
    let scheduledTask;
    await worker.scheduled({ scheduledTime: now }, env, { waitUntil(task) { scheduledTask = task; } });
    await scheduledTask;
    assert.equal(written.filter(item => item.sql.startsWith("INSERT")).length, 2, "Cron handler persists a fresh monitoring run");
    assert.equal(written.filter(item => item.sql.startsWith("DELETE")).length, 2, "Cron handler enforces bounded history retention");
  } finally {
    global.fetch = originalFetch;
  }

  console.log("Cloudflare monitor tests passed: six live-market checks, freshness guards, workflow/data status and D1 persistence.");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
