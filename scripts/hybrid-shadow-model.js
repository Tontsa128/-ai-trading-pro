"use strict";

// Shadow-only adaptive layer. It never changes BUY/WAIT/SELL or bypasses risk gates.
// Training uses matured 4h outcomes that were already persisted before the current run.
const MODEL_VERSION = "hybrid-shadow-logistic-v1";
const MIN_SAMPLES = 80;
const MIN_PER_CLASS = 20;
const FEATURE_COUNT = 10;

function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
function finite(x) {
  if (x === null || x === undefined || (typeof x === "string" && x.trim() === "")) return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

function featureVector(signal) {
  if (!signal || !["BUY", "SELL"].includes(signal.signalDirection)) return null;
  const i = signal.indicators || {};
  const price = finite(signal.price);
  const rsi = finite(i.rsi), adx = finite(i.adx), atr = finite(i.atr);
  const ema9 = finite(i.ema9), ema21 = finite(i.ema21);
  const ema50 = finite(i.ema50), ema200 = finite(i.ema200);
  const macd = finite(i.macdHist), volume = finite(i.volumeRatio);
  const spread = finite(signal.spreadPct), checklist = finite(signal.checklistPassPct);
  if (!(price > 0) || !(atr > 0) || !(ema21 > 0) || !(ema200 > 0) ||
      [rsi, adx, ema9, ema50, macd, volume, spread, checklist].some(x => x === null) ||
      volume < 0 || spread < 0) return null;
  return [
    signal.signalDirection === "BUY" ? 1 : -1,
    clamp((rsi - 50) / 20, -3, 3),
    clamp((adx - 25) / 20, -3, 3),
    clamp(Math.log(Math.max(atr / price * 100, 1e-6)), -8, 3),
    clamp((ema9 / ema21 - 1) * 100, -5, 5),
    clamp((ema50 / ema200 - 1) * 100, -5, 5),
    clamp(macd / price * 100, -5, 5),
    clamp(Math.log1p(volume), 0, 3),
    clamp(spread, 0, 1),
    clamp(checklist / 100, 0, 1)
  ];
}

function sigmoid(z) {
  const x = clamp(z, -30, 30);
  return 1 / (1 + Math.exp(-x));
}

function trainShadowModel(signals, outcomes, options = {}) {
  const minSamples = Math.max(MIN_SAMPLES, Number(options.minSamples) || MIN_SAMPLES);
  const minPerClass = Math.max(MIN_PER_CLASS, Number(options.minPerClass) || MIN_PER_CLASS);
  const byId = new Map((Array.isArray(signals) ? signals : []).map(s => [s.signalId, s]));
  const seen = new Set(), rows = [];
  for (const outcome of Array.isArray(outcomes) ? outcomes : []) {
    const netReturn = outcome ? finite(outcome.netDirectionalReturnPct) : null;
    if (!outcome || outcome.horizonHours !== 4 ||
        outcome.metricType !== "signal_value_not_executable_trade_pnl" ||
        netReturn === null || typeof outcome.signalId !== "string" ||
        !outcome.signalId.trim() || seen.has(outcome.signalId)) continue;
    const signal = byId.get(outcome.signalId);
    if (!signal) continue;
    const x = featureVector(signal);
    if (!x) continue;
    seen.add(outcome.signalId);
    rows.push({ x, y: netReturn > 0 ? 1 : 0,
      maturedAt: outcome.futureCloseTimeUtc || null });
  }
  const positives = rows.filter(r => r.y === 1).length;
  const negatives = rows.length - positives;
  const latestMaturedAt = rows.map(r => r.maturedAt).filter(Boolean).sort().at(-1) || null;
  const summary = {
    version: MODEL_VERSION, ready: false, samples: rows.length,
    positiveSamples: positives, negativeSamples: negatives,
    trainingDataThroughUtc: latestMaturedAt,
    note: "Shadow-only; no signal or risk gate is changed. Score is not a calibrated probability."
  };
  if (rows.length < minSamples || positives < minPerClass || negatives < minPerClass) {
    return { ...summary, weights: null, means: null, scales: null };
  }

  const means = Array(FEATURE_COUNT).fill(0);
  const scales = Array(FEATURE_COUNT).fill(0);
  for (const row of rows) for (let j = 0; j < FEATURE_COUNT; j++) means[j] += row.x[j] / rows.length;
  for (const row of rows) for (let j = 0; j < FEATURE_COUNT; j++) scales[j] += Math.pow(row.x[j] - means[j], 2) / rows.length;
  for (let j = 0; j < FEATURE_COUNT; j++) scales[j] = Math.sqrt(scales[j]) || 1;

  const normalized = rows.map(row => row.x.map((v, j) => (v - means[j]) / scales[j]));
  const weights = Array(FEATURE_COUNT + 1).fill(0);
  const learningRate = 0.06, l2 = 0.025, iterations = 600;
  for (let iteration = 0; iteration < iterations; iteration++) {
    const gradient = Array(FEATURE_COUNT + 1).fill(0);
    for (let i = 0; i < normalized.length; i++) {
      let z = weights[0];
      for (let j = 0; j < FEATURE_COUNT; j++) z += weights[j + 1] * normalized[i][j];
      const error = sigmoid(z) - rows[i].y;
      gradient[0] += error / rows.length;
      for (let j = 0; j < FEATURE_COUNT; j++) gradient[j + 1] += error * normalized[i][j] / rows.length;
    }
    for (let j = 1; j < weights.length; j++) gradient[j] += l2 * weights[j];
    for (let j = 0; j < weights.length; j++) weights[j] -= learningRate * gradient[j];
  }
  return { ...summary, ready: true, weights, means, scales, iterations,
    trainedAtUtc: new Date().toISOString() };
}

function predictShadow(model, signal) {
  if (!model || !model.ready || !Array.isArray(model.weights)) {
    return { status: "insufficient-history", modelVersion: MODEL_VERSION,
      trainingSamples: Number(model && model.samples) || 0, scorePct: null };
  }
  const x = featureVector(signal);
  if (!x) return { status: "unavailable-input", modelVersion: MODEL_VERSION,
    trainingSamples: model.samples, scorePct: null };
  let z = model.weights[0];
  for (let j = 0; j < FEATURE_COUNT; j++) z += model.weights[j + 1] * ((x[j] - model.means[j]) / model.scales[j]);
  return { status: "shadow-only", modelVersion: MODEL_VERSION,
    trainingSamples: model.samples, scorePct: Math.round(sigmoid(z) * 1000) / 10,
    label: "Uncalibrated research score; not a probability and not used for trading decisions." };
}


function summarizeShadowPerformance(signals, outcomes) {
  const byId = new Map((Array.isArray(signals) ? signals : []).map(signal => [signal.signalId, signal]));
  const rows = [];
  for (const outcome of Array.isArray(outcomes) ? outcomes : []) {
    const netReturn = outcome ? finite(outcome.netDirectionalReturnPct) : null;
    if (!outcome || outcome.horizonHours !== 4 ||
        outcome.metricType !== "signal_value_not_executable_trade_pnl" ||
        netReturn === null || typeof outcome.signalId !== "string" ||
        !outcome.signalId.trim()) continue;
    const signal = byId.get(outcome.signalId);
    const score = signal && signal.hybridShadow
      ? finite(signal.hybridShadow.scorePct) : null;
    if (!signal || !["BUY", "SELL"].includes(signal.signalDirection) ||
        !signal.hybridShadow || signal.hybridShadow.status !== "shadow-only" ||
        score === null) continue;
    rows.push({ score, positive: netReturn > 0, netReturnPct: netReturn });
  }
  rows.sort((a, b) => a.score - b.score);
  const quartileSize = Math.floor(rows.length / 4);
  const summarize = subset => ({
    samples: subset.length,
    hitRatePct: subset.length ? subset.filter(row => row.positive).length / subset.length * 100 : null,
    avgNetReturnPct: subset.length ? subset.reduce((sum, row) => sum + row.netReturnPct, 0) / subset.length : null
  });
  const bottom = quartileSize ? rows.slice(0, quartileSize) : [];
  const top = quartileSize ? rows.slice(-quartileSize) : [];
  return {
    status: rows.length >= 40 && quartileSize >= 10 ? "shadow-evaluation" : "insufficient-evaluation-samples",
    horizonHours: 4, samples: rows.length,
    overall: summarize(rows), bottomScoreQuartile: summarize(bottom), topScoreQuartile: summarize(top),
    topMinusBottomHitRatePct: top.length && bottom.length
      ? summarize(top).hitRatePct - summarize(bottom).hitRatePct : null,
    note: "Walk-forward shadow ranking diagnostic only. Scores are uncalibrated, are not probabilities, and never affect BUY/WAIT/SELL."
  };
}

module.exports = { MODEL_VERSION, featureVector, trainShadowModel, predictShadow, summarizeShadowPerformance };
