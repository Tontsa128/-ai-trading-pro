"use strict";
const assert = require("node:assert/strict");
global.window = global;
require("../public/trading-engine.js");
const E = global.TradingEngine;

assert.deepEqual(E.resolveLongExit({open:95,high:97,low:94,close:96},98,103),
  {price:95,cause:"Stop-loss gap"}, "stop-market gap fills at the worse open");
assert.deepEqual(E.resolveLongExit({open:100,high:101,low:97,close:99},98,103),
  {price:98,cause:"Stop-loss"}, "ordinary stop fills at stop");
assert.deepEqual(E.resolveLongExit({open:104,high:106,low:103,close:105},98,103),
  {price:103,cause:"Tavoite"}, "target limit is not given optimistic gap improvement");
assert.deepEqual(E.resolveLongExit({open:100,high:104,low:97,close:101},98,103),
  {price:98,cause:"Stop-first ambiguous candle"}, "stop wins when both barriers hit in one candle");
assert.deepEqual(E.resolveLongExit({open:104,high:106,low:97,close:101},98,103),
  {price:98,cause:"Stop-first ambiguous candle"},
  "a candle opening above target but later hitting the stop must still resolve stop-first");
assert.equal(E.resolveLongExit({open:100,high:102,low:99,close:101},98,103),null,
  "no barrier hit means no exit");
assert.equal(E.resolveLongExit({open:100,high:99,low:98,close:99},98,103),null,
  "reject open above the declared high");
assert.equal(E.resolveLongExit({open:100,high:105,low:98,close:106},98,103),null,
  "reject close above the declared high");
assert.equal(E.resolveLongExit({open:0,high:105,low:0,close:100},98,103),null,
  "reject non-positive OHLC prices");
assert.equal(E.resolveLongExit({open:100,high:105,low:98},98,103),null,
  "reject missing close price");
assert.equal(E.resolveLongExit({open:100,high:97,low:99,close:100},98,103),null,
  "invalid OHLC range is rejected");
assert.equal(E.resolveLongExit({open:NaN,high:104,low:97,close:100},98,103),null,
  "invalid OHLC is rejected");
console.log("Canonical paper exit tests passed: gap handling, stop-first ambiguity, target fill and invalid OHLC.");
