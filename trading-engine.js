/* Rahasampo Radar: deterministic indicator and spot-risk engine.
   No exchange orders are sent. This is not an AI model or a guarantee of returns. */
(function (root) {
  "use strict";
  var PERIOD = 14;
  var MIN_VOLUME_RATIO = 0.5;
  var MIN_LEVEL_CLEARANCE_ATR = 0.5;
  var COST_DEFAULTS = { feePct: 0.10, slippagePct: 0.05, riskPct: 0.50, maxExposurePct: 25, minRewardCostMultiple: 1.5 };
  // Strategy profile: the entry gates as data, so experiment variants can
  // be backtested and run in the paper trader without forking the engine.
  // The default profile is the original strict strategy, unchanged; every
  // caller that passes no profile gets exactly the old behaviour. A
  // profile can only move the listed gates; data-quality, spread,
  // volatility and level-clearance gates always apply.
  // confirmation: "both" (4h and 1d), "either", "first" (4h), "second"
  // (1d) or "none". requireTrend=false drops the EMA trend core (for
  // dip/mean-reversion shadow profiles that must be able to buy below
  // EMA200); maxOverextensionAtr moves the EMA21 distance gate. Both
  // default to the original strict behaviour.
  var DEFAULT_STRATEGY_PROFILE = Object.freeze({
    name: "strict", rsiLongMin: 50, rsiLongMax: 68, rsiShortMin: 32, rsiShortMax: 50,
    requireMacd: true, adxMin: 18, requireDi: true, confirmation: "both",
    requireTrend: true, maxOverextensionAtr: 1.6,
    stopAtr: 1.5, targetAtr: 2.5
  });
  function normalizeProfile(raw) {
    var p = Object.assign({}, DEFAULT_STRATEGY_PROFILE, raw && typeof raw === "object" ? raw : {});
    function num(v, fallback, min, max) {
      var n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    }
    p.name = typeof p.name === "string" && p.name ? p.name : "strict";
    p.rsiLongMin = num(p.rsiLongMin, 50, 0, 100);
    p.rsiLongMax = Math.max(p.rsiLongMin, num(p.rsiLongMax, 68, 0, 100));
    p.rsiShortMin = num(p.rsiShortMin, 32, 0, 100);
    p.rsiShortMax = Math.max(p.rsiShortMin, num(p.rsiShortMax, 50, 0, 100));
    p.requireMacd = p.requireMacd !== false;
    p.adxMin = num(p.adxMin, 18, 0, 100);
    p.requireDi = p.requireDi !== false;
    p.requireTrend = p.requireTrend !== false;
    p.maxOverextensionAtr = num(p.maxOverextensionAtr, 1.6, 0.1, 10);
    p.confirmation = ["both", "either", "first", "second", "none"].indexOf(p.confirmation) >= 0
      ? p.confirmation : "both";
    p.stopAtr = num(p.stopAtr, 1.5, 0.1, 10);
    p.targetAtr = num(p.targetAtr, 2.5, 0.1, 20);
    return p;
  }
  function rsiRangeText(min, max) { return min + "–" + max; }

  function number(v) { return Number.isFinite(Number(v)) ? Number(v) : NaN; }
  // Percent option with fallback only for missing/non-finite values.
  // An explicit 0 (no risk / no exposure) must stay 0; the previous
  // `number(v) || fallback` form silently turned 0 into the default.
  function pctOption(v, fallback, min, max) {
    var n = number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  }
  function average(values) {
    var ok = values.filter(Number.isFinite);
    return ok.length ? ok.reduce(function (a, b) { return a + b; }, 0) / ok.length : NaN;
  }
  function ema(values, period) {
    var out = Array(values.length).fill(null), k = 2 / (period + 1), prev = null;
    values.forEach(function (v, i) {
      if (!Number.isFinite(v)) return;
      prev = prev === null ? v : v * k + prev * (1 - k);
      out[i] = prev;
    });
    return out;
  }
  function wilder(values, period) {
    var out = Array(values.length).fill(null), prev = null, seed = 0;
    for (var i = 0; i < values.length; i++) {
      var v = Number.isFinite(values[i]) ? values[i] : 0;
      if (i > 0 && i <= period) seed += v;
      if (i === period) { prev = seed / period; out[i] = prev; }
      else if (i > period && prev !== null) { prev = (prev * (period - 1) + v) / period; out[i] = prev; }
    }
    return out;
  }
  // Same filtering as parseKlines, but reports how many raw rows were
  // dropped and why, so callers can log data loss instead of silently
  // analysing a shorter series. Dropped rows are never repaired or
  // interpolated; continuity is checked separately (checkCandleContinuity).
  function parseKlinesWithDiagnostics(raw, nowMs) {
    var now = nowMs || Date.now();
    if (!Array.isArray(raw)) throw new Error("Markkinadata ei ole odotetussa muodossa.");
    var dropped = { unfinished: 0, invalid: 0, duplicate: 0, total: 0 };
    var closed = raw.filter(function (k) {
      if (!Array.isArray(k)) { dropped.invalid++; return false; }
      if (!(Number(k[6]) < now)) { dropped.unfinished++; return false; }
      return true;
    });
    var valid = closed.map(function (k) {
        return { time: Number(k[0]), closeTime: Number(k[6]), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] };
      }).filter(function (b) {
        var ok = [b.time,b.closeTime,b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite) && b.closeTime > b.time && b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0 && b.volume >= 0 && b.high >= Math.max(b.open,b.close,b.low) && b.low <= Math.min(b.open,b.close,b.high);
        if (!ok) dropped.invalid++;
        return ok;
      }).sort(function (a, b) { return a.time - b.time; });
    // Duplicate candles (e.g. overlapping paginated fetches) would
    // double-count one interval in every indicator; keep the first.
    var seen = {};
    var bars = valid.filter(function (b) {
      if (seen[b.time]) { dropped.duplicate++; return false; }
      seen[b.time] = true; return true;
    });
    dropped.total = dropped.unfinished + dropped.invalid + dropped.duplicate;
    return { bars: bars, dropped: dropped, received: raw.length };
  }
  function parseKlines(raw, nowMs) {
    return parseKlinesWithDiagnostics(raw, nowMs).bars;
  }
  // Fail-closed continuity check for a closed-candle series. The expected
  // interval is taken from the parameter when given, otherwise inferred as
  // the median positive step. Any missing, overlapping, duplicated or
  // out-of-order candle makes ok=false; nothing is filled in. Callers that
  // trade on the series must refuse new entries when ok is false.
  function checkCandleContinuity(bars, expectedIntervalMs) {
    var list = Array.isArray(bars) ? bars : [], gaps = [], diffs = [], invalidTimestamps = 0;
    for (var i = 1; i < list.length; i++) {
      var prevTime = list[i - 1] && Number(list[i - 1].time), time = list[i] && Number(list[i].time);
      if (!Number.isFinite(prevTime) || !Number.isFinite(time)) { invalidTimestamps++; continue; }
      if (time - prevTime > 0) diffs.push(time - prevTime);
    }
    var expected = number(expectedIntervalMs);
    if (!(expected > 0) && diffs.length) {
      var sorted = diffs.slice().sort(function (a, b) { return a - b; });
      expected = sorted[Math.floor(sorted.length / 2)];
    }
    if (!(expected > 0) || list.length < 2) {
      return { ok: false, expectedIntervalMs: null, checked: list.length, gaps: gaps,
        invalidTimestamps: invalidTimestamps,
        reason: "Kynttiläväliä ei voitu päätellä tai sarja on liian lyhyt jatkuvuustarkistukseen." };
    }
    var tolerance = Math.max(1, expected * 0.0001);
    for (var j = 1; j < list.length; j++) {
      var from = list[j - 1] && Number(list[j - 1].time), to = list[j] && Number(list[j].time);
      if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
      var diff = to - from;
      if (diff <= 0) {
        gaps.push({ index: j, type: "duplicate-or-out-of-order", fromTime: from, toTime: to,
          actualIntervalMs: diff, missingCandles: 0 });
      } else if (diff > expected + tolerance) {
        gaps.push({ index: j, type: "gap", fromTime: from, toTime: to,
          actualIntervalMs: diff, missingCandles: Math.max(1, Math.round(diff / expected) - 1) });
      } else if (diff < expected - tolerance) {
        gaps.push({ index: j, type: "overlap", fromTime: from, toTime: to,
          actualIntervalMs: diff, missingCandles: 0 });
      }
    }
    return { ok: gaps.length === 0 && invalidTimestamps === 0,
      expectedIntervalMs: expected, checked: list.length, gaps: gaps,
      invalidTimestamps: invalidTimestamps };
  }
  function enrich(bars) {
    var closes = bars.map(function (b) { return b.close; });
    var ranges = [], gains = [], losses = [], plusDm = [], minusDm = [];
    for (var i = 0; i < bars.length; i++) {
      var b = bars[i], p = bars[i - 1];
      ranges.push(p ? Math.max(b.high - b.low, Math.abs(b.high - p.close), Math.abs(b.low - p.close)) : b.high - b.low);
      var delta = p ? b.close - p.close : 0;
      gains.push(Math.max(delta,0)); losses.push(Math.max(-delta,0));
      var up = p ? b.high - p.high : 0, down = p ? p.low - b.low : 0;
      plusDm.push(up > down && up > 0 ? up : 0);
      minusDm.push(down > up && down > 0 ? down : 0);
    }
    var e9=ema(closes,9), e21=ema(closes,21), e50=ema(closes,50), e200=ema(closes,200);
    var gainAvg=wilder(gains,PERIOD), lossAvg=wilder(losses,PERIOD), rsi=closes.map(function (_,i) {
      if (gainAvg[i] === null || lossAvg[i] === null) return null;
      if (lossAvg[i] === 0) return gainAvg[i] === 0 ? 50 : 100;
      return 100 - 100/(1+gainAvg[i]/lossAvg[i]);
    });
    var atr=wilder(ranges,PERIOD), plusAvg=wilder(plusDm,PERIOD), minusAvg=wilder(minusDm,PERIOD);
    var pdi=atr.map(function (a,i) { return a > 0 && plusAvg[i] !== null ? 100*plusAvg[i]/a : null; });
    var mdi=atr.map(function (a,i) { return a > 0 && minusAvg[i] !== null ? 100*minusAvg[i]/a : null; });
    var dx=atr.map(function (_,i) {
      if (!Number.isFinite(pdi[i]) || !Number.isFinite(mdi[i]) || pdi[i]+mdi[i] === 0) return null;
      return 100*Math.abs(pdi[i]-mdi[i])/(pdi[i]+mdi[i]);
    });
    var adx=Array(bars.length).fill(null), dxSeed=0, previousAdx=null;
    for (var ai=PERIOD;ai<dx.length;ai++) {
      var dxValue=Number.isFinite(dx[ai])?dx[ai]:0;
      if (ai<2*PERIOD-1) dxSeed+=dxValue;
      else if (ai===2*PERIOD-1) { previousAdx=(dxSeed+dxValue)/PERIOD; adx[ai]=previousAdx; }
      else { previousAdx=(previousAdx*(PERIOD-1)+dxValue)/PERIOD; adx[ai]=previousAdx; }
    }
    var e12=ema(closes,12), e26=ema(closes,26);
    var macd=e12.map(function(v,i){ return v-e26[i]; });
    var macdSignal=ema(macd,9);
    var hist=macd.map(function(v,i){ return v-macdSignal[i]; });
    var volAvg=bars.map(function (_,i) { return i >= 20 ? average(bars.slice(i-20,i).map(function(b){return b.volume;})) : null; });
    var volumeRatio=bars.map(function(b,i){ return Number.isFinite(volAvg[i]) && volAvg[i]>0 ? b.volume/volAvg[i] : null; });
    return bars.map(function(b,i) {
      return Object.assign({},b,{ema9:e9[i],ema21:e21[i],ema50:e50[i],ema200:e200[i],rsi:rsi[i],atr:atr[i],
        atrPct:atr[i]/b.close*100, pdi:pdi[i],mdi:mdi[i],adx:adx[i],macd:macd[i],macdSignal:macdSignal[i],
        macdHist:hist[i],volumeRatio:volumeRatio[i]});
    });
  }
  function trendLabelFi(bias) { return bias === "bull" ? "NOUSU" : bias === "bear" ? "LASKU" : "Ei vahvistusta"; }
  function fixed(value, digits) { return Number.isFinite(value) ? value.toFixed(digits) : "ei saatavilla"; }
  function signedFixed(value, digits) { return Number.isFinite(value) ? (value > 0 ? "+" : "") + value.toFixed(digits) : "ei saatavilla"; }
  function fixedFi(value, digits) { if (!Number.isFinite(value)) return "ei saatavilla"; return root.RahasampoFormat ? root.RahasampoFormat.number(value, digits) : value.toLocaleString("fi-FI", {minimumFractionDigits:digits,maximumFractionDigits:digits}); }
  function signedFixedFi(value, digits) { return Number.isFinite(value) ? (value > 0 ? "+" : "") + fixedFi(value, digits) : "ei saatavilla"; }
  // Percent inputs are expressed in percentage points; half the spread is charged per side.
  function estimatePerSideFriction(feePct, slippagePct, spreadPct) {
    var feeRate = Math.max(0, number(feePct) || 0) / 100;
    var slipRate = Math.max(0, number(slippagePct) || 0) / 100;
    var spreadValue = number(spreadPct);
    var spreadRate = Number.isFinite(spreadValue) ? Math.max(0, spreadValue) / 200 : 0;
    return feeRate + slipRate + spreadRate;
  }
  function estimateRoundTripFriction(feePct, slippagePct, spreadPct) {
    return 2 * estimatePerSideFriction(feePct, slippagePct, spreadPct);
  }
  // Barrier-trade cost math, all inputs in percentage points. A target hit
  // nets targetPct - roundTripFrictionPct and a stop hit loses
  // stopPct + roundTripFrictionPct, so the win rate that exactly breaks
  // even is loss / (win + loss). Returns null when the target does not
  // clear friction at all (no win rate <= 100% can break even) or the
  // inputs are invalid. This is arithmetic, not a profitability claim.
  function breakevenMath(targetPct, stopPct, roundTripFrictionPct) {
    var target = number(targetPct), stop = number(stopPct), friction = number(roundTripFrictionPct);
    if (!Number.isFinite(target) || !Number.isFinite(stop) || !Number.isFinite(friction) ||
        target <= 0 || stop <= 0 || friction < 0) return null;
    var netWinPct = target - friction, netLossPct = stop + friction;
    if (netWinPct < 0) return { netWinPct: netWinPct, netLossPct: netLossPct, breakevenWinRatePct: null };
    return { netWinPct: netWinPct, netLossPct: netLossPct,
      breakevenWinRatePct: netLossPct / (netWinPct + netLossPct) * 100 };
  }
  function costRewardDetail(x) {
    return "Tavoite " + fixedFi(Number.isFinite(x.targetAtr) ? x.targetAtr : 2.5, 1) + " ATR; arvioitu edestakainen kustannus " + fixedFi(x.roundTripCostPerUnit, 2) + " USDT/kolikko; tuotto/kulu-suhde " + fixedFi(x.rewardCostRatio, 2) + "×; vaaditaan vähintään " + fixedFi(x.minRewardCostMultiple, 2) + "×.";
  }
  function describeCheck(x, b, main, higher, checks, side, supportRoom, resistanceRoom, spreadPct, priceAgeMs, referencePrice) {
    if (x.name.indexOf("MACD-histogrammi") === 0) {
      var bearishMacd = x.name.indexOf("negatiivinen") >= 0;
      var requirement = bearishMacd ? "< 0 (laskusuunnan ehto)" : "> 0 (noususuunnan ehto)";
      return "MACD-histogrammi " + signedFixedFi(b.macdHist, 2) + "; vaaditaan " + requirement + "; " + (x.ok ? "ehto täyttyy" : "ehto ei täyty");
    }
    if (x.name.indexOf("Volyymi") === 0) {
      var ratio = Number.isFinite(b.volumeRatio) ? fixedFi(b.volumeRatio, 2) + "×" : "ei saatavilla";
      return "Volyymi " + ratio + " (" + (x.ok ? "vaatimus ≥ 0,50× täyttyy" : "vaatimus ≥ 0,50× ei täyty") + ")";
    }
    if (x.name.indexOf("Kaksi suurempaa aikaväliä") === 0 || x.name.indexOf("Suurempi aikaväli vahvistaa") === 0 || x.name.indexOf("Suurempien aikavälien vahvistus") === 0) {
      var labels = Array.isArray(x.higherLabels) && x.higherLabels.length === higher.length ? x.higherLabels :
        (higher.length >= 3 ? ["1 h", "4 h", "1 d"] : ["4 h", "1 d"]);
      var firstRequired = higher.length >= 3 ? 1 : 0;
      var requiredLabels = labels.slice(firstRequired);
      var higherSummary = higher.map(function (item, index) {
        return labels[index] + ": " + trendLabelFi(item && item.checks ? item.checks.bias : "neutral");
      }).join(", ");
      var requiredBias = side === "SELL" ? "bear" : "bull";
      var requiredText = x.confirmation === "either" ? requiredLabels.join(" tai ")
        : x.confirmation === "first" ? requiredLabels[0]
        : x.confirmation === "second" ? requiredLabels[requiredLabels.length - 1]
        : x.confirmation === "none" ? "ei vaadita"
        : requiredLabels.join(" ja ");
      return higherSummary + "; vahvistus vaatii " + requiredText + ": " + trendLabelFi(requiredBias) +
        (x.ok ? "" : ". Vahvistus puuttuu: vaaditaan " + requiredText + " " + (side === "SELL" ? "laskua" : "nousua") + ".");
    }
    if (x.name.indexOf("Myynnille tilaa tukeen") === 0) {
      var supportDistance = referencePrice - main.support;
      var supportMin = 0.5 * b.atr;
      return "Tukea " + fixedFi(supportRoom, 2) + " ATR:n päässä; vaaditaan vähintään 0,50 ATR. Viitehinta " + fixedFi(referencePrice, 2) +
        "; tuki " + fixedFi(main.support, 2) + "; hintaero " + fixedFi(supportDistance, 2) + " USDT. " + costRewardDetail(x);
    }
    if (x.name.indexOf("Ostolle tilaa vastukseen") === 0) {
      var resistanceDistance = main.resistance - referencePrice;
      var resistanceMin = 0.5 * b.atr;
      return "Viitehinta " + fixedFi(referencePrice, 2) + "; vastus " + fixedFi(main.resistance, 2) + "; etäisyys " + fixedFi(resistanceDistance, 2) +
        " USDT (" + fixedFi(resistanceRoom, 2) + " ATR); vaatimus ≥ " + fixedFi(resistanceMin, 2) + " (0,50 ATR). " + costRewardDetail(x);
    }
    if (x.name === "Hinta ei ole liian kaukana EMA 21:stä") {
      var emaDistanceAtr = Number.isFinite(b.atr) && b.atr > 0 ? Math.abs(b.close-b.ema21)/b.atr : NaN;
      return (x.ok ? "Hinta ei ole liian kaukana" : "Hinta on liian kaukana") + " EMA 21:stä: " +
        fixedFi(Math.abs(b.close-b.ema21), 2) + " USDT (" + fixedFi(emaDistanceAtr, 2) +
        " ATR; sallittu enintään " + fixedFi(Number.isFinite(x.limit) ? x.limit : 1.6, 2) +
        " ATR); " + (x.ok ? "ehto täyttyy" : "ehto ei täyty");
    }
    if (x.name.indexOf("Ei poikkeuksellisen suuri ATR-volatiliteetti") === 0) {
      return "ATR-volatiliteetti " + fixedFi(b.atrPct, 2) + " %; raja enintään 3.00 %; " + (x.ok ? "ehto täyttyy" : "ehto ei täyty");
    }
    if (x.name.indexOf("Riittävästi historiadataa") === 0) {
      return main.high.length + " suljettua kynttilää; vähimmäismäärä 220";
    }
    if (x.name.indexOf("Hinta EMA 200:n") === 0) {
      var priceRelation = b.close > b.ema200 ? "yläpuolella" : b.close < b.ema200 ? "alapuolella" : "samalla tasolla";
      return "Sulkuhinta " + fixedFi(b.close, 2) + " on EMA 200:n (" + fixedFi(b.ema200, 2) + ") " + priceRelation;
    }
    if (x.name.indexOf("EMA 50 EMA 200:n") === 0) {
      var ema50Relation = b.ema50 > b.ema200 ? "yläpuolella" : b.ema50 < b.ema200 ? "alapuolella" : "samalla tasolla";
      return "EMA 50 = " + fixedFi(b.ema50, 2) + " on EMA 200:n (" + fixedFi(b.ema200, 2) + ") " + ema50Relation;
    }
    if (x.name.indexOf("EMA 9 EMA 21:n") === 0) {
      var ema9Relation = b.ema9 > b.ema21 ? "yläpuolella" : b.ema9 < b.ema21 ? "alapuolella" : "samalla tasolla";
      return "EMA 9 = " + fixedFi(b.ema9, 2) + " on EMA 21:n (" + fixedFi(b.ema21, 2) + ") " + ema9Relation;
    }
    if (x.name.indexOf("RSI ") === 0) {
      var rsiMatch = x.name.match(/(\d+)–(\d+)/);
      var rsiRange = rsiMatch ? rsiMatch[1] + "–" + rsiMatch[2] : "50–68";
      return "RSI (14) = " + fixedFi(b.rsi, 1) + "; vaadittu alue " + rsiRange + "; " + (x.ok ? "ehto täyttyy" : "ehto ei täyty");
    }
    if (x.name.indexOf("ADX ") === 0) {
      var diText = "DI+ " + fixedFi(b.pdi, 1) + " / DI− " + fixedFi(b.mdi, 1);
      var adxMatch = x.name.match(/vähintään (\d+)/);
      return "ADX (14) = " + fixedFi(b.adx, 1) + "; vähintään " + (adxMatch ? adxMatch[1] : "18") + "; " + diText + "; " + (x.ok ? "ehto täyttyy" : "ehto ei täyty");
    }
    if (x.name.indexOf("Osto/myyntihajonta") === 0) {
      return "Hajonta " + fixedFi(spreadPct, 4) + " %; raja enintään 0,15 %; " + (x.ok ? "ehto täyttyy" : "ehto ei täyty");
    }
    if (x.name.indexOf("Markkinahinta tuore") === 0 || x.name.indexOf("Historiallinen kynttilä sulkeutunut") === 0) {
      return "Ikä " + fixedFi(priceAgeMs / 1000, 1) + " s; raja 30 s";
    }
    return x.name;
  }
  function explainCandle(b, rawProfile) {
    var prof = normalizeProfile(rawProfile);
    var bull=prof.requireTrend?[{name:"Hinta EMA 200:n yläpuolella",ok:b.close>b.ema200},{name:"EMA 50 EMA 200:n yläpuolella",ok:b.ema50>b.ema200},{name:"EMA 9 EMA 21:n yläpuolella",ok:b.ema9>b.ema21}]:[];
    if (prof.requireMacd) bull.push({name:"MACD-histogrammi positiivinen (nousupainotteinen)",ok:b.macdHist>0});
    bull.push({name:"RSI " + rsiRangeText(prof.rsiLongMin, prof.rsiLongMax) + " (ei ylikuumentunut)",ok:b.rsi>=prof.rsiLongMin&&b.rsi<=prof.rsiLongMax});
    bull.push({name:"ADX vähintään " + prof.adxMin + (prof.requireDi ? " ja ostajien suunta vahvempi" : ""),ok:b.adx>=prof.adxMin&&(!prof.requireDi||b.pdi>b.mdi)});
    bull.push({name:"Volyymi vähintään 0,5× edeltävän 20 kynttilän keskiarvo",ok:Number.isFinite(b.volumeRatio)&&b.volumeRatio>=MIN_VOLUME_RATIO});
    var bear=prof.requireTrend?[{name:"Hinta EMA 200:n alapuolella",ok:b.close<b.ema200},{name:"EMA 50 EMA 200:n alapuolella",ok:b.ema50<b.ema200},{name:"EMA 9 EMA 21:n alapuolella",ok:b.ema9<b.ema21}]:[];
    if (prof.requireMacd) bear.push({name:"MACD-histogrammi negatiivinen (laskupainotteinen)",ok:b.macdHist<0});
    bear.push({name:"RSI " + rsiRangeText(prof.rsiShortMin, prof.rsiShortMax) + " (ei ylikuumentunut)",ok:b.rsi>=prof.rsiShortMin&&b.rsi<=prof.rsiShortMax});
    bear.push({name:"ADX vähintään " + prof.adxMin + (prof.requireDi ? " ja myyjien suunta vahvempi" : ""),ok:b.adx>=prof.adxMin&&(!prof.requireDi||b.mdi>b.pdi)});
    bear.push({name:"Volyymi vähintään 0,5× edeltävän 20 kynttilän keskiarvo",ok:Number.isFinite(b.volumeRatio)&&b.volumeRatio>=MIN_VOLUME_RATIO});
    var bullN=bull.filter(function(x){return x.ok;}).length,bearN=bear.filter(function(x){return x.ok;}).length,bias="neutral";
    if(b.close>b.ema200&&b.ema50>b.ema200&&b.ema9>b.ema21)bias="bull";
    if(b.close<b.ema200&&b.ema50<b.ema200&&b.ema9<b.ema21)bias="bear";
    return {bull:bull,bear:bear,bullN:bullN,bearN:bearN,bias:bias};
  }
  function analyzeSeriesAt(series,index,lightweight,rawProfile) {
    var prof = normalizeProfile(rawProfile);
    if(!Array.isArray(series)||index<219||index>=series.length)throw new Error("Tarvitaan vähintään 220 sulkeutunutta kynttilää EMA 200 -suodattimeen.");
    var b=series[index],bias=b.close>b.ema200&&b.ema50>b.ema200&&b.ema9>b.ema21?"bull":b.close<b.ema200&&b.ema50<b.ema200&&b.ema9<b.ema21?"bear":"neutral";
    var checks=lightweight?{bias:bias}:explainCandle(b,prof);
    var longCore=(!prof.requireTrend||(b.close>b.ema200&&b.ema50>b.ema200&&b.ema9>b.ema21))&&(!prof.requireMacd||b.macdHist>0)&&b.rsi>=prof.rsiLongMin&&b.rsi<=prof.rsiLongMax&&b.adx>=prof.adxMin&&(!prof.requireDi||b.pdi>b.mdi)&&Number.isFinite(b.volumeRatio)&&b.volumeRatio>=MIN_VOLUME_RATIO;
    var shortCore=(!prof.requireTrend||(b.close<b.ema200&&b.ema50<b.ema200&&b.ema9<b.ema21))&&(!prof.requireMacd||b.macdHist<0)&&b.rsi>=prof.rsiShortMin&&b.rsi<=prof.rsiShortMax&&b.adx>=prof.adxMin&&(!prof.requireDi||b.mdi>b.pdi)&&Number.isFinite(b.volumeRatio)&&b.volumeRatio>=MIN_VOLUME_RATIO;
    var validEmaDistance=Number.isFinite(b.close)&&Number.isFinite(b.ema21)&&Number.isFinite(b.atr)&&b.atr>0;var overextended=!validEmaDistance||Math.abs(b.close-b.ema21)>prof.maxOverextensionAtr*b.atr,highVolatility=!Number.isFinite(b.atrPct)||b.atrPct>3;
    var prior=series.slice(Math.max(0,index-30),index);
    return {bar:b,checks:checks,longCore:longCore,shortCore:shortCore,overextended:overextended,highVolatility:highVolatility,support:Math.min.apply(null,prior.map(function(x){return x.low;})),resistance:Math.max.apply(null,prior.map(function(x){return x.high;})),high:{length:index+1}};
  }
  function analyzeSeries(series,rawProfile) {
    if(!Array.isArray(series)||series.length<220)throw new Error("Tarvitaan vähintään 220 sulkeutunutta kynttilää EMA 200 -suodattimeen.");
    var enriched=series[0]&&Object.prototype.hasOwnProperty.call(series[0],"ema200")?series:enrich(series);
    return analyzeSeriesAt(enriched,enriched.length-1,false,rawProfile);
  }
  function evaluateSignal(main,higher,market,options) {
    // Missing confirmation/market data must fail closed (WAIT), not throw.
    higher=Array.isArray(higher)?higher:[]; market=market||{};
    var opts=Object.assign({},COST_DEFAULTS,options||{}),b=main.bar;
    var prof=normalizeProfile(opts.profile);
    var checks=explainCandle(b,prof);
    var spreadPct=market.bid>0&&market.ask>=market.bid?(market.ask-market.bid)/((market.ask+market.bid)/2)*100:Infinity;
    var rawPriceAgeMs=opts.historical?0:Date.now()-Number(market.closeTime||0);var priceAgeMs=rawPriceAgeMs<0&&rawPriceAgeMs>=-5000?0:rawPriceAgeMs;
    var overextendedProf=!(Number.isFinite(b.close)&&Number.isFinite(b.ema21)&&Number.isFinite(b.atr)&&b.atr>0)||Math.abs(b.close-b.ema21)>prof.maxOverextensionAtr*b.atr||(main.overextended===true&&prof.maxOverextensionAtr<=1.6);
    var common=[{name:"Riittävästi historiadataa",ok:main.high.length>=220},{name:opts.historical?"Historiallinen kynttilä sulkeutunut":"Markkinahinta tuore (alle 30 s)",ok:opts.historical===true||(Number.isFinite(priceAgeMs)&&priceAgeMs>=0&&priceAgeMs<=30000)},{name:"Osto/myyntihajonta enintään 0,15 %",ok:spreadPct<=0.15},{name:"Ei poikkeuksellisen suuri ATR-volatiliteetti",ok:!main.highVolatility},{name:"Markkinahinta kelvollinen",ok:Number.isFinite(market.price)&&market.price>0&&Number.isFinite(b.atr)&&b.atr>0&&Math.abs(market.price-b.close)<=3*b.atr},{name:"Hinta ei ole liian kaukana EMA 21:stä",ok:!overextendedProf,limit:prof.maxOverextensionAtr}];
    var hasThreeHigher=higher.length>=3;
    var confirmationHigher=hasThreeHigher?[higher[1],higher[2]]:higher;
    function biasIs(x,want){return !!(x&&x.checks&&x.checks.bias===want);}
    function confirmedFor(want){
      if(prof.confirmation==="none")return true;
      if(confirmationHigher.length<2)return false;
      if(prof.confirmation==="either")return confirmationHigher.some(function(x){return biasIs(x,want);});
      if(prof.confirmation==="first")return biasIs(confirmationHigher[0],want);
      if(prof.confirmation==="second")return biasIs(confirmationHigher[confirmationHigher.length-1],want);
      return confirmationHigher.every(function(x){return biasIs(x,want);});
    }
    var upConfirmed=confirmedFor("bull"),downConfirmed=confirmedFor("bear");
    var referencePrice=Number.isFinite(market.price)&&market.price>0?market.price:b.close;
    var supportRoom=main.support>0&&Number.isFinite(b.atr)?(referencePrice-main.support)/b.atr:NaN,resistanceRoom=main.resistance>0&&Number.isFinite(b.atr)?(main.resistance-referencePrice)/b.atr:NaN;
    var spreadFriction=estimatePerSideFriction(opts.feePct,opts.slippagePct,spreadPct);
    var targetDistance=Number.isFinite(b.atr)&&b.atr>0?prof.targetAtr*b.atr:NaN;
    var roundTripCostPerUnit=Number.isFinite(targetDistance)&&Number.isFinite(spreadFriction)?(referencePrice+(referencePrice+targetDistance))*spreadFriction:Infinity;
    var rewardCostRatio=roundTripCostPerUnit>0&&Number.isFinite(roundTripCostPerUnit)?targetDistance/roundTripCostPerUnit:roundTripCostPerUnit===0?Infinity:0;
    var minRewardCostMultiple=Math.max(1,number(opts.minRewardCostMultiple)||1.5);
    var costRewardOk=Number.isFinite(targetDistance)&&targetDistance>=roundTripCostPerUnit*minRewardCostMultiple;
    var longSpace=Number.isFinite(resistanceRoom)&&resistanceRoom>=MIN_LEVEL_CLEARANCE_ATR&&costRewardOk,shortSpace=Number.isFinite(supportRoom)&&supportRoom>=MIN_LEVEL_CLEARANCE_ATR&&costRewardOk;
    var longCoreProf=(!prof.requireTrend||(b.close>b.ema200&&b.ema50>b.ema200&&b.ema9>b.ema21))&&(!prof.requireMacd||b.macdHist>0)&&b.rsi>=prof.rsiLongMin&&b.rsi<=prof.rsiLongMax&&b.adx>=prof.adxMin&&(!prof.requireDi||b.pdi>b.mdi)&&Number.isFinite(b.volumeRatio)&&b.volumeRatio>=MIN_VOLUME_RATIO;
    var shortCoreProf=(!prof.requireTrend||(b.close<b.ema200&&b.ema50<b.ema200&&b.ema9<b.ema21))&&(!prof.requireMacd||b.macdHist<0)&&b.rsi>=prof.rsiShortMin&&b.rsi<=prof.rsiShortMax&&b.adx>=prof.adxMin&&(!prof.requireDi||b.mdi>b.pdi)&&Number.isFinite(b.volumeRatio)&&b.volumeRatio>=MIN_VOLUME_RATIO;
    var long=longCoreProf&&upConfirmed&&common.every(function(x){return x.ok;})&&longSpace,short=shortCoreProf&&downConfirmed&&common.every(function(x){return x.ok;})&&shortSpace;
    var direction=long?"BUY":short?"SELL":"WAIT",side=direction==="BUY"?"BUY":direction==="SELL"?"SELL":checks.bias==="bear"?"SELL":checks.bias==="bull"?"BUY":checks.bearN>checks.bullN?"SELL":"BUY";
    var directional=(side==="BUY"?checks.bull:checks.bear).map(function(x){return {name:x.name,ok:x.ok,group:"Trendi",direction:side,detail:describeCheck(x,b,main,higher,checks,side,supportRoom,resistanceRoom,spreadPct,priceAgeMs,referencePrice)};});
    var dataChecks=common.slice(0,5).map(function(x){return {name:x.name,ok:x.ok,group:"Data OK",direction:side,detail:describeCheck(x,b,main,higher,checks,side,supportRoom,resistanceRoom,spreadPct,priceAgeMs,referencePrice)};});
    var timingChecks=[{name:"Hinta ei ole liian kaukana EMA 21:stä",ok:!overextendedProf,group:"Ajoitus",direction:side,detail:describeCheck({name:"Hinta ei ole liian kaukana EMA 21:stä",ok:!overextendedProf,limit:prof.maxOverextensionAtr},b,main,higher,checks,side,supportRoom,resistanceRoom,spreadPct,priceAgeMs,referencePrice)},{name:side==="BUY"?"Ostolle tilaa vastukseen vähintään 0,5 ATR":"Myynnille tilaa tukeen vähintään 0,5 ATR",ok:side==="BUY"?longSpace:shortSpace,group:"Ajoitus",direction:side,detail:describeCheck({name:side==="BUY"?"Ostolle tilaa vastukseen":"Myynnille tilaa tukeen",ok:side==="BUY"?longSpace:shortSpace,roundTripCostPerUnit:roundTripCostPerUnit,rewardCostRatio:rewardCostRatio,minRewardCostMultiple:minRewardCostMultiple,targetAtr:prof.targetAtr},b,main,higher,checks,side,supportRoom,resistanceRoom,spreadPct,priceAgeMs,referencePrice)},{name:prof.confirmation==="both"?"Kaksi suurempaa aikaväliä vahvistaa samaa suuntaa":prof.confirmation==="none"?"Suurempien aikavälien vahvistus":"Suurempi aikaväli vahvistaa samaa suuntaa",ok:side==="BUY"?upConfirmed:downConfirmed,group:"Ajoitus",direction:side,detail:describeCheck({name:"Kaksi suurempaa aikaväliä",ok:side==="BUY"?upConfirmed:downConfirmed,higherLabels:opts.higherLabels,confirmation:prof.confirmation},b,main,higher,checks,side,supportRoom,resistanceRoom,spreadPct,priceAgeMs,referencePrice)}];
    var checklist=dataChecks.concat(directional,timingChecks),passes=checklist.filter(function(x){return x.ok;}).length;
    // Near-miss is an analysis-only label (same definition as the forward
    // evaluator and historical diagnostics): WAIT, a directional trend bias
    // and at most two failed checklist gates. It never relaxes a gate.
    var failedGateCount=checklist.length-passes,nearMiss=direction==="WAIT"&&failedGateCount<=2&&checks.bias!=="neutral",nearMissDirection=nearMiss?(checks.bias==="bull"?"BUY":"SELL"):null,blockingCheckNames=checklist.filter(function(x){return !x.ok;}).map(function(x){return x.name;});
    var capital=Math.max(0,number(opts.capital)||0),riskPct=pctOption(opts.riskPct,0.5,0,1),exposurePct=pctOption(opts.maxExposurePct,25,0,100);
    var riskCash=capital*riskPct/100,entry=Number(market.price),stop=null,target=null,qty=0,notional=0,estLoss=0,estGain=0;
    if(direction!=="WAIT"&&Number.isFinite(entry)&&entry>0&&Number.isFinite(b.atr)&&b.atr>0){var stopDistance=prof.stopAtr*b.atr,targetDistance=prof.targetAtr*b.atr;stop=direction==="BUY"?entry-stopDistance:entry+stopDistance;target=direction==="BUY"?entry+targetDistance:entry-targetDistance;if(direction==="BUY"){var costPerUnit=stopDistance+(entry+stop)*spreadFriction;qty=capital>0?Math.min(riskCash/costPerUnit,capital*(exposurePct/100)/(entry*(1+spreadFriction))):0;notional=qty*entry;estLoss=qty*costPerUnit;estGain=qty*(targetDistance-(entry+target)*spreadFriction);}}
    return {direction:direction,entry:entry,stop:stop,target:target,qty:qty,notional:notional,riskCash:riskCash,estimatedLoss:estLoss,estimatedGain:estGain,spreadPct:spreadPct,priceAgeMs:priceAgeMs,checklist:checklist,passed:passes,total:checklist.length,failedGateCount:failedGateCount,nearMiss:nearMiss,nearMissDirection:nearMissDirection,blockingCheckNames:blockingCheckNames,checks:checks,higher:higher,higherLabels:opts.higherLabels|| (higher.length>=3?["1 h","4 h","1 d"]:["4 h","1 d"]),roundTripCostPerUnit:roundTripCostPerUnit,rewardCostRatio:rewardCostRatio,costRewardOk:costRewardOk,trendBias:checks.bias,higherBias:higher.map(function(x){return x&&x.checks?x.checks.bias:"neutral";}),blockingReasons:checklist.filter(function(x){return !x.ok;}).map(function(x){return describeCheck(x,b,main,higher,checks,side,supportRoom,resistanceRoom,spreadPct,priceAgeMs,referencePrice);}),supportDistanceAtr:supportRoom,resistanceDistanceAtr:resistanceRoom,reason:direction==="BUY"?"Nousuehdot täyttyivät kaikilla suodattimilla. Spot-osto, ei automaattista toimeksiantoa.":direction==="SELL"?"Laskuehdot vahvistuivat. Spot-käytössä tämä tarkoittaa omistuksen vähentämistä tai ostamisen välttämistä, ei shorttausta.":"ODOTA: kaikki vaaditut ehdot eivät täyty. Signaalia ei pakoteta.",params:opts,profile:prof,main:main};
  }
  function fastReaction(series) {
    function idle(note) {
      return {score:0,signal:"EI",notes:note?[note]:[],atr:null};
    }
    if (!Array.isArray(series) || series.length < 30) {
      return idle("Nopeaan signaaliin tarvitaan vähintään 30 kynttilää.");
    }
    var c = series[series.length - 1], prev = series.slice(0, -1);
    var required = ["open","high","low","close","volume","ema9","ema21"];
    if (!c || required.some(function (key) { return !Number.isFinite(c[key]); }) ||
        c.close <= 0 || c.volume < 0 || c.high < Math.max(c.open,c.close,c.low) ||
        c.low > Math.min(c.open,c.close,c.high)) {
      return idle("Live-kynttilän tiedot puuttuvat tai ovat virheelliset.");
    }

    var price = c.close;
    var body = Math.abs(c.close - c.open);
    var priorAtr = prev[prev.length - 1] && prev[prev.length - 1].atr;
    var atr = Math.max(Number.isFinite(priorAtr) && priorAtr > 0 ? priorAtr : 0, price * 0.001);
    var priorVolumes = prev.slice(-20).map(function (bar) { return bar.volume; });
    if (priorVolumes.length < 20 || priorVolumes.some(function (value) { return !Number.isFinite(value) || value < 0; })) {
      return idle("Volyymihistoria ei riitä nopean signaalin laskentaan.");
    }
    var volMa = Math.max(priorVolumes.reduce(function (sum, value) { return sum + value; }, 0) / priorVolumes.length, 1e-9);
    var recent = prev.slice(-8);
    if (recent.length < 8 || recent.some(function (bar) { return !Number.isFinite(bar.high) || !Number.isFinite(bar.low); })) {
      return idle("Breakout-tarkasteluun tarvitaan kahdeksan aiempaa kynttilää.");
    }

    var green = c.close > c.open, red = c.close < c.open;
    var score = 0, notes = [], confirmations = 0;
    if (green) {
      if (body > atr * 0.22) { score += 24; notes.push("Live-vihreä kynttilä vahvistuu"); }
      if (body > atr * 0.48) { score += 18; notes.push("Live-vihreä kynttilä erittäin vahva"); }
      if (c.close > c.ema9) { score += 10; confirmations++; notes.push("Hinta EMA9 yläpuolella"); }
      if (c.close > c.ema21) { score += 10; confirmations++; notes.push("Hinta EMA21 yläpuolella"); }
      if (c.high >= Math.max.apply(null, recent.map(function (bar) { return bar.high; }))) {
        score += 14; confirmations++; notes.push("Uusi lyhyen aikavälin huippu / breakout");
      }
      if (c.volume > volMa) { score += 8; confirmations++; notes.push("Volyymi tukee nousua"); }
    }
    if (red) {
      if (body > atr * 0.22) { score -= 24; notes.push("Live-punainen kynttilä vahvistuu"); }
      if (body > atr * 0.48) { score -= 18; notes.push("Live-punainen kynttilä erittäin vahva"); }
      if (c.close < c.ema9) { score -= 10; confirmations++; notes.push("Hinta EMA9 alapuolella"); }
      if (c.close < c.ema21) { score -= 10; confirmations++; notes.push("Hinta EMA21 alapuolella"); }
      if (c.low <= Math.min.apply(null, recent.map(function (bar) { return bar.low; }))) {
        score -= 14; confirmations++; notes.push("Uusi lyhyen aikavälin pohja / breakdown");
      }
      if (c.volume > volMa) { score -= 8; confirmations++; notes.push("Volyymi tukee laskua"); }
    }

    return {
      score: score,
      signal: confirmations > 0 && score >= 30 ? "NOPEA OSTA" : confirmations > 0 && score <= -30 ? "NOPEA MYY" : "EI",
      notes: notes,
      atr: atr
    };
  }

  function resolveLongExit(bar, stop, target) {
    if (!bar || ![bar.open, bar.high, bar.low, stop, target].every(Number.isFinite) ||
        !(stop > 0) || !(target > stop) || bar.open <= 0 || bar.low <= 0 ||
        bar.high < Math.max(bar.open, bar.low) || bar.low > Math.min(bar.open, bar.high)) return null;
    // A stop-market order can gap through its trigger; do not pretend it fills at stop.
    if (bar.open < stop) return {price: bar.open, cause: "Stop-loss gap"};
    // A target limit is considered filled at the target when the market opens through it.
    if (bar.open >= target) return {price: target, cause: "Tavoite"};
    // If both levels are touched within one OHLC bar, conservatively assume stop first.
    if (bar.low <= stop) return {price: stop, cause: bar.high >= target ? "Stop-first ambiguous candle" : "Stop-loss"};
    if (bar.high >= target) return {price: target, cause: "Tavoite"};
    return null;
  }

  function backtest(series,options){
    var opts=Object.assign({},COST_DEFAULTS,options||{}),rawSeries=Array.isArray(series)?series:[],bars=rawSeries.length&&Object.prototype.hasOwnProperty.call(rawSeries[0],"ema200")?rawSeries:enrich(rawSeries),startCapital=Number.isFinite(number(opts.capital))&&number(opts.capital)>0?number(opts.capital):10000,equity=startCapital,peak=equity,maxDd=0,trades=[];
    var riskPct=pctOption(opts.riskPct,0.5,0,1)/100,exposurePct=pctOption(opts.maxExposurePct,25,0,100)/100,rawHigher=Array.isArray(opts.higherSeries)?opts.higherSeries:[],higherBars=rawHigher.map(function(s){return s&&s.length&&Object.prototype.hasOwnProperty.call(s[0],"ema200")?s:enrich(s||[]);}),assumedSpreadRaw=number(opts.assumedSpreadPct),costMultiplierRaw=number(opts.costMultiplier),costMultiplier=Number.isFinite(costMultiplierRaw)&&costMultiplierRaw>=0?Math.min(10,costMultiplierRaw):1,effectiveFeePct=number(opts.feePct)*costMultiplier,effectiveSlippagePct=number(opts.slippagePct)*costMultiplier,assumedSpreadPct=Math.max(0,Number.isFinite(assumedSpreadRaw)?assumedSpreadRaw:0.10)*costMultiplier,friction=estimatePerSideFriction(effectiveFeePct,effectiveSlippagePct,assumedSpreadPct),requestedStart=Number(opts.startIndex),startIndex=Number.isInteger(requestedStart)?Math.max(220,Math.min(bars.length-2,requestedStart)):220,requestedEnd=Number(opts.endIndex),endIndex=Number.isInteger(requestedEnd)?Math.max(startIndex,Math.min(bars.length-2,requestedEnd)):bars.length-2,requestedTimeExit=Number(opts.timeExitBars),timeExitBars=Number.isInteger(requestedTimeExit)&&requestedTimeExit>0?Math.min(1000,requestedTimeExit):30,inPositionUntil=-1;
    function lastIndexAtOrBefore(items,time){
      var lo=0,hi=items.length;
      while(lo<hi){var mid=(lo+hi)>>1;if(items[mid].closeTime<=time)lo=mid+1;else hi=mid;}
      return lo-1;
    }
    var higherIndexes=higherBars.map(function(){return -1;}),higherCache=higherBars.map(function(){return null;});
    for(var i=startIndex;i<endIndex;i++){
      if(i<=inPositionUntil)continue;
      var b=bars[i],main;
      try{main=analyzeSeriesAt(bars,i,true,opts.profile);}catch(_){continue;}
      // This backtest opens long-only spot positions, so no BUY core means no entry is possible.
      if(!main.longCore)continue;
      main.checks=explainCandle(b,opts.profile);
      var higher=[];
      for(var h=0;h<higherBars.length;h++){
        var hIndex=lastIndexAtOrBefore(higherBars[h],b.closeTime);
        if(hIndex<219){higher=[];break;}
        if(hIndex!==higherIndexes[h]){
          try{higherCache[h]=analyzeSeriesAt(higherBars[h],hIndex,true,opts.profile);higherIndexes[h]=hIndex;}
          catch(_){higherCache[h]=null;higherIndexes[h]=hIndex;}
        }
        if(!higherCache[h]){higher=[];break;}
        higher.push(higherCache[h]);
      }
      if(higher.length<2)continue;
      var halfSpread=b.close*assumedSpreadPct/200,decision=evaluateSignal(main,higher,{price:b.close,closeTime:b.closeTime,bid:b.close-halfSpread,ask:b.close+halfSpread},Object.assign({},opts,{capital:equity,historical:true,feePct:effectiveFeePct,slippagePct:effectiveSlippagePct}));
      if(decision.direction!=="BUY")continue;
      var entryBar=bars[i+1],entry=entryBar.open,atr=b.atr;
      if(!Number.isFinite(entry)||!Number.isFinite(atr)||entry<=0||atr<=0)continue;
      // The decision was made at the previous close: a gap beyond 1 ATR
      // (or through the planned stop) invalidates its risk geometry.
      if(Math.abs(entry-b.close)>atr)continue;
      var profBt=normalizeProfile(opts.profile),stop=entry-profBt.stopAtr*atr,target=entry+profBt.targetAtr*atr;
      if(!(stop>0))continue;
      var riskPerUnit=(entry-stop)+(entry+stop)*friction,qty=Math.min((equity*riskPct)/riskPerUnit,(equity*exposurePct)/(entry*(1+friction)));
      if(!(qty>0))continue;
      var exit=entry,exitIndex=i+1,cause="Aikaraja",maxIndex=Math.min(bars.length-1,i+timeExitBars);
      for(var j=i+1;j<=maxIndex;j++){var bar=bars[j],outcome=resolveLongExit(bar,stop,target);if(outcome){exit=outcome.price;exitIndex=j;cause=outcome.cause;break;}exit=bar.close;exitIndex=j;}
      var gross=(exit-entry)*qty,costs=(entry+exit)*qty*friction,pnl=gross-costs,before=equity;
      equity+=pnl;peak=Math.max(peak,equity);maxDd=Math.max(maxDd,peak>0?(peak-equity)/peak*100:0);
      trades.push({entryTime:entryBar.time,exitTime:bars[exitIndex].time,entry:entry,exit:exit,stop:stop,target:target,qty:qty,pnl:pnl,returnPct:before>0?pnl/before*100:0,cause:cause,win:pnl>0,costs:costs});
      inPositionUntil=exitIndex;
    }
    var wins=trades.filter(function(t){return t.win;}),losses=trades.filter(function(t){return !t.win;}),grossWins=wins.reduce(function(a,t){return a+t.pnl;},0),grossLoss=Math.abs(losses.reduce(function(a,t){return a+t.pnl;},0));
    return {trades:trades,count:trades.length,wins:wins.length,winRate:trades.length?wins.length/trades.length*100:0,startIndex:startIndex,startCapital:startCapital,endEquity:equity,netPnl:equity-startCapital,netPct:(equity/startCapital-1)*100,maxDrawdownPct:maxDd,profitFactor:grossLoss>0?grossWins/grossLoss:(grossWins>0?Infinity:0),assumedSpreadPct:assumedSpreadPct,costMultiplier:costMultiplier,effectiveFeePct:effectiveFeePct,effectiveSlippagePct:effectiveSlippagePct,timeExitBars:timeExitBars,endIndex:endIndex,roundTripCostPct:estimateRoundTripFriction(effectiveFeePct,effectiveSlippagePct,assumedSpreadPct)*100,note:"Suljettujen kynttilöiden long-only spot-koe. Indikaattorit lasketaan historiasta kerran ja päätökset käsitellään aikajärjestyksessä; korkeammat aikavälit rajataan aina päätöshetkeen. Sama kulufunktio veloittaa osto- ja myyntipuolen. Historiallinen tulos ei ennusta tulevaa."};
  }
  root.TradingEngine={parseKlines:parseKlines,parseKlinesWithDiagnostics:parseKlinesWithDiagnostics,checkCandleContinuity:checkCandleContinuity,breakevenMath:breakevenMath,enrich:enrich,analyzeSeries:analyzeSeries,analyzeSeriesAt:analyzeSeriesAt,explainCandle:explainCandle,evaluateSignal:evaluateSignal,makeSignal:evaluateSignal,fastReaction:fastReaction,resolveLongExit:resolveLongExit,estimatePerSideFriction:estimatePerSideFriction,estimateRoundTripFriction:estimateRoundTripFriction,backtest:backtest,normalizeProfile:normalizeProfile,defaultStrategyProfile:DEFAULT_STRATEGY_PROFILE,defaults:Object.freeze(Object.assign({},COST_DEFAULTS))};

  /* Live scalping layer. It deliberately runs independently of the REST refresh loop:
     WebSocket carries trade/bookTicker/kline events, while the chart is rendered locally.
     This keeps the candle chart alive on mobile even when Plotly fails or is slow. */
  function startLiveLayer(){
    if(!document.getElementById("chart") || !window.TradingEngine) return;
    var chart=document.getElementById("chart"), symbolEl=document.getElementById("symbol"), intervalEl=document.getElementById("interval"), statusEl=document.getElementById("status");
    var candles=[], socket=null, reconnectTimer=null, lastTrade=0, bid=NaN, ask=NaN, lastPrice=NaN, generation=0;
    var allowed={"1m":true,"3m":true,"5m":true,"15m":true,"1h":true,"4h":true,"1d":true};
    var api="https://data-api.binance.vision";
    function fmt(v,d){return root.RahasampoFormat?root.RahasampoFormat.number(v,d||2):Number.isFinite(v)?Number(v).toLocaleString("fi-FI",{minimumFractionDigits:d||2,maximumFractionDigits:d||2}):"—";}
    function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
    function setStatus(text,ok){if(!statusEl)return;statusEl.className="status "+(ok?"ok":"");statusEl.textContent=text;}
    function intervalMs(iv){return ({"1m":60000,"3m":180000,"5m":300000,"15m":900000,"1h":3600000,"4h":14400000,"1d":86400000}[iv]||60000);}
    function renderSvg(signal){
      var d=candles.slice(-120);if(d.length<2)return;
      var W=Math.max(320,chart.clientWidth||window.innerWidth-24),H=390,pad={l:10,r:60,t:18,b:34},pw=W-pad.l-pad.r,ph=H-pad.t-pad.b;
      var lo=Math.min.apply(null,d.map(function(x){return x.low;})),hi=Math.max.apply(null,d.map(function(x){return x.high;}));
      var range=Math.max(hi-lo,1e-9),xStep=pw/d.length,cw=Math.max(2,Math.min(12,xStep*.62));
      function x(i){return pad.l+(i+.5)*xStep;} function y(v){return pad.t+(hi-v)/range*ph;}
      var svg='<svg viewBox="0 0 '+W+' '+H+'" width="100%" height="390" preserveAspectRatio="none" role="img" aria-label="Reaaliaikainen kynttiläkaavio">';
      for(var g=0;g<5;g++){var gy=pad.t+g*ph/4,gv=hi-g*range/4;svg+='<line x1="'+pad.l+'" x2="'+(W-pad.r)+'" y1="'+gy+'" y2="'+gy+'" stroke="#263750" stroke-width="1"/><text x="'+(W-pad.r+4)+'" y="'+(gy+4)+'" fill="#9db0c8" font-size="10">'+esc(fmt(gv,gv<1?5:2))+'</text>';}
      function path(key){var pts=[];d.forEach(function(b,i){if(Number.isFinite(b[key]))pts.push((i===0?"M":"L")+x(i)+" "+y(b[key]));});return pts.join(" ");}
      [["ema9","#ffd166",1.4],["ema21","#67b7ff",1.3],["ema50","#c084fc",1.2],["ema200","#fb7185",1.2]].forEach(function(a){var p=path(a[0]);if(p)svg+='<path d="'+p+'" fill="none" stroke="'+a[1]+'" stroke-width="'+a[2]+'" opacity=".9"/>';});
      d.forEach(function(b,i){var xx=x(i),up=b.close>=b.open,c=up?"#28d7a0":"#ff647c",bodyY=Math.min(y(b.open),y(b.close)),bodyH=Math.max(1,Math.abs(y(b.open)-y(b.close)));svg+='<line x1="'+xx+'" x2="'+xx+'" y1="'+y(b.high)+'" y2="'+y(b.low)+'" stroke="'+c+'" stroke-width="1"/><rect x="'+(xx-cw/2)+'" y="'+bodyY+'" width="'+cw+'" height="'+bodyH+'" rx="1" fill="'+c+'"/>';});
      var lb=d[d.length-1],lx=x(d.length-1),ly=y(lb.close);svg+='<line x1="'+pad.l+'" x2="'+(W-pad.r)+'" y1="'+ly+'" y2="'+ly+'" stroke="#edf5ff" stroke-width="1" stroke-dasharray="3 3"/><rect x="'+(W-pad.r+1)+'" y="'+(ly-9)+'" width="58" height="18" rx="4" fill="#173c5b"/><text x="'+(W-pad.r+5)+'" y="'+(ly+4)+'" fill="#fff" font-size="10">'+esc(fmt(lb.close,lb.close<1?6:2))+'</text>';
      if(signal&&signal.direction!=="WAIT"&&Number.isFinite(signal.stop)){var sy=y(signal.stop),ty=y(signal.target);svg+='<line x1="'+pad.l+'" x2="'+(W-pad.r)+'" y1="'+sy+'" y2="'+sy+'" stroke="#ff647c" stroke-width="1" stroke-dasharray="5 4"/><text x="'+(pad.l+4)+'" y="'+(sy-4)+'" fill="#ff647c" font-size="10">STOP</text><line x1="'+pad.l+'" x2="'+(W-pad.r)+'" y1="'+ty+'" y2="'+ty+'" stroke="#28d7a0" stroke-width="1" stroke-dasharray="5 4"/><text x="'+(pad.l+4)+'" y="'+(ty-4)+'" fill="#28d7a0" font-size="10">TARGET</text>';}
      svg+='<text x="'+pad.l+'" y="14" fill="#9db0c8" font-size="10">LIVE · '+esc(symbolEl.value)+' · '+esc(intervalEl.value)+' · '+new Date(lb.time).toLocaleTimeString("fi-FI")+'</text></svg>';chart.innerHTML=svg;
    }
    function scoreSeries(s){
      if(!s||s.length<220)return {score:0,prob:50,bias:"neutral"};
      var a=TradingEngine.analyzeSeries(s),b=a.bar,score=0;
      if(b.close>b.ema200)score+=2;else score-=2;
      if(b.ema9>b.ema21)score+=2;else score-=2;
      if(b.ema21>b.ema50)score+=1;else score-=1;
      if(b.macdHist>0)score+=1;else score-=1;
      if(b.rsi>52&&b.rsi<70)score+=1;else if(b.rsi<48&&b.rsi>30)score-=1;
      if(b.pdi>b.mdi)score+=1;else if(b.mdi>b.pdi)score-=1;
      if(Number.isFinite(b.volumeRatio)&&b.volumeRatio>1.2)score+=(b.close>=b.open?1:-1);
      var prob=Math.max(1,Math.min(99,50+score*4));return {score:score,prob:prob,bias:score>2?"bull":score<-2?"bear":"neutral",analysis:a,fastReaction:TradingEngine.fastReaction(s)};
    }
    function ensureProbability(){
      var panel=document.getElementById("signal");if(!panel)return null;
      var p=document.getElementById("liveProbability");if(!p){p=document.createElement("div");p.id="liveProbability";p.style.cssText="font-size:14px;font-weight:800;margin-top:4px;letter-spacing:0;";panel.parentNode.appendChild(p);}return p;
    }
    function updateSignal(){
      if(candles.length<220)return;
      var iv=intervalEl.value, mainScore=scoreSeries(candles), current=candles[candles.length-1];
      var fast=mainScore.fastReaction||{score:0,signal:"EI",notes:[],atr:null};
      var side=fast.signal==="NOPEA OSTA"?"BUY":fast.signal==="NOPEA MYY"?"SELL":mainScore.score>2?"BUY":mainScore.score<-2?"SELL":"WAIT";
      var p=ensureProbability();
      if(p){
        var fastLabel=fast.signal==="NOPEA OSTA"?"⚡ NOPEA OSTA":fast.signal==="NOPEA MYY"?"⚡ NOPEA MYY":(side==="BUY"?"🟢 OSTA":side==="SELL"?"🔴 MYY":"🟡 ODOTA");
        p.textContent=fastLabel+" · live-pisteet "+(fast.score>0?"+":"")+fast.score+" · trendipisteet "+(mainScore.score>0?"+":"")+mainScore.score;
        p.style.color=side==="BUY"?"#28d7a0":side==="SELL"?"#ff647c":"#ffd166";
        var reason=document.getElementById("liveReactionNotes");
        if(!reason){reason=document.createElement("div");reason.id="liveReactionNotes";reason.style.cssText="font-size:12px;font-weight:500;line-height:1.5;margin-top:5px;letter-spacing:0;";p.parentNode.appendChild(reason);}
        reason.textContent=fast.notes.length?fast.notes.join(" · "):"Nopea kynttiläpisteytys ei ylitä +30 / −30 pisteen rajaa.";
        reason.style.color=side==="BUY"?"#8de8c0":side==="SELL"?"#ffadb8":"#a9bad0";
      }
      var sig=window.__liveSignal={direction:side,probability:mainScore.prob,score:mainScore.score,fastScore:fast.score,fastSignal:fast.signal,fastNotes:fast.notes,stop:null,target:null};
      var a=mainScore.analysis,b=a.bar,riskAtr=fast.signal!=="EI"&&Number.isFinite(fast.atr)?fast.atr:b.atr;
      if(side!=="WAIT"&&Number.isFinite(riskAtr)&&riskAtr>0){sig.stop=side==="BUY"?b.close-1.5*riskAtr:b.close+1.5*riskAtr;sig.target=side==="BUY"?b.close+2.5*riskAtr:b.close-2.5*riskAtr;}
      renderSvg(sig);
      var priceEl=document.getElementById("price");if(priceEl&&Number.isFinite(lastPrice))priceEl.textContent=fmt(lastPrice,lastPrice<1?6:2);
      var rsiEl=document.getElementById("rsi");if(rsiEl)rsiEl.textContent=fmt(b.rsi,1);
      var adxEl=document.getElementById("adx");if(adxEl)adxEl.textContent=fmt(b.adx,1);
      var ts=document.getElementById("timestamp");if(ts)ts.textContent="LIVE · "+new Date(current.time).toLocaleString("fi-FI")+" · kynttilä liikkuu";
      if(statusEl&&lastTrade)setStatus("LIVE · Binance WebSocket · "+iv+" · viimeisin tick "+Math.round((Date.now()-lastTrade)/1000)+" s sitten",true);
    }
    function applyKline(k){
      // Binance WebSocket klines are objects ({t,T,o,h,l,c,v}), not REST arrays.
      if(!k||typeof k!=="object")return;
      var t=Number(k.t),bar={time:t,closeTime:Number(k.T),open:+k.o,high:+k.h,low:+k.l,close:+k.c,volume:+k.v};
      if(![bar.time,bar.open,bar.high,bar.low,bar.close,bar.volume].every(Number.isFinite))return;
      var idx=candles.findIndex(function(x){return x.time===t});if(idx>=0)candles[idx]=bar;else{candles.push(bar);candles.sort(function(a,b){return a.time-b.time});if(candles.length>600)candles=candles.slice(-600);}
      candles=TradingEngine.enrich(candles);updateSignal();
    }
    async function seed(sym,iv,token){
      var res=await fetch(api+"/api/v3/klines?symbol="+encodeURIComponent(sym)+"&interval="+encodeURIComponent(iv)+"&limit=500",{cache:"no-store"});
      if(!res.ok)throw Error("Binance REST HTTP "+res.status);
      var raw=await res.json(),now=Date.now();
      if(token!==generation)return;
      candles=TradingEngine.parseKlines(raw,now);candles=TradingEngine.enrich(candles);
      lastPrice=candles.length?candles[candles.length-1].close:NaN;updateSignal();
    }
    function closeSocket(){if(socket){try{socket.onclose=null;socket.close();}catch(e){}socket=null;}if(reconnectTimer)clearTimeout(reconnectTimer);}
    function connect(){
      var sym=symbolEl.value.toLowerCase(),iv=allowed[intervalEl.value]?intervalEl.value:"1m",token=++generation;closeSocket();setStatus("Yhdistetään Binance WebSocketiin…",false);
      seed(sym.toUpperCase(),iv,token).catch(function(e){if(token===generation)setStatus("Live-datan alustus epäonnistui: "+e.message+" · yritetään uudelleen",false);});
      var streams=sym+"@kline_"+iv+"/"+sym+"@trade/"+sym+"@bookTicker";
      try{socket=new WebSocket("wss://stream.binance.com:9443/stream?streams="+streams);}catch(e){setStatus("WebSocket ei käynnistynyt: "+e.message,false);return;}
      socket.onopen=function(){if(token===generation)setStatus("LIVE · Binance WebSocket yhdistetty · "+iv+"",true);};
      socket.onmessage=function(ev){if(token!==generation)return;try{var m=JSON.parse(ev.data),d=m.data||m;if(d.e==="trade"){lastPrice=+d.p;lastTrade=Date.now();var p=document.getElementById("price");if(p)p.textContent=fmt(lastPrice,lastPrice<1?6:2);updateSignal();}else if(d.e==="bookTicker"){bid=+d.b;ask=+d.a;var sp=document.getElementById("spread");if(sp&&bid>0&&ask>=bid)sp.textContent=fmt((ask-bid)/((ask+bid)/2)*100,4)+"%";}else if(d.e==="kline"){applyKline(d.k);lastTrade=Date.now();}}catch(e){}}
      socket.onerror=function(){if(token===generation)setStatus("WebSocket-virhe · odotetaan automaattista uudelleenyhdistystä",false);};
      socket.onclose=function(){if(token!==generation)return;setStatus("Live-yhteys katkesi · yhdistetään uudelleen…",false);reconnectTimer=setTimeout(connect,1500);};
    }
    function onControlChange(){setTimeout(connect,50);}
    symbolEl.addEventListener("change",onControlChange);intervalEl.addEventListener("change",onControlChange);
    window.addEventListener("online",connect);window.addEventListener("offline",function(){setStatus("Laite offline · live-data odottaa verkkoyhteyttä",false);});
    window.__liveLayer={reconnect:connect,getState:function(){return {symbol:symbolEl.value,interval:intervalEl.value,candles:candles.length,lastPrice:lastPrice,bid:bid,ask:ask};}};
    connect();
  }
  if(typeof document!=="undefined"&&typeof window!=="undefined"){
    if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",startLiveLayer);else setTimeout(startLiveLayer,0);
  }
})(typeof window!=="undefined"?window:globalThis);
