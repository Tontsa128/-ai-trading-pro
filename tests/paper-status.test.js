"use strict";
const assert = require("node:assert");
const { summarize } = require("../api/paper-status.js");

const report = {
  cycleStartedAt: "2026-12-06T13:39:43.331Z",
  portfolio: { initialCash: 1000, cash: 1000, equity: 1000, realizedPnl: 0, openPositions: 0 },
  newTrades: [],
  symbols: [{ symbol: "BTCUSDT", price: 1, signal: "WAIT", action: "NO_ACTION", reason: "x", blockedBy: ["a"] }],
  errors: [],
  notes: []
};
const stale = summarize(report, Date.parse("2026-12-31T00:00:00Z"));
assert.strictEqual(stale.running, false);
assert.ok(stale.stoppedReason.includes("pysähdyksissä"));
assert.strictEqual(stale.portfolio.equity, 1000);
assert.strictEqual(stale.signals[0].signal, "WAIT");
const fresh = summarize(report, Date.parse("2026-12-06T14:00:00Z"));
assert.strictEqual(fresh.running, true);
assert.strictEqual(fresh.stoppedReason, null);
console.log("paper-status ok");
