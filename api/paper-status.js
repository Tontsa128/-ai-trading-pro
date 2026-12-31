"use strict";

// Paper-trading status for the monitor page. Reads the latest cycle report
// persisted by the scheduled workflow on the paper-data branch. No API keys,
// no real orders: this is simulated paper trading only.
const REPORT_URL =
  "https://raw.githubusercontent.com/Tontsa128/-ai-trading-pro/paper-data/data/latest-report.json";
const STALE_AFTER_MS = 3 * 60 * 60 * 1000; // cycles run every 2 hours

function summarize(report, now) {
  const cycleAt = Date.parse(report.cycleStartedAt || "");
  const ageMs = Number.isFinite(cycleAt) ? now - cycleAt : null;
  const portfolio = report.portfolio || {};
  return {
    mode: "paper",
    source: "GitHub paper-data branch: data/latest-report.json",
    cycleStartedAt: report.cycleStartedAt || null,
    cycleAgeHours: ageMs == null ? null : Math.round((ageMs / 3600000) * 10) / 10,
    running: ageMs != null && ageMs <= STALE_AFTER_MS,
    stoppedReason:
      ageMs != null && ageMs > STALE_AFTER_MS
        ? "Ajastetut ajot ovat pysähdyksissä (GitHub Actions poistettu käytöstä laskutusongelman vuoksi 27.12.2026). Viimeisin sykli alla."
        : null,
    portfolio: {
      initialCash: portfolio.initialCash ?? null,
      cash: portfolio.cash ?? null,
      equity: portfolio.equity ?? null,
      realizedPnl: portfolio.realizedPnl ?? null,
      openPositions: portfolio.openPositions ?? null
    },
    newTrades: Array.isArray(report.newTrades) ? report.newTrades : [],
    strategyProfile: report.strategyProfile || null,
    // Shadow portfolios: assumed trades on separate virtual ledgers,
    // for learning which profile works. Never the main paper cash.
    shadowPortfolios: (Array.isArray(report.shadowPortfolios)
      ? report.shadowPortfolios : []).map((x) => ({
      id: x.id || null,
      name: x.name || null,
      description: x.description || null,
      startedAt: x.startedAt || null,
      initialCash: x.initialCash ?? null,
      cash: x.cash ?? null,
      equity: x.equity ?? null,
      totalReturnPct: x.totalReturnPct ?? null,
      realizedPnl: x.realizedPnl ?? null,
      unrealizedPnl: x.unrealizedPnl ?? null,
      drawdownPct: x.drawdownPct ?? null,
      openPositions: x.openPositions ?? null,
      closedTrades: x.closedTrades ?? null,
      wins: x.wins ?? null,
      losses: x.losses ?? null,
      winRatePct: x.winRatePct ?? null,
      profitFactor: x.profitFactor ?? null,
      signals: Array.isArray(x.signals) ? x.signals : [],
      newTrades: Array.isArray(x.newTrades) ? x.newTrades : []
    })),
    signals: (Array.isArray(report.symbols) ? report.symbols : []).map((s) => ({
      symbol: s.symbol,
      price: s.price ?? null,
      signal: s.signal || null,
      action: s.action || null,
      reason: s.reason || null,
      blockedBy: Array.isArray(s.blockedBy) ? s.blockedBy.slice(0, 3) : []
    })),
    errors: Array.isArray(report.errors) ? report.errors : [],
    notes: Array.isArray(report.notes) ? report.notes : []
  };
}

module.exports = async function paperStatus(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.statusCode = 405;
    return res.end(JSON.stringify({ error: "method_not_allowed" }));
  }
  try {
    const upstream = await fetch(REPORT_URL, { signal: AbortSignal.timeout(8000) });
    if (!upstream.ok) throw new Error("upstream_" + upstream.status);
    const report = await upstream.json();
    res.statusCode = 200;
    return res.end(JSON.stringify(summarize(report, Date.now())));
  } catch (error) {
    res.statusCode = 502;
    return res.end(
      JSON.stringify({
        error: "paper_status_unavailable",
        detail: String(error && error.message ? error.message : error),
        source: REPORT_URL
      })
    );
  }
};
module.exports.summarize = summarize;
