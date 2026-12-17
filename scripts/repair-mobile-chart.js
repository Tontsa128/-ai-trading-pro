"use strict";

/*
 * Vercel build check (formerly a source-mutating "repair" step).
 *
 * The fixes this script used to inject now live in the sources themselves:
 *   - public/index.html loads the live signal guards and the live dashboard
 *     exactly once, in that order, before the inline backtest script.
 *   - public/trading-engine.js ends with the mobile chart fallback that
 *     disables Plotly on narrow screens so the SVG chart is used.
 * The build therefore only verifies those invariants and never modifies
 * files; a missing or duplicated piece fails the build loudly instead of
 * being silently patched in the deployment artifact.
 */

const fs = require("node:fs");
const path = require("node:path");

const engineFile = path.join(process.cwd(), "public", "trading-engine.js");
const indexFile = path.join(process.cwd(), "public", "index.html");
const engineMarker = "Rahasampo mobile chart fallback";
const guardMarker = '<script src="./live-signal-guards.js"></script>';
const liveMarker = '<script src="./live-dashboard.js"></script>';

function count(text, needle) {
  return text.split(needle).length - 1;
}

const problems = [];

const engine = fs.readFileSync(engineFile, "utf8");
if (!engine.includes(engineMarker)) {
  problems.push("public/trading-engine.js is missing the mobile chart fallback marker");
}
if (!engine.includes('matchMedia("(max-width: 850px)")') || !engine.includes("window.Plotly = null")) {
  problems.push("public/trading-engine.js mobile fallback must disable Plotly below 850px");
}

const index = fs.readFileSync(indexFile, "utf8");
if (!index.includes("</body>")) problems.push("public/index.html: </body> not found");
if (count(index, guardMarker) !== 1) {
  problems.push("public/index.html must load live-signal-guards.js exactly once");
}
if (count(index, liveMarker) !== 1) {
  problems.push("public/index.html must load live-dashboard.js exactly once");
}
if (index.includes(guardMarker) && index.includes(liveMarker) &&
    index.indexOf(guardMarker) > index.indexOf(liveMarker)) {
  problems.push("live-signal-guards.js must load before live-dashboard.js");
}

if (problems.length) {
  throw new Error("Dashboard build check failed:\n- " + problems.join("\n- "));
}

console.log("Dashboard build check passed: mobile SVG chart fallback + live signal guard wiring verified in sources (no files modified).");
