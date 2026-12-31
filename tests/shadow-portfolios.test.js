"use strict";

/*
 * Shadow portfolios: several strategy profiles trade assumed positions on
 * separate virtual ledgers so forward data shows which profile works.
 * These tests pin the safety properties: shadows never touch the main
 * paper cash, each shadow keeps its own cash/positions/P&L, legacy state
 * gains fresh shadow ledgers, corrupt shadow state fails closed, and the
 * report carries equity / closed trades / win rate / profit factor.
 */

const assert = require("node:assert/strict");
const {
  blankState, normalizeState, runCycle, renderMarkdown, SHADOW_PORTFOLIOS
} = require("../scripts/paper-trading-cycle.js");
const { summarize } = require("../api/paper-status.js");

global.window = global;
require("../public/trading-engine.js");
const Engine = global.TradingEngine;

// Same gentle-uptrend fixture as tests/paper-trading-cycle.test.js: every
// strict gate passes, so every shadow profile should also buy.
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

function cycleData(raw, nowMs) {
  const one = Engine.enrich(raw);
  const lastBar = one[one.length - 1];
  return {
    one,
    four: Engine.enrich(rawBars(raw.length, lastBar.closeTime, 4 * 3600000)),
    day: Engine.enrich(rawBars(raw.length, lastBar.closeTime, 24 * 3600000)),
    market: {
      price: lastBar.close, bid: lastBar.close * 0.9999,
      ask: lastBar.close * 1.0001, closeTime: nowMs, change: 1
    }
  };
}

(async () => {
  const now = Date.now();
  const raw = rawBars(274, now - 60000);
  const buyData = cycleData(raw, now);

  // --- Definitions -------------------------------------------------------
  const ids = SHADOW_PORTFOLIOS.map(d => d.id);
  assert.deepEqual(ids, ["strict", "either-confirmation", "trend",
    "rsi-dip", "mean-reversion", "loose-no-confirmation"]);
  assert.equal(new Set(ids).size, ids.length, "shadow ids are unique");

  // --- Legacy state (no shadowPortfolios) gains fresh ledgers ------------
  const legacy = blankState();
  delete legacy.shadowPortfolios;
  legacy.stats.cycles = 173;
  const migrated = normalizeState(legacy, now);
  assert.deepEqual(Object.keys(migrated.shadowPortfolios), ids);
  for (const id of ids) {
    assert.equal(migrated.shadowPortfolios[id].cash, 1000, id + " starts at 1000");
    assert.equal(migrated.shadowPortfolios[id].startedAt, new Date(now).toISOString());
  }
  assert.equal(migrated.cash, 1000, "migration does not touch main cash");

  // Corrupt shadow state fails closed, like the main ledger.
  const corrupt = blankState();
  corrupt.shadowPortfolios.trend.cash = -5;
  assert.throws(() => normalizeState(corrupt, now), /invalid/,
    "corrupt shadow cash refuses to trade");
  const corruptPos = blankState();
  corruptPos.shadowPortfolios["rsi-dip"].positions =
    { BTCUSDT: { qty: 0, entry: 100, costBasis: 100, stop: 95, target: 110 } };
  assert.throws(() => normalizeState(corruptPos, now), /invalid/,
    "corrupt shadow position refuses to trade");

  // --- One cycle: main and every shadow buy on their own ledger ----------
  const bought = await runCycle({
    state: legacy, symbols: ["BTCUSDT"],
    fetchSymbolData: async () => buyData, nowMs: now
  });
  assert.equal(bought.report.symbols[0].action, "PAPER_BUY", "main portfolio buys");
  assert.equal(bought.report.shadowPortfolios.length, ids.length);
  const mainCost = bought.state.positions.BTCUSDT.costBasis;
  assert.ok(Math.abs(bought.state.cash - (1000 - mainCost)) < 1e-9,
    "main cash only pays for the main position, shadows are separate");
  // Trend-following profiles buy the uptrend fixture; dip/mean-reversion
  // profiles correctly wait (RSI is above their entry band), which is
  // exactly the behavioural difference the shadows exist to measure.
  const buyers = ["strict", "either-confirmation", "trend", "loose-no-confirmation"];
  for (const summary of bought.report.shadowPortfolios) {
    const ledger = bought.state.shadowPortfolios[summary.id];
    assert.equal(summary.closedTrades, 0);
    assert.equal(summary.winRatePct, null, "no closed trades -> no win rate yet");
    assert.equal(summary.profitFactor, null, "no losses -> profit factor is null, not infinite");
    assert.ok(summary.equity > 990 && summary.equity < 1010,
      summary.id + " equity is marked near 1000, got " + summary.equity);
    if (buyers.includes(summary.id)) {
      assert.ok(ledger.positions.BTCUSDT, summary.id + " opened its own position");
      assert.ok(Math.abs(ledger.cash - (1000 - ledger.positions.BTCUSDT.costBasis)) < 1e-9,
        summary.id + " cash only pays for its own position");
      assert.equal(summary.openPositions, 1);
      assert.equal(summary.newTrades.length, 1);
      assert.equal(summary.signals[0].signal, "BUY");
    } else {
      assert.equal(ledger.positions.BTCUSDT, undefined, summary.id + " waits for a dip");
      assert.equal(ledger.cash, 1000, summary.id + " cash untouched while waiting");
      assert.equal(summary.openPositions, 0);
      assert.equal(summary.newTrades.length, 0);
      assert.notEqual(summary.signals[0].signal, "BUY",
        summary.id + " does not buy the uptrend fixture");
    }
  }
  // Profiles really are wired through: strict position has stop/target
  // around entry from its own ledger.
  const strictPos = bought.state.shadowPortfolios.strict.positions.BTCUSDT;
  assert.ok(strictPos.stop < strictPos.entry && strictPos.target > strictPos.entry);

  // Re-running the same cycle must not duplicate shadow entries either.
  const rerun = await runCycle({
    state: bought.state, symbols: ["BTCUSDT"],
    fetchSymbolData: async () => buyData, nowMs: now + 60000
  });
  for (const id of ids) {
    assert.equal(
      rerun.state.shadowPortfolios[id].trades.filter(t => t.side === "PAPER_BUY").length,
      buyers.includes(id) ? 1 : 0,
      id + " does not buy twice on the same candle");
  }

  // --- Price rises through targets: shadows close with own P/L -----------
  const later = now + 3 * 3600000;
  const raw2 = raw.slice();
  let prior = raw[raw.length - 1].close;
  for (let k = 1; k <= 3; k++) {
    const close = prior + 0.5;
    const closeTime = raw[raw.length - 1].closeTime + k * 3600000;
    raw2.push({
      time: closeTime - 3599999, closeTime, open: prior,
      high: close + 0.02, low: prior - 0.02, close, volume: 100
    });
    prior = close;
  }
  const sold = await runCycle({
    state: bought.state, symbols: ["BTCUSDT"],
    fetchSymbolData: async () => cycleData(raw2, later), nowMs: later
  });
  assert.equal(sold.report.closedTrades.length, 1, "main position closes");
  for (const summary of sold.report.shadowPortfolios) {
    assert.equal(summary.openPositions, 0);
    assert.ok(Math.abs(summary.cash - (1000 + summary.realizedPnl)) < 1e-9,
      summary.id + " cash equals initial plus realized P/L");
    if (buyers.includes(summary.id)) {
      assert.equal(summary.closedTrades, 1, summary.id + " closed its trade");
      assert.ok(summary.realizedPnl > 0, summary.id + " realized a profit after costs");
      assert.equal(summary.winRatePct, 100);
      assert.equal(summary.profitFactor, null, "still no losing trade -> PF null");
      assert.equal(summary.closedTradesThisCycle.length, 1);
    } else {
      assert.equal(summary.closedTrades, 0, summary.id + " never traded");
      assert.equal(summary.realizedPnl, 0);
      assert.equal(summary.cash, 1000);
    }
  }
  assert.ok(Math.abs(sold.state.cash - (1000 + sold.state.realizedPnlTotal)) < 1e-9,
    "main cash is unaffected by shadow results");

  // --- Report surfaces -----------------------------------------------------
  const md = renderMarkdown(sold.report, sold.state);
  assert.match(md, /Shadow portfolios/);
  assert.match(md, /\| strict \|/);
  assert.match(md, /\| mean-reversion \|/);
  const status = summarize(sold.report, later);
  assert.equal(status.shadowPortfolios.length, ids.length);
  assert.equal(status.shadowPortfolios[0].id, "strict");
  assert.equal(status.shadowPortfolios[0].closedTrades, 1);
  assert.equal(status.shadowPortfolios[0].winRatePct, 100);
  assert.equal(status.strategyProfile.name, "experiment-either-confirmation");
  // Old reports without shadows still summarize cleanly.
  assert.deepEqual(summarize({ cycleStartedAt: sold.report.cycleStartedAt }, later)
    .shadowPortfolios, []);

  console.log("Shadow portfolio tests passed: 6 profiles on separate virtual " +
    "ledgers, main cash untouched, legacy migration, corrupt-state guards, " +
    "duplicate guard, own P/L/win-rate/profit-factor in report, markdown and API.");
})().catch(error => { console.error(error); process.exitCode = 1; });
