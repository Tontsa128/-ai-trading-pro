"use strict";

const assert = require("node:assert/strict");

// The browser engine must expose the same pure decision API as the collector.
global.window = global;
require("../trading-engine.js");
const canonical = global.TradingEngine;
assert.ok(canonical, "canonical trading engine must load in Node without a DOM");

require("../public/trading-engine.js");
const deployed = global.TradingEngine;
assert.ok(deployed, "deployed dashboard engine must load without starting browser-only code");
assert.equal(deployed.version, canonical.version, "browser and collector engine versions must be identical");
assert.equal(typeof deployed.drawdownMetrics, "function", "deployed engine exposes mark-to-market drawdown diagnostics");

const fs = require("node:fs");
const path = require("node:path");
const serverEngineSource = fs.readFileSync(path.join(__dirname, "../trading-engine.js"), "utf8");
const browserEngineSource = fs.readFileSync(path.join(__dirname, "../public/trading-engine.js"), "utf8");
const serverCore = serverEngineSource.slice(0, serverEngineSource.indexOf("  /* Live scalping layer")).trimEnd();
const browserCore = browserEngineSource.slice(0, browserEngineSource.indexOf("\n})(typeof window !== \"undefined\" ? window : globalThis);")).trimEnd();
assert.equal(serverCore, browserCore,
  "pure server/collector and browser decision-engine source must remain byte-identical; only runtime wrappers may differ");
assert.equal(typeof deployed.fastReaction, "function",
  "deployed engine must include the tested fast reaction scorer");
assert.equal(typeof deployed.resolveLongExit, "function",
  "deployed engine must use the gap-aware exit resolver");
assert.equal(typeof deployed.estimatePerSideFriction, "function",
  "deployed engine must expose the per-side fee/slippage/spread cost model");
assert.equal(deployed.estimatePerSideFriction(0.10, 0.05, 0.10),
  canonical.estimatePerSideFriction(0.10, 0.05, 0.10),
  "deployed dashboard and collector must agree on spread-aware trading costs");

function makeBars(length) {
  const bars = [];
  let previous = 100;
  for (let i = 0; i < length; i++) {
    const close = 100 + i * 0.035 + Math.sin(i / 6) * 0.5 + Math.sin(i / 19) * 0.15;
    const open = previous;
    bars.push({
      time: 1700000000000 + i * 3600000,
      closeTime: 1700003599999 + i * 3600000,
      open,
      high: Math.max(open, close) + Math.max(close * 0.0015, 0.02),
      low: Math.min(open, close) - Math.max(close * 0.0015, 0.02),
      close,
      volume: 100 + 10 * (1 + Math.sin(i * 1.3))
    });
    previous = close;
  }
  return bars;
}

const raw = makeBars(520);
const canonicalSeries = canonical.enrich(raw);
const deployedSeries = deployed.enrich(raw);
assert.deepEqual(deployedSeries, canonicalSeries,
  "dashboard indicators must match the canonical collector indicators");

const canonicalMain = canonical.analyzeSeries(canonicalSeries);
const deployedMain = deployed.analyzeSeries(deployedSeries);
const market = {
  price: canonicalMain.bar.close,
  closeTime: Date.now(),
  bid: canonicalMain.bar.close * 0.9999,
  ask: canonicalMain.bar.close * 1.0001
};
const options = {
  historical: true,
  capital: 1000,
  riskPct: 0.5,
  maxExposurePct: 25,
  feePct: 0.1,
  slippagePct: 0.05
};
const canonicalSignal = canonical.evaluateSignal(canonicalMain, [
  canonical.analyzeSeries(canonicalSeries),
  canonical.analyzeSeries(canonicalSeries)
], market, options);
const deployedSignal = deployed.evaluateSignal(deployedMain, [
  deployed.analyzeSeries(deployedSeries),
  deployed.analyzeSeries(deployedSeries)
], market, options);
assert.ok(deployedSignal.main && deployedSignal.main.bar,
  "dashboard requires signal.main.bar to render metrics and levels");
assert.deepEqual(deployedSignal, canonicalSignal,
  "live dashboard and paper collector must use identical signal outputs");

const btOptions = {
  capital: 1000,
  riskPct: 0.5,
  maxExposurePct: 25,
  feePct: 0.1,
  slippagePct: 0.05,
  assumedSpreadPct: 0.05,
  higherSeries: [canonicalSeries, canonicalSeries],
  startIndex: 300
};
const canonicalBacktest = canonical.backtest(canonicalSeries, btOptions);
const deployedBacktest = deployed.backtest(deployedSeries, {
  ...btOptions,
  higherSeries: [deployedSeries, deployedSeries]
});
assert.deepEqual(deployedBacktest, canonicalBacktest,
  "dashboard backtest metrics and trades must match the canonical engine");
assert.equal(typeof deployedBacktest.winRate, "number",
  "dashboard backtest must return the win rate it displays");
assert.equal(typeof deployedBacktest.profitFactor, "number",
  "dashboard backtest must return profit factor");

const dashboardHtml = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
for (const script of ["price-action-engine.js", "market-structure-engine.js", "liquidity-zone-engine.js", "hybrid-decision-engine.js"]) {
  assert.ok(dashboardHtml.includes('/' + script), "dashboard loads the research module " + script);
}
const canonicalDecisionAt = dashboardHtml.indexOf("var signal=TradingEngine.evaluateSignal");
const researchRenderAt = dashboardHtml.indexOf("renderResearch(signal,main,higher);");
assert.ok(canonicalDecisionAt >= 0 && researchRenderAt > canonicalDecisionAt,
  "research engines run after the canonical decision and cannot replace its output");
assert.ok(dashboardHtml.includes("Piste ei ole onnistumistodennäköisyys."),
  "hybrid research score is explicitly not presented as a win probability");

console.log("Dashboard engine integration tests passed: canonical decision parity and isolated hybrid research UI.");
