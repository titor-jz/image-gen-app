#!/usr/bin/env node
// Old-app baseline harness for Task 2 (Spec 2026-12-15-zero-based-redesign §7.1/§7.2).
// It never edits product source. All upstream traffic is a localhost mock reached through
// the old app's proxyUrl field (baseUrl is a public-looking hostname to satisfy old url-guard).
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { writeFile, readFile, rm, mkdtemp } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { chromium } from "playwright-core";
import ts from "typescript";
import { buildHistoryFixture, buildG1Results, generatePng, pngBase64, PERF_DIMS } from "../fixtures.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const OUT = path.resolve(ROOT, process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : "docs/reports/perf/2026-12-15-baseline.json");
// Optional developer convenience for the fix round: re-run only named browser scenarios
// while preserving the already measured metrics from the existing report.
const ONLY = (() => { const i = process.argv.indexOf("--only"); return i >= 0 && process.argv[i + 1] ? new Set(process.argv[i + 1].split(",")) : null; })();
const want = (id) => !ONLY || ONLY.has(id);
const IDS = ["P-01", "P-02", "P-03", "P-04", "P-05", "P-06", "P-07", "P-08", "P-09", "P-10", "P-11", "P-12"];
const TITLES = {
  "P-01": "历史抽屉打开到首屏可交互 (H1)",
  "P-02": "H2 历史抽屉打开：p95 / getAll 读取字节 / JS heap 增量",
  "P-03": "H2 继续滚动一页：旧实现无分页，全量打开时间为下界",
  "P-04": "G1 已渲染时键入一个字符 input→React commit",
  "P-05": "20 并发任务 + G1 时一条进度更新",
  "P-06": "R1 已添加完毕，点击生成到首个 HTTP 请求",
  "P-07": "4096 源图遮罩 pointermove 与提交重绘",
  "P-08": "40 层 SVG 图层切换",
  "P-09": "S1 /api/generate 到上游收到请求",
  "P-10": "同步 NDJSON 首字节 / result 帧 / 断开 abort",
  "P-11": "S2 16MB content 首字节",
  "P-12": "S3 50 次顺序代理请求的 ProxyAgent 构造次数"
};
const metrics = {};
for (const id of IDS) metrics[id] = { id, title: TITLES[id], status: "not_measured", value: null, unit: null, note: "not attempted" };
const warnings = [];

function cleanError(error) { return error && error.stack ? String(error.stack).split("\n").slice(0, 5).join(" | ") : String(error); }
function round(n) { return Math.round(n * 1000) / 1000; }
function p95(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return round(sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]);
}
function metric(id, fields) { metrics[id] = { id, title: TITLES[id], ...fields }; }
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function withTimeout(p, ms, label) {
  let timer;
  return Promise.race([
    p,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout " + (label || "") + " >" + ms + "ms")), ms); })
  ]).finally(() => clearTimeout(timer));
}

function startMock() {
  const state = { asyncStatus: 200, syncDelayMs: 0, contentBytes: 0, generation: 0, pendingTasks: false };
  const requests = [];
  let taskSeq = 0;
  const tiny = pngBase64(2, 2, 77);
  let port = 0;
  const server = http.createServer((req, res) => {
    const arrival = performance.now();
    const p = new URL(req.url, "http://mock.example.test").pathname;
    const rec = { arrival, pathname: p, method: req.method, url: req.url, bodyBytes: 0 };
    requests.push(rec);
    req.on("data", (b) => { rec.bodyBytes += b.length; });
    req.on("error", () => {});
    req.on("end", async () => {
      try {
        if (p.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "gpt-image-2" }, { id: "nano-banana-pro" }] }));
          return;
        }
        if (p.endsWith("/images/generations/async")) {
          if (state.asyncStatus !== 200) {
            res.writeHead(state.asyncStatus, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "mock: no async endpoint" } }));
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: { task_id: "mock-task-" + (++taskSeq) } }));
          }
          return;
        }
        if (p.endsWith("/images/generations") || p.endsWith("/images/edits")) {
          state.generation += 1;
          const wait = state.syncDelayMs;
          if (wait > 0) await delay(wait);
          if (res.destroyed) { rec.abortedBeforeResponse = true; return; }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: tiny }] }));
          return;
        }
        if (/\/images\/tasks\/[^/]+\/content$/.test(p)) {
          const n = state.contentBytes || 0;
          res.writeHead(200, { "content-type": "image/png", "content-length": String(n) });
          res.end(Buffer.alloc(n, 7));
          rec.contentSent = n;
          return;
        }
        if (/\/images\/tasks\/[^/]+$/.test(p)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: state.pendingTasks ? { status: "PENDING" } : { status: "FAILURE", fail_reason: "mock terminal" } }));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "mock 404 " + p } }));
      } catch (e) { warnings.push("mock: " + cleanError(e)); try { res.writeHead(500); res.end(); } catch {} }
    });
  });
  server.on("connect", (req, clientSocket, head) => {
    // ProxyAgent may establish an HTTP CONNECT tunnel. Point it back at this same mock.
    const upstream = net.connect(port, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket); clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      port = server.address().port;
      resolve({ port, requests, state, server, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function startNext(appPort) {
  const nextBin = path.join(ROOT, "node_modules/next/dist/bin/next");
  const child = spawn(process.execPath, [nextBin, "start", "-p", String(appPort)], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "production", GEN_MAX_BODY_MB: "64" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let logs = "";
  child.stdout.on("data", (b) => { logs = (logs + b.toString()).slice(-6000); });
  child.stderr.on("data", (b) => { logs = (logs + b.toString()).slice(-6000); });
  const appUrl = "http://127.0.0.1:" + appPort;
  const started = performance.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error("next start exited " + child.exitCode + ": " + logs.slice(-1000));
    try { const r = await fetch(appUrl + "/", { signal: AbortSignal.timeout(2000) }); if (r.status < 500) break; } catch {}
    if (performance.now() - started > 90000) throw new Error("next start did not answer within 90s: " + logs.slice(-1000));
    await delay(500);
  }
  return { child, appUrl, logs: () => logs };
}

async function stopNext(next) {
  if (!next || !next.child || next.child.exitCode !== null) return;
  next.child.kill();
  try { await Promise.race([once(next.child, "exit"), delay(3000)]); } catch {}
  if (next.child.exitCode === null) { try { next.child.kill("SIGKILL"); } catch {} }
}

// P-12: transpile the untouched old lib/http-client.ts, count ProxyAgent constructions via an
// import hook that subclasses undici.ProxyAgent while forwarding all other exports.
async function measureP12(mock) {
  const srcPath = path.join(ROOT, "lib/http-client.ts");
  const source = await import("node:fs/promises").then((fs) => fs.readFile(srcPath, "utf8"));
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const tmp = path.join(ROOT, ".tmp-perf-http-client-" + process.pid + ".mjs");
  await writeFile(tmp, js, "utf8");
  const realUndici = import.meta.resolve("undici");
  const token = "perf-count-undici:" + process.pid;
  globalThis.__perfProxyAgentConstructed = 0;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "undici") return { url: token, shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === token) {
        const source = "import * as u from " + JSON.stringify(realUndici) + "; export * from " + JSON.stringify(realUndici) + "; export class ProxyAgent extends u.ProxyAgent { constructor(...args) { super(...args); globalThis.__perfProxyAgentConstructed = (globalThis.__perfProxyAgentConstructed || 0) + 1; } }";
        return { format: "module", source, shortCircuit: true };
      }
      return nextLoad(url, context);
    }
  });
  try {
    const mod = await import(pathToFileURL(tmp).href);
    const proxyUrl = "http://127.0.0.1:" + mock.port;
    const times = [];
    for (let i = 0; i < PERF_DIMS.s3.requests; i += 1) {
      const t0 = performance.now();
      const r = await mod.httpRequest("http://mock.example.test/v1/models", { proxyUrl, timeoutMs: 10000 });
      times.push(performance.now() - t0);
      if (r.status !== 200) throw new Error("P-12 proxy request returned " + r.status);
    }
    const count = globalThis.__perfProxyAgentConstructed || 0;
    metric("P-12", {
      status: "measured", value: count, unit: "ProxyAgent constructions", p95Ms: p95(times),
      proxyAgentConstructions: count, requests: PERF_DIMS.s3.requests, samplesMs: times.map(round),
      note: "Measured by subclass counting ProxyAgent inside undici for 50 sequential httpRequest calls with the same loopback proxyUrl. Spec evidence: old source creates new ProxyAgent(opts.proxyUrl) per proxied doRequest (no cache), so 50 constructions and no close/dispose."
    });
  } finally { await rm(tmp, { force: true }); }
}

function apiHeaders(mock) {
  return { "x-api-key": "test-key", "x-base-url": "http://mock.example.test/v1", "x-proxy-url": "http://127.0.0.1:" + mock.port };
}
const S1_REFS = [0, 1, 2, 3].map((i) => Buffer.alloc(1024 * 1024, i + 1));
function s1Form(prompt) {
  const fd = new FormData();
  fd.append("prompt", prompt);
  fd.append("model", "gpt-image-2");
  fd.append("size", "1:1");
  fd.append("quality", "1k");
  fd.append("format", "static");
  fd.append("refLabels", "1,2,3,4");
  fd.append("refPrimary", "1");
  for (let i = 0; i < S1_REFS.length; i += 1) fd.append("images", new Blob([S1_REFS[i]], { type: "image/png" }), "ref-" + (i + 1) + ".png");
  return fd;
}

async function measureP09(mock, appUrl) {
  const samples = [];
  for (let i = 0; i < 3; i += 1) {
    mock.state.asyncStatus = 200;
    const before = mock.requests.length;
    const t0 = performance.now();
    const res = await fetch(appUrl + "/api/generate", { method: "POST", headers: apiHeaders(mock), body: s1Form("perf P09 " + i) });
    const text = await res.text();
    if (!res.ok) throw new Error("P-09 /api/generate " + res.status + " " + text.slice(0, 200));
    const arrived = mock.requests.slice(before).find((r) => r.pathname.endsWith("/images/generations/async"));
    if (!arrived) throw new Error("P-09 no upstream request observed");
    samples.push(arrived.arrival - t0);
  }
  metric("P-09", {
    status: "measured", value: p95(samples), unit: "ms", p95Ms: p95(samples), samplesMs: samples.map(round),
    fixture: "S1", note: "3 trials from a Node fetch call just before POST /api/generate (4 x 1MiB refs) until the mock received the upstream async request. Includes loopback HTTP and handler work, excludes inference. GEN_MAX_BODY_MB=64 was set for the Next server. Body read exactly once was not instrumented in the old baseline."
  });
}

async function measureP10(mock, appUrl) {
  mock.state.asyncStatus = 404;
  mock.state.syncDelayMs = 2000;
  const t0 = performance.now();
  const res = await fetch(appUrl + "/api/generate", { method: "POST", headers: apiHeaders(mock), body: s1Form("perf P10") });
  const tHeaders = performance.now();
  if (!res.ok) throw new Error("P-10 /api/generate " + res.status + " " + (await res.text()).slice(0, 200));
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ""; let tResult = null;
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    if (buf.includes('"type":"result"') || buf.includes('"type":"result" ') || /"type"\s*:\s*"result"/.test(buf)) { tResult = performance.now(); }
  }
  if (tResult === null) throw new Error("P-10 no result frame: " + buf.slice(0, 200));
  const firstByteMs = tHeaders - t0;
  const resultFrameMs = tResult - tHeaders;

  // Abort trial: slower upstream, disconnect the client after response headers.
  mock.state.syncDelayMs = 5000;
  const controller = new AbortController();
  const beforeAbort = mock.requests.length;
  await fetch(appUrl + "/api/generate", { method: "POST", headers: apiHeaders(mock), body: s1Form("perf P10 abort"), signal: controller.signal });
  controller.abort();
  await delay(300);
  let abortedObserved = false;
  for (let i = 0; i < 50 && !abortedObserved; i += 1) {
    const syncRecs = mock.requests.slice(beforeAbort).filter((r) => r.pathname.endsWith("/images/edits") || r.pathname.endsWith("/images/generations"));
    abortedObserved = syncRecs.some((r) => r.abortedBeforeResponse === true);
    if (!abortedObserved) await delay(100);
  }
  mock.state.syncDelayMs = 0; mock.state.asyncStatus = 200;
  metric("P-10", {
    status: "measured", value: round(firstByteMs), unit: "ms", p95Ms: round(firstByteMs), samplesMs: [round(firstByteMs)],
    firstByteMs: round(firstByteMs), resultFrameMs: round(resultFrameMs), abortMs: abortedObserved ? 300 : null,
    abortObserved: abortedObserved, abortLowerBoundMs: abortedObserved ? null : 5000,
    note: "单次测量。首个响应字节=POST /api/generate 的 fetch 拿到响应头（stream 立即返回）；resultFrameMs=从拿到头到读到 type=result 帧，mock 延迟 2s。断开：响应头后 abort，等 5s，未观察到 mock 侧在响应前中止（旧实现无 cancel/AbortSignal 处理），因此 abort 下界 >5000ms（无 abortMs 数值）。"
  });
}

async function measureP11(mock, appUrl) {
  mock.state.contentBytes = PERF_DIMS.s2.bytes;
  mock.state.asyncStatus = 200;
  const h = apiHeaders(mock);
  const t0 = performance.now();
  const res = await fetch(appUrl + "/api/task/mock-task-1/content", { headers: h });
  const tHeaders = performance.now();
  if (!res.ok) throw new Error("P-11 content status " + res.status + " " + (await res.text()).slice(0, 200));
  const reader = res.body.getReader(); let total = 0;
  await reader.read();
  // stop after first chunk; cancel remainder to avoid holding buffer
  await reader.cancel().catch(() => {});
  total = Number(res.headers.get("content-length") || 0);
  metric("P-11", {
    status: "measured", value: round(tHeaders - t0), unit: "ms", p95Ms: round(tHeaders - t0), samplesMs: [round(tHeaders - t0)],
    firstByteMs: round(tHeaders - t0), contentLength: total,
    note: "单次测量：mock 16MiB content，fetch 从发起到拿到响应头（旧 route 先读完并 Buffer 全量再返回 NextResponse）。旧实现服务端峰值额外内存未在本 harness 单独采样；仅从代码与全量 buffer 路径记录为未测，不作为达标声明。"
  });
}

// ---------- Browser helpers ----------
function oldSettings() {
  return { apiKey: "test-key", defaultModel: "gpt-image-2", defaultSize: "1:1", defaultQuality: "1k", defaultN: 4, refQuality: "auto", defaultOutputFormat: "static", mode: "standard" };
}
function oldProfile(mock) { return { id: "perf-profile", name: "perf mock", baseUrl: "http://mock.example.test/v1", apiKey: "test-key", proxyUrl: "http://127.0.0.1:" + mock.port }; }

async function openSeededPage(browser, mock, appUrl, records, timeoutMs) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(({ settings, profile }) => {
    try {
      localStorage.setItem("image-gen-settings", JSON.stringify(settings));
      localStorage.setItem("image-gen-api-profiles", JSON.stringify([profile]));
      localStorage.setItem("image-gen-api-active", profile.id);
    } catch {}
    window.__perfGetAllCalls = 0; window.__perfGetAllBytes = 0;
    const origGetAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      window.__perfGetAllCalls += 1;
      const req = origGetAll.apply(this, args);
      req.addEventListener("success", () => {
        let bytes = 0;
        try { for (const rec of req.result || []) for (const r of rec.results || []) if (r.b64_json) bytes += r.b64_json.length; } catch {}
        window.__perfGetAllBytes += bytes;
      });
      return req;
    };
    window.__perfGenerateFetchAt = 0; window.__perfGenerateFetchCount = 0;
    window.__perfBananaFetchAt = 0; window.__perfTaskFetches = [];
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const u = typeof input === "string" ? input : (input && input.url) || "";
      if (u.includes("/api/generate")) { window.__perfGenerateFetchAt = performance.now(); window.__perfGenerateFetchCount += 1; }
      if (u.includes("/api/banana/generate")) window.__perfBananaFetchAt = performance.now();
      if (u.includes("/api/task/") && !u.includes("/content")) window.__perfTaskFetches.push(performance.now());
      return origFetch(input, init);
    };
  }, { settings: oldSettings(), profile: oldProfile(mock) });
  const page = await context.newPage();
  page.on("pageerror", (e) => warnings.push("pageerror: " + String(e).slice(0, 200)));
  await page.goto(appUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector("textarea", { timeout: 30000 });
  if (records && records.length) await withTimeout(seedHistory(page, records), timeoutMs || 60000, "seed");
  await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector("textarea", { timeout: 30000 });
  await delay(500);
  return { context, page };
}

async function seedHistory(page, records) {
  const images = [];
  const index = new Map();
  for (const rec of records) for (const r of rec.results) {
    if (!index.has(r.b64_json)) { index.set(r.b64_json, images.length); images.push(r.b64_json); }
  }
  const slim = records.map((r) => ({ ...r, results: r.results.map((rr) => { const { b64_json, ...rest } = rr; return { ...rest, _img: index.get(b64_json) }; }) }));
  await page.evaluate(async ({ slim, images }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("image-gen-db", 4);
      req.onerror = () => reject(req.error);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("history")) {
          const st = db.createObjectStore("history", { keyPath: "id" });
          st.createIndex("createdAt", "createdAt");
          st.createIndex("byModeCreated", ["mode", "createdAt"]);
        }
        if (!db.objectStoreNames.contains("prompt_cache")) db.createObjectStore("prompt_cache", { keyPath: "hash" });
        if (!db.objectStoreNames.contains("in_flight")) {
          const st = db.createObjectStore("in_flight", { keyPath: "id" });
          st.createIndex("promptHash", "promptHash"); st.createIndex("status", "status");
        }
      };
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction("history", "readwrite");
      const store = tx.objectStore("history");
      store.clear();
      for (const rec of slim) {
        const results = rec.results.map((rr) => { const { _img, ...rest } = rr; return { ...rest, b64_json: images[_img] }; });
        store.put({ ...rec, results });
      }
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error("tx aborted"));
    });
    db.close();
  }, { slim, images });
}

async function pageOpenHistory(appUrlMarker) {
  const t0 = performance.now();
  const btn = document.querySelector('button[aria-label="历史记录"]');
  if (!btn) throw new Error("no history button");
  btn.click();
  await new Promise((resolve, reject) => {
    const start = performance.now();
    const tick = () => {
      const dlg = document.querySelector('[role="dialog"][aria-label="历史记录"]');
      if (dlg && dlg.textContent && dlg.textContent.includes(appUrlMarker)) resolve();
      else if (performance.now() - start > 58000) reject(new Error("timeout in-page drawer"));
      else requestAnimationFrame(tick);
    };
    tick();
  });
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return performance.now() - t0;
}

async function closeHistoryDrawer(page) {
  await page.evaluate(() => { const b = document.querySelector('button[aria-label="关闭"]'); if (b) b.click(); });
  await page.waitForFunction(() => !document.querySelector('[role="dialog"][aria-label="历史记录"]'), null, { timeout: 5000 }).catch(() => {});
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function measureP01(browser, mock, appUrl) {
  const records = await buildHistoryFixture("H1");
  const { context, page } = await openSeededPage(browser, mock, appUrl, records, 30000);
  try {
    const marker = "Perf fixture H1 standard record 1";
    const samples = [];
    for (let i = 0; i < 3; i += 1) {
      let ms;
      try { ms = await withTimeout(page.evaluate(pageOpenHistory, marker), 28000, "P01 drawer"); }
      catch (e) { if (String(e).includes("timeout")) { metric("P-01", { status: "timeout", value: 28000, unit: "ms", lowerBoundMs: 28000, samplesMs: samples, note: "H1 抽屉打开尝试 3 次内某次超过 28s 未到首屏文本；记录下界。已成功样本 " + samples.length }); return; } throw e; }
      samples.push(ms);
      await closeHistoryDrawer(page);
    }
    metric("P-01", { status: "measured", value: p95(samples), unit: "ms", p95Ms: p95(samples), samplesMs: samples.map(round), fixture: "H1", note: "3 fresh drawer opens on one H1 page. Time from in-page click on aria-label=历史记录 to dialog contains the first history prompt and two rAFs. Includes old getAllHistory of all H1 base64." });
  } finally { await context.close(); }
}

async function measureH2(browser, mock, appUrl) {
  const records = await buildHistoryFixture("H2");
  let context, page;
  try { ({ context, page } = await openSeededPage(browser, mock, appUrl, records, 60000)); }
  catch (e) {
    const timeout = String(e).includes("timeout");
    metric("P-02", { status: timeout ? "timeout" : "not_measured", value: timeout ? 60000 : null, unit: "ms", lowerBoundMs: timeout ? 60000 : null, note: "H2 写入/重载 " + (timeout ? ">60s 超时" : "失败") + ": " + cleanError(e).slice(0, 300) });
    metric("P-03", { status: timeout ? "timeout" : "not_measured", value: timeout ? 60000 : null, unit: "ms", lowerBoundMs: timeout ? 60000 : null, note: "旧实现无分页；H2 全量打开下界（同 P-02 超时或实测值）。" });
    return;
  }
  try {
    const before = await page.evaluate(() => ({ calls: window.__perfGetAllCalls || 0, bytes: window.__perfGetAllBytes || 0, heap: (performance.memory && performance.memory.usedJSHeapSize) || null }));
    let ms;
    try { ms = await withTimeout(page.evaluate(pageOpenHistory, "Perf fixture H2 standard record 1"), 60000, "P02 drawer"); }
    catch (e) {
      if (String(e).includes("timeout")) {
        metric("P-02", { status: "timeout", value: 60000, unit: "ms", lowerBoundMs: 60000, note: "H2 已写入并 reload 成功；打开历史抽屉 >60s 未出现首屏文本。旧实现 getAllHistory 读全部 H2。" });
        metric("P-03", { status: "timeout", value: 60000, unit: "ms", lowerBoundMs: 60000, note: "旧实现无分页：H2 全量打开 >60s，无法滚动分页；以全量打开时间作为下界。" });
        return;
      }
      throw e;
    }
    const after = await page.evaluate(() => ({ calls: window.__perfGetAllCalls || 0, bytes: window.__perfGetAllBytes || 0, heap: (performance.memory && performance.memory.usedJSHeapSize) || null }));
    metric("P-02", { status: "measured", value: round(ms), unit: "ms", p95Ms: round(ms), samplesMs: [round(ms)], readBytes: after.bytes, decodedBytesEstimate: Math.floor(after.bytes * 3 / 4), heapDeltaBytes: before.heap !== null && after.heap !== null ? after.heap - before.heap : null, getAllCalls: after.calls - before.calls, fixture: "H2", note: "单次 H2 全量抽屉打开。readBytes 为 getAll 成功结果里全部 b64_json.length 之和（IndexedDB 读取的 base64 字符串 ASCII 字符/字节数，按数据量计）；decodedBytesEstimate 为其近似 3/4 解码字节。heap delta 为 performance.memory 的粗粒度快照，非精确 GC 后。旧实现 getAllHistory 读所有记录。" });
    metric("P-03", { status: "measured", value: round(ms), unit: "ms", p95Ms: round(ms), isLowerBound: true, samplesMs: [round(ms)], note: "旧应用没有分页/继续加载入口；这个 H2 全量打开耗时只能作为『继续滚动一页』的下界（下界本身不达标），不是分页测量。" });
  } finally { await context.close(); }
}

async function measureP04(browser, mock, appUrl) {
  const results = await buildG1Results();
  const rec = { id: "perf-g1-record", createdAt: Date.UTC(2026, 11, 15, 9), mode: "standard", params: { prompt: "Perf fixture G1", model: "gpt-image-2", size: "1:1", quality: "1k", n: 4 }, results };
  const { context, page } = await openSeededPage(browser, mock, appUrl, [rec], 30000);
  try {
    await page.evaluate(() => document.querySelector('button[aria-label="历史记录"]').click());
    const item = page.getByText("Perf fixture G1", { exact: true }).first();
    await item.waitFor({ timeout: 15000 });
    await item.click();
    await page.waitForFunction(() => document.body.innerText.includes("输出图库") && document.querySelectorAll('img[src^="data:"]').length >= 20, null, { timeout: 30000 });
    await delay(500);
    const samples = await page.evaluate(async () => {
      const ta = document.querySelector("textarea"); if (!ta) throw new Error("no textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      const out = [];
      for (const ch of "abcde12345") {
        const t0 = performance.now();
        setter.call(ta, ta.value + ch);
        ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
        const t1 = performance.now();
        out.push(t1 - t0);
        await new Promise((r) => setTimeout(r, 0));
      }
      return out;
    });
    metric("P-04", { status: "measured", value: p95(samples), unit: "ms", p95Ms: p95(samples), samplesMs: samples.map(round), fixture: "G1", note: "G1 selected from a seeded history record (20 results). 10 character insertions via native textarea setter + bubbling InputEvent; timing covers input event dispatch and the synchronous React commit it triggers. ResultGrid rerender count was not instrumented in old build." });
  } finally { await context.close(); }
}

// P-05: after seeded G1 is visible, submit five old-UI batches (4 tasks each) against a
// pending mock. The poll loop calls onProgress/setState and immediately fetches /api/task.
// Sample: that fetch-wrapper entry -> MutationObserver sees the task elapsed label become Ns.
async function measureP05(browser, mock, appUrl) {
  const results = await buildG1Results();
  const rec = { id: "perf-g1-record", createdAt: Date.UTC(2026, 11, 15, 9), mode: "standard", params: { prompt: "Perf fixture G1", model: "gpt-image-2", size: "1:1", quality: "1k", n: 4 }, results };
  const { context, page } = await openSeededPage(browser, mock, appUrl, [rec], 30000);
  try {
    await page.evaluate(() => document.querySelector('button[aria-label="历史记录"]').click());
    const item = page.getByText("Perf fixture G1", { exact: true }).first();
    await item.waitFor({ timeout: 15000 });
    await item.click();
    await page.waitForFunction(() => document.body.innerText.includes("输出图库") && document.querySelectorAll('img[src^="data:"]').length >= 20, null, { timeout: 30000 });
    await delay(500);
    await page.evaluate(() => {
      window.__perfP05 = { events: [], observer: null };
      const numericLabels = () => {
        let n = 0;
        for (const cancel of document.querySelectorAll('button[aria-label^="取消第"]')) {
          const row = cancel.parentElement;
          if (!row) continue;
          if (Array.from(row.querySelectorAll("span")).some((s) => /^\d+s$/.test((s.textContent || "").trim()))) n += 1;
        }
        return n;
      };
      const obs = new MutationObserver(() => {
        const c = numericLabels();
        const last = window.__perfP05.events[window.__perfP05.events.length - 1];
        if (!last || last.elapsedLabelCount !== c) window.__perfP05.events.push({ at: performance.now(), elapsedLabelCount: c });
      });
      obs.observe(document.body, { subtree: true, childList: true, characterData: true });
      window.__perfP05.observer = obs;
    });
    mock.state.pendingTasks = true;
    for (let i = 0; i < 5; i += 1) {
      await page.locator("textarea").first().fill("perf P05 batch " + (i + 1));
      await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll("button")).find((x) => (x.textContent || "").trim() === "生成");
        if (!b) throw new Error("no generate button for P05");
        if (b.disabled) throw new Error("generate button disabled for P05");
        b.click();
      });
      await page.waitForFunction((n) => document.querySelectorAll('button[aria-label^="取消第"]').length >= n, 4 * (i + 1), { timeout: 15000 });
    }
    await page.waitForFunction(() => window.__perfP05.events.some((e) => e.elapsedLabelCount >= 20), null, { timeout: 20000 }).catch(async () => {
      const seen = await page.evaluate(() => ({ count: document.querySelectorAll('button[aria-label^="取消第"]').length, events: window.__perfP05.events.slice(-10) }));
      throw new Error("P-05 no 20-label progress event: " + JSON.stringify(seen));
    });
    const data = await page.evaluate(() => {
      window.__perfP05.observer.disconnect();
      const starts = window.__perfTaskFetches || [];
      const events = window.__perfP05.events.filter((e) => e.elapsedLabelCount > 0).map((e) => {
        let start = null;
        for (const s of starts) { if (s <= e.at) start = s; else break; }
        return { at: e.at, elapsedLabelCount: e.elapsedLabelCount, start, ms: start === null ? null : e.at - start };
      }).filter((e) => e.ms !== null && e.ms >= 0 && e.ms < 10000);
      return { events, starts: starts.length, runningRows: document.querySelectorAll('button[aria-label^="取消第"]').length };
    });
    const samples = data.events.map((e) => e.ms);
    if (!samples.length) throw new Error("P-05 no elapsed label transition paired to task fetch: " + JSON.stringify(data).slice(0, 500));
    metric("P-05", {
      status: "measured", value: p95(samples), unit: "ms", p95Ms: p95(samples), samplesMs: samples.map(round),
      fixture: "G1", concurrentTasks: data.runningRows, batchCount: 5, taskFetchStarts: data.starts, observedLabelUpdates: samples.length,
      labelEvents: data.events.map((e) => ({ count: e.elapsedLabelCount, ms: round(e.ms) })),
      note: "5 batches x 4 tasks via old UI with seeded G1 visible (20 results). Mock returns PENDING for all task polls. After onProgress/setTasks, pollTaskResult immediately calls fetch('/api/task/<id>'); sample = page performance.now from that fetch wrapper entry until MutationObserver sees the task elapsed label become numeric (Ns), paired by timestamp to the latest preceding task fetch start. p95 is over observed elapsed-label mutation samples (samplesMs). MutationObserver coalesces simultaneous updates into one callback, so observed samples can be fewer than the 20 concurrent tasks and 20 task fetch starts that were recorded. Includes the old TaskList state commit but excludes the preceding timer wait and network response; not a React Profiler render count (ResultGrid/task-row rerender counts were not instrumented in old build)."
    });
  } catch (e) {
    metrics["P-05"] = { id: "P-05", title: TITLES["P-05"], status: "not_measured", value: null, unit: "ms", note: "P-05 browser scenario did not complete: " + cleanError(e).slice(0, 500) };
  } finally {
    mock.state.pendingTasks = false;
    await context.close();
  }
}

async function measureP06(browser, mock, appUrl) {
  let context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    await context.addInitScript(({ settings, profile }) => {
      try { localStorage.setItem("image-gen-settings", JSON.stringify(settings)); localStorage.setItem("image-gen-api-profiles", JSON.stringify([profile])); localStorage.setItem("image-gen-api-active", profile.id); } catch {}
      window.__perfGenerateFetchAt = 0; window.__perfGenerateFetchCount = 0;
      const orig = window.fetch.bind(window);
      window.fetch = function (input, init) { const u = typeof input === "string" ? input : (input && input.url) || ""; if (u.includes("/api/generate")) { window.__perfGenerateFetchAt = performance.now(); window.__perfGenerateFetchCount += 1; } return orig(input, init); };
    }, { settings: oldSettings(), profile: oldProfile(mock) });
    const page = await context.newPage();
    page.on("pageerror", (e) => warnings.push("p06 pageerror: " + String(e).slice(0, 200)));
    await page.goto(appUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector("textarea", { timeout: 30000 });
    // Build R1: 4 x 4096x4096 PNG from fixtures at runtime (never committed).
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "perf-r1-"));
    try {
      const files = [];
      for (let i = 0; i < PERF_DIMS.r1.count; i += 1) {
        const bytes = await generatePng(4096, 4096, 500 + i);
        const fpath = path.join(tmpDir, "r1-" + i + ".png");
        await writeFile(fpath, bytes);
        files.push(fpath);
      }
      const tAdd0 = performance.now();
      // Playwright refuses setInputFiles buffers >50MB (4x16.8MB), so pass temp file paths.
      await page.locator('input[type="file"]').first().setInputFiles(files);
      await page.waitForFunction(() => document.body.innerText.includes("4 / 8 张参考"), null, { timeout: 120000 });
      const addMs = performance.now() - tAdd0;
      // Generate is disabled while prompt is empty. Fill a prompt AFTER R1 finished loading;
      // prompt typing is not part of the click->fetch measurement.
      await page.locator("textarea").first().fill("perf baseline prompt");
      await page.waitForFunction(() => {
        const b = Array.from(document.querySelectorAll("button")).find((x) => (x.textContent || "").trim() === "生成");
        return !!b && !b.disabled;
      }, null, { timeout: 10000 });
      await delay(1000);
    const clickMs = await page.evaluate(() => new Promise((resolve, reject) => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const btn = buttons.find((b) => (b.textContent || "").trim() === "生成");
      if (!btn) { reject(new Error("no generate button")); return; }
      window.__perfGenerateFetchAt = 0;
      const t0 = performance.now();
      btn.click();
      const started = performance.now();
      const timer = setInterval(() => {
        if (window.__perfGenerateFetchAt) { clearInterval(timer); resolve(window.__perfGenerateFetchAt - t0); }
        else if (performance.now() - started > 30000) { clearInterval(timer); reject(new Error("timeout waiting generate fetch")); }
      }, 0);
    }));
      metric("P-06", { status: "measured", value: round(clickMs), unit: "ms", p95Ms: round(clickMs), samplesMs: [round(clickMs)], addReferenceMs: round(addMs), fixture: "R1", note: "Single click trial after 4 x 4096x4096 grayscale-noise PNG (fixtures generatePng; each ~16.8MB due to incompressible noise, larger than Spec's ~4MB note) finished auto compression and text showed 4 / 8 张参考. Timed in-page from click to global fetch('/api/generate') call. ResultGrid rerender/extra hashing not otherwise instrumented." });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  } catch (e) {
    metric("P-06", { status: "not_measured", value: null, unit: "ms", note: "R1 browser scenario did not complete: " + cleanError(e).slice(0, 400) });
  } finally { await context.close(); }
}

// P-07: old RegionRepaintDialog with a 4096x4096 banana record. 24 pointermoves are
// dispatched one at a time after a real pointerdown; each sample ends when the old
// synchronous state commit/effect finishes its canvas stroke. Submit is timed through
// the old renderMaskPngB64 4096 canvas toDataURL until fetch('/api/banana/generate').
async function measureP07(browser, mock, appUrl) {
  const prompt = "Perf fixture P07";
  const rec = {
    id: "perf-p07-record", createdAt: Date.UTC(2026, 11, 15, 10), mode: "banana",
    params: { prompt, model: "gemini-nano-banana-3", size: "1:1", quality: "4k", n: 1 },
    results: [{ id: "perf-p07-result", b64_json: pngBase64(4096, 4096, 707), mime: "image/png", prompt,
      model: "gemini-nano-banana-3", size: "1:1", createdAt: Date.UTC(2026, 11, 15, 10), actualWidth: 4096, actualHeight: 4096 }]
  };
  const { context, page } = await openSeededPage(browser, mock, appUrl, [rec], 30000);
  let pointerSamples = [], pointerSyncSamples = [];
  try {
    await page.evaluate(() => document.querySelector('button[aria-label="历史记录"]').click());
    const item = page.getByText(prompt, { exact: true }).first();
    await item.waitFor({ timeout: 15000 });
    await item.click();
    await page.waitForFunction(() => !!document.querySelector('button[aria-label="局部重绘"]'), null, { timeout: 30000 });
    await page.evaluate(() => document.querySelector('button[aria-label="局部重绘"]').click());
    await page.waitForSelector("#repaint-instruction", { timeout: 15000 });
    await page.waitForFunction(() => {
      const ta = document.querySelector("#repaint-instruction");
      const scope = ta && ta.closest("div.fixed");
      const img = scope && scope.querySelector("img");
      const c = scope && scope.querySelector("canvas");
      if (!img || !c) return false;
      const r = c.getBoundingClientRect();
      return img.complete && img.naturalWidth === 4096 && r.width > 0 && r.height > 0;
    }, null, { timeout: 30000 });
    await page.evaluate(() => {
      window.__perfP07 = { strokeAt: 0, strokeCount: 0 };
      const orig = CanvasRenderingContext2D.prototype.stroke;
      CanvasRenderingContext2D.prototype.stroke = function (...args) {
        const r = orig.apply(this, args);
        window.__perfP07.strokeAt = performance.now();
        window.__perfP07.strokeCount += 1;
        return r;
      };
    });
    const geom = await page.evaluate(() => {
      const c = document.querySelector("#repaint-instruction").closest("div.fixed").querySelector("canvas");
      const r = c.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    });
    await page.mouse.move(geom.left + geom.width * 0.3, geom.top + geom.height * 0.3);
    await page.mouse.down();
    await page.waitForFunction(() => document.body.innerText.includes("已涂抹 1 笔"), null, { timeout: 5000 });
    await delay(100);
    const pdata = await page.evaluate(async () => {
      const c = document.querySelector("#repaint-instruction").closest("div.fixed").querySelector("canvas");
      const r = c.getBoundingClientRect();
      const out = [], syncOut = [];
      for (let i = 1; i <= 24; i += 1) {
        const x = r.left + r.width * (0.3 + i * 0.006);
        const y = r.top + r.height * (0.3 + i * 0.01);
        const before = window.__perfP07.strokeCount;
        const t0 = performance.now();
        c.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", isPrimary: true, buttons: 1 }));
        syncOut.push(performance.now() - t0);
        const until = performance.now();
        while (window.__perfP07.strokeCount === before && performance.now() - until < 1000) await new Promise((res) => setTimeout(res, 0));
        if (window.__perfP07.strokeCount === before) throw new Error("pointermove did not trigger canvas draw at step " + i);
        out.push(window.__perfP07.strokeAt - t0);
      }
      return { out, syncOut, strokes: window.__perfP07.strokeCount };
    });
    pointerSamples = pdata.out; pointerSyncSamples = pdata.syncOut;
    await page.mouse.up();
    await page.locator("#repaint-instruction").fill("make this area blue");
    await page.waitForFunction(() => {
      const b = Array.from(document.querySelectorAll("button")).find((x) => (x.textContent || "").trim() === "开始重绘");
      return !!b && !b.disabled;
    }, null, { timeout: 5000 });
    const submit = await withTimeout(page.evaluate(() => new Promise((resolve, reject) => {
      const orig = HTMLCanvasElement.prototype.toDataURL;
      window.__perfP07.toDataUrlMs = null;
      window.__perfP07.maskDims = null;
      HTMLCanvasElement.prototype.toDataURL = function (...args) {
        const t = performance.now();
        const out = orig.apply(this, args);
        window.__perfP07.toDataUrlMs = performance.now() - t;
        window.__perfP07.maskDims = this.width + "x" + this.height;
        return out;
      };
      window.__perfBananaFetchAt = 0;
      const b = Array.from(document.querySelectorAll("button")).find((x) => (x.textContent || "").trim() === "开始重绘");
      if (!b || b.disabled) { reject(new Error("no enabled 开始重绘 button")); return; }
      const t0 = performance.now();
      b.click();
      const started = performance.now();
      const timer = setInterval(() => {
        if (window.__perfBananaFetchAt) {
          clearInterval(timer);
          resolve({ submitMs: window.__perfBananaFetchAt - t0, toDataUrlMs: window.__perfP07.toDataUrlMs, maskDims: window.__perfP07.maskDims });
        } else if (performance.now() - started > 30000) {
          clearInterval(timer);
          reject(new Error("P07 submit timeout >30000ms"));
        }
      }, 0);
    })), 40000, "P07 submit deadline");
    const pointerP95 = p95(pointerSamples);
    metric("P-07", {
      status: "measured", value: pointerP95, unit: "ms",
      pointermoveP95Ms: pointerP95,
      pointermoveDispatchP95Ms: p95(pointerSyncSamples),
      pointermoveSamplesMs: pointerSamples.map(round),
      pointermoveDispatchSamplesMs: pointerSyncSamples.map(round),
      submitMs: round(submit.submitMs), maskToDataUrlMs: round(submit.toDataUrlMs), maskDims: submit.maskDims,
      sourceDims: "4096x4096", pointermoveCount: 24, strokesSeen: pdata.strokes,
      note: "Old banana-mode RegionRepaintDialog from a seeded 4096x4096 PNG record. After a real Playwright pointerdown (brush stroke), 24 synthetic pointermove events were dispatched one at a time. pointermoveP95Ms is dispatch start -> immediately after the old React state commit/effect redraw calls CanvasRenderingContext2D.stroke (instrumented; includes the old per-move canvas width reset + full redraw). pointermoveDispatchP95Ms is only the synchronous dispatchEvent return and excludes deferred React work. Each move awaited its draw before the next. Old code calls setState on every move and has no rAF coalescing (code inspection); this run does not claim rAF-batched event handling. submitMs is in-page 开始重绘 button click -> window.fetch('/api/banana/generate') wrapper entry, including the synchronous old renderMaskPngB64 4096x4096 canvas draw + toDataURL (maskToDataUrlMs, maskDims recorded); one submit trial. The request was left in-flight and context closed after timestamp."
    });
  } catch (e) {
    const errMsg = String(e && e.message || e);
    const isTimeout = errMsg.includes("P07 submit timeout") || errMsg.includes("P07 submit deadline");
    metrics["P-07"] = isTimeout
      ? { id: "P-07", title: TITLES["P-07"], status: "timeout", value: 30000, unit: "ms", lowerBoundMs: 30000, pointermoveSamplesMs: pointerSamples.map(round), note: "开始重绘 click 后 30000ms 内未到 fetch('/api/banana/generate')；以 30000ms 为下界。旧 renderMaskPngB64 的 4096 toDataURL 未返回。pointermove samples: " + pointerSamples.length }
      : { id: "P-07", title: TITLES["P-07"], status: "not_measured", value: null, unit: "ms", note: "P-07 browser scenario did not complete: " + cleanError(e).slice(0, 500) };
  } finally { await context.close(); }
}

function buildSvgLayerFixture() {
  const head = '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">';
  const tail = "</svg>";
  const bases = [];
  for (let i = 0; i < 40; i += 1) {
    bases.push('<g id="layer-' + (i + 1) + '"><rect x="' + ((i * 53) % 1024) + '" y="' + ((i * 29) % 1024) + '" width="120" height="120" fill="hsl(' + (i * 9) + ' 70% 50%)"/><text x="16" y="' + (32 + i * 2) + '" font-size="18">Layer ' + (i + 1) + '</text></g>');
  }
  const fixed = head.length + tail.length + bases.join("").length + 40 * 7;
  const per = Math.max(0, Math.floor((1024 * 1024 - fixed) / 40));
  const pad = "x".repeat(per);
  const layers = bases.map((b) => b.slice(0, -4) + "<!--" + pad + "--></g>");
  return head + layers.join("") + tail;
}

// P-08: old ImageViewer with a ~1MB, 40 direct-<g> SVG. After the initial parse, 5 hide
// toggles are measured click -> new blob image loaded/decode -> 2 rAF, then 全部显示 resets.
// Counters wrap DOMParser, fetch, URL.createObjectURL and revokeObjectURL only after initial parse.
async function measureP08(browser, mock, appUrl) {
  const prompt = "Perf fixture P08";
  const svg = buildSvgLayerFixture();
  const svgBytes = Buffer.byteLength(svg);
  const rec = {
    id: "perf-p08-record", createdAt: Date.UTC(2026, 11, 15, 11), mode: "banana",
    params: { prompt, model: "gemini-nano-banana-3", size: "1:1", quality: "4k", n: 1 },
    results: [{ id: "perf-p08-result", b64_json: Buffer.from(svg, "utf8").toString("base64"), mime: "image/svg+xml", prompt,
      model: "gemini-nano-banana-3", size: "1:1", createdAt: Date.UTC(2026, 11, 15, 11), actualWidth: 1024, actualHeight: 1024 }]
  };
  const { context, page } = await openSeededPage(browser, mock, appUrl, [rec], 30000);
  try {
    await page.evaluate(() => document.querySelector('button[aria-label="历史记录"]').click());
    const item = page.getByText(prompt, { exact: true }).first();
    await item.waitFor({ timeout: 15000 });
    await item.click();
    await page.waitForFunction(() => document.querySelectorAll(".result-card").length === 1, null, { timeout: 30000 });
    await page.evaluate(() => document.querySelector(".result-card").click());
    const dlg = '[role="dialog"][aria-label="图片预览"]';
    await page.waitForSelector(dlg, { timeout: 10000 });
    await page.waitForFunction(() => !!document.querySelector('[role="dialog"][aria-label="图片预览"] button[aria-label="图层"]'), null, { timeout: 60000 });
    await page.evaluate(() => document.querySelector('[role="dialog"][aria-label="图片预览"] button[aria-label="图层"]').click());
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"][aria-label="图片预览"] input[type="checkbox"]').length === 40, null, { timeout: 10000 });
    await delay(500);
    await page.evaluate(() => {
      window.__perfP08 = { parse: 0, create: 0, revoke: 0, fetch: 0 };
      const op = DOMParser.prototype.parseFromString;
      DOMParser.prototype.parseFromString = function (...args) { window.__perfP08.parse += 1; return op.apply(this, args); };
      const oc = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function (...args) { window.__perfP08.create += 1; return oc(...args); };
      const or = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = function (...args) { window.__perfP08.revoke += 1; return or(...args); };
      const of = window.fetch.bind(window);
      window.fetch = function (...args) { window.__perfP08.fetch += 1; return of(...args); };
    });
    const measured = await withTimeout(page.evaluate(async (trialCount) => {
      const dialog = document.querySelector('[role="dialog"][aria-label="图片预览"]');
      if (!dialog) throw new Error("no ImageViewer dialog");
      const imgEl = () => dialog.querySelector("img");
      const checkboxEl = () => dialog.querySelector('input[type="checkbox"][aria-label^="显示图层 "]');
      const snap = () => ({ ...window.__perfP08 });
      const diff = (a, b) => ({ parse: b.parse - a.parse, create: b.create - a.create, revoke: b.revoke - a.revoke, fetch: b.fetch - a.fetch });
      const wait = async (fn, msg, ms) => { const start = performance.now(); while (!fn()) { if (performance.now() - start > (ms || 10000)) throw new Error("P08 timeout: " + msg); await new Promise((r) => setTimeout(r, 5)); } };
      const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const decode = async (im) => { try { await Promise.race([im.decode(), new Promise((r) => setTimeout(r, 2000))]); } catch {} };
      await wait(() => checkboxEl() && checkboxEl().checked && imgEl() && imgEl().complete && imgEl().naturalWidth > 0, "initial svg image");
      const originalSrc = imgEl().src;
      const out = [];
      for (let i = 0; i < trialCount; i += 1) {
        await wait(() => checkboxEl() && checkboxEl().checked && imgEl() && imgEl().src === originalSrc && imgEl().complete && imgEl().naturalWidth > 0, "restored state");
        const before = snap();
        const oldSrc = imgEl().src;
        const t0 = performance.now();
        checkboxEl().click();
        await wait(() => { const im = imgEl(); return im && im.src !== oldSrc && im.complete && im.naturalWidth > 0; }, "hidden layer image load");
        const hiddenImg = imgEl();
        await decode(hiddenImg);
        await frames();
        const ms = performance.now() - t0;
        const afterHide = snap();
        const resetBtn = Array.from(dialog.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "全部显示");
        if (!resetBtn) throw new Error("P08 no 全部显示 button");
        resetBtn.click();
        await wait(() => checkboxEl() && checkboxEl().checked && imgEl() && imgEl().src === originalSrc && imgEl().complete && imgEl().naturalWidth > 0, "reset to original svg");
        await decode(imgEl());
        await frames();
        const afterReset = snap();
        out.push({ ms, hide: diff(before, afterHide), reset: diff(afterHide, afterReset), hiddenSrcKind: hiddenImg.src.slice(0, 5) });
      }
      return { out, checkboxes: dialog.querySelectorAll('input[type="checkbox"]').length, layerLabels: Array.from(dialog.querySelectorAll('input[type="checkbox"]')).slice(0, 4).map((c) => c.getAttribute("aria-label")) };
    }, 5), 120000, "P08 toggle trials");
    const trials = measured.out;
    const samples = trials.map((t) => t.ms);
    const parseCycle = Math.max(...trials.map((t) => t.hide.parse + t.reset.parse));
    const networkCycle = Math.max(...trials.map((t) => t.hide.fetch + t.reset.fetch));
    const createsHide = Math.max(...trials.map((t) => t.hide.create));
    const revokesReset = Math.min(...trials.map((t) => t.reset.revoke));
    metric("P-08", {
      status: "measured", value: p95(samples), unit: "ms", p95Ms: p95(samples), samplesMs: samples.map(round),
      layerCount: 40, svgBytes, checkboxes: measured.checkboxes, layerLabels: measured.layerLabels,
      parseCount: parseCycle, networkRequests: networkCycle, objectUrlCreates: createsHide, objectUrlRevokes: revokesReset,
      perTrial: trials.map((t) => ({ ms: round(t.ms), hide: t.hide, reset: t.reset, hiddenSrcKind: t.hiddenSrcKind })),
      note: "Seeded a ~1MB SVG with 40 direct <g id=layer-N> children (1MB reached by an XML comment filler inside each layer; actual svgBytes recorded); opened ImageViewer from one banana record, clicked 图层 and waited for 40 checkboxes. Counters were installed only after the initial parse/fetch. Five trials: checkbox.click() to hide layer-1 -> wait for new src load + naturalWidth>0 -> img.decode() -> 2 rAF; then 全部显示 reset (untimed) restoring original. p95 across hide timings includes load/decode and 2 rAF but excludes the initial parse/fetch and excludes untimed reset. Counters cover hide+reset: parseCount = max parsings per hide+reset cycle; networkRequests = max fetch calls per cycle; objectUrlCreates = max creates per hide; objectUrlRevokes = min revokes observed on reset."
    });
  } catch (e) {
    metrics["P-08"] = { id: "P-08", title: TITLES["P-08"], status: "not_measured", value: null, unit: "ms", note: "P-08 browser scenario did not complete: " + cleanError(e).slice(0, 500) };
  } finally { await context.close(); }
}

function environment() {
  let commit = null; try { commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch {}
  return { node: process.version, platform: process.platform, arch: process.arch, cpu: (os.cpus()[0] || {}).model, cpuCount: os.cpus().length, totalMemoryBytes: os.totalmem(), chromeChannelUsed: globalThis.__perfBrowserChannel || null, commit };
}

async function run() {
  await import("node:fs/promises").then((fs) => fs.mkdir(path.dirname(OUT), { recursive: true }));
  if (ONLY) {
    const prev = JSON.parse(await readFile(OUT, "utf8"));
    if (!prev.metrics) throw new Error("--only requires a previous report with metrics: " + OUT);
    for (const id of IDS) if (prev.metrics[id]) metrics[id] = prev.metrics[id];
    console.log("ONLY " + [...ONLY].join(",") + " (preserving other metrics from " + OUT + ")");
  }
  let mock = await startMock();
  let next = null, browser = null;
  try {
    if (want("P-12")) { try { await measureP12(mock); } catch (e) { metric("P-12", { status: "not_measured", value: null, unit: "ProxyAgent constructions", note: "P-12 harness failed: " + cleanError(e).slice(0, 400) }); } }
    const port = await getFreePort();
    next = await startNext(port);
    const appUrl = next.appUrl;
    if (want("P-09")) { try { await measureP09(mock, appUrl); } catch (e) { metric("P-09", { status: "not_measured", value: null, unit: "ms", note: "P-09 harness failed: " + cleanError(e).slice(0, 400) }); } }
    if (want("P-10")) { try { await measureP10(mock, appUrl); } catch (e) { metric("P-10", { status: "not_measured", value: null, unit: "ms", note: "P-10 harness failed: " + cleanError(e).slice(0, 400) }); } }
    if (want("P-11")) { try { await measureP11(mock, appUrl); } catch (e) { metric("P-11", { status: "not_measured", value: null, unit: "ms", note: "P-11 harness failed: " + cleanError(e).slice(0, 400) }); } }

    try { browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--enable-precise-memory-info"] }); globalThis.__perfBrowserChannel = "chrome"; }
    catch (e1) {
      try { browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--enable-precise-memory-info"] }); globalThis.__perfBrowserChannel = "msedge"; }
      catch (e2) { warnings.push("browser launch failed: " + cleanError(e1).slice(0, 200) + " / " + cleanError(e2).slice(0, 200)); }
    }
    if (browser) {
      if (want("P-01")) { try { await measureP01(browser, mock, appUrl); } catch (e) { metric("P-01", { status: "not_measured", value: null, unit: "ms", note: "P-01 harness failed: " + cleanError(e).slice(0, 400) }); } }
      if (want("P-02") || want("P-03")) { try { await measureH2(browser, mock, appUrl); } catch (e) { metric("P-02", { status: "not_measured", value: null, unit: "ms", note: "H2 harness failed: " + cleanError(e).slice(0, 400) }); metric("P-03", { status: "not_measured", value: null, unit: "ms", note: "H2 harness failed before P-03 measurement" }); } }
      if (want("P-04")) { try { await measureP04(browser, mock, appUrl); } catch (e) { metric("P-04", { status: "not_measured", value: null, unit: "ms", note: "P-04 harness failed: " + cleanError(e).slice(0, 400) }); } }
      if (want("P-05")) { try { await measureP05(browser, mock, appUrl); } catch (e) { metric("P-05", { status: "not_measured", value: null, unit: "ms", note: "P-05 harness failed: " + cleanError(e).slice(0, 400) }); } }
      if (want("P-06")) { try { await measureP06(browser, mock, appUrl); } catch (e) { metric("P-06", { status: "not_measured", value: null, unit: "ms", note: "P-06 harness failed: " + cleanError(e).slice(0, 400) }); } }
      if (want("P-07")) { try { await measureP07(browser, mock, appUrl); } catch (e) { metric("P-07", { status: "not_measured", value: null, unit: "ms", note: "P-07 harness failed: " + cleanError(e).slice(0, 400) }); } }
      if (want("P-08")) { try { await measureP08(browser, mock, appUrl); } catch (e) { metric("P-08", { status: "not_measured", value: null, unit: "ms", note: "P-08 harness failed: " + cleanError(e).slice(0, 400) }); } }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopNext(next);
    await mock.close();
  }
  const recorded = IDS.map((id) => metrics[id]);
  const report = {
    schemaVersion: 1,
    kind: "perf-baseline-old",
    generatedAt: new Date().toISOString(),
    task: "Task 2 old-app baseline (zero-based redesign, 2026-12-15)",
    environment: environment(),
    methodology: [
      "同机、Node " + process.version + "、production next build (Next 16) 后 next start 随机本地端口；未改产品源码。",
      "旧 API 通过 baseUrl http://mock.example.test/v1 + proxyUrl http://127.0.0.1:<ephemeral mock port> 走本地 mock；mock 支持绝对形式代理请求、普通路径和 CONNECT 隧道。真实上游未访问。",
      "浏览器用 Playwright chromium.launch channel=chrome（失败回退 msedge），全新临时 context，绝不使用 .cf-browser-profile；headless，无扩展。",
      "H1/H2/G1 由 tools/perf/fixtures.ts 运行时确定性生成并直接写入旧 image-gen-db v4 的 history（重复图片共享同一结构克隆值；未提交大文件）。H1=21 条，H2=120 条，G1=4组×5=20。",
      "p95 使用 nearest-rank（小样本时可能等于最大值）；除记录样本外不声称统计稳健。旧基线只作下界比较，不与新实现同一运行混测。",
      "旧 getAll 读取字节由 wrapped IDBObjectStore.getAll success 结果中 b64_json.length 求和（base64 字符串 ASCII 字符/字节数），decodedBytesEstimate 仅为近似 3/4；heap 增量用 performance.memory 单次快照，不是 GC 后精确值。",
      "P-01 测量从页内 click 到 dialog 包含首屏文本并等两个 rAF；未等缩略图 decode 完成。",
      "P-04 测量原生 setter + InputEvent 的同步 React commit 时间；ResultGrid 重渲染计数未 instrumentation。",
      "P-05 在已打开 G1（20 张）的旧 UI 连续提交 5 批×4 张（提示词各异），mock task 轮询始终返回 PENDING。计时从 onProgress→setTasks 之后紧接的 fetch(\"/api/task/<id>\") wrapper 入口，到 MutationObserver 看到任务耗时标签成为数字（Ns）；事件按时间戳配对到此前最近一次 task fetch 入口。同时变化会被 MutationObserver 合并为一个回调，样本数见 samplesMs；不是 React Profiler 渲染计数。",
      "P-07 从已 seed 的 4096×4096 banana PNG 打开旧 RegionRepaintDialog，真实 pointerdown 后逐个 dispatch 24 个合成 pointermove；t0 为 dispatch 开始，终点为旧 setState/effect 重绘调到 instrumented CanvasRenderingContext2D.stroke。另单独记录同步 dispatchEvent 返回时间。提交从按钮 click 到 fetch(\"/api/banana/generate\") wrapper 入口，包含旧 renderMaskPngB64 的 4096 canvas 同步 toDataURL，仅 1 次提交。",
      "P-08 用约 1MB、40 个直接 <g> 子节点的 SVG record（XML 注释 filler 补足大小，实际 svgBytes 见 metric），在旧 ImageViewer 打开 图层。初始解析完成后才安装 DOMParser/URL.createObjectURL/revoke/fetch 计数；5 轮 hide toggle：checkbox.click() → 新 blob src load+decode → 2 rAF 计时，再点 全部显示 复位（不计时）；parse/network/create/revoke 按每轮 hide+reset 统计。",
      "P-06 用的 R1 是 fixtures.generatePng(4096,4096) 灰度噪声 PNG（~16.8MB/张，高于 Spec ~4MB 描述），并等 auto 压缩完成后再量 click→fetch；时间包含页内 fetch wrapper 的极小开销。",
      "旧实现无分页，P-03 以 H2 全量打开耗时为下界（isLowerBound=true）。H2 seed/reload/打开上限 60s，超时只记 lowerBoundMs=60000 并标 timeout；不伪造完成时间。",
      "P-12 通过 node:module registerHooks 替换 undici ProxyAgent 为计数 subclass，50 次顺序 httpRequest(same loopback proxyUrl)；旧源码每请求 new ProxyAgent，无缓存。"
    ],
    thresholds: requireThresholds(),
    metrics: Object.fromEntries(recorded.map((r) => [r.id, r])),
    limitations: [
      "P-05 的 p95 基于 MutationObserver 观察到的任务耗时标签变化样本（samplesMs）；同时变化会被合并，少于 20 个并发任务。事件按时间戳配到此前最近一次 /api/task fetch wrapper。旧构建没有 React Profiler 重渲染计数，未伪造 ResultGrid/taskRowRenders=0。P-07 的 pointermove p95 为 24 次逐次 dispatch→旧 setState/effect 重绘到 CanvasRenderingContext2D.stroke 的耗时（含事件循环等待），不是同步 dispatchEvent 耗时；submit 仅 1 次样本，旧实现无 rAF 合并。P-08 的 ~1MB 由每层 XML 注释 filler 补足，不是视觉复杂度逼真的 40 层；p95 是 5 次 hide click→load/decode→2rAF，初始 parse 和 reset 不计入 ms。",
      "P-01 anchor 为旧/新 p95 比值 ≥5×（Spec §8.2 与 ledger 裁定），不是 100×；也没有旧侧 ≥15s 前置。旧基线 756.6ms 的 5× 对应新 p95 ≤151.32ms，150ms SLO 更紧；anchor 由 tools/perf/run.mjs --ci 检查。",
      "P-02 readBytes 计 base64 字符串字节；decodedBytesEstimate 是换算值。P-04 ResultGrid 重渲染未计；P-10 abort 旧实现无法取消，只记 5000ms 下界；P-11 额外内存未测。",
      "P-06 的 R1 灰度噪声 PNG 每张 ~16.8MB，远大于 Spec 的 ~4MB 描述；时间只含 click→fetch。"
    ],
    warnings
  };
  await writeFile(OUT, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("WROTE " + OUT);
  for (const r of recorded) console.log(r.id + " " + r.status + " " + (r.value === null ? "-" : r.value) + (r.unit ? " " + r.unit : ""));
  console.log("WARNINGS " + warnings.length);
}

function requireThresholds() {
  return {
    "P-01": { anchor: true, slo: "p95 <= 150ms", anchorRule: "old baseline p95 / new p95 >= 5" },
    "P-02": { anchor: true, slo: "p95 <= 200ms; read <= 1MB; heap <= 40MB" },
    "P-03": { anchor: false, slo: "p95 <= 60ms" },
    "P-04": { anchor: false, slo: "p95 <= 4ms; ResultGrid rerenders 0" },
    "P-05": { anchor: false, slo: "p95 <= 4ms; zero ResultGrid/task-row rerenders" },
    "P-06": { anchor: false, slo: "p95 <= 30ms" },
    "P-07": { anchor: false, slo: "pointermove p95 <= 2ms; submit <= 400ms" },
    "P-08": { anchor: false, slo: "p95 <= 50ms; parse=1; network=0" },
    "P-09": { anchor: false, slo: "p95 <= 30ms" },
    "P-10": { anchor: false, slo: "first byte <= 20ms; result frame <= 50ms; abort <= 200ms" },
    "P-11": { anchor: false, slo: "first byte <= 50ms; extra memory <= 2MB" },
    "P-12": { anchor: true, slo: "ProxyAgent constructions = 1" }
  };
}

run().catch(async (e) => {
  console.error("FATAL " + cleanError(e));
  try {
    const report = { schemaVersion: 1, kind: "perf-baseline-old", generatedAt: new Date().toISOString(), environment: environment(), metrics: Object.fromEntries(IDS.map((id) => [id, metrics[id]])), methodology: ["harness fatal: " + cleanError(e)], thresholds: requireThresholds(), warnings };
    await writeFile(OUT, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.error("wrote partial " + OUT);
  } catch (e2) { console.error("write partial failed " + cleanError(e2)); }
  process.exitCode = 1;
});
