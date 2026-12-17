"use strict";

// Conservative OHLC fill model for the two-hour paper trader.
// If both barriers are touched, assume the stop executes first.
// This file previously existed only on the paper-data branch, so fixes on
// main never reached the scheduled paper trader. It now lives on main and
// is covered by tests/paper-exit.test.js in `npm test`.
module.exports = function resolvePaperExit(bar, stop, target) {
  if (!bar || ![bar.open, bar.high, bar.low, bar.close, stop, target].every(Number.isFinite) ||
      bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0 ||
      stop <= 0 || target <= stop ||
      bar.high < Math.max(bar.open, bar.close, bar.low) ||
      bar.low > Math.min(bar.open, bar.close, bar.high)) return null;
  const hitStop = bar.low <= stop;
  const hitTarget = bar.high >= target;
  if (!hitStop && !hitTarget) return null;
  if (hitStop) {
    const gap = bar.open < stop;
    return {
      price: gap ? bar.open : stop,
      reason: hitTarget ? "Stop-first ambiguous candle" : gap ? "Stop-loss gap" : "Stop-loss"
    };
  }
  // Limit target is conservatively filled at the target, not an optimistic opening price.
  return { price: target, reason: "Take-profit" };
};
