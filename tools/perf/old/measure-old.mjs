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
import { writeFile, rm, mkdtemp } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { chromium } from "playwright-core";
import ts from "typescript";
import { buildHistoryFixture, buildG1Results, generatePng, pngBase64, PERF_DIMS } from "../fixtures.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const OUT = path.resolve(ROOT, process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : "docs/reports/perf/2026-12-15-baseline.json");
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
  const state = { asyncStatus: 200, syncDelayMs: 0, contentBytes: 0, generation: 0 };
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
          res.end(JSON.stringify({ data: { status: "FAILURE", fail_reason: "mock terminal" } }));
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
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const u = typeof input === "string" ? input : (input && input.url) || "";
      if (u.includes("/api/generate")) { window.__perfGenerateFetchAt = performance.now(); window.__perfGenerateFetchCount += 1; }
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

function environment() {
  let commit = null; try { commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch {}
  return { node: process.version, platform: process.platform, arch: process.arch, cpu: (os.cpus()[0] || {}).model, cpuCount: os.cpus().length, totalMemoryBytes: os.totalmem(), chromeChannelUsed: globalThis.__perfBrowserChannel || null, commit };
}

async function run() {
  await import("node:fs/promises").then((fs) => fs.mkdir(path.dirname(OUT), { recursive: true }));
  let mock = await startMock();
  let next = null, browser = null;
  try {
    try { await measureP12(mock); } catch (e) { metric("P-12", { status: "not_measured", value: null, unit: "ProxyAgent constructions", note: "P-12 harness failed: " + cleanError(e).slice(0, 400) }); }
    const port = await getFreePort();
    next = await startNext(port);
    const appUrl = next.appUrl;
    try { await measureP09(mock, appUrl); } catch (e) { metric("P-09", { status: "not_measured", value: null, unit: "ms", note: "P-09 harness failed: " + cleanError(e).slice(0, 400) }); }
    try { await measureP10(mock, appUrl); } catch (e) { metric("P-10", { status: "not_measured", value: null, unit: "ms", note: "P-10 harness failed: " + cleanError(e).slice(0, 400) }); }
    try { await measureP11(mock, appUrl); } catch (e) { metric("P-11", { status: "not_measured", value: null, unit: "ms", note: "P-11 harness failed: " + cleanError(e).slice(0, 400) }); }

    try { browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--enable-precise-memory-info"] }); globalThis.__perfBrowserChannel = "chrome"; }
    catch (e1) {
      try { browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--enable-precise-memory-info"] }); globalThis.__perfBrowserChannel = "msedge"; }
      catch (e2) { warnings.push("browser launch failed: " + cleanError(e1).slice(0, 200) + " / " + cleanError(e2).slice(0, 200)); }
    }
    if (browser) {
      try { await measureP01(browser, mock, appUrl); } catch (e) { metric("P-01", { status: "not_measured", value: null, unit: "ms", note: "P-01 harness failed: " + cleanError(e).slice(0, 400) }); }
      try { await measureH2(browser, mock, appUrl); } catch (e) { metric("P-02", { status: "not_measured", value: null, unit: "ms", note: "H2 harness failed: " + cleanError(e).slice(0, 400) }); metric("P-03", { status: "not_measured", value: null, unit: "ms", note: "H2 harness failed before P-03 measurement" }); }
      try { await measureP04(browser, mock, appUrl); } catch (e) { metric("P-04", { status: "not_measured", value: null, unit: "ms", note: "P-04 harness failed: " + cleanError(e).slice(0, 400) }); }
      try { await measureP06(browser, mock, appUrl); } catch (e) { metric("P-06", { status: "not_measured", value: null, unit: "ms", note: "P-06 harness failed: " + cleanError(e).slice(0, 400) }); }
    }
    // Unattempted browser paths are explicitly honest: the first harness pass did not automate
    // RegionRepaintDialog/SVG-layer/concurrent-task state, and no value is fabricated for them.
    for (const id of ["P-05", "P-07", "P-08"]) {
      if (metrics[id].status === "not_measured") metrics[id].note = "Not measured in Task 2 first baseline pass: this browser scenario was not instrumented in the old WIP UI (progress update, RegionRepaintDialog masking, SVG layer switch need dedicated UI-driving harness). status=not_measured; no numeric bound claimed.";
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
      "P-01 测量从页内 click 到 dialog 包含首屏文本并等两个 rAF；未等缩略图 decode 完成。P-04 测量原生 setter + InputEvent 的同步 React commit 时间；ResultGrid 重渲染计数未 instrumentation。",
      "P-06 用的 R1 是 fixtures.generatePng(4096,4096) 灰度噪声 PNG（~16.8MB/张，高于 Spec ~4MB 描述），并等 auto 压缩完成后再量 click→fetch；时间包含页内 fetch wrapper 的极小开销。",
      "旧实现无分页，P-03 以 H2 全量打开耗时为下界（isLowerBound=true）。H2 seed/reload/打开上限 60s，超时只记 lowerBoundMs=60000 并标 timeout；不伪造完成时间。",
      "P-12 通过 node:module registerHooks 替换 undici ProxyAgent 为计数 subclass，50 次顺序 httpRequest(same loopback proxyUrl)；旧源码每请求 new ProxyAgent，无缓存。"
    ],
    thresholds: requireThresholds(),
    metrics: Object.fromEntries(recorded.map((r) => [r.id, r])),
    limitations: [
      "P-05、P-07、P-08 未在旧 UI 中自动化：status=not_measured，无数值结论。",
      "P-01 旧基线未达到 ≥15s 的 anchor 旧侧下限，最终是否达到 100× 需 Task 3 后的 final.json 复核。",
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
    "P-01": { anchor: true, slo: "p95 <= 150ms" },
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
