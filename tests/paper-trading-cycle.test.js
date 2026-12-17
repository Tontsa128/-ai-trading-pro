"use strict";

const assert = require("node:assert/strict");
const {
  blankState, normalizeState, executeBuy, executeSell, runCycle
} = require("../scripts/paper-trading-cycle.js");

global.window = global;
require("../public/trading-engine.js");
const Engine = global.TradingEngine;

// Deterministic gentle uptrend in which every real signal gate passes
// (verified against the canonical engine: all checks pass, direction BUY).
function rawBars(count, endCloseTime) {
  const bars = [];
  let prior = 100;
  for (let i = 0; i < count; i++) {
    const close = 100 + i * 0.01 + Math.sin(i / 3) * 0.2;
    const open = prior;
    const closeTime = endCloseTime - (count - 1 - i) * 3600000;
    bars.push({
      time: closeTime - 3599999, closeTime, open,
      high: Math.max(open, close) + close * 0.0015,
      low: Math.min(open, close) - close * 0.0015,
      close, volume: 100
    });
    prior = close;
  }
  return bars;
}

function marketFor(bar, nowMs) {
  return {
    price: bar.close, bid: bar.close * 0.9999, ask: bar.close * 1.0001,
    closeTime: nowMs, change: 1
  };
}

(async () => {
  // --- Real-engine paper BUY, then take-profit SELL ---------------------
  const now = Date.now();
  const raw = rawBars(274, now - 60000);
  const one = Engine.enrich(raw);
  const last = one[one.length - 1];
  const buyData = { one, four: one, day: one, market: marketFor(last, now) };
  const bought = await runCycle({
    state: blankState(), symbols: ["BTCUSDT"],
    fetchSymbolData: async () => buyData, nowMs: now
  });
  assert.equal(bought.report.symbols[0].signal, "BUY", "all gates pass on the uptrend fixture");
  assert.equal(bought.report.symbols[0].action, "PAPER_BUY");
  assert.equal(bought.report.newTrades.length, 1, "entry is listed in newTrades");
  assert.equal(bought.report.newTrades[0].side, "PAPER_BUY");
  const position = bought.state.positions.BTCUSDT;
  assert.ok(position && position.qty > 0, "position opened with positive quantity");
  assert.ok(position.costBasis <= 200 + 1e-9,
    "20% exposure budget includes the fee, cost was " + position.costBasis);
  assert.ok(Math.abs(bought.state.cash - (1000 - position.costBasis)) < 1e-9,
    "cash decreases exactly by cost basis");
  assert.ok(position.stop < position.entry && position.target > position.entry,
    "stop below and target above entry");

  // Re-running the same cycle must not buy twice on the same candle.
  const rerun = await runCycle({
    state: bought.state, symbols: ["BTCUSDT"],
    fetchSymbolData: async () => buyData, nowMs: now + 60000
  });
  assert.equal(rerun.state.trades.filter(t => t.side === "PAPER_BUY").length, 1,
    "duplicate cycle does not duplicate the entry");
  assert.equal(Object.keys(rerun.state.positions).length, 1);

  // Price rises through the target over the next closed candles.
  const later = now + 3 * 3600000;
  const raw2 = raw.slice();
  let prior = last.close;
  for (let k = 1; k <= 3; k++) {
    const close = prior + 0.5;
    const closeTime = last.closeTime + k * 3600000;
    raw2.push({
      time: closeTime - 3599999, closeTime, open: prior,
      high: close + 0.02, low: prior - 0.02, close, volume: 100
    });
    prior = close;
  }
  const one2 = Engine.enrich(raw2);
  const sellData = {
    one: one2, four: one2, day: one2,
    market: marketFor(one2[one2.length - 1], later)
  };
  const sold = await runCycle({
    state: bought.state, symbols: ["BTCUSDT"],
    fetchSymbolData: async () => sellData, nowMs: later
  });
  assert.equal(sold.report.symbols[0].action, "PAPER_SELL", "take-profit closes the position");
  assert.equal(sold.report.closedTrades.length, 1);
  assert.equal(sold.report.closedTrades[0].reason, "Take-profit");
  assert.deepEqual(Object.keys(sold.state.positions), [], "position is gone after sell");
  const closedTrade = sold.report.closedTrades[0];
  assert.ok(closedTrade.pnl > 0, "rising fixture closes in profit after fees/slippage");
  assert.ok(Math.abs(sold.state.cash - (1000 + closedTrade.pnl)) < 1e-9,
    "cash after sell equals initial cash plus realized P/L");
  assert.ok(Math.abs(sold.state.realizedPnlTotal - closedTrade.pnl) < 1e-9);
  console.log("Paper simulation: BUY qty=" + position.qty.toFixed(6) +
    " @ " + position.entry.toFixed(4) + ", cost=" + position.costBasis.toFixed(2) +
    " USDT, cash 1000 -> " + bought.state.cash.toFixed(2) +
    "; SELL @ " + closedTrade.exit.toFixed(4) + ", proceeds=" +
    closedTrade.proceeds.toFixed(2) + ", pnl=" + closedTrade.pnl.toFixed(2) +
    ", cash -> " + sold.state.cash.toFixed(2) + " USDT.");

  // --- Accounting guards --------------------------------------------------
  const poor = blankState(); poor.cash = 10;
  const tooBig = executeBuy(poor, "BTCUSDT", {
    ask: 100, stop: 95, target: 110, requestedQty: 1, maxBudget: 1000, nowMs: now
  });
  assert.equal(tooBig.ok, true, "buy is downsized to available cash instead of overdrawing");
  assert.ok(poor.cash >= 0 && poor.positions.BTCUSDT.costBasis <= 10 + 1e-9,
    "never buys over the cash balance (fee included)");
  assert.equal(executeBuy(poor, "BTCUSDT", {
    ask: 100, stop: 95, target: 110, requestedQty: 1, maxBudget: 1000, nowMs: now
  }).ok, false, "second buy for an open position is rejected");

  const empty = blankState(); empty.cash = 0;
  assert.equal(executeBuy(empty, "ETHUSDT", {
    ask: 100, stop: 95, target: 110, requestedQty: 1, maxBudget: 100, nowMs: now
  }).ok, false, "zero cash cannot buy");
  assert.equal(executeBuy(blankState(), "ETHUSDT", {
    ask: 100, stop: 105, target: 110, requestedQty: 1, maxBudget: 100, nowMs: now
  }).ok, false, "stop above entry is rejected");
  assert.equal(executeBuy(blankState(), "ETHUSDT", {
    ask: NaN, stop: 95, target: 110, requestedQty: 1, maxBudget: 100, nowMs: now
  }).ok, false, "NaN ask is rejected");

  const noPosition = blankState();
  assert.equal(executeSell(noPosition, "BTCUSDT", {
    price: 100, reason: "test", timeMs: now
  }).ok, false, "cannot sell a position that is not owned");
  assert.equal(noPosition.cash, 1000, "rejected sell does not change cash");

  const holder = blankState();
  executeBuy(holder, "BTCUSDT", {
    ask: 100, stop: 95, target: 110, requestedQty: 1, maxBudget: 500, nowMs: now
  });
  const cashBefore = holder.cash;
  assert.equal(executeSell(holder, "BTCUSDT", {
    price: NaN, reason: "test", timeMs: now
  }).ok, false, "NaN exit price is rejected");
  assert.ok(holder.positions.BTCUSDT && holder.cash === cashBefore,
    "rejected sell keeps the position and cash untouched");
  const stopSale = executeSell(holder, "BTCUSDT", {
    price: 95, reason: "Stop-loss", timeMs: now + 3600000
  });
  assert.equal(stopSale.ok, true);
  assert.ok(stopSale.trade.pnl < 0, "stop-loss realizes a loss including costs");

  // --- Stale / failing data fails closed ----------------------------------
  const staleRaw = rawBars(274, now - 10 * 3600000);
  const staleOne = Engine.enrich(staleRaw);
  const staleData = {
    one: staleOne, four: staleOne, day: staleOne,
    market: marketFor(staleOne[staleOne.length - 1], now)
  };
  const before = blankState();
  await assert.rejects(
    runCycle({ state: before, symbols: ["BTCUSDT"], fetchSymbolData: async () => staleData, nowMs: now }),
    /No symbol data/, "stale candles abort the cycle instead of trading");
  assert.deepEqual(before, blankState(), "failed cycle leaves the original state untouched");

  await assert.rejects(
    runCycle({
      state: blankState(), symbols: ["BTCUSDT"],
      fetchSymbolData: async () => { throw new Error("HTTP 451"); }, nowMs: now
    }),
    /No symbol data/, "API failure aborts instead of fabricating trades");

  // --- Legacy state migration + corruption guard ---------------------------
  const legacy = blankState();
  delete legacy.realizedPnlTotal; delete legacy.peakEquity;
  legacy.trades = [{ symbol: "BTCUSDT", side: "PAPER_SELL", pnl: 12.5 }];
  assert.equal(normalizeState(legacy).realizedPnlTotal, 12.5,
    "legacy state derives cumulative realized P/L from closed trades");
  const corrupt = blankState();
  corrupt.positions = { BTCUSDT: { qty: -1, entry: 100, costBasis: 100, stop: 95, target: 110 } };
  assert.throws(() => normalizeState(corrupt), /invalid/,
    "corrupt position fails closed");
  assert.throws(() => normalizeState({ mode: "live", schema: 1, cash: 1000 }), /Unsafe/,
    "non-paper state is refused");

  console.log("Paper trading cycle tests passed: real-engine BUY, take-profit SELL, " +
    "cash/position accounting, duplicate guard, insufficient funds, " +
    "sell-without-position, stale/API failure and corrupt-state guards.");
})().catch(error => { console.error(error); process.exitCode = 1; });
