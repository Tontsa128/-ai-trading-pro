"use strict";

// Read-only eToro adapter. This module intentionally has no order/trading methods.
const API_BASE = "https://public-api.etoro.com/api/v1";
const WS_URL = "wss://ws.etoro.com/ws";
const DEFAULT_MAX_AGE_MS = 15000;
const FORBIDDEN_PATH = /(?:^|\/)(?:trading\/execution|orders?|positions\/open)(?:\/|$)/i;

function requestId() {
  return require("node:crypto").randomUUID();
}

function makeHeaders(apiKey, userKey) {
  if (!apiKey || !userKey) throw new Error("eToro API credentials are not configured.");
  return {
    "x-api-key": apiKey,
    "x-user-key": userKey,
    "x-request-id": requestId(),
    Accept: "application/json"
  };
}

function safePath(path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") ||
      path.includes("\\") || /%(?:25|2e|2f|5c)/i.test(path) ||
      path.split("/").some(segment => segment === "." || segment === "..") ||
      FORBIDDEN_PATH.test(path)) {
    throw new TypeError("Only approved read-only eToro API paths are allowed.");
  }
  return path;
}

function normalizeRate(row, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS) {
  if (!row || typeof row !== "object") return null;
  const bid = Number(row.bid), ask = Number(row.ask), last = Number(row.lastPrice);
  const timestamp = Date.parse(row.timestamp);
  const instrumentId = Number(row.instrumentId);
  if (!Number.isSafeInteger(instrumentId) || instrumentId <= 0 ||
      ![bid, ask, last].every(Number.isFinite) || !(bid > 0) || !(ask >= bid) || !(last > 0) || !Number.isFinite(timestamp) ||
      timestamp > now || now - timestamp > maxAgeMs) return null;
  return {
    source: "ETORO", instrumentId,
    symbol: String(row.symbol || ""), bid, ask, lastPrice: last,
    spreadPct: ((ask - bid) / ((ask + bid) / 2)) * 100,
    timestamp, receivedAt: now
  };
}

function normalizeBidAskRate(row, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS) {
  if (!row || typeof row !== "object" || row.quoteType !== "realtime" ||
      !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return null;
  const instrumentId = Number(row.instrumentId);
  const bid = Number(row.bid), ask = Number(row.ask);
  const timestamp = Date.parse(row.date);
  if (!Number.isSafeInteger(instrumentId) || instrumentId <= 0 ||
      !Number.isFinite(bid) || !Number.isFinite(ask) || !(bid > 0) || !(ask >= bid) ||
      !Number.isFinite(timestamp) || timestamp > now || now - timestamp > maxAgeMs) return null;
  const midPrice = (bid + ask) / 2;
  return {
    source: "ETORO", instrumentId, bid, ask,
    lastPrice: null, midPrice, spread: ask - bid,
    spreadPct: ((ask - bid) / midPrice) * 100,
    timestamp, receivedAt: now, quoteType: "realtime"
  };
}

function normalizeCandle(row, now = Date.now()) {
  if (!row || typeof row !== "object") return null;
  const time = Date.parse(row.timestamp || row.time);
  const open = Number(row.open), high = Number(row.high);
  const low = Number(row.low), close = Number(row.close);
  const volume = row.volume == null ? null : Number(row.volume);
  if (!Number.isFinite(time) || time >= now || ![open, high, low, close].every(Number.isFinite) ||
      Math.min(open, high, low, close) <= 0 ||
      high < Math.max(open, close, low) || low > Math.min(open, close) ||
      (volume !== null && (!Number.isFinite(volume) || volume < 0))) return null;
  return { source: "ETORO", openTime: time, closeTime: time, open, high, low, close, volume, closed: true };
}

function createEtoroClient(options = {}) {
  const apiKey = options.apiKey || process.env.ETORO_API_KEY;
  const userKey = options.userKey || process.env.ETORO_USER_KEY;
  const fetchImpl = options.fetch || globalThis.fetch;
  const baseUrl = options.baseUrl || API_BASE;
  const maxAgeMs = options.maxAgeMs == null ? DEFAULT_MAX_AGE_MS : options.maxAgeMs;
  if (typeof fetchImpl !== "function") throw new Error("A Fetch-compatible HTTP client is required.");
  const parsedBaseUrl = new URL(baseUrl);
  if (parsedBaseUrl.protocol !== "https:" ||
      (parsedBaseUrl.hostname !== "public-api.etoro.com" && typeof options.fetch !== "function")) {
    throw new Error("eToro credentials may only be sent to the official HTTPS API host.");
  }

  async function requestJson(url) {
    const response = await fetchImpl(url.toString(), { method: "GET", headers: makeHeaders(apiKey, userKey) });
    if (response.status === 429) {
      const retryAfter = response.headers && typeof response.headers.get === "function"
        ? response.headers.get("retry-after") : null;
      throw new Error("eToro API rate limit reached (429)." + (retryAfter ? " Retry-After: " + retryAfter + "." : " Retry with backoff."));
    }
    if (!response.ok) throw new Error("eToro API request failed with HTTP " + response.status + ".");
    return response.json();
  }

  async function get(path, query = {}) {
    const endpoint = safePath(path);
    const url = new URL(baseUrl + endpoint);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    return requestJson(url);
  }

  async function getV2(path, query = {}) {
    const endpoint = safePath(path);
    if (!/^\/api\/v2\/(?:market-data\/rates|portfolios\/(?:rankings|[A-Za-z0-9_.-]{1,50}\/copiers))$/.test(endpoint)) {
      throw new TypeError("Only documented read-only eToro v2 paths are allowed.");
    }
    const url = new URL(endpoint, parsedBaseUrl.origin);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    return requestJson(url);
  }

  const rankingPeriods = new Set([
    "CurrMonth", "OneMonthAgo", "TwoMonthsAgo", "CurrQuarter", "ThreeMonthsAgo",
    "SixMonthsAgo", "CurrYear", "OneYearAgo", "LastYear", "LastTwoYears",
    "AbsOneYear", "AbsTwoYears"
  ]);
  const userSearchPeriods = new Set([
    "CurrMonth", "CurrQuarter", "CurrYear", "LastYear", "LastTwoYears",
    "OneMonthAgo", "TwoMonthsAgo", "ThreeMonthsAgo", "SixMonthsAgo", "OneYearAgo"
  ]);

  async function fetchMarketFeed(instrumentId, take = 20, type) {
    if (!Number.isSafeInteger(Number(instrumentId)) || Number(instrumentId) <= 0 ||
        !Number.isInteger(take) || take < 1 || take > 100 ||
        (type !== undefined && (typeof type !== "string" || !/^[A-Za-z_]{1,40}$/.test(type)))) {
      throw new TypeError("Invalid social feed request.");
    }
    return get("/feeds/markets/" + Number(instrumentId), { take, type });
  }

  return Object.freeze({
    async searchInstruments(query, options = {}) {
      if (typeof query !== "string" || !query.trim() || !options || typeof options !== "object" || Array.isArray(options)) throw new TypeError("Instrument search query is required.");
      const pageSize = options.pageSize == null ? 100 : Number(options.pageSize);
      const pageNumber = options.pageNumber == null ? 1 : Number(options.pageNumber);
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 || !Number.isInteger(pageNumber) || pageNumber < 1) throw new TypeError("Invalid instrument search pagination.");
      return get("/market-data/search", { fields: "instrumentId,internalSymbolFull,displayname,isCurrentlyTradable,isOpen,currentRate", internalSymbolFull: query.trim(), pageSize, pageNumber });
    },
    async getLiveBidAskRates(instrumentIds, now = Date.now()) {
      if (!Array.isArray(instrumentIds) || !instrumentIds.length || instrumentIds.length > 1000 ||
          instrumentIds.some(id => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
        throw new TypeError("One to one thousand valid eToro instrument IDs are required.");
      }
      const requestedIds = new Set(instrumentIds.map(Number));
      const payload = await getV2("/api/v2/market-data/rates", { instrumentIds: instrumentIds.join(",") });
      const rows = Array.isArray(payload.results) ? payload.results : [];
      return rows.map(row => normalizeBidAskRate(row, now, maxAgeMs))
        .filter(quote => quote && requestedIds.has(quote.instrumentId));
    },
    async getRates(instrumentIds, now = Date.now()) {
      if (!Array.isArray(instrumentIds) || !instrumentIds.length ||
          instrumentIds.some(id => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
        throw new TypeError("One or more valid eToro instrument IDs are required.");
      }
      const payload = await get("/market-data/instruments/rates", { instrumentIds: instrumentIds.join(",") });
      const rows = Array.isArray(payload.rates) ? payload.rates : [];
      return rows.map(row => normalizeRate(row, now, maxAgeMs)).filter(Boolean);
    },
    async getCandles(instrumentId, direction, interval, count, now = Date.now()) {
      if (!Number.isSafeInteger(Number(instrumentId)) || Number(instrumentId) <= 0 ||
          !["asc", "desc"].includes(direction) || !/^(?:OneMinute|FiveMinutes|FifteenMinutes|OneHour|OneDay)$/i.test(interval) ||
          !Number.isInteger(count) || count < 1 || count > 500) {
        throw new TypeError("Invalid eToro candle request.");
      }
      const path = "/market-data/instruments/" + Number(instrumentId) +
        "/history/candles/" + direction + "/" + interval + "/" + count;
      const payload = await get(path);
      const rows = Array.isArray(payload) ? payload : (payload.candles || payload.items || []);
      return rows.map(row => normalizeCandle(row, now)).filter(Boolean).sort((a, b) => a.openTime - b.openTime);
    },
    async getMarketFeed(instrumentId, take = 20, type) {
      return fetchMarketFeed(instrumentId, take, type);
    },
    async getInstrumentFeed(instrumentId, take = 20) {
      const payload = await fetchMarketFeed(instrumentId, take);
      return Array.isArray(payload.posts) ? payload.posts : (Array.isArray(payload.items) ? payload.items : []);
    },
    async getUserFeed(userId, take = 20) {
      if (!Number.isSafeInteger(Number(userId)) || Number(userId) <= 0 ||
          !Number.isInteger(take) || take < 1 || take > 100) throw new TypeError("Invalid user feed request.");
      return get("/feeds/users/" + Number(userId), { take });
    },
    async getUserProfiles(usernames) {
      if (!Array.isArray(usernames) || usernames.length < 1 || usernames.length > 20 ||
          usernames.some(name => typeof name !== "string" || !name.trim() || name.length > 50 || name.includes(","))) {
        throw new TypeError("One to twenty valid public eToro usernames are required.");
      }
      const payload = await get("/user-info/people", { usernames: usernames.map(name => name.trim()).join(",") });
      return Array.isArray(payload.users) ? payload.users : [];
    },
    async searchUsers(filters = {}) {
      if (!filters || typeof filters !== "object" || Array.isArray(filters)) throw new TypeError("User search filters must be an object.");
      const query = { ...filters, period: filters.period || "CurrYear" };
      if (!userSearchPeriods.has(query.period)) throw new TypeError("Unsupported eToro user-search period.");
      if (query.page !== undefined && (!Number.isInteger(query.page) || query.page < 1)) throw new TypeError("Invalid user-search page.");
      if (query.pageSize !== undefined && (!Number.isInteger(query.pageSize) || query.pageSize < 1 || query.pageSize > 100)) throw new TypeError("Invalid user-search page size.");
      for (const key of ["isTestAccount", "optIn", "blocked", "popularInvestor"]) {
        if (query[key] !== undefined && typeof query[key] !== "boolean") throw new TypeError("Invalid boolean user-search filter: " + key);
      }
      const allowed = new Set(["period", "isTestAccount", "optIn", "blocked", "page", "pageSize", "sort",
        "popularInvestor", "gainMax", "maxDailyRiskScoreMin", "maxDailyRiskScoreMax",
        "maxMonthlyRiskScoreMin", "maxMonthlyRiskScoreMax", "weeksSinceRegistrationMin",
        "countryId", "instrumentId", "instrumentPctMin", "instrumentPctMax"]);
      if (Object.keys(query).some(key => !allowed.has(key))) throw new TypeError("Unsupported eToro user-search filter.");
      for (const key of ["gainMax"]) {
        if (query[key] !== undefined && !Number.isFinite(Number(query[key]))) throw new TypeError("Invalid numeric user-search filter: " + key);
      }
      for (const key of ["maxDailyRiskScoreMin", "maxDailyRiskScoreMax", "maxMonthlyRiskScoreMin", "maxMonthlyRiskScoreMax"]) {
        if (query[key] !== undefined && (!Number.isInteger(Number(query[key])) || Number(query[key]) < 1 || Number(query[key]) > 10)) {
          throw new TypeError("Invalid risk-score user-search filter: " + key);
        }
      }
      for (const key of ["weeksSinceRegistrationMin", "countryId"]) {
        if (query[key] !== undefined && (!Number.isInteger(Number(query[key])) || Number(query[key]) < 0)) {
          throw new TypeError("Invalid integer user-search filter: " + key);
        }
      }
      for (const key of ["instrumentId"]) {
        if (query[key] !== undefined && (!Number.isSafeInteger(Number(query[key])) || Number(query[key]) === 0)) {
          throw new TypeError("Invalid instrument user-search filter.");
        }
      }
      for (const key of ["instrumentPctMin", "instrumentPctMax"]) {
        if (query[key] !== undefined && (!Number.isFinite(Number(query[key])) || Number(query[key]) < 0 || Number(query[key]) > 100)) {
          throw new TypeError("Invalid instrument percentage user-search filter.");
        }
      }
      const payload = await get("/user-info/people/search", query);
      return { totalItems: Number(payload.totalItems) || 0, items: Array.isArray(payload.items) ? payload.items : [] };
    },
    async getInvestorRankings(filters = {}) {
      if (!filters || typeof filters !== "object" || Array.isArray(filters)) throw new TypeError("Ranking filters must be an object.");
      const query = { ...filters, period: filters.period || "CurrYear" };
      if (!rankingPeriods.has(query.period)) throw new TypeError("Unsupported eToro ranking period.");
      if (query.page !== undefined && (!Number.isInteger(query.page) || query.page < 1)) throw new TypeError("Invalid ranking page.");
      if (query.pageSize !== undefined && (!Number.isInteger(query.pageSize) || query.pageSize < 1 || query.pageSize > 100)) throw new TypeError("Invalid ranking page size.");
      if (query.sort !== undefined && (typeof query.sort !== "string" || !/^-?[A-Za-z][A-Za-z0-9]*$/.test(query.sort))) throw new TypeError("Invalid ranking sort field.");
      if (query.popularInvestor !== undefined && typeof query.popularInvestor !== "boolean") throw new TypeError("Invalid popularInvestor filter.");
      const allowed = new Set(["period", "sort", "page", "pageSize", "country", "gainMin", "gainMax",
        "copiersMin", "copiersMax", "riskScoreMin", "riskScoreMax", "popularInvestor", "aumTier"]);
      if (Object.keys(query).some(key => !allowed.has(key))) throw new TypeError("Unsupported eToro ranking filter.");
      if (query.country !== undefined && (typeof query.country !== "string" || !/^[A-Z]{2}$/.test(query.country))) {
        throw new TypeError("Ranking country must be an ISO alpha-2 code.");
      }
      for (const key of ["gainMin", "gainMax"]) {
        if (query[key] !== undefined && !Number.isFinite(Number(query[key]))) throw new TypeError("Invalid ranking gain filter: " + key);
      }
      for (const key of ["copiersMin", "copiersMax", "aumTier"]) {
        if (query[key] !== undefined && (!Number.isInteger(Number(query[key])) || Number(query[key]) < 0)) {
          throw new TypeError("Invalid ranking integer filter: " + key);
        }
      }
      for (const key of ["riskScoreMin", "riskScoreMax"]) {
        if (query[key] !== undefined && (!Number.isInteger(Number(query[key])) || Number(query[key]) < 1 || Number(query[key]) > 10)) {
          throw new TypeError("Invalid ranking risk-score filter: " + key);
        }
      }
      if (query.copiersMin !== undefined && query.copiersMax !== undefined && Number(query.copiersMin) > Number(query.copiersMax)) {
        throw new TypeError("Ranking copier minimum exceeds maximum.");
      }
      if (query.gainMin !== undefined && query.gainMax !== undefined && Number(query.gainMin) > Number(query.gainMax)) {
        throw new TypeError("Ranking gain minimum exceeds maximum.");
      }
      return getV2("/api/v2/portfolios/rankings", query);
    },
    async getInvestorCopierStats(username) {
      if (typeof username !== "string" || !/^[A-Za-z0-9_.-]{1,50}$/.test(username)) {
        throw new TypeError("A valid public eToro username is required.");
      }
      return getV2("/api/v2/portfolios/" + username + "/copiers");
    },
    async getReadOnly(path, query = {}) {
      return get(path, query);
    }
  });
}

// Official WebSocket protocol message builders. Transport lifecycle is intentionally separate.
function createWebSocketAuthMessage(apiKey, userKey) {
  if (!apiKey || !userKey) throw new Error("eToro WebSocket credentials are not configured.");
  return { id: requestId(), operation: "Authenticate", data: { userKey, apiKey } };
}

function createWebSocketSubscribeMessage(instrumentIds, snapshot = false) {
  if (!Array.isArray(instrumentIds) || !instrumentIds.length ||
      instrumentIds.some(id => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
    throw new TypeError("Valid eToro instrument IDs are required for WebSocket subscription.");
  }
  return { id: requestId(), operation: "Subscribe", data: {
    topics: [...new Set(instrumentIds.map(id => "instrument:" + Number(id)))],
    snapshot: Boolean(snapshot)
  }};
}

function createWebSocketUnsubscribeMessage(instrumentIds) {
  if (!Array.isArray(instrumentIds) || !instrumentIds.length ||
      instrumentIds.some(id => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
    throw new TypeError("Valid eToro instrument IDs are required for WebSocket unsubscription.");
  }
  return { id: requestId(), operation: "Unsubscribe", data: {
    topics: [...new Set(instrumentIds.map(id => "instrument:" + Number(id)))]
  }};
}

function parseWebSocketMessage(input) {
  let value = input;
  if (value && typeof value === "object" && value.data !== undefined && !Buffer.isBuffer(value)) value = value.data;
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

// eToro rate pushes are batched in { messages: [...] }; each message.content
// is itself a JSON string containing the Trading.Instrument.Rate fields.
function parseWebSocketRateUpdates(input, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS) {
  const envelope = parseWebSocketMessage(input);
  if (!envelope || !Array.isArray(envelope.messages) || !Number.isFinite(now) ||
      !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return [];
  const updates = [];
  for (const item of envelope.messages) {
    if (!item || item.type !== "Trading.Instrument.Rate" ||
        typeof item.topic !== "string" || typeof item.content !== "string") continue;
    const topicMatch = /^instrument:(\d+)$/.exec(item.topic);
    if (!topicMatch) continue;
    let content;
    try { content = JSON.parse(item.content); } catch { continue; }
    if (!content || typeof content !== "object" || Array.isArray(content)) continue;
    const quote = normalizeRate({
      instrumentId: Number(topicMatch[1]),
      symbol: "",
      bid: content.Bid,
      ask: content.Ask,
      lastPrice: content.LastExecution,
      timestamp: content.Date
    }, now, maxAgeMs);
    if (!quote) continue;
    updates.push({
      ...quote,
      priceRateId: typeof content.PriceRateID === "string" ? content.PriceRateID : null,
      topic: item.topic,
      messageId: typeof item.id === "string" ? item.id : null,
      messageType: item.type
    });
  }
  return updates;
}

// Local-only long Spot-style paper ledger. SELL can only close an existing BUY.
//
// Cash accounting (paper only; this module never places real orders):
// - initialCash defaults to 1000, matching scripts/paper-trading-cycle.js.
//   Opening reserves notional + entry fee from cash; closing returns exit
//   notional - exit fee. A BUY whose total cost exceeds available cash is
//   rejected, so paper exposure can never be funded from thin air.
// - feeRate defaults to 0.001 (0.10% per side, the canonical COST_DEFAULTS
//   feePct in public/trading-engine.js). The previous default of 0 silently
//   flattered paper results. An explicit feeRate (including 0) is honoured
//   as a deliberate modelling choice and exposed in the snapshot; a stored
//   feeRate is reused on restore unless explicitly overridden.
// - The entry spread gate defaults to the canonical 0.15% (midpoint-based,
//   as in trading-engine). Instruments with legitimately wider spreads need
//   an explicit maxSpreadPct. Exits keep a wider sanity bound (default 5%,
//   the old gate) so a wide spread cannot trap an open position: the exit
//   already fills at bid, so closing pays the spread instead of avoiding it.
// - Per-trade notional is capped at maxExposurePct (default 25, the
//   canonical maxExposurePct) of equity-at-cost, and optionally at an
//   absolute maxNotionalPerTrade. Total open exposure is capped at
//   maxTotalExposurePct (default 100) of equity-at-cost; the cash
//   constraint usually binds first.
// - Snapshot equity is valued at entry cost (cash + open notional), not
//   marked to market, because a snapshot carries no quotes. It therefore
//   equals initialCash + realizedPnl - open entry fees (equityBasis).
// - Legacy snapshots without cash fields migrate by deriving cash from
//   initialCash + realizedPnl - open cost. If legacy positions cost more
//   than the (default or supplied) initialCash, cash goes negative rather
//   than fabricating funds; new opens stay blocked until closes restore a
//   sufficient balance. Closed-trade PnL fields are always recomputed from
//   prices/units/fees on restore, never trusted as stored.
const PAPER_LEDGER_DEFAULTS = Object.freeze({
  initialCash: 1000,
  feeRate: 0.001,
  maxSpreadPct: 0.15,
  maxExitSpreadPct: 5,
  maxExposurePct: 25,
  maxTotalExposurePct: 100
});
const CASH_EPSILON = 1e-9;

function createPaperLedger(options = {}) {
  const positions = new Map();
  const trades = [];
  const initial = options.initialSnapshot;
  const stored = initial && typeof initial === "object" ? initial : {};
  // initialCash is a historical fact once stored; a conflicting explicit
  // value is a configuration error, not a silent rebase of the account.
  if (options.initialCash != null && stored.initialCash != null &&
      Number(options.initialCash) !== Number(stored.initialCash)) {
    throw new RangeError("initialCash does not match the stored eToro paper ledger; refusing to rebase cash.");
  }
  const initialCash = Number(options.initialCash ?? stored.initialCash ?? PAPER_LEDGER_DEFAULTS.initialCash);
  const feeRate = Number(options.feeRate ?? stored.feeRate ?? PAPER_LEDGER_DEFAULTS.feeRate);
  const maxQuoteAgeMs = options.maxQuoteAgeMs == null ? DEFAULT_MAX_AGE_MS : Number(options.maxQuoteAgeMs);
  const maxSpreadPct = Number(options.maxSpreadPct ?? PAPER_LEDGER_DEFAULTS.maxSpreadPct);
  const maxExitSpreadPct = Number(options.maxExitSpreadPct ?? PAPER_LEDGER_DEFAULTS.maxExitSpreadPct);
  const maxExposurePct = Number(options.maxExposurePct ?? PAPER_LEDGER_DEFAULTS.maxExposurePct);
  const maxTotalExposurePct = Number(options.maxTotalExposurePct ?? PAPER_LEDGER_DEFAULTS.maxTotalExposurePct);
  const maxNotionalPerTrade = options.maxNotionalPerTrade == null ? null : Number(options.maxNotionalPerTrade);
  if (!Number.isFinite(initialCash) || initialCash <= 0) throw new RangeError("Invalid paper initial cash.");
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate > 0.1) throw new RangeError("Invalid paper fee rate.");
  if (!Number.isFinite(maxQuoteAgeMs) || maxQuoteAgeMs < 0) throw new RangeError("Invalid paper quote age limit.");
  if (!Number.isFinite(maxSpreadPct) || maxSpreadPct < 0 || maxSpreadPct > 100) throw new RangeError("Invalid paper entry spread limit.");
  if (!Number.isFinite(maxExitSpreadPct) || maxExitSpreadPct < 0 || maxExitSpreadPct > 100) throw new RangeError("Invalid paper exit spread limit.");
  if (!Number.isFinite(maxExposurePct) || maxExposurePct <= 0 || maxExposurePct > 100) throw new RangeError("Invalid paper per-trade exposure limit.");
  if (!Number.isFinite(maxTotalExposurePct) || maxTotalExposurePct <= 0 || maxTotalExposurePct > 100) throw new RangeError("Invalid paper total exposure limit.");
  if (maxNotionalPerTrade !== null && (!Number.isFinite(maxNotionalPerTrade) || maxNotionalPerTrade <= 0)) {
    throw new RangeError("Invalid paper per-trade notional limit.");
  }
  let cash = initialCash;
  let realizedPnl = 0;

  function validPaperQuote(quote, at, instrumentId, spreadLimitPct) {
    const timestamp = quote && Number(quote.timestamp);
    const bid = Number(quote && quote.bid), ask = Number(quote && quote.ask);
    const spreadPct = bid > 0 && ask >= bid ? ((ask - bid) / ((ask + bid) / 2)) * 100 : Infinity;
    return Boolean(quote && quote.source === "ETORO" &&
      Number(quote.instrumentId) === Number(instrumentId) &&
      Number.isFinite(bid) && Number.isFinite(ask) &&
      bid > 0 && ask >= bid && spreadPct <= spreadLimitPct &&
      Number.isFinite(timestamp) && timestamp <= at && at - timestamp <= maxQuoteAgeMs);
  }

  function openExposure() {
    let total = 0;
    for (const position of positions.values()) total += position.notional;
    return total;
  }
  // Equity valued at entry cost; see equityBasis note above.
  function equityAtCost() { return cash + openExposure(); }
  function money(value) { return Math.round(value * 100) / 100; }

  if (initial !== undefined) {
    if (!initial || initial.execution !== "LOCAL_PAPER_ONLY" ||
        !Array.isArray(initial.openPositions) || !Array.isArray(initial.closedTrades)) {
      throw new TypeError("Invalid eToro paper ledger snapshot; refusing to restore.");
    }
    let openCost = 0; // notional + entry fee reserved from cash by open positions
    for (const p of initial.openPositions) {
      if (!p || !Number.isSafeInteger(Number(p.instrumentId)) || Number(p.instrumentId) <= 0 ||
          p.action !== "BUY" || !Number.isFinite(Number(p.units)) || !(Number(p.units) > 0) ||
          !Number.isFinite(Number(p.entryPrice)) || !(Number(p.entryPrice) > 0) ||
          !Number.isFinite(Number(p.entryFee)) || Number(p.entryFee) < 0 ||
          !Number.isFinite(Number(p.openedAt)) || p.source !== "ETORO_PAPER") {
        throw new TypeError("Invalid open position in eToro paper snapshot.");
      }
      const key = String(Number(p.instrumentId));
      if (positions.has(key)) throw new TypeError("Duplicate position in eToro paper snapshot.");
      const notional = Number(p.entryPrice) * Number(p.units);
      if (!Number.isFinite(notional)) throw new TypeError("Invalid open position notional in eToro paper snapshot.");
      positions.set(key, { ...p, instrumentId: key, units: Number(p.units), entryPrice: Number(p.entryPrice),
        notional, entryFee: Number(p.entryFee), openedAt: Number(p.openedAt) });
      openCost += notional + Number(p.entryFee);
    }
    for (const t of initial.closedTrades) {
      if (!t || !Number.isSafeInteger(Number(t.instrumentId)) || Number(t.instrumentId) <= 0 ||
          t.action !== "BUY" || t.status !== "CLOSED" || t.source !== "ETORO_PAPER" ||
          !Number.isFinite(Number(t.units)) || !(Number(t.units) > 0) ||
          !Number.isFinite(Number(t.entryPrice)) || !(Number(t.entryPrice) > 0) ||
          !Number.isFinite(Number(t.exitPrice)) || !(Number(t.exitPrice) > 0) ||
          !Number.isFinite(Number(t.entryFee)) || Number(t.entryFee) < 0 ||
          !Number.isFinite(Number(t.exitFee)) || Number(t.exitFee) < 0 ||
          !Number.isFinite(Number(t.openedAt)) || !Number.isFinite(Number(t.closedAt)) ||
          Number(t.closedAt) < Number(t.openedAt)) {
        throw new TypeError("Invalid closed trade in eToro paper snapshot.");
      }
      // Recompute PnL from prices, units and fees; stored grossPnl/fees/
      // netPnl are never trusted, so a tampered or stale value cannot
      // inflate the restored cash balance.
      const units = Number(t.units), entryPrice = Number(t.entryPrice), exitPrice = Number(t.exitPrice);
      const entryFee = Number(t.entryFee), exitFee = Number(t.exitFee);
      const grossPnl = (exitPrice - entryPrice) * units;
      const fees = entryFee + exitFee;
      const netPnl = grossPnl - fees;
      if (![grossPnl, fees, netPnl].every(Number.isFinite)) {
        throw new TypeError("Invalid closed trade PnL in eToro paper snapshot.");
      }
      trades.push({ ...t, instrumentId: String(Number(t.instrumentId)), units, entryPrice, exitPrice,
        notional: entryPrice * units, exitNotional: exitPrice * units,
        entryFee, exitFee, fees, grossPnl, netPnl,
        openedAt: Number(t.openedAt), closedAt: Number(t.closedAt) });
      realizedPnl += netPnl;
    }
    const derivedCash = initialCash + realizedPnl - openCost;
    if (initial.cash != null) {
      const storedCash = Number(initial.cash);
      const tolerance = 1e-6 * Math.max(1, Math.abs(derivedCash));
      if (!Number.isFinite(storedCash) || Math.abs(storedCash - derivedCash) > tolerance) {
        throw new TypeError("Stored cash is inconsistent with eToro paper positions and trades; refusing to restore.");
      }
    }
    // Legacy snapshots have no cash field: derivedCash is the migration.
    // It may be negative for oversized legacy positions (see header note).
    cash = derivedCash;
  }

  function open(signal, quote, units, at = Date.now()) {
    if (!signal || signal.action !== "BUY" || !Number.isFinite(at) ||
        !validPaperQuote(quote, at, signal.instrumentId, maxSpreadPct) ||
        !Number.isFinite(Number(units)) || Number(units) <= 0) {
      throw new Error("Only BUY paper entries with a fresh, valid eToro quote and positive units are allowed.");
    }
    const key = String(Number(signal.instrumentId));
    if (!Number.isSafeInteger(Number(signal.instrumentId)) || Number(signal.instrumentId) <= 0) {
      throw new Error("A valid eToro instrument ID is required.");
    }
    if (positions.has(key)) throw new Error("A paper position already exists for this instrument.");
    const entry = Number(quote.ask);
    const notional = entry * Number(units);
    const entryFee = notional * feeRate;
    const totalCost = notional + entryFee;
    if (!Number.isFinite(notional) || !Number.isFinite(totalCost)) {
      throw new Error("Paper BUY notional is not finite; refusing to open.");
    }
    if (totalCost > cash + CASH_EPSILON) {
      throw new Error("Insufficient paper cash: BUY cost " + money(totalCost) +
        " exceeds available cash " + money(cash) + ".");
    }
    const equity = equityAtCost();
    const perTradeCap = Math.min(equity * maxExposurePct / 100,
      maxNotionalPerTrade === null ? Infinity : maxNotionalPerTrade);
    if (notional > perTradeCap + CASH_EPSILON) {
      throw new Error("Paper BUY notional " + money(notional) +
        " exceeds the per-trade limit " + money(perTradeCap) + ".");
    }
    const totalCap = equity * maxTotalExposurePct / 100;
    if (openExposure() + notional > totalCap + CASH_EPSILON) {
      throw new Error("Paper BUY would exceed the total exposure limit " + money(totalCap) + ".");
    }
    const position = { instrumentId: key, action: "BUY", units: Number(units), entryPrice: entry,
      notional, entryFee, openedAt: at, source: "ETORO_PAPER" };
    positions.set(key, position);
    cash -= totalCost;
    return { ...position };
  }

  function close(instrumentId, quote, at = Date.now()) {
    const key = String(Number(instrumentId)), position = positions.get(key);
    if (!position || !Number.isFinite(at) || at < position.openedAt ||
        !validPaperQuote(quote, at, instrumentId, maxExitSpreadPct)) {
      throw new Error("Invalid paper close; matching BUY position and fresh, valid eToro quote required.");
    }
    const exit = Number(quote.bid);
    const exitNotional = exit * position.units;
    const gross = (exit - position.entryPrice) * position.units;
    const exitFee = exitNotional * feeRate;
    const netPnl = gross - position.entryFee - exitFee;
    if (![exitNotional, gross, exitFee, netPnl].every(Number.isFinite)) {
      throw new Error("Paper close proceeds are not finite; refusing to close.");
    }
    const trade = { ...position, exitPrice: exit, exitNotional, closedAt: at, exitFee,
      fees: position.entryFee + exitFee, grossPnl: gross, netPnl,
      status: "CLOSED", source: "ETORO_PAPER" };
    positions.delete(key);
    trades.push(trade);
    cash += exitNotional - exitFee;
    realizedPnl += netPnl;
    return { ...trade };
  }

  return Object.freeze({
    open, close,
    snapshot() { return { openPositions: Array.from(positions.values()).map(p => ({ ...p })),
      closedTrades: trades.map(t => ({ ...t })),
      initialCash, cash, realizedPnl, openExposure: openExposure(),
      equity: equityAtCost(), equityBasis: "ENTRY_COST",
      feeRate, maxSpreadPct, maxExitSpreadPct, maxExposurePct,
      maxTotalExposurePct, maxNotionalPerTrade,
      execution: "LOCAL_PAPER_ONLY" }; }
  });
}

module.exports = { API_BASE, WS_URL, DEFAULT_MAX_AGE_MS, PAPER_LEDGER_DEFAULTS, normalizeRate, normalizeBidAskRate, normalizeCandle, createEtoroClient, createPaperLedger, safePath, createWebSocketAuthMessage, createWebSocketSubscribeMessage, createWebSocketUnsubscribeMessage, parseWebSocketMessage, parseWebSocketRateUpdates };
