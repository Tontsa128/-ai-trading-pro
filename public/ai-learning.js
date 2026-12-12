(function () {
  "use strict";

  const SUMMARY_URL = "https://raw.githubusercontent.com/Tontsa128/-ai-trading-pro/paper-data/forward-test/summary.json";
  const DEFAULT = {
    available: false, engineVersion: "—", dataStatus: "unavailable",
    lastSuccessfulRunAtUtc: null, modelVersion: "—", modelReady: false,
    trainingSamples: null, positiveSamples: null, negativeSamples: null,
    performanceStatus: "unavailable", performanceSamples: null,
    topHitRatePct: null, bottomHitRatePct: null, topMinusBottomHitRatePct: null
  };

  function numeric(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function normalizeSummary(summary, nowMs) {
    if (!summary || typeof summary !== "object") return { ...DEFAULT };
    const freshness = summary.dataFreshness || {};
    const model = summary.hybridShadowModel || {};
    const performance = model.performance || {};
    const top = performance.topScoreQuartile || {};
    const bottom = performance.bottomScoreQuartile || {};
    const generatedAtMs = Date.parse(summary.generatedAtUtc || "");
    const currentTime = Number.isFinite(nowMs) ? nowMs : Date.now();
    const legacyReport = summary.mode === "forward_signal_evaluation" && Number.isFinite(generatedAtMs);
    const legacyErrors = Array.isArray(summary.errors) ? summary.errors.length : 0;
    const inferredStatus = legacyReport && legacyErrors === 0 &&
      generatedAtMs <= currentTime + 5000 && currentTime - generatedAtMs <= 2 * 60 * 60 * 1000
      ? "fresh" : "stale-or-partial";
    const lastSuccess = freshness.lastSuccessfulRunAtUtc ||
      (legacyReport && legacyErrors === 0 ? summary.generatedAtUtc : null);
    return {
      available: Boolean((summary.engineVersion && model.version) || legacyReport),
      engineVersion: String(summary.engineVersion || "—"),
      dataStatus: String(freshness.status || inferredStatus),
      lastSuccessfulRunAtUtc: lastSuccess,
      modelVersion: String(model.version || "—"),
      modelReady: model.ready === true,
      trainingSamples: numeric(model.samples),
      positiveSamples: numeric(model.positiveSamples),
      negativeSamples: numeric(model.negativeSamples),
      performanceStatus: String(performance.status || "insufficient-evaluation-samples"),
      performanceSamples: numeric(performance.samples),
      topHitRatePct: numeric(top.hitRatePct),
      bottomHitRatePct: numeric(bottom.hitRatePct),
      topMinusBottomHitRatePct: numeric(performance.topMinusBottomHitRatePct)
    };
  }

  function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  function setClass(id, className) {
    const el = document.getElementById(id);
    if (el) el.className = className;
  }

  function pct(value) {
    return Number.isFinite(value) ? value.toFixed(1) + "%" : "—";
  }

  function render(summary) {
    const model = normalizeSummary(summary);
    setText("hybridSamples", model.trainingSamples === null ? "—" : String(model.trainingSamples));
    setText("hybridTrainingBalance",
      model.positiveSamples === null || model.negativeSamples === null
        ? "—" : model.positiveSamples + " positiivista / " + model.negativeSamples + " negatiivista");
    setText("hybridPerformanceSamples", model.performanceSamples === null ? "—" : String(model.performanceSamples));
    setText("hybridTopHitRate", pct(model.topHitRatePct));
    setText("hybridBottomHitRate", pct(model.bottomHitRatePct));
    setText("hybridLift", pct(model.topMinusBottomHitRatePct));
    setText("hybridEngineVersion", model.engineVersion);
    setText("hybridModelVersion", model.modelVersion);

    let statusText = "Raporttia ei ole saatavilla";
    let note = "Tutkimusraporttia ei voitu hakea. Mitään mallin suorituskykylukuja ei näytetä arvauksina.";
    let statusClass = "status error";
    if (model.available) {
      if (model.dataStatus !== "fresh") {
        statusText = "SEURANTA VANHENTUNUT TAI OSITTAINEN";
        note = "Viimeisin onnistunut ajo säilytetään erillään epäonnistuneista ajoista. Uusia mallipäätelmiä ei tehdä vanhentuneesta datasta.";
      } else if (!model.modelReady) {
        statusText = "KERÄÄ RIITTÄVÄÄ OPETUSAINEISTOA";
        note = "Varjomalli ei vielä täytä vähimmäisvaatimuksia (80 havaintoa ja vähintään 20 esimerkkiä kummastakin tulosluokasta).";
        statusClass = "status";
      } else if (model.performanceStatus !== "shadow-evaluation") {
        statusText = "MALLI KOULUTETTU · OOS-ARVIO KESKEN";
        note = "Malli tuottaa tutkimuspisteitä, mutta myöhemmin kypsyneitä neljän tunnin tuloksia ei ole vielä riittävästi vertailuun.";
        statusClass = "status";
      } else {
        statusText = "VARJOMALLIN WALK-FORWARD-ARVIO KÄYTETTÄVISSÄ";
        note = "Vertailu koskee korkean ja matalan varjopisteen neljän tunnin tuloksia. Pisteet eivät ole todennäköisyyksiä eivätkä muuta BUY/WAIT/SELL-signaalia.";
        statusClass = "status ok";
      }
    }
    setText("hybridStatus", statusText);
    setClass("hybridStatus", statusClass);
    const lastSuccess = model.lastSuccessfulRunAtUtc
      ? new Date(model.lastSuccessfulRunAtUtc).toISOString().replace("T", " ").slice(0, 19) + " UTC"
      : "Ei vielä yhtään vahvistettua onnistunutta ajoa";
    setText("hybridLastSuccess", lastSuccess);
    setText("hybridNote", note);
    return model;
  }

  async function loadSummary() {
    const response = await fetch(SUMMARY_URL + "?t=" + Date.now(), { cache: "no-store" });
    if (!response.ok) throw new Error("Tutkimusraportin haku HTTP " + response.status);
    return response.json();
  }

  async function refresh() {
    try {
      render(await loadSummary());
    } catch (error) {
      render(null);
      setText("hybridNote", "Tutkimusraportin haku epäonnistui: " + String(error && error.message || error));
    }
  }

  function boot() {
    refresh();
    window.setInterval(refresh, 60000);
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
    else boot();
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { normalizeSummary, render, DEFAULT };
  }
  if (typeof window !== "undefined") window.AILearningDashboard = { normalizeSummary, render, refresh };
})();
