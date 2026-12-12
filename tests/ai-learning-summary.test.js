"use strict";
const assert = require("node:assert/strict");
const AI = require("../public/ai-learning.js");

const empty = AI.normalizeSummary(null);
assert.equal(empty.available, false);
assert.equal(empty.trainingSamples, null);
assert.equal(empty.topHitRatePct, null);

const oldPaper = AI.normalizePaperReport({
  mode:"paper",cycleStartedAt:"2026-12-06T13:39:43.331Z",
  symbols:[{},{},{},{},{},{}],errors:[],portfolio:{equity:10000}
}, Date.parse("2026-12-12T12:00:00.000Z"));
assert.equal(oldPaper.status,"stale-or-partial");
assert.equal(oldPaper.lastSuccessfulAtUtc,"2026-12-06T13:39:43.331Z");
assert.equal(oldPaper.netLiquidationEquity,null,"legacy paper report must not invent a net liquidation value");

const newPaper = AI.normalizePaperReport({
  mode:"paper",engineVersion:"rr-core-2026.12.12.2",
  dataFreshness:{status:"fresh",lastSuccessfulCycleAtUtc:"2026-12-12T12:00:00.000Z"},
  symbols:[{},{},{},{},{},{}],errors:[],
  portfolio:{netLiquidationEquity:10125.5,maxDrawdownPct:2.5}
}, Date.parse("2026-12-12T12:01:00.000Z"));
assert.equal(newPaper.status,"fresh");
assert.equal(newPaper.netLiquidationEquity,10125.5);
assert.equal(newPaper.maxDrawdownPct,2.5);

const normalized = AI.normalizeSummary({
  engineVersion:"rr-core-2026.12.12.2",
  dataFreshness:{status:"fresh",lastSuccessfulRunAtUtc:"2026-12-12T12:00:00.000Z"},
  hybridShadowModel:{
    version:"hybrid-shadow-logistic-v1",ready:true,samples:120,positiveSamples:80,negativeSamples:40,
    performance:{
      status:"shadow-evaluation",samples:45,
      topScoreQuartile:{hitRatePct:60},bottomScoreQuartile:{hitRatePct:40},
      topMinusBottomHitRatePct:20
    }
  }
});
assert.equal(normalized.available,true);
assert.equal(normalized.modelReady,true);
assert.equal(normalized.trainingSamples,120);
assert.equal(normalized.topHitRatePct,60);
assert.equal(normalized.bottomHitRatePct,40);
assert.equal(normalized.topMinusBottomHitRatePct,20);
assert.equal(normalized.lastSuccessfulRunAtUtc,"2026-12-12T12:00:00.000Z");

const legacy = AI.normalizeSummary({
  mode:"forward_signal_evaluation",
  generatedAtUtc:"2026-12-06T19:23:55.885Z",
  errors:[]
}, Date.parse("2026-12-12T12:00:00.000Z"));
assert.equal(legacy.available,true,"legacy forward report still supplies a real last-run timestamp");
assert.equal(legacy.dataStatus,"stale-or-partial");
assert.equal(legacy.lastSuccessfulRunAtUtc,"2026-12-06T19:23:55.885Z");
assert.equal(legacy.trainingSamples,null,"legacy report must not invent hybrid training samples");

const noPerformance = AI.normalizeSummary({
  engineVersion:"rr-core-2026.12.12.2",
  dataFreshness:{status:"stale-or-partial",lastSuccessfulRunAtUtc:"2026-12-12T12:00:00.000Z"},
  hybridShadowModel:{version:"hybrid-shadow-logistic-v1",ready:false,samples:0,
    performance:{status:"insufficient-evaluation-samples",samples:0,
      topScoreQuartile:{hitRatePct:null},bottomScoreQuartile:{hitRatePct:null},topMinusBottomHitRatePct:null}}
});
assert.equal(noPerformance.topHitRatePct,null,"missing metrics must not be presented as zero");
assert.equal(noPerformance.dataStatus,"stale-or-partial");
assert.equal(noPerformance.modelReady,false);
console.log("AI learning dashboard tests passed: real report mapping and no invented zero metrics.");
