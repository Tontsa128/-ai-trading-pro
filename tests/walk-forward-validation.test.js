"use strict";

const assert = require("node:assert/strict");
const {
  FROZEN_PARAMS, buildAnchoredFolds, runWalkForward, syntheticBars
} = require("../scripts/walk-forward-validation.js");

const HOUR_MS = 3600000;
const START = Date.UTC(2024, 0, 1);

function syntheticInput() {
  return {
    bars: syntheticBars(3000, HOUR_MS, START),
    higherSeries: [
      syntheticBars(800, 4 * HOUR_MS, START - 300 * 4 * HOUR_MS),
      syntheticBars(400, 24 * HOUR_MS, START - 300 * 24 * HOUR_MS)
    ]
  };
}

// --- Anchored expanding fold geometry with purge ---------------------------
const folds = buildAnchoredFolds({
  length: 3000, initialTrainBars: 1000, testBars: 500, purgeBars: 30
});
assert.equal(folds.length, 4);
assert.deepEqual(
  folds.map(f => [f.trainStart, f.trainEnd, f.testStart, f.testEnd]),
  [[0, 1000, 1030, 1530], [0, 1500, 1530, 2030],
   [0, 2000, 2030, 2530], [0, 2500, 2530, 3000]],
  "training window is anchored at 0 and expands; test windows follow the purge");
for (const fold of folds) {
  assert.equal(fold.testStart - fold.trainEnd, 30,
    "purge gap separates training from each test window");
}
assert.throws(() => buildAnchoredFolds({
  length: 3000, initialTrainBars: 100, testBars: 500
}), /220/, "training window must cover the EMA200 warm-up");
assert.throws(() => buildAnchoredFolds({
  length: 3000, initialTrainBars: 1000, testBars: 0
}), /testBars/);

// --- Frozen parameters, cost stress, out-of-sample discipline --------------
assert.ok(Object.isFrozen(FROZEN_PARAMS), "validation parameters are frozen");
assert.equal(FROZEN_PARAMS.maxExposurePct, 20,
  "walk-forward uses the paper portfolio's 20% exposure, not the backtest default 25%");
assert.equal(FROZEN_PARAMS.timeExitBars, 30);

const input = syntheticInput();
const report = runWalkForward({
  ...input, initialTrainBars: 1000, testBars: 500, purgeBars: 30
});
assert.equal(report.folds.length, 4);
assert.deepEqual(report.costMultipliers, [1, 2, 3]);
assert.deepEqual(report.params, { ...FROZEN_PARAMS },
  "report records the exact frozen parameters that were measured");
for (const fold of report.folds) {
  for (const multiplier of ["1", "2", "3"]) {
    const metrics = fold.byCostMultiplier[multiplier];
    assert.ok(Number.isFinite(metrics.netPct));
    assert.ok(Number.isFinite(metrics.maxDrawdownPct));
    for (const entryTime of metrics.tradeEntryTimes) {
      assert.ok(entryTime >= input.bars[fold.testStart].time &&
        entryTime <= input.bars[fold.testEnd].time,
        "trades are only entered from decisions inside the test window");
    }
  }
  assert.ok(Math.abs(fold.byCostMultiplier["1"].roundTripCostPct - 0.4) < 1e-9);
  assert.ok(Math.abs(fold.byCostMultiplier["2"].roundTripCostPct - 0.8) < 1e-9,
    "2x stress doubles round-trip costs");
  assert.ok(Math.abs(fold.byCostMultiplier["3"].roundTripCostPct - 1.2) < 1e-9,
    "3x stress triples round-trip costs");
}
assert.ok(report.aggregate["1"].trades > 0,
  "synthetic fixture produces trades at 1x costs (plumbing check only)");
assert.ok(report.aggregate["3"].trades <= report.aggregate["1"].trades,
  "higher costs cannot create more trades through the cost/reward gate");
assert.equal(report.aggregate["1"].folds, 4);
assert.ok(report.notes.some(n => /frozen/i.test(n)),
  "report states parameters were frozen, not optimised");

// Deterministic: identical input gives identical output.
const again = runWalkForward({
  ...syntheticInput(), initialTrainBars: 1000, testBars: 500, purgeBars: 30
});
assert.deepEqual(again.aggregate, report.aggregate);
assert.deepEqual(
  again.folds.map(f => f.byCostMultiplier["1"].tradeEntryTimes),
  report.folds.map(f => f.byCostMultiplier["1"].tradeEntryTimes));

// --- Fail closed on gapped or insufficient data ----------------------------
const gapped = syntheticInput();
gapped.bars = gapped.bars.filter((_, i) => i !== 1500);
assert.throws(() => runWalkForward({
  ...gapped, initialTrainBars: 1000, testBars: 500
}), /not continuous/, "validation refuses to run across a candle gap");
assert.throws(() => runWalkForward({
  bars: syntheticBars(100, HOUR_MS, START), initialTrainBars: 220, testBars: 10
}), /at least 220/);
assert.throws(() => runWalkForward({
  ...syntheticInput(), initialTrainBars: 2900, testBars: 500, purgeBars: 200
}), /No walk-forward fold fits/);

console.log("Walk-forward validation tests passed: anchored expanding folds, " +
  "30-bar purge, frozen parameters, 1x/2x/3x cost stress, out-of-sample " +
  "entry discipline, determinism and gap fail-closed.");
