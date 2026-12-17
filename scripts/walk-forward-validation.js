"use strict";

/*
 * Walk-forward (anchored expanding) validation of the canonical engine.
 *
 * Purpose: measure the FROZEN strategy on consecutive out-of-sample
 * windows. Parameters are never optimised here: there is no parameter
 * search, no threshold tuning and no feedback from results into the
 * strategy. Changing parameters after seeing these numbers and then
 * reporting the same windows as validation would invalidate the exercise;
 * freeze new parameters first and use fresh forward data instead.
 *
 * Method (pre-registered, see docs/execution-spec.md):
 * - Anchored expanding folds: fold k trains (warm-up/context) on
 *   [0, trainEnd) and is evaluated on decisions in [testStart, testEnd),
 *   with a purge gap between trainEnd and testStart so a position opened
 *   at the end of training cannot leak into the test window. The default
 *   purge is 30 bars, matching the backtest time-exit horizon.
 * - Each fold is simulated with the paper portfolio's execution
 *   assumptions where the backtest supports them (20% max exposure,
 *   0.5% risk, 0.10% fee + 0.05% slippage per side, 0.10% assumed
 *   spread) and with cost multipliers 1x/2x/3x as a stress test.
 * - Metrics per fold and aggregated: trades, wins, win rate, net %,
 *   max drawdown %, profit factor. No other metric is selected after
 *   the fact.
 *
 * Data: archived closed-candle CSVs in the historical archive layout
 * (<data-dir>/<SYMBOL>/1h.csv, 4h.csv, 1d.csv), or --synthetic for a
 * deterministic smoke run that proves the plumbing only and is NOT
 * evidence about the strategy. Paper/research only: no orders, no keys.
 */

const fs = require("node:fs");
const path = require("node:path");

global.window = global;
require("../public/trading-engine.js");
const Engine = global.TradingEngine;
if (!Engine || typeof Engine.backtest !== "function" ||
    typeof Engine.checkCandleContinuity !== "function" ||
    typeof Engine.enrich !== "function") {
  throw new Error("Canonical trading engine unavailable; refusing walk-forward validation.");
}

// Frozen before any run. Mirrors scripts/paper-trading-cycle.js where the
// backtest supports the same assumption (see docs/execution-spec.md for
// the remaining backtest/paper differences).
const FROZEN_PARAMS = Object.freeze({
  capital: 10000,
  riskPct: 0.5,
  maxExposurePct: 20,
  feePct: 0.10,
  slippagePct: 0.05,
  assumedSpreadPct: 0.10,
  timeExitBars: 30
});
const DEFAULT_COST_MULTIPLIERS = Object.freeze([1, 2, 3]);
const HOUR_MS = 3600000;

// Anchored expanding folds over decision-bar indexes. The first test
// window starts after initialTrainBars + purgeBars; every later fold
// expands the training window by testBars (anchored at 0).
function buildAnchoredFolds({ length, initialTrainBars, testBars, purgeBars = 30 }) {
  if (!Number.isInteger(length) || length <= 0) {
    throw new Error("length must be a positive integer");
  }
  if (!Number.isInteger(initialTrainBars) || initialTrainBars < 220) {
    throw new Error("initialTrainBars must be an integer >= 220 (EMA200 warm-up)");
  }
  if (!Number.isInteger(testBars) || testBars <= 0) {
    throw new Error("testBars must be a positive integer");
  }
  if (!Number.isInteger(purgeBars) || purgeBars < 0) {
    throw new Error("purgeBars must be a non-negative integer");
  }
  const folds = [];
  let trainEnd = initialTrainBars;
  while (true) {
    const testStart = trainEnd + purgeBars;
    const testEnd = Math.min(length, testStart + testBars);
    if (testStart >= length || testEnd - testStart < 1) break;
    folds.push({
      fold: folds.length + 1,
      trainStart: 0, trainEnd, purgeBars, testStart, testEnd
    });
    if (testEnd >= length) break;
    trainEnd += testBars;
  }
  return folds;
}

function foldMetrics(result) {
  return {
    trades: result.count,
    wins: result.wins,
    winRatePct: result.count ? result.winRate : null,
    netPct: result.netPct,
    netPnl: result.netPnl,
    maxDrawdownPct: result.maxDrawdownPct,
    profitFactor: Number.isFinite(result.profitFactor) ? result.profitFactor : null,
    roundTripCostPct: result.roundTripCostPct
  };
}

// bars/higherSeries are enriched closed candles. Decisions are taken only
// inside each fold's test window (backtest startIndex/endIndex); the exit
// horizon may extend up to timeExitBars past the window, which the purge
// of the next fold accounts for. Higher-timeframe bars are truncated at
// the fold's last possible exit time so no future confirmation leaks in.
function runWalkForward({ bars, higherSeries = [], initialTrainBars, testBars,
  purgeBars = 30, costMultipliers = DEFAULT_COST_MULTIPLIERS, params = FROZEN_PARAMS }) {
  if (!Array.isArray(bars) || bars.length < 220) {
    throw new Error("Walk-forward needs at least 220 closed candles");
  }
  const continuity = Engine.checkCandleContinuity(bars);
  if (!continuity.ok) {
    throw new Error("Candle series is not continuous (" + continuity.gaps.length +
      " gap(s)); refusing to validate across missing data");
  }
  const folds = buildAnchoredFolds({
    length: bars.length, initialTrainBars, testBars, purgeBars
  });
  if (!folds.length) {
    throw new Error("No walk-forward fold fits: length=" + bars.length +
      ", initialTrainBars=" + initialTrainBars + ", purgeBars=" + purgeBars);
  }
  const multipliers = [...costMultipliers];
  if (!multipliers.length || multipliers.some(m => !Number.isFinite(m) || m < 0)) {
    throw new Error("costMultipliers must be non-negative numbers");
  }

  const foldResults = folds.map(fold => {
    const horizonEnd = Math.min(bars.length, fold.testEnd + params.timeExitBars);
    const horizonCloseTime = bars[horizonEnd - 1].closeTime;
    const higher = higherSeries.map(series =>
      series.filter(bar => bar.closeTime <= horizonCloseTime));
    const byCostMultiplier = {};
    for (const multiplier of multipliers) {
      const result = Engine.backtest(bars.slice(0, horizonEnd), {
        ...params,
        higherSeries: higher,
        startIndex: fold.testStart,
        endIndex: fold.testEnd,
        costMultiplier: multiplier
      });
      byCostMultiplier[String(multiplier)] = {
        ...foldMetrics(result),
        tradeEntryTimes: result.trades.map(t => t.entryTime)
      };
    }
    return {
      ...fold,
      testStartTime: new Date(bars[fold.testStart].time).toISOString(),
      testEndTime: new Date(bars[fold.testEnd - 1].closeTime).toISOString(),
      byCostMultiplier
    };
  });

  const aggregate = {};
  for (const multiplier of multipliers) {
    const perFold = foldResults.map(f => f.byCostMultiplier[String(multiplier)]);
    const trades = perFold.reduce((sum, f) => sum + f.trades, 0);
    const wins = perFold.reduce((sum, f) => sum + f.wins, 0);
    aggregate[String(multiplier)] = {
      folds: perFold.length,
      trades,
      wins,
      winRatePct: trades ? wins / trades * 100 : null,
      meanFoldNetPct: perFold.reduce((sum, f) => sum + f.netPct, 0) / perFold.length,
      worstFoldNetPct: Math.min(...perFold.map(f => f.netPct)),
      worstFoldMaxDrawdownPct: Math.max(...perFold.map(f => f.maxDrawdownPct)),
      profitableFolds: perFold.filter(f => f.netPct > 0).length
    };
  }

  return {
    schema: 1,
    mode: "walk-forward-validation",
    validationStatus: "out-of-sample measurement of frozen parameters; not optimisation",
    params: { ...params },
    costMultipliers: multipliers,
    purgeBars,
    bars: bars.length,
    folds: foldResults,
    aggregate,
    notes: [
      "Parameters were frozen before the run; no threshold was tuned on these windows.",
      "Each fold starts from the same capital, so fold net % values are not a compounded equity curve.",
      "Backtest execution differs from paper execution; see docs/execution-spec.md.",
      "Historical/synthetic results do not predict future returns and are not a profitability claim."
    ]
  };
}

// --- Input loading ---------------------------------------------------------

function readArchiveCsv(file) {
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  if (lines.length < 2) throw new Error("Archive contains no candle rows: " + file);
  const headers = lines[0].split(",");
  const indexes = Object.fromEntries(headers.map((name, i) => [name, i]));
  const required = ["open_time_utc", "close_time_utc", "open", "high", "low",
    "close", "base_volume", "available_at_utc"];
  for (const name of required) {
    if (!(name in indexes)) throw new Error("Missing CSV column " + name + " in " + file);
  }
  const bars = lines.slice(1).filter(Boolean).map(line => {
    const cells = line.split(",");
    const bar = {
      time: Date.parse(cells[indexes.open_time_utc]),
      closeTime: Date.parse(cells[indexes.close_time_utc]),
      availableAt: Date.parse(cells[indexes.available_at_utc]),
      open: Number(cells[indexes.open]), high: Number(cells[indexes.high]),
      low: Number(cells[indexes.low]), close: Number(cells[indexes.close]),
      volume: Number(cells[indexes.base_volume])
    };
    if (![bar.time, bar.closeTime, bar.availableAt, bar.open, bar.high,
          bar.low, bar.close, bar.volume].every(Number.isFinite) ||
        bar.closeTime < bar.time || bar.availableAt <= bar.closeTime ||
        bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0 ||
        bar.volume < 0 || bar.high < Math.max(bar.open, bar.close, bar.low) ||
        bar.low > Math.min(bar.open, bar.close, bar.high)) {
      throw new Error("Invalid candle row in " + file);
    }
    return bar;
  });
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].time <= bars[i - 1].time) {
      throw new Error("Non-monotonic or duplicate candle timestamps in " + file);
    }
  }
  return Engine.enrich(bars);
}

function loadArchiveSymbol(dataDir, symbol) {
  const one = readArchiveCsv(path.join(dataDir, symbol, "1h.csv"));
  const four = readArchiveCsv(path.join(dataDir, symbol, "4h.csv"));
  const day = readArchiveCsv(path.join(dataDir, symbol, "1d.csv"));
  for (const [label, series] of [["1h", one], ["4h", four], ["1d", day]]) {
    if (series.length < 220) {
      throw new Error("Insufficient warm-up history for " + symbol + " " + label +
        ": " + series.length + " candles, need at least 220");
    }
    const continuity = Engine.checkCandleContinuity(series);
    if (!continuity.ok) {
      throw new Error("Archived " + symbol + " " + label + " series has " +
        continuity.gaps.length + " continuity gap(s); refusing to validate");
    }
  }
  return { bars: one, higherSeries: [four, day] };
}

// Deterministic synthetic series for smoke-testing the plumbing only.
function syntheticBars(count, stepMs, startTime) {
  const bars = [];
  let prior = 100;
  for (let i = 0; i < count; i++) {
    const close = 100 + i * 0.01 + Math.sin(i / 3) * 0.2 + Math.sin(i / 47) * 1.5;
    const open = prior;
    const time = startTime + i * stepMs;
    bars.push({
      time, closeTime: time + stepMs - 1, open,
      high: Math.max(open, close) + close * 0.0015,
      low: Math.min(open, close) - close * 0.0015,
      close, volume: 100
    });
    prior = close;
  }
  return Engine.enrich(bars);
}

function parseArgs(argv) {
  const args = { symbol: "BTCUSDT", synthetic: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--synthetic") args.synthetic = true;
    else if (arg === "--data-dir") args.dataDir = argv[++i];
    else if (arg === "--symbol") args.symbol = argv[++i];
    else if (arg === "--train-bars") args.initialTrainBars = Number(argv[++i]);
    else if (arg === "--test-bars") args.testBars = Number(argv[++i]);
    else if (arg === "--purge-bars") args.purgeBars = Number(argv[++i]);
    else throw new Error("Unknown argument: " + arg);
  }
  return args;
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  let input, source;
  if (args.synthetic) {
    const start = Date.UTC(2024, 0, 1);
    input = {
      bars: syntheticBars(3000, HOUR_MS, start),
      // Higher timeframes start earlier so their 220-bar EMA200 warm-up
      // is already complete when the 1h test windows begin.
      higherSeries: [syntheticBars(800, 4 * HOUR_MS, start - 300 * 4 * HOUR_MS),
        syntheticBars(400, 24 * HOUR_MS, start - 300 * 24 * HOUR_MS)]
    };
    source = "SYNTHETIC deterministic series (plumbing smoke test only, not evidence)";
    args.initialTrainBars = args.initialTrainBars || 1000;
    args.testBars = args.testBars || 500;
  } else if (args.dataDir) {
    if (!/^[A-Z0-9]{4,20}$/.test(args.symbol || "")) {
      throw new Error("Invalid --symbol: " + args.symbol);
    }
    input = loadArchiveSymbol(path.resolve(args.dataDir), args.symbol);
    source = "archived closed candles: " + path.resolve(args.dataDir) + "/" + args.symbol;
    // Default fold geometry for 1h bars: about 12 months anchored
    // training, then about 3 months per test fold, 30h purge.
    args.initialTrainBars = args.initialTrainBars || 24 * 365;
    args.testBars = args.testBars || 24 * 91;
  } else {
    console.error("Usage: node scripts/walk-forward-validation.js " +
      "(--data-dir <archive-dir> [--symbol BTCUSDT] | --synthetic) " +
      "[--train-bars N] [--test-bars N] [--purge-bars N]");
    process.exitCode = 2;
    return null;
  }
  const report = runWalkForward({
    ...input,
    initialTrainBars: args.initialTrainBars,
    testBars: args.testBars,
    purgeBars: args.purgeBars === undefined ? 30 : args.purgeBars
  });
  report.source = source;
  report.symbol = args.synthetic ? null : args.symbol;
  console.log(JSON.stringify(report, null, 2));
  return report;
}

if (require.main === module) {
  try { main(); } catch (error) {
    console.error(String((error && error.message) || error));
    process.exitCode = 1;
  }
}

module.exports = {
  FROZEN_PARAMS, DEFAULT_COST_MULTIPLIERS,
  buildAnchoredFolds, runWalkForward, loadArchiveSymbol, syntheticBars, main
};
