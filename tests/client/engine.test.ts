import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/core/errors";
import type { BananaEditTarget } from "@/lib/core/banana-edit-target";
import { UPSCALE_PROMPT, buildLayerDecomposePrompt, type Engine } from "@/lib/client/engine";
import type { ClientDb, ResultMeta } from "@/lib/client/db";
import { useConfigStore, useSettingsStore, useTaskStore, type ClientResult, type ReferenceItem } from "@/lib/client/state";
import {
  NOW,
  PNG_BASE64,
  PROFILE_A,
  PROFILE_B,
  PNG_SIGNATURE,
  closeHarness,
  engineHarness,
  flushMicrotasks,
  makeRef,
  makeRequest,
  ndjsonResponse,
  resultFrame,
  streamResponse,
  waitFor,
  type EngineHarness,
  type EngineHarnessOptions,
} from "../helpers/engine";

type FullHarness = Omit<EngineHarness, "engine"> & { engine: Engine };
const harnesses: FullHarness[] = [];
let seedSeq = 0;

async function bananaEngineHarness(options: EngineHarnessOptions = {}): Promise<FullHarness> {
  const harness = (await engineHarness({ ...options, full: true })) as FullHarness;
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  for (const harness of harnesses.splice(0)) closeHarness(harness as EngineHarness);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function eventually<T>(fn: () => Promise<T | null | undefined | false>, attempts = 80): Promise<T> {
  for (let i = 0; i < attempts; i += 1) {
    const value = await fn();
    if (value) return value;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await flushMicrotasks(4);
  }
  throw new Error("eventually timed out");
}

function formOf(call: { body: BodyInit | null | undefined }): FormData {
  return call.body as FormData;
}

function metaOf(form: FormData): Record<string, unknown> {
  return JSON.parse(String(form.get("meta"))) as Record<string, unknown>;
}

function multiImageFrame(count: number, requestId: string) {
  return ndjsonResponse([{
    type: "result",
    request_id: requestId,
    images: Array.from({ length: count }, () => ({ b64_json: PNG_BASE64, mime: "image/png" })),
  }]);
}

/** 写入 engine state 并在 db 里写一条历史 + blob，供 upscale/repaint 当源。 */
async function seedBananaResult(
  engine: Engine,
  db: ClientDb,
  overrides: Partial<ClientResult> & { blob?: Blob } = {}
): Promise<ClientResult> {
  seedSeq += 1;
  const id = overrides.id ?? `seed-${seedSeq}`;
  const { blob: givenBlob, ...rest } = overrides;
  const blob = givenBlob ?? new Blob([PNG_SIGNATURE], { type: rest.mime ?? "image/png" });
  const result = {
    id,
    imageId: `img-${id}`,
    mime: "image/png",
    prompt: "源提示词",
    model: "nano-banana-3",
    nodeId: "node-a",
    nodeName: "节点 A",
    nodeBaseUrl: "https://a.example/v1",
    size: "1:1",
    createdAt: NOW,
    actualWidth: 1024,
    actualHeight: 1024,
    ...rest,
    blob,
  } as ClientResult;
  const meta: Record<string, unknown> = { ...result };
  delete meta.blob;
  delete meta.thumbBlob;
  await db.addHistoryBatch(
    {
      id: `seed-hist-${id}`,
      createdAt: NOW,
      mode: "banana",
      referenceCount: 0,
      params: { prompt: result.prompt, model: result.model, size: result.size, quality: "1k", n: 1, mode: "banana" },
      results: [meta as ResultMeta],
    },
    { [result.imageId]: { blob, mime: result.mime } }
  );
  engine.replaceResults([result, ...engine.getState().results]);
  return result;
}

const svgBase64 = btoa('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const maskA = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" });
const maskB = new Blob([new Uint8Array([9, 9, 9, 9])], { type: "image/png" });

describe("banana generation", () => {
  it("[ENG-09] banana NDJSON handles split chunks, heartbeat, request_id and never polls", async () => {
    const h = await bananaEngineHarness();
    const line = JSON.stringify({
      type: "result",
      images: [{ b64_json: PNG_BASE64, mime: "image/png" }],
      request_id: "rq-banana",
    });
    h.http.on("POST", "/api/generate", () =>
      streamResponse([JSON.stringify({ type: "heartbeat" }) + "\n" + line.slice(0, 17), line.slice(17)])
    );
    await h.engine.generate(makeRequest({ mode: "banana", model: "nano-banana-3", prompt: "香蕉提示", n: 4 }));
    const state = h.engine.getState();
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0].status).toBe("success");
    expect(state.results).toHaveLength(1);
    const made = state.results[0];
    expect(made.prompt).toBe("香蕉提示");
    expect(made.model).toBe("nano-banana-3");
    expect(made.requestId).toBe("rq-banana");
    expect(made.startedAtSec).toBe(Math.floor(NOW / 1000));
    expect(made.mime).toBe("image/png");
    expect(h.http.calls.every((call) => call.method === "POST" && call.path === "/api/generate")).toBe(true);
    const record = await eventually(() => h.db.getHistoryRecord(state.tasks[0].batchId));
    expect(record.mode).toBe("banana");
    expect(record.params.outputFormat).toBe("static");
    expect(record.params.n).toBe(1);
    expect(record.params.images).toBeUndefined();
  });

  it("[ENG-09] banana forces static output, SVG-layer quality 1k, count 1 and ordered image parts", async () => {
    const h = await bananaEngineHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame("rq-meta")]));
    await h.engine.generate(makeRequest({
      mode: "banana",
      model: "nano-banana-3",
      n: 4,
      compareMode: true,
      outputFormat: "gif",
      quality: "4k",
      banana: { transparent: false, svgLayer: true, brandColor: "#123456", brandFont: "Noto Sans" },
      references: [makeRef(1), makeRef(2)],
      primaryRefLabel: 2,
    }));
    expect(h.engine.getState().tasks).toHaveLength(1);
    const post = h.http.calls.find((call) => call.method === "POST");
    expect(post?.path).toBe("/api/generate");
    const form = formOf(post!);
    const meta = metaOf(form);
    expect(meta.outputFormat).toBe("static");
    expect(meta.quality).toBe("1k");
    expect(meta.refLabels).toEqual([1, 2]);
    expect(meta.primaryRef).toBe(2);
    expect(meta.banana).toMatchObject({ svgLayer: true, brandColor: "#123456", brandFont: "Noto Sans" });
    const files = form.getAll("image") as File[];
    expect(files.map((file) => file.name)).toEqual(["image_1.png", "image_2.png"]);
    expect(form.getAll("mask")).toHaveLength(0);
    const record = await eventually(() => h.db.getHistoryRecord(h.engine.getState().tasks[0].batchId));
    expect(record.params.outputFormat).toBe("static");
    expect(record.params.quality).toBe("1k");
  });

  it("[ENG-09][ENG-15] banana multi-part results share a groupKey/label and get unique ids + normalized mime", async () => {
    const h = await bananaEngineHarness();
    let round = 0;
    h.http.on("POST", "/api/generate", () => {
      round += 1;
      if (round === 1) {
        return ndjsonResponse([{
          type: "result",
          request_id: "rq-parts",
          images: [
            { b64_json: PNG_BASE64, mime: "image/png; charset=utf-8" },
            { b64_json: svgBase64, mime: "image/svg+xml" },
            { b64_json: PNG_BASE64, mime: "IMAGE/PNG" },
          ],
        }]);
      }
      return ndjsonResponse([{
        type: "result",
        request_id: "rq-parts-2",
        images: [
          { b64_json: PNG_BASE64, mime: "image/png" },
          { b64_json: PNG_BASE64, mime: "image/png" },
        ],
      }]);
    });
    await h.engine.generate(makeRequest({ mode: "banana", model: "nano-banana-3", prompt: "多 part" }));
    let state = h.engine.getState();
    expect(state.results).toHaveLength(3);
    const firstTask = state.tasks[0];
    expect(new Set(state.results.map((r) => r.id)).size).toBe(3);
    expect(state.results.every((r) => r.groupKey === `${firstTask.id}-parts`)).toBe(true);
    expect(state.results.every((r) => r.groupLabel === "SVG 图层 · 矢量 + 预览")).toBe(true);
    expect(state.results[0].mime).toBe("image/png");
    expect(state.results[1].mime).toBe("image/svg+xml");
    expect(state.results[2].mime).toBe("image/png");
    expect(state.results.every((r) => !("imageUrl" in r))).toBe(true);
    await eventually(async () => (await h.db.listActiveInFlight(90_000, h.now())).length === 0 || null);
    await h.engine.generate(makeRequest({ mode: "banana", model: "nano-banana-3", prompt: "多 part 2" }));
    state = h.engine.getState();
    const fresh = state.results.slice(0, 2);
    expect(fresh.every((r) => r.groupLabel === "同批输出 · 可能是分层图")).toBe(true);
    expect(fresh.every((r) => r.groupKey === `${state.tasks[state.tasks.length - 1].id}-parts`)).toBe(true);
    expect(new Set(state.results.map((r) => r.id)).size).toBe(5);
  });

  it("[ENG-11] a partially undecodable multi-part frame keeps good results and reports the partial failure", async () => {
    const h = await bananaEngineHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([{
      type: "result",
      images: [
        { b64_json: PNG_BASE64, mime: "image/png" },
        { b64_json: "!!!not-base64!!!", mime: "image/png" },
      ],
    }]));
    await h.engine.generate(makeRequest({ mode: "banana", model: "nano-banana-3", prompt: "部分失败" }));
    const state = h.engine.getState();
    expect(state.results).toHaveLength(1);
    expect(state.results[0].mime).toBe("image/png");
    expect(state.errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect(state.error).toMatch(/部分|解码/);
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "部分结果解码失败" }));
  });

  it("[ENG-11] engine never touches object URLs or the legacy task store", async () => {
    const h = await bananaEngineHarness();
    const createObjectURL = vi.spyOn(URL, "createObjectURL");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL");
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ mode: "banana", model: "nano-banana-3" }));
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(useTaskStore.getState().results).toEqual([]);
    expect(useTaskStore.getState().tasks).toEqual([]);
  });
});

describe("banana generation-time layers (Task 7)", () => {
  it("[EDIT-13] auto layers after a successful banana generation using the selected count (3, not hardcoded 5)", async () => {
    const h = await bananaEngineHarness();
    let round = 0;
    h.http.on("POST", "/api/generate", () => {
      round += 1;
      return round === 1 ? ndjsonResponse([resultFrame("rq-original")]) : multiImageFrame(3, "rq-layers");
    });
    await h.engine.generate(makeRequest({
      mode: "banana", model: "nano-banana-3", prompt: "生成后分层", size: "16:9", quality: "2k",
      banana: { transparent: false, svgLayer: false, layerCount: 3 },
    }));
    await eventually(async () => (h.http.count("POST", "/api/generate") >= 2 ? true : null));
    await eventually(async () => (h.engine.getState().results.length >= 4 ? true : null));
    await flushMicrotasks(40);
    expect(h.http.count("POST", "/api/generate")).toBe(2);
    const posts = h.http.calls.filter((call) => call.method === "POST" && call.path === "/api/generate");
    const firstMeta = metaOf(formOf(posts[0]));
    const secondMeta = metaOf(formOf(posts[1]));
    expect(firstMeta.banana).toEqual({ transparent: false, svgLayer: false });
    expect(JSON.stringify(firstMeta)).not.toContain("layerCount");
    expect(secondMeta.prompt).toContain("exactly 3 full-frame layers");
    expect(secondMeta.prompt).toContain("Output 3 images");
    expect(secondMeta.prompt).not.toContain("exactly 5");
    expect(secondMeta.banana).toEqual({ transparent: true, svgLayer: false });
    expect(JSON.stringify(secondMeta)).not.toContain("layerCount");
    expect(secondMeta.quality).toBe("2k");
    expect(secondMeta.size).toBe("16:9");
    expect(secondMeta.refLabels).toEqual([1]);
    expect(secondMeta.primaryRef).toBe(1);
    const secondForm = formOf(posts[1]);
    expect(secondForm.getAll("image")).toHaveLength(1);
    expect(secondForm.getAll("mask")).toHaveLength(0);
    const uploaded = secondForm.getAll("image")[0] as File;
    expect(uploaded.name).toBe("image_1.png");
    expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(PNG_SIGNATURE);
    const state = h.engine.getState();
    expect(state.tasks).toHaveLength(2);
    expect(state.tasks.every((task) => task.status === "success")).toBe(true);
    expect(state.results).toHaveLength(4);
  });

  it("[EDIT-14] layer parts share a label matching the returned count and preserve the original result", async () => {
    const h = await bananaEngineHarness();
    let round = 0;
    h.http.on("POST", "/api/generate", () => {
      round += 1;
      if (round === 1) return ndjsonResponse([resultFrame("rq-one")]);
      if (round === 2) return multiImageFrame(3, "rq-three");
      if (round === 3) return ndjsonResponse([resultFrame("rq-two")]);
      return multiImageFrame(5, "rq-five");
    });
    await h.engine.generate(makeRequest({
      mode: "banana", model: "nano-banana-3", prompt: "三层原图",
      banana: { transparent: false, svgLayer: false, layerCount: 3 },
    }));
    await eventually(async () => (h.engine.getState().results.length >= 4 ? true : null));
    let state = h.engine.getState();
    const firstOriginal = state.results.find((item) => !item.groupKey);
    expect(firstOriginal).toBeTruthy();
    const three = state.results.filter((item) => item.groupKey);
    expect(three).toHaveLength(3);
    expect(new Set(three.map((item) => item.groupKey)).size).toBe(1);
    expect(three.every((item) => item.groupLabel === "分层 · 3 张")).toBe(true);
    expect(three.every((item) => item.id !== firstOriginal!.id)).toBe(true);
    await h.engine.generate(makeRequest({
      mode: "banana", model: "nano-banana-3", prompt: "五层原图",
      banana: { transparent: false, svgLayer: false, layerCount: 5 },
    }));
    await eventually(async () => (h.engine.getState().results.length >= 10 ? true : null));
    state = h.engine.getState();
    const five = state.results.filter((item) => item.groupLabel === "分层 · 5 张");
    expect(five).toHaveLength(5);
    expect(new Set(five.map((item) => item.groupKey)).size).toBe(1);
    expect(state.results.some((item) => item.id === firstOriginal!.id)).toBe(true);
    expect(state.results.filter((item) => item.groupLabel === "分层 · 3 张")).toHaveLength(3);
  });

  it("[EDIT-15] a failed layer call keeps the original result and reports the failure", async () => {
    const h = await bananaEngineHarness();
    let round = 0;
    h.http.on("POST", "/api/generate", () => {
      round += 1;
      if (round === 1) return ndjsonResponse([resultFrame("rq-base")]);
      throw new Error("layer upstream down");
    });
    await h.engine.generate(makeRequest({
      mode: "banana", model: "nano-banana-3", prompt: "失败保留原图",
      banana: { transparent: false, svgLayer: false, layerCount: 3 },
    }));
    await eventually(async () => (h.toast.mock.calls.some(([opts]) => opts?.title === "分层失败，原图已保留") ? true : null));
    const state = h.engine.getState();
    expect(state.results).toHaveLength(1);
    expect(state.results[0].prompt).toBe("失败保留原图");
    expect(state.tasks.filter((task) => task.status === "success")).toHaveLength(1);
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "分层失败，原图已保留", variant: "warning" }));
  });

  it("[EDIT-15] a short layer response is grouped by its actual count and warns without removing the original", async () => {
    const h = await bananaEngineHarness();
    let round = 0;
    h.http.on("POST", "/api/generate", () => {
      round += 1;
      return round === 1 ? ndjsonResponse([resultFrame("rq-five-request")]) : multiImageFrame(3, "rq-short");
    });
    await h.engine.generate(makeRequest({
      mode: "banana", model: "nano-banana-3", prompt: "请求五层",
      banana: { transparent: false, svgLayer: false, layerCount: 5 },
    }));
    await eventually(async () => (h.engine.getState().results.length >= 4 ? true : null));
    const state = h.engine.getState();
    const layers = state.results.filter((item) => item.groupKey);
    expect(layers).toHaveLength(3);
    expect(layers.every((item) => item.groupLabel === "分层 · 3 张")).toBe(true);
    expect(state.results).toHaveLength(4);
    expect(state.results.some((item) => item.prompt === "请求五层" && !item.groupKey)).toBe(true);
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "分层返回了 3 张" }));
  });

  it("[EDIT-15] a single-image layer response stays visible and warns", async () => {
    const h = await bananaEngineHarness();
    let round = 0;
    h.http.on("POST", "/api/generate", () => {
      round += 1;
      return round === 1 ? ndjsonResponse([resultFrame("rq-single-request")]) : ndjsonResponse([resultFrame("rq-single-layer")]);
    });
    await h.engine.generate(makeRequest({
      mode: "banana", model: "nano-banana-3", prompt: "单层响应",
      banana: { transparent: false, svgLayer: false, layerCount: 3 },
    }));
    await eventually(async () => (h.engine.getState().results.length >= 2 && h.toast.mock.calls.length > 0 ? true : null));
    const state = h.engine.getState();
    expect(state.results).toHaveLength(2);
    expect(state.results.filter((item) => item.groupKey)).toHaveLength(0);
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "分层返回了 1 张" }));
  });

  it("[EDIT-16] layerResult rejects basic/SVG sources and missing credentials before fetching", async () => {
    const h = await bananaEngineHarness();
    const basic = await seedBananaResult(h.engine, h.db, { model: "nano-banana-2" });
    await expect(h.engine.layerResult(basic.id, 3)).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    const svg = await seedBananaResult(h.engine, h.db, {
      model: "nano-banana-3", mime: "image/svg+xml",
      blob: new Blob(["<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"], { type: "image/svg+xml" }),
    });
    await expect(h.engine.layerResult(svg.id, 3)).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    const missing = await seedBananaResult(h.engine, h.db, { nodeId: "missing-node", model: "nano-banana-3" });
    await expect(h.engine.layerResult(missing.id, 3)).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    const noKey = await seedBananaResult(h.engine, h.db, { nodeId: "node-a", model: "nano-banana-3" });
    useConfigStore.setState({ profiles: [{ ...PROFILE_A, apiKey: "   " }, PROFILE_B] });
    await expect(h.engine.layerResult(noKey.id, 3)).rejects.toMatchObject({ code: "AUTH_MISSING_KEY" });
    expect(h.http.calls).toHaveLength(0);
  });
});

describe("upscale", () => {
  it("[ENG-12] upscale sends the verbatim fixed prompt, source image and 4k meta, then records result + history", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, { prompt: "原始提示词", size: "16:9", model: "nano-banana-3" });
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame("rq-4k")]));
    await h.engine.upscale(src.id);
    const post = h.http.calls.find((call) => call.method === "POST")!;
    expect(post.path).toBe("/api/generate");
    expect(post.headers.get("x-api-key")).toBe("sk-a-secret");
    expect(post.headers.get("x-base-url")).toBe("https://a.example/v1");
    const form = formOf(post);
    expect(metaOf(form)).toEqual({
      mode: "banana",
      prompt: UPSCALE_PROMPT,
      model: "nano-banana-3",
      size: "auto",
      quality: "4k",
      outputFormat: "static",
      refLabels: [1],
      primaryRef: null,
      asyncMode: "auto",
      banana: { transparent: false, svgLayer: false },
    });
    expect(UPSCALE_PROMPT).toBe("将这张图重绘为 4K 超高清版本：构图、内容、颜色与风格必须与原图完全一致，只提升分辨率与细节清晰度。");
    const files = form.getAll("image") as File[];
    expect(files.map((file) => file.name)).toEqual(["image_1.png"]);
    expect(form.getAll("mask")).toHaveLength(0);
    const state = h.engine.getState();
    expect(state.results).toHaveLength(2);
    const made = state.results[0];
    expect(made.id).not.toBe(src.id);
    expect(made.prompt).toBe("原始提示词");
    expect(made.model).toBe(src.model);
    expect(made.size).toBe("16:9");
    expect(made.quality).toBe("4k");
    expect(made.nodeId).toBe("node-a");
    expect(made.nodeName).toBe("节点 A");
    expect(made.nodeBaseUrl).toBe("https://a.example/v1");
    expect(made.mime).toBe("image/png");
    expect(made.requestId).toBe("rq-4k");
    expect(made.startedAtSec).toBe(Math.floor(NOW / 1000));
    expect(made.createdAt).toBe(NOW);
    expect(state.results.some((item) => item.id === src.id)).toBe(true);
    expect(state.tasks.at(-1)?.status).toBe("success");
    expect(state.tasks.at(-1)?.quality).toBe("4k");
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "4K 重绘完成" }));
    const batchId = state.tasks.at(-1)!.batchId;
    const record = await eventually(() => h.db.getHistoryRecord(batchId));
    expect(record.mode).toBe("banana");
    expect(record.referenceCount).toBe(1);
    expect(record.params).toMatchObject({
      prompt: "原始提示词", model: "nano-banana-3", size: "16:9", quality: "4k", n: 1,
      mode: "banana", outputFormat: "static", compareMode: false, refQuality: "auto",
    });
    expect(record.params.images).toBeUndefined();
    expect(record.results).toHaveLength(1);
    expect(record.results[0].id).toBe(made.id);
    expect(record.results[0].quality).toBe("4k");
  });

  it("[ENG-12] upscale rejects basic-tier and SVG sources before claiming or fetching", async () => {
    const h = await bananaEngineHarness();
    const basic = await seedBananaResult(h.engine, h.db, { model: "nano-banana-2" });
    await expect(h.engine.upscale(basic.id)).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    expect(h.http.calls).toHaveLength(0);
    expect(await h.db.listActiveInFlight(90_000, h.now())).toHaveLength(0);
    const svg = await seedBananaResult(h.engine, h.db, {
      mime: "image/svg+xml",
      blob: new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], { type: "image/svg+xml" }),
    });
    await expect(h.engine.upscale(svg.id)).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    await expect(h.engine.repaint(svg.id, maskA, "改一下")).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    expect(h.http.calls).toHaveLength(0);
    expect(await h.db.listActiveInFlight(90_000, h.now())).toHaveLength(0);
  });

  it("[ENG-05] upscale/repaint fail explicitly when the source node is no longer configured", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, { nodeId: "missing-node", model: "gemini-nano-banana-3-pro" });
    await expect(h.engine.upscale(src.id)).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    expect(await h.db.listActiveInFlight(90_000, h.now())).toHaveLength(0);
    expect(h.http.calls).toHaveLength(0);
  });

  it("[ENG-05] baseUrl mismatch refuses to fall back to the active node", async () => {
    const h = await bananaEngineHarness();
    expect(useConfigStore.getState().activeId).toBe("node-b");
    const src = await seedBananaResult(h.engine, h.db, { nodeId: "node-a", nodeBaseUrl: "https://other.example/v1" });
    await expect(h.engine.upscale(src.id)).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    await expect(h.engine.repaint(src.id, maskA, "换背景")).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    expect(h.http.calls).toHaveLength(0);
    expect(await h.db.listActiveInFlight(90_000, h.now())).toHaveLength(0);
  });

  it("[ENG-12] upscale busy is guarded persistently and failure is written to the task", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, {});
    let release!: () => void;
    h.http.on("POST", "/api/generate", () => new Promise<Response>((resolve) => {
      release = () => resolve(ndjsonResponse([{ type: "error", status: 502, error: { code: "GEN_UPSTREAM_NETWORK", message: "x", status: 502 } }]));
    }));
    const first = h.engine.upscale(src.id);
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    expect(await h.db.listActiveInFlight(90_000, h.now())).toHaveLength(1);
    await h.engine.upscale(src.id);
    expect(h.engine.getState().errorCode).toBe("CLIENT_INFLIGHT");
    expect(h.engine.getState().tasks).toHaveLength(1);
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    release();
    await first;
    expect(h.engine.getState().tasks.at(-1)?.status).toBe("failed");
    expect(h.engine.getState().tasks.at(-1)?.error).toMatch(/GEN_UPSTREAM_NETWORK|网络/);
    await eventually(async () => (await h.db.listActiveInFlight(90_000, h.now())).length === 0 || null);
  });

  it("upscale falls back to persisted history when the source is not in engine state", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, { prompt: "历史源提示" });
    h.engine.replaceResults([]);
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.upscale(src.id);
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    expect(h.engine.getState().results).toHaveLength(1);
    expect(h.engine.getState().results[0].prompt).toBe("历史源提示");
  });
});

describe("repaint", () => {
  it("[ENG-12] repaint sends trimmed instruction + mask file, uses paint quality and keeps the source prompt", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, { prompt: "原图提示", size: "4:3", actualWidth: 2048, actualHeight: 1536 });
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame("rq-paint")]));
    const mask = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" });
    await h.engine.repaint(src.id, mask, "  把左边的树换成花  ", "选区");
    const post = h.http.calls.find((call) => call.method === "POST")!;
    const form = formOf(post);
    const meta = metaOf(form);
    expect(meta.prompt).toBe("把左边的树换成花");
    expect(String(meta.prompt)).not.toContain("只修改蒙版");
    expect(meta.size).toBe("auto");
    expect(meta.quality).toBe("2k");
    expect(meta.outputFormat).toBe("static");
    expect(meta.mode).toBe("banana");
    expect(meta.refLabels).toEqual([1]);
    expect(meta.primaryRef).toBeNull();
    expect(meta.asyncMode).toBe("auto");
    expect(meta.banana).toEqual({ transparent: false, svgLayer: false });
    const files = form.getAll("image") as File[];
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe("image_1.png");
    const masks = form.getAll("mask") as File[];
    expect(masks).toHaveLength(1);
    expect(masks[0].name).toBe("mask.png");
    expect(masks[0].type).toBe("image/png");
    expect(new Uint8Array(await masks[0].arrayBuffer())).toEqual(new Uint8Array(await mask.arrayBuffer()));
    const state = h.engine.getState();
    const made = state.results[0];
    expect(made.id).not.toBe(src.id);
    expect(made.prompt).toBe("原图提示");
    expect(made.size).toBe("4:3");
    expect(made.quality).toBe("2k");
    expect(made.requestId).toBe("rq-paint");
    expect(state.results.some((item) => item.id === src.id)).toBe(true);
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ description: "选区已替换" }));
    const record = await eventually(() => h.db.getHistoryRecord(state.tasks.at(-1)!.batchId));
    expect(record.mode).toBe("banana");
    expect(record.referenceCount).toBe(1);
    expect(record.params).toMatchObject({
      prompt: "原图提示", model: src.model, size: "4:3", quality: "2k", n: 1,
      mode: "banana", outputFormat: "static", compareMode: false, refQuality: "auto",
    });
    expect(record.params.images).toBeUndefined();
    expect(record.results[0].id).toBe(made.id);
  });

  it("[ENG-12] repaint quality follows the source long edge and defaults to 1k when dims are missing", async () => {
    const cases: Array<[number | undefined, number | undefined, string]> = [
      [3000, 1000, "4k"],
      [1900, 1000, "2k"],
      [1899, 1000, "1k"],
      [undefined, undefined, "1k"],
      [2048, 1536, "2k"],
    ];
    for (const [width, height, quality] of cases) {
      const h = await bananaEngineHarness();
      const src = await seedBananaResult(h.engine, h.db, { actualWidth: width, actualHeight: height });
      h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
      await h.engine.repaint(src.id, maskA, "换个颜色");
      const meta = metaOf(formOf(h.http.calls[0]));
      expect(meta.quality).toBe(quality);
      expect(h.engine.getState().results[0].quality).toBe(quality);
      expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ description: "已替换" }));
    }
  });

  it("[ENG-12] repaint rejects a blank instruction before claiming or fetching", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, {});
    await expect(h.engine.repaint(src.id, maskA, "   ")).rejects.toMatchObject({ code: "REQ_MISSING_PROMPT" });
    expect(h.http.calls).toHaveLength(0);
    expect(h.engine.getState().tasks).toHaveLength(0);
    expect(await h.db.listActiveInFlight(90_000, h.now())).toHaveLength(0);
  });

  it("[EDIT-07] repaintReference sends a reference image plus mask via the active banana node", async () => {
    const h = await bananaEngineHarness();
    expect(useConfigStore.getState().activeId).toBe("node-b");
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame("rq-ref")]));
    const reference: ReferenceItem = {
      id: "ref-1", label: 1,
      blob: new Blob([new Uint8Array([7, 8, 9])], { type: "image/png" }),
      mime: "image/png", width: 600, height: 400, sha256: "a".repeat(64),
      previewUrl: "blob:ref-1", fileName: "参考图.png",
    };
    await h.engine.repaintReference({ reference, model: "nano-banana-3", mask: maskA, instruction: " 把衣服换成蓝色 " });
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    const post = h.http.calls.find((call) => call.method === "POST")!;
    expect(post.headers.get("x-api-key")).toBe("sk-b-secret");
    const form = formOf(post);
    const meta = metaOf(form);
    expect(meta.prompt).toBe("把衣服换成蓝色");
    expect(meta.mode).toBe("banana");
    expect(meta.quality).toBe("1k");
    expect(meta.banana).toEqual({ transparent: false, svgLayer: false });
    const images = form.getAll("image") as File[];
    expect(images).toHaveLength(1);
    expect(new Uint8Array(await images[0].arrayBuffer())).toEqual(new Uint8Array(await reference.blob.arrayBuffer()));
    const masks = form.getAll("mask") as File[];
    expect(masks).toHaveLength(1);
    expect(new Uint8Array(await masks[0].arrayBuffer())).toEqual(new Uint8Array(await maskA.arrayBuffer()));
    const made = h.engine.getState().results[0];
    expect(made.id).not.toBe(reference.id);
    expect(made.prompt).toBe("参考图.png");
    expect(h.engine.getState().tasks[0].node?.id).toBe("node-b");
  });

  it("[EDIT-08] repaintReference refuses a missing key or non-full model before fetch", async () => {
    const h = await bananaEngineHarness();
    const reference: ReferenceItem = {
      id: "ref-2", label: 1, blob: new Blob([new Uint8Array([1])], { type: "image/png" }),
      mime: "image/png", width: 100, height: 100, sha256: "b".repeat(64), previewUrl: "blob:ref-2", fileName: "r.png",
    };
    await expect(h.engine.repaintReference({ reference, model: "nano-banana-2", mask: maskA, instruction: "x" }))
      .rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    const profiles = useConfigStore.getState().profiles.map((profile) => profile.id === "node-b" ? { ...profile, apiKey: "   " } : profile);
    useConfigStore.setState({ profiles });
    await expect(h.engine.repaintReference({ reference, model: "nano-banana-3", mask: maskA, instruction: "x" }))
      .rejects.toMatchObject({ code: "AUTH_MISSING_KEY" });
    expect(h.http.calls).toHaveLength(0);
    expect(h.engine.getState().tasks).toHaveLength(0);
  });

  it("[ENG-12] repaint requestKey includes the mask sha256 and instruction", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, {});
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    const claim = vi.spyOn(h.db, "claimInFlight");
    await h.engine.repaint(src.id, maskA, "改一改");
    await eventually(async () => (await h.db.listActiveInFlight(90_000, h.now())).length === 0 || null);
    await h.engine.repaint(src.id, maskB, "改一改");
    await eventually(async () => (await h.db.listActiveInFlight(90_000, h.now())).length === 0 || null);
    await h.engine.repaint(src.id, maskA, "改二改");
    await eventually(async () => (await h.db.listActiveInFlight(90_000, h.now())).length === 0 || null);
    const hashes = claim.mock.calls.map((call) => call[0].promptHash);
    expect(hashes).toHaveLength(3);
    expect(new Set(hashes).size).toBe(3);
  });
});

describe("result lifecycle and history failures", () => {
  it("removeResult only removes from engine state and leaves persisted history + blob intact", async () => {
    const h = await bananaEngineHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ mode: "banana", model: "nano-banana-3" }));
    const state = h.engine.getState();
    const made = state.results[0];
    const batchId = state.tasks[0].batchId;
    await eventually(() => h.db.getHistoryRecord(batchId));
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    h.engine.removeResult(made.id);
    expect(h.engine.getState().results.find((item) => item.id === made.id)).toBeUndefined();
    expect(await h.db.getHistoryRecord(batchId)).not.toBeNull();
    expect(await h.db.getImageBlob(made.imageId)).not.toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    h.engine.removeResult("does-not-exist");
    expect(h.engine.getState().results).toHaveLength(0);
  });

  it("[ENG-14] history write failure is toasted and reported without dropping the successful result", async () => {
    const h = await bananaEngineHarness();
    vi.spyOn(h.db, "addHistoryBatch").mockRejectedValueOnce(new Error("quota exceeded"));
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest({ mode: "banana", model: "nano-banana-3" }));
    await eventually(async () => (h.reportError.mock.calls.some((call) => call[1] === "history") ? true : null));
    expect(h.engine.getState().results).toHaveLength(1);
    expect(h.engine.getState().tasks[0].status).toBe("success");
    const report = h.reportError.mock.calls.find((call) => call[1] === "history")?.[0] as ApiError;
    expect(report.code).toBe("HISTORY_WRITE_FAILED");
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error", title: "这张图没能存进历史" }));
  });
});
const CROSS_TARGET: BananaEditTarget = {
  nodeId: "node-a",
  nodeName: "节点 A",
  model: "gemini-nano-banana-3",
  modelName: "Nano Banana 3",
};
const GPT_SOURCE = {
  model: "gpt-image-2.6",
  nodeId: "node-b",
  nodeName: "节点 B",
  nodeBaseUrl: "https://b.example/v1",
};

describe("cross-model banana editing", () => {
  it("[TARGET-ENG-01] upscale and repaint use the explicit banana target for any raster source and record it", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, GPT_SOURCE);
    const frames = ["rq-cross-upscale", "rq-cross-repaint"];
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame(frames.shift() ?? "rq-extra")]));
    await h.engine.upscale(src.id, CROSS_TARGET);
    expect(h.http.calls).toHaveLength(1);
    let post = h.http.calls[0];
    expect(post.headers.get("x-api-key")).toBe("sk-a-secret");
    expect(post.headers.get("x-base-url")).toBe("https://a.example/v1");
    expect(metaOf(formOf(post))).toMatchObject({ model: CROSS_TARGET.model, quality: "4k", prompt: UPSCALE_PROMPT });
    let state = h.engine.getState();
    let made = state.results.find((item) => item.id !== src.id)!;
    expect(made).toMatchObject({ model: CROSS_TARGET.model, nodeId: "node-a", nodeName: "节点 A", nodeBaseUrl: "https://a.example/v1" });
    expect(state.tasks.at(-1)?.model).toBe(CROSS_TARGET.model);
    let batchId = state.tasks.at(-1)!.batchId;
    let record = await eventually(() => h.db.getHistoryRecord(batchId));
    expect(record.params.model).toBe(CROSS_TARGET.model);
    expect(record.results[0]).toMatchObject({ nodeId: "node-a", model: CROSS_TARGET.model });

    await h.engine.repaint(src.id, maskA, "把背景改成红色", "换色", CROSS_TARGET);
    expect(h.http.calls).toHaveLength(2);
    post = h.http.calls[1];
    expect(post.headers.get("x-api-key")).toBe("sk-a-secret");
    expect(metaOf(formOf(post))).toMatchObject({ model: CROSS_TARGET.model, prompt: "把背景改成红色" });
    expect(formOf(post).getAll("mask")).toHaveLength(1);
    state = h.engine.getState();
    made = state.results.find((item) => item.id !== src.id && item.id !== made.id)!;
    expect(made).toMatchObject({ model: CROSS_TARGET.model, nodeId: "node-a", nodeName: "节点 A" });
    batchId = state.tasks.at(-1)!.batchId;
    record = await eventually(() => h.db.getHistoryRecord(batchId));
    expect(record.params.model).toBe(CROSS_TARGET.model);
  });

  it("[TARGET-ENG-02] layerResult edits a gpt-image source through the explicit banana node and groups its layers", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, GPT_SOURCE);
    h.http.on("POST", "/api/generate", () => multiImageFrame(3, "rq-cross-layer"));
    await h.engine.layerResult(src.id, 3, CROSS_TARGET);
    expect(h.http.calls).toHaveLength(1);
    const post = h.http.calls[0];
    expect(post.headers.get("x-api-key")).toBe("sk-a-secret");
    expect(post.headers.get("x-base-url")).toBe("https://a.example/v1");
    expect(metaOf(formOf(post))).toMatchObject({ model: CROSS_TARGET.model });
    expect(formOf(post).getAll("image")).toHaveLength(1);
    const state = h.engine.getState();
    const layers = state.results.filter((item) => item.id !== src.id);
    expect(layers).toHaveLength(3);
    expect(layers.every((item) => item.model === CROSS_TARGET.model && item.nodeId === "node-a" && item.nodeName === "节点 A")).toBe(true);
    expect(new Set(layers.map((item) => item.groupKey)).size).toBe(1);
    expect(layers[0].groupLabel).toBe("分层 · 3 张");
    expect(state.tasks.at(-1)?.status).toBe("success");
  });

  it("[TARGET-ENG-03] rejects invalid explicit targets without falling back to the source model or node", async () => {
    const h = await bananaEngineHarness();
    const src = await seedBananaResult(h.engine, h.db, GPT_SOURCE);
    await expect(h.engine.upscale(src.id, { ...CROSS_TARGET, model: "nano-banana-2" })).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    await expect(h.engine.layerResult(src.id, 3, { ...CROSS_TARGET, nodeId: "gone" })).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    useConfigStore.setState({ profiles: [{ ...PROFILE_A, apiKey: "   " }, PROFILE_B] });
    await expect(h.engine.repaint(src.id, maskA, "改色", undefined, CROSS_TARGET)).rejects.toMatchObject({ code: "AUTH_MISSING_KEY" });
    expect(h.http.calls).toHaveLength(0);
  });
});

describe("uploaded-reference layering", () => {
  const reference: ReferenceItem = {
    ...makeRef(1), id: "ref-layer", width: 600, height: 400, previewUrl: "blob:ref-layer", fileName: "参考图.png",
  };

  it("[EDIT-19] layerReference sends only the uploaded reference and groups the returned layers", async () => {
    const h = await bananaEngineHarness();
    useSettingsStore.setState({ references: [reference], primaryRefId: null });
    h.http.on("POST", "/api/generate", () => multiImageFrame(3, "rq-ref-layer"));
    await h.engine.layerReference({ reference, model: "nano-banana-3", count: 3, quality: "4k" });
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    const post = h.http.calls.find((call) => call.method === "POST")!;
    expect(post.headers.get("x-api-key")).toBe("sk-b-secret");
    const form = formOf(post);
    const meta = metaOf(form);
    expect(meta).toMatchObject({ model: "nano-banana-3", prompt: buildLayerDecomposePrompt(3), quality: "4k", size: "auto", banana: { transparent: true, svgLayer: false } });
    const images = form.getAll("image") as File[];
    expect(images).toHaveLength(1);
    expect(new Uint8Array(await images[0].arrayBuffer())).toEqual(new Uint8Array(await reference.blob.arrayBuffer()));
    expect(form.getAll("mask")).toHaveLength(0);
    const founders = h.engine.getState().results;
    expect(founders).toHaveLength(3);
    expect(founders.every((item) => item.model === "nano-banana-3" && item.nodeId === "node-b" && item.nodeName === "节点 B")).toBe(true);
    expect(new Set(founders.map((item) => item.groupKey)).size).toBe(1);
    expect(founders[0].groupLabel).toBe("分层 · 3 张");
    expect(useSettingsStore.getState().references).toEqual([reference]);
  });

  it("[EDIT-19] layerReference refuses a non-full model or missing key before claiming or fetching", async () => {
    const h = await bananaEngineHarness();
    await expect(h.engine.layerReference({ reference, model: "nano-banana-2", count: 3, quality: "2k" })).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    const profiles = useConfigStore.getState().profiles.map((profile) => profile.id === "node-b" ? { ...profile, apiKey: "   " } : profile);
    useConfigStore.setState({ profiles });
    await expect(h.engine.layerReference({ reference, model: "nano-banana-3", count: 3, quality: "2k" })).rejects.toMatchObject({ code: "AUTH_MISSING_KEY" });
    expect(h.http.calls).toHaveLength(0);
    expect(h.engine.getState().tasks).toHaveLength(0);
    expect(await h.db.listActiveInFlight(90_000, h.now())).toHaveLength(0);
  });
});
