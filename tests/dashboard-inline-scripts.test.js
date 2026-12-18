"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");

const html = fs.readFileSync("public/index.html", "utf8");
const scripts = [];
const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
let match;
while ((match = re.exec(html)) !== null) {
  if (/\bsrc\s*=/i.test(match[1])) continue;
  if (match[2].trim()) scripts.push({ body: match[2], offset: match.index });
}
assert.ok(scripts.length > 0, "expected at least one inline script");
for (const script of scripts) {
  try {
    new Function(script.body);
  } catch (error) {
    error.message = "Inline script at HTML offset " + script.offset + ": " + error.message;
    throw error;
  }
}
assert.match(html, /function renderNativeCandleChart\s*\(/, "native SVG chart fallback must be present");
assert.ok(html.includes("var valid=Array.isArray(series)") && html.includes("if(valid.length<2)") && html.includes("return false;"),
  "chart must validate candle data and reject fewer than two valid candles");
assert.ok(html.includes("return renderNativeCandleChart(valid,signal,symbol,count)"),
  "missing Plotly should render the validated, bounded candle series");
assert.ok(html.includes("fallbackTimer=setTimeout") && html.includes("Plotly-piirto ei valmistunut 5 sekunnissa"),
  "a stalled Plotly promise must time out and render the local SVG fallback");
assert.ok(html.includes("Kaavion piirto-ongelma: ") && html.includes("Plotly ei luonut kaavion SVG-elementtiä."),
  "chart failures must be visible instead of leaving an indefinite loading message");
assert.ok(html.includes('currentNode.querySelector("svg")') && html.includes('node.querySelector("svg")'),
  "the delayed Plotly fallback must not overwrite a live SVG chart rendered by the live dashboard");
const formatterSource = fs.readFileSync("public/number-format.js", "utf8");
assert.ok(html.includes('src="./number-format.js"') && formatterSource.includes('Intl.NumberFormat("fi-FI"'),
  "dashboard values must use the shared Finnish number formatter");
assert.ok(!/Paper Trading|Paper-Treidaus|paper-data\/data\/latest-report|fastPaperRefresh|fast5Status|fast15Status/i.test(html),
  "the user-facing dashboard must not contain demo/paper-trading report panels");

const liveDashboard = fs.readFileSync("public/live-dashboard.js", "utf8");
assert.ok(liveDashboard.includes("Tekninen suuntapiste") && liveDashboard.includes("Ei kaupankäyntisignaali.") && html.includes("Voittotodennäköisyyttä ei arvioida."),
  "technical direction scores are explicitly distinguished from canonical trading decisions");
assert.ok(liveDashboard.includes("MYY / KEVENNÄ") && liveDashboard.includes("Myynti koskee vain jo omistamaasi omaisuutta"),
  "bearish spot guidance must not imply short-selling or invent a sell quantity");
assert.ok(liveDashboard.includes('side === "SELL" ? 100 - rawScore : rawScore'),
  "bearish technical points must be oriented to the displayed direction");
assert.ok(liveDashboard.includes("technicalItems") &&
  liveDashboard.includes('selectedInterval === "1h" ? ["4h", "1d"]') &&
  liveDashboard.includes('selectedInterval === "4h" ? ["1d", "3d"]') &&
  liveDashboard.includes("riskExample.hidden = direction === \"WAIT\""),
  "live UI must separate data checks from technical checks, use the correct higher intervals, and hide the risk example for WAIT");
assert.ok(liveDashboard.includes("state.decisionError") && liveDashboard.includes("ODOTA"),
  "missing or invalid canonical analysis must fail closed as WAIT with an explicit reason");
assert.ok(!liveDashboard.includes("num(s && s.score, 0) + '%'") &&
  !liveDashboard.includes('Math.round(base.score) + "%"') &&
  !liveDashboard.includes('Math.round(50 + Math.abs(base.score - 50)) + "%"'),
  "heuristic scores must never be rendered as percentages or win probabilities");

const liveGuards = fs.readFileSync("public/live-signal-guards.js", "utf8");
assert.ok(liveDashboard.includes("refreshRestFallback") && liveDashboard.includes("setInterval(refreshRestFallback, 2000)") && liveDashboard.includes("state.tradeSource = \"REST\"") && liveDashboard.includes("state.bookSource = \"REST\""),
  "live dashboard must automatically fall back to fresh Binance REST quotes when WebSocket data is stale");
assert.ok(liveDashboard.includes('fetchMarketJson("trades", symbol)') &&
  liveDashboard.includes("tradeTime = n(trade && trade.time)") &&
  liveDashboard.includes("state.lastTradeAt = tradeTime") &&
  !liveDashboard.includes("var p = n(data && data.lastPrice), closeTime = n(data && data.closeTime)"),
  "REST fallback must use the exchange's latest trade timestamp, never the 24h ticker window closeTime");
assert.ok(liveDashboard.includes("state.chartLive = enriched[enriched.length - 1]") && liveDashboard.includes("closeTime >= Date.now()"),
  "REST fallback must update the current chart candle only from a validated, still-open Binance candle");
assert.ok(liveDashboard.includes("TradingEngine.evaluateSignal(main, higher") && liveDashboard.includes("var decision = state.decision"),
  "the primary live BUY/SELL/WAIT decision must come from the canonical multi-timeframe strategy engine");
assert.ok(liveDashboard.includes("Tekninen suuntapiste") && liveDashboard.includes("Ei kaupankäyntisignaali.") &&
  !liveDashboard.includes('base.side === "BUY" ? "OSTA · pisteet "'),
  "short-term heuristic scores must be shown only as technical bias and must not overwrite the canonical trading decision");
assert.ok(liveDashboard.includes('sig.direction !== "WAIT"') && liveDashboard.includes("currentGateReason()"),
  "chart BUY/SELL overlays must use the canonical decision and live freshness guards");
assert.ok(liveDashboard.includes("txt + '</text>'") && !liveDashboard.includes("txt + ' ' + points + '/100p"),
  "canonical chart signal overlay must not reference the removed heuristic score variable");
assert.ok(liveDashboard.includes("gatedScore(score)") && liveDashboard.includes("lastBookAt = Date.now()"),
  "live dashboard must gate signals on recent trade and order-book data");
assert.ok(liveDashboard.includes("window.LiveSignalGuards.apply") &&
  liveDashboard.includes("SIGNAALI ESTETTY"),
  "live dashboard must fail closed and display a visible blocked-signal state");
assert.ok(liveGuards.includes("MAX_TRADE_AGE_MS = 5000") &&
  liveGuards.includes("MAX_BOOK_AGE_MS = 3000") &&
  liveGuards.includes("MAX_SPREAD_PCT = 0.15"),
  "live signal guard must enforce documented data-age and spread thresholds");
const repairScript = fs.readFileSync("scripts/repair-mobile-chart.js", "utf8");
assert.ok(repairScript.indexOf("live-signal-guards.js") < repairScript.indexOf("live-dashboard.js"),
  "Vercel build must load live signal guards before live dashboard code");

assert.ok(!html.includes("load();runHistoricalBacktest();"),
  "historical backtest must not auto-run on page load (it pages >100 API requests); it runs from its button");
assert.ok(html.includes('$("backtestRun").addEventListener("click",runHistoricalBacktest);'),
  "historical backtest must remain available from its button");
assert.ok(liveDashboard.includes('state.decision = null; state.decisionError = "lasketaan uutta päätöstä valitulle aikavälille."'),
  "interval change must clear the previous decision instead of relabeling it");
assert.ok(liveDashboard.includes('state.decision = null; state.decisionError = "lasketaan uutta päätöstä valitulle parille."'),
  "symbol change must clear the previous decision");

// --- Single dashboard owner: live layer owns signal/metrics/chart/status,
// the inline script only runs the historical backtest. ---
assert.ok(liveDashboard.includes("window.__rahasampoLiveOwner = true"),
  "live layer must claim dashboard ownership synchronously on load");
assert.ok(html.indexOf('src="./live-dashboard.js"') < html.indexOf("function liveOwnsDashboard"),
  "live layer loads before the inline script so ownership is known before it can write");
assert.ok(html.includes("function liveOwnsDashboard(){return window.__rahasampoLiveOwner===true;}") &&
  html.includes("if(liveOwnsDashboard())return;") &&
  html.includes("myToken!==refreshToken||liveOwnsDashboard()"),
  "inline loader must not write live-owned elements while the live layer is active");
assert.ok(html.includes('$("backtestRun").addEventListener("click",runHistoricalBacktest);'),
  "historical backtest stays owned by the inline script");

// --- Root dashboard is an archived redirect stub, not a second dashboard. ---
const rootHtml = fs.readFileSync("index.html", "utf8");
assert.ok(rootHtml.includes('http-equiv="refresh"') && rootHtml.includes("./public/index.html"),
  "root index.html must redirect to the canonical public dashboard");
assert.ok(!rootHtml.includes("TradingEngine") && !rootHtml.includes("live-dashboard") &&
  !rootHtml.includes('id="signal"'),
  "root index.html must not contain a second signal/dashboard implementation");

// --- Performance: throttled renders, hidden-tab pause, REST de-duplication. ---
assert.ok(liveDashboard.includes("function scheduleRender()") && liveDashboard.includes("250 - (Date.now() - state.lastRenderAt)"),
  "WebSocket renders must be coalesced instead of redrawing on every trade tick");
assert.ok(liveDashboard.includes('document.addEventListener("visibilitychange"') &&
  liveDashboard.includes("document.hidden || restBackoffActive()"),
  "background tabs must pause REST polling/rendering and catch up on return");
assert.ok(liveDashboard.includes("var inFlight = new Map()") && liveDashboard.includes("return dedupe(url,"),
  "identical in-flight REST requests must be de-duplicated");
assert.ok(liveDashboard.includes("state.restBackoffUntil") && html.includes("marketBackoffUntil"),
  "both dashboard layers must back off after HTTP 429 instead of retrying immediately");
assert.ok(html.includes("inFlightJson") && html.includes("proxy.status===429"),
  "inline fetch layer de-duplicates requests and does not bypass a 429 via direct hosts");

// --- Accessibility / mobile. ---
assert.equal((html.match(/<h1[ >]/g) || []).length, 1, "dashboard must have exactly one h1");
assert.ok(html.includes('<h1 class="brand">'), "brand is the page h1");
assert.ok(html.includes("<caption>") && html.includes('scope="col"'),
  "backtest tables need captions and column scopes");
assert.ok(html.includes('id="signal" class="signal wait" aria-live="polite"'),
  "signal changes are announced via aria-live");
assert.ok(liveDashboard.includes("setTextIfChanged(sig,"),
  "aria-live signal text is written only when it actually changes");
assert.ok(liveDashboard.includes("target.clientWidth") && html.includes("chartEl.clientWidth"),
  "SVG chart viewBox follows the container so axis text stays readable on phones");

// --- eToro panel collapsed by default; dead ai-learning removed. ---
assert.ok(html.includes('<details id="etoroDetails">') && !html.includes('<details id="etoroDetails" open'),
  "eToro panel is closed by default");
assert.ok(!fs.existsSync("public/ai-learning.js") && !html.includes("ai-learning"),
  "dead public/ai-learning.js is removed and unreferenced");

// --- CSP report-only in vercel.json (enforcing would break inline/Plotly). ---
const vercel = JSON.parse(fs.readFileSync("vercel.json", "utf8"));
const headerEntries = vercel.headers.flatMap(entry => entry.headers);
const cspReportOnly = headerEntries.find(h => h.key === "Content-Security-Policy-Report-Only");
assert.ok(cspReportOnly, "vercel.json must send a Content-Security-Policy-Report-Only header");
assert.ok(!headerEntries.some(h => h.key === "Content-Security-Policy"),
  "CSP must stay report-only until inline script/style and Plotly are addressed");
for (const needle of ["default-src 'self'", "https://cdn.plot.ly", "wss://stream.binance.com:9443",
    "wss://data-stream.binance.vision", "object-src 'none'", "frame-ancestors 'none'"]) {
  assert.ok(cspReportOnly.value.includes(needle), "CSP report-only policy must include " + needle);
}
assert.equal(vercel.outputDirectory, "public", "Vercel still serves the canonical public dashboard");
assert.equal(vercel.buildCommand, "npm test && python -m unittest discover -s tests -p \"test_*.py\" -v && node scripts/repair-mobile-chart.js",
  "Vercel runs the full regression suite before the dashboard verification");

console.log("Dashboard tests passed: inline scripts parse, chart fallback is wired, single-owner/a11y/CSP guards hold, and heuristic scores are not shown as win probabilities.");
