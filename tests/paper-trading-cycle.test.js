"use strict";
const assert = require("node:assert/strict");
const P = require("../scripts/paper-trading-cycle.js");

const dd = P.drawdownMetrics([
  {at:"a",equity:1000},
  {at:"b",equity:980},
  {at:"c",equity:1020},
  {at:"d",equity:950},
  {at:"e",equity:990}
]);
assert.ok(Math.abs(dd.maxDrawdownPct - (70 / 1020 * 100)) < 1e-10,
  "drawdown must be measured from the highest prior mark-to-market equity to the subsequent trough");
assert.equal(dd.peakAt, "c");
assert.equal(dd.troughAt, "d");
const annotated = P.equityCurveWithDrawdown([
  {at:"a",equity:1000},{at:"b",equity:800},{at:"c",equity:900}
]);
assert.deepEqual(annotated.map(x => x.drawdownPct), [0,20,10]);
const laterPeak = P.drawdownMetrics([
  {at:"a",equity:1000},{at:"b",equity:800},{at:"c",equity:1200},{at:"d",equity:1150}
]);
assert.equal(laterPeak.peakAt, "a");
assert.equal(laterPeak.troughAt, "b");

assert.equal(P.effectiveDirection("BUY", true, true), "BUY");
assert.equal(P.effectiveDirection("BUY", false, true), "WAIT", "stale quotes must force WAIT");
assert.equal(P.effectiveDirection("SELL", true, false), "WAIT", "stale candles must force WAIT");
assert.equal(P.effectiveDirection("WAIT", true, true), "WAIT");

const state = {
  cash: 900,
  positions: {
    BTCUSDT: {qty:1, entry:100, costBasis:100, lastPrice:80}
  }
};
const mark = P.portfolioMark(state, {BTCUSDT:80});
assert.equal(mark.grossEquity, 980);
assert.ok(Math.abs(mark.estimatedExitCosts - 0.12) < 1e-10);
assert.ok(Math.abs(mark.netLiquidationEquity - 979.88) < 1e-10);
assert.ok(Math.abs(mark.unrealizedPnlNet + 20.12) < 1e-10);

const sellState = {cash:0,positions:{BTCUSDT:null},trades:[]};
const pos = {qty:1,entry:100,costBasis:100,entryFee:0.1,entryTime:"2026-12-12T10:00:00.000Z"};
sellState.positions.BTCUSDT=pos;
const closed = P.sell(sellState,"BTCUSDT",pos,90,"test exit",Date.parse("2026-12-12T11:00:00.000Z"));
assert.equal(sellState.positions.BTCUSDT,undefined);
assert.ok(closed.pnl < -10, "exit slippage and fee must be included in net P/L");
assert.equal(sellState.trades.length,1);
console.log("Paper-cycle tests passed: net liquidation marks, drawdown and cost-aware paper exits.");
