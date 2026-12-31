"use strict";

/*
 * Two-hour PAPER trading cycle. Simulated fills only: this script reads
 * public Binance Spot market data and never sends exchange orders, never
 * reads account balances and never uses API keys.
 *
 * History: this file (and scripts/paper-exit.js) previously existed only
 * on the paper-data branch. The scheduled workflow checked out that whole
 * branch, so the paper trader ran a stale snapshot of the engine and
 * fixes merged to main never reached it. The trader now lives on main,
 * the workflow restores only the persisted state/report data from
 * paper-data, and the pure cycle logic below is unit-tested offline with
 * mock data (tests/paper-trading-cycle.test.js).
 */

const fs = require("node:fs");
const path = require("node:path");
const resolvePaperExit = require("./paper-exit.js");

global.window = global;
require("../public/trading-engine.js");
const Engine = global.TradingEngine;
if (!Engine || typeof Engine.evaluateSignal !== "function" ||
    typeof Engine.analyzeSeries !== "function" ||
    typeof Engine.parseKlines !== "function" ||
    typeof Engine.parseKlinesWithDiagnostics !== "function" ||
    typeof Engine.checkCandleContinuity !== "function" ||
    typeof Engine.enrich !== "function") {
  throw new Error("Canonical trading engine unavailable; refusing to run paper cycle.");
}

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];
const FEE_PCT = 0.10;        // estimated fee per side
const SLIPPAGE_PCT = 0.05;   // estimated slippage per side
const RISK_PCT = 0.5;        // risk budget per entry, % of cash
const MAX_EXPOSURE_PCT = 20; // max share of equity in one position
const MAX_OPEN_POSITIONS = 3;
// Aggregate exposure cap, derived from the existing per-position limits:
// 3 positions x 20% = at most 60% of equity invested at once. This only
// ever downsizes or blocks an entry; it never loosens a signal gate.
// There is deliberately no drawdown kill-switch: no drawdown limit exists
// in the current settings to derive one from, so drawdown is reported
// every cycle and the limit remains a policy decision (see
// docs/execution-spec.md).
const MAX_TOTAL_EXPOSURE_PCT = MAX_OPEN_POSITIONS * MAX_EXPOSURE_PCT;
// One history length for every timeframe so EMA200 warm-up (seed weight
// about 0.7% at 500 bars vs about 5% at 300) is the same for the 1h
// decision and the 4h/1d confirmations.
const HISTORY_LIMIT = 500;
const INTERVAL_MS = { "1h": 3600000, "4h": 14400000, "1d": 86400000 };
// Continuity gate window: the trailing 220 bars are the minimum analysis
// window the engine requires, so a gap inside them blocks new entries.
// Older gaps are still reported but no longer block, because the trailing
// window alone is a complete, contiguous analysis history.
const CONTINUITY_GATE_BARS = 220;
const INITIAL_CASH = 1000;
// Experiment profile (user instruction 2026-12-31: loosen criteria to get
// trades and facts, try alternatives). Chosen from
// scripts/strategy-experiments.js backtests on 2026-08-28..2026-12-31
// Binance history, 6 symbols: of the loosened variants this single
// change (higher-timeframe confirmation from either 4h or 1d instead of
// both) kept the profit factor closest to strict (0.64 vs 0.65) while
// raising trades 42 -> 72. Honest caveat: every variant, strict
// included, lost money in that window; loosening further only added
// losing trades. This is a data-collection experiment in paper mode,
// not a profitability claim. Risk limits below are unchanged, and the
// strict profile is evaluated every cycle as a shadow signal so the
// two can be compared on forward data.
const STRATEGY_PROFILE = Object.freeze({
  name: "experiment-either-confirmation", confirmation: "either"
});
// Shadow portfolios (user instruction 2026-12-31: "tee oletettuja kauppoja
// ja käytä sitä tietoa hyödyksi"). Several strategy profiles trade assumed
// (paper) positions side by side on the same real prices with the same
// fees, slippage and risk limits, each on its own virtual 1 000 USDT
// ledger, so forward data shows which profile actually works. The main
// paper portfolio above is untouched by them: shadow ledgers live under
// state.shadowPortfolios and can never spend the main cash. Profiles are
// hypotheses to measure, not profitability claims: in the 2026-12-31
// backtests (docs/strategy-experiments-2026-12-31.md) every variant,
// strict included, lost money. A profile is only promoted to the main
// portfolio on measured forward data (at least ~20 closed shadow trades),
// never on a hunch.
const SHADOW_PORTFOLIOS = Object.freeze([
  Object.freeze({
    id: "strict", name: "Tiukka (strict)",
    description: "Alkuperäinen strategia: RSI 50–68, MACD, ADX/DI, 4h+1d-vahvistus molemmista.",
    profile: Object.freeze({ name: "strict" })
  }),
  Object.freeze({
    id: "either-confirmation", name: "Vahvistus jommasta (either)",
    description: "Kuten pääsalkku: vahvistus riittää 4h:sta tai 1d:stä, muut ehdot tiukat.",
    profile: Object.freeze({ name: "experiment-either-confirmation", confirmation: "either" })
  }),
  Object.freeze({
    id: "trend", name: "Trendi (trend)",
    description: "Trendinseuranta kevyemmin: RSI 45–70, ei MACD-ehtoa, vahvistus 4h:sta.",
    profile: Object.freeze({
      name: "trend", rsiLongMin: 45, rsiLongMax: 70, rsiShortMin: 30, rsiShortMax: 55,
      requireMacd: false, confirmation: "first"
    })
  }),
  Object.freeze({
    id: "rsi-dip", name: "RSI-dippi (rsi-dip)",
    description: "Dippiostot: RSI 35–55, ei MACD-/trendiehtoa, vahvistus jommasta, EMA21-etäisyys enintään 2,5 ATR.",
    profile: Object.freeze({
      name: "rsi-dip", rsiLongMin: 35, rsiLongMax: 55, rsiShortMin: 45, rsiShortMax: 65,
      requireMacd: false, requireTrend: false, maxOverextensionAtr: 2.5,
      confirmation: "either"
    })
  }),
  Object.freeze({
    id: "mean-reversion", name: "Keskiarvopalautus (mean-reversion)",
    description: "Ostaa ylimyytyä: RSI 30–50, ei MACD/DI-/trendiehtoa, ei vahvistusta, EMA21-etäisyys enintään 3 ATR, tiukempi tavoite/stop.",
    profile: Object.freeze({
      name: "mean-reversion", rsiLongMin: 30, rsiLongMax: 50, rsiShortMin: 50, rsiShortMax: 70,
      requireMacd: false, adxMin: 0, requireDi: false, requireTrend: false,
      maxOverextensionAtr: 3.0, confirmation: "none",
      stopAtr: 1.0, targetAtr: 1.5
    })
  }),
  Object.freeze({
    id: "loose-no-confirmation", name: "Löysä ilman vahvistusta (loose)",
    description: "Eniten kauppoja oppimiseen: RSI 45–70, ei MACD-ehtoa eikä vahvistusta.",
    profile: Object.freeze({
      name: "loose-no-confirmation", rsiLongMin: 45, rsiLongMax: 70,
      rsiShortMin: 30, rsiShortMax: 55, requireMacd: false, confirmation: "none"
    })
  })
]);
// A 1h candle older than this means the feed is stale: record an error and
// do not trade or advance the symbol's watermark.
const MAX_CANDLE_AGE_MS = 2.25 * 60 * 60 * 1000;

function blankLedger() {
  return {
    cash: INITIAL_CASH, initialCash: INITIAL_CASH,
    positions: {}, trades: [], lastCandleTimeBySymbol: {},
    realizedPnlTotal: 0, peakEquity: INITIAL_CASH, startedAt: null,
    stats: {
      cycles: 0, signals: { BUY: 0, SELL: 0, WAIT: 0 }, errors: 0,
      closedTrades: 0, wins: 0, grossWin: 0, grossLoss: 0
    }
  };
}

function blankShadowPortfolios() {
  return Object.fromEntries(SHADOW_PORTFOLIOS.map(def => [def.id, blankLedger()]));
}

function blankState() {
  return {
    schema: 1, mode: "paper", ...blankLedger(),
    cycles: [], lastCycleAt: null,
    shadowPortfolios: blankShadowPortfolios()
  };
}

function isFinitePositive(v) { return Number.isFinite(v) && v > 0; }

// Validate one ledger (main portfolio or a shadow portfolio) in place and
// fill in fields added by newer versions. Anything corrupt fails closed:
// we refuse to trade rather than guessing at balances or positions.
function normalizeLedger(ledger, label) {
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) {
    throw new Error(label + " ledger is invalid; refusing to trade.");
  }
  if (!Number.isFinite(ledger.cash) || ledger.cash < 0) {
    throw new Error(label + " cash is invalid; refusing to trade.");
  }
  ledger.initialCash = isFinitePositive(ledger.initialCash) ? ledger.initialCash : INITIAL_CASH;
  if (!ledger.positions || typeof ledger.positions !== "object" || Array.isArray(ledger.positions)) {
    throw new Error(label + " positions are invalid; refusing to trade.");
  }
  for (const [symbol, p] of Object.entries(ledger.positions)) {
    if (!p || !isFinitePositive(p.qty) || !isFinitePositive(p.entry) ||
        !isFinitePositive(p.costBasis) || !isFinitePositive(p.stop) ||
        !isFinitePositive(p.target) || p.target <= p.stop) {
      throw new Error(label + " position for " + symbol + " is invalid; refusing to trade.");
    }
  }
  if (ledger.trades === undefined) ledger.trades = [];
  if (!Array.isArray(ledger.trades)) {
    throw new Error(label + " history is invalid; refusing to trade.");
  }
  if (!ledger.lastCandleTimeBySymbol || typeof ledger.lastCandleTimeBySymbol !== "object") {
    ledger.lastCandleTimeBySymbol = {};
  }
  if (!ledger.stats || typeof ledger.stats !== "object") {
    ledger.stats = { cycles: 0, signals: { BUY: 0, SELL: 0, WAIT: 0 }, errors: 0 };
  }
  ledger.stats.cycles = Number.isFinite(ledger.stats.cycles) ? ledger.stats.cycles : 0;
  ledger.stats.errors = Number.isFinite(ledger.stats.errors) ? ledger.stats.errors : 0;
  if (!ledger.stats.signals || typeof ledger.stats.signals !== "object") ledger.stats.signals = {};
  // Realized P/L and win/loss totals must survive history truncation, so
  // keep cumulative counters. Older states derive them once from the
  // recorded closed trades.
  const closed = ledger.trades.filter(t => t && Number.isFinite(t.pnl));
  if (!Number.isFinite(ledger.realizedPnlTotal)) {
    ledger.realizedPnlTotal = closed.reduce((sum, t) => sum + t.pnl, 0);
  }
  if (!Number.isFinite(ledger.stats.closedTrades)) {
    ledger.stats.closedTrades = closed.length;
    ledger.stats.wins = closed.filter(t => t.pnl > 0).length;
    ledger.stats.grossWin = closed.filter(t => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
    ledger.stats.grossLoss = Math.abs(closed.filter(t => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0));
  }
  for (const key of ["wins", "grossWin", "grossLoss"]) {
    if (!Number.isFinite(ledger.stats[key]) || ledger.stats[key] < 0) ledger.stats[key] = 0;
  }
  if (!isFinitePositive(ledger.peakEquity)) {
    ledger.peakEquity = Math.max(ledger.initialCash, ledger.cash);
  }
  if (typeof ledger.startedAt !== "string") ledger.startedAt = null;
  return ledger;
}

// Shadow ledgers are created on first use (existing states predate them)
// and a newly added profile starts fresh without touching the others.
// Unknown ids are dropped: only the defined profiles may trade.
function normalizeShadowPortfolios(raw, nowMs) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const shadows = {};
  for (const def of SHADOW_PORTFOLIOS) {
    const ledger = normalizeLedger(
      source[def.id] === undefined ? blankLedger() : source[def.id],
      "Shadow portfolio " + def.id);
    if (!ledger.startedAt && Number.isFinite(nowMs)) {
      ledger.startedAt = new Date(nowMs).toISOString();
    }
    shadows[def.id] = ledger;
  }
  return shadows;
}

function normalizeState(raw, nowMs) {
  if (!raw || typeof raw !== "object") throw new Error("Paper state is missing; refusing to trade.");
  if (raw.mode !== "paper" || raw.schema !== 1) {
    throw new Error("Unsafe paper state mode/schema; aborting.");
  }
  const state = structuredClone(raw);
  normalizeLedger(state, "Paper state");
  if (state.cycles === undefined) state.cycles = [];
  if (!Array.isArray(state.cycles)) {
    throw new Error("Paper state history is invalid; refusing to trade.");
  }
  state.shadowPortfolios = normalizeShadowPortfolios(state.shadowPortfolios, nowMs);
  return state;
}

function equityOf(state, prices = {}) {
  return state.cash + Object.entries(state.positions).reduce((sum, [symbol, p]) => {
    const mark = isFinitePositive(prices[symbol]) ? prices[symbol]
      : isFinitePositive(p.lastPrice) ? p.lastPrice : p.entry;
    return sum + p.qty * mark;
  }, 0);
}

// Current invested share of equity, marked at the latest known prices
// (falling back to each position's last price, then its entry).
function portfolioExposure(state, prices = {}) {
  const equity = equityOf(state, prices);
  const exposureValue = Object.entries(state.positions).reduce((sum, [symbol, p]) => {
    const mark = isFinitePositive(prices[symbol]) ? prices[symbol]
      : isFinitePositive(p.lastPrice) ? p.lastPrice : p.entry;
    return sum + p.qty * mark;
  }, 0);
  return {
    equity, exposureValue,
    exposurePct: equity > 0 ? exposureValue / equity * 100 : 0
  };
}

// Cycle-level near-miss summary: which symbols almost passed and which
// checklist conditions most often blocked a WAIT. Analysis only; the
// counts never feed back into thresholds.
function summarizeNearMisses(rows) {
  const nearMissRows = rows.filter(r => r.nearMiss);
  const byName = new Map();
  for (const row of rows) {
    if (row.signal !== "WAIT") continue;
    for (const name of row.blockingCheckNames || []) {
      if (!byName.has(name)) byName.set(name, { name, count: 0, symbols: [] });
      const entry = byName.get(name);
      entry.count += 1;
      entry.symbols.push(row.symbol);
    }
  }
  return {
    nearMissCount: nearMissRows.length,
    nearMissSymbols: nearMissRows.map(r => r.symbol),
    mostCommonBlockingConditions: [...byName.values()]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  };
}

// Per-timeframe candle continuity. A gap inside the trailing gate window
// blocks new entries for the symbol (fail closed); exits of an existing
// position are still evaluated because they only reduce risk.
function dataQualityFor(engine, seriesByTimeframe, droppedCandles) {
  const timeframes = {};
  let entryBlocked = false;
  for (const [timeframe, series] of Object.entries(seriesByTimeframe)) {
    const intervalMs = INTERVAL_MS[timeframe];
    const gateSeries = series.slice(-CONTINUITY_GATE_BARS);
    const gate = engine.checkCandleContinuity(gateSeries, intervalMs);
    const full = engine.checkCandleContinuity(series, intervalMs);
    const gateStartIndex = series.length - gateSeries.length;
    if (!gate.ok) entryBlocked = true;
    timeframes[timeframe] = {
      candles: series.length, gateCandles: gateSeries.length,
      continuityOk: gate.ok, gaps: gate.gaps,
      gapsOutsideGateWindow: full.gaps.filter(g => g.index < gateStartIndex).length,
      droppedCandles: (droppedCandles && droppedCandles[timeframe]) || null
    };
  }
  return { entryBlocked, gateBars: CONTINUITY_GATE_BARS, timeframes };
}

// Simulated BUY. The budget covers price + fee, so a fill can never spend
// more cash than available or more than the exposure budget allows.
function executeBuy(state, symbol, { ask, stop, target, requestedQty, maxBudget, nowMs, entryCandleTime }) {
  if (state.positions[symbol]) return { ok: false, reason: "Position already open for " + symbol };
  if (!isFinitePositive(ask)) return { ok: false, reason: "Invalid ask price" };
  const fill = ask * (1 + SLIPPAGE_PCT / 100);
  if (!isFinitePositive(stop) || !isFinitePositive(target) || stop >= fill || target <= fill) {
    return { ok: false, reason: "Stop/target risk guard rejected trade" };
  }
  const budget = Math.min(state.cash, Number.isFinite(maxBudget) ? maxBudget : state.cash);
  if (!(budget > 0)) return { ok: false, reason: "Insufficient paper cash" };
  const qtyByBudget = budget / (fill * (1 + FEE_PCT / 100));
  const qty = isFinitePositive(requestedQty) ? Math.min(requestedQty, qtyByBudget) : qtyByBudget;
  if (!isFinitePositive(qty)) return { ok: false, reason: "Position size is zero" };
  const fee = fill * qty * FEE_PCT / 100;
  const costBasis = fill * qty + fee;
  if (costBasis > state.cash + 1e-9) return { ok: false, reason: "Insufficient paper cash" };
  state.cash = Math.max(0, state.cash - costBasis);
  const entryTime = new Date(nowMs).toISOString();
  state.positions[symbol] = {
    qty, entry: fill, entryTime, entryCandleTime: entryCandleTime || null,
    costBasis, entryFee: fee, stop, target, lastPrice: ask
  };
  const trade = {
    symbol, side: "PAPER_BUY", entryTime, entry: fill, qty, costBasis, fee,
    stop, target, reason: "Simulated only; no exchange order"
  };
  state.trades.push(trade);
  return { ok: true, trade };
}

// Simulated SELL of an existing long position. Selling something we do not
// own is impossible here (long-only spot paper portfolio).
function executeSell(state, symbol, { price, reason, timeMs }) {
  const p = state.positions[symbol];
  if (!p) return { ok: false, reason: "No open paper position for " + symbol };
  if (!isFinitePositive(price)) return { ok: false, reason: "Invalid exit price" };
  const fill = price * (1 - SLIPPAGE_PCT / 100);
  const fee = fill * p.qty * FEE_PCT / 100;
  const proceeds = fill * p.qty - fee;
  const pnl = proceeds - p.costBasis;
  state.cash += proceeds;
  state.realizedPnlTotal += pnl;
  if (state.stats && typeof state.stats === "object") {
    state.stats.closedTrades = (Number.isFinite(state.stats.closedTrades) ? state.stats.closedTrades : 0) + 1;
    if (pnl > 0) {
      state.stats.wins = (Number.isFinite(state.stats.wins) ? state.stats.wins : 0) + 1;
      state.stats.grossWin = (Number.isFinite(state.stats.grossWin) ? state.stats.grossWin : 0) + pnl;
    } else {
      state.stats.grossLoss = (Number.isFinite(state.stats.grossLoss) ? state.stats.grossLoss : 0) + Math.abs(pnl);
    }
  }
  delete state.positions[symbol];
  const trade = {
    symbol, side: "PAPER_SELL", entryTime: p.entryTime,
    exitTime: new Date(timeMs).toISOString(), entry: p.entry, exit: fill,
    qty: p.qty, costBasis: p.costBasis, proceeds, fee, pnl,
    returnPct: p.costBasis > 0 ? pnl / p.costBasis * 100 : 0, reason
  };
  state.trades.push(trade);
  return { ok: true, trade };
}

/*
 * Trade one symbol in one ledger (main or shadow) under one strategy
 * profile. Same gates, fees, slippage and risk limits for every ledger;
 * only the profile and the ledger's own cash/positions differ. Updates
 * the ledger's watermark and signal stats. Returns the raw signal, the
 * effective signal (WAIT when a candle gap blocks entries), the action
 * taken and any trades made.
 */
function tradeSymbol(ledger, symbol, ctx, profile) {
  const { engine, main, higher, market, one, bar, gapBlocked, gapReason, nowMs, prices } = ctx;
  const signal = engine.evaluateSignal(main, higher, market, {
    capital: ledger.cash, riskPct: RISK_PCT, maxExposurePct: MAX_EXPOSURE_PCT,
    feePct: FEE_PCT, slippagePct: SLIPPAGE_PCT, profile
  });
  // A candle gap in the analysis window forces WAIT: indicators computed
  // across missing candles must not open or signal-close a position.
  // Stop/target exits below still run (risk reduction).
  const effectiveSignal = gapBlocked ? "WAIT" : signal.direction;
  const lastSeen = Number(ledger.lastCandleTimeBySymbol[symbol] || 0);
  const newBars = one.filter(x => x.closeTime > lastSeen);
  const events = [], closed = [];
  let action = "NO_ACTION", reason = signal.reason;
  let position = ledger.positions[symbol] || null;

  if (position) {
    position.lastPrice = market.price;
    const entryMs = Date.parse(position.entryTime || "");
    for (const closedBar of newBars) {
      if (closedBar.closeTime <= Number(position.entryCandleTime || 0)) continue;
      // The entry fill happened part-way through one candle; that
      // candle's high/low also covers the pre-entry part, which must
      // not trigger an exit. OHLC cannot separate the two parts, so
      // the entry-containing candle is skipped and the next candle's
      // open/gap handling takes over.
      if (Number.isFinite(entryMs) && Number.isFinite(closedBar.time) &&
          closedBar.time < entryMs && entryMs <= closedBar.closeTime) continue;
      const outcome = resolvePaperExit(closedBar, position.stop, position.target);
      if (!outcome) continue;
      const sold = executeSell(ledger, symbol, {
        price: outcome.price, reason: outcome.reason, timeMs: closedBar.closeTime
      });
      if (sold.ok) {
        closed.push(sold.trade); events.push(sold.trade);
        action = "PAPER_SELL"; reason = sold.trade.reason; position = null;
      }
      break;
    }
    if (position && effectiveSignal === "SELL") {
      const sold = executeSell(ledger, symbol, {
        price: market.bid, reason: "Confirmed bearish signal", timeMs: nowMs
      });
      if (sold.ok) {
        closed.push(sold.trade); events.push(sold.trade);
        action = "PAPER_SELL"; reason = sold.trade.reason; position = null;
      }
    }
    if (position) {
      action = "HOLD";
      if (gapReason) reason = gapReason + "; existing position held, stop/target exits still checked";
    }
  } else if (gapBlocked) {
    action = "BLOCKED"; reason = gapReason;
  } else if (signal.direction === "BUY") {
    if (bar.closeTime <= lastSeen) {
      // Same candle as the previous cycle: never enter twice on one
      // signal if the workflow is re-run manually.
      action = "BLOCKED"; reason = "Signal candle already processed in a previous cycle";
    } else if (Object.keys(ledger.positions).length >= MAX_OPEN_POSITIONS) {
      action = "BLOCKED"; reason = "Maximum " + MAX_OPEN_POSITIONS + " open paper positions";
    } else {
      const exposure = portfolioExposure(ledger, prices);
      const aggregateBudget = exposure.equity * MAX_TOTAL_EXPOSURE_PCT / 100 -
        exposure.exposureValue;
      const perPositionBudget = exposure.equity * MAX_EXPOSURE_PCT / 100;
      const budget = Math.min(ledger.cash, perPositionBudget, aggregateBudget);
      if (!(aggregateBudget > 0)) {
        action = "BLOCKED";
        reason = "Aggregate exposure cap reached: " +
          exposure.exposurePct.toFixed(1) + "% of equity invested (max " +
          MAX_TOTAL_EXPOSURE_PCT + "%)";
      } else {
        const bought = executeBuy(ledger, symbol, {
          ask: market.ask, stop: signal.stop, target: signal.target,
          requestedQty: signal.qty, maxBudget: budget,
          nowMs, entryCandleTime: bar.closeTime
        });
        if (bought.ok) {
          events.push(bought.trade);
          action = "PAPER_BUY";
          reason = "Virtual purchase; estimated fee and slippage applied" +
            (budget === aggregateBudget && aggregateBudget < perPositionBudget
              ? "; size capped by the " + MAX_TOTAL_EXPOSURE_PCT +
                "% aggregate exposure limit" : "");
        } else {
          action = "BLOCKED"; reason = bought.reason;
        }
      }
    }
  }

  ledger.lastCandleTimeBySymbol[symbol] =
    Math.max(lastSeen, ...one.map(x => x.closeTime).filter(Number.isFinite));
  ledger.stats.signals[effectiveSignal] = (ledger.stats.signals[effectiveSignal] || 0) + 1;
  return { signal, effectiveSignal, action, reason, events, closed, newBars };
}

// Per-shadow-portfolio summary for the report and monitor page: equity,
// realized/unrealized P/L, closed-trade count, win rate and profit
// factor, all from the ledger's cumulative counters (truncation-proof).
// profitFactor is null when there are no losing trades yet (division by
// zero would be a fake infinite score).
function summarizeShadowPortfolio(def, ledger, prices, cycle) {
  const equity = equityOf(ledger, prices);
  const unrealizedPnl = Object.entries(ledger.positions).reduce((sum, [symbol, p]) => {
    const mark = isFinitePositive(prices[symbol]) ? prices[symbol]
      : isFinitePositive(p.lastPrice) ? p.lastPrice : p.entry;
    return sum + p.qty * mark - p.costBasis;
  }, 0);
  const closedTrades = ledger.stats.closedTrades || 0;
  const wins = ledger.stats.wins || 0;
  const grossWin = ledger.stats.grossWin || 0;
  const grossLoss = ledger.stats.grossLoss || 0;
  return {
    id: def.id, name: def.name, description: def.description, profile: def.profile,
    startedAt: ledger.startedAt, initialCash: ledger.initialCash,
    cash: ledger.cash, equity,
    totalReturnPct: ledger.initialCash > 0
      ? (equity - ledger.initialCash) / ledger.initialCash * 100 : 0,
    realizedPnl: ledger.realizedPnlTotal, unrealizedPnl,
    peakEquity: ledger.peakEquity,
    drawdownPct: ledger.peakEquity > 0
      ? Math.max(0, (ledger.peakEquity - equity) / ledger.peakEquity * 100) : 0,
    openPositions: Object.keys(ledger.positions).length,
    positions: ledger.positions,
    closedTrades, wins, losses: closedTrades - wins,
    winRatePct: closedTrades > 0 ? wins / closedTrades * 100 : null,
    grossWin, grossLoss,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    signals: cycle ? cycle.signals : [],
    newTrades: cycle ? cycle.events : [],
    closedTradesThisCycle: cycle ? cycle.closed : []
  };
}

/*
 * One paper cycle over injected market data. `fetchSymbolData(symbol)`
 * must resolve to { one, four, day, market } with enriched closed bars
 * and market = { price, bid, ask, closeTime, change }.
 * Works on a clone: if every symbol fails, it throws and the caller's
 * state is untouched, so a data outage cannot advance watermarks or
 * fabricate trades.
 */
async function runCycle({ state: rawState, symbols = SYMBOLS, fetchSymbolData, nowMs = Date.now(), engine = Engine }) {
  const state = normalizeState(rawState, nowMs);
  const rows = [], errors = [], events = [], closed = [], prices = {};
  const shadowCycle = Object.fromEntries(SHADOW_PORTFOLIOS.map(def =>
    [def.id, { signals: [], events: [], closed: [] }]));

  for (const symbol of symbols) {
    try {
      const { one, four, day, market, droppedCandles } = await fetchSymbolData(symbol);
      if (!Array.isArray(one) || !Array.isArray(four) || !Array.isArray(day) ||
          one.length < 220 || four.length < 220 || day.length < 220) {
        throw new Error("Not enough closed candles");
      }
      if (!market || !isFinitePositive(market.price) ||
          !isFinitePositive(market.bid) || !isFinitePositive(market.ask) ||
          market.ask < market.bid) {
        throw new Error("Invalid market quote");
      }
      const main = engine.analyzeSeries(one);
      const bar = main.bar;
      if (!Number.isFinite(bar.closeTime) || bar.closeTime >= nowMs ||
          nowMs - bar.closeTime > MAX_CANDLE_AGE_MS) {
        throw new Error("Latest closed 1h candle is stale or from the future");
      }
      const higher = [engine.analyzeSeries(four), engine.analyzeSeries(day)];
      prices[symbol] = market.price;
      const dataQuality = dataQualityFor(engine,
        { "1h": one, "4h": four, "1d": day }, droppedCandles);
      const gapBlocked = dataQuality.entryBlocked;
      const gapReason = gapBlocked
        ? "Candle gap in the trailing " + CONTINUITY_GATE_BARS +
          "-bar analysis window; signal forced to WAIT and no new entry (fail closed)"
        : null;
      const ctx = { engine, main, higher, market, one, bar, gapBlocked, gapReason, nowMs, prices };
      // Main paper portfolio first; shadow portfolios then trade the same
      // symbol on their own ledgers. Shadows never touch the main cash.
      const mainResult = tradeSymbol(state, symbol, ctx, STRATEGY_PROFILE);
      const signal = mainResult.signal;
      const effectiveSignal = mainResult.effectiveSignal;
      const newBars = mainResult.newBars;
      const action = mainResult.action, reason = mainResult.reason;
      events.push(...mainResult.events);
      closed.push(...mainResult.closed);
      let strictShadowSignal = "WAIT";
      for (const def of SHADOW_PORTFOLIOS) {
        const result = tradeSymbol(state.shadowPortfolios[def.id], symbol, ctx, def.profile);
        if (def.id === "strict") strictShadowSignal = result.effectiveSignal;
        shadowCycle[def.id].signals.push({
          symbol, signal: result.effectiveSignal, action: result.action, reason: result.reason
        });
        shadowCycle[def.id].events.push(...result.events);
        shadowCycle[def.id].closed.push(...result.closed);
      }
      rows.push({
        symbol, price: market.price, change24hPct: market.change,
        spreadPct: signal.spreadPct, timeframe: "1h", confirmations: ["4h", "1d"],
        lastClosedCandleAt: new Date(bar.closeTime).toISOString(),
        newClosedCandles: newBars.length, signal: effectiveSignal,
        rawSignal: signal.direction,
        strictShadowSignal,
        dataQuality,
        trendBias: signal.trendBias, higherBias: signal.higherBias,
        blockedBy: signal.blockingReasons,
        supportDistanceAtr: Number.isFinite(signal.supportDistanceAtr)
          ? Number(signal.supportDistanceAtr.toFixed(3)) : null,
        resistanceDistanceAtr: Number.isFinite(signal.resistanceDistanceAtr)
          ? Number(signal.resistanceDistanceAtr.toFixed(3)) : null,
        passed: signal.passed, total: signal.total,
        failedGateCount: signal.failedGateCount,
        nearMiss: gapBlocked ? false : signal.nearMiss === true,
        nearMissDirection: gapBlocked ? null : (signal.nearMissDirection || null),
        blockingCheckNames: signal.blockingCheckNames || [],
        indicators: {
          rsi: bar.rsi, adx: bar.adx, atr: bar.atr, atrPct: bar.atrPct,
          ema9: bar.ema9, ema21: bar.ema21, ema50: bar.ema50, ema200: bar.ema200,
          macdHist: bar.macdHist, volumeRatio: bar.volumeRatio
        },
        action, reason, position: state.positions[symbol] || null
      });
    } catch (error) {
      errors.push({ symbol, error: String((error && error.message) || error), at: new Date(nowMs).toISOString() });
      state.stats.errors += 1;
    }
  }

  if (!rows.length) throw new Error("No symbol data was collected; state was not advanced");

  const equity = equityOf(state, prices);
  const exposure = portfolioExposure(state, prices);
  state.peakEquity = Math.max(state.peakEquity, equity);
  const drawdownPct = state.peakEquity > 0
    ? Math.max(0, (state.peakEquity - equity) / state.peakEquity * 100) : 0;
  // Shadow portfolios: mark peak equity, count the cycle, then summarize
  // for the report. Their ledgers are independent of the main portfolio.
  const shadowSummaries = SHADOW_PORTFOLIOS.map(def => {
    const ledger = state.shadowPortfolios[def.id];
    ledger.peakEquity = Math.max(ledger.peakEquity, equityOf(ledger, prices));
    ledger.stats.cycles += 1;
    ledger.trades = ledger.trades.slice(-2000);
    return summarizeShadowPortfolio(def, ledger, prices, shadowCycle[def.id]);
  });
  const report = {
    schema: 1, mode: "paper", strategyProfile: STRATEGY_PROFILE,
    cycleStartedAt: new Date(nowMs).toISOString(),
    cycleHours: 2, source: "Binance public Spot API", symbols: rows, errors,
    nearMissSummary: summarizeNearMisses(rows),
    // Entries and exits in event order, as the README documents.
    newTrades: events, closedTrades: closed,
    shadowPortfolios: shadowSummaries,
    portfolio: {
      initialCash: state.initialCash, cash: state.cash, equity,
      realizedPnl: state.realizedPnlTotal, drawdownPct,
      peakEquity: state.peakEquity,
      totalExposureValue: exposure.exposureValue,
      totalExposurePct: exposure.exposurePct,
      maxTotalExposurePct: MAX_TOTAL_EXPOSURE_PCT,
      maxExposurePerPositionPct: MAX_EXPOSURE_PCT,
      openPositions: Object.keys(state.positions).length, positions: state.positions
    },
    notes: [
      "Simulated paper trades only; no real exchange orders.",
      "One decision per two-hour scheduled run, using 1h candles and 4h/1d confirmations.",
      "Stops and targets are checked against every newly closed hourly candle since the previous successful cycle, except the candle that contains the entry fill (its high/low partly predates the entry); if stop and target touch in the same candle, stop is assumed first. Intracandle fills remain approximate.",
      "Near-miss means WAIT with a directional trend bias and at most two failed checklist gates. It is analysis only and never relaxes a gate.",
      "A candle gap inside the trailing " + CONTINUITY_GATE_BARS + "-bar window of any timeframe forces WAIT and blocks new entries for that symbol (fail closed); stop/target exits still run.",
      "Aggregate exposure is capped at " + MAX_TOTAL_EXPOSURE_PCT + "% of equity (" + MAX_OPEN_POSITIONS + " x " + MAX_EXPOSURE_PCT + "%). Drawdown is reported but has no kill-switch: no drawdown limit exists in the current settings to derive one from.",
      "Shadow portfolios (" + SHADOW_PORTFOLIOS.map(d => d.id).join(", ") + ") trade assumed positions side by side on separate virtual 1000 USDT ledgers with the same prices, fees, slippage and risk limits, to learn which profile works on forward data. They never touch the main paper cash, and no profile is promoted without measured forward results (about 20 closed shadow trades). In the 2026-12-31 backtests every variant lost money; shadow results are evidence, not a profitability claim.",
      "Experiment profile experiment-either-confirmation: higher-timeframe confirmation from either 4h or 1d (strict required both); all other gates and risk limits unchanged. Chosen 2026-12-31 from backtests where every variant lost money; this collects forward data, it is not a profitability claim. strictShadowSignal records what the strict profile would have done."
    ]
  };
  state.cycles.push({
    at: report.cycleStartedAt, errors: errors.length,
    signals: rows.reduce((o, r) => (o[r.signal] = (o[r.signal] || 0) + 1, o), {}),
    nearMisses: rows.filter(r => r.nearMiss).length,
    equity, realizedPnl: state.realizedPnlTotal, closedTrades: closed.length,
    shadowEquity: Object.fromEntries(shadowSummaries.map(x => [x.id, x.equity])),
    shadowClosedTrades: Object.fromEntries(shadowSummaries.map(x => [x.id, x.closedTrades]))
  });
  state.cycles = state.cycles.slice(-500);
  state.trades = state.trades.slice(-2000);
  state.stats.cycles += 1;
  state.lastCycleAt = report.cycleStartedAt;
  return { state, report };
}

// --- Live data fetching (public endpoints only, no keys) -----------------

async function fetchJson(urlPath) {
  const hosts = ["https://data-api.binance.vision", "https://api1.binance.com",
    "https://api2.binance.com", "https://api3.binance.com", "https://api.binance.com"];
  let last;
  for (const host of hosts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(host + urlPath, { signal: controller.signal });
      clearTimeout(timer);
      if (response.status === 418 || response.status === 429) {
        throw new Error("Binance rate limit HTTP " + response.status + " from " + host + urlPath);
      }
      if (!response.ok) throw new Error("HTTP " + response.status + " from " + host + urlPath);
      return await response.json();
    } catch (error) {
      clearTimeout(timer);
      last = error;
      if (/rate limit/.test(String(error.message))) throw error;
    }
  }
  throw last || new Error("Data unavailable");
}

async function fetchSymbolData(symbol) {
  const bars = async (interval) => {
    const parsed = Engine.parseKlinesWithDiagnostics(
      await fetchJson("/api/v3/klines?symbol=" + symbol + "&interval=" + interval +
        "&limit=" + HISTORY_LIMIT),
      Date.now());
    if (parsed.dropped.invalid > 0 || parsed.dropped.duplicate > 0) {
      console.warn(symbol + " " + interval + ": dropped " + parsed.dropped.invalid +
        " invalid and " + parsed.dropped.duplicate + " duplicate candles of " +
        parsed.received + " received; continuity gate decides tradability.");
    }
    return { bars: Engine.enrich(parsed.bars), dropped: parsed.dropped };
  };
  const [one, four, day, ticker, book] = await Promise.all([
    bars("1h"), bars("4h"), bars("1d"),
    fetchJson("/api/v3/ticker/24hr?symbol=" + symbol),
    fetchJson("/api/v3/ticker/bookTicker?symbol=" + symbol)
  ]);
  return {
    one: one.bars, four: four.bars, day: day.bars,
    droppedCandles: { "1h": one.dropped, "4h": four.dropped, "1d": day.dropped },
    market: {
      price: Number(ticker.lastPrice), closeTime: Number(ticker.closeTime),
      change: Number(ticker.priceChangePercent),
      bid: Number(book.bidPrice), ask: Number(book.askPrice)
    }
  };
}

function writeFileAtomic(filePath, content) {
  const temporary = filePath + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, filePath);
}

function renderMarkdown(report, state) {
  const lines = [
    "# Paper-trading cycle — " + report.cycleStartedAt, "",
    "**Mode:** paper only. No exchange orders are submitted.",
    "**Strategy profile:** " + (report.strategyProfile ? report.strategyProfile.name : "strict") +
      " (strict profile shadow-evaluated per symbol)", "",
    "## Portfolio", "",
    "- Virtual cash: " + state.cash.toFixed(2) + " USDT",
    "- Estimated equity: " + report.portfolio.equity.toFixed(2) + " USDT",
    "- Realized P/L: " + report.portfolio.realizedPnl.toFixed(2) + " USDT",
    "- Drawdown from peak equity: " + Number(report.portfolio.drawdownPct || 0).toFixed(2) +
      " % (reported only; no kill-switch limit is configured)",
    "- Total exposure: " + Number(report.portfolio.totalExposurePct || 0).toFixed(1) +
      " % of equity (aggregate cap " + report.portfolio.maxTotalExposurePct + " %)",
    "- Open positions: " + report.portfolio.openPositions,
    "- Collection errors: " + report.errors.length, "",
    "## Signals", "",
    "| Pair | Price | 24h % | Signal | Gates passed | Near-miss | Action | RSI | ADX | Spread % |",
    "|---|---:|---:|---|---:|---|---|---:|---:|---:|"
  ];
  for (const r of report.symbols) {
    lines.push("| " + r.symbol + " | " + r.price + " | " + r.change24hPct + " | " +
      r.signal + " | " + r.passed + "/" + r.total + " | " +
      (r.nearMiss ? "yes (" + r.nearMissDirection + ")" : "no") + " | " + r.action +
      " | " + Number(r.indicators.rsi).toFixed(1) +
      " | " + Number(r.indicators.adx).toFixed(1) + " | " +
      Number(r.spreadPct).toFixed(3) + " |");
  }
  const nearMiss = report.nearMissSummary || { nearMissCount: 0, nearMissSymbols: [], mostCommonBlockingConditions: [] };
  lines.push("", "## Near-miss analysis (analysis only, gates unchanged)", "");
  lines.push("- Near-misses this cycle: " + nearMiss.nearMissCount +
    (nearMiss.nearMissSymbols.length ? " (" + nearMiss.nearMissSymbols.join(", ") + ")" : ""));
  lines.push("- Most common blocking conditions among WAIT symbols:");
  lines.push(...(nearMiss.mostCommonBlockingConditions.length
    ? nearMiss.mostCommonBlockingConditions.map(c =>
        "  - " + c.name + ": " + c.count + " (" + c.symbols.join(", ") + ")")
    : ["  - None"]));
  const gapRows = report.symbols.filter(r => r.dataQuality && r.dataQuality.entryBlocked);
  if (gapRows.length) {
    lines.push("", "## Data gaps (fail closed)", "");
    for (const r of gapRows) {
      for (const [timeframe, q] of Object.entries(r.dataQuality.timeframes)) {
        for (const gap of q.gaps) {
          lines.push("- " + r.symbol + " " + timeframe + ": " + gap.type + ", " +
            gap.missingCandles + " missing candle(s) before " +
            new Date(gap.toTime).toISOString() + "; new entries blocked");
        }
      }
    }
  }
  const shadows = Array.isArray(report.shadowPortfolios) ? report.shadowPortfolios : [];
  if (shadows.length) {
    lines.push("", "## Shadow portfolios (assumed trades, separate virtual ledgers)", "");
    lines.push("Each profile trades on its own virtual 1000 USDT with the same prices, fees, " +
      "slippage and risk limits. The main paper cash is untouched. Compare equity, closed " +
      "trades, win rate and profit factor; promote nothing without measured forward data.", "");
    lines.push("| Portfolio | Equity | Return % | Realized P/L | Unrealized P/L | Open | Closed | Win % | Profit factor | New trades |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const x of shadows) {
      lines.push("| " + x.id + " | " + x.equity.toFixed(2) + " | " +
        x.totalReturnPct.toFixed(2) + " | " + x.realizedPnl.toFixed(2) + " | " +
        x.unrealizedPnl.toFixed(2) + " | " + x.openPositions + " | " + x.closedTrades +
        " | " + (x.winRatePct == null ? "—" : x.winRatePct.toFixed(1)) +
        " | " + (x.profitFactor == null ? "—" : x.profitFactor.toFixed(2)) +
        " | " + x.newTrades.length + " |");
    }
    for (const x of shadows) {
      for (const t of x.newTrades) {
        lines.push("- Shadow " + x.id + ": " + t.symbol + " " + t.side +
          (Number.isFinite(t.pnl) ? ", P/L " + t.pnl.toFixed(2) + " USDT" : "") +
          " (" + t.reason + ")");
      }
    }
  }
  lines.push("", "## Errors", "");
  lines.push(...(report.errors.length
    ? report.errors.map(e => "- " + e.symbol + ": " + e.error) : ["- None"]));
  lines.push("", "## Review", "");
  lines.push(...(report.newTrades.length
    ? report.newTrades.map(t => "- " + t.symbol + " " + t.side + ": " + t.reason +
        (Number.isFinite(t.pnl) ? ", P/L " + t.pnl.toFixed(2) + " USDT" : ""))
    : ["- No paper trade this cycle."]));
  lines.push("", "Review false signals, fees, drawdown, missed candles and source errors. Historical outcomes do not guarantee future results.");
  return lines.join("\n") + "\n";
}

async function main() {
  const root = path.resolve(__dirname, "..");
  const dataDir = process.env.PAPER_DATA_DIR
    ? path.resolve(process.env.PAPER_DATA_DIR) : path.join(root, "data");
  const reportsDir = path.join(dataDir, "reports");
  const statePath = path.join(dataDir, "paper-state.json");
  fs.mkdirSync(reportsDir, { recursive: true });
  const initial = fs.existsSync(statePath)
    ? JSON.parse(fs.readFileSync(statePath, "utf8")) : blankState();
  const { state, report } = await runCycle({ state: initial, fetchSymbolData });
  const stamp = report.cycleStartedAt.replace(/[:.]/g, "-");
  const json = JSON.stringify(report, null, 2) + "\n";
  writeFileAtomic(path.join(reportsDir, stamp + ".json"), json);
  writeFileAtomic(path.join(reportsDir, stamp + ".md"), renderMarkdown(report, state));
  writeFileAtomic(path.join(dataDir, "latest-report.json"), json);
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
  console.log(JSON.stringify({
    report: stamp, symbols: report.symbols.length, errors: report.errors.length,
    newTrades: report.newTrades.length, closedTrades: report.closedTrades.length,
    cash: state.cash, equity: report.portfolio.equity,
    realizedPnl: report.portfolio.realizedPnl,
    openPositions: report.portfolio.openPositions,
    shadowPortfolios: (report.shadowPortfolios || []).map(x => ({
      id: x.id, equity: +x.equity.toFixed(2), realizedPnl: +x.realizedPnl.toFixed(2),
      openPositions: x.openPositions, closedTrades: x.closedTrades,
      winRatePct: x.winRatePct == null ? null : +x.winRatePct.toFixed(1),
      profitFactor: x.profitFactor == null ? null : +x.profitFactor.toFixed(2),
      newTrades: x.newTrades.length,
      signals: x.signals.map(r => r.symbol + ":" + r.signal + "/" + r.action)
    }))
  }, null, 2));
}

if (require.main === module) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = {
  SYMBOLS, STRATEGY_PROFILE, SHADOW_PORTFOLIOS, FEE_PCT, SLIPPAGE_PCT, MAX_OPEN_POSITIONS, MAX_EXPOSURE_PCT,
  MAX_TOTAL_EXPOSURE_PCT, HISTORY_LIMIT, CONTINUITY_GATE_BARS,
  blankState, blankLedger, normalizeState, normalizeLedger, equityOf, portfolioExposure, summarizeNearMisses,
  tradeSymbol, summarizeShadowPortfolio,
  dataQualityFor, executeBuy, executeSell, runCycle, renderMarkdown
};
