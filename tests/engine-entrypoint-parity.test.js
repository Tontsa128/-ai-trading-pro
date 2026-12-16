"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadEngine(relativePath) {
  const filename = path.join(__dirname, "..", relativePath);
  const context = { console };
  context.window = context;
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), context, { filename });
  assert.ok(context.TradingEngine, relativePath + " must expose TradingEngine");
  return context.TradingEngine;
}

const root = loadEngine("trading-engine.js");
const browser = loadEngine("public/trading-engine.js");
const bars = [];
let previous = 100;
for (let i = 0; i < 480; i++) {
  const time = Date.UTC(2026, 0, 1) + i * 60 * 60 * 1000;
  const close = 110 + i * 0.035 + Math.sin(i / 7) * 2.2 + Math.sin(i / 29) * 0.7;
  const open = previous + Math.sin(i / 5) * 0.12;
  bars.push({
    time, closeTime: time + 3_599_999, open,
    high: Math.max(open, close) + 0.45 + (i % 5) * 0.025,
    low: Math.min(open, close) - 0.35 - (i % 3) * 0.03,
    close, volume: 40 + (i % 17) * 2.5 + (i % 7)
  });
  previous = close;
}
const fields = [
  "ema9", "ema21", "ema50", "ema200", "rsi", "atr", "pdi", "mdi",
  "adx", "macd", "macdSignal", "macdHist", "volumeRatio", "vwap"
];
const rootRows = root.enrich(bars);
const browserRows = browser.enrich(bars);
const normalize = rows => JSON.parse(JSON.stringify(rows.map(row =>
  Object.fromEntries(fields.map(key => [key, Number.isFinite(row[key]) ? row[key] : null]))
)));
assert.deepEqual(normalize(rootRows), normalize(browserRows),
  "root and browser entry points must return identical indicator rows");

const vwap = root.enrich([
  { time: Date.UTC(2026, 0, 1, 23), open: 100, high: 110, low: 90, close: 100, volume: 10 },
  { time: Date.UTC(2026, 0, 1, 23, 5), open: 100, high: 120, low: 100, close: 110, volume: 10 },
  { time: Date.UTC(2026, 0, 2), open: 200, high: 220, low: 200, close: 210, volume: 10 }
]).map(row => row.vwap);
assert.deepEqual(vwap, [100, 105, 210], "VWAP must reset at UTC midnight");
assert.equal(root.enrich([
  { time: Date.UTC(2026, 0, 2), open: 10, high: 10, low: 10, close: 10, volume: 0 }
])[0].vwap, null, "zero-volume VWAP must remain unavailable");

process.stdout.write("Root/browser engine parity passed for 480 candles and UTC-session VWAP.\n");
