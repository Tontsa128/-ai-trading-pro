"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rahasampo-dashboard-check-"));
const publicDir = path.join(temp, "public");
const script = path.resolve(__dirname, "../scripts/repair-mobile-chart.js");
const guardTag = '<script src="./live-signal-guards.js"></script>';
const liveTag = '<script src="./live-dashboard.js"></script>';
const engineSource = "/* test trading engine */\n\n/* Rahasampo mobile chart fallback */\n" +
  "(function () {\n  \"use strict\";\n" +
  "  if (typeof window !== \"undefined\" && window.matchMedia && window.matchMedia(\"(max-width: 850px)\").matches) {\n" +
  "    window.Plotly = null;\n  }\n})();\n";
const indexSource = "<!doctype html><html><body>\n" + guardTag + "\n" + liveTag + "\n</body></html>\n";

function runCheck() {
  return execFileSync(process.execPath, [script], { cwd: temp, stdio: "pipe", encoding: "utf8" });
}
function runCheckExpectFailure() {
  try {
    runCheck();
  } catch (error) {
    return String(error.stderr || "") + String(error.stdout || "");
  }
  throw new Error("build check should have failed");
}
function writeFixture(engine, index) {
  fs.writeFileSync(path.join(publicDir, "trading-engine.js"), engine);
  fs.writeFileSync(path.join(publicDir, "index.html"), index);
}

try {
  fs.mkdirSync(publicDir, { recursive: true });

  // Valid sources pass, and the check must not modify any file.
  writeFixture(engineSource, indexSource);
  const output = runCheck();
  assert.match(output, /build check passed/i);
  assert.equal(fs.readFileSync(path.join(publicDir, "index.html"), "utf8"), indexSource,
    "build check must not modify public/index.html");
  assert.equal(fs.readFileSync(path.join(publicDir, "trading-engine.js"), "utf8"), engineSource,
    "build check must not modify public/trading-engine.js");

  // Missing guard fails instead of being silently injected.
  writeFixture(engineSource, "<!doctype html><html><body>\n" + liveTag + "\n</body></html>\n");
  assert.match(runCheckExpectFailure(), /live-signal-guards\.js exactly once/);

  // Wrong load order fails.
  writeFixture(engineSource, "<!doctype html><html><body>\n" + liveTag + "\n" + guardTag + "\n</body></html>\n");
  assert.match(runCheckExpectFailure(), /must load before live-dashboard\.js/);

  // Duplicated live layer fails (two owners would fight over the DOM).
  writeFixture(engineSource, "<!doctype html><html><body>\n" + guardTag + "\n" + liveTag + "\n" + liveTag + "\n</body></html>\n");
  assert.match(runCheckExpectFailure(), /live-dashboard\.js exactly once/);

  // Missing mobile fallback in the engine fails.
  writeFixture("/* test trading engine */\n", indexSource);
  assert.match(runCheckExpectFailure(), /mobile chart fallback/);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log("Dashboard build-check tests passed: sources are verified, never modified, and broken wiring fails the build.");
