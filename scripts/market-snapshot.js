"use strict";

const FRESH_QUOTE_MS = 30000;

// REST bookTicker has no exchange event timestamp. This records when the
// snapshot was received locally; it does not pretend ticker/24hr.closeTime
// is the bid/ask timestamp.
function normalizeMarketSnapshot(ticker, book, requestStartedAtMs, receivedAtMs, nowMs = Date.now()) {
  const price = Number(ticker && ticker.lastPrice);
  const lastTradeTime = Number(ticker && ticker.closeTime);
  const change24hPct = Number(ticker && ticker.priceChangePercent);
  const bid = Number(book && book.bidPrice);
  const ask = Number(book && book.askPrice);
  const requestLatencyMs = receivedAtMs - requestStartedAtMs;
  const observationAgeMs = nowMs - receivedAtMs;

  if (![price, lastTradeTime, change24hPct, bid, ask, requestStartedAtMs, receivedAtMs, nowMs,
    requestLatencyMs, observationAgeMs].every(Number.isFinite) ||
    price <= 0 || lastTradeTime <= 0 || lastTradeTime > nowMs + 5000 ||
    bid <= 0 || ask < bid || requestLatencyMs < 0 || observationAgeMs < 0) {
    throw new Error("Invalid Binance ticker or bookTicker snapshot.");
  }

  return {
    price,
    lastTradeTime,
    change24hPct,
    bid,
    ask,
    // The engine uses closeTime as the local observation timestamp.
    closeTime: receivedAtMs,
    quoteObservedAtMs: receivedAtMs,
    quoteObservationAgeMs: observationAgeMs,
    quoteSnapshotLatencyMs: requestLatencyMs,
    quoteFreshnessBasis: "local-rest-response-received",
    fresh: observationAgeMs <= FRESH_QUOTE_MS && requestLatencyMs <= FRESH_QUOTE_MS
  };
}

module.exports = { FRESH_QUOTE_MS, normalizeMarketSnapshot };
