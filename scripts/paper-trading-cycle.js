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
    typeof Engine.enrich !== "function") {
  throw new Error("Canonical trading engine unavailable; refusing to run paper cycle.");
}

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];
const FEE_PCT = 0.10;        // estimated fee per side
const SLIPPAGE_PCT = 0.05;   // estimated slippage per side
const RISK_PCT = 0.5;        // risk budget per entry, % of cash
const MAX_EXPOSURE_PCT = 20; // max share of equity in one position
const MAX_OPEN_POSITIONS = 3;
const INITIAL_CASH = 1000;
// A 1h candle older than this means the feed is stale: record an error and
// do not trade or advance the symbol's watermark.
const MAX_CANDLE_AGE_MS = 2.25 * 60 * 60 * 1000;

function blankState() {
  return {
    schema: 1, mode: "paper", cash: INITIAL_CASH, initialCash: INITIAL_CASH,
    positions: {}, trades: [], cycles: [], lastCycleAt: null,
    lastCandleTimeBySymbol: {}, realizedPnlTotal: 0, peakEquity: INITIAL_CASH,
    stats: { cycles: 0, signals: { BUY: 0, SELL: 0, WAIT: 0 }, errors: 0 }
  };
}

function isFinitePositive(v) { return Number.isFinite(v) && v > 0; }

// Validate persisted state and fill in fields added by newer versions.
// Anything corrupt fails closed: we refuse to trade rather than guessing
// at balances or positions.
function normalizeState(raw) {
  if (!raw || typeof raw !== "object") throw new Error("Paper state is missing; refusing to trade.");
  if (raw.mode !== "paper" || raw.schema !== 1) {
    throw new Error("Unsafe paper state mode/schema; aborting.");
  }
  if (!Number.isFinite(raw.cash) || raw.cash < 0) {
    throw new Error("Paper state cash is invalid; refusing to trade.");
  }
  const state = structuredClone(raw);
  state.initialCash = isFinitePositive(state.initialCash) ? state.initialCash : INITIAL_CASH;
  if (!state.positions || typeof state.positions !== "object" || Array.isArray(state.positions)) {
    throw new Error("Paper state positions are invalid; refusing to trade.");
  }
  for (const [symbol, p] of Object.entries(state.positions)) {
    if (!p || !isFinitePositive(p.qty) || !isFinitePositive(p.entry) ||
        !isFinitePositive(p.costBasis) || !isFinitePositive(p.stop) ||
        !isFinitePositive(p.target) || p.target <= p.stop) {
      throw new Error("Paper position for " + symbol + " is invalid; refusing to trade.");
    }
  }
  if (state.trades === undefined) state.trades = [];
  if (state.cycles === undefined) state.cycles = [];
  if (!Array.isArray(state.trades) || !Array.isArray(state.cycles)) {
    throw new Error("Paper state history is invalid; refusing to trade.");
  }
  if (!state.lastCandleTimeBySymbol || typeof state.lastCandleTimeBySymbol !== "object") {
    state.lastCandleTimeBySymbol = {};
  }
  if (!state.stats || typeof state.stats !== "object") {
    state.stats = { cycles: 0, signals: { BUY: 0, SELL: 0, WAIT: 0 }, errors: 0 };
  }
  state.stats.cycles = Number.isFinite(state.stats.cycles) ? state.stats.cycles : 0;
  state.stats.errors = Number.isFinite(state.stats.errors) ? state.stats.errors : 0;
  if (!state.stats.signals || typeof state.stats.signals !== "object") state.stats.signals = {};
  // Realized P/L must survive history truncation, so keep a cumulative
  // total. Older states derive it once from the recorded closed trades.
  if (!Number.isFinite(state.realizedPnlTotal)) {
    state.realizedPnlTotal = state.trades
      .filter(t => t && Number.isFinite(t.pnl))
      .reduce((sum, t) => sum + t.pnl, 0);
  }
  if (!isFinitePositive(state.peakEquity)) state.peakEquity = Math.max(state.initialCash, state.cash);
  return state;
}

function equityOf(state, prices = {}) {
  return state.cash + Object.entries(state.positions).reduce((sum, [symbol, p]) => {
    const mark = isFinitePositive(prices[symbol]) ? prices[symbol]
      : isFinitePositive(p.lastPrice) ? p.lastPrice : p.entry;
    return sum + p.qty * mark;
  }, 0);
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
 * One paper cycle over injected market data. `fetchSymbolData(symbol)`
 * must resolve to { one, four, day, market } with enriched closed bars
 * and market = { price, bid, ask, closeTime, change }.
 * Works on a clone: if every symbol fails, it throws and the caller's
 * state is untouched, so a data outage cannot advance watermarks or
 * fabricate trades.
 */
async function runCycle({ state: rawState, symbols = SYMBOLS, fetchSymbolData, nowMs = Date.now(), engine = Engine }) {
  const state = normalizeState(rawState);
  const rows = [], errors = [], events = [], closed = [], prices = {};

  for (const symbol of symbols) {
    try {
      const { one, four, day, market } = await fetchSymbolData(symbol);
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
      const signal = engine.evaluateSignal(main, higher, market, {
        capital: state.cash, riskPct: RISK_PCT, maxExposurePct: MAX_EXPOSURE_PCT,
        feePct: FEE_PCT, slippagePct: SLIPPAGE_PCT
      });
      prices[symbol] = market.price;
      const lastSeen = Number(state.lastCandleTimeBySymbol[symbol] || 0);
      const newBars = one.filter(x => x.closeTime > lastSeen);
      let action = "NO_ACTION", reason = signal.reason;
      let position = state.positions[symbol] || null;

      if (position) {
        position.lastPrice = market.price;
        for (const closedBar of newBars) {
          if (closedBar.closeTime <= Number(position.entryCandleTime || 0)) continue;
          const outcome = resolvePaperExit(closedBar, position.stop, position.target);
          if (!outcome) continue;
          const sold = executeSell(state, symbol, {
            price: outcome.price, reason: outcome.reason, timeMs: closedBar.closeTime
          });
          if (sold.ok) {
            closed.push(sold.trade); events.push(sold.trade);
            action = "PAPER_SELL"; reason = sold.trade.reason; position = null;
          }
          break;
        }
        if (position && signal.direction === "SELL") {
          const sold = executeSell(state, symbol, {
            price: market.bid, reason: "Confirmed bearish signal", timeMs: nowMs
          });
          if (sold.ok) {
            closed.push(sold.trade); events.push(sold.trade);
            action = "PAPER_SELL"; reason = sold.trade.reason; position = null;
          }
        }
        if (position) action = "HOLD";
      } else if (signal.direction === "BUY") {
        if (bar.closeTime <= lastSeen) {
          // Same candle as the previous cycle: never enter twice on one
          // signal if the workflow is re-run manually.
          action = "BLOCKED"; reason = "Signal candle already processed in a previous cycle";
        } else if (Object.keys(state.positions).length >= MAX_OPEN_POSITIONS) {
          action = "BLOCKED"; reason = "Maximum " + MAX_OPEN_POSITIONS + " open paper positions";
        } else {
          const budget = Math.min(state.cash, equityOf(state, prices) * MAX_EXPOSURE_PCT / 100);
          const bought = executeBuy(state, symbol, {
            ask: market.ask, stop: signal.stop, target: signal.target,
            requestedQty: signal.qty, maxBudget: budget,
            nowMs, entryCandleTime: bar.closeTime
          });
          if (bought.ok) {
            events.push(bought.trade);
            action = "PAPER_BUY";
            reason = "Virtual purchase; estimated fee and slippage applied";
          } else {
            action = "BLOCKED"; reason = bought.reason;
          }
        }
      }

      state.lastCandleTimeBySymbol[symbol] =
        Math.max(lastSeen, ...one.map(x => x.closeTime).filter(Number.isFinite));
      state.stats.signals[signal.direction] = (state.stats.signals[signal.direction] || 0) + 1;
      rows.push({
        symbol, price: market.price, change24hPct: market.change,
        spreadPct: signal.spreadPct, timeframe: "1h", confirmations: ["4h", "1d"],
        lastClosedCandleAt: new Date(bar.closeTime).toISOString(),
        newClosedCandles: newBars.length, signal: signal.direction,
        trendBias: signal.trendBias, higherBias: signal.higherBias,
        blockedBy: signal.blockingReasons,
        supportDistanceAtr: Number.isFinite(signal.supportDistanceAtr)
          ? Number(signal.supportDistanceAtr.toFixed(3)) : null,
        resistanceDistanceAtr: Number.isFinite(signal.resistanceDistanceAtr)
          ? Number(signal.resistanceDistanceAtr.toFixed(3)) : null,
        passed: signal.passed, total: signal.total,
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
  state.peakEquity = Math.max(state.peakEquity, equity);
  const drawdownPct = state.peakEquity > 0
    ? Math.max(0, (state.peakEquity - equity) / state.peakEquity * 100) : 0;
  const report = {
    schema: 1, mode: "paper", cycleStartedAt: new Date(nowMs).toISOString(),
    cycleHours: 2, source: "Binance public Spot API", symbols: rows, errors,
    // Entries and exits in event order, as the README documents.
    newTrades: events, closedTrades: closed,
    portfolio: {
      initialCash: state.initialCash, cash: state.cash, equity,
      realizedPnl: state.realizedPnlTotal, drawdownPct,
      openPositions: Object.keys(state.positions).length, positions: state.positions
    },
    notes: [
      "Simulated paper trades only; no real exchange orders.",
      "One decision per two-hour scheduled run, using 1h candles and 4h/1d confirmations.",
      "Stops and targets are checked against every newly closed hourly candle since the previous successful cycle; if stop and target touch in the same candle, stop is assumed first. Intracandle fills remain approximate.",
      "No automatic parameter tuning; strategy changes require out-of-sample validation."
    ]
  };
  state.cycles.push({
    at: report.cycleStartedAt, errors: errors.length,
    signals: rows.reduce((o, r) => (o[r.signal] = (o[r.signal] || 0) + 1, o), {}),
    equity, realizedPnl: state.realizedPnlTotal, closedTrades: closed.length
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
  const bars = async (interval, limit) => Engine.enrich(
    Engine.parseKlines(
      await fetchJson("/api/v3/klines?symbol=" + symbol + "&interval=" + interval + "&limit=" + limit),
      Date.now()));
  const [one, four, day, ticker, book] = await Promise.all([
    bars("1h", 500), bars("4h", 300), bars("1d", 300),
    fetchJson("/api/v3/ticker/24hr?symbol=" + symbol),
    fetchJson("/api/v3/ticker/bookTicker?symbol=" + symbol)
  ]);
  return {
    one, four, day,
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
    "**Mode:** paper only. No exchange orders are submitted.", "",
    "## Portfolio", "",
    "- Virtual cash: " + state.cash.toFixed(2) + " USDT",
    "- Estimated equity: " + report.portfolio.equity.toFixed(2) + " USDT",
    "- Realized P/L: " + report.portfolio.realizedPnl.toFixed(2) + " USDT",
    "- Open positions: " + report.portfolio.openPositions,
    "- Collection errors: " + report.errors.length, "",
    "## Signals", "",
    "| Pair | Price | 24h % | Signal | Action | RSI | ADX | Spread % |",
    "|---|---:|---:|---|---|---:|---:|---:|"
  ];
  for (const r of report.symbols) {
    lines.push("| " + r.symbol + " | " + r.price + " | " + r.change24hPct + " | " +
      r.signal + " | " + r.action + " | " + Number(r.indicators.rsi).toFixed(1) +
      " | " + Number(r.indicators.adx).toFixed(1) + " | " +
      Number(r.spreadPct).toFixed(3) + " |");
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
    openPositions: report.portfolio.openPositions
  }, null, 2));
}

if (require.main === module) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = {
  SYMBOLS, FEE_PCT, SLIPPAGE_PCT, MAX_OPEN_POSITIONS,
  blankState, normalizeState, equityOf, executeBuy, executeSell, runCycle
};
