"use strict";
const assert = require("node:assert/strict");
const { normalizeRate, normalizeBidAskRate, normalizeCandle, createEtoroClient, createPaperLedger, WS_URL, safePath, createWebSocketAuthMessage, createWebSocketSubscribeMessage, createWebSocketUnsubscribeMessage, parseWebSocketMessage, parseWebSocketRateUpdates } = require("../scripts/etoro-market-feed");

const now = Date.parse("2026-11-13T10:00:00Z");
const validRate = { instrumentId: 1001, symbol: "BTC", bid: 99, ask: 101, lastPrice: 100, timestamp: new Date(now - 1000).toISOString() };
assert.equal(normalizeRate(validRate, now).source, "ETORO");
assert.equal(normalizeRate({ ...validRate, bid: 0 }, now), null);
assert.equal(normalizeRate({ ...validRate, bid: Infinity, ask: Infinity }, now), null);
const realtimeBidAsk = { instrumentId: 1001, bid: 99, ask: 101, date: new Date(now - 1000).toISOString(), quoteType: "realtime" };
const normalizedBidAsk = normalizeBidAskRate(realtimeBidAsk, now, 15000);
assert.equal(normalizedBidAsk.source, "ETORO");
assert.equal(normalizedBidAsk.midPrice, 100);
assert.equal(normalizedBidAsk.lastPrice, null, "bid/ask endpoint must not fabricate a last-trade price");
assert.equal(normalizeBidAskRate({ ...realtimeBidAsk, quoteType: "delayed" }, now, 15000), null);
assert.equal(normalizeBidAskRate({ ...realtimeBidAsk, date: new Date(now - 20000).toISOString() }, now, 15000), null);
assert.equal(normalizeBidAskRate({ ...realtimeBidAsk, date: new Date(now + 1000).toISOString() }, now, 15000), null);
assert.equal(normalizeRate({ ...validRate, instrumentId: 0 }, now), null);
assert.equal(normalizeRate({ ...validRate, timestamp: new Date(now + 1).toISOString() }, now), null);
assert.equal(normalizeRate({ ...validRate, timestamp: new Date(now - 20000).toISOString() }, now), null);
assert.equal(normalizeCandle({ timestamp: new Date(now - 60000).toISOString(), open: 10, high: 12, low: 9, close: 11 }, now).closed, true);
assert.equal(normalizeCandle({ timestamp: new Date(now + 1).toISOString(), open: 10, high: 12, low: 9, close: 11 }, now), null);
assert.equal(normalizeCandle({ timestamp: new Date(now - 60000).toISOString(), open: 10, high: 8, low: 9, close: 11 }, now), null);
assert.throws(() => safePath("/api/v2/trading/execution/orders"), /read-only/);
assert.throws(() => safePath("/../secrets"), /read-only/);
assert.throws(() => safePath("/%2e%2e/secrets"), /read-only/);
assert.throws(() => safePath("/%2f%2fevil.example/path"), /read-only/);
assert.throws(() => safePath("/%252e%252e/secrets"), /read-only/);
assert.throws(() => safePath("/\\\\evil.example/path"), /read-only/);
assert.throws(() => createEtoroClient({ apiKey: "api", userKey: "user", baseUrl: "https://attacker.example" }), /official HTTPS API host/);
assert.equal(WS_URL, "wss://ws.etoro.com/ws");
const authMessage = createWebSocketAuthMessage("api", "user");
assert.match(authMessage.id, /^[0-9a-f-]{36}$/i);
assert.deepEqual({ operation: authMessage.operation, data: authMessage.data }, {
  operation: "Authenticate", data: { userKey: "user", apiKey: "api" }
});
const subscribeMessage = createWebSocketSubscribeMessage([1001, 1002, 1001]);
assert.match(subscribeMessage.id, /^[0-9a-f-]{36}$/i);
assert.deepEqual({ operation: subscribeMessage.operation, data: subscribeMessage.data }, {
  operation: "Subscribe", data: { topics: ["instrument:1001", "instrument:1002"], snapshot: false }
});
const unsubscribeMessage = createWebSocketUnsubscribeMessage([1001]);
assert.match(unsubscribeMessage.id, /^[0-9a-f-]{36}$/i);
assert.deepEqual(unsubscribeMessage.data.topics, ["instrument:1001"]);
assert.equal(parseWebSocketMessage("{bad json"), null);
assert.deepEqual(parseWebSocketMessage(Buffer.from('{"operation":"Test"}')), { operation: "Test" });
const ratePush = { messages: [
  { topic: "instrument:1001", type: "Trading.Instrument.Rate", id: "rate-1",
    content: JSON.stringify({ Ask: "101", Bid: "99", LastExecution: "100", Date: new Date(now - 1000).toISOString(), PriceRateID: "123" }) },
  { topic: "instrument:1002", type: "Trading.Instrument.Rate", id: "rate-2",
    content: JSON.stringify({ Ask: "201", Bid: "199", LastExecution: "200", Date: new Date(now - 20000).toISOString(), PriceRateID: "124" }) },
  { topic: "instrument:1003", type: "Trading.Instrument.MarketStatus", id: "status-1", content: "{}" },
  { topic: "instrument:1004", type: "Trading.Instrument.Rate", id: "bad-1", content: "{bad json" }
] };
const parsedRates = parseWebSocketRateUpdates(ratePush, now, 15000);
assert.equal(parsedRates.length, 1, "only fresh, valid rate messages are emitted");
assert.equal(parsedRates[0].instrumentId, 1001);
assert.equal(parsedRates[0].bid, 99);
assert.equal(parsedRates[0].ask, 101);
assert.equal(parsedRates[0].lastPrice, 100);
assert.equal(parsedRates[0].priceRateId, "123");
assert.equal(parseWebSocketRateUpdates({ messages: [{ topic: "private", type: "Trading.Instrument.Rate", content: "{}" }] }, now).length, 0);
assert.throws(() => createWebSocketSubscribeMessage([0]), /instrument IDs/);

const calls = [];
const client = createEtoroClient({
  apiKey: "public-test-key", userKey: "user-test-key", baseUrl: "https://api.test/v1",
  fetch: async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ rates: [validRate] }) };
  }
});
(async () => {
  const rates = await client.getRates([1001], now);
  assert.equal(rates.length, 1);
  assert.equal(rates[0].spreadPct, 2);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["x-api-key"], "public-test-key");
  assert.ok(calls[0].init.headers["x-request-id"]);
  assert.equal(calls[0].url, "https://api.test/v1/market-data/instruments/rates?instrumentIds=1001");
  await client.searchInstruments("BTC");
  const searchUrl = new URL(calls[1].url);
  assert.equal(searchUrl.pathname, "/v1/market-data/search");
  assert.equal(searchUrl.searchParams.get("internalSymbolFull"), "BTC");
  assert.ok(searchUrl.searchParams.get("fields").includes("instrumentId"), "instrument search must include required fields");
  assert.equal(searchUrl.searchParams.get("pageSize"), "100");
  await assert.rejects(() => client.getRates([0], now), /instrument IDs/);

  const liveCalls = [];
  const liveClient = createEtoroClient({
    apiKey: "public-test-key", userKey: "user-test-key", baseUrl: "https://api.test/api/v1", maxAgeMs: 15000,
    fetch: async (url, init) => {
      liveCalls.push({ url, init });
      return { ok: true, status: 206, json: async () => ({ results: [
        { instrumentId: 1001, bid: 99, ask: 101, date: new Date(now - 1000).toISOString(), quoteType: "realtime" },
        { instrumentId: 1002, bid: 199, ask: 201, date: new Date(now - 1000).toISOString(), quoteType: "delayed" },
        { instrumentId: 1003, bid: 299, ask: 301, date: new Date(now - 30000).toISOString(), quoteType: "realtime" },
        { instrumentId: 9999, bid: 399, ask: 401, date: new Date(now - 1000).toISOString(), quoteType: "realtime" }
      ] }) };
    }
  });
  const liveQuotes = await liveClient.getLiveBidAskRates([1001, 1002, 1003], now);
  assert.equal(liveQuotes.length, 1, "delayed and stale quotes must be excluded");
  assert.equal(liveQuotes[0].instrumentId, 1001);
  assert.equal(liveQuotes[0].quoteType, "realtime");
  assert.equal(new URL(liveCalls[0].url).pathname, "/api/v2/market-data/rates");
  assert.equal(new URL(liveCalls[0].url).searchParams.get("instrumentIds"), "1001,1002,1003");
  assert.equal(liveCalls[0].init.method, "GET");

  const socialCalls = [];
  const socialClient = createEtoroClient({
    apiKey: "public-test-key", userKey: "user-test-key", baseUrl: "https://api.test/api/v1",
    fetch: async (url, init) => {
      socialCalls.push({ url, init });
      const parsed = new URL(url);
      let payload = {};
      if (parsed.pathname === "/api/v1/user-info/people") payload = { users: [{ username: "alice", isPi: true }] };
      else if (parsed.pathname === "/api/v1/user-info/people/search") payload = { totalItems: 1, items: [{ userName: "alice", copiers: 123, riskScore: 4 }] };
      else if (parsed.pathname === "/api/v1/feeds/markets/1001") payload = { posts: [{ postId: "p1" }], hasMore: true };
      else if (parsed.pathname === "/api/v1/feeds/users/123") payload = { items: [{ postId: "p2" }] };
      else if (parsed.pathname === "/api/v2/portfolios/rankings") payload = { results: [{ username: "alice", gain: 0.12, copiers: 123 }], pagination: { page: 1, hasNext: false } };
      else if (parsed.pathname === "/api/v2/portfolios/alice/copiers") payload = { copiers: 123, aumTier: 3, aumTierDesc: "Gold" };
      return { ok: true, status: 200, json: async () => payload };
    }
  });
  const profiles = await socialClient.getUserProfiles(["alice", "bob"]);
  assert.equal(profiles[0].isPi, true);
  assert.equal(new URL(socialCalls[0].url).searchParams.get("usernames"), "alice,bob");
  const foundUsers = await socialClient.searchUsers({ page: 2, pageSize: 10, popularInvestor: true });
  assert.equal(foundUsers.totalItems, 1);
  assert.equal(foundUsers.items[0].copiers, 123);
  const marketPosts = await socialClient.getInstrumentFeed(1001, 10);
  assert.equal(marketPosts[0].postId, "p1");
  const userFeed = await socialClient.getUserFeed(123, 10);
  assert.equal(userFeed.items[0].postId, "p2");
  const rankings = await socialClient.getInvestorRankings({ period: "CurrYear", sort: "-copiers", pageSize: 5, popularInvestor: true });
  assert.equal(rankings.results[0].username, "alice");
  assert.equal(new URL(socialCalls.find(c => new URL(c.url).pathname === "/api/v2/portfolios/rankings").url).pathname, "/api/v2/portfolios/rankings");
  const copierStats = await socialClient.getInvestorCopierStats("alice");
  assert.equal(copierStats.copiers, 123);
  assert.equal(copierStats.aumTierDesc, "Gold");
  assert.ok(socialCalls.every(call => call.init.method === "GET"), "social and CopyTrader analytics must stay read-only");
  await assert.rejects(() => socialClient.getInvestorCopierStats("../orders"), /username/);
  await assert.rejects(() => socialClient.getInvestorRankings({ period: "not-a-period" }), /period/);
  await assert.rejects(() => socialClient.searchUsers({ period: "AbsOneYear" }), /period/);
  await assert.rejects(() => socialClient.getInvestorRankings({ country: "USA" }), /ISO alpha-2/);
  await assert.rejects(() => socialClient.getInvestorRankings({ riskScoreMin: 11 }), /risk-score/);
  await assert.rejects(() => socialClient.searchUsers({ maxDailyRiskScoreMin: 11 }), /risk-score/);
  const ledger = createPaperLedger({ feeRate: 0.001 });
  const quote = { source: "ETORO", instrumentId: 1001, bid: 100.9, ask: 101, timestamp: now - 500 };
  const opened = ledger.open({ action: "BUY", instrumentId: 1001 }, quote, 2, now);
  assert.equal(opened.entryPrice, 101, "BUY enters at ask");
  assert.throws(() => ledger.open({ action: "SELL", instrumentId: 1002 }, quote, 2, now), /Only BUY/);
  assert.throws(() => ledger.open({ action: "BUY", instrumentId: 1002 }, quote, 2, now), /fresh, valid/);
  const closed = ledger.close(1001, { source: "ETORO", instrumentId: 1001, bid: 103, ask: 103.1, timestamp: now + 500 }, now + 1000);
  assert.equal(closed.exitPrice, 103, "BUY exits at bid");
  assert.ok(closed.netPnl < closed.grossPnl, "fees reduce paper PnL");
  assert.equal(ledger.snapshot().openPositions.length, 0);
  assert.equal(ledger.snapshot().closedTrades.length, 1);
  assert.equal(ledger.snapshot().execution, "LOCAL_PAPER_ONLY");

  // Cash ledger: defaults, reservations, limits, migration, PnL recompute.
  const near = (actual, expected, message) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, message + " (got " + actual + ", want " + expected + ")");
  const tight = (instrumentId, bid, ask, timestamp) => ({ source: "ETORO", instrumentId, bid, ask, timestamp });

  const cashLedger = createPaperLedger();
  let snap = cashLedger.snapshot();
  assert.equal(snap.initialCash, 1000, "default initialCash matches the paper cycle");
  assert.equal(snap.cash, 1000);
  assert.equal(snap.feeRate, 0.001, "default feeRate is the canonical 0.10% per side, not 0");
  assert.equal(snap.maxSpreadPct, 0.15, "default entry spread gate is the canonical 0.15%");
  assert.equal(snap.realizedPnl, 0);
  assert.equal(snap.equity, 1000);
  assert.equal(snap.equityBasis, "ENTRY_COST");

  // A ~2% spread (the old 5% gate allowed it) is now rejected at entry,
  // unless the caller explicitly opts into a wider gate.
  assert.throws(() => cashLedger.open({ action: "BUY", instrumentId: 1001 },
    tight(1001, 99, 101, now - 500), 1, now), /fresh, valid/, "wide entry spread must fail closed");
  assert.equal(cashLedger.snapshot().cash, 1000, "rejected open must not reserve cash");
  const wideOk = createPaperLedger({ maxSpreadPct: 5 });
  wideOk.open({ action: "BUY", instrumentId: 1001 }, tight(1001, 99, 101, now - 500), 1, now);
  assert.equal(wideOk.snapshot().openPositions.length, 1, "explicit wider spread gate is honoured");

  const openedCash = cashLedger.open({ action: "BUY", instrumentId: 1001 },
    tight(1001, 100.9, 101, now - 500), 2, now);
  assert.equal(openedCash.notional, 202);
  near(openedCash.entryFee, 0.202, "entry fee charged at default rate");
  snap = cashLedger.snapshot();
  near(snap.cash, 797.798, "open reserves notional + entry fee from cash");
  near(snap.openExposure, 202, "open exposure is entry notional");
  near(snap.equity, 999.798, "equity-at-cost = initialCash - open entry fee");

  const closedCash = cashLedger.close(1001, tight(1001, 103, 103.1, now + 500), now + 1000);
  near(closedCash.netPnl, 3.592, "net PnL after both fees");
  snap = cashLedger.snapshot();
  near(snap.cash, 1003.592, "close returns exit notional - exit fee to cash");
  near(snap.realizedPnl, 3.592, "realized PnL accumulates net PnL");
  near(snap.equity, snap.cash, "flat ledger equity equals cash");
  assert.equal(snap.openExposure, 0);

  // Insufficient cash blocks the open and leaves state untouched.
  const poor = createPaperLedger({ initialCash: 150, maxExposurePct: 100 });
  assert.throws(() => poor.open({ action: "BUY", instrumentId: 1001 },
    tight(1001, 100.9, 101, now - 500), 2, now), /Insufficient paper cash/);
  assert.equal(poor.snapshot().openPositions.length, 0);
  assert.equal(poor.snapshot().cash, 150);

  // Per-trade notional cap: 25% of 1000 equity = 250 by default.
  const capped = createPaperLedger();
  assert.throws(() => capped.open({ action: "BUY", instrumentId: 1001 },
    tight(1001, 100.9, 101, now - 500), 3, now), /per-trade limit/,
    "notional above 25% of equity must be rejected even with enough cash");
  const absoluteCap = createPaperLedger({ maxNotionalPerTrade: 150 });
  assert.throws(() => absoluteCap.open({ action: "BUY", instrumentId: 1001 },
    tight(1001, 100.9, 101, now - 500), 2, now), /per-trade limit/);
  absoluteCap.open({ action: "BUY", instrumentId: 1001 }, tight(1001, 100.9, 101, now - 500), 1, now);
  assert.equal(absoluteCap.snapshot().openPositions.length, 1);

  // Total exposure cap across instruments.
  const totalCap = createPaperLedger({ maxExposurePct: 60, maxTotalExposurePct: 70 });
  totalCap.open({ action: "BUY", instrumentId: 1001 }, tight(1001, 100.9, 101, now - 500), 5, now);
  assert.throws(() => totalCap.open({ action: "BUY", instrumentId: 1002 },
    tight(1002, 100.9, 101, now - 500), 3, now), /total exposure limit/);
  assert.equal(totalCap.snapshot().openPositions.length, 1, "rejected second open leaves first position intact");

  // Exits are not trapped by the tight entry gate, but an extreme spread
  // still fails closed and keeps the position.
  const exitLedger = createPaperLedger();
  exitLedger.open({ action: "BUY", instrumentId: 1001 }, tight(1001, 100.9, 101, now - 500), 1, now);
  assert.throws(() => exitLedger.close(1001, tight(1001, 90, 100, now + 500), now + 1000),
    /Invalid paper close/, "exit spread beyond the 5% sanity bound must fail closed");
  assert.equal(exitLedger.snapshot().openPositions.length, 1);
  const wideExit = exitLedger.close(1001, tight(1001, 100, 104, now + 500), now + 1000);
  assert.equal(wideExit.exitPrice, 100, "wide-but-sane exit spread still closes at bid");

  // Explicit feeRate 0 remains a deliberate, visible modelling choice.
  const freeLedger = createPaperLedger({ feeRate: 0 });
  assert.equal(freeLedger.open({ action: "BUY", instrumentId: 1001 },
    tight(1001, 100.9, 101, now - 500), 1, now).entryFee, 0);
  assert.equal(freeLedger.snapshot().feeRate, 0);

  // Legacy snapshot migration: no cash fields, tampered stored PnL.
  const legacy = createPaperLedger({ initialSnapshot: {
    execution: "LOCAL_PAPER_ONLY",
    openPositions: [{ instrumentId: "1001", action: "BUY", units: 2, entryPrice: 101,
      entryFee: 0.202, openedAt: now - 10000, source: "ETORO_PAPER" }],
    closedTrades: [{ instrumentId: "1002", action: "BUY", status: "CLOSED", units: 1,
      entryPrice: 100, exitPrice: 110, entryFee: 0.1, exitFee: 0.11,
      grossPnl: 9999, fees: 0, netPnl: 9999,
      openedAt: now - 20000, closedAt: now - 15000, source: "ETORO_PAPER" }]
  }});
  snap = legacy.snapshot();
  near(snap.closedTrades[0].netPnl, 9.79, "stored netPnl is recomputed, never trusted");
  near(snap.realizedPnl, 9.79, "realized PnL uses recomputed values");
  near(snap.cash, 807.588, "legacy cash migrates as initialCash + realized - open cost");
  near(snap.equity, 1009.588, "legacy equity-at-cost after migration");

  // Oversized legacy positions migrate to negative cash (no fabricated
  // funds) and block new opens until closed.
  const oversized = createPaperLedger({ initialSnapshot: {
    execution: "LOCAL_PAPER_ONLY",
    openPositions: [{ instrumentId: "1001", action: "BUY", units: 20, entryPrice: 101,
      entryFee: 0, openedAt: now - 10000, source: "ETORO_PAPER" }],
    closedTrades: []
  }});
  near(oversized.snapshot().cash, -1020, "oversized legacy position yields negative migrated cash");
  assert.throws(() => oversized.open({ action: "BUY", instrumentId: 1002 },
    tight(1002, 100.9, 101, now - 500), 1, now), /Insufficient paper cash/);
  oversized.close(1001, tight(1001, 101, 101.1, now + 500), now + 1000);
  near(oversized.snapshot().cash, 997.98, "closing restores cash to initialCash apart from the exit fee");

  // Stored cash that disagrees with positions/trades is corruption.
  const tampered = cashLedger.snapshot();
  tampered.cash += 500;
  assert.throws(() => createPaperLedger({ initialSnapshot: tampered }), /inconsistent/);
  assert.throws(() => createPaperLedger({ initialCash: 999, initialSnapshot: cashLedger.snapshot() }),
    /does not match/, "conflicting initialCash must not silently rebase the account");
  const restoredCash = createPaperLedger({ initialSnapshot: cashLedger.snapshot() });
  near(restoredCash.snapshot().cash, 1003.592, "new-format snapshot restores cash exactly");
  assert.equal(restoredCash.snapshot().feeRate, 0.001, "stored feeRate is reused on restore");

  for (const bad of [{ initialCash: 0 }, { initialCash: NaN }, { maxExposurePct: 0 },
      { maxExposurePct: 101 }, { maxTotalExposurePct: -5 }, { maxNotionalPerTrade: -1 },
      { maxSpreadPct: NaN }, { maxExitSpreadPct: Infinity }]) {
    assert.throws(() => createPaperLedger(bad), RangeError, "invalid ledger option rejected: " + JSON.stringify(bad));
  }
  await assert.rejects(async () => client.getReadOnly("/api/v2/trading/execution/orders"), /read-only/);
  console.log("eToro read-only adapter tests passed: quote/candle validation, auth headers, endpoint safety, and long-only local paper fills/fees.");
})().catch(error => { console.error(error); process.exitCode = 1; });
