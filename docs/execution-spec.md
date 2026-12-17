# Execution specification: backtest vs paper vs fast paper

Canonical description of how the three simulators in this repository
execute the same signal differently, which differences were unified, and
which remain — so a backtest distribution is never read as a prediction
of the paper portfolio. Paper/research only: no real orders, no API keys,
no profitability claim. Strategy thresholds are unchanged by this spec.

## The three executors

| Aspect | Engine backtest (`TradingEngine.backtest`) | Two-hour paper cycle (`scripts/paper-trading-cycle.js`) | Fast paper (`scripts/fast-paper-trader.js`) |
|---|---|---|---|
| Signal | Canonical 15-gate checklist, 1h + 4h/1d confirmation | Same | Separate 5s/15s EMA9/21 cross + momentum (not the canonical signal) |
| Entry timing | Next candle's open after the decision close | Mid-candle at the cycle run, at ask × (1 + slippage) | After a closed 5s/15s bar, at ask × (1 + slippage) |
| Entry invalidation | Gap > 1 ATR from decision close skips the trade | Stop/target guard vs the fill; duplicate-candle guard | Fresh trade/quote and spread ≤ 0.08 % guards |
| Stop / target | Entry − 1.5 ATR / + 2.5 ATR | Signal stop/target (from last price ∓ ATR), checked against the fill | Fill − 0.40 % / + 0.65 % |
| Time exit | 30 bars (`timeExitBars`, default 30) | None | None (session end only stops the worker) |
| Signal exit | None (barriers/time only) | Confirmed SELL closes at bid × (1 − slippage) | EMA reversal + negative momentum |
| Exit barrier check | Every bar from entry bar, stop-first, gap fills at open | Every newly closed 1h candle since last cycle, stop-first, gap fills at open; the entry-containing candle is skipped (below) | Every closed 5s/15s bar, stop checked before target |
| Max positions | 1 at a time | 3 | 3 |
| Exposure per position | 25 % default (`maxExposurePct`) | 20 % of equity, fee included in budget | 10 % of equity |
| Aggregate exposure | n/a (single position) | 60 % of equity (3 × 20 %), derived cap | No aggregate cap beyond 3 × 10 % by construction |
| Risk sizing | 0.5 % of equity per trade | Engine qty from 0.5 % of cash, capped by budgets | Budget-sized, no ATR risk sizing |
| Costs | Fee 0.10 % + slippage 0.05 % + half assumed spread 0.10 % per side; `costMultiplier` stresses all three (1×/2×/3×) | Fee 0.10 % + slippage 0.05 % per side; real bid/ask spread at entry/exit | Fee 0.10 % + slippage 0.05 % per side; spread not charged in fills |
| Decision cadence | Every candle | Every 2 h scheduled run | Every closed 5s/15s bar during a session |

## Unified in this change

- **Entry-candle exit (paper).** The entry fill happens part-way through
  a 1h candle; that candle's high/low also covers the pre-entry part and
  previously could stop out a position for a move that happened before
  entry. OHLC cannot separate the two parts, so the paper cycle now
  skips the entry-containing candle in barrier checks; the next candle's
  open/gap handling takes over. This can delay a genuine same-candle
  stop to the next candle — the conservative direction for data honesty,
  and it matches the backtest, whose entry bar is the first bar after
  the decision and is fully post-entry.
- **Walk-forward execution assumptions.** `scripts/walk-forward-validation.js`
  runs the backtest with the paper portfolio's 20 % exposure (not the
  25 % dashboard default), 0.5 % risk and the same fee/slippage, plus
  1×/2×/3× cost multipliers. The remaining differences (next-open entry,
  30-bar time exit, single position, assumed spread) are inherent to
  candle backtesting and are listed above rather than hidden.
- **History window (paper).** The paper cycle now fetches 500 closed
  candles for 1h, 4h and 1d alike (was 500/300/300), so EMA200 warm-up
  is identical across its timeframes. See "EMA200 windows" below for the
  surfaces that still differ.
- **Near-miss definition.** One definition everywhere it is reported:
  WAIT, directional trend bias, at most two failed checklist gates
  (`signal.nearMiss` from the engine; same rule as the forward evaluator
  and historical diagnostics). Analysis only; never relaxes a gate.

## Remaining differences and why

- **Entry price (next open vs ask mid-candle).** A candle backtest
  cannot know the intrabar ask; next-open plus assumed-spread friction
  is the honest approximation. The paper fill at ask + slippage is the
  more realistic of the two, so backtest entries are systematically
  slightly optimistic in timing and pessimistic in spread.
- **Time exit (30 bars vs none).** The backtest caps holding time so
  trades resolve inside the sample; the paper portfolio holds until a
  barrier or a confirmed SELL. Holding-period distributions therefore
  differ, and the walk-forward purge (30 bars) exists precisely because
  of this horizon.
- **Exposure 25 % vs 20 %.** The engine default (25 %) is what the
  dashboard backtest shows; the paper portfolio uses 20 %. Walk-forward
  validation uses 20 %. Changing the engine default would silently
  change every dashboard backtest result, so it is documented here
  instead of changed.
- **Max positions (1 vs 3) and aggregate risk.** The backtest is a
  single-symbol, single-position simulation; the paper portfolio can
  hold three correlated crypto positions. The paper cycle now caps
  aggregate exposure at 60 % of equity (derived: 3 × 20 %) and downsizes
  or blocks entries beyond it. There is **no drawdown kill-switch**:
  drawdown is computed and reported every cycle, but no drawdown limit
  exists in the current settings to derive a switch threshold from, and
  inventing one would be a policy decision disguised as a bug fix. If a
  limit is chosen, it should block new entries only (exits always run).
- **Exit window.** Paper barrier checks run only at 2 h cycle times
  against closed candles, so an intrabar stop is recognised late and
  filled at the barrier/gap model, not at the moment of the touch.

## Data-gap policy (fail closed)

- `TradingEngine.checkCandleContinuity(bars, expectedIntervalMs)` verifies
  exact candle spacing (interval inferred as the median step when not
  given). Missing, overlapping, duplicated or out-of-order candles make
  it fail; nothing is interpolated.
- The paper cycle checks the trailing 220 bars (the engine's minimum
  analysis window) of 1h, 4h and 1d at their exact intervals. A gap
  inside that window forces the reported signal to WAIT, blocks new
  entries and signal exits for that symbol, and is recorded in the
  report (`dataQuality`, markdown "Data gaps" section). Stop/target
  exits of an existing position still run because they only reduce risk.
  Gaps older than the gate window are counted
  (`gapsOutsideGateWindow`) but do not block, because the trailing
  window alone is a complete contiguous analysis history.
- Dropped raw candles (unfinished/invalid/duplicate) are counted by
  `parseKlinesWithDiagnostics` and logged by the paper fetcher instead
  of disappearing silently.
- Walk-forward validation refuses to run on a non-continuous series.

## EMA200 windows

EMA is seeded with the first close, so the seed's weight after N bars is
(1 − 2/201)^N: about 11 % at 220 bars, 5 % at 300, 0.7 % at 500 and
0.005 % at 1000. Surfaces currently fetch:

| Surface | History |
|---|---|
| Paper cycle (1h/4h/1d) | 500 / 500 / 500 |
| Dashboard confirmation (1h/4h/1d) | 300 / 300 / 300 |
| Dashboard selected interval, live dashboard, root live layer | 500 |
| Forward signal evaluation | 1000 / 300 / 300 |
| Historical diagnostics / walk-forward | Full archive |

The same candle can therefore produce a slightly different EMA200 (and,
near a boundary, a different bias) on the dashboard than in the paper
cycle. 500 bars is the recommended canonical window (seed weight under
1 %); aligning the dashboard and forward evaluator to it is left to
their owners because it changes displayed signals and the forward
sample's continuity. A stability test locks in that 500-bar EMA200 sits
closer to the full-history value than 300-bar EMA200.

## Fast paper trader: unvalidated, cost mathematics

The 5s/15s strategy is **unvalidated**: no out-of-sample validation
exists, session results must not tune its parameters, and every report
carries `validationStatus: "unvalidated"` plus a `costMath` block.

Target +0.65 %, stop −0.40 %, fee 0.10 % and slippage 0.05 % per side:

- **Exact simulated fills** (target/stop set from the post-slippage
  entry fill, exit pays slippage again, both sides pay the fee):
  net win ≈ +0.40 %, net loss ≈ −0.65 %, breakeven win rate ≈ 61.9 %.
  Spread, latency and adverse selection are not in the simulated fills,
  so this is optimistic.
- **Conservative barrier approximation** (gross barriers minus a
  0.40 percentage-point round-trip friction allowance for fees,
  slippage, spread and latency, as in the strategy audit):
  net win +0.25 %, net loss −0.80 %, breakeven win rate ≈ 76.2 %.

Either way the required win rate is demanding for a 5s/15s momentum
rule; that arithmetic — not session P/L — is the reason to keep it
paper-only and untuned until tick-level validation exists.

## Walk-forward validation protocol

`node scripts/walk-forward-validation.js --data-dir <archive> --symbol BTCUSDT`
(archive layout `<data-dir>/<SYMBOL>/{1h,4h,1d}.csv`, as produced by the
historical archive workflow) or `--synthetic` for a plumbing smoke test
that is not evidence.

- Anchored expanding folds: training window anchored at the start and
  expanded by one test window per fold; defaults for 1h bars are about
  12 months initial training, about 3 months per test fold.
- Purge of 30 bars between training end and test start (the time-exit
  horizon), so no training-period position can leak into a test window.
- Parameters frozen in `FROZEN_PARAMS`; there is no parameter search.
  Results must not be used to retune thresholds and then re-report the
  same windows as validation.
- Cost stress at 1×/2×/3× on fee, slippage and assumed spread.
- Pre-registered metrics only: trades, wins, win rate, net %,
  max drawdown %, profit factor per fold and aggregated. Each fold
  starts from the same capital; fold net % values are not a compounded
  equity curve.
- The forward paper portfolio remains the genuine out-of-sample stream
  and is not used for tuning.
