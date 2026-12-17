"use strict";

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];
const BINANCE_HOSTS = [
  "https://data-api.binance.vision",
  "https://api1.binance.com",
  "https://api2.binance.com",
  "https://api3.binance.com",
  "https://api.binance.com"
];
const QUOTE_MAX_AGE_MS = 30_000;
const LAST_TRADE_MAX_AGE_MS = 60_000;
const CANDLE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const MAX_SPREAD_PCT = 0.15;
const VERCEL_ORIGIN = "https://ai-trading-pro-azure.vercel.app";
const GITHUB_API = "https://api.github.com/repos/Tontsa128/-ai-trading-pro";
const RAW_GITHUB = "https://raw.githubusercontent.com/Tontsa128/-ai-trading-pro/paper-data";

async function fetchJson(url, options = {}, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 8000);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: options.headers || { accept: "application/json" },
      signal: controller.signal,
      redirect: "error"
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return { data: await response.json(), receivedAtMs: Date.now() };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchBinanceJson(path, fetchImpl) {
  let lastError;
  for (const host of BINANCE_HOSTS) {
    try {
      return await fetchJson(host + path, { timeoutMs: 8000 }, fetchImpl);
    } catch (error) {
      lastError = error;
      if (/HTTP 418|HTTP 429/.test(String(error.message))) break;
    }
  }
  throw lastError || new Error("Binance Spot public API unavailable");
}

function parseClosedCandle(rows, nowMs) {
  if (!Array.isArray(rows)) throw new Error("Kline response is not an array");
  const closed = rows.filter(row => Array.isArray(row) && Number.isFinite(Number(row[6])) && Number(row[6]) <= nowMs);
  if (!closed.length) throw new Error("No closed 1h candle available");
  const row = closed[closed.length - 1];
  const candle = {
    openTime: Number(row[0]), open: Number(row[1]), high: Number(row[2]),
    low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]), closeTime: Number(row[6])
  };
  if (![candle.openTime,candle.open,candle.high,candle.low,candle.close,candle.volume,candle.closeTime].every(Number.isFinite) ||
      candle.openTime <= 0 || candle.open <= 0 || candle.high <= 0 || candle.low <= 0 || candle.close <= 0 || candle.volume < 0 ||
      candle.high < Math.max(candle.open,candle.close,candle.low) ||
      candle.low > Math.min(candle.open,candle.close,candle.high) ||
      candle.closeTime > nowMs) {
    throw new Error("Invalid closed Binance OHLCV candle");
  }
  return candle;
}

async function checkSymbol(symbol, nowMs, fetchImpl) {
  try {
    const [tickerResult, bookResult, candlesResult, tradesResult] = await Promise.all([
      fetchBinanceJson("/api/v3/ticker/24hr?symbol=" + symbol, fetchImpl),
      fetchBinanceJson("/api/v3/ticker/bookTicker?symbol=" + symbol, fetchImpl),
      fetchBinanceJson("/api/v3/klines?symbol=" + symbol + "&interval=1h&limit=2", fetchImpl),
      fetchBinanceJson("/api/v3/trades?symbol=" + symbol + "&limit=1", fetchImpl)
    ]);
    const ticker = tickerResult.data;
    const book = bookResult.data;
    const trades = tradesResult.data;
    const latestTrade = Array.isArray(trades) ? trades[0] : null;
    const price = Number(ticker && ticker.lastPrice);
    // 24h ticker closeTime is the rolling-window end, not the last trade time.
    // Read the latest public trade explicitly instead of misusing that field.
    const lastTradeTime = Number(latestTrade && latestTrade.time);
    const bid = Number(book && book.bidPrice);
    const ask = Number(book && book.askPrice);
    // Timestamp the completed snapshot after all responses have arrived.
    const checkedAtMs = Math.max(nowMs, Date.now());
    const observedAtMs = Math.max(tickerResult.receivedAtMs, bookResult.receivedAtMs);
    const quoteAgeMs = checkedAtMs - observedAtMs;
    const lastTradeAgeMs = checkedAtMs - lastTradeTime;
    if (![price,lastTradeTime,bid,ask,quoteAgeMs,lastTradeAgeMs].every(Number.isFinite) ||
        ticker.symbol !== symbol || book.symbol !== symbol ||
        price <= 0 || lastTradeTime <= 0 || lastTradeAgeMs < 0 || lastTradeAgeMs > LAST_TRADE_MAX_AGE_MS ||
        bid <= 0 || ask < bid || quoteAgeMs < 0 || quoteAgeMs > QUOTE_MAX_AGE_MS) {
      throw new Error("Invalid or stale Binance quote snapshot");
    }
    const candle = parseClosedCandle(candlesResult.data, checkedAtMs);
    const candleAgeMs = checkedAtMs - candle.closeTime;
    if (candleAgeMs < 0 || candleAgeMs > CANDLE_MAX_AGE_MS) {
      throw new Error("Latest closed 1h candle is stale or future-dated");
    }
    const spreadPct = ((ask - bid) / ((ask + bid) / 2)) * 100;
    return {
      symbol, status: "ok", price, bid, ask, spreadPct,
      spreadStatus: spreadPct <= MAX_SPREAD_PCT ? "within-threshold" : "above-threshold",
      quoteAgeMs, quoteObservedAtUtc: new Date(observedAtMs).toISOString(),
      lastTradeAgeMs, lastTradeTimeUtc: new Date(lastTradeTime).toISOString(),
      candleCloseTimeUtc: new Date(candle.closeTime).toISOString(),
      candleAgeMs, candleFresh: true, quoteFresh: true
    };
  } catch (error) {
    return { symbol, status: "error", error: String(error.message || error) };
  }
}

async function checkVercelApi(fetchImpl) {
  try {
    const result = await fetchJson(
      VERCEL_ORIGIN + "/api/market?endpoint=klines&symbol=BTCUSDT&interval=1h&limit=2",
      { timeoutMs: 8000 },
      fetchImpl
    );
    return { status: "ok", http: 200, observedAtUtc: new Date(result.receivedAtMs).toISOString() };
  } catch (error) {
    return { status: "error", error: String(error.message || error) };
  }
}

async function checkGithubActions(fetchImpl) {
  try {
    const result = await fetchJson(
      GITHUB_API + "/actions/runs?branch=main&per_page=30",
      { timeoutMs: 8000, headers: { accept: "application/vnd.github+json", "user-agent": "Rahasampo-Radar-Monitor" } },
      fetchImpl
    );
    const names = [
      "Trading engine tests",
      "Paper trading data collection (2-hour cycle)",
      "Forward signal quality evaluation",
      "Binance historical candle archive"
    ];
    const workflows = {};
    for (const name of names) {
      const latest = (result.data.workflow_runs || []).find(run => run.name === name);
      workflows[name] = latest ? {
        status: latest.status,
        conclusion: latest.conclusion,
        runNumber: latest.run_number,
        createdAtUtc: latest.created_at,
        url: latest.html_url
      } : { status: "missing", conclusion: null };
    }
    const failed = Object.values(workflows).some(item => item.status !== "completed" || item.conclusion !== "success");
    return { status: failed ? "degraded" : "ok", workflows };
  } catch (error) {
    return { status: "unknown", error: String(error.message || error) };
  }
}

async function checkPaperData(fetchImpl, nowMs) {
  const [paperResult, forwardResult] = await Promise.all([
    fetchJson(RAW_GITHUB + "/data/paper-state.json", { timeoutMs: 8000 }, fetchImpl),
    fetchJson(RAW_GITHUB + "/forward-test/summary.json", { timeoutMs: 8000 }, fetchImpl)
  ].map(p => p.catch(error => ({ error: String(error.message || error) }))));
  const paper = paperResult.data;
  const forward = forwardResult.data;
  const paperTime = paper && (paper.lastSuccessfulCycleAt || paper.lastCycleAt);
  const forwardTime = forward && forward.generatedAtUtc;
  const paperAgeMs = paperTime ? nowMs - Date.parse(paperTime) : null;
  const forwardAgeMs = forwardTime ? nowMs - Date.parse(forwardTime) : null;
  const paperFresh = Number.isFinite(paperAgeMs) && paperAgeMs >= 0 && paperAgeMs <= 3 * 60 * 60 * 1000;
  const forwardFresh = Number.isFinite(forwardAgeMs) && forwardAgeMs >= 0 && forwardAgeMs <= 2 * 60 * 60 * 1000;
  return {
    status: paperFresh && forwardFresh ? "ok" : "stale-or-unavailable",
    paper: paperResult.error ? { status: "unavailable", error: paperResult.error } : {
      status: paperFresh ? "fresh" : "stale",
      lastSuccessfulCycleAtUtc: paperTime || null, ageMs: Number.isFinite(paperAgeMs) ? paperAgeMs : null,
      cycles: Array.isArray(paper.cycles) ? paper.cycles.length : null,
      openPositions: paper.positions ? Object.keys(paper.positions).length : null,
      completedTrades: Array.isArray(paper.trades) ? paper.trades.length : null
    },
    forward: forwardResult.error ? { status: "unavailable", error: forwardResult.error } : {
      status: forwardFresh ? "fresh" : "stale",
      generatedAtUtc: forwardTime || null, ageMs: Number.isFinite(forwardAgeMs) ? forwardAgeMs : null,
      signals: Number.isFinite(forward.signalCount) ? forward.signalCount : null,
      maturedOutcomes: Number.isFinite(forward.maturedOutcomeCount) ? forward.maturedOutcomeCount : null
    }
  };
}

async function runMonitor(env, scheduledTime = Date.now(), fetchImpl = fetch) {
  if (!env || !env.MONITOR_DB) throw new Error("MONITOR_DB binding is missing");
  const scheduledAtMs = Number.isFinite(scheduledTime) ? scheduledTime : Date.now();
  const [markets, vercel, githubActions, paperData] = await Promise.all([
    Promise.all(SYMBOLS.map(symbol => checkSymbol(symbol, Date.now(), fetchImpl))),
    checkVercelApi(fetchImpl),
    checkGithubActions(fetchImpl),
    checkPaperData(fetchImpl, Date.now())
  ]);
  const allMarketsOk = markets.length === SYMBOLS.length && markets.every(item => item.status === "ok");
  const spreadWarnings = markets.filter(item => item.status === "ok" && item.spreadStatus === "above-threshold").map(item => item.symbol);
  const overallStatus = !allMarketsOk || vercel.status !== "ok"
    ? "critical"
    : githubActions.status !== "ok" || paperData.status !== "ok" || spreadWarnings.length
      ? "degraded" : "healthy";
  const report = {
    schema: 1,
    checkedAtUtc: new Date().toISOString(),
    scheduledForUtc: new Date(scheduledAtMs).toISOString(),
    overallStatus,
    source: "Binance public Spot REST, Vercel public market API, GitHub public Actions API and paper-data branch",
    markets, vercel, githubActions, paperData,
    spreadWarnings,
    safeguards: {
      noExchangeOrders: true,
      noPrivateExchangeCredentials: true,
      doesNotGenerateSignals: true,
      tradingEngineSignalGuardsRemainAuthoritative: true,
      maxSpreadPct: MAX_SPREAD_PCT,
      maxQuoteAgeMs: QUOTE_MAX_AGE_MS,
      maxLastTradeAgeMs: LAST_TRADE_MAX_AGE_MS,
      maxCandleAgeMs: CANDLE_MAX_AGE_MS
    }
  };
  await env.MONITOR_DB.prepare(
    "INSERT INTO monitor_runs (checked_at, overall_status, payload_json) VALUES (?, ?, ?)"
  ).bind(report.checkedAtUtc, overallStatus, JSON.stringify(report)).run();
  // Keep a bounded history so the Free D1 database cannot grow indefinitely.
  const retentionCutoff = new Date(Date.parse(report.checkedAtUtc) - 180 * 24 * 60 * 60 * 1000).toISOString();
  await env.MONITOR_DB.prepare(
    "DELETE FROM monitor_runs WHERE checked_at < ?"
  ).bind(retentionCutoff).run();
  return report;
}

async function readLatestMonitor(env) {
  if (!env || !env.MONITOR_DB) throw new Error("MONITOR_DB binding is missing");
  const row = await env.MONITOR_DB.prepare(
    "SELECT id, checked_at, overall_status, payload_json FROM monitor_runs ORDER BY id DESC LIMIT 1"
  ).first();
  if (!row) return null;
  let payload;
  try { payload = JSON.parse(row.payload_json); }
  catch { throw new Error("Stored monitor report is corrupt"); }
  return { id: row.id, checkedAtUtc: row.checked_at, overallStatus: row.overall_status, ...payload };
}

export { runMonitor, readLatestMonitor, checkSymbol, parseClosedCandle };
