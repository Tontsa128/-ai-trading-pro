"use strict";
const assert = require("node:assert/strict");
const H = require("../scripts/hybrid-shadow-model.js");

function signal(id, direction, n) {
  return {
    signalId: id, signalDirection: direction, price: 100 + n,
    spreadPct: 0.05 + (n % 3) * 0.01, checklistPassPct: 70 + (n % 20),
    indicators: {
      rsi: 40 + (n % 30), adx: 18 + (n % 25), atr: 1 + (n % 5) * 0.1,
      ema9: 100 + n * 0.01, ema21: 99 + n * 0.01,
      ema50: 98 + n * 0.01, ema200: 97 + n * 0.01,
      macdHist: (n % 7 - 3) * 0.02, volumeRatio: 0.6 + (n % 5) * 0.2
    }
  };
}
const signals = [], outcomes = [];
for (let n = 0; n < 120; n++) {
  const direction = n % 2 ? "BUY" : "SELL";
  const s = signal("s" + n, direction, n);
  signals.push(s);
  outcomes.push({
    signalId: s.signalId, horizonHours: 4,
    netDirectionalReturnPct: n % 3 === 0 ? -0.4 : 0.25,
    futureCloseTimeUtc: new Date(Date.UTC(2026, 0, 1, n)).toISOString(),
    metricType: "signal_value_not_executable_trade_pnl"
  });
}
signals.push(signal("null-return", "BUY", 122), signal("empty-return", "SELL", 123));
outcomes.push({signalId:"s0",horizonHours:1,netDirectionalReturnPct:2,metricType:"signal_value_not_executable_trade_pnl"});
outcomes.push({signalId:"missing",horizonHours:4,netDirectionalReturnPct:2,metricType:"signal_value_not_executable_trade_pnl"});
outcomes.push({signalId:"null-return",horizonHours:4,netDirectionalReturnPct:null,metricType:"signal_value_not_executable_trade_pnl"});
outcomes.push({signalId:"empty-return",horizonHours:4,netDirectionalReturnPct:"",metricType:"signal_value_not_executable_trade_pnl"});
const model = H.trainShadowModel(signals, outcomes);
assert.equal(model.ready, true);
assert.equal(model.samples, 120, "only matched matured 4h outcomes are trained once per signal");
assert.equal(model.samples, 120, "null and blank returns must not become zero-return training labels");
assert.equal(model.positiveSamples + model.negativeSamples, 120);
const score = H.predictShadow(model, signal("new", "BUY", 121));
assert.equal(score.status, "shadow-only");
assert.ok(score.scorePct >= 0 && score.scorePct <= 100);
assert.ok(score.label.includes("not a probability"));
const insufficient = H.trainShadowModel(signals.slice(0, 30), outcomes.slice(0, 30));
assert.equal(insufficient.ready, false);
assert.equal(H.predictShadow(insufficient, signal("new2", "SELL", 1)).scorePct, null);
assert.equal(H.featureVector({...signal("bad", "BUY", 1), spreadPct:NaN}), null);
assert.equal(H.featureVector({...signal("null-spread", "BUY", 1), spreadPct:null}), null);
assert.equal(H.featureVector({...signal("empty-checklist", "BUY", 1), checklistPassPct:""}), null);
assert.equal(H.featureVector({...signal("null-rsi", "BUY", 1), indicators:{...signal("base", "BUY", 1).indicators, rsi:null}}), null);
assert.equal(H.featureVector({...signal("undefined-adx", "BUY", 1), indicators:{...signal("base2", "BUY", 1).indicators, adx:undefined}}), null);
assert.equal(H.featureVector({...signal("wait", "WAIT", 1)}), null);

const evalSignals = [], evalOutcomes = [];
for (let n = 0; n < 80; n++) {
  const s = signal("eval" + n, n % 2 ? "BUY" : "SELL", n);
  s.hybridShadow = {status:"shadow-only",scorePct:n * 100 / 79};
  evalSignals.push(s);
  evalOutcomes.push({
    signalId:s.signalId,horizonHours:4,
    netDirectionalReturnPct:n >= 40 ? 0.3 : -0.2,
    metricType:"signal_value_not_executable_trade_pnl"
  });
}
evalSignals.push({...signal("eval-null", "BUY", 81), hybridShadow:{status:"shadow-only",scorePct:99}});
evalSignals.push({...signal("eval-empty", "SELL", 82), hybridShadow:{status:"shadow-only",scorePct:100}});
evalSignals.push({...signal("eval-null-score", "BUY", 83), hybridShadow:{status:"shadow-only",scorePct:null}});
evalOutcomes.push({signalId:"eval-null",horizonHours:4,netDirectionalReturnPct:null,metricType:"signal_value_not_executable_trade_pnl"});
evalOutcomes.push({signalId:"eval-empty",horizonHours:4,netDirectionalReturnPct:"",metricType:"signal_value_not_executable_trade_pnl"});
evalOutcomes.push({signalId:"eval-null-score",horizonHours:4,netDirectionalReturnPct:0.5,metricType:"signal_value_not_executable_trade_pnl"});
const shadowPerformance = H.summarizeShadowPerformance(evalSignals, evalOutcomes);
assert.equal(shadowPerformance.status, "shadow-evaluation");
assert.equal(shadowPerformance.samples, 80);
assert.ok(shadowPerformance.topMinusBottomHitRatePct > 0,
  "walk-forward diagnostic must reveal whether higher shadow ranks correlate with better matured outcomes");
assert.equal(H.summarizeShadowPerformance(evalSignals.slice(0,20), evalOutcomes.slice(0,20)).status,
  "insufficient-evaluation-samples");

console.log("Hybrid shadow model tests passed: mature-only training, no-leakage eligibility, minimum samples and advisory-only scoring.");
