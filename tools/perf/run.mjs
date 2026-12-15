#!/usr/bin/env node
// Zero-based redesign perf gate (Spec §7.2).
// Expected final schema (docs/reports/perf/final.json):
//   { "metrics": { "P-01": { "status":"measured", "p95Ms": 42, ... }, ... } }
// The baseline schema is produced by tools/perf/old/measure-old.mjs.
// Usage: node tools/perf/run.mjs --ci [--final <path>] [--baseline <path>]
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
function argValue(flag, fallback) { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; }
const FINAL = path.resolve(ROOT, argValue("--final", "docs/reports/perf/final.json"));
const BASELINE = path.resolve(ROOT, argValue("--baseline", "docs/reports/perf/2026-12-15-baseline.json"));
const IDS = Array.from({ length: 12 }, (_, i) => "P-" + String(i + 1).padStart(2, "0"));

// Every P threshold from Spec §7.2. "eq" is used for integer/strict invariants.
// Names match the baseline JSON terminology so both reports are directly comparable.
const CHECKS = {
  "P-01": [["p95Ms", "max", 150]],
  "P-02": [["p95Ms", "max", 200], ["readBytes", "max", 1024 * 1024], ["heapDeltaBytes", "max", 40 * 1024 * 1024]],
  "P-03": [["p95Ms", "max", 60], ["getAllCalls", "eq", 0]],
  "P-04": [["p95Ms", "max", 4], ["resultGridRenders", "eq", 0]],
  "P-05": [["p95Ms", "max", 4], ["resultGridRenders", "eq", 0], ["taskRowRenders", "eq", 0]],
  "P-06": [["p95Ms", "max", 30], ["rehashCalls", "eq", 0], ["recompressCalls", "eq", 0]],
  "P-07": [["pointermoveP95Ms", "max", 2], ["submitMs", "max", 400]],
  "P-08": [["p95Ms", "max", 50], ["parseCount", "max", 1], ["networkRequests", "eq", 0], ["objectUrlCreates", "max", 1]],
  "P-09": [["p95Ms", "max", 30], ["bodyReads", "max", 1]],
  "P-10": [["firstByteMs", "max", 20], ["resultFrameMs", "max", 50], ["abortMs", "max", 200]],
  "P-11": [["firstByteMs", "max", 50], ["extraMemoryBytes", "max", 2 * 1024 * 1024], ["base64Encodes", "eq", 0]],
  "P-12": [["proxyAgentConstructions", "eq", 1], ["requests", "eq", 50]]
};
const AIDE = {
  "P-01": "anchor: old H1 open vs new p95; old needs >=15s or >=100x",
  "P-02": "anchor: old H2 full-open timeout/read size vs new p95/read keys",
  "P-12": "anchor: old 50 ProxyAgent constructions (one per request, leaked) vs new one"
};
const failures = [];
function fail(s) { failures.push(s); }
function metricOf(doc, id) { return (doc && doc.metrics && (doc.metrics[id] || (Array.isArray(doc.metrics) ? doc.metrics.find((m) => m.id === id) : null))) || null; }
function fmt(n) { return typeof n === "number" && Number.isFinite(n) ? Number(n.toFixed(3)).toString() : String(n); }
function getNum(m, field) { const v = m && m[field]; return typeof v === "number" && Number.isFinite(v) ? v : null; }

async function loadDoc(p, label) {
  try { return JSON.parse(await readFile(p, "utf8")); }
  catch (e) {
    if (e && e.code === "ENOENT") {
      if (label === "final") {
        console.error("perf:ci BLOCKED — 缺少 docs/reports/perf/final.json。Task 2 只捕获旧基线，final.json 是后续任务在新实现上实测后生成的文件；此脚本不会用旧基线或猜测值冒充最终结果。");
        console.error("perf:ci expected two files: docs/reports/perf/2026-12-15-baseline.json (old baseline, present) and docs/reports/perf/final.json (new implementation measurements, missing).");
        console.error("Required final metrics: P-01..P-12, status=measured, fields: p95Ms; P-02 readBytes/heapDeltaBytes; P-03 getAllCalls; P-04 resultGridRenders; P-05 taskRowRenders; P-06 rehashCalls/recompressCalls; P-07 pointermoveP95Ms/submitMs; P-08 parseCount/networkRequests/objectUrlCreates; P-09 bodyReads; P-10 firstByteMs/resultFrameMs/abortMs; P-11 firstByteMs/extraMemoryBytes/base64Encodes; P-12 proxyAgentConstructions/requests.");
      } else console.error("perf:ci BLOCKED — missing baseline " + p + ". Run node tools/perf/old/measure-old.mjs first (Task 2 artifact).");
    } else console.error("perf:ci ERROR reading " + label + " " + p + ": " + String(e));
    process.exit(1);
  }
}

async function main() {
  const baseline = await loadDoc(BASELINE, "baseline");
  const final = await loadDoc(FINAL, "final");
  if (!/--ci/.test(argv.join(" "))) console.log("perf: non-CI report mode; still validating thresholds.");

  for (const id of IDS) {
    const m = metricOf(final, id);
    if (!m) { fail(id + " missing from final"); continue; }
    if (m.status !== "measured") fail(id + " status is " + JSON.stringify(m.status) + ", expected measured");
    for (const [field, op, limit] of CHECKS[id]) {
      const v = getNum(m, field);
      if (v === null) { fail(id + " field " + field + " missing/non-numeric"); continue; }
      if (op === "max" && v > limit) fail(id + " " + field + "=" + fmt(v) + " exceeds SLO max " + limit);
      if (op === "eq" && v !== limit) fail(id + " " + field + "=" + fmt(v) + " must equal " + limit);
    }
  }

  // Coverage: baseline must at least have one structured entry for every P id.
  for (const id of IDS) { if (!metricOf(baseline, id)) fail("baseline missing " + id); }

  // Anchor checks (only the three explicitly marked in the plan/spec).
  const b1 = metricOf(baseline, "P-01"), f1 = metricOf(final, "P-01");
  if (b1 && f1) {
    const b = getNum(b1, "p95Ms") ?? getNum(b1, "value") ?? getNum(b1, "lowerBoundMs");
    const f = getNum(f1, "p95Ms");
    if (b === null) fail("P-01 anchor: no baseline number");
    else if (f === null) fail("P-01 anchor: no final p95Ms");
    else if (!(b >= 15000 || (f > 0 && b / f >= 100))) fail("P-01 anchor not met: baseline " + fmt(b) + "ms vs final " + fmt(f) + "ms (needs old >=15s or >=100x)");
  }
  const b2 = metricOf(baseline, "P-02"), f2 = metricOf(final, "P-02");
  if (b2 && f2) {
    const bre = getNum(b2, "readBytes"); const btime = getNum(b2, "value") ?? getNum(b2, "p95Ms");
    const anchorReader = b2.status === "timeout" || (bre !== null && bre >= 500 * 1024 * 1024);
    const anchorTime = btime !== null && getNum(f2, "p95Ms") !== null && btime / getNum(f2, "p95Ms") >= 100;
    if (!(anchorReader || anchorTime)) fail("P-02 anchor not met: baseline must be timeout/read >=500MB or >=100x time; got readBytes=" + fmt(bre) + " status=" + b2.status);
  }
  const b12 = metricOf(baseline, "P-12"), f12 = metricOf(final, "P-12");
  if (b12 && f12) {
    const oldCount = getNum(b12, "proxyAgentConstructions") ?? getNum(b12, "value");
    const newCount = getNum(f12, "proxyAgentConstructions");
    if (!(oldCount !== null && oldCount >= 50 && newCount === 1)) fail("P-12 anchor not met: old constructions " + fmt(oldCount) + " (expected 50), new " + fmt(newCount) + " (must be 1)");
  } else fail("P-12 anchor data missing");

  // Regression guard: final should never be worse than the measured old baseline on its primary field.
  for (const id of IDS) {
    const bm = metricOf(baseline, id), fm = metricOf(final, id);
    if (!bm || !fm) continue;
    const primary = id === "P-12" ? "value" : (id === "P-07" ? null : (id === "P-10" || id === "P-11" ? "firstByteMs" : "p95Ms"));
    if (!primary) continue;
    const b = getNum(bm, primary); const f = getNum(fm, primary === "firstByteMs" ? "firstByteMs" : primary);
    if (b !== null && f !== null && f > b) fail(id + " regression: final " + primary + " " + fmt(f) + " > old baseline " + fmt(b));
  }

  console.log("perf:ci " + (failures.length ? "FAIL" : "PASS") + " (" + IDS.length + " metrics, thresholds from Spec §7.2)");
  for (const id of IDS) {
    const m = metricOf(final, id), b = metricOf(baseline, id);
    const fv = m ? (getNum(m, "p95Ms") ?? getNum(m, "firstByteMs") ?? getNum(m, "value")) : null;
    const bv = b ? (getNum(b, "p95Ms") ?? getNum(b, "firstByteMs") ?? getNum(b, "value")) : null;
    console.log(id + " final=" + fmt(fv) + " baseline=" + fmt(bv) + (AIDE[id] ? " [" + AIDE[id] + "]" : ""));
  }
  if (failures.length) { for (const f of failures) console.error("FAIL " + f); process.exitCode = 1; }
}

await main();
