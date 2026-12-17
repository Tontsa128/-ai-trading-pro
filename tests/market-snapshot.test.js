"use strict";

const assert = require("node:assert/strict");
const { normalizeMarketSnapshot } = require("../scripts/market-snapshot.js");

const ticker = { lastPrice: "100", closeTime: 1000, priceChangePercent: "1.5" };
const book = { bidPrice: "99.9", askPrice: "100.1" };
const fresh = normalizeMarketSnapshot(ticker, book, 10000, 10100, 10150);
assert.equal(fresh.fresh, true);
assert.equal(fresh.closeTime, 10100);
assert.equal(fresh.lastTradeTime, 1000, "last trade timestamp must remain separate from book snapshot observation");
assert.equal(fresh.quoteObservationAgeMs, 50);
assert.equal(fresh.quoteSnapshotLatencyMs, 100);
assert.equal(fresh.quoteFreshnessBasis, "local-rest-response-received");

const slow = normalizeMarketSnapshot(ticker, book, 10000, 50000, 50050);
assert.equal(slow.fresh, false, "slow REST snapshot must not be treated as fresh");
const staleObservation = normalizeMarketSnapshot(ticker, book, 10000, 10000, 40100);
assert.equal(staleObservation.fresh, false, "old local observation must not be treated as fresh");
assert.throws(() => normalizeMarketSnapshot(ticker, { ...book, askPrice: "99" }, 10000, 10100, 10150));
assert.throws(() => normalizeMarketSnapshot(ticker, book, 10200, 10100, 10150));
console.log("Market snapshot freshness tests passed.");
