"use strict";

/*
 * Strategy experiment backtests for the PAPER trader.
 *
 * Purpose (user instruction 2026-12-31): the strict profile produced
 * 0 trades in 170+ paper cycles, so no forward data exists to learn
 * from. This script backtests loosened gate variants on real Binance
 * history (public endpoints, no keys, no orders) so the experiment
 * profile that runs in the paper trader is chosen from measured
 * results instead of guessing. Losses are reported as-is; a variant
 * that loses in backtest is not dressed up as promising, and backtest
 * results never guarantee future returns.
 *
 * Method: per symbol, Engine.backtest over 1h bars with 4h/1d higher
 * series, paper execution assumptions (0.5% risk, 20% max exposure,
 * 0.10% fee + 0.05% slippage per side, 0.10% assumed spread, 30-bar
 * time exit). The paper cycle decides every 2h; the backtest decides
 * on every 1h bar, so trade counts are an upper bound. Results are
 * shown for the full window and the second half separately to expose
 * variants that only worked in the first half.
 */

global.window = global;
require("../public/trading-engine.js");
const Engine = global.TradingEngine;

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];
const VARIANTS = [
  { name: "strict (nykyinen)", profile: {} },
  { name: "rsi45-70", profile: { name: "rsi45-70", rsiLongMin: 45, rsiLongMax: 70, rsiShortMin: 30, rsiShortMax: 55 } },
  { name: "rsi45-70 ei-MACD", profile: { name: "rsi45-nomacd", rsiLongMin: 45, rsiLongMax: 70, rsiShortMin: 30, rsiShortMax: 55, requireMacd: false } },
  { name: "rsi45 ei-MACD vahv-jompi", profile: { name: "rsi45-nomacd-either", rsiLongMin: 45, rsiLongMax: 70, rsiShortMin: 30, rsiShortMax: 55, requireMacd: false, confirmation: "either" } },
  { name: "rsi45 ei-MACD vahv-4h", profile: { name: "rsi45-nomacd-4h", rsiLongMin: 45, rsiLongMax: 70, rsiShortMin: 30, rsiShortMax: 55, requireMacd: false, confirmation: "first" } },
  { name: "rsi40-72 ei-MACD ADX12 ei-DI vahv-jompi", profile: { name: "loose", rsiLongMin: 40, rsiLongMax: 72, rsiShortMin: 28, rsiShortMax: 60, requireMacd: false, adxMin: 12, requireDi: false, confirmation: "either" } },
  { name: "rsi45 ei-MACD vahv-jompi TP2.0/SL1.2", profile: { name: "rsi45-either-tp2", rsiLongMin: 45, rsiLongMax: 70, rsiShortMin: 30, rsiShortMax: 55, requireMacd: false, confirmation: "either", targetAtr: 2.0, stopAtr: 1.2 } },
  { name: "rsi45 ei-MACD vahv-jompi TP3.0/SL1.5", profile: { name: "rsi45-either-tp3", rsiLongMin: 45, rsiLongMax: 70, rsiShortMin: 30, rsiShortMax: 55, requireMacd: false, confirmation: "either", targetAtr: 3.0, stopAtr: 1.5 } },
  { name: "dippi RSI35-55 ei-MACD vahv-jompi", profile: { name: "dip", rsiLongMin: 35, rsiLongMax: 55, rsiShortMin: 45, rsiShortMax: 65, requireMacd: false, confirmation: "either" } },
  { name: "dippi RSI35-55 ei-MACD vahv-molemmat", profile: { name: "dip-both", rsiLongMin: 35, rsiLongMax: 55, rsiShortMin: 45, rsiShortMax: 65, requireMacd: false, confirmation: "both" } },
  { name: "rsi50-68 vahv-jompi (vain vahv höllennetty)", profile: { name: "strict-either", confirmation: "either" } },
  { name: "rsi45 ei-MACD ei-vahv", profile: { name: "rsi45-nomacd-none", rsiLongMin: 45, rsiLongMax: 70, rsiShortMin: 30, rsiShortMax: 55, requireMacd: false, confirmation: "none" } }
];

async function fetchKlines(symbol, interval, total) {
  const out = [];
  let endTime = Date.now();
  while (out.length < total) {
    const limit = Math.min(1000, total - out.length);
    const url = "https://data-api.binance.vision/api/v3/klines?symbol=" + symbol +
      "&interval=" + interval + "&limit=" + limit + "&endTime=" + endTime;
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status + " " + url);
    const rows = await res.json();
    if (!rows.length) break;
    out.unshift(...rows);
    endTime = Number(rows[0][0]) - 1;
    if (rows.length < limit) break;
  }
  return Engine.enrich(Engine.parseKlines(out, Date.now()));
}

function aggregate(results) {
  const trades = results.reduce((a, r) => a + r.count, 0);
  const wins = results.reduce((a, r) => a + r.wins, 0);
  const netPnl = results.reduce((a, r) => a + r.netPnl, 0);
  const grossWin = results.flatMap(r => r.trades).filter(t => t.pnl > 0).reduce((a, t) => a + t.pnl, 0);
  const grossLoss = Math.abs(results.flatMap(r => r.trades).filter(t => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0));
  return {
    trades, winRate: trades ? wins / trades * 100 : 0,
    netPnl, netPctOn6000: netPnl / 6000 * 100,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : 0),
    worstDrawdownPct: Math.max(...results.map(r => r.maxDrawdownPct))
  };
}

async function main() {
  const data = {};
  for (const symbol of SYMBOLS) {
    const [one, four, day] = await Promise.all([
      fetchKlines(symbol, "1h", 3000), fetchKlines(symbol, "4h", 1000), fetchKlines(symbol, "1d", 500)
    ]);
    data[symbol] = { one, four, day };
    console.error(symbol, "1h", one.length, new Date(one[0].time).toISOString(), "->", new Date(one[one.length - 1].time).toISOString());
  }
  const base = { capital: 1000, riskPct: 0.5, maxExposurePct: 20, feePct: 0.10, slippagePct: 0.05, assumedSpreadPct: 0.10, timeExitBars: 30 };
  const rows = [];
  for (const variant of VARIANTS) {
    const full = [], secondHalf = [];
    for (const symbol of SYMBOLS) {
      const { one, four, day } = data[symbol];
      const opts = { ...base, higherSeries: [four, day], profile: variant.profile };
      full.push(Engine.backtest(one, opts));
      secondHalf.push(Engine.backtest(one, { ...opts, startIndex: Math.floor(one.length / 2) }));
    }
    rows.push({ variant: variant.name, profile: variant.profile, full: aggregate(full), secondHalf: aggregate(secondHalf),
      perSymbol: Object.fromEntries(SYMBOLS.map((s, i) => [s, { trades: full[i].count, netPnl: +full[i].netPnl.toFixed(2) }])) });
  }
  console.log(JSON.stringify(rows, null, 2));
}

if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
module.exports = { VARIANTS, aggregate };
