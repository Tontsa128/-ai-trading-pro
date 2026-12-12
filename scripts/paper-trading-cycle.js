"use strict";

global.window = global;
require("../public/trading-engine.js");
const E = global.TradingEngine;
const fs = require("node:fs");
const path = require("node:path");

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];
const FEE_PCT = 0.10;
const SLIPPAGE_PCT = 0.05;
const MAX_OPEN_POSITIONS = 3;
const MAX_EXPOSURE_PCT = 20;
const FRESH_QUOTE_MS = 30000;
const MAX_CANDLE_AGE_MS = 2 * 60 * 60 * 1000;
const ROOT = path.resolve(__dirname, "..");
const argIndex = process.argv.indexOf("--data-dir");
const DATA_DIR = argIndex >= 0 ? path.resolve(process.argv[argIndex + 1]) : path.join(ROOT, "data");
const REPORTS_DIR = path.join(DATA_DIR, "reports");
const STATE_PATH = path.join(DATA_DIR, "paper-state.json");
const cycleAt = Date.now();
const HOSTS = [
  "https://data-api.binance.vision",
  "https://api1.binance.com",
  "https://api2.binance.com",
  "https://api3.binance.com",
  "https://api.binance.com"
];

if (!E || typeof E.evaluateSignal !== "function" || typeof E.resolveLongExit !== "function" ||
    typeof E.analyzeSeries !== "function" || typeof E.parseKlines !== "function") {
  throw new Error("Canonical TradingEngine unavailable; paper cycle refused.");
}

function readState() {
  if (!fs.existsSync(STATE_PATH)) throw new Error("Persistent paper state missing; refusing to create a fresh portfolio.");
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  if (state.schema !== 1 || state.mode !== "paper" || !Number.isFinite(state.cash) ||
      !state.positions || !Array.isArray(state.trades) || !Array.isArray(state.cycles)) {
    throw new Error("Unsafe or invalid paper state; cycle aborted.");
  }
  state.lastCandleTimeBySymbol ||= {};
  state.stats ||= { cycles: 0, errors: 0, signals: { BUY: 0, SELL: 0, WAIT: 0 } };
  state.stats.signals ||= { BUY: 0, SELL: 0, WAIT: 0 };
  state.equityCurve ||= [];
  return state;
}

async function getJson(urlPath) {
  let lastError;
  for (const host of HOSTS) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(host + urlPath, { signal: controller.signal,
        headers: { "User-Agent": "RahasampoRadar-Paper/2.0" } });
      clearTimeout(timeout);
      if (response.status === 418 || response.status === 429) throw new Error("Binance rate limit HTTP " + response.status);
      if (!response.ok) throw new Error("HTTP " + response.status + " from " + host);
      return await response.json();
    } catch (error) {
      clearTimeout(timeout);
      lastError = error;
      if (/rate limit/.test(String(error.message))) throw error;
    }
  }
  throw lastError || new Error("Binance public Spot API unavailable");
}

async function getBars(symbol, interval, limit) {
  const raw = await getJson("/api/v3/klines?symbol=" + symbol + "&interval=" + interval + "&limit=" + limit);
  return E.enrich(E.parseKlines(raw, Date.now()));
}

async function getMarket(symbol) {
  const [ticker, book] = await Promise.all([
    getJson("/api/v3/ticker/24hr?symbol=" + symbol),
    getJson("/api/v3/ticker/bookTicker?symbol=" + symbol)
  ]);
  const market = {
    price: Number(ticker.lastPrice), closeTime: Number(ticker.closeTime),
    change24hPct: Number(ticker.priceChangePercent),
    bid: Number(book.bidPrice), ask: Number(book.askPrice)
  };
  if (![market.price, market.closeTime, market.bid, market.ask, market.change24hPct].every(Number.isFinite) ||
      market.price <= 0 || market.bid <= 0 || market.ask < market.bid ||
      market.closeTime > Date.now() + 5000) {
    throw new Error("Invalid Binance ticker or bid/ask quote.");
  }
  market.quoteAgeMs = Math.max(0, Date.now() - market.closeTime);
  market.fresh = market.quoteAgeMs <= FRESH_QUOTE_MS;
  return market;
}

function effectiveDirection(direction, quoteFresh, candleFresh) {
  return quoteFresh && candleFresh && ["BUY", "SELL", "WAIT"].includes(direction) ? direction : "WAIT";
}

function grossEquity(state, prices) {
  return state.cash + Object.entries(state.positions).reduce((sum, [symbol, position]) =>
    sum + position.qty * (prices[symbol] || position.lastPrice || position.entry), 0);
}

function portfolioMark(state, prices) {
  const gross = grossEquity(state, prices);
  const exitCosts = Object.entries(state.positions).reduce((sum, [symbol, position]) => {
    const mark = prices[symbol] || position.lastPrice || position.entry;
    return sum + mark * position.qty * (FEE_PCT + SLIPPAGE_PCT) / 100;
  }, 0);
  const net = gross - exitCosts;
  const openCostBasis = Object.values(state.positions).reduce((sum, p) => sum + Number(p.costBasis || 0), 0);
  return { grossEquity: gross, netLiquidationEquity: net, estimatedExitCosts: exitCosts,
    unrealizedPnlNet: net - state.cash - openCostBasis };
}

function equityCurveWithDrawdown(points) {
  let peak = -Infinity;
  return (Array.isArray(points) ? points : []).map(point => {
    const value = Number(point && point.equity);
    if (Number.isFinite(value)) peak = Math.max(peak, value);
    return { ...point, drawdownPct: peak > 0 && Number.isFinite(value) ? (peak - value) / peak * 100 : 0 };
  });
}

function drawdownMetrics(points) {
  let peak = -Infinity, currentPeakAt = null, maxDrawdownPeakAt = null, maxDrawdownTroughAt = null, maxDrawdownPct = 0;
  let peakEquity = null, troughEquity = null;
  for (const point of Array.isArray(points) ? points : []) {
    const value = Number(point && point.equity);
    if (!Number.isFinite(value)) continue;
    if (value > peak) { peak = value; currentPeakAt = point.at; }
    const drawdown = peak > 0 ? (peak - value) / peak * 100 : 0;
    if (drawdown > maxDrawdownPct) {
      maxDrawdownPct = drawdown;
      peakEquity = peak;
      troughEquity = value;
      maxDrawdownPeakAt = currentPeakAt;
      maxDrawdownTroughAt = point.at;
    }
  }
  return { maxDrawdownPct, peakEquity, troughEquity, peakAt: maxDrawdownPeakAt, troughAt: maxDrawdownTroughAt };
}

function sell(state, symbol, position, marketPrice, reason, time) {
  if (!(marketPrice > 0) || !(position.qty > 0)) throw new Error("Invalid paper exit price or quantity.");
  const fill = marketPrice * (1 - SLIPPAGE_PCT / 100);
  const fee = fill * position.qty * FEE_PCT / 100;
  const proceeds = fill * position.qty - fee;
  const pnl = proceeds - position.costBasis;
  state.cash += proceeds;
  delete state.positions[symbol];
  const trade = {
    symbol, side: "PAPER_SELL", entryTime: position.entryTime,
    exitTime: new Date(time).toISOString(), entry: position.entry, exit: fill,
    qty: position.qty, costBasis: position.costBasis, proceeds,
    feesEstimate: Number(position.entryFee || 0) + fee,
    pnl, returnPct: position.costBasis > 0 ? pnl / position.costBasis * 100 : null,
    reason, mode: "paper"
  };
  state.trades.push(trade);
  return trade;
}

async function run() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const state = readState();
  if (!state.lastSuccessfulCycleAt) {
    const previousReportPath = path.join(DATA_DIR, "latest-report.json");
    if (fs.existsSync(previousReportPath)) {
      const previousReport = JSON.parse(fs.readFileSync(previousReportPath, "utf8"));
      if (previousReport.mode === "paper" && Array.isArray(previousReport.symbols) &&
          previousReport.symbols.length === SYMBOLS.length &&
          Array.isArray(previousReport.errors) && previousReport.errors.length === 0) {
        state.lastSuccessfulCycleAt = previousReport.generatedAtUtc || previousReport.cycleStartedAt || null;
      }
    }
  }
  const rows = [], errors = [], closedTrades = [];
  const markPrices = {};
  const quoteAges = [], candleAges = [];

  for (const symbol of SYMBOLS) {
    try {
      const [one, four, day, market] = await Promise.all([
        getBars(symbol, "1h", 500),
        getBars(symbol, "4h", 300),
        getBars(symbol, "1d", 300),
        getMarket(symbol)
      ]);
      if (one.length < 220 || four.length < 220 || day.length < 220) {
        throw new Error("At least 220 closed candles are required on 1h, 4h and 1d.");
      }

      const main = E.analyzeSeries(one);
      const candle = main.bar;
      const candleAgeMs = Date.now() - candle.closeTime;
      if (!Number.isFinite(candleAgeMs) || candleAgeMs < -5000) throw new Error("Invalid or future 1h candle timestamp.");
      const candleFresh = candleAgeMs <= MAX_CANDLE_AGE_MS;
      const alignedFour = four.filter(bar => bar.closeTime <= candle.closeTime);
      const alignedDay = day.filter(bar => bar.closeTime <= candle.closeTime);
      if (alignedFour.length < 220 || alignedDay.length < 220) {
        throw new Error("Insufficient higher-timeframe candles aligned to the 1h decision close.");
      }
      const higher = [E.analyzeSeries(alignedFour), E.analyzeSeries(alignedDay)];
      const signal = E.evaluateSignal(main, higher, market, {
        capital: state.cash, riskPct: 0.5, maxExposurePct: MAX_EXPOSURE_PCT,
        feePct: FEE_PCT, slippagePct: SLIPPAGE_PCT
      });
      const decisionDirection = effectiveDirection(signal.direction, market.fresh, candleFresh);
      const blockingReasons = (signal.blockingReasons || []).slice();
      if (!market.fresh) blockingReasons.push("Market quote is stale; actionable signal blocked.");
      if (!candleFresh) blockingReasons.push("Latest closed 1h candle is stale; actionable signal blocked.");

      const lastSeen = Number(state.lastCandleTimeBySymbol[symbol] || 0);
      const newBars = one.filter(bar => bar.closeTime > lastSeen);
      const isNewDecision = candle.closeTime > lastSeen;
      const position = state.positions[symbol];
      if (market.fresh) {
        markPrices[symbol] = market.bid;
        if (position) position.lastPrice = market.bid;
      } else {
        markPrices[symbol] = position ? (position.lastPrice || position.entry) : market.price;
      }

      let action = "NO_ACTION";
      let reason = decisionDirection === "WAIT" && (!market.fresh || !candleFresh)
        ? "Stale quote/candle data; no paper action permitted." : signal.reason;
      if (position) {
        for (const closedBar of newBars) {
          if (closedBar.closeTime <= Number(position.entryCandleTime || 0)) continue;
          const outcome = E.resolveLongExit(closedBar, position.stop, position.target);
          if (outcome) {
            const trade = sell(state, symbol, position, outcome.price, outcome.cause, closedBar.closeTime);
            closedTrades.push(trade);
            action = "PAPER_SELL";
            reason = trade.reason;
            break;
          }
        }
        if (state.positions[symbol] && isNewDecision && decisionDirection === "SELL" && market.fresh && candleFresh) {
          const trade = sell(state, symbol, state.positions[symbol], market.bid, "Confirmed bearish signal", cycleAt);
          closedTrades.push(trade);
          action = "PAPER_SELL";
          reason = trade.reason;
        }
        if (state.positions[symbol] && action === "NO_ACTION") action = "HOLD";
      } else if (isNewDecision && market.fresh && candleFresh && decisionDirection === "BUY") {
        if (Object.keys(state.positions).length >= MAX_OPEN_POSITIONS) {
          action = "BLOCKED";
          reason = "Maximum " + MAX_OPEN_POSITIONS + " open paper positions.";
        } else {
          const portfolioEquity = grossEquity(state, markPrices);
          const budget = Math.min(state.cash, portfolioEquity * MAX_EXPOSURE_PCT / 100);
          const fill = market.ask * (1 + SLIPPAGE_PCT / 100);
          const quantity = Math.min(Number(signal.qty) || 0, budget / fill);
          const fee = fill * quantity * FEE_PCT / 100;
          const cost = fill * quantity + fee;
          if (quantity > 0 && cost <= state.cash && signal.stop < fill && signal.target > fill) {
            state.cash -= cost;
            state.positions[symbol] = {
              qty: quantity, entry: fill, entryTime: new Date(cycleAt).toISOString(),
              entryCandleTime: candle.closeTime, costBasis: cost, entryFee: fee,
              stop: signal.stop, target: signal.target, lastPrice: market.bid
            };
            state.trades.push({
              symbol, side: "PAPER_BUY", entryTime: new Date(cycleAt).toISOString(),
              entry: fill, qty: quantity, costBasis: cost, fee,
              stop: signal.stop, target: signal.target,
              reason: "Canonical TradingEngine BUY; simulated only.", mode: "paper"
            });
            action = "PAPER_BUY";
            reason = "Virtual purchase; entry fee, slippage and risk sizing applied.";
          } else {
            action = "BLOCKED";
            reason = "Cash, quantity or stop/target risk guard rejected the paper entry.";
          }
        }
      }

      if (isNewDecision) state.stats.signals[decisionDirection] = (state.stats.signals[decisionDirection] || 0) + 1;
      state.lastCandleTimeBySymbol[symbol] = Math.max(lastSeen, ...one.map(bar => bar.closeTime));
      quoteAges.push(market.quoteAgeMs);
      candleAges.push(candleAgeMs);
      rows.push({
        symbol, price: market.price, bid: market.bid, ask: market.ask,
        change24hPct: market.change24hPct, spreadPct: signal.spreadPct,
        marketObservedAtUtc: new Date(market.closeTime).toISOString(),
        marketAgeMs: market.quoteAgeMs, marketFresh: market.fresh,
        timeframe: "1h", confirmations: ["4h", "1d"],
        lastClosedCandleAt: new Date(candle.closeTime).toISOString(),
        candleAgeMs, candleFresh, newClosedCandles: newBars.length,
        signal: decisionDirection, trendBias: signal.trendBias, higherBias: signal.higherBias,
        blockedBy: blockingReasons, passed: signal.passed, total: signal.total,
        indicators: {
          rsi: candle.rsi, adx: candle.adx, atr: candle.atr, atrPct: candle.atrPct,
          ema9: candle.ema9, ema21: candle.ema21, ema50: candle.ema50,
          ema200: candle.ema200, macdHist: candle.macdHist, volumeRatio: candle.volumeRatio
        },
        action, reason, position: state.positions[symbol] || null
      });
    } catch (error) {
      errors.push({ symbol, error: String(error.message || error), at: new Date().toISOString() });
      state.stats.errors += 1;
    }
  }

  if (!rows.length) throw new Error("No valid symbol data was collected; persistent state was not advanced.");
  const mark = portfolioMark(state, markPrices);
  const markAt = new Date(cycleAt).toISOString();
  state.equityCurve.push({ at: markAt, equity: mark.netLiquidationEquity,
    grossEquity: mark.grossEquity, openPositions: Object.keys(state.positions).length });
  state.equityCurve = equityCurveWithDrawdown(state.equityCurve).slice(-5000);
  const drawdown = drawdownMetrics(state.equityCurve);
  const realizedPnl = state.trades.filter(trade => Number.isFinite(trade.pnl))
    .reduce((sum, trade) => sum + trade.pnl, 0);
  const complete = rows.length === SYMBOLS.length && errors.length === 0;
  const fresh = complete && quoteAges.every(age => age <= FRESH_QUOTE_MS) &&
    candleAges.every(age => age <= MAX_CANDLE_AGE_MS);
  const freshness = {
    status: fresh ? "fresh" : rows.length < SYMBOLS.length ? "partial" : "stale",
    stale: !fresh, lastAttemptAtUtc: markAt,
    lastSuccessfulCycleAtUtc: fresh ? markAt : (state.lastSuccessfulCycleAt || null),
    maxQuoteAgeMs: quoteAges.length ? Math.max(...quoteAges) : null,
    maxCandleAgeMs: candleAges.length ? Math.max(...candleAges) : null,
    quoteLimitMs: FRESH_QUOTE_MS, candleLimitMs: MAX_CANDLE_AGE_MS
  };
  if (fresh) state.lastSuccessfulCycleAt = markAt;
  state.lastCycleAt = markAt;
  state.cycles.push({
    at: markAt, errors: errors.length,
    signals: rows.reduce((counts, row) => {
      counts[row.signal] = (counts[row.signal] || 0) + 1;
      return counts;
    }, {}),
    equity: mark.netLiquidationEquity, realizedPnl,
    closedTrades: closedTrades.length, maxDrawdownPct: drawdown.maxDrawdownPct,
    engineVersion: E.version || "unknown", engineCommitSha: process.env.GITHUB_SHA || null
  });
  state.cycles = state.cycles.slice(-500);
  state.trades = state.trades.slice(-2000);
  state.stats.cycles = (state.stats.cycles || 0) + 1;

  const report = {
    schema: 2, mode: "paper", source: "Binance public Spot REST API",
    generatedAtUtc: new Date().toISOString(), cycleStartedAt: markAt, cycleHours: 2,
    engineVersion: E.version || "unknown", engineCommitSha: process.env.GITHUB_SHA || null,
    dataFreshness: freshness, symbols: rows, errors, newTrades: closedTrades,
    portfolio: {
      initialCash: state.initialCash, cash: state.cash,
      equity: mark.grossEquity, grossEquity: mark.grossEquity,
      netLiquidationEquity: mark.netLiquidationEquity,
      estimatedExitCosts: mark.estimatedExitCosts, unrealizedPnlNet: mark.unrealizedPnlNet,
      realizedPnl, openPositions: Object.keys(state.positions).length,
      maxDrawdownPct: drawdown.maxDrawdownPct,
      maxDrawdownPeakEquity: drawdown.peakEquity,
      maxDrawdownTroughEquity: drawdown.troughEquity,
      maxDrawdownPeakAt: drawdown.peakAt, maxDrawdownTroughAt: drawdown.troughAt,
      equityCurve: state.equityCurve, positions: state.positions
    },
    notes: [
      "Paper trading only: no private API keys and no real exchange orders.",
      "The browser, paper cycle and historical test load the same versioned public/trading-engine.js decision core.",
      "Paper entries and signal-driven exits are allowed only on a newly closed 1h decision candle and a fresh quote.",
      "Higher-timeframe 4h and 1d candles are aligned to the 1h decision candle close; future higher-timeframe data is excluded.",
      "Stop and target checks process every newly closed 1h candle; ambiguous same-candle hits resolve stop-first and stop gaps use the worse open.",
      "Equity is marked to market at current bid; estimated exit fee and slippage are deducted for net liquidation value.",
      "No automatic parameter tuning. Historical and forward results do not guarantee future returns."
    ]
  };

  const stamp = new Date(cycleAt).toISOString().replace(/[:.]/g, "-");
  const json = JSON.stringify(report, null, 2) + "\n";
  const tempReport = path.join(DATA_DIR, "latest-report.json.tmp");
  fs.writeFileSync(tempReport, json);
  fs.renameSync(tempReport, path.join(DATA_DIR, "latest-report.json"));
  fs.writeFileSync(path.join(REPORTS_DIR, stamp + ".json"), json);
  fs.writeFileSync(STATE_PATH + ".tmp", JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(STATE_PATH + ".tmp", STATE_PATH);

  const md = [
    "# Paper-trading cycle — " + markAt, "",
    "**Mode:** paper only. No exchange orders are submitted.", "",
    "## Engine and data freshness", "",
    "- Engine: " + report.engineVersion,
    "- Git commit: " + (report.engineCommitSha || "not supplied"),
    "- Freshness: " + freshness.status,
    "- Last successful cycle: " + (freshness.lastSuccessfulCycleAtUtc || "none"),
    "- Maximum quote age: " + (freshness.maxQuoteAgeMs === null ? "n/a" : freshness.maxQuoteAgeMs + " ms"), "",
    "## Portfolio", "",
    "- Cash: " + state.cash.toFixed(2) + " USDT",
    "- Gross equity: " + mark.grossEquity.toFixed(2) + " USDT",
    "- Net liquidation equity: " + mark.netLiquidationEquity.toFixed(2) + " USDT",
    "- Realized P/L: " + realizedPnl.toFixed(2) + " USDT",
    "- Net unrealized P/L: " + mark.unrealizedPnlNet.toFixed(2) + " USDT",
    "- Maximum mark-to-market drawdown: " + drawdown.maxDrawdownPct.toFixed(2) + "%",
    "- Open positions: " + Object.keys(state.positions).length,
    "- Collection errors: " + errors.length, "",
    "## Signals", "",
    "| Pair | Price | Signal | Action | RSI | ADX | Spread % | Quote age |",
    "|---|---:|---|---|---:|---:|---:|---:|"
  ].concat(rows.map(row => "| " + row.symbol + " | " + row.price + " | " + row.signal +
    " | " + row.action + " | " + Number(row.indicators.rsi).toFixed(1) +
    " | " + Number(row.indicators.adx).toFixed(1) + " | " + Number(row.spreadPct).toFixed(3) +
    " | " + row.marketAgeMs + " ms |"),
    ["", "## Errors", ""],
    errors.length ? errors.map(error => "- " + error.symbol + ": " + error.error) : ["- None"],
    ["", "## Closed trades", ""],
    closedTrades.length ? closedTrades.map(trade => "- " + trade.symbol + ": " + trade.reason +
      ", net P/L " + trade.pnl.toFixed(2) + " USDT") : ["- No position closed this cycle."],
    ["", "This report records simulated outcomes only. Do not infer strategy profitability from a small sample."]
  ).join("\n") + "\n";
  fs.writeFileSync(path.join(REPORTS_DIR, stamp + ".md"), md);
  console.log(JSON.stringify({
    report: stamp, engineVersion: report.engineVersion,
    symbols: rows.length, errors: errors.length, closedTrades: closedTrades.length,
    freshness: freshness.status, netLiquidationEquity: mark.netLiquidationEquity,
    maxDrawdownPct: drawdown.maxDrawdownPct
  }, null, 2));
}

if (require.main === module) {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { grossEquity, portfolioMark, drawdownMetrics, equityCurveWithDrawdown, effectiveDirection, sell, run };
