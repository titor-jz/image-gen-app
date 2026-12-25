import { afterEach, describe, expect, it, vi } from "vitest";
import * as images from "@/lib/client/images";
import { ApiError, getErrorMessage } from "@/lib/core/errors";
import {
  buildNodeHeaders,
  createEngine,
  deriveResultsMeta,
  parseNdjsonStream,
  requestKey,
  type GenerateRequest,
  type NdjsonFrame,
} from "@/lib/client/engine";
import { hydrateStores, resetStoresForTests, useConfigStore, type ClientResult } from "@/lib/client/state";
import { readAsyncCapability, readSizeCapabilities, rememberAsyncCapability } from "@/lib/client/capabilities";
import { capabilityKey } from "@/lib/client/storage";
import { perfLatencyBudget, reportPerf } from "../helpers/perf-report";
import type { HistoryRecordV5, InFlightTask } from "@/lib/client/db";
import {
  NOW,
  NODE_A,
  NODE_B,
  PROFILE_A,
  PROFILE_B,
  PNG_SIGNATURE,
  PNG_BASE64,
  FakeLockManager,
  engineHarness,
  makeRef,
  makeRequest,
  json,
  ndjsonResponse,
  streamResponse,
  resultFrame,
  heartbeatFrame,
  controlledStream,
  closeHarness,
  flushMicrotasks,
  waitFor,
  type EngineHarness,
} from "../helpers/engine";

const harnesses: EngineHarness[] = [];

async function startHarness(opts?: Parameters<typeof engineHarness>[0]): Promise<EngineHarness> {
  const h = await engineHarness(opts);
  harnesses.push(h);
  return h;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) closeHarness(h);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetStoresForTests();
});

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await flushMicrotasks(4);
}

async function eventually<T>(fn: () => Promise<T | null | undefined | false>, attempts = 80): Promise<T> {
  for (let i = 0; i < attempts; i += 1) {
    const value = await fn();
    if (value) return value;
    await settle();
  }
  throw new Error("eventually timed out");
}

function getTask(h: EngineHarness, id: string) {
  return h.engine.getState().tasks.find((task) => task.id === id);
}

function asForm(call: { body: BodyInit | null | undefined }): FormData {
  return call.body as FormData;
}

function metaOf(form: FormData): Record<string, unknown> {
  return JSON.parse(String(form.get("meta"))) as Record<string, unknown>;
}

describe("requestKey — canonical identity", () => {
  it("[ENG-07] requestKey is stable and differs for every user-visible parameter", async () => {
    const primary = makeRequest({
      modelB: "gpt-image-2-b",
      compareMode: true,
      primaryRefLabel: 1,
      references: [makeRef(1, "1".repeat(64)), makeRef(2, "2".repeat(64))],
    });
    const base = await requestKey(primary);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await requestKey({ ...primary, prompt: `  ${primary.prompt}  ` })).toBe(base);
    const variants: GenerateRequest[] = [
      { ...primary, mode: "banana" },
      { ...primary, prompt: "另一只猫" },
      { ...primary, model: "gpt-image-3" },
      { ...primary, modelB: "other-model" },
      { ...primary, node: { ...NODE_A, id: "node-z" } },
      { ...primary, node: { ...NODE_A, baseUrl: "https://a2.example/v1" } },
      { ...primary, node: { ...NODE_A, proxyUrl: "http://proxy-b.example:7890" } },
      { ...primary, nodeB: NODE_B },
      { ...primary, nodeB: { ...NODE_B, baseUrl: "https://b2.example/v1" } },
      { ...primary, nodeB: { ...NODE_B, proxyUrl: "http://proxy-b.example:7890" } },
      { ...primary, size: "16:9" },
      { ...primary, quality: "2k" },
      { ...primary, n: 2 },
      { ...primary, outputFormat: "svg" },
      { ...primary, compareMode: false },
      { ...primary, refQuality: "hd" },
      { ...primary, banana: { ...primary.banana, transparent: true } },
      { ...primary, banana: { ...primary.banana, svgLayer: true } },
      { ...primary, banana: { ...primary.banana, brandColor: "#ff0000" } },
      { ...primary, banana: { ...primary.banana, brandFont: "思源黑体" } },
      { ...primary, references: [...primary.references].reverse() },
      { ...primary, references: [{ ...primary.references[0], label: 9 }, primary.references[1]] },
      { ...primary, references: [{ ...primary.references[0], sha256: "f".repeat(64) }, primary.references[1]] },
      { ...primary, primaryRefLabel: null },
    ];
    for (const variant of variants) {
      expect(await requestKey(variant)).not.toBe(base);
    }
    expect(await requestKey(primary, { sourceResultId: "result-1" })).not.toBe(base);
    expect(await requestKey(primary, { instruction: "放大一点" })).not.toBe(base);
    expect(await requestKey(primary, { instruction: " 放大一点 " })).toBe(await requestKey(primary, { instruction: "放大一点" }));
    expect(await requestKey(primary, { maskSha256: "a".repeat(64) })).not.toBe(base);
    const contentHash = vi.spyOn(images, "contentHash");
    const sha256Hex = vi.spyOn(images, "sha256Hex");
    await requestKey(primary);
    expect(contentHash).not.toHaveBeenCalled();
    expect(sha256Hex).not.toHaveBeenCalled();
  });

  it("[DATA-11] requestKey falls back to deterministic JS SHA-256 without crypto.subtle", async () => {
    const req = makeRequest({ references: [makeRef(1, "e".repeat(64))] });
    const expected = await requestKey(req);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    vi.stubGlobal("crypto", {});
    const fallback = await requestKey(req);
    expect(fallback).toBe(expected);
    vi.stubGlobal("crypto", { subtle: { digest: () => Promise.reject(new Error("insecure context")) } });
    expect(await requestKey(req)).toBe(expected);
  });
});

describe("buildNodeHeaders", () => {
  it("[ENG-08] uses exactly the matching profile and never falls back to the active node", async () => {
    await startHarness();
    expect(useConfigStore.getState().activeId).toBe("node-b");
    const headers = buildNodeHeaders(NODE_A);
    expect(headers["x-api-key"]).toBe("sk-a-secret");
    expect(headers["x-base-url"]).toBe("https://a.example/v1");
    expect(headers["x-proxy-url"]).toBe("http://proxy-a.example:7890");
    expect(headers["authorization"]).toBeUndefined();
    const missing = (() => {
      try { buildNodeHeaders({ ...NODE_A, id: "unknown-node" }); return null; } catch (error) { return error; }
    })();
    expect(missing).toBeInstanceOf(ApiError);
    expect((missing as ApiError).code).toBe("AUTH_MISSING_KEY");
    const wrongBase = (() => {
      try { buildNodeHeaders({ ...NODE_A, baseUrl: "https://other.example/v1" }); return null; } catch (error) { return error; }
    })();
    expect((wrongBase as ApiError).code).toBe("AUTH_MISSING_KEY");
    useConfigStore.setState({ profiles: [{ ...PROFILE_A, apiKey: "   " }, PROFILE_B] });
    const emptyKey = (() => {
      try { buildNodeHeaders(NODE_A); return null; } catch (error) { return error; }
    })();
    expect((emptyKey as ApiError).code).toBe("AUTH_MISSING_KEY");
    useConfigStore.setState({ profiles: [{ ...PROFILE_A, baseUrl: "https://a.example/v1/" }, PROFILE_B] });
    expect(buildNodeHeaders(NODE_A)["x-api-key"]).toBe("sk-a-secret");
  });
});

describe("parseNdjsonStream", () => {
  it("[ENG-09] survives every chunk boundary, CRLF, blank lines and a missing trailing newline", async () => {
    const text =
      JSON.stringify(heartbeatFrame()) +
      "\n\n" +
      JSON.stringify({ type: "heartbeat" }) +
      "\r\n" +
      JSON.stringify({ type: "result", images: [{ b64_json: PNG_BASE64, mime: "image/png" }], request_id: "rq-中文" }) +
      "\n" +
      JSON.stringify({ type: "error", status: 400, error: { code: "TASK_FAILED", message: "m", status: 400 } });
    const encoder = new TextEncoder();
    const bytes = encoder.encode(text);
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const body = streamResponse([bytes.slice(0, cut), bytes.slice(cut)]).body as ReadableStream<Uint8Array>;
      const frames: NdjsonFrame[] = [];
      await parseNdjsonStream(body, (frame) => { frames.push(frame); });
      expect(frames).toHaveLength(4);
      expect(frames[2]).toMatchObject({ type: "result", request_id: "rq-中文" });
    }
  });

  it("[ENG-09] rejects malformed lines and exposes single JSON objects through onRawJson", async () => {
    await expect(
      parseNdjsonStream(streamResponse(["{\"type\":\"heartbeat\"}\n{oops\n"]).body as ReadableStream<Uint8Array>, () => {})
    ).rejects.toMatchObject({ code: "GEN_UPSTREAM_BAD_RESPONSE" });
    const values: NdjsonFrame[] = [];
    let rawCalls = 0;
    await parseNdjsonStream(
      streamResponse([JSON.stringify({ task_id: "t-raw" })]).body as ReadableStream<Uint8Array>,
      (frame) => { values.push(frame); },
      { onRawJson: () => { rawCalls += 1; return true; } }
    );
    expect(rawCalls).toBe(1);
    expect(values).toHaveLength(0);
    await parseNdjsonStream(
      streamResponse([JSON.stringify(heartbeatFrame())]).body as ReadableStream<Uint8Array>,
      (frame) => { values.push(frame); },
      { onRawJson: () => false }
    );
    expect(values).toEqual([{ type: "heartbeat" }]);
  });
});

describe("deriveResultsMeta", () => {
  it("[ENG-26] normalizes MIME and tolerates image dimension measurement failures", async () => {
    const blob = new Blob([PNG_SIGNATURE], { type: "image/png; charset=binary" });
    const meta = await deriveResultsMeta(blob, { imageId: "img-1", thumbId: "img-1-thumb" }, {
      id: "img-1",
      mime: "image/png",
      prompt: "p",
      model: "m",
      size: "1:1",
      createdAt: 1,
    });
    expect(meta.imageId).toBe("img-1");
    expect(meta.thumbId).toBe("img-1-thumb");
    expect(meta.mime).toBe("image/png");
  });
});

describe("generate — multipart, compare, banana and sync NDJSON", () => {
  it("[P-06][ENG-26] sends exact multipart meta and ordered image files, then completes from a sync NDJSON stream", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([heartbeatFrame(), resultFrame("rq-sync")]));
    const refs = [makeRef(3, "a".repeat(64)), makeRef(1, "b".repeat(64)), makeRef(2, "c".repeat(64)), makeRef(4, "d".repeat(64))];
    const req = makeRequest({ prompt: "  画猫  ", references: refs, primaryRefLabel: 1 });
    const before = h.now();
    await h.engine.generate(req);
    const state = h.engine.getState();
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0].status).toBe("success");
    expect(state.tasks[0].progress).toBe(1);
    expect(state.tasks[0].error).toBeUndefined();
    expect(state.loading).toBe(0);
    const call = h.http.calls.find((item) => item.path === "/api/generate");
    expect(call).toBeDefined();
    const form = asForm(call as { body: BodyInit | null | undefined });
    expect(JSON.parse(String(form.get("meta")))).toEqual({
      mode: "standard",
      prompt: "画猫",
      model: "gpt-image-2",
      size: "1:1",
      quality: "1k",
      outputFormat: "static",
      refLabels: [3, 1, 2, 4],
      primaryRef: 1,
      asyncMode: "auto",
    });
    const files = form.getAll("image") as File[];
    expect(files.map((file) => file.name)).toEqual(["image_3.png", "image_1.png", "image_2.png", "image_4.png"]);
    expect(files[0].size).toBe(refs[0].blob.size);
    expect(call?.headers.get("content-type")).toBeNull();
    expect(call?.headers.get("x-api-key")).toBe("sk-a-secret");
    expect(call?.headers.get("x-base-url")).toBe("https://a.example/v1");
    expect(call?.headers.get("x-proxy-url")).toBe("http://proxy-a.example:7890");
    expect(h.http.count("GET", "/api/task/any")).toBe(0);
    const result = state.results[0];
    expect(result).toBeDefined();
    expect(result.prompt).toBe("画猫");
    expect(result.mime).toBe("image/png");
    expect(result.model).toBe("gpt-image-2");
    expect(result.nodeName).toBe("节点 A");
    expect(result.nodeId).toBe("node-a");
    expect(result.requestId).toBe("rq-sync");
    expect(result.size).toBe("1:1");
    expect(result.startedAtSec).toBe(Math.floor(before / 1000));
    expect(result.blob.type).toBe("image/png");
    expect(result.blob.size).toBe(PNG_SIGNATURE.length);
    expect((state.tasks[0].result as unknown as ClientResult).imageId).toBe(result.imageId);
    const record = await eventually(async () => h.db.getHistoryRecord(state.tasks[0].batchId));
    expect(record.params).toMatchObject({
      prompt: "画猫",
      model: "gpt-image-2",
      size: "1:1",
      quality: "1k",
      n: 1,
      compareMode: false,
      outputFormat: "static",
      refQuality: "auto",
      mode: "standard",
    });
    expect(record.referenceCount).toBe(4);
    expect(record.results).toHaveLength(1);
    expect(record.results[0].imageId).toBe(result.imageId);
    expect(record.results[0].requestId).toBe("rq-sync");
    expect("blob" in record.results[0]).toBe(false);
    expect(await h.db.getImageBlob(result.imageId)).not.toBeNull();
    await eventually(async () => (await h.db.listActiveInFlight(undefined, h.now())).length === 0 || null);
  });

  it("[ENG-08] compare builds two safe tasks (modelB fallback and nodeB) and banana meta is exact", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ compareMode: true, model: "gpt-image-2.6-flare", modelB: "  gpt-image-2.7  ", node: NODE_A, nodeB: NODE_B, n: 4 }));
    let state = h.engine.getState();
    expect(state.tasks).toHaveLength(2);
    const byslot = [...state.tasks].sort((a, b) => a.slot - b.slot);
    expect(byslot[0].model).toBe("gpt-image-2.6-flare");
    expect(byslot[0].node?.id).toBe("node-a");
    expect(byslot[1].model).toBe("gpt-image-2.7");
    expect(byslot[1].node?.id).toBe("node-b");
    expect(byslot.every((task) => task.compareGroup === "compare")).toBe(true);
    const posts = h.http.calls.filter((item) => item.method === "POST");
    expect(posts).toHaveLength(2);
    const aPost = posts.find((item) => item.headers.get("x-api-key") === "sk-a-secret");
    const bPost = posts.find((item) => item.headers.get("x-api-key") === "sk-b-secret");
    expect(metaOf(asForm(aPost!)).model).toBe("gpt-image-2.6-flare");
    expect(metaOf(asForm(bPost!)).model).toBe("gpt-image-2.7");
    expect(bPost?.headers.get("x-base-url")).toBe("https://b.example/v1");

    await h.engine.generate(makeRequest({ compareMode: true, model: "gpt-image-2.6-flare", modelB: "   ", node: NODE_A, nodeB: NODE_B, n: 1 }));
    state = h.engine.getState();
    const emptyModelB = state.tasks.slice(-2);
    expect(emptyModelB.map((task) => task.model)).toEqual(["gpt-image-2.6-flare", "gpt-image-2.6-flare"]);
    expect(emptyModelB[1].node?.id).toBe("node-b");
    expect(emptyModelB[1].compareGroup).toBe("compare");

    await h.engine.generate(makeRequest({ compareMode: true, model: "gpt-image-2.6-flare", modelB: "gpt-image-2.6-flare", node: NODE_A, n: 2 }));
    const sameModel = h.engine.getState().tasks.slice(-2);
    expect(sameModel).toHaveLength(2);
    expect(sameModel.every((task) => task.compareGroup === undefined)).toBe(true);

    await h.engine.generate(makeRequest({
      mode: "banana",
      model: "nano-banana-3",
      n: 4,
      compareMode: true,
      outputFormat: "static",
      references: [makeRef(1, "a".repeat(64))],
      primaryRefLabel: null,
      banana: { transparent: true, svgLayer: true, brandColor: "#123456", brandFont: "Noto Sans" },
    }));
    state = h.engine.getState();
    const bananaTask = state.tasks[state.tasks.length - 1];
    expect(bananaTask.model).toBe("nano-banana-3");
    expect(state.tasks.filter((task) => task.batchId === bananaTask.batchId)).toHaveLength(1);
    const bananaCall = h.http.calls[h.http.calls.length - 1];
    expect(metaOf(asForm(bananaCall))).toEqual({
      mode: "banana",
      prompt: "画一只猫",
      model: "nano-banana-3",
      size: "1:1",
      quality: "1k",
      outputFormat: "static",
      refLabels: [1],
      primaryRef: null,
      asyncMode: "auto",
      banana: { transparent: true, svgLayer: true, brandColor: "#123456", brandFont: "Noto Sans" },
    });
    const finalRecord = await eventually(async () => h.db.getHistoryRecord(bananaTask.batchId));
    expect(finalRecord.params).toMatchObject({ mode: "banana", banana: { transparent: true, svgLayer: true, brandColor: "#123456", brandFont: "Noto Sans" } });
  });

  it("[ENG-26] a sync error frame maps its code and details; unknown codes fall back to GEN_UPSTREAM_FAILED", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([
      { type: "error", status: 400, error: { code: "TASK_FAILED", message: "上游说", details: "明确细节", status: 400 } },
    ]));
    await h.engine.generate(makeRequest());
    const task = h.engine.getState().tasks[0];
    expect(task.status).toBe("failed");
    expect(task.error).toBe(getErrorMessage("TASK_FAILED", "明确细节"));
    expect(h.engine.getState().errorCode).toBe("TASK_FAILED");
    expect(h.engine.getState().error).toBe(getErrorMessage("TASK_FAILED", "明确细节"));
    await eventually(async () => (await h.db.listActiveInFlight(undefined, h.now())).length === 0 || null);

    const h2 = await startHarness();
    h2.http.on("POST", "/api/generate", () => ndjsonResponse([
      { type: "error", status: 502, error: { code: "NOT_A_REAL_CODE", details: "怪", status: 502 } },
    ]));
    await h2.engine.generate(makeRequest());
    expect(h2.engine.getState().tasks[0].status).toBe("failed");
    expect(h2.engine.getState().errorCode).toBe("GEN_UPSTREAM_FAILED");
  });

  it("[ENG-26] maps HTTP error envelopes, bad JSON bodies, missing task ids and empty results to stable codes", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ error: { code: "AUTH_INVALID_KEY", message: "bad", details: "key revoked", status: 401 } }, 401));
    await h.engine.generate(makeRequest());
    expect(h.engine.getState().tasks[0].status).toBe("failed");
    expect(h.engine.getState().errorCode).toBe("AUTH_INVALID_KEY");
    expect(h.engine.getState().error).toBe(getErrorMessage("AUTH_INVALID_KEY", "key revoked"));

    h.http.on("POST", "/api/generate", () => new Response("not json", { status: 500, headers: { "content-type": "text/plain" } }));
    await h.engine.generate(makeRequest({ prompt: "另一个提示词" }));
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_FAILED");

    h.http.on("POST", "/api/generate", () => json({ nope: true }));
    await h.engine.generate(makeRequest({ prompt: "第三个提示词" }));
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_NO_TASK_ID");

    h.http.on("POST", "/api/generate", () => ndjsonResponse([{ type: "result", images: [] }]));
    await h.engine.generate(makeRequest({ prompt: "第四个提示词" }));
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");

    h.http.on("POST", "/api/generate", () => streamResponse(["not-json\n"]));
    await h.engine.generate(makeRequest({ prompt: "第五个提示词" }));
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
  });

  it("[ENG-26] stream read errors, fetch rejections and missing node credentials fail the task without throwing", async () => {
    const h = await startHarness();
    const stream = controlledStream();
    h.http.on("POST", "/api/generate", () => stream.response);
    const generating = h.engine.generate(makeRequest());
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    stream.push(JSON.stringify(heartbeatFrame()) + "\n");
    await settle();
    stream.error(new Error("socket closed"));
    await generating;
    expect(h.engine.getState().tasks[0].status).toBe("failed");
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_NETWORK");

    const h2 = await startHarness();
    h2.http.on("POST", "/api/generate", () => Promise.reject(new Error("offline")));
    await h2.engine.generate(makeRequest());
    expect(h2.engine.getState().tasks[0].status).toBe("failed");
    expect(h2.engine.getState().errorCode).toBe("GEN_UPSTREAM_NETWORK");

    const h3 = await startHarness({ profiles: [PROFILE_B] });
    await h3.engine.generate(makeRequest());
    expect(h3.http.calls).toHaveLength(0);
    expect(h3.engine.getState().tasks[0].status).toBe("failed");
    expect(h3.engine.getState().errorCode).toBe("AUTH_MISSING_KEY");
    expect(h3.engine.getState().error).toBe(getErrorMessage("AUTH_MISSING_KEY"));
    await eventually(async () => (await h3.db.listActiveInFlight(undefined, h3.now())).length === 0 || null);
  });

  it("[ENG-03] validation failures and claim/hash exceptions resolve, report and never fetch", async () => {
    const h = await startHarness();
    const claim = vi.spyOn(h.db, "claimInFlight");
    await expect(h.engine.generate(makeRequest({ prompt: "   " }))).resolves.toBeUndefined();
    expect(h.engine.getState().tasks).toHaveLength(0);
    expect(h.engine.getState().errorCode).toBe("REQ_MISSING_PROMPT");
    expect(h.engine.getState().error).toBe(getErrorMessage("REQ_MISSING_PROMPT"));
    expect(claim).not.toHaveBeenCalled();
    expect(h.http.calls).toHaveLength(0);
    expect(h.reportError).toHaveBeenCalled();

    claim.mockRejectedValueOnce(new Error("indexeddb down"));
    await expect(h.engine.generate(makeRequest({ prompt: "重试" }))).resolves.toBeUndefined();
    expect(h.engine.getState().errorCode).toBe("UNKNOWN");
    expect(h.http.calls).toHaveLength(0);
    expect(h.reportError).toHaveBeenCalledWith(expect.any(Error), "generate");

    claim.mockRestore();
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const badKey = makeRequest({ prompt: "大数", banana: { transparent: false, svgLayer: false, brandColor: cyclic as unknown as string } });
    await expect(h.engine.generate(badKey)).resolves.toBeUndefined();
    expect(h.engine.getState().errorCode).toBe("UNKNOWN");
    expect(h.engine.getState().tasks).toHaveLength(0);
    expect(h.http.calls).toHaveLength(0);

    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ prompt: "正常" }));
    expect(h.engine.getState().errorCode).toBeUndefined();
    expect(h.engine.getState().error).toBeUndefined();
  });

  it("[ENG-03] a busy claim reports CLIENT_INFLIGHT without creating tasks or a second fetch", async () => {
    const h = await startHarness();
    let release: (() => void) | null = null;
    h.http.on("POST", "/api/generate", () => new Promise<Response>((resolve) => {
      release = () => resolve(ndjsonResponse([resultFrame()]));
    }));
    const req = makeRequest();
    const first = h.engine.generate(req);
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    await h.engine.generate(req);
    expect(h.engine.getState().errorCode).toBe("CLIENT_INFLIGHT");
    expect(h.engine.getState().tasks).toHaveLength(1);
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    const busy = h.reportError.mock.calls.find((call) => call[1] === "generate")?.[0] as ApiError;
    expect(busy.code).toBe("CLIENT_INFLIGHT");
    expect(busy.details).toMatch(/秒前已发起相同任务/);
    expect(getErrorMessage("CLIENT_INFLIGHT", busy.details)).toContain("已有相同请求在进行中");
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: getErrorMessage("CLIENT_INFLIGHT"), description: busy.details, variant: "warning" }));
    expect(release).not.toBeNull();
    (release as unknown as () => void)();
    await first;
  });
});

describe("async polling — task ids, progress, timeouts", () => {
  it("[ENG-10] polls with backoff, updates task ids, downloads only via task content and records history", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-async", request_id: "rq-initial" }));
    let polls = 0;
    h.http.on("GET", "/api/task/t-async", () => {
      polls += 1;
      if (polls <= 2) return json({ task_id: "t-async", status: "PENDING" });
      return json({ task_id: "t-async", status: "SUCCESS", request_id: "rq-poll" });
    });
    h.http.on("GET", "/api/task/t-async/content", () => new Response(PNG_SIGNATURE, { status: 200, headers: { "content-type": "image/png" } }));
    const progress: number[] = [];
    h.engine.subscribe(() => {
      const t = h.engine.getState().tasks.find((item) => item.taskId === "t-async");
      if (t) progress.push(t.progress);
    });
    await h.engine.generate(makeRequest());
    let state = h.engine.getState();
    let task = state.tasks[0];
    expect(task.status).toBe("polling");
    expect(task.taskId).toBe("t-async");
    expect(task.requestId).toBe("rq-initial");
    expect(state.loading).toBe(1);
    const active = await h.db.listActiveInFlight(90_000, h.now());
    expect(active).toHaveLength(1);
    expect(active[0].tasks[0]).toMatchObject({ taskId: "t-async", requestId: "rq-initial", createdAt: task.createdAt });
    expect(active[0].tasks[0].createdAt).toBe(task.createdAt);
    await h.advance(1500);
    await settle();
    expect(polls).toBe(1);
    task = getTask(h, task.id) as typeof task;
    expect(task.progress).toBe(0.05);
    await h.advance(2250);
    await settle();
    expect(polls).toBe(2);
    task = getTask(h, task.id) as typeof task;
    expect(task.progress).toBe(0.1);
    await h.advance(3375);
    await eventually(async () => (getTask(h, task.id)?.status === "success" ? true : null));
    state = h.engine.getState();
    task = getTask(h, task.id) as typeof task;
    expect(task.status).toBe("success");
    expect(task.progress).toBe(1);
    expect(state.loading).toBe(0);
    expect(polls).toBe(3);
    expect(h.http.count("GET", "/api/task/t-async/content")).toBe(1);
    expect(h.http.calls.some((call) => call.url.includes("image_url") || call.url.includes("view_url"))).toBe(false);
    for (const call of h.http.calls) {
      expect(call.path.startsWith("/api/")).toBe(true);
      expect(call.headers.get("x-api-key")).toBe("sk-a-secret");
    }
    expect(state.results).toHaveLength(1);
    expect(state.results[0].requestId).toBe("rq-poll");
    expect(state.results[0].startedAtSec).toBe(Math.floor(task.createdAt / 1000));
    expect(state.results[0].prompt).toBe("画一只猫");
    for (let i = 1; i < progress.length; i += 1) expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
    expect(progress[progress.length - 1]).toBe(1);
    await h.advance(60000);
    await settle();
    expect(polls).toBe(3);
    const record = await eventually(async () => h.db.getHistoryRecord(task.batchId));
    expect(record.params.prompt).toBe("画一只猫");
    expect(record.results).toHaveLength(1);
    expect(record.results[0].imageId).toBe(state.results[0].imageId);
    await eventually(async () => (await h.db.listActiveInFlight(undefined, h.now())).length === 0 || null);
  });

  it("[ENG-01] a stalled poll request times out after 20s, backs off and retries while the claim stays held", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-slow" }));
    let calls = 0;
    const never = new Promise<Response>(() => {});
    h.http.on("GET", "/api/task/t-slow", () => {
      calls += 1;
      if (calls === 1) return never;
      return json({ task_id: "t-slow", status: "PENDING" });
    });
    await h.engine.generate(makeRequest());
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(1500);
    await settle();
    expect(calls).toBe(1);
    await h.advance(19999);
    await settle();
    expect(calls).toBe(1);
    expect(getTask(h, taskId)?.status).toBe("polling");
    await h.advance(1);
    await settle();
    expect(getTask(h, taskId)?.status).toBe("polling");
    await h.advance(2249);
    await settle();
    expect(calls).toBe(1);
    await h.advance(1);
    await settle();
    expect(calls).toBe(2);
    expect(getTask(h, taskId)?.status).toBe("polling");
    expect(getTask(h, taskId)?.progress).toBe(0.05);
    expect(await h.db.listActiveInFlight(undefined, h.now())).toHaveLength(1);
    expect(h.engine.getState().errorCode).toBeUndefined();
  });

  it("[ENG-01] a poll TASK_TIMEOUT keeps the task resumable and does not release the claim", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-poll-timeout" }));
    let polls = 0;
    h.http.on("GET", "/api/task/t-poll-timeout", () => {
      polls += 1;
      if (polls === 1) {
        return json({ error: { code: "TASK_TIMEOUT", message: "上游请求超时", status: 504 } }, 504);
      }
      return json({ task_id: "t-poll-timeout", status: "PENDING" });
    });
    await h.engine.generate(makeRequest());
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(1500);
    await settle();
    await eventually(async () => (getTask(h, taskId)?.status === "timeout" ? true : null));
    expect(getTask(h, taskId)?.taskId).toBe("t-poll-timeout");
    expect(h.engine.getState().errorCode).toBeUndefined();
    expect(await h.db.listActiveInFlight(undefined, h.now())).toHaveLength(1);

    await h.engine.resumeTask(taskId);
    expect(getTask(h, taskId)?.status).toBe("polling");
    await h.advance(1500);
    await settle();
    await eventually(async () => (polls === 2 ? true : null));
    expect(getTask(h, taskId)?.status).toBe("polling");
  });

  it("[ENG-01] terminal task rows fade after 1.5s, while timeout rows stay for resume", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest());
    expect(h.engine.getState().tasks[0].status).toBe("success");
    await h.advance(1499);
    expect(h.engine.getState().tasks).toHaveLength(1);
    await h.advance(1);
    expect(h.engine.getState().tasks).toHaveLength(0);
    expect(h.engine.getState().results).toHaveLength(1);

    const t = await startHarness();
    t.http.on("POST", "/api/generate", () => json({ task_id: "t-fade-timeout" }));
    t.http.on("GET", "/api/task/t-fade-timeout", () => json({ task_id: "t-fade-timeout", status: "PENDING" }));
    await t.engine.generate(makeRequest({ prompt: "超时保留" }));
    const timeoutId = t.engine.getState().tasks[0].id;
    await t.advance(300000);
    await settle();
    await eventually(async () => (getTask(t, timeoutId)?.status === "timeout" ? true : null));
    await t.advance(1500);
    expect(getTask(t, timeoutId)?.status).toBe("timeout");
    t.engine.dismissTask(timeoutId);
  });
});

describe("timeout, resume and recovery", () => {
  it("[ENG-01][ENG-21] total wait becomes timeout without releasing; concurrent recover() takes one lock and never re-POSTs", async () => {
    const locks = new FakeLockManager();
    const h = await startHarness({ locks });
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-wait" }));
    let polls = 0;
    h.http.on("GET", "/api/task/t-wait", () => { polls += 1; return json({ task_id: "t-wait", status: "PENDING" }); });
    await h.engine.generate(makeRequest());
    const taskId = h.engine.getState().tasks[0].id;
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    await h.advance(300000);
    await settle();
    await eventually(async () => (getTask(h, taskId)?.status === "timeout" ? true : null));
    expect(h.engine.getState().tasks[0].status).toBe("timeout");
    expect(await h.db.listActiveInFlight(300000, h.now())).toHaveLength(1);
    expect(h.http.count("GET", "/api/task/t-wait")).toBe(polls);
    const resumed = await Promise.all([h.engine.recover(), h.engine.recover()]);
    expect(resumed).toEqual([1, 1]);
    expect(locks.requests).toBe(1);
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    expect(getTask(h, taskId)?.status).toBe("polling");
    const before = h.http.count("GET", "/api/task/t-wait");
    await h.advance(1500);
    await settle();
    expect(h.http.count("GET", "/api/task/t-wait")).toBe(before + 1);
    expect(h.http.count("POST", "/api/generate")).toBe(1);
  });

  it("[ENG-02] concurrent resumeTask calls share one poll loop and cancel finally stops it", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-resume" }));
    h.http.on("GET", "/api/task/t-resume", () => json({ task_id: "t-resume", status: "PENDING" }));
    await h.engine.generate(makeRequest());
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(300000);
    await settle();
    await eventually(async () => (getTask(h, taskId)?.status === "timeout" ? true : null));
    const before = h.http.count("GET", "/api/task/t-resume");
    await Promise.all([h.engine.resumeTask(taskId), h.engine.resumeTask(taskId), h.engine.resumeTask(taskId)]);
    expect(getTask(h, taskId)?.status).toBe("polling");
    await h.advance(1500);
    await settle();
    expect(h.http.count("GET", "/api/task/t-resume")).toBe(before + 1);
    h.engine.cancelTask(taskId);
    expect(getTask(h, taskId)?.status).toBe("cancelled");
    expect(getTask(h, taskId)?.error).toBe(getErrorMessage("CLIENT_CANCELLED"));
    const stopped = h.http.count("GET", "/api/task/t-resume");
    await h.advance(60000);
    await settle();
    expect(h.http.count("GET", "/api/task/t-resume")).toBe(stopped);
  });

  it("[ENG-02] cancelling one compare task leaves the other polling and all-terminal releases the lease", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", (call) => json({ task_id: metaOf(asForm(call)).model === "gpt-image-2.6-flare" ? "t-a" : "t-b" }));
    h.http.on("GET", "/api/task/t-a", () => json({ task_id: "t-a", status: "PENDING" }));
    h.http.on("GET", "/api/task/t-b", () => json({ task_id: "t-b", status: "PENDING" }));
    await h.engine.generate(makeRequest({ compareMode: true, model: "gpt-image-2.6-flare", modelB: "gpt-image-2.7", node: NODE_A, nodeB: NODE_B }));
    const taskA = h.engine.getState().tasks.find((task) => task.taskId === "t-a");
    const taskB = h.engine.getState().tasks.find((task) => task.taskId === "t-b");
    expect(taskA).toBeDefined();
    expect(taskB).toBeDefined();
    await h.advance(1500);
    await settle();
    expect(h.http.count("GET", "/api/task/t-a")).toBe(1);
    expect(h.http.count("GET", "/api/task/t-b")).toBe(1);
    h.engine.cancelTask(taskA!.id);
    expect(getTask(h, taskA!.id)?.status).toBe("cancelled");
    expect(getTask(h, taskB!.id)?.status).toBe("polling");
    await settle();
    expect(await h.db.listActiveInFlight(undefined, h.now())).toHaveLength(1);
    const stopped = h.http.count("GET", "/api/task/t-a");
    await h.advance(30000);
    await settle();
    expect(h.http.count("GET", "/api/task/t-a")).toBe(stopped);
    expect(getTask(h, taskB!.id)?.status).toBe("polling");
    h.engine.cancelTask(taskB!.id);
    await eventually(async () => (await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null);
    const terminal = getTask(h, taskA!.id);
    h.engine.cancelTask(taskA!.id);
    expect(getTask(h, taskA!.id)).toBe(terminal);
  });

  it("[ENG-21] dismissTask removes a timed-out task from state and releases its claim", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-dismiss" }));
    h.http.on("GET", "/api/task/t-dismiss", () => json({ task_id: "t-dismiss", status: "PENDING" }));
    await h.engine.generate(makeRequest());
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(300000);
    await settle();
    await eventually(async () => (getTask(h, taskId)?.status === "timeout" ? true : null));
    expect(await h.db.listActiveInFlight(undefined, h.now())).toHaveLength(1);
    h.engine.dismissTask(taskId);
    expect(h.engine.getState().tasks).toHaveLength(0);
    expect(h.engine.getState().results).toHaveLength(0);
    await eventually(async () => (await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null);
    await h.engine.resumeTask(taskId);
    expect(h.engine.getState().tasks).toHaveLength(0);
  });

  it("[ENG-21][ENG-26] a fresh engine recovers a persisted task, polls to success, merges existing history and releases", async () => {
    const h1 = await startHarness();
    h1.http.on("POST", "/api/generate", () => json({ task_id: "t-persist", request_id: "rq-pre" }));
    h1.http.on("GET", "/api/task/t-persist", () => json({ task_id: "t-persist", status: "PENDING" }));
    await h1.engine.generate(makeRequest({ prompt: "持久恢复" }));
    const original = h1.engine.getState().tasks[0];
    expect(h1.http.count("POST", "/api/generate")).toBe(1);
    h1.engine.dispose();
    const h2 = await startHarness({ db: h1.db });
    const oldRecord = {
      id: original.batchId,
      params: { prompt: "旧记录", model: "gpt-image-2" },
      results: [{ imageId: "old-img", id: "old-res", mime: "image/png", prompt: "旧记录", model: "gpt-image-2", size: "1:1", createdAt: NOW - 1 }],
      createdAt: NOW - 1,
      mode: "standard",
      referenceCount: 0,
    } as unknown as HistoryRecordV5;
    await h2.db.addHistoryBatch(oldRecord, { "old-img": { blob: new Blob([PNG_SIGNATURE], { type: "image/png" }), mime: "image/png" } });
    h2.http.on("GET", "/api/task/t-persist", () => json({ task_id: "t-persist", status: "SUCCESS", request_id: "rq-done" }));
    h2.http.on("GET", "/api/task/t-persist/content", () => new Response(PNG_SIGNATURE, { status: 200, headers: { "content-type": "image/png" } }));
    const resumed = await h2.engine.recover();
    expect(resumed).toBe(1);
    expect(h2.http.count("POST", "/api/generate")).toBe(0);
    let task = h2.engine.getState().tasks[0];
    expect(task.status).toBe("polling");
    expect(task.taskId).toBe("t-persist");
    expect(task.prompt).toBe("持久恢复");
    expect(task.createdAt).toBe(original.createdAt);
    await h2.advance(1500);
    await settle();
    await eventually(async () => (h2.engine.getState().tasks[0].status === "success" ? true : null));
    task = h2.engine.getState().tasks[0];
    expect(h2.engine.getState().results).toHaveLength(1);
    expect(h2.engine.getState().results[0].requestId).toBe("rq-done");
    expect(h2.engine.getState().results[0].startedAtSec).toBe(Math.floor(original.createdAt / 1000));
    const record = await eventually(async () => {
      const current = await h2.db.getHistoryRecord(original.batchId);
      return current && current.results.length === 2 ? current : null;
    });
    expect(record.results).toHaveLength(2);
    expect(record.results.some((item) => item.imageId === "old-img")).toBe(true);
    expect(await h2.db.getImageBlob("old-img")).not.toBeNull();
    expect(record.params).toMatchObject({ prompt: "旧记录", model: "gpt-image-2", size: "1:1", quality: "1k", n: 1, compareMode: false, mode: "standard", outputFormat: "static", refQuality: "auto" });
    await eventually(async () => (await h2.db.listActiveInFlight(undefined, h2.now())).length === 0 ? true : null);
  });

  it("[ENG-21] recovering an orphan snapshot with no taskId fails it with CLIENT_INTERRUPTED and releases the entry without fetching", async () => {
    const h = await startHarness();
    const tasks: InFlightTask[] = [{
      id: "orphan-task", batchId: "hist-orphan", slot: 0, prompt: "孤儿提示", model: "gpt-image-2", size: "1:1", quality: "1k", createdAt: h.now(), node: NODE_A,
    }];
    const claimed = await h.db.claimInFlight({ promptHash: "h-orphan", promptPreview: "孤儿", owner: "owner-orphan", now: h.now(), leaseMs: 90_000, historyId: "hist-orphan", tasks });
    expect(claimed.ok).toBe(true);
    const resumed = await h.engine.recover();
    expect(resumed).toBe(0);
    const task = h.engine.getState().tasks[0];
    expect(task.status).toBe("failed");
    expect(task.error).toBe(getErrorMessage("CLIENT_INTERRUPTED"));
    expect(h.http.calls).toHaveLength(0);
    await eventually(async () => (await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null);
  });

  it("[ENG-13] recover waits for whenHydrated before listing in-flight records or reading credentials", async () => {
    const h = await startHarness({ hydrated: false });
    await h.db.claimInFlight({
      promptHash: "h-hyd", promptPreview: "水合", owner: "owner-hyd", now: h.now(), leaseMs: 90_000, historyId: "hist-hyd",
      tasks: [{ id: "hyd-task", batchId: "hist-hyd", slot: 0, prompt: "水合提示", model: "gpt-image-2", size: "1:1", quality: "1k", createdAt: h.now(), node: NODE_A, taskId: "t-hyd" }],
    });
    const list = vi.spyOn(h.db, "listActiveInFlight");
    h.http.on("GET", "/api/task/t-hyd", () => json({ task_id: "t-hyd", status: "PENDING" }));
    const pending = h.engine.recover();
    await settle();
    expect(list).not.toHaveBeenCalled();
    expect(h.http.calls).toHaveLength(0);
    expect(h.engine.getState().tasks).toHaveLength(0);
    await hydrateStores(h.storage);
    await pending;
    expect(list).toHaveBeenCalled();
    expect(h.engine.getState().tasks[0].status).toBe("polling");
    await h.advance(1500);
    await settle();
    expect(h.http.count("GET", "/api/task/t-hyd")).toBe(1);
  });
});

describe("history failures, state lifecycle, heartbeat and dispose", () => {
  it("[ENG-04] updateInFlight rejection is reported, polling still succeeds, and loading counts submitting then polling then zero", async () => {
    const h = await startHarness();
    let resolvePost: ((res: Response) => void) | null = null;
    h.http.on("POST", "/api/generate", () => new Promise<Response>((resolve) => { resolvePost = resolve; }));
    h.http.on("GET", "/api/task/t-eng04", () => json({ task_id: "t-eng04", status: "SUCCESS", request_id: "rq-eng04" }));
    h.http.on("GET", "/api/task/t-eng04/content", () => new Response(PNG_SIGNATURE, { status: 200, headers: { "content-type": "image/png" } }));
    const generating = h.engine.generate(makeRequest());
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    expect(h.engine.getState().loading).toBe(1);
    expect(h.engine.getState().tasks[0].status).toBe("submitting");
    const update = vi.spyOn(h.db, "updateInFlight").mockRejectedValueOnce(new Error("lease write failed"));
    expect(resolvePost).not.toBeNull();
    (resolvePost as unknown as (res: Response) => void)(json({ task_id: "t-eng04", request_id: "rq-eng04" }));
    await eventually(async () => (h.engine.getState().tasks[0].status === "polling" ? true : null));
    expect(h.engine.getState().loading).toBe(1);
    await eventually(async () => (update.mock.calls.length === 1 ? true : null));
    const report = h.reportError.mock.calls.find((call) => call[1] === "inflight-update");
    expect(report?.[0]).toBeInstanceOf(Error);
    await h.advance(1500);
    await settle();
    await eventually(async () => (h.engine.getState().tasks[0].status === "success" ? true : null));
    await generating;
    expect(h.engine.getState().loading).toBe(0);
    expect(h.engine.getState().results).toHaveLength(1);
    await eventually(async () => (await h.db.listActiveInFlight(undefined, h.now())).length === 0 || null);
  });

  it("history write failure keeps the successful result, reports HISTORY_WRITE_FAILED and still releases the claim", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    vi.spyOn(h.db, "addHistoryBatch").mockRejectedValueOnce(new Error("quota exceeded"));
    await h.engine.generate(makeRequest());
    expect(h.engine.getState().tasks[0].status).toBe("success");
    expect(h.engine.getState().results).toHaveLength(1);
    const report = await eventually(async () => h.reportError.mock.calls.find((call) => call[1] === "history") ?? null);
    expect(report[0]).toBeInstanceOf(ApiError);
    expect((report[0] as ApiError).code).toBe("HISTORY_WRITE_FAILED");
    await eventually(async () => (await h.db.listActiveInFlight(undefined, h.now())).length === 0 || null);
  });

  it("heartbeat only raises elapsed/progress without a terminal state; stream result then succeeds", async () => {
    const h = await startHarness();
    const stream = controlledStream();
    h.http.on("POST", "/api/generate", () => stream.response);
    const generating = h.engine.generate(makeRequest());
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    const taskId = h.engine.getState().tasks[0].id;
    expect(getTask(h, taskId)?.status).toBe("submitting");
    const before = getTask(h, taskId) as NonNullable<ReturnType<typeof getTask>>;
    await h.advance(1000);
    stream.push(JSON.stringify(heartbeatFrame()) + "\n");
    await settle();
    let task = getTask(h, taskId) as NonNullable<ReturnType<typeof getTask>>;
    expect(task.status).toBe("submitting");
    expect(task.progress).toBeCloseTo(before.progress + 0.05);
    expect(task.elapsedSec).toBeGreaterThanOrEqual(1);
    await h.advance(1000);
    stream.push(JSON.stringify(heartbeatFrame()) + "\n");
    await settle();
    task = getTask(h, taskId) as NonNullable<ReturnType<typeof getTask>>;
    expect(task.status).toBe("submitting");
    expect(task.progress).toBeCloseTo(before.progress + 0.1);
    stream.push(JSON.stringify(resultFrame("rq-hb")) + "\n");
    stream.close();
    await settle();
    await generating;
    expect(getTask(h, taskId)?.status).toBe("success");
    expect(h.engine.getState().results[0].requestId).toBe("rq-hb");
  });

  it("subscribe/unsubscribe and replaceResults copy results without touching tasks or the database", async () => {
    const h = await startHarness();
    const before = h.engine.getState();
    expect(before.tasks).toHaveLength(0);
    expect(before.results).toHaveLength(0);
    let notifications = 0;
    const unsubscribe = h.engine.subscribe(() => { notifications += 1; });
    const result = { id: "manual-r", imageId: "manual-i", mime: "image/png", prompt: "p", model: "gpt-image-2", size: "1:1", createdAt: NOW } as unknown as ClientResult;
    const incoming: ClientResult[] = [result];
    h.engine.replaceResults(incoming);
    const after = h.engine.getState();
    expect(after).not.toBe(before);
    expect(notifications).toBe(1);
    expect(after.results).toEqual([result]);
    expect(after.results).not.toBe(incoming);
    expect(after.tasks).toBe(before.tasks);
    expect(before.results).toHaveLength(0);
    incoming.push(result);
    expect(after.results).toHaveLength(1);
    expect(h.engine.getState()).toBe(after);
    expect(await h.db.listActiveInFlight(undefined, h.now())).toHaveLength(0);
    unsubscribe();
    h.engine.replaceResults([]);
    expect(notifications).toBe(1);
    expect(h.engine.getState().results).toHaveLength(0);
  });

  it("heartbeat renews the lease at 30s; dispose aborts an in-flight poll, clears timers and never releases the claim", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-dispose" }));
    h.http.on("GET", "/api/task/t-dispose", () => new Promise<Response>(() => {}));
    await h.engine.generate(makeRequest());
    const renew = vi.spyOn(h.db, "renewLease");
    await h.advance(30000);
    await settle();
    expect(renew.mock.calls.length).toBeGreaterThan(0);
    const getCalls = h.http.calls.filter((call) => call.method === "GET");
    expect(getCalls.length).toBeGreaterThan(0);
    const active = getCalls[getCalls.length - 1];
    expect(active.signal?.aborted).toBe(false);
    h.engine.dispose();
    expect(active.signal?.aborted).toBe(true);
    const callsAtDispose = h.http.calls.length;
    renew.mockClear();
    await h.advance(60000);
    await settle();
    expect(h.http.calls.length).toBe(callsAtDispose);
    expect(renew).not.toHaveBeenCalled();
    expect(h.engine.getState().tasks[0].status).toBe("polling");
    expect(await h.db.listActiveInFlight(undefined, h.now())).toHaveLength(1);
    h.engine.dispose();
  });
});

describe("68a5336 + T23 regressions: recovery, deadlines, ordering and subscriptions", () => {
  it("[ENG-01] locked recovery is skipped and a second engine reuses the module-level single-flight", async () => {
    const locks = new FakeLockManager();
    const h1 = await startHarness({ locks });
    h1.http.on("POST", "/api/generate", () => json({ task_id: "t-lock" }));
    h1.http.on("GET", "/api/task/t-lock", () => json({ task_id: "t-lock", status: "PENDING" }));
    await h1.engine.generate(makeRequest());
    h1.engine.dispose();
    locks.held.add("image-gen-recover");
    const h2 = await startHarness({ db: h1.db, locks });
    expect(await h2.engine.recover()).toBe(0);
    expect(locks.requests).toBe(1);
    expect(h2.engine.getState().tasks).toHaveLength(0);
    expect(h2.http.calls).toHaveLength(0);
    expect(await h2.db.listActiveInFlight(undefined, h2.now())).toHaveLength(1);
    locks.held.clear();
    const first = h2.engine.recover();
    const second = createEngine(h2.deps);
    const shared = second.recover();
    expect(shared).toBe(first);
    expect(await first).toBe(1);
    expect(h2.engine.getState().tasks).toHaveLength(1);
    expect(second.getState().tasks).toHaveLength(0);
    second.dispose();
  });

  it("[ENG-01] the 20s poll timeout also covers a response body that never finishes", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-body" }));
    let calls = 0;
    h.http.on("GET", "/api/task/t-body", () => {
      calls += 1;
      if (calls === 1) {
        return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return json({ task_id: "t-body", status: "PENDING" });
    });
    await h.engine.generate(makeRequest());
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(1500);
    await settle();
    expect(calls).toBe(1);
    await h.advance(19999);
    await settle();
    expect(calls).toBe(1);
    expect(getTask(h, taskId)?.status).toBe("polling");
    await h.advance(1);
    await settle();
    await h.advance(2249);
    await settle();
    expect(calls).toBe(1);
    await h.advance(1);
    await settle();
    expect(calls).toBe(2);
    expect(getTask(h, taskId)?.status).toBe("polling");
  });

  it("[ENG-01] the 20s timeout covers image download body and fails TASK_DOWNLOAD_FAILED", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-dl" }));
    h.http.on("GET", "/api/task/t-dl", () => json({ task_id: "t-dl", status: "SUCCESS" }));
    h.http.on("GET", "/api/task/t-dl/content", () =>
      new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "image/png" } })
    );
    await h.engine.generate(makeRequest());
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(1500);
    await settle();
    expect(h.http.count("GET", "/api/task/t-dl/content")).toBe(1);
    await h.advance(19999);
    await settle();
    expect(getTask(h, taskId)?.status).toBe("polling");
    await h.advance(1);
    await settle();
    await eventually(async () => (getTask(h, taskId)?.status === "failed" ? true : null));
    expect(h.engine.getState().errorCode).toBe("TASK_DOWNLOAD_FAILED");
    expect(getTask(h, taskId)?.error).toContain("下载超时");
    await eventually(async () => ((await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null));
  });

  it("[ENG-01] resumeTask and timeout recovery reset progress, elapsedSec and stale error", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-reset" }));
    h.http.on("GET", "/api/task/t-reset", () => json({ task_id: "t-reset", status: "PENDING" }));
    await h.engine.generate(makeRequest());
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(300000);
    await settle();
    await eventually(async () => (getTask(h, taskId)?.status === "timeout" ? true : null));
    const stale = getTask(h, taskId) as unknown as { error?: string; progress: number; elapsedSec: number };
    stale.error = "previous failure";
    stale.progress = 0.6;
    stale.elapsedSec = 77;
    expect(await h.engine.recover()).toBe(1);
    let task = getTask(h, taskId);
    expect(task?.status).toBe("polling");
    expect(task?.progress).toBe(0);
    expect(task?.elapsedSec).toBe(0);
    expect(task?.error).toBeUndefined();
    await h.advance(300000);
    await settle();
    await eventually(async () => (getTask(h, taskId)?.status === "timeout" ? true : null));
    const again = getTask(h, taskId) as unknown as { error?: string; progress: number; elapsedSec: number };
    again.error = "previous failure";
    again.progress = 0.6;
    again.elapsedSec = 77;
    await h.engine.resumeTask(taskId);
    task = getTask(h, taskId);
    expect(task?.status).toBe("polling");
    expect(task?.progress).toBe(0);
    expect(task?.elapsedSec).toBe(0);
    expect(task?.error).toBeUndefined();
  });

  it("[ENG-14] recovered history keeps the full snapshot params (existing fields win) and writes one addHistoryBatch", async () => {
    const h1 = await startHarness();
    h1.http.on("POST", "/api/generate", () => json({ task_id: "t-full" }));
    h1.http.on("GET", "/api/task/t-full", () => json({ task_id: "t-full", status: "PENDING" }));
    await h1.engine.generate(makeRequest({ prompt: "恢复全文", size: "16:9", quality: "2k" }));
    const original = h1.engine.getState().tasks[0];
    h1.engine.dispose();
    const h2 = await startHarness({ db: h1.db });
    await h2.db.addHistoryBatch(
      { id: original.batchId, params: { prompt: "旧记录" }, results: [], createdAt: NOW - 1, mode: "standard", referenceCount: 0 } as unknown as HistoryRecordV5,
      {}
    );
    const spy = vi.spyOn(h2.db, "addHistoryBatch");
    h2.http.on("GET", "/api/task/t-full", () => json({ task_id: "t-full", status: "SUCCESS", request_id: "rq-full" }));
    h2.http.on("GET", "/api/task/t-full/content", () => new Response(PNG_SIGNATURE, { status: 200, headers: { "content-type": "image/png" } }));
    expect(await h2.engine.recover()).toBe(1);
    await h2.advance(1500);
    await settle();
    await eventually(async () => (getTask(h2, original.id)?.status === "success" ? true : null));
    await eventually(async () => (spy.mock.calls.length >= 1 ? true : null));
    expect(spy).toHaveBeenCalledTimes(1);
    const record = await h2.db.getHistoryRecord(original.batchId);
    expect(record?.results).toHaveLength(1);
    expect(record?.params).toMatchObject({
      prompt: "旧记录",
      model: "gpt-image-2",
      size: "16:9",
      quality: "2k",
      n: 1,
      compareMode: false,
      mode: "standard",
      outputFormat: "static",
      refQuality: "auto",
    });
  });

  it("[ENG-17] cross-batch results are newest-first and startedAtSec uses task.createdAt, not now", async () => {
    const h = await startHarness();
    const stream = controlledStream();
    let posts = 0;
    h.http.on("POST", "/api/generate", () => {
      posts += 1;
      return posts === 1 ? ndjsonResponse([resultFrame()]) : stream.response;
    });
    await h.engine.generate(makeRequest({ prompt: "批次一" }));
    await h.advance(5000);
    await settle();
    const generating = h.engine.generate(makeRequest({ prompt: "批次二" }));
    await waitFor(() => h.http.count("POST", "/api/generate") === 2);
    await h.advance(7000);
    await settle();
    stream.push(JSON.stringify(resultFrame()) + "\n");
    await generating;
    const results = h.engine.getState().results;
    expect(results.map((item) => item.prompt)).toEqual(["批次二", "批次一"]);
    const task = h.engine.getState().tasks.at(-1)!;
    expect(results[0].startedAtSec).toBe(Math.floor(task.createdAt / 1000));
    expect(results[0].startedAtSec).not.toBe(Math.floor(h.now() / 1000));
  });

  it("[ENG-09] an NDJSON result frame resolves without EOF and cancels the reader", async () => {
    const h = await startHarness();
    const stream = controlledStream();
    h.http.on("POST", "/api/generate", () => stream.response);
    const generating = h.engine.generate(makeRequest({ prompt: "不等 EOF" }));
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    stream.push(JSON.stringify(resultFrame("rq-stop")) + "\n");
    await generating;
    expect(h.engine.getState().tasks[0].status).toBe("success");
    expect(h.engine.getState().results[0].requestId).toBe("rq-stop");
    expect(stream.wasCancelled()).toBe(true);
  });

  it("[ENG-03][ENG-07] banana n is normalized to 1 before requestKey, so n=4 collides with n=1", async () => {
    const h = await startHarness({ full: true });
    let release: (() => void) | null = null;
    h.http.on("POST", "/api/generate", () => new Promise<Response>((resolve) => { release = () => resolve(ndjsonResponse([resultFrame()])); }));
    const base = { mode: "banana" as const, model: "nano-banana-3", outputFormat: "static" as const, banana: { transparent: false, svgLayer: false } };
    const first = h.engine.generate(makeRequest({ ...base, prompt: "香蕉归一", n: 4 }));
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    await h.engine.generate(makeRequest({ ...base, prompt: "香蕉归一", n: 1 }));
    expect(h.engine.getState().errorCode).toBe("CLIENT_INFLIGHT");
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    (release as unknown as () => void)();
    await first;
  });

  it("[ENG-01][T23-M3] a stalled standard sync NDJSON stream hits TASK_TIMEOUT, cancels the reader and releases the claim", async () => {
    const h = await startHarness();
    const stream = controlledStream();
    h.http.on("POST", "/api/generate", () => stream.response);
    const generating = h.engine.generate(makeRequest({ prompt: "标准卡流" }));
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(299999);
    await settle();
    expect(getTask(h, taskId)?.status).toBe("submitting");
    expect(stream.wasCancelled()).toBe(false);
    await h.advance(1);
    await settle();
    await generating;
    expect(getTask(h, taskId)?.status).toBe("failed");
    expect(getTask(h, taskId)?.error).toContain(getErrorMessage("TASK_TIMEOUT"));
    expect(h.engine.getState().errorCode).toBe("TASK_TIMEOUT");
    expect(stream.wasCancelled()).toBe(true);
    await eventually(async () => ((await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null));
  });

  it("[ENG-01][T23-M3] a stalled banana NDJSON stream also hits TASK_TIMEOUT, cancels the reader and releases the claim", async () => {
    const h = await startHarness({ full: true });
    const stream = controlledStream();
    h.http.on("POST", "/api/generate", () => stream.response);
    const generating = h.engine.generate(makeRequest({ mode: "banana", model: "nano-banana-3", outputFormat: "static", prompt: "香蕉卡流" }));
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    const taskId = h.engine.getState().tasks[0].id;
    await h.advance(300000);
    await settle();
    await generating;
    expect(getTask(h, taskId)?.status).toBe("failed");
    expect(h.engine.getState().errorCode).toBe("TASK_TIMEOUT");
    expect(stream.wasCancelled()).toBe(true);
    await eventually(async () => ((await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null));
  });

  it("[ENG-11] subscribe is idempotent for double-subscribe and StrictMode unsubscribe→subscribe cycles", async () => {
    const h = await startHarness();
    let notified = 0;
    const listener = () => { notified += 1; };
    const un1 = h.engine.subscribe(listener);
    const un2 = h.engine.subscribe(listener);
    h.engine.replaceResults([]);
    expect(notified).toBe(1);
    un1();
    un2();
    h.engine.replaceResults([]);
    expect(notified).toBe(1);
    const un3 = h.engine.subscribe(listener);
    un3();
    const un4 = h.engine.subscribe(listener);
    h.engine.replaceResults([]);
    expect(notified).toBe(2);
    un4();
  });
});

describe("performance contract", () => {
  it("[P-06] 20 sequential 4-reference generates keep pre-fetch latency p95 at or below 30ms and never hash a Blob", async () => {
    const h = await startHarness({ useFakeTimers: false });
    const contentHash = vi.spyOn(images, "contentHash");
    const sha256Hex = vi.spyOn(images, "sha256Hex");
    const prepareReference = vi.spyOn(images, "prepareReference");
    const refs = [1, 2, 3, 4].map((label) => makeRef(label, String(label).repeat(64)));
    let started = 0;
    const deltas: number[] = [];
    const metas: Array<Record<string, unknown>> = [];
    h.http.on("POST", "/api/generate", (call) => {
      deltas.push(performance.now() - started);
      metas.push(metaOf(asForm(call)) as Record<string, unknown>);
      return ndjsonResponse([resultFrame()]);
    });
    for (let i = 0; i < 20; i += 1) {
      started = performance.now();
      await h.engine.generate(makeRequest({ prompt: "性能 " + String(i), references: refs, primaryRefLabel: 1 }));
      await eventually(async () => ((await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null));
    }
    expect(h.http.count("POST", "/api/generate")).toBe(20);
    expect(deltas).toHaveLength(20);
    expect(metas.every((meta) => JSON.stringify(meta.refLabels) === JSON.stringify([1, 2, 3, 4]))).toBe(true);
    expect(metas.every((meta) => meta.primaryRef === 1)).toBe(true);
    expect(contentHash).not.toHaveBeenCalled();
    expect(sha256Hex).not.toHaveBeenCalled();
    expect(prepareReference).not.toHaveBeenCalled();
    const sorted = [...deltas].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
    reportPerf("P-06", {
      p95Ms: Number(p95.toFixed(3)),
      rehashCalls: contentHash.mock.calls.length + sha256Hex.mock.calls.length,
      recompressCalls: prepareReference.mock.calls.length,
      samplesMs: deltas.map((d) => Number(d.toFixed(3))),
    });
    expect(p95).toBeLessThanOrEqual(perfLatencyBudget(30));
    expect(h.engine.getState().results).toHaveLength(20);
  }, 30000);
});

describe("T24 capability integration", () => {
  async function baseKeyOf(): Promise<string> {
    return capabilityKey(PROFILE_A.id, PROFILE_A.baseUrl, PROFILE_A.apiKey);
  }

  it("[ENG-12] sync fallback remembers async:false and the next request sends asyncMode skip", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([heartbeatFrame(), resultFrame()]));
    await h.engine.generate(makeRequest({ prompt: "同步判定" }));
    const key = await baseKeyOf();
    await eventually(async () => (readAsyncCapability(h.storage, key, h.now()) === false ? true : null));
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ prompt: "跳过异步探测" }));
    const posts = h.http.calls.filter((call) => call.method === "POST" && call.path === "/api/generate");
    expect(posts).toHaveLength(2);
    expect(metaOf(asForm(posts[0])).asyncMode).toBe("auto");
    expect(metaOf(asForm(posts[1])).asyncMode).toBe("skip");
  });

  it("[ENG-12] async task_id response remembers async:true and keeps asyncMode auto", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-cap-async" }));
    h.http.on("GET", "/api/task/t-cap-async", () => json({ task_id: "t-cap-async", status: "SUCCESS" }));
    h.http.on("GET", "/api/task/t-cap-async/content", () => new Response(PNG_SIGNATURE, { status: 200, headers: { "content-type": "image/png" } }));
    await h.engine.generate(makeRequest({ prompt: "异步能力" }));
    const key = await baseKeyOf();
    await eventually(async () => (readAsyncCapability(h.storage, key, h.now()) === true ? true : null));
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ prompt: "仍走自动" }));
    const posts = h.http.calls.filter((call) => call.method === "POST" && call.path === "/api/generate");
    expect(posts).toHaveLength(2);
    expect(metaOf(asForm(posts[1])).asyncMode).toBe("auto");
    await h.advance(1500);
    await settle();
    await eventually(async () => (h.engine.getState().tasks.find((task) => task.model === "gpt-image-2" && task.prompt === "异步能力")?.status === "success" ? true : null));
    await eventually(async () => ((await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null));
  });

  it("[ENG-12] standard success records measured size outcome, while GIF is never recorded", async () => {
    const h = await startHarness();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1024, height: 1024, close: vi.fn() })));
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ prompt: "2K 偏小", quality: "2k", size: "1:1", outputFormat: "static" }));
    const key = await baseKeyOf();
    await eventually(async () => (readSizeCapabilities(h.storage, key, h.now())["2k"]?.status === "degraded" ? true : null));
    const before = h.storage.readNodeSizeCapabilities();
    await h.engine.generate(makeRequest({ prompt: "GIF 不记录", quality: "2k", size: "1:1", outputFormat: "gif" }));
    await settle();
    await settle();
    expect(h.storage.readNodeSizeCapabilities()).toEqual(before);
    expect(Object.values(readSizeCapabilities(h.storage, key, h.now())).filter((cap) => cap.tier === "2k")).toHaveLength(1);
  });

  it("[ENG-12] a pre-existing sync memory is honored only on the matching node", async () => {
    const h = await startHarness();
    const key = await baseKeyOf();
    await rememberAsyncCapability(h.storage, key, false, h.now());
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ prompt: "节点 A 同步", node: NODE_A }));
    await h.engine.generate(makeRequest({ prompt: "节点 B 默认", node: NODE_B }));
    const posts = h.http.calls.filter((call) => call.method === "POST" && call.path === "/api/generate");
    expect(metaOf(asForm(posts[0])).asyncMode).toBe("skip");
    expect(metaOf(asForm(posts[1])).asyncMode).toBe("auto");
  });

  it("[ENG-12] malformed sync responses do not poison async capability; the next request still probes", async () => {
    const failures = [
      { name: "error frame", response: () => ndjsonResponse([{ type: "error", error: { code: "TASK_FAILED", details: "同步失败" } }]) },
      { name: "empty result images", response: () => ndjsonResponse([{ type: "result", images: [] }]) },
      { name: "bad JSON line", response: () => streamResponse(["not-json\n"]) },
    ];
    for (const failure of failures) {
      const h = await startHarness();
      h.http.on("POST", "/api/generate", failure.response);
      await h.engine.generate(makeRequest({ prompt: `坏流 ${failure.name}` }));
      expect(h.engine.getState().tasks.at(-1)?.status, failure.name).toBe("failed");
      const key = await baseKeyOf();
      expect(readAsyncCapability(h.storage, key, h.now()), failure.name).toBeNull();
      h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
      await h.engine.generate(makeRequest({ prompt: `重试 ${failure.name}` }));
      const posts = h.http.calls.filter((call) => call.method === "POST" && call.path === "/api/generate");
      expect(posts, failure.name).toHaveLength(2);
      expect(metaOf(asForm(posts[1])).asyncMode, failure.name).toBe("auto");
    }

    const interrupted = await startHarness();
    const stream = controlledStream();
    interrupted.http.on("POST", "/api/generate", () => stream.response);
    const generating = interrupted.engine.generate(makeRequest({ prompt: "流中断" }));
    await waitFor(() => interrupted.http.count("POST", "/api/generate") === 1);
    stream.push(JSON.stringify(heartbeatFrame()) + "\n");
    await settle();
    stream.error(new Error("socket closed"));
    await generating;
    expect(interrupted.engine.getState().tasks.at(-1)?.status).toBe("failed");
    expect(readAsyncCapability(interrupted.storage, await baseKeyOf(), interrupted.now())).toBeNull();
    interrupted.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await interrupted.engine.generate(makeRequest({ prompt: "中断后重试" }));
    const retryPosts = interrupted.http.calls.filter((call) => call.method === "POST" && call.path === "/api/generate");
    expect(metaOf(asForm(retryPosts.at(-1)!)).asyncMode).toBe("auto");
  });
});
