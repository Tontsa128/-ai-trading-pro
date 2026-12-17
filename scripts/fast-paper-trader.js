"use strict";

// Short-horizon PAPER research worker. No private API keys or order endpoints.
// UNVALIDATED: this strategy has no out-of-sample validation. Session
// results must not be used to tune its parameters or to infer an edge;
// see docs/execution-spec.md for the cost mathematics.
const fs = require("node:fs");
const path = require("node:path");
const { parseBinanceMessage, normalizeTickerQuote, isFreshQuote, WEBSOCKET_BASES, buildCombinedStreamUrl } = require("./market-feed");
const { aggregateOneSecondKlines, trailingContiguousBars } = require("./fast-paper-data");
global.window = global;
require("../public/trading-engine.js");
const Engine = global.TradingEngine;
if (!Engine || typeof Engine.breakevenMath !== "function") {
  throw new Error("Canonical trading engine unavailable; refusing to run fast paper trader.");
}

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];
const INTERVAL_SECONDS = Number(process.env.FAST_INTERVAL_SECONDS || 5);
const SESSION_SECONDS = Number(process.env.FAST_SESSION_SECONDS || 240);
const FEE_PCT = 0.10;       // per side, deliberately conservative
const SLIPPAGE_PCT = 0.05;  // per side estimate
const MAX_TRADE_AGE_MS = 5000;
const MAX_QUOTE_AGE_MS = 5000;
const MAX_POSITION_PCT = 10;
const MAX_OPEN_POSITIONS = 3;
const MIN_EDGE_PCT = 0.35;  // Momentum filter only; not expected return or proof that costs are covered.
const STOP_PCT = 0.40;
const TARGET_PCT = 0.65;
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const STATE_PATH = path.join(DATA_DIR, "fast-paper-state-" + INTERVAL_SECONDS + "s.json");
const REPORT_PATH = path.join(DATA_DIR, "fast-paper-latest-" + INTERVAL_SECONDS + "s.json");
const REPORTS_DIR = path.join(DATA_DIR, "fast-reports", INTERVAL_SECONDS + "s");
const startedAt = Date.now();
const endAt = startedAt + SESSION_SECONDS * 1000;
const symbols = new Map();
let socket;
let socketOpenedAt = null;
let socketLastActivityAt = null;
let socketHandshakeTimer = null;
let socketWatchdogTimer = null;
let forceSocketFailure = null;
let socketIdleTimeouts = 0;
let socketHandshakeTimeouts = 0;
let endpointIndex = 0;
let tradeMessages = 0;
let reconnectTimer;
let stopTimer;
let quoteTimer;
let stopping = false;
let socketOpen = false;
let websocketConnectedAtEnd = false;
let socketMessages = 0;
let socketErrors = 0;
let consecutiveSocketFailures = 0;
let websocketDisabled = false;
let lastSocketFailureAt = null;
let lastWebSocketEndpoint = null;
let lastConnectedWebSocketEndpoint = null;
const websocketEndpointsTried = [];
let restPolls = 0;
let restPollErrors = 0;
let lastSocketMessageAt = null;
let lastRestError = null;
let quotePollBusy = false;

if (![5, 15].includes(INTERVAL_SECONDS)) {
  console.error("FAST_INTERVAL_SECONDS must be 5 or 15.");
  process.exit(2);
}
if (!Number.isFinite(SESSION_SECONDS) || SESSION_SECONDS < 30 || SESSION_SECONDS > 300) {
  console.error("FAST_SESSION_SECONDS must be between 30 and 300 seconds.");
  process.exit(2);
}

function blankState() {
  return { schema: 1, mode: "paper", intervalSeconds: INTERVAL_SECONDS, initialCash: 1000,
    cash: 1000, positions: {}, trades: [], sessions: [], lastSessionAt: null,
    realizedPnlTotal: 0 };
}
function readState() {
  if (!fs.existsSync(STATE_PATH)) return blankState();
  const s = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  if (s.schema !== 1 || s.mode !== "paper" ||
      !Number.isFinite(s.cash) || s.cash < 0 ||
      !s.positions || typeof s.positions !== "object" || Array.isArray(s.positions) ||
      !Array.isArray(s.trades) || !Array.isArray(s.sessions)) {
    throw new Error("Unsafe/invalid fast paper state; refusing to trade.");
  }
  // A corrupt position (negative/NaN qty, cost basis or barriers) would
  // poison cash/P&L accounting; fail closed instead of trading on it.
  for (const [symbol, p] of Object.entries(s.positions)) {
    if (!p || !(p.qty > 0) || !(p.entry > 0) || !(p.costBasis > 0) ||
        !(p.stop > 0) || !(p.target > p.stop) ||
        !Number.isFinite(p.entryFee) || p.entryFee < 0) {
      throw new Error("Invalid fast paper position for " + symbol + "; refusing to trade.");
    }
  }
  if (!Number.isFinite(s.realizedPnlTotal)) {
    s.realizedPnlTotal = s.trades
      .filter(t => t && Number.isFinite(t.pnl))
      .reduce((sum, t) => sum + t.pnl, 0);
  }
  return s;
}
function writeFileAtomic(filePath, content) {
  const temporary = filePath + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, filePath);
}
const state = readState();
state.positions ||= {};
state.trades ||= [];
state.sessions ||= [];
state.initialCash ||= 1000;
const errors = [];
const events = [];
const barMs = INTERVAL_SECONDS * 1000;

async function json(url, timeoutMs = 8000) {
  const hosts = ["https://data-api.binance.vision", "https://api1.binance.com", "https://api.binance.com"];
  let last;
  for (const host of hosts) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(host + url, { signal: controller.signal });
      clearTimeout(timeout);
      if (response.status === 418 || response.status === 429) throw new Error("Binance rate limit HTTP " + response.status);
      if (!response.ok) throw new Error("HTTP " + response.status + " from " + host + url);
      return await response.json();
    } catch (e) {
      clearTimeout(timeout); last = e;
      if (/rate limit/.test(String(e.message))) throw e;
    }
  }
  throw last || new Error("Market data unavailable");
}
function bucket(ts) { return Math.floor(ts / barMs) * barMs; }
function addTrade(s, price, qty, ts, feed = "websocket") {
  if (!(price > 0) || !(qty >= 0) || !Number.isFinite(ts)) return;
  const time = bucket(ts);
  let b = s.bars[s.bars.length - 1];
  if (b && time < b.time) return; // Ignore late/out-of-order events after reconnect.
  if (feed === "websocket") {
    s.lastTradeAt = Date.now();
    s.lastTradeExchangeTime = ts;
  }
  if (!b || b.time !== time) {
    if (b && time > b.time && b.closeTime === undefined) {
      const contiguous = time - b.time === barMs;
      b.closeTime = b.time + barMs - 1;
      if (contiguous) onClosedBar(s, b);
      else {
        // Never bridge missing 5s/15s intervals with invented candles,
        // but an open position's stop/target must still be evaluated on
        // the last real bar before the gap.
        s.dataGaps = (s.dataGaps || 0) + 1;
        s.lastGapAt = Date.now();
        onClosedBar(s, b, { exitOnly: true });
      }
    }
    b = { time, open: price, high: price, low: price, close: price, volume: qty };
    s.bars.push(b);
    if (s.bars.length > 401) s.bars.shift();
  } else {
    b.high = Math.max(b.high, price);
    b.low = Math.min(b.low, price);
    b.close = price;
    b.volume += qty;
  }
  s.lastPrice = price;
  s.lastUpdateAt = Date.now();
  s.lastFeed = feed;
}
function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let out = values.slice(0, period).reduce((a, x) => a + x, 0) / period;
  for (let i = period; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}
function pnlPosition(p, exit) {
  const fill = exit * (1 - SLIPPAGE_PCT / 100);
  const fee = fill * p.qty * FEE_PCT / 100;
  const proceeds = fill * p.qty - fee;
  return { fill, fee, proceeds, pnl: proceeds - p.costBasis };
}
function closePosition(s, reason, marketPrice, time) {
  const p = state.positions[s.symbol];
  if (!p) return;
  const out = pnlPosition(p, marketPrice);
  state.cash += out.proceeds;
  const trade = { symbol: s.symbol, side: "PAPER_SELL", intervalSeconds: INTERVAL_SECONDS,
    entryTime: p.entryTime, exitTime: new Date(time).toISOString(), entry: p.entry,
    exit: out.fill, qty: p.qty, costBasis: p.costBasis, proceeds: out.proceeds,
    feesEstimate: p.entryFee + out.fee, pnl: out.pnl, returnPct: out.pnl / p.costBasis * 100,
    reason, durationSeconds: (time - Date.parse(p.entryTime)) / 1000 };
  state.trades.push(trade);
  events.push(trade);
  state.realizedPnlTotal = (Number.isFinite(state.realizedPnlTotal) ? state.realizedPnlTotal : 0) + out.pnl;
  delete state.positions[s.symbol];
  persistState();
}
function persistState() {
  // Persist after every fill so a crash/SIGTERM cannot resurrect a sold
  // position or lose a bought one. Atomic rename avoids torn JSON.
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    writeFileAtomic(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
  } catch (error) {
    errors.push({ type: "state-persist", error: String(error.message || error) });
    console.error("Unable to persist fast paper state:", String(error.message || error));
  }
}
function onClosedBar(s, bar, options = {}) {
  const closedBars = trailingContiguousBars(s.bars, barMs);
  const closes = closedBars.map(x => x.close);
  const openPosition = state.positions[s.symbol];
  if (openPosition) {
    // Stop/target exits are evaluated on every closed bar, including
    // after a data gap and before indicator warm-up completes.
    openPosition.lastPrice = bar.close;
    if (bar.low <= openPosition.stop) {
      closePosition(s, "Stop-loss (bar touched; conservative)",
        Math.min(openPosition.stop, bar.open), bar.closeTime);
      return;
    }
    if (bar.high >= openPosition.target) {
      closePosition(s, "Take-profit (bar touched)", openPosition.target, bar.closeTime);
      return;
    }
    if (closes.length < 30) return;
  } else if (options.exitOnly || closes.length < 30) {
    return;
  }
  const now = Date.now();
  const tradeFresh = isFreshQuote(s.lastTradeAt, now, MAX_TRADE_AGE_MS);
  const quoteFresh = isFreshQuote(s.lastQuoteAt, now, MAX_QUOTE_AGE_MS);
  // Use the same full history for current and previous EMA values so rolling-window
  // re-seeding cannot create artificial crossovers at the 80-candle boundary.
  const fast = ema(closes, 9);
  const slow = ema(closes, 21);
  const priorCloses = closes.slice(0, -1);
  const prevFast = ema(priorCloses, 9);
  const prevSlow = ema(priorCloses, 21);
  const momentum = (closes[closes.length - 1] / closes[closes.length - 4] - 1) * 100;
  const spreadPct = s.bid > 0 && s.ask >= s.bid ? (s.ask - s.bid) / ((s.ask + s.bid) / 2) * 100 : null;
  const p = state.positions[s.symbol];
  if (p) {
    if (fast !== null && slow !== null && fast < slow && momentum < 0) closePosition(s, "EMA reversal + negative momentum", bar.close, bar.closeTime);
    return;
  }
  const crossUp = prevFast !== null && prevSlow !== null && prevFast <= prevSlow && fast > slow;
  const enoughEdge = momentum >= MIN_EDGE_PCT;
  const spreadOk = tradeFresh && quoteFresh && spreadPct !== null && spreadPct <= 0.08;
  if (crossUp && enoughEdge && spreadOk && Object.keys(state.positions).length < MAX_OPEN_POSITIONS) {
    const equity = state.cash + Object.values(state.positions).reduce((a, x) => a + x.qty * (x.lastPrice || x.entry), 0);
    const budget = Math.min(state.cash, equity * MAX_POSITION_PCT / 100);
    const fill = (s.ask || bar.close) * (1 + SLIPPAGE_PCT / 100);
    const qty = budget / (fill * (1 + FEE_PCT / 100));
    const fee = fill * qty * FEE_PCT / 100;
    const costBasis = fill * qty + fee;
    if (qty > 0 && costBasis <= state.cash + 1e-9 && Number.isFinite(fill)) {
      state.cash = Math.max(0, state.cash - costBasis);
      // This decision is made only after the closed bar is observed; never timestamp the fill in the past.
      const entryTime = new Date(Math.max(Date.now(), bar.closeTime + 1)).toISOString();
      state.positions[s.symbol] = { qty, entry: fill, entryTime,
        costBasis, entryFee: fee, stop: fill * (1 - STOP_PCT / 100),
        target: fill * (1 + TARGET_PCT / 100), lastPrice: bar.close };
      const trade = { symbol: s.symbol, side: "PAPER_BUY", intervalSeconds: INTERVAL_SECONDS,
        entryTime, entry: fill, qty, costBasis, fee,
        stop: state.positions[s.symbol].stop, target: state.positions[s.symbol].target,
        reason: "5/15-second EMA cross + momentum; simulated only" };
      state.trades.push(trade); events.push(trade);
      persistState();
    }
  }
}
async function handleMessage(raw) {
  const event = parseBinanceMessage(raw);
  if (!event) return;
  const s = symbols.get(event.symbol);
  if (!s) return;
  const now = Date.now();
  socketMessages += 1;
  lastSocketMessageAt = now;
  socketLastActivityAt = now;
  if (event.type === "trade") {
    tradeMessages += 1;
    addTrade(s, event.price, event.qty, event.time, "websocket");
  } else if (event.type === "bookTicker") {
    s.bid = event.bid;
    s.ask = event.ask;
    s.lastQuoteAt = now;
    s.lastUpdateAt = now;
    s.lastFeed = "websocket";
  }
}
function scheduleReconnect() {
  if (stopping || Date.now() >= endAt || websocketDisabled || reconnectTimer) return;
  if (consecutiveSocketFailures >= WEBSOCKET_BASES.length) {
    websocketDisabled = true;
    console.warn("Binance WebSocket failed three consecutive connections; REST live quotes remain active.");
    return;
  }
  const delayMs = Math.min(5000, 1000 * Math.max(1, consecutiveSocketFailures));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delayMs);
}
function connect() {
  if (stopping || Date.now() >= endAt || websocketDisabled) return;
  const base = WEBSOCKET_BASES[endpointIndex % WEBSOCKET_BASES.length];
  lastWebSocketEndpoint = base;
  if (!websocketEndpointsTried.includes(base)) websocketEndpointsTried.push(base);
  let currentSocket;
  try { currentSocket = new WebSocket(buildCombinedStreamUrl(base, SYMBOLS)); }
  catch (error) {
    socketErrors += 1; consecutiveSocketFailures += 1; lastSocketFailureAt = new Date().toISOString();
    endpointIndex = (endpointIndex + 1) % WEBSOCKET_BASES.length;
    if (consecutiveSocketFailures >= WEBSOCKET_BASES.length) websocketDisabled = true;
    scheduleReconnect(); return;
  }
  socket = currentSocket;
  let errorCounted = false;
  let sawMarketMessage = false;
  function failConnection(reason) {
    if (errorCounted) return;
    errorCounted = true;
    if (socketHandshakeTimer) clearTimeout(socketHandshakeTimer);
    socketHandshakeTimer = null;
    socketErrors += 1;
    consecutiveSocketFailures += 1;
    lastSocketFailureAt = new Date().toISOString();
    socketOpen = false;
    console.warn("Binance WebSocket connection failure (" + consecutiveSocketFailures + "/" + WEBSOCKET_BASES.length + ") at " + base + ": " + reason);
    endpointIndex = (endpointIndex + 1) % WEBSOCKET_BASES.length;
    if (consecutiveSocketFailures >= WEBSOCKET_BASES.length) {
      websocketDisabled = true;
      console.warn("Binance WebSocket retries paused after all configured public endpoints failed; REST live quotes remain active.");
    }
    try { currentSocket.close(); } catch {}
    scheduleReconnect();
  }
  forceSocketFailure = failConnection;
  socketHandshakeTimer = setTimeout(() => {
    if (socket === currentSocket && currentSocket.readyState === WebSocket.CONNECTING) {
      socketHandshakeTimeouts += 1;
      failConnection("WebSocket handshake timed out");
    }
  }, 10000);
  currentSocket.addEventListener("open", () => {
    if (socket !== currentSocket) return;
    if (socketHandshakeTimer) clearTimeout(socketHandshakeTimer);
    socketHandshakeTimer = null;
    socketOpenedAt = Date.now();
    socketLastActivityAt = socketOpenedAt;
    if (socket === currentSocket) socketOpen = true;
    lastConnectedWebSocketEndpoint = base;
    console.log("Binance public market-data WebSocket connected: " + base);
  });
  currentSocket.addEventListener("message", e => {
    if (socket !== currentSocket) return;
    sawMarketMessage = true;
    consecutiveSocketFailures = 0;
    if (socket === currentSocket) socketOpen = true;
    handleMessage(e.data).catch(error => {
      socketErrors += 1;
      console.error("Unable to parse Binance WebSocket event:", String(error.message || error));
    });
  });
  currentSocket.addEventListener("error", () => {
    if (socket !== currentSocket) return;
    failConnection("WebSocket error event");
  });
  currentSocket.addEventListener("close", () => {
    if (socket !== currentSocket) return;
    if (socketHandshakeTimer) clearTimeout(socketHandshakeTimer);
    socketHandshakeTimer = null;
    if (socket === currentSocket) {
      socketOpen = false;
      forceSocketFailure = null;
      socketOpenedAt = null;
      socketLastActivityAt = null;
    }
    if (!sawMarketMessage && !errorCounted) {
      failConnection("socket closed before receiving market data");
      return;
    }
    if (!stopping && Date.now() < endAt && !websocketDisabled) {
      if (sawMarketMessage && !errorCounted) endpointIndex = (endpointIndex + 1) % WEBSOCKET_BASES.length;
      scheduleReconnect();
    }
  });
}
async function pollQuotes() {
  if (stopping || quotePollBusy || Date.now() >= endAt) return;
  quotePollBusy = true;
  try {
    await Promise.all([...symbols.values()].map(async s => {
      try {
        // A single-symbol 24h ticker includes last price and top-of-book bid/ask.
        const q = normalizeTickerQuote(await json("/api/v3/ticker/24hr?symbol=" + encodeURIComponent(s.symbol), 3500));
        const now = Date.now();
        if (!q) {
          restPollErrors += 1;
          lastRestError = "Binance quote contained invalid price or bid/ask values.";
          return;
        }
        s.bid = q.bid;
        s.ask = q.ask;
        s.lastQuoteAt = now;
        restPolls += 1;
        s.lastUpdateAt = now;
        // REST quotes refresh reference price and bid/ask only; they never create trade candles.
        // Only genuine exchange trade events may advance the short-horizon strategy.
        s.lastPrice = q.price;
        s.lastFeed = s.lastTradeAt && now - s.lastTradeAt <= MAX_QUOTE_AGE_MS ? "websocket+restQuote" : "restQuoteOnly";
      } catch (error) {
        restPollErrors += 1;
        lastRestError = String(error.message || error);
      }
    }));
  } finally {
    quotePollBusy = false;
    if (!stopping && Date.now() < endAt) quoteTimer = setTimeout(pollQuotes, 2000);
  }
}
async function seed(s) {
  const rows = await json("/api/v3/klines?symbol=" + s.symbol + "&interval=1s&limit=1000");
  s.bars = aggregateOneSecondKlines(rows, INTERVAL_SECONDS, Date.now()).slice(-400);
  if (s.bars.length) s.lastPrice = s.bars[s.bars.length - 1].close;
}
// Breakeven win rate implied by the target/stop barriers and simulated
// costs. Two labelled views, neither is a profitability claim:
// - exactSimulatedFills: target/stop are set from the post-slippage entry
//   fill, the exit fill pays slippage again and both sides pay the fee,
//   exactly as closePosition() accounts them. Spread, latency and adverse
//   selection are NOT in the simulated fills, so this is optimistic.
// - conservativeBarrierApprox: gross barriers minus a 0.40 percentage
//   point round-trip friction allowance (fees, slippage, spread and
//   latency), the approximation used in the strategy audit (~76%).
function costMath() {
  const winFactor = (1 + TARGET_PCT / 100) * (1 - SLIPPAGE_PCT / 100) *
    (1 - FEE_PCT / 100) / (1 + FEE_PCT / 100);
  const lossFactor = (1 - STOP_PCT / 100) * (1 - SLIPPAGE_PCT / 100) *
    (1 - FEE_PCT / 100) / (1 + FEE_PCT / 100);
  const netWinPct = (winFactor - 1) * 100;
  const netLossPct = (1 - lossFactor) * 100;
  const exact = Engine.breakevenMath(netWinPct, netLossPct, 0);
  const conservative = Engine.breakevenMath(TARGET_PCT, STOP_PCT, 0.40);
  return {
    targetPct: TARGET_PCT, stopPct: STOP_PCT,
    feePctPerSide: FEE_PCT, slippagePctPerSide: SLIPPAGE_PCT,
    exactSimulatedFills: {
      netWinPctAtTarget: netWinPct, netLossPctAtStop: netLossPct,
      breakevenWinRatePct: exact ? exact.breakevenWinRatePct : null,
      excludes: "spread, latency and adverse selection are not in the simulated fills"
    },
    conservativeBarrierApprox: {
      roundTripFrictionPct: 0.40,
      netWinPctAtTarget: conservative ? conservative.netWinPct : null,
      netLossPctAtStop: conservative ? conservative.netLossPct : null,
      breakevenWinRatePct: conservative ? conservative.breakevenWinRatePct : null
    },
    interpretation: "The strategy must win roughly this share of barrier " +
      "trades just to break even before spread/latency effects. It is " +
      "unvalidated; do not tune parameters from session results."
  };
}
function equity() {
  return state.cash + Object.entries(state.positions).reduce((sum, [symbol, p]) =>
    sum + p.qty * (symbols.get(symbol)?.lastPrice || p.lastPrice || p.entry), 0);
}
function writeReport() {
  fs.mkdirSync(DATA_DIR, { recursive: true }); fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const now = Date.now();
  for (const s of symbols.values()) {
    const p = state.positions[s.symbol];
    if (p && s.lastPrice) p.lastPrice = s.lastPrice;
  }
  const realizedPnl = Number.isFinite(state.realizedPnlTotal) ? state.realizedPnlTotal
    : state.trades.filter(t => Number.isFinite(t.pnl)).reduce((a, t) => a + t.pnl, 0);
  const feedMode = tradeMessages > 0
    ? "Binance public Spot trade WebSocket + REST bid/ask monitoring"
    : "REST quote-only fallback; no genuine trade events received";
  const reportErrors = errors.slice();
  if (restPollErrors > 0) reportErrors.push({ type: "rest-quote-polling", count: restPollErrors, lastError: lastRestError });
  const report = {
    schema: 2, mode: "paper", validationStatus: "unvalidated",
    costMath: costMath(), source: feedMode,
    intervalSeconds: INTERVAL_SECONDS, sessionStartedAt: new Date(startedAt).toISOString(),
    sessionEndedAt: new Date(now).toISOString(), requestedSessionSeconds: SESSION_SECONDS,
    feedStatus: {
      websocketConnectedAtEnd: websocketConnectedAtEnd, websocketMessages: socketMessages, websocketTradeMessages: tradeMessages,
      websocketErrors: socketErrors, consecutiveWebSocketFailures: consecutiveSocketFailures,
      websocketDisabled: websocketDisabled,
      websocketIdleTimeouts: socketIdleTimeouts,
      websocketHandshakeTimeouts: socketHandshakeTimeouts,
      socketLastMessageAgeMs: lastSocketMessageAt ? Math.max(0, now - lastSocketMessageAt) : null,
      websocketEndpointsTried: websocketEndpointsTried,
      lastWebSocketEndpoint: lastWebSocketEndpoint,
      lastConnectedWebSocketEndpoint: lastConnectedWebSocketEndpoint,
      lastWebSocketFailureAt: lastSocketFailureAt,
      lastWebSocketMessageAt: lastSocketMessageAt ? new Date(lastSocketMessageAt).toISOString() : null,
      restQuoteUpdates: restPolls, restQuoteErrors: restPollErrors, lastRestError
    },
    symbols: SYMBOLS.map(symbol => {
      const s = symbols.get(symbol);
      const lastUpdateAt = s?.lastUpdateAt || null;
      return { symbol, price: s?.lastPrice ?? null, bid: s?.bid ?? null, ask: s?.ask ?? null,
        spreadPct: s?.bid > 0 && s?.ask >= s?.bid ? (s.ask - s.bid) / ((s.ask + s.bid) / 2) * 100 : null,
        lastUpdateAt: lastUpdateAt ? new Date(lastUpdateAt).toISOString() : null,
        marketAgeMs: Number.isFinite(s?.lastTradeAt) ? Math.max(0, now - s.lastTradeAt) : null,
        tradeExchangeTime: Number.isFinite(s?.lastTradeExchangeTime) ? new Date(s.lastTradeExchangeTime).toISOString() : null,
        updateAgeMs: lastUpdateAt ? Math.max(0, now - lastUpdateAt) : null,
        quoteAgeMs: Number.isFinite(s?.lastQuoteAt) ? Math.max(0, now - s.lastQuoteAt) : null,
        dataGaps: s?.dataGaps || 0,
        lastGapAt: s?.lastGapAt ? new Date(s.lastGapAt).toISOString() : null,
        feed: s?.lastFeed || "seed-history-only",
        closedBars: s?.bars.filter(b => b.closeTime !== undefined).length || 0,
        position: state.positions[symbol] || null };
    }),
    portfolio: { initialCash: state.initialCash, cash: state.cash, equity: equity(), realizedPnl,
      openPositions: Object.keys(state.positions).length, positions: state.positions },
    sessionTrades: events, errors: reportErrors,
    notes: [
      "Paper trading only: no private API keys and no real exchange orders.",
      "Only genuine, fresh Binance public trade WebSocket events may create live 5/15-second bars or trigger strategy entries.",
      "REST ticker prices and bid/ask are reference/mark data only; they do not create synthetic candles or trading signals.",
      "Missing 5/15-second intervals are not filled; a new contiguous history of at least 30 closed bars is required before another entry can be considered.",
      "Estimated fee 0.10% and slippage 0.05% per side; actual fills and costs can differ.",
      "UNVALIDATED: the strategy is experimental, long-only, and not demonstrated profitable. Do not infer edge from a small sample and do not tune parameters from session results.",
      "costMath.breakevenWinRatePct is the win rate needed just to break even at the configured target/stop after simulated costs; spread, latency and adverse selection make the true requirement higher.",
      "A 5-second/15-second strategy can lose to fees, spread, latency and adverse selection even when direction is correct."
    ]
  };
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  writeFileAtomic(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
  writeFileAtomic(path.join(REPORTS_DIR, stamp + ".json"), JSON.stringify(report, null, 2) + "\n");
  state.sessions.push({ at: report.sessionStartedAt, endedAt: report.sessionEndedAt,
    intervalSeconds: INTERVAL_SECONDS, trades: events.length, errors: errors.length,
    websocketMessages: socketMessages, websocketTradeMessages: tradeMessages,
    websocketEndpointsTried, source: feedMode,
    equity: report.portfolio.equity, realizedPnl, openPositions: report.portfolio.openPositions });
  state.sessions = state.sessions.slice(-500);
  state.trades = state.trades.slice(-5000);
  state.lastSessionAt = report.sessionEndedAt;
  writeFileAtomic(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
  console.log(JSON.stringify({ intervalSeconds: INTERVAL_SECONDS, validationStatus: "unvalidated",
    breakevenWinRatePct: report.costMath.exactSimulatedFills.breakevenWinRatePct,
    conservativeBreakevenWinRatePct: report.costMath.conservativeBarrierApprox.breakevenWinRatePct,
    symbols: SYMBOLS.length,
    paperTrades: events.length, websocketMessages: socketMessages, restQuoteUpdates: restPolls,
    restQuoteErrors: restPollErrors, websocketDisabled: websocketDisabled,
    websocketEndpointsTried: websocketEndpointsTried, lastConnectedWebSocketEndpoint: lastConnectedWebSocketEndpoint,
    errors: report.errors.length, cash: state.cash,
    equity: report.portfolio.equity, realizedPnl, openPositions: report.portfolio.openPositions,
    feedMode: report.source }, null, 2));
}
async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const symbol of SYMBOLS) symbols.set(symbol, { symbol, bars: [], bid: null, ask: null, lastQuoteAt: null, lastPrice: null });
  for (const s of symbols.values()) {
    try { await seed(s); } catch (e) { errors.push({ symbol: s.symbol, error: String(e.message || e) }); }
  }
  if (![...symbols.values()].some(s => trailingContiguousBars(s.bars, barMs).length >= 30)) {
    throw new Error("Insufficient contiguous historical trade data to warm up the 5/15-second indicators.");
  }
  connect();
  socketWatchdogTimer = setInterval(() => {
    if (stopping || !socket || socket.readyState !== WebSocket.OPEN) return;
    const lastActivity = socketLastActivityAt || socketOpenedAt;
    if (lastActivity && Date.now() - lastActivity > 15000 && forceSocketFailure) {
      socketIdleTimeouts += 1;
      forceSocketFailure("WebSocket market-data stream was silent for over 15 seconds");
    }
  }, 2000);
  // Poll immediately, then every 2s to keep prices and top-of-book current when WS is unavailable.
  void pollQuotes();
  await new Promise(resolve => {
    stopTimer = setTimeout(() => {
      stopping = true;
      clearTimeout(reconnectTimer);
      clearTimeout(quoteTimer);
      if (socketHandshakeTimer) clearTimeout(socketHandshakeTimer);
      clearInterval(socketWatchdogTimer);
      websocketConnectedAtEnd = socketOpen;
      socketOpen = false;
      try { if (socket) socket.close(); } catch {}
      resolve();
    }, Math.max(1000, endAt - Date.now()));
  });
  writeReport();
  if (errors.length >= SYMBOLS.length) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
function shutdownFromSignal(code) {
  return () => {
    stopping = true; clearTimeout(stopTimer); clearTimeout(reconnectTimer);
    clearTimeout(socketHandshakeTimer); clearInterval(socketWatchdogTimer);
    websocketConnectedAtEnd = socketOpen; socketOpen = false;
    try { socket?.close(); } catch {}
    writeReport(); process.exit(code);
  };
}
process.on("SIGINT", shutdownFromSignal(130));
process.on("SIGTERM", shutdownFromSignal(143));
