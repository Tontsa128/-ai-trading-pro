"use strict";
const assert = require("node:assert/strict");
global.window = global;
require("../public/trading-engine.js");
const E = global.TradingEngine;
const { STRATEGY_PROFILE } = require("../scripts/paper-trading-cycle.js");

// Default profile is the original strict strategy, unchanged.
assert.equal(E.defaultStrategyProfile.confirmation, "both");
assert.equal(E.defaultStrategyProfile.rsiLongMin, 50);
assert.equal(E.normalizeProfile(undefined).name, "strict");
assert.equal(E.normalizeProfile({ confirmation: "bogus" }).confirmation, "both",
  "invalid confirmation mode falls back to strict both");
assert.equal(E.normalizeProfile({ rsiLongMin: 999 }).rsiLongMin, 100,
  "profile values are clamped, never trusted raw");

// Paper trader experiment: only the confirmation gate is loosened.
assert.equal(STRATEGY_PROFILE.confirmation, "either");
const experiment = E.normalizeProfile(STRATEGY_PROFILE);
assert.equal(experiment.rsiLongMin, 50, "experiment keeps strict RSI gate");
assert.equal(experiment.requireMacd, true, "experiment keeps MACD gate");
assert.equal(experiment.adxMin, 18, "experiment keeps ADX gate");
assert.equal(experiment.stopAtr, 1.5, "experiment keeps stop distance");
assert.equal(experiment.targetAtr, 2.5, "experiment keeps target distance");

function makeBars(length) {
  const bars = [];
  let prior = 100;
  for (let i = 0; i < length; i++) {
    const close = 100 + i * 0.01 + Math.sin(i / 3) * 0.2;
    bars.push({ time: i * 3600000, closeTime: i * 3600000 + 3599999, open: prior,
      high: Math.max(prior, close) + 0.15, low: Math.min(prior, close) - 0.15,
      close, volume: 100 });
    prior = close;
  }
  return bars;
}
const enriched = E.enrich(makeBars(274));
const analysis = E.analyzeSeries(enriched);
const bearHigher = { checks: { bias: "bear" } };
const market = { price: analysis.bar.close, bid: analysis.bar.close * 0.9999,
  ask: analysis.bar.close * 1.0001, closeTime: Date.now() };
const opts = { capital: 1000, riskPct: 0.5, maxExposurePct: 20, feePct: 0.1, slippagePct: 0.05 };

assert.equal(E.evaluateSignal(analysis, [analysis, analysis], market, opts).direction, "BUY",
  "strict profile buys when both higher timeframes confirm");
assert.equal(E.evaluateSignal(analysis, [analysis, bearHigher], market, opts).direction, "WAIT",
  "strict profile waits when only one higher timeframe confirms");
assert.equal(E.evaluateSignal(analysis, [analysis, bearHigher], market,
  { ...opts, profile: STRATEGY_PROFILE }).direction, "BUY",
  "experiment profile buys when either higher timeframe confirms");
assert.equal(E.evaluateSignal(analysis, [bearHigher, bearHigher], market,
  { ...opts, profile: STRATEGY_PROFILE }).direction, "WAIT",
  "experiment profile still waits when neither higher timeframe confirms");

// Loosened RSI/MACD gates are honoured by explainCandle and longCore.
const dipBar = { close: 110, ema200: 100, ema50: 105, ema9: 108, ema21: 107,
  macdHist: -1, rsi: 42, adx: 25, pdi: 30, mdi: 10, volumeRatio: 1 };
assert.ok(E.explainCandle(dipBar).bull.some(x => x.name.includes("MACD")),
  "strict checklist includes the MACD gate");
assert.ok(!E.explainCandle(dipBar, { requireMacd: false }).bull.some(x => x.name.includes("MACD")),
  "requireMacd:false removes the MACD gate from the checklist");
assert.ok(E.explainCandle(dipBar, { rsiLongMin: 40, rsiLongMax: 72 })
  .bull.find(x => x.name.startsWith("RSI")).ok,
  "loosened RSI range passes RSI 42");

console.log("Strategy profile tests passed: strict default unchanged, experiment loosens only confirmation.");
