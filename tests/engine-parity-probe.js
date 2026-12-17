"use strict";
const fs = require("node:fs");
global.window = globalThis;
require("../trading-engine.js");
const engine = globalThis.TradingEngine;
if (!engine || typeof engine.enrich !== "function" || typeof engine.evaluateSignal !== "function") {
  throw new Error("TradingEngine indicator or signal API is unavailable");
}
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const bars = Array.isArray(input) ? input : input.bars;
if (!Array.isArray(bars)) throw new Error("Probe input must contain OHLCV bars");
const keys = ["ema9","ema21","ema50","ema200","rsi","atr","pdi","mdi","adx","macd","macdSignal","macdHist","volumeRatio","vwap"];
const enriched = engine.enrich(bars);
const indicators = enriched.map(bar => {
  const row = {};
  for (const key of keys) row[key] = Number.isFinite(bar[key]) ? bar[key] : null;
  return row;
});
if (Array.isArray(input)) {
  process.stdout.write(JSON.stringify(indicators));
} else {
  let decision = null;
  if (input.gateFixture) {
    const f = input.gateFixture;
    const result = engine.evaluateSignal(f.main, f.higher, f.market, f.options);
    decision = {
      direction: result.direction, entry: result.entry, stop: result.stop, target: result.target,
      qty: result.qty, notional: result.notional, riskCash: result.riskCash,
      estimatedLoss: result.estimatedLoss, estimatedGain: result.estimatedGain
    };
  }
  process.stdout.write(JSON.stringify({ indicators, decision }));
}
