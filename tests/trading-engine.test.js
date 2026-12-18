"use strict";
const assert = require("node:assert/strict");
global.window = global;
require("../trading-engine.js");
const E = global.TradingEngine;
assert.ok(E, "engine exposes its public API");

assert.equal(typeof E.explainCandle, "function", "engine exposes candle checklist evaluation for direct testing");
const macdFixture = {
  close: 95, ema200: 100, ema50: 98, ema9: 94, ema21: 96,
  macdHist: -0.0125, rsi: 40, adx: 30, pdi: 8, mdi: 20, volumeRatio: 0.8
};
const negativeMacdGate = E.explainCandle(macdFixture).bear.find(x => x.name.includes("MACD-histogrammi"));
assert.equal(negativeMacdGate.ok, true, "negative MACD histogram must pass the bearish MACD condition");
const positiveMacdGate = E.explainCandle({...macdFixture, macdHist: 0.0125}).bear.find(x => x.name.includes("MACD-histogrammi"));
assert.equal(positiveMacdGate.ok, false, "positive MACD histogram must fail the bearish MACD condition");
const zeroMacdGate = E.explainCandle({...macdFixture, macdHist: 0}).bear.find(x => x.name.includes("MACD-histogrammi"));
assert.equal(zeroMacdGate.ok, false, "zero MACD histogram is not strictly negative");


const fs = require("node:fs");
const path = require("node:path");
const dashboardSource = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
assert.ok(dashboardSource.includes("higherSeries:higher"),
  "dashboard backtest passes its 4h and 1d series into the strategy engine");
assert.ok(!dashboardSource.includes("Testi ei vielä käytä live-signaalin korkeampien aikavälien vahvistuksia."),
  "dashboard must not claim higher-timeframe confirmation is missing when it is passed to backtest");
assert.ok(dashboardSource.includes("startIndex:splitIndex") && dashboardSource.includes("viimeiset 30 %"),
  "dashboard separates the last 30% of history as a holdout test window");
assert.ok(!/Paper Trading|Paper-Treidaus|paper-data\/data\/latest-report|fastPaperRefresh/i.test(dashboardSource),
  "production dashboard must not render demo/paper-trading panels");
assert.ok(dashboardSource.includes('id="interval"') && dashboardSource.includes("<option selected>5m</option>"),
  "production dashboard keeps the 5-minute default interval");
const liveDashboardSource = fs.readFileSync(path.join(__dirname, "../public/live-dashboard.js"), "utf8");
assert.ok(liveDashboardSource.includes('var n = function (v) { if (v == null || v === "") return null; var x = Number(v); return Number.isFinite(x) ? x : null; }'),
  "live market values reject missing and non-finite numbers instead of silently treating them as zero");

assert.ok(dashboardSource.includes("x.detail"),
  "live signal checklist displays numeric diagnostic details");



const now = 50000;
const candle = (t, closeTime, open, high, low, close, volume) =>
  [t, String(open), String(high), String(low), String(close), String(volume), closeTime];
const parsed = E.parseKlines([
  candle(100, 1000, 100, 102, 99, 101, 20),
  candle(200, 60000, 101, 103, 100, 102, 25)
], now);
assert.equal(parsed.length, 1, "unfinished candles are excluded");
assert.equal(parsed[0].close, 101);
const duplicateDiagnostics = E.parseKlinesWithDiagnostics([
  candle(100, 1000, 100, 102, 99, 101, 20),
  candle(100, 1000, 100, 102, 99, 101, 20)
], now);
assert.equal(duplicateDiagnostics.dropped.duplicate, 1,
  "duplicate closed candles are counted rather than silently hidden");
const malformedTimestampDiagnostics = E.parseKlinesWithDiagnostics([
  [100, "100", "110", "95", "105", "1"]
], now);
assert.equal(malformedTimestampDiagnostics.dropped.invalid, 1,
  "a malformed row without a close timestamp is invalid, not a harmless unfinished candle");
const outOfOrderDiagnostics = E.parseKlinesWithDiagnostics([
  candle(100, 1000, 100, 102, 99, 101, 20),
  candle(300, 3000, 101, 103, 100, 102, 25),
  candle(200, 2000, 102, 104, 101, 103, 25)
], now);
assert.equal(outOfOrderDiagnostics.dropped.outOfOrder, 1,
  "out-of-order source candles are not silently sorted into a valid series");
assert.equal(E.checkCandleContinuity(outOfOrderDiagnostics.bars, 100).ok, false,
  "dropping an out-of-order candle leaves a continuity failure");

function makeBars(length, breakAfter) {
  const bars = [];
  let prior = 100;
  for (let i = 0; i < length; i++) {
    let close = 100 + i * 0.035 + Math.sin(i / 6) * 0.5 + Math.sin(i / 19) * 0.15;
    if (breakAfter !== undefined && i >= breakAfter) close *= 1.8;
    const open = prior;
    const high = Math.max(open, close) + Math.max(close * 0.0015, 0.02);
    const low = Math.min(open, close) - Math.max(close * 0.0015, 0.02);
    bars.push({time: 1700000000000 + i * 300000, closeTime: 1700000299999 + i * 300000,
      open: open, high: high, low: low, close: close, volume: 100 + 10 * (1 + Math.sin(i * 1.3))});
    prior = close;
  }
  return bars;
}
const raw = makeBars(520);
const full = E.enrich(raw);
assert.equal(full.length, 520);
assert.equal(typeof E.analyzeSeriesAt, "function", "point-in-time analyzer is exported for diagnostics");
assert.equal(E.analyzeSeriesAt(full, 300, true).bar.close, full[300].close, "point-in-time analysis reads only the requested historical candle");
assert.ok(Number.isFinite(full[400].ema200), "EMA 200 is computed");
assert.ok(Number.isFinite(full[400].atr) && full[400].atr > 0, "ATR is positive");
assert.ok(full[400].rsi >= 0 && full[400].rsi <= 100, "RSI stays within [0,100]");
assert.ok(Number.isFinite(full[400].adx), "ADX is finite after warm-up");
assert.throws(() => E.analyzeSeries(full.slice(0, 100)), /vähintään 220/, "short history fails closed");

const changedFuture = E.enrich(makeBars(520, 301));
assert.equal(full[300].ema200, changedFuture[300].ema200, "future data cannot change a prior EMA");
assert.equal(full[300].rsi, changedFuture[300].rsi, "future data cannot change a prior RSI");

const analysed = E.analyzeSeries(full);
const opts = {capital: 1000, riskPct: 0.5, maxExposurePct: 25, feePct: 0.1, slippagePct: 0.05};
const signal = E.makeSignal(analysed, [analysed, analysed],
  {price: analysed.bar.close, closeTime: Date.now(), bid: 100, ask: 100.01}, opts);
assert.ok(["BUY", "SELL", "WAIT"].includes(signal.direction), "signal is a known enum");
assert.ok(signal.passed <= signal.total && signal.passed >= 0, "checklist count is coherent");
assert.equal(E.evaluateSignal, E.makeSignal, "legacy and shared evaluator names point to one function");
assert.ok(signal.checklist.every(x => ["Data OK", "Trendi", "Ajoitus"].includes(x.group)), "signal checklist is grouped");
const emaPriceCheck = signal.checklist.find(x => x.name.startsWith("Hinta EMA 200:n"));
const ema50Check = signal.checklist.find(x => x.name.startsWith("EMA 50 EMA 200:n"));
const ema9Check = signal.checklist.find(x => x.name.startsWith("EMA 9 EMA 21:n"));
assert.ok(emaPriceCheck.detail.includes(analysed.bar.close > analysed.bar.ema200 ? "yläpuolella" : "alapuolella"),
  "EMA 200 explanation must derive its direction from the actual close/EMA comparison");
assert.ok(ema50Check.detail.includes(analysed.bar.ema50 > analysed.bar.ema200 ? "yläpuolella" : "alapuolella"),
  "EMA 50 explanation must derive its direction from the actual EMA comparison");
assert.ok(ema9Check.detail.includes(analysed.bar.ema9 > analysed.bar.ema21 ? "yläpuolella" : "alapuolella"),
  "EMA 9 explanation must derive its direction from the actual EMA comparison");
const emaDistanceCheck = signal.checklist.find(x => x.name === "Hinta ei ole liian kaukana EMA 21:stä");
assert.ok(emaDistanceCheck.detail.includes(emaDistanceCheck.ok ? "ehto täyttyy" : "ehto ei täyty"),
  "EMA 21 explanation must reflect the same boolean as its checkmark");
assert.ok(signal.checklist.some(x => x.name.startsWith("RSI ") && x.detail.includes("RSI (14) =")),
  "RSI checklist row must display its measured value");
assert.ok(signal.checklist.some(x => x.name.startsWith("ADX ") && x.detail.includes("ADX (14) =") && x.detail.includes("DI+")),
  "ADX checklist row must display ADX and directional-index values");
const expectedSide = signal.direction === "BUY" ? "BUY" : signal.direction === "SELL" ? "SELL" : analysed.checks.bias === "bear" ? "SELL" : analysed.checks.bias === "bull" ? "BUY" : analysed.checks.bearN > analysed.checks.bullN ? "SELL" : "BUY";
assert.ok(signal.checklist.filter(x => x.group === "Trendi").every(x => x.direction === expectedSide), "checklist direction follows EMA trend bias before score fallback");
assert.ok(signal.checklist.some(x => x.name.includes("0,5×")), "volume gate uses the calibrated 0.5x threshold");
const spreadGate = signal.checklist.find(x => x.name.startsWith("Osto/myyntihajonta"));
assert.ok(spreadGate, "spread gate is visible in the checklist");
assert.equal(spreadGate.ok, true, "spread below 0.15% must pass");
assert.ok(Math.abs(signal.spreadPct - ((100.01 - 100) / ((100.01 + 100) / 2) * 100)) < 1e-9,
  "spread percentage uses the bid/ask midpoint");
const wideSpreadSignal = E.evaluateSignal(analysed, [analysed, analysed],
  {price: analysed.bar.close, closeTime: Date.now(), bid: 100, ask: 100.2}, opts);
const wideSpreadGate = wideSpreadSignal.checklist.find(x => x.name.startsWith("Osto/myyntihajonta"));
assert.equal(wideSpreadGate.ok, false, "spread above 0.15% must fail closed");
assert.ok(wideSpreadSignal.blockingReasons.some(x => x.includes("0,15 %")),
  "failed spread gate explains the configured limit");

const bearRaw = [];
let previousBearClose = 200;
for (let i = 0; i < 520; i++) {
  const close = 200 - i * 0.1 + Math.sin(i / 6) * 0.5;
  const open = previousBearClose;
  const high = Math.max(open, close) + 0.2;
  const low = Math.min(open, close) - 0.2;
  bearRaw.push({time:1700000000000+i*300000,closeTime:1700000299999+i*300000,
    open,high,low,close,volume:100+10*(1+Math.sin(i*1.3))});
  previousBearClose = close;
}
const bearAnalysis = E.analyzeSeries(E.enrich(bearRaw));
assert.equal(bearAnalysis.checks.bias, "bear", "synthetic falling market has bearish EMA bias");
const bearSignal = E.evaluateSignal(bearAnalysis, [bearAnalysis, bearAnalysis],
  {price:bearAnalysis.bar.close,closeTime:Date.now(),bid:bearAnalysis.bar.close*0.9999,
    ask:bearAnalysis.bar.close*1.0001}, opts);
const bearVolumeGate = bearSignal.checklist.find(x => x.group === "Trendi" && x.name.includes("Volyymi"));
assert.ok(bearVolumeGate, "bearish checklist includes its volume condition");
assert.ok(bearVolumeGate.name.includes("0,5×"), "bearish checklist label uses the same 0.5x threshold as signal logic");
assert.equal(bearVolumeGate.ok,
  Number.isFinite(bearAnalysis.bar.volumeRatio) && bearAnalysis.bar.volumeRatio >= 0.5,
  "bearish checklist result uses the same 0.5x volume gate as signal logic");
const lowVolumeBar = {...bearAnalysis.bar, volumeRatio: 0.43};
const lowVolumeMain = {...bearAnalysis, bar: lowVolumeBar, checks: E.explainCandle(lowVolumeBar)};
const lowVolumeSignal = E.evaluateSignal(lowVolumeMain, [bearAnalysis, bearAnalysis],
  {price:lowVolumeBar.close,closeTime:Date.now(),bid:lowVolumeBar.close*0.9999,ask:lowVolumeBar.close*1.0001}, opts);
assert.ok(lowVolumeSignal.blockingReasons.some(x => x.includes("Volyymi 0,43×") && x.includes("vaatimus ≥ 0,50×")),
  "volume blocker states the measured ratio and the required minimum");

const extendedMain = {...analysed, overextended:true};
const extendedSignal = E.evaluateSignal(extendedMain, [analysed, analysed],
  {price:analysed.bar.close,closeTime:Date.now(),bid:analysed.bar.close*0.9999,ask:analysed.bar.close*1.0001}, opts);
assert.ok(extendedSignal.blockingReasons.some(x => x.includes("Hinta on liian kaukana EMA 21:stä") && x.includes("ehto ei täyty")),
  "failed EMA-distance gate is described as a failure, not as a satisfied condition");
const invalidIndicatorBars = full.map((bar, index) => index === full.length - 1 ? {...bar, ema21: NaN, atr: NaN, atrPct: NaN} : bar);
const invalidIndicatorMain = E.analyzeSeries(invalidIndicatorBars);
assert.equal(invalidIndicatorMain.overextended, true, "missing EMA21 or ATR must fail the distance gate closed");
assert.equal(invalidIndicatorMain.highVolatility, true, "missing ATR percentage must fail the volatility gate closed");
const volatileMain = {...analysed, highVolatility:true, bar:{...analysed.bar,atrPct:4.2}};
const volatileSignal = E.evaluateSignal(volatileMain, [analysed, analysed],
  {price:analysed.bar.close,closeTime:Date.now(),bid:analysed.bar.close*0.9999,ask:analysed.bar.close*1.0001}, opts);
assert.ok(volatileSignal.blockingReasons.some(x => x.includes("ATR-volatiliteetti 4,20 %") && x.includes("ehto ei täyty")),
  "high ATR volatility blocker displays the measured value and explicit failure");

assert.ok(lowVolumeSignal.blockingReasons.every(x => !x.includes("neutral")),
  "visible blocker explanations use Finnish trend terminology rather than raw neutral enums");

assert.equal(analysed.support, Math.min(...full.slice(-31, -1).map(x => x.low)), "support excludes the current candle");
assert.equal(analysed.resistance, Math.max(...full.slice(-31, -1).map(x => x.high)), "resistance excludes the current candle");
assert.ok(Array.isArray(signal.blockingReasons), "signal exposes failed conditions for diagnosis");
assert.equal(signal.trendBias, analysed.checks.bias, "signal exposes the main timeframe trend bias");
const historicalSignal = E.evaluateSignal(analysed, [analysed, analysed],
  {price: analysed.bar.close, closeTime: 1, bid: 100, ask: 100.01}, {...opts, historical: true});
assert.equal(historicalSignal.priceAgeMs, 0, "historical evaluation does not fail the live freshness gate");
const stale = E.makeSignal(analysed, [analysed, analysed],
  {price: analysed.bar.close, closeTime: Date.now() - 10 * 60 * 1000, bid: 100, ask: 100.01}, opts);
assert.equal(stale.direction, "WAIT", "stale market data must force WAIT");
if (signal.direction === "BUY") assert.ok(signal.qty > 0, "a buy has a positive risk-sized quantity");
if (signal.direction === "SELL") assert.equal(signal.qty, 0, "spot sell size is never invented without holdings");

const bt = E.backtest(full, opts);
assert.equal(bt.count, 0, "backtest without higher-timeframe data fails closed");
assert.ok(Number.isFinite(bt.netPnl) && Number.isFinite(bt.maxDrawdownPct), "backtest metrics are finite");
const alignedBt = E.backtest(full, {...opts, higherSeries: [full, full]});
assert.ok(Number.isFinite(alignedBt.netPnl) && Number.isFinite(alignedBt.maxDrawdownPct), "aligned backtest metrics are finite");

assert.deepEqual(E.resolveLongExit(
  {open: 95, high: 97, low: 94, close: 96}, 98, 103),
  {price: 95, cause: "Stop-loss gap"},
  "a gap below the stop must not be filled optimistically at the stop level");
assert.deepEqual(E.resolveLongExit(
  {open: 104, high: 106, low: 103, close: 105}, 98, 103),
  {price: 103, cause: "Tavoite"},
  "an opening gap beyond the target is filled conservatively at the target");
assert.deepEqual(E.resolveLongExit(
  {open: 100, high: 104, low: 97, close: 101}, 98, 103),
  {price: 98, cause: "Stop-first ambiguous candle"},
  "if both barriers are touched within an OHLC bar, stop wins conservatively");
assert.deepEqual(E.resolveLongExit(
  {open: 100, high: 101, low: 99, close: 100}, 98, 103),
  null, "a candle that touches neither barrier should not create an exit");
assert.equal(E.resolveLongExit(
  {open: NaN, high: 104, low: 99}, 98, 103), null,
  "invalid OHLC data cannot create an exit");

assert.ok(Math.abs(E.estimatePerSideFriction(0.10, 0.05, 0.10) - 0.002) < 1e-12,
  "risk/backtest friction must include fee, slippage and half of the estimated spread per side");
assert.ok(Math.abs(E.estimateRoundTripFriction(0.10, 0.05, 0.10) - 0.004) < 1e-12,
  "round-trip cost must equal 0.40% when 0.10% fee and 0.05% slippage apply per side plus 0.10% full spread");
assert.ok(Number.isFinite(signal.roundTripCostPerUnit) && Number.isFinite(signal.rewardCostRatio),
  "live signal exposes its estimated round-trip costs and target-to-cost ratio");
const expensiveSignal = E.evaluateSignal(analysed, [analysed, analysed],
  {price: analysed.bar.close, closeTime: Date.now(), bid: analysed.bar.close * 0.9999, ask: analysed.bar.close * 1.0001},
  {...opts, feePct: 0.50, slippagePct: 0.20});
assert.equal(expensiveSignal.costRewardOk, false,
  "a target that does not clear 1.5 times estimated round-trip costs must be blocked");
assert.ok(Math.abs(E.estimatePerSideFriction(0.10, 0.05, 0) - 0.0015) < 1e-12,
  "explicit zero assumed spread must be respected instead of replaced with a default");
assert.ok(E.estimatePerSideFriction(0.10, 0.05, 0.10) >
  E.estimatePerSideFriction(0.10, 0.05, 0),
  "wider estimated spread must reduce backtest net returns and increase risk estimates");



assert.equal(alignedBt.startIndex, 220, "full-history backtest preserves the default warm-up period");
const holdoutStart = 400;
const holdoutBt = E.backtest(full, {...opts, higherSeries: [full, full], startIndex: holdoutStart});
assert.equal(holdoutBt.startIndex, holdoutStart, "backtest supports an explicit holdout start index");
assert.ok(holdoutBt.trades.every(t => t.entryTime >= full[holdoutStart + 1].time),
  "holdout trades cannot be opened before the holdout window");
assert.ok(holdoutBt.trades.every(t => t.exitTime > t.entryTime), "holdout trades still exit after entry");
assert.ok(alignedBt.trades.every(t => Number.isFinite(t.pnl) && t.entryTime < t.exitTime), "backtest trades have valid timing and P/L");
function makeFastReactionSeries(lastBar, count) {
  const bars = [];
  const size = count || 40;
  for (let i = 0; i < size; i++) {
    bars.push({
      time: 1701000000000 + i * 60000,
      closeTime: 1701000059999 + i * 60000,
      open: 100, high: 101, low: 99, close: 100, volume: 100
    });
  }
  if (lastBar) {
    const i = bars.length;
    bars.push(Object.assign({
      time: 1701000000000 + i * 60000,
      closeTime: 1701000059999 + i * 60000
    }, lastBar));
  }
  return E.enrich(bars);
}

assert.equal(typeof E.fastReaction, "function", "engine exports the fast candle-reaction scorer");
const fastBuy = E.fastReaction(makeFastReactionSeries({
  open:100, high:102, low:99.9, close:102, volume:200
}));
assert.equal(fastBuy.signal, "NOPEA OSTA", "strong green live candle crosses the buy threshold");
assert.equal(fastBuy.score, 84, "buy score adds candle body, EMA, breakout and volume points");
assert.ok(fastBuy.notes.some(x => x.includes("EMA9")), "buy signal reports its EMA reason");
assert.ok(fastBuy.notes.some(x => x.includes("Volyymi")), "buy signal reports its volume reason");

const fastSell = E.fastReaction(makeFastReactionSeries({
  open:100, high:100.1, low:97.5, close:98, volume:200
}));
assert.equal(fastSell.signal, "NOPEA MYY", "strong red live candle crosses the sell threshold");
assert.equal(fastSell.score, -84, "sell score mirrors buy scoring");
assert.ok(fastSell.notes.some(x => x.includes("breakdown")), "sell signal reports the new short-term low");

const fastWait = E.fastReaction(makeFastReactionSeries({
  open:100, high:101, low:99, close:100, volume:100
}));
assert.equal(fastWait.signal, "EI", "doji with no qualifying conditions stays neutral");
assert.equal(fastWait.score, 0, "neutral candle produces no points");
assert.equal(E.fastReaction(makeFastReactionSeries(null, 20)).signal, "EI",
  "fast reaction fails closed when candle history is too short");

const invalidFastBars = makeFastReactionSeries({
  open:100, high:102, low:99.9, close:102, volume:200
});
invalidFastBars[invalidFastBars.length - 1].close = NaN;
assert.equal(E.fastReaction(invalidFastBars).signal, "EI",
  "invalid live candle data must not generate a trading signal");

const liveEngineSource = fs.readFileSync(path.join(__dirname, "../trading-engine.js"), "utf8");
const publicLiveEngineSource = fs.readFileSync(path.join(__dirname, "../public/trading-engine.js"), "utf8");
assert.ok(liveEngineSource.includes("fastReaction:TradingEngine.fastReaction(s)"),
  "live candle scoring is wired into the browser live layer");
assert.ok(liveEngineSource.includes('fast.signal==="NOPEA OSTA"') &&
  liveEngineSource.includes('fast.signal==="NOPEA MYY"'),
  "fast buy/sell thresholds can drive the live signal label");
assert.ok(liveEngineSource.includes("liveReactionNotes"),
  "live signal exposes the reasons behind the fast candle score");

// Regression: explicit zero risk/exposure must not fall back to defaults,
// missing confirmation/market data must fail closed, and duplicate
// candles must not double-count an interval.
{
  const bars = [];
  let prior = 100;
  for (let i = 0; i < 274; i++) {
    const close = 100 + i * 0.01 + Math.sin(i / 3) * 0.2;
    bars.push({time: i * 3600000, closeTime: i * 3600000 + 3599999, open: prior,
      high: Math.max(prior, close) + 0.15, low: Math.min(prior, close) - 0.15,
      close, volume: 100});
    prior = close;
  }
  const enriched = E.enrich(bars);
  const analysis = E.analyzeSeries(enriched);
  const market = {price: analysis.bar.close, bid: analysis.bar.close * 0.9999,
    ask: analysis.bar.close * 1.0001, closeTime: Date.now()};
  const buy = E.evaluateSignal(analysis, [analysis, analysis], market,
    {capital: 1000, riskPct: 0.5, maxExposurePct: 20, feePct: 0.1, slippagePct: 0.05});
  assert.equal(buy.direction, "BUY", "gentle uptrend fixture passes every gate");
  assert.ok(buy.qty > 0, "buy quantity is positive with normal risk settings");
  assert.equal(E.evaluateSignal(analysis, [analysis, analysis], market,
    {capital: 1000, riskPct: 0, maxExposurePct: 20}).qty, 0,
    "riskPct 0 means no position, not the 0.5% default");
  assert.equal(E.evaluateSignal(analysis, [analysis, analysis], market,
    {capital: 1000, riskPct: 0.5, maxExposurePct: 0}).qty, 0,
    "maxExposurePct 0 means no position, not the 25% default");
  assert.equal(E.evaluateSignal(analysis, undefined, market, {}).direction, "WAIT",
    "missing higher-timeframe data fails closed instead of throwing");
  assert.equal(E.evaluateSignal(analysis, [analysis, analysis], undefined, {}).direction, "WAIT",
    "missing market data fails closed instead of throwing");
  assert.equal(E.backtest(enriched,
    {capital: 1000, riskPct: 0, higherSeries: [enriched, enriched]}).count, 0,
    "backtest with riskPct 0 takes no trades");
  assert.equal(E.evaluateSignal(analysis, [analysis, analysis],
    {price: NaN, bid: market.bid, ask: market.ask, closeTime: Date.now()}, {}).direction, "WAIT",
    "missing live price must not produce BUY");
  assert.equal(E.evaluateSignal(analysis, [analysis, analysis],
    {price: analysis.bar.close / 2, bid: market.bid / 2, ask: market.ask / 2, closeTime: Date.now()}, {}).direction, "WAIT",
    "price crashed far from the analysed close must not produce BUY");
  assert.equal(E.evaluateSignal(analysis, [analysis, analysis],
    {...market, closeTime: Date.now() + 20000}, {}).direction, "WAIT",
    "quote timestamp 20s in the future is invalid");
  assert.ok(Object.isFrozen(E.defaults), "exported defaults cannot mutate engine config");
  const duplicated = E.parseKlines([
    [0, "100", "101", "99", "100.5", "10", 3599999],
    [0, "100", "101", "99", "100.5", "10", 3599999],
    [3600000, "100.5", "102", "100", "101.5", "10", 7199999]
  ], 20000000);
  assert.equal(duplicated.length, 2, "duplicate candles are de-duplicated");
}

console.log("OK: market-data filtering, indicators, no-lookahead check, signal gates and risk-aware backtest.");

assert.ok(liveDashboardSource.includes('momentumText = s && Number.isFinite(s.momentum)'), "missing momentum must render as an em dash without a plus sign");
assert.ok(liveDashboardSource.includes('d.e === "bookTicker" || (d.s === state.symbol && d.b != null && d.a != null'), "bookTicker payloads without event type must populate bid/ask");

assert.match(publicLiveEngineSource, /rawPriceAgeMs<0&&rawPriceAgeMs>=-5000\?0:rawPriceAgeMs/, "small clock skew is normalized but future timestamps beyond 5s remain invalid");
assert.match(liveEngineSource, /rawPriceAgeMs<0&&rawPriceAgeMs>=-5000\?0:rawPriceAgeMs/, "server/test engine uses the same 5-second clock-skew guard as the browser engine");


// Live support/resistance clearance and checklist explanation must use the same current reference price.
const liveReferencePrice = bearAnalysis.bar.close + bearAnalysis.bar.atr * 0.8;
const liveReferenceSignal = E.evaluateSignal(bearAnalysis, [bearAnalysis, bearAnalysis], {
  price: liveReferencePrice, closeTime: Date.now(),
  bid: liveReferencePrice * 0.9999, ask: liveReferencePrice * 1.0001
}, opts);
assert.ok(Math.abs(liveReferenceSignal.supportDistanceAtr -
  (liveReferencePrice - bearAnalysis.support) / bearAnalysis.bar.atr) < 1e-9,
  "support clearance must be computed from the same live reference price shown in the checklist");
const supportDetail = liveReferenceSignal.checklist.find(x => x.name.includes("Myynnille tilaa tukeen"));
assert.ok(supportDetail && supportDetail.detail.includes("Viitehinta") &&
  supportDetail.detail.includes("Tukea") && supportDetail.detail.includes("hintaero"),
  "support detail must show the reference price, support level and the matching price difference");

// 4h and 1d are the required confirmation intervals; 1h is contextual, not an extra gate.
const noDailyConfirmation = E.evaluateSignal(bearAnalysis, [
  {...bearAnalysis, checks: {...bearAnalysis.checks, bias: "bear"}},
  {...bearAnalysis, checks: {...bearAnalysis.checks, bias: "bear"}},
  {...bearAnalysis, checks: {...bearAnalysis.checks, bias: "bull"}}
], {price: bearAnalysis.bar.close, closeTime: Date.now(),
  bid: bearAnalysis.bar.close * 0.9999, ask: bearAnalysis.bar.close * 1.0001}, opts);
assert.equal(noDailyConfirmation.direction, "WAIT",
  "a bullish daily trend must block a bearish signal even when 1h and 4h are bearish");
const confirmedWithOneHourContext = E.evaluateSignal(bearAnalysis, [
  {...bearAnalysis, checks: {...bearAnalysis.checks, bias: "bull"}},
  {...bearAnalysis, checks: {...bearAnalysis.checks, bias: "bear"}},
  {...bearAnalysis, checks: {...bearAnalysis.checks, bias: "bear"}}
], {price: bearAnalysis.bar.close, closeTime: Date.now(),
  bid: bearAnalysis.bar.close * 0.9999, ask: bearAnalysis.bar.close * 1.0001}, opts);
assert.equal(confirmedWithOneHourContext.checklist.find(x => x.name.includes("Kaksi suurempaa aikaväliä")).ok, true,
  "1h context must not block when required 4h and 1d trends agree");

assert.ok(dashboardSource.includes('getBars(symbol,"1h",500)') &&
  dashboardSource.includes('getBars(symbol,"4h",500)') &&
  dashboardSource.includes('getBars(symbol,"1d",500)'),
  "main dashboard fetches 1h, 4h and 1d confirmation data explicitly");
assert.ok(dashboardSource.includes('bar.closeTime<=snapshotCloseTime'),
  "main dashboard aligns higher-timeframe candles to the selected candle close");
assert.ok(liveDashboardSource.includes('Promise.all(allTimeframes.map') &&
  liveDashboardSource.includes('Math.min.apply(null, latestScalpCloses)') &&
  liveDashboardSource.includes('bar.closeTime <= scalpSnapshot') &&
  liveDashboardSource.includes('TradingEngine.evaluateSignal(main, higher'),
  "live technical cards align one snapshot while the primary decision uses the canonical selected-interval engine");

// --- Near-miss labelling, candle continuity, dropped-candle diagnostics,
// breakeven cost math, backtest cost stress and EMA200 window stability ---
{
  const bars = [];
  let prior = 100;
  for (let i = 0; i < 274; i++) {
    const close = 100 + i * 0.01 + Math.sin(i / 3) * 0.2;
    bars.push({time: i * 3600000, closeTime: i * 3600000 + 3599999, open: prior,
      high: Math.max(prior, close) + 0.15, low: Math.min(prior, close) - 0.15,
      close, volume: 100});
    prior = close;
  }
  const enriched = E.enrich(bars);
  const analysis = E.analyzeSeries(enriched);
  const market = {price: analysis.bar.close, bid: analysis.bar.close * 0.9999,
    ask: analysis.bar.close * 1.0001, closeTime: Date.now()};
  const buy = E.evaluateSignal(analysis, [analysis, analysis], market,
    {capital: 1000, riskPct: 0.5, maxExposurePct: 20, feePct: 0.1, slippagePct: 0.05});
  assert.equal(buy.direction, "BUY");
  assert.equal(buy.nearMiss, false, "an actual BUY is never a near-miss");
  assert.equal(buy.failedGateCount, buy.total - buy.passed);
  assert.equal(buy.blockingCheckNames.length, buy.failedGateCount);
  const wideSpread = E.evaluateSignal(analysis, [analysis, analysis],
    {...market, bid: analysis.bar.close * 0.999, ask: analysis.bar.close * 1.001},
    {capital: 1000, riskPct: 0.5, maxExposurePct: 20, feePct: 0.1, slippagePct: 0.05});
  assert.equal(wideSpread.direction, "WAIT", "wide spread still blocks the trade");
  assert.equal(wideSpread.failedGateCount, 1);
  assert.equal(wideSpread.nearMiss, true,
    "WAIT with bullish bias and one failed gate is a near-miss");
  assert.equal(wideSpread.nearMissDirection, "BUY");
  assert.deepEqual(wideSpread.blockingCheckNames, ["Osto/myyntihajonta enintään 0,15 %"]);

  // Continuity: contiguous passes, a missing candle fails closed both with
  // an explicit interval and with the interval inferred from the series.
  assert.equal(E.checkCandleContinuity(bars, 3600000).ok, true);
  assert.equal(E.checkCandleContinuity(bars).ok, true, "interval is inferred when not given");
  const gapped = bars.filter((_, i) => i !== 270);
  const gapCheck = E.checkCandleContinuity(gapped, 3600000);
  assert.equal(gapCheck.ok, false, "a missing candle must fail continuity");
  assert.equal(gapCheck.gaps.length, 1);
  assert.equal(gapCheck.gaps[0].type, "gap");
  assert.equal(gapCheck.gaps[0].missingCandles, 1);
  assert.equal(E.checkCandleContinuity(gapped).ok, false,
    "inferred interval also detects the gap");
  const duplicated = [...bars.slice(0, 100), bars[99], ...bars.slice(100)];
  assert.equal(E.checkCandleContinuity(duplicated, 3600000).ok, false,
    "duplicate timestamps fail continuity");
  assert.equal(E.checkCandleContinuity(bars.slice(0, 1), 3600000).ok, false,
    "a single candle cannot prove continuity");
  assert.equal(E.checkCandleContinuity([], 3600000).ok, false);

  // Dropped-candle diagnostics count each reason without changing bars.
  const diag = E.parseKlinesWithDiagnostics([
    [0, "100", "101", "99", "100.5", "10", 3599999],
    [0, "100", "101", "99", "100.5", "10", 3599999],
    [3600000, "100.5", "102", "100", "101.5", "10", 7199999],
    [7200000, "bad", "102", "100", "101.5", "10", 10799999],
    [10800000, "101", "102", "100", "101.5", "10", 99999999999]
  ], 20000000);
  assert.equal(diag.bars.length, 2);
  assert.deepEqual(diag.dropped, {unfinished: 1, invalid: 1, duplicate: 1, outOfOrder: 0, total: 3});
  assert.equal(diag.received, 5);

  // Breakeven barrier math (fast-paper target/stop audit numbers).
  const audit = E.breakevenMath(0.65, 0.40, 0.40);
  assert.ok(Math.abs(audit.netWinPct - 0.25) < 1e-9);
  assert.ok(Math.abs(audit.netLossPct - 0.80) < 1e-9);
  assert.ok(Math.abs(audit.breakevenWinRatePct - 76.19) < 0.01,
    "0.65% target, 0.40% stop and 0.40pp friction need about 76% wins");
  assert.ok(Math.abs(E.breakevenMath(0.65, 0.40, 0.30).breakevenWinRatePct - 66.67) < 0.01);
  assert.equal(E.breakevenMath(0.30, 0.40, 0.40).breakevenWinRatePct, null,
    "a target below round-trip friction can never break even");
  assert.equal(E.breakevenMath(NaN, 0.40, 0.40), null, "invalid inputs fail closed");
  assert.equal(E.breakevenMath(0.65, 0, 0.40), null);

  // Backtest cost stress: multiplier scales fee, slippage and assumed
  // spread; defaults preserve the previous behaviour.
  const stressed = E.backtest(full, {...opts, higherSeries: [full, full], costMultiplier: 3});
  assert.equal(stressed.costMultiplier, 3);
  assert.ok(Math.abs(stressed.effectiveFeePct - opts.feePct * 3) < 1e-9);
  assert.ok(Math.abs(stressed.roundTripCostPct - alignedBt.roundTripCostPct * 3) < 1e-9,
    "3x stress triples the round-trip cost percentage");
  assert.equal(alignedBt.costMultiplier, 1, "default cost multiplier is 1");
  assert.equal(alignedBt.timeExitBars, 30, "default time exit stays 30 bars");
  assert.equal(E.backtest(full, {...opts, higherSeries: [full, full],
    costMultiplier: NaN}).costMultiplier, 1, "invalid multiplier falls back to 1x");
  const windowed = E.backtest(full, {...opts, higherSeries: [full, full],
    startIndex: 220, endIndex: 300});
  assert.equal(windowed.endIndex, 300);
  assert.ok(windowed.trades.every(t => t.entryTime <= full[300].time),
    "no decision is taken at or after endIndex");

  // EMA200 seed stability: a longer history window moves EMA200 less.
  const long = [];
  let longPrior = 80;
  for (let i = 0; i < 1200; i++) {
    const close = 80 + i * 0.02 + Math.sin(i / 5) * 0.3;
    long.push({time: i * 3600000, closeTime: i * 3600000 + 3599999, open: longPrior,
      high: Math.max(longPrior, close) + 0.1, low: Math.min(longPrior, close) - 0.1,
      close, volume: 100});
    longPrior = close;
  }
  const ema300 = E.enrich(long.slice(-300)).at(-1).ema200;
  const ema500 = E.enrich(long.slice(-500)).at(-1).ema200;
  const emaFull = E.enrich(long).at(-1).ema200;
  assert.ok(Math.abs(ema500 - emaFull) < Math.abs(ema300 - emaFull),
    "500-bar history is closer to the full-history EMA200 than 300 bars");
  assert.ok(Math.abs(ema500 - emaFull) / emaFull < 0.001,
    "500-bar EMA200 is within 0.1% of the 1200-bar value on this fixture");
  console.log("OK: near-miss labelling, candle continuity, dropped-candle " +
    "diagnostics, breakeven math, backtest cost stress and EMA200 stability.");
}
