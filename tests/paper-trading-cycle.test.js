"use strict";

const assert = require("node:assert/strict");
const {
  blankState, normalizeState, validateLatestTrade, dataQualityFor, executeBuy, executeSell, runCycle, renderMarkdown,
  HISTORY_LIMIT, MAX_TOTAL_EXPOSURE_PCT
} = require("../scripts/paper-trading-cycle.js");

global.window = global;
require("../public/trading-engine.js");
const Engine = global.TradingEngine;

// Deterministic gentle uptrend in which every real signal gate passes
// (verified against the canonical engine: all checks pass, direction BUY).
function rawBars(count, endCloseTime, stepMs = 3600000) {
  const bars = [];
  let prior = 100;
  for (let i = 0; i < count; i++) {
    const close = 100 + i * 0.01 + Math.sin(i / 3) * 0.2;
    const open = prior;
    const closeTime = endCloseTime - (count - 1 - i) * stepMs;
    bars.push({
      time: closeTime - stepMs + 1, closeTime, open,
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

// Same price path at realistic 1h/4h/1d spacing so the continuity gate
// sees the intervals the live fetcher requests.
function cycleData(raw, nowMs, spread = 0.0001) {
  const one = Engine.enrich(raw);
  const lastBar = one[one.length - 1];
  return {
    one,
    four: Engine.enrich(rawBars(raw.length, lastBar.closeTime, 4 * 3600000)),
    day: Engine.enrich(rawBars(raw.length, lastBar.closeTime, 24 * 3600000)),
    market: {
      price: lastBar.close, bid: lastBar.close * (1 - spread),
      ask: lastBar.close * (1 + spread), closeTime: nowMs, change: 1
    }
  };
}

(async () => {
  // --- Real-engine paper BUY, then take-profit SELL ---------------------
  const now = Date.now();
  const raw = rawBars(274, now - 60000);
  const one = Engine.enrich(raw);
  const last = one[one.length - 1];
  const buyData = {
    one,
    four: Engine.enrich(rawBars(274, now - 60000, 4 * 3600000)),
    day: Engine.enrich(rawBars(274, now - 60000, 24 * 3600000)),
    market: marketFor(last, now)
  };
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
    one: one2,
    four: Engine.enrich(rawBars(277, last.closeTime + 3 * 3600000, 4 * 3600000)),
    day: Engine.enrich(rawBars(277, last.closeTime + 3 * 3600000, 24 * 3600000)),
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
  assert.equal(validateLatestTrade([{price:"100",time:now-1000}],now).price,100,
    "fresh Binance trade supplies the live quote price");
  assert.throws(() => validateLatestTrade([],now), /missing, invalid, future-dated or stale/,
    "missing latest trade fails closed");
  assert.throws(() => validateLatestTrade([{price:"100",time:now-31000}],now), /missing, invalid, future-dated or stale/,
    "stale latest trade fails closed");
  assert.throws(() => validateLatestTrade([{price:"100",time:now+1}],now), /missing, invalid, future-dated or stale/,
    "future-dated latest trade fails closed");
  const invalidQty = executeBuy(blankState(), "BTCUSDT", {
    ask: 100, stop: 95, target: 110, requestedQty: NaN, maxBudget: 500, nowMs: now
  });
  assert.equal(invalidQty.ok, false, "invalid engine quantity must not silently become a full-budget paper buy");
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
    one: staleOne,
    four: Engine.enrich(rawBars(274, now - 10 * 3600000, 4 * 3600000)),
    day: Engine.enrich(rawBars(274, now - 10 * 3600000, 24 * 3600000)),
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

  // --- Near-miss reporting -------------------------------------------------
  assert.equal(HISTORY_LIMIT, 500, "all timeframes fetch the same 500-bar history");
  assert.equal(MAX_TOTAL_EXPOSURE_PCT, 60, "aggregate cap is 3 x 20%");
  const wideData = cycleData(rawBars(274, now - 60000), now, 0.001);
  const nearMissCycle = await runCycle({
    state: blankState(), symbols: ["BTCUSDT", "ETHUSDT"],
    fetchSymbolData: async () => wideData, nowMs: now
  });
  for (const row of nearMissCycle.report.symbols) {
    assert.equal(row.signal, "WAIT", "wide spread blocks the entry");
    assert.equal(row.passed, 14);
    assert.equal(row.total, 15);
    assert.equal(row.failedGateCount, 1);
    assert.equal(row.nearMiss, true, "one failed gate with bullish bias is a near-miss");
    assert.equal(row.nearMissDirection, "BUY");
    assert.deepEqual(row.blockingCheckNames, ["Osto/myyntihajonta enintään 0,15 %"]);
  }
  assert.equal(nearMissCycle.report.nearMissSummary.nearMissCount, 2);
  assert.deepEqual(nearMissCycle.report.nearMissSummary.nearMissSymbols,
    ["BTCUSDT", "ETHUSDT"]);
  assert.deepEqual(nearMissCycle.report.nearMissSummary.mostCommonBlockingConditions,
    [{ name: "Osto/myyntihajonta enintään 0,15 %", count: 2,
       symbols: ["BTCUSDT", "ETHUSDT"] }],
    "cycle summary ranks the most common blocking condition");
  assert.equal(nearMissCycle.state.cycles.at(-1).nearMisses, 2);
  const nearMissMd = renderMarkdown(nearMissCycle.report, nearMissCycle.state);
  assert.match(nearMissMd, /14\/15/, "markdown shows gates passed per symbol");
  assert.match(nearMissMd, /Near-miss analysis/);
  assert.match(nearMissMd, /Osto\/myyntihajonta enintään 0,15 %: 2/);

  // --- Dropped malformed/duplicate/out-of-order rows fail closed ----------
  const cleanQualityData = cycleData(rawBars(274, now - 60000), now);
  const integrityQuality = dataQualityFor(Engine, {
    "1h": cleanQualityData.one, "4h": cleanQualityData.four, "1d": cleanQualityData.day
  }, {
    "1h": { invalid: 0, duplicate: 1, outOfOrder: 0 },
    "4h": { invalid: 0, duplicate: 0, outOfOrder: 0 },
    "1d": { invalid: 0, duplicate: 0, outOfOrder: 0 }
  });
  assert.equal(integrityQuality.entryBlocked, true,
    "a duplicate source candle blocks entries even if removing it leaves no visible gap");
  assert.equal(integrityQuality.timeframes["1h"].integrityDrops, 1);

  // --- Candle gap fails closed for entries --------------------------------
  const gappedRaw = rawBars(274, now - 60000);
  gappedRaw.splice(270, 1);
  const gapCycle = await runCycle({
    state: blankState(), symbols: ["BTCUSDT"],
    fetchSymbolData: async () => cycleData(gappedRaw, now), nowMs: now
  });
  assert.equal(gapCycle.report.symbols[0].rawSignal, "BUY",
    "fixture would buy without the gap");
  assert.equal(gapCycle.report.symbols[0].signal, "WAIT",
    "a gap in the analysis window forces WAIT");
  assert.equal(gapCycle.report.symbols[0].action, "BLOCKED");
  assert.deepEqual(Object.keys(gapCycle.state.positions), [],
    "no position is opened across a candle gap");
  assert.equal(gapCycle.report.symbols[0].dataQuality.entryBlocked, true);
  assert.equal(gapCycle.report.symbols[0].dataQuality.timeframes["1h"].gaps[0].missingCandles, 1);
  assert.equal(gapCycle.report.symbols[0].nearMiss, false,
    "gap-blocked symbols are not near-misses");
  assert.match(renderMarkdown(gapCycle.report, gapCycle.state), /Data quality blocks \(fail closed\)/);

  // A gap older than the trailing 220-bar gate window is reported but does
  // not block: the trailing window alone is a complete analysis history.
  const oldGapRaw = rawBars(500, now - 60000);
  oldGapRaw.splice(10, 1);
  const oldGapCycle = await runCycle({
    state: blankState(), symbols: ["BTCUSDT"],
    fetchSymbolData: async () => cycleData(oldGapRaw, now), nowMs: now
  });
  assert.equal(oldGapCycle.report.symbols[0].dataQuality.entryBlocked, false);
  assert.equal(oldGapCycle.report.symbols[0]
    .dataQuality.timeframes["1h"].gapsOutsideGateWindow, 1);
  assert.equal(oldGapCycle.report.symbols[0].action, "PAPER_BUY");

  // --- Aggregate exposure cap ----------------------------------------------
  const cappedState = blankState();
  cappedState.cash = 400;
  cappedState.positions = {
    ETHUSDT: { qty: 3, entry: 100, costBasis: 300, stop: 90, target: 120,
      lastPrice: 100, entryTime: new Date(now).toISOString() },
    SOLUSDT: { qty: 3, entry: 100, costBasis: 300, stop: 90, target: 120,
      lastPrice: 100, entryTime: new Date(now).toISOString() }
  };
  const capped = await runCycle({
    state: cappedState, symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
    fetchSymbolData: async () => buyData, nowMs: now
  });
  const cappedBtc = capped.report.symbols.find(r => r.symbol === "BTCUSDT");
  assert.equal(cappedBtc.signal, "BUY");
  assert.equal(cappedBtc.action, "BLOCKED",
    "fresh marked exposure above the aggregate cap blocks a third entry");
  assert.match(cappedBtc.reason, /Aggregate exposure cap/);
  assert.equal(capped.state.positions.BTCUSDT, undefined);
  assert.equal(capped.report.portfolio.maxTotalExposurePct, 60);
  const expectedMarkedExposurePct = (6 * buyData.market.price) / (400 + 6 * buyData.market.price) * 100;
  assert.ok(Math.abs(capped.report.portfolio.totalExposurePct - expectedMarkedExposurePct) < 1e-9,
    "aggregate exposure uses fresh mark-to-market prices, not stale entry values");
  assert.ok(Number.isFinite(capped.report.portfolio.drawdownPct),
    "drawdown is reported every cycle (no kill-switch limit is configured)");

  const downsizedState = blankState();
  downsizedState.cash = 500;
  downsizedState.positions = {
    ETHUSDT: { qty: 2.5, entry: 100, costBasis: 250, stop: 90, target: 120,
      lastPrice: 100, entryTime: new Date(now).toISOString() },
    SOLUSDT: { qty: 2.5, entry: 100, costBasis: 250, stop: 90, target: 120,
      lastPrice: 100, entryTime: new Date(now).toISOString() }
  };
  const downsized = await runCycle({
    state: downsizedState, symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
    fetchSymbolData: async () => buyData, nowMs: now
  });
  assert.equal(downsized.report.symbols.find(r => r.symbol === "BTCUSDT").action, "PAPER_BUY");
  assert.ok(downsized.state.positions.BTCUSDT.costBasis <= 100 + 1e-9,
    "entry is downsized to the remaining aggregate budget, cost was " +
    downsized.state.positions.BTCUSDT.costBasis);
  assert.match(downsized.report.symbols.find(r => r.symbol === "BTCUSDT").reason, /aggregate exposure limit/);

  // A new entry must be blocked if an existing holding cannot be marked
  // with a fresh quote; stale lastPrice must not understate aggregate exposure.
  const unpricedState = blankState();
  unpricedState.positions.ETHUSDT = {
    qty: 3, entry: 100, costBasis: 300, stop: 90, target: 120,
    lastPrice: 100, entryTime: new Date(now).toISOString()
  };
  const unpricedCycle = await runCycle({
    state: unpricedState, symbols: ["BTCUSDT", "ETHUSDT"],
    fetchSymbolData: async symbol => {
      if (symbol === "ETHUSDT") throw new Error("quote unavailable");
      return buyData;
    }, nowMs: now
  });
  const blockedUnpriced = unpricedCycle.report.symbols.find(r => r.symbol === "BTCUSDT");
  assert.equal(blockedUnpriced.action, "BLOCKED");
  assert.match(blockedUnpriced.reason, /fresh quotes missing/);
  assert.equal(unpricedCycle.state.positions.BTCUSDT, undefined);
  assert.equal(unpricedCycle.report.portfolio.valuationStatus, "stale-mark-fallback");
  assert.deepEqual(unpricedCycle.report.portfolio.unpricedOpenPositions, ["ETHUSDT"]);
  assert.equal(unpricedCycle.report.portfolio.drawdownPct, null,
    "drawdown is not reported as reliable when an open position has no fresh mark");

  // --- Entry-containing candle must not trigger an exit --------------------
  const entryRaw = raw.slice();
  const entryBar = {
    time: last.closeTime + 1, closeTime: last.closeTime + 3600000,
    open: last.close, high: last.close + 0.02,
    low: position.stop - 1, close: last.close, volume: 100
  };
  const calmBar = {
    time: entryBar.closeTime + 1, closeTime: entryBar.closeTime + 3600000,
    open: last.close, high: last.close + 0.02, low: last.close - 0.02,
    close: last.close, volume: 100
  };
  entryRaw.push(entryBar, calmBar);
  const heldCycle = await runCycle({
    state: bought.state, symbols: ["BTCUSDT"],
    fetchSymbolData: async () => cycleData(entryRaw, calmBar.closeTime + 60000),
    nowMs: calmBar.closeTime + 60000
  });
  assert.ok(heldCycle.state.positions.BTCUSDT,
    "pre-entry low inside the entry candle does not stop out the position");
  assert.equal(heldCycle.report.closedTrades.length, 0);
  const stopRaw = entryRaw.concat([{
    time: calmBar.closeTime + 1, closeTime: calmBar.closeTime + 3600000,
    open: last.close, high: last.close + 0.02,
    low: position.stop - 0.1, close: position.stop + 0.05, volume: 100
  }]);
  const stoppedCycle = await runCycle({
    state: heldCycle.state, symbols: ["BTCUSDT"],
    fetchSymbolData: async () =>
      cycleData(stopRaw, calmBar.closeTime + 3600000 + 60000),
    nowMs: calmBar.closeTime + 3600000 + 60000
  });
  assert.equal(stoppedCycle.report.symbols[0].action, "PAPER_SELL",
    "a later candle breaching the stop still exits");
  assert.equal(stoppedCycle.report.closedTrades[0].reason, "Stop-loss");

  console.log("Paper trading cycle tests passed: real-engine BUY, take-profit SELL, " +
    "cash/position accounting, duplicate guard, insufficient funds, " +
    "sell-without-position, stale/API failure, corrupt-state guards, " +
    "near-miss summary, gap fail-closed, aggregate exposure cap and " +
    "entry-candle exit handling.");
})().catch(error => { console.error(error); process.exitCode = 1; });
