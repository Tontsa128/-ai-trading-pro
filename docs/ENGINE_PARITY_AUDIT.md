# Trading engine parity audit

## Runtime entry points

The application currently contains two JavaScript engine entry points:

- `trading-engine.js`: server/collector entry point, followed by its live-WebSocket runtime layer.
- `public/trading-engine.js`: browser/dashboard entry point, followed by its mobile chart fallback.

The pure engine core is byte-identical in both files up to the runtime-specific wrapper boundary. `tests/dashboard-engine-integration.test.js` enforces that source-level invariant. Separately, `tests/engine-entrypoint-parity.test.js` loads both entry points in isolated JavaScript contexts and compares the 14 common indicator fields across 480 closed OHLCV candles. It also checks UTC-day VWAP reset and zero-volume handling.

## Indicator contract

Python `radar_indicators.py` is intended to match `TradingEngine.enrich()`:

| Indicator | Contract |
|---|---|
| EMA | Recursive EMA, seeded from first finite close; 9, 21, 50 and 200 |
| RSI | 14-period Wilder gain/loss smoothing; flat = 50, rise-only = 100, fall-only = 0 |
| ATR | 14-period Wilder true range |
| DI / ADX | Wilder-smoothed directional movement; ADX warm-up is explicitly tested |
| MACD | EMA(12) - EMA(26), signal EMA(9), histogram = MACD - signal |
| Volume ratio | Current closed-bar volume / mean of preceding 20 closed bars; current bar excluded from baseline |
| VWAP | Typical-price × volume cumulative VWAP, reset at UTC midnight; zero-volume sessions remain unavailable |
| Candle closure | Only closed candles are eligible for the decision path |

The Python cross-language test creates a deterministic 480-candle OHLCV series, runs the same data through the JavaScript probe, and compares each mapped indicator row-by-row at tight numerical tolerance.

## Signal-gate alignment

The Streamlit path uses hard BUY/SELL/WAIT gates in addition to its diagnostic score and pattern explanations. The diagnostic score is not a probability and cannot override a failed hard gate. Triangle detection now lives in `radar_indicators.py` so both the app and live-validation script use the same fitted trendline calculation. The chart draws the fitted resistance and support lines across the full pattern window instead of displaying them as horizontal levels.

The aligned gate contract includes:

- EMA 9/21/50/200, MACD histogram, RSI bands, ADX >= 18, directional DI and volume ratio >= 0.50.
- Both 4h and 1d trend confirmations must agree with the signal direction.
- Binance Spot bid/ask spread must be valid and <= 0.15%.
- Latest aggregate trade must be present, valid, not future-dated and no older than 30 seconds.
- ATR volatility <= 3%, price extension from EMA21 <= 1.6 ATR, and at least 0.5 ATR room to the prior 30 closed-candle support/resistance.
- Missing or invalid inputs fail closed to WAIT.
- The target-to-round-trip-cost coverage must meet the configured minimum (default 1.5x). Both implementations include fees, slippage and half-spread on each side.
- Python BUY sizing is compared against JavaScript risk sizing. SELL is a spot-only reduce/avoid indication and never creates a short position or quantity.

Approved thresholds remain unchanged. The application does not submit exchange orders. Quantity is an estimate; exchange lot-size and minimum-notional filters are not represented as a guarantee of executable order size.

## Live Binance validation

`scripts/validate_live.py` fetches real closed 1h Spot klines for BTCUSDT, ETHUSDT and SOLUSDT from public Binance endpoints. It validates timestamps, gaps and OHLCV integrity before computing indicators and checking triangle trendline geometry across historical windows. It never substitutes generated candles; an unavailable or invalid data source fails the run. `.github/workflows/live-validation.yml` supports manual execution, a daily schedule and pull requests that change the indicator/live-validation files. The JSON report is retained as a workflow artifact.

## Legacy cleanup

The unused nested `gpt/` stub was removed from this integration branch after repository-wide code search found no callers and the module imported a `gpt_client` file that was not present. This cleanup does not remove a working AI feature; the deleted module was not wired into the application.

## Verification status

- JavaScript root/browser indicator parity has been exercised in an isolated runtime over 480 rows and matched exactly.
- The same isolated runtime returned BUY for a valid bullish fixture, WAIT when spread exceeded 0.15%, and SELL for a valid bearish fixture. BUY sizing returned a risk budget of 5 USDT for the test inputs; SELL quantity remained zero.
- Python tests now compare 480-row indicator output, BUY/SELL/WAIT decisions, BUY sizing metrics and spot-only SELL behavior against the JavaScript engine.
- Full Python and Node test suites remain pending because GitHub Actions jobs are failing before runner assignment: the latest run has no executed steps and no job logs. Do not treat this as a test pass or a test assertion failure.
