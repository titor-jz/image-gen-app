import { afterEach, describe, expect, it, vi } from "vitest";
import * as httpModule from "@/lib/server/http";
import { HttpError } from "@/lib/server/http";
import type { HttpClient, HttpRequestInit, HttpResponse } from "@/lib/server/http";
import { ApiError, ERROR_STATUS, getErrorMessage } from "@/lib/core/errors";
import {
  beginStandardGeneration,
  runStandardGeneration,
  streamNdjson,
  toErrorFrame,
} from "@/lib/server/generate";
import type { GenerateInput, GenerateMeta, GenerationContext } from "@/lib/server/generate";
import { perfLatencyBudget, percentile95, reportPerf } from "../helpers/perf-report";

vi.mock("@/lib/server/http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/http")>();
  return { ...actual, buildMultipart: vi.fn(actual.buildMultipart) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

type Reply = {
  status?: number;
  json?: unknown;
  text?: string;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  error?: unknown;
  hang?: boolean;
};

const encoder = new TextEncoder();
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64");
const IMAGE_ONE = "https://cdn.example.com/out-1.png";

function mockHttp(replies: Reply[]): {
  http: HttpClient;
  calls: Array<{ url: string; init: HttpRequestInit }>;
} {
  const calls: Array<{ url: string; init: HttpRequestInit }> = [];
  let cursor = 0;
  const request = vi.fn(async (url: string, init: HttpRequestInit): Promise<HttpResponse> => {
    calls.push({ url, init });
    const reply = replies[cursor++];
    if (!reply) throw new Error("unexpected http request: " + url);
    if (reply.hang) {
      return await new Promise<HttpResponse>((_, reject) => {
        const onAbort = () => reject(new HttpError("ABORTED"));
        if (init.signal?.aborted) onAbort();
        else init.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (reply.error !== undefined) throw reply.error;
    const text = reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json));
    return {
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
      bytes: reply.bytes ?? encoder.encode(text),
    };
  });
  const http = {
    request,
    stream: vi.fn(async () => { throw new Error("stream should not be called"); }),
    multipart: vi.fn(async () => { throw new Error("multipart should not be called"); }),
    close: vi.fn(async () => {}),
  } as unknown as HttpClient;
  return { http, calls };
}

function ctx(http: HttpClient, extra: Partial<GenerationContext> = {}): GenerationContext {
  return {
    env: {},
    http,
    upstream: {
      apiKey: "sk-test-key",
      baseURL: "https://upstream.example/v1",
      proxyUrl: "http://127.0.0.1:7890",
      usingServerKey: false,
    },
    now: () => 1_000,
    signal: new AbortController().signal,
    ...extra,
  };
}

interface InputOverrides {
  prompt?: string;
  quality?: GenerateMeta["quality"];
  size?: string;
  format?: GenerateMeta["outputFormat"];
  model?: string;
  mode?: GenerateMeta["mode"];
  asyncMode?: GenerateMeta["asyncMode"];
  refLabels?: number[];
  primaryRef?: number | null;
  images?: GenerateInput["images"];
  mask?: GenerateInput["mask"];
}

function input(overrides: InputOverrides = {}): GenerateInput {
  return {
    meta: {
      mode: overrides.mode ?? "standard",
      prompt: overrides.prompt ?? "猫",
      model: overrides.model ?? "gpt-image-2",
      size: overrides.size ?? "1:1",
      quality: overrides.quality ?? "1k",
      outputFormat: overrides.format ?? "static",
      refLabels: overrides.refLabels ?? [],
      primaryRef: overrides.primaryRef ?? null,
      asyncMode: overrides.asyncMode ?? "auto",
    },
    images: overrides.images ?? [],
    ...(overrides.mask ? { mask: overrides.mask } : {}),
  };
}

function img(name = "ref.png", bytes: number[] = [1, 2, 3, 4], mime = "image/png") {
  return { filename: name, mime, bytes: new Uint8Array(bytes) };
}

async function rejectionFrom(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected an ApiError rejection");
}

function parseBodyText(body: string | Uint8Array | undefined): string {
  return typeof body === "string" ? body : new TextDecoder().decode(body);
}

function jsonBody(call: { init: HttpRequestInit }): Record<string, unknown> {
  return JSON.parse(call.init.body as string) as Record<string, unknown>;
}

describe("runStandardGeneration", () => {
  it("[SRV-08] submits async text JSON and returns task id with submission request id", async () => {
    const { http, calls } = mockHttp([
      { json: { data: { task_id: "task-1" } }, headers: { "x-oneapi-request-id": "req-1" } },
    ]);
    const out = await runStandardGeneration(input({ prompt: "猫", quality: "4k", size: "16:9" }), ctx(http));
    expect(out).toEqual({ kind: "async", taskId: "task-1", requestId: "req-1" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://upstream.example/v1/images/generations/async");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers?.["Authorization"]).toBe("Bearer sk-test-key");
    expect(calls[0].init.headers?.["Content-Type"]).toContain("application/json");
    expect(calls[0].init.proxyUrl).toBe("http://127.0.0.1:7890");
    expect(calls[0].init.signal).toBeDefined();
    const body = jsonBody(calls[0]);
    expect(body).toMatchObject({
      model: "gpt-image-2",
      prompt: "猫",
      size: "3840x2160",
      quality: "high",
      response_format: "url",
    });
    expect(body).not.toHaveProperty("output_format");
    expect(Object.keys(body)).toEqual(["model", "prompt", "size", "quality", "response_format"]);
  });

  it("accepts top-level task_id and falls back to other request id headers", async () => {
    const { http } = mockHttp([{ json: { task_id: "task-top" }, headers: { "x-request-id": "req-2" } }]);
    const out = await runStandardGeneration(input(), ctx(http));
    expect(out).toEqual({ kind: "async", taskId: "task-top", requestId: "req-2" });
  });

  it("[SRV-11] accepts direct image response from async endpoint and includes quality", async () => {
    const { http, calls } = mockHttp([
      { json: { data: [{ b64_json: "aGVsbG8=", mime_type: "image/png" }] } },
    ]);
    const out = await runStandardGeneration(input({ prompt: "猫", quality: "4k", size: "16:9" }), ctx(http));
    expect(out).toMatchObject({ kind: "images" });
    expect(calls).toHaveLength(1);
    expect(calls[0].init.body).toContain('"quality":"high"');
  });

  it("[SRV-11] asyncMode skip sends sync text JSON with quality and maps image bytes", async () => {
    const { http, calls } = mockHttp([
      { json: { data: [{ b64_json: PNG_B64 }] }, headers: { "x-oneapi-request-id": "sync-req" } },
    ]);
    const out = await runStandardGeneration(
      input({ prompt: "猫", quality: "4k", size: "16:9", asyncMode: "skip" }),
      ctx(http),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://upstream.example/v1/images/generations");
    const body = jsonBody(calls[0]);
    expect(body.quality).toBe("high");
    expect(body.size).toBe("3840x2160");
    expect(out).toEqual({ kind: "images", images: [{ b64_json: PNG_B64, mime: "image/png" }], requestId: "sync-req" });
  });

  it("[SRV-08] maps 401/403/413 without falling back and maps 422 detail with hint", async () => {
    for (const [status, code] of [[401, "AUTH_INVALID_KEY"], [403, "AUTH_FORBIDDEN"], [413, "REQ_BODY_TOO_LARGE"]] as const) {
      const { http, calls } = mockHttp([{ status, json: { error: { message: "denied" } } }]);
      const err = await rejectionFrom(runStandardGeneration(input(), ctx(http)));
      expect(err.code).toBe(code);
      expect(err.status).toBe(ERROR_STATUS[code]);
      expect(calls).toHaveLength(1);
    }
    const { http } = mockHttp([
      { status: 422, json: { error: { message: "  size   unsupported\n  try 2k " } } },
    ]);
    const err = await rejectionFrom(runStandardGeneration(input(), ctx(http)));
    expect(err.code).toBe("GEN_UPSTREAM_FAILED");
    expect(err.details).toContain("422 size unsupported try 2k");
    expect(err.details).toContain("该节点/Key 可能不支持这个画幅档位");
    expect(err.details).not.toContain("\n");
    expect(err.details!.length).toBeLessThanOrEqual(300);
  });

  it("extracts plain-text error details and truncates to 300 chars", async () => {
    const { http } = mockHttp([{ status: 500, text: "  upstream \n exploded \t now " + "x".repeat(500) }]);
    const err = await rejectionFrom(runStandardGeneration(input(), ctx(http)));
    expect(err.code).toBe("GEN_UPSTREAM_FAILED");
    expect(err.details!.startsWith("500 upstream exploded now xxxx")).toBe(true);
    expect(err.details!.length).toBeLessThanOrEqual(300);
    expect(err.details!.includes("\n")).toBe(false);
  });

  it("maps HttpError NETWORK/TIMEOUT/ABORTED/TOO_LARGE on the async probe", async () => {
    const network = await rejectionFrom(runStandardGeneration(input(), ctx(mockHttp([{ error: new HttpError("NETWORK", "secret internal detail") }]).http)));
    expect(network.code).toBe("GEN_UPSTREAM_NETWORK");
    expect(network.message).not.toContain("secret internal detail");

    const timeout = await rejectionFrom(runStandardGeneration(input(), ctx(mockHttp([{ error: new HttpError("TIMEOUT") }]).http)));
    expect(timeout.code).toBe("TASK_TIMEOUT");
    expect(timeout.status).toBe(504);
    expect(timeout.details).toContain("GEN_TIMEOUT_MS");

    const tooLarge = await rejectionFrom(runStandardGeneration(input(), ctx(mockHttp([{ error: new HttpError("TOO_LARGE") }]).http)));
    expect(tooLarge.code).toBe("GEN_UPSTREAM_BAD_RESPONSE");

    const aborted = new HttpError("ABORTED");
    await expect(runStandardGeneration(input(), ctx(mockHttp([{ error: aborted }]).http))).rejects.toBe(aborted);
  });

  it("[SRV-34] 2xx without task id or images throws GEN_UPSTREAM_NO_TASK_ID and does not fall back", async () => {
    const { http, calls } = mockHttp([{ json: { data: {} } }]);
    const err = await rejectionFrom(runStandardGeneration(input(), ctx(http)));
    expect(err.code).toBe("GEN_UPSTREAM_NO_TASK_ID");
    expect(calls).toHaveLength(1);
  });

  it("treats malformed async 2xx JSON as GEN_UPSTREAM_BAD_RESPONSE", async () => {
    const { http } = mockHttp([{ text: "not-json" }]);
    const err = await rejectionFrom(runStandardGeneration(input(), ctx(http)));
    expect(err.code).toBe("GEN_UPSTREAM_BAD_RESPONSE");
  });

  it("404 falls back once to /images/generations and reuses the exact JSON body string", async () => {
    const { http, calls } = mockHttp([
      { status: 404, text: "not found" },
      { json: { data: [{ b64_json: PNG_B64 }] } },
    ]);
    const out = await runStandardGeneration(input(), ctx(http));
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://upstream.example/v1/images/generations/async");
    expect(calls[1].url).toBe("https://upstream.example/v1/images/generations");
    expect(calls[1].init.body).toBe(calls[0].init.body);
    expect(out).toMatchObject({ kind: "images" });
  });

  it("405 also falls back once to the sync endpoint", async () => {
    const { http, calls } = mockHttp([{ status: 405 }, { json: { data: [{ b64_json: PNG_B64 }] } }]);
    const out = await runStandardGeneration(input({ images: [img()] }), ctx(http));
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe("https://upstream.example/v1/images/edits");
    expect(out.kind).toBe("images");
  });

  it("[SRV-27][P-09] async 404 falls back to edits with one multipart build and one byte buffer", async () => {
    const spy = vi.mocked(httpModule.buildMultipart);
    const { http, calls } = mockHttp([
      { status: 404 },
      { json: { data: [{ b64_json: PNG_B64, mime_type: "image/png" }] } },
    ]);
    const given = input({
      images: [img("first.png"), img("second.jpg", [5, 6, 7], "image/jpeg")],
      refLabels: [2, 1],
      primaryRef: 1,
      prompt: "只修改图1",
    });
    const out = await runStandardGeneration(given, ctx(http));
    expect(out).toMatchObject({ kind: "images" });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://upstream.example/v1/images/generations/async");
    expect(calls[1].url).toBe("https://upstream.example/v1/images/edits");
    expect(calls[0].init.body).toBeInstanceOf(Uint8Array);
    expect(calls[1].init.body).toBe(calls[0].init.body);
    expect(calls[0].init.headers?.["Content-Type"]).toBe(calls[1].init.headers?.["Content-Type"]);
    expect(spy).toHaveBeenCalledTimes(1);

    const bigBytes = new Uint8Array(4 * 1024 * 1024);
    bigBytes.set(PNG_BYTES);
    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const { http: bigHttp } = mockHttp([{ json: { data: { task_id: "t-big-" + i } } }]);
      const before = spy.mock.calls.length;
      const startedAt = performance.now();
      await runStandardGeneration(
        input({
          images: [{ filename: "big.png", mime: "image/png", bytes: bigBytes }],
          refLabels: [1],
          prompt: "大图",
        }),
        ctx(bigHttp),
      );
      samples.push(performance.now() - startedAt);
      expect(spy.mock.calls.length - before).toBe(1);
    }
    const p95Ms = percentile95(samples);
    reportPerf("P-09", {
      p95Ms: Number(p95Ms.toFixed(3)),
      bodyReads: 1,
      inputBytes: bigBytes.byteLength,
      samplesMs: samples.map((n) => Number(n.toFixed(3))),
    });
    expect(p95Ms).toBeLessThanOrEqual(perfLatencyBudget(30));
  });

  it("builds multipart async edits in legacy order with charset, legend and ordered images", async () => {
    const { http, calls } = mockHttp([{ json: { data: { task_id: "t" } } }]);
    const given = input({
      prompt: "把背景变成蓝色 只修改图4",
      quality: "2k",
      size: "16:9",
      images: [img("a.png"), img("b.png", [9, 8, 7, 6], "image/jpeg")],
      refLabels: [2, 4],
      primaryRef: 4,
    });
    await runStandardGeneration(given, ctx(http));
    const body = parseBodyText(calls[0].init.body);
    const indexOf = (part: string) => body.indexOf(part);
    expect(indexOf('name="model"')).toBeLessThan(indexOf('name="prompt"'));
    expect(indexOf('name="prompt"')).toBeLessThan(indexOf('name="size"'));
    expect(indexOf('name="size"')).toBeLessThan(indexOf('name="quality"'));
    expect(indexOf('name="quality"')).toBeLessThan(indexOf('name="response_format"'));
    expect(indexOf('name="response_format"')).toBeLessThan(indexOf('name="image"'));
    expect(body).toContain("Content-Type: text/plain; charset=utf-8");
    expect(body).toContain("参考图按上传顺序编号：第1张=图2，第2张=图4。提示词中的「图N」即指编号为图N的那张参考图。");
    expect(body).toContain("本次只需要修改图4（第2张），其余参考图只作参考，保持原样不要修改。");
    expect(body).toContain('name="image"; filename="image_1.png"');
    expect(body).toContain('name="image"; filename="image_2.png"');
    expect(body).toContain("2560x1440");
    expect(body).toContain("response_format");
  });

  it("[SRV-07] validates only meta.prompt length (legend does not count)", async () => {
    const prompt = "猫".repeat(1000);
    const { http, calls } = mockHttp([{ json: { data: { task_id: "t" } } }]);
    const images = Array.from({ length: 2 }, (_, i) => img("ref-" + i + ".png"));
    const out = await runStandardGeneration(
      input({ prompt, images, refLabels: [1, 2] }),
      ctx(http),
    );
    expect(out.kind).toBe("async");
    const body = parseBodyText(calls[0].init.body);
    expect(body.length).toBeGreaterThan(2000);
    expect(body).toContain(prompt);
    expect(body).toContain("参考图按上传顺序编号：");
  });

  it("validates common rules defensively before any upstream call", async () => {
    const cases: Array<[GenerateInput, string]> = [
      [input({ prompt: "   " }), "REQ_MISSING_PROMPT"],
      [input({ prompt: "x".repeat(2001) }), "REQ_PROMPT_TOO_LONG"],
      [input({ format: "svg", model: "gpt-image-2.6", images: [img()] }), "REQ_BAD_FORMAT"],
      [input({ mask: { mime: "image/png", bytes: new Uint8Array([1]) } }), "REQ_BAD_FORMAT"],
      [input({ images: Array.from({ length: 9 }, (_, i) => img(i + ".png")) }), "REQ_BAD_FORMAT"],
    ];
    for (const [given, code] of cases) {
      const { http, calls } = mockHttp([]);
      const err = await rejectionFrom(runStandardGeneration(given, ctx(http)));
      expect(err.code).toBe(code);
      expect(calls).toHaveLength(0);
    }
  });

  it("drops malformed labels and a primaryRef missing from labels (no legend)", async () => {
    const { http, calls } = mockHttp([{ json: { data: { task_id: "t" } } }]);
    const badLabels = input({ images: [img(), img()], refLabels: [1], primaryRef: 1, prompt: "猫" });
    await runStandardGeneration(badLabels, ctx(http));
    const badPrompt = parseBodyText(calls[0].init.body);
    expect(badPrompt).toContain("猫");
    expect(badPrompt).not.toContain("参考图按上传顺序编号：");

    const strayPrimary = input({ images: [img(), img()], refLabels: [1, 2], primaryRef: 9, prompt: "猫" });
    const second = mockHttp([{ json: { data: { task_id: "t" } } }]);
    await runStandardGeneration(strayPrimary, ctx(second.http));
    const prompt = parseBodyText(second.calls[0].init.body);
    expect(prompt).toContain("参考图按上传顺序编号：");
    expect(prompt).not.toContain("本次只需要修改");
    expect(prompt).toContain("猫");
  });

  it("passes SVG output_format and GIF 1024 size + exact prompt wrapping", async () => {
    const svg = mockHttp([{ json: { data: { task_id: "s" } } }]);
    await runStandardGeneration(
      input({ format: "svg", model: "gpt-image-2.6", prompt: "一只猫" }),
      ctx(svg.http),
    );
    expect(jsonBody(svg.calls[0]).output_format).toBe("svg");

    const gif = mockHttp([{ json: { data: { task_id: "g" } } }]);
    await runStandardGeneration(
      input({ format: "gif", model: "gpt-image-2.6-flare", size: "16:9", quality: "4k", prompt: "小猫跑" }),
      ctx(gif.http),
    );
    const gifBody = jsonBody(gif.calls[0]);
    expect(gifBody.size).toBe("1024x1024");
    expect(gifBody.prompt).toBe("生成无缝循环的GIF动图：小猫跑，画面包含持续的循环动态动作，帧与帧之间连续变化");
  });

  it("sync edits multipart keeps quality/size and ordered files via async-mode skip", async () => {
    const { http, calls } = mockHttp([
      { json: { data: [{ b64_json: PNG_B64 }] }, headers: { "x-oneapi-request-id": "sync-req" } },
    ]);
    const out = await runStandardGeneration(
      input({
        asyncMode: "skip",
        images: [img("one.png"), img("two.png")],
        quality: "2k",
        size: "16:9",
        model: "gpt-image-2.6",
      }),
      ctx(http),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://upstream.example/v1/images/edits");
    const body = parseBodyText(calls[0].init.body);
    expect(body).toContain("name=\"quality\"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nmedium\r\n");
    expect(body).toContain("name=\"size\"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n2560x1440\r\n");
    expect(body).toContain('filename="image_1.png"');
    expect(body.indexOf('filename="image_1.png"')).toBeLessThan(body.indexOf('filename="image_2.png"'));
    expect(out).toMatchObject({ kind: "images", requestId: "sync-req" });
  });
});

describe("sync image URL download", () => {
  it("[SRV-34] rejects URLs that fail the guard without calling http or leaking the URL", async () => {
    const { http, calls } = mockHttp([
      { status: 404 },
      { json: { data: [{ url: "http://169.254.169.254/latest/meta-data" }] } },
    ]);
    const err = await rejectionFrom(runStandardGeneration(input(), ctx(http)));
    expect(err.code).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect(err.details ?? "").not.toContain("169.254.169.254");
    expect(calls).toHaveLength(2);
  });

  it("[SRV-34] downloads URL without credentials, sniffs MIME and returns base64", async () => {
    const { http, calls } = mockHttp([
      { status: 404 },
      { json: { data: [{ url: IMAGE_ONE }] }, headers: { "x-oneapi-request-id": "sync-id" } },
      { bytes: PNG_BYTES, headers: { "content-type": "image/png" } },
    ]);
    const out = await runStandardGeneration(input(), ctx(http));
    expect(calls).toHaveLength(3);
    expect(calls[2].url).toBe(IMAGE_ONE);
    expect(calls[2].init.method).toBe("GET");
    const headers = calls[2].init.headers ?? {};
    const keys = Object.keys(headers).map((k) => k.toLowerCase());
    for (const forbidden of ["authorization", "x-api-key", "x-goog-api-key", "cookie"]) {
      expect(keys).not.toContain(forbidden);
    }
    expect(headers["accept"] ?? headers["Accept"]).toBe("image/*");
    expect(out).toEqual({
      kind: "images",
      images: [{ b64_json: PNG_B64, mime: "image/png" }],
      requestId: "sync-id",
    });
  });

  it("[SRV-34] download non-2xx becomes TASK_DOWNLOAD_FAILED", async () => {
    const { http } = mockHttp([
      { status: 404 },
      { json: { data: [{ url: IMAGE_ONE }] } },
      { status: 502, text: "gateway" },
    ]);
    const err = await rejectionFrom(runStandardGeneration(input(), ctx(http)));
    expect(err.code).toBe("TASK_DOWNLOAD_FAILED");
  });

  it("[SRV-34] download network/too-large errors become TASK_DOWNLOAD_FAILED", async () => {
    for (const error of [new HttpError("NETWORK", "secret host"), new HttpError("TOO_LARGE"), new HttpError("TIMEOUT")]) {
      const { http } = mockHttp([
        { status: 404 },
        { json: { data: [{ url: IMAGE_ONE }] } },
        { error },
      ]);
      const err = await rejectionFrom(runStandardGeneration(input(), ctx(http)));
      expect(err.code).toBe("TASK_DOWNLOAD_FAILED");
      expect(err.message).not.toContain("secret host");
    }
  });

  it("falls back to upstream image/* header only when sniff is inconclusive; otherwise rejects", async () => {
    const { http } = mockHttp([
      { status: 404 },
      { json: { data: [{ url: IMAGE_ONE }] } },
      { text: "unknown bytes", headers: { "content-type": "image/avif" } },
    ]);
    const out = await runStandardGeneration(input(), ctx(http));
    expect(out).toMatchObject({ kind: "images", images: [{ mime: "image/avif" }] });

    const bad = mockHttp([
      { status: 404 },
      { json: { data: [{ url: IMAGE_ONE }] } },
      { text: "not an image", headers: { "content-type": "text/plain" } },
    ]);
    const err = await rejectionFrom(runStandardGeneration(input(), ctx(bad.http)));
    expect(err.code).toBe("GEN_UPSTREAM_BAD_RESPONSE");
  });

  it("[SRV-34] sync 2xx with neither b64 nor url throws GEN_UPSTREAM_NO_TASK_ID", async () => {
    const { http } = mockHttp([{ json: { data: [{}] } }]);
    const err = await rejectionFrom(runStandardGeneration(input({ asyncMode: "skip" }), ctx(http)));
    expect(err.code).toBe("GEN_UPSTREAM_NO_TASK_ID");
  });
});

describe("toErrorFrame", () => {
  it("[SRV-13] ApiError maps status from ERROR_STATUS and keeps message/details", () => {
    const err = new ApiError("GEN_UPSTREAM_FAILED", "  a\n b ");
    const frame = toErrorFrame(err);
    expect(frame.type).toBe("error");
    expect(frame.status).toBe(ERROR_STATUS.GEN_UPSTREAM_FAILED);
    expect(frame.error.status).toBe(frame.status);
    expect(frame.error.code).toBe("GEN_UPSTREAM_FAILED");
    expect(frame.error.details).toBe("a b");
    expect(frame.error.message).toBe(err.message);
    expect(frame.error.message).toBe(getErrorMessage("GEN_UPSTREAM_FAILED", "a b"));
  });

  it("omits details when absent and maps HttpError codes", () => {
    const noDetails = toErrorFrame(new ApiError("TASK_TIMEOUT"));
    expect(noDetails).toEqual({
      type: "error",
      status: 504,
      error: { code: "TASK_TIMEOUT", message: getErrorMessage("TASK_TIMEOUT"), status: 504 },
    });
    const network = toErrorFrame(new HttpError("NETWORK", "secret internal url"));
    expect(network.error.code).toBe("GEN_UPSTREAM_NETWORK");
    expect(network.status).toBe(502);
    expect(JSON.stringify(network)).not.toContain("secret");
    const timeout = toErrorFrame(new HttpError("TIMEOUT"));
    expect(timeout.error.code).toBe("TASK_TIMEOUT");
    expect(timeout.status).toBe(504);
    const tooLarge = toErrorFrame(new HttpError("TOO_LARGE"));
    expect(tooLarge.error.code).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect(tooLarge.status).toBe(502);
  });

  it("rethrows ABORTED and hides unknown error details", () => {
    const aborted = new HttpError("ABORTED");
    expect(() => toErrorFrame(aborted)).toThrow(aborted);
    const frame = toErrorFrame(new Error("sk-secret-token at 10.0.0.1"));
    expect(frame.error.code).toBe("UNKNOWN");
    expect(frame.status).toBe(500);
    expect(JSON.stringify(frame)).not.toContain("secret");
    expect(frame.error.details).toBeUndefined();
  });
});

describe("streamNdjson", () => {
  it("[SRV-05][P-10] streams heartbeats, emits result and aborts produce on cancel", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    let seen: AbortSignal | undefined;
    const res = streamNdjson(
      async (signal) => {
        seen = signal;
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
        return { images: [] };
      },
      { requestSignal: ac.signal, heartbeatMs: 1000 },
    );
    expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const reader = res.body!.getReader();
    await vi.advanceTimersByTimeAsync(1000);
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe('{"type":"heartbeat"}\n');
    await reader.cancel();
    ac.abort();
    await vi.runOnlyPendingTimersAsync();
    expect(seen?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("[P-10] measures first byte, result frame and abort latencies", async () => {
    const ac = new AbortController();
    const startedAt = performance.now();
    const res = streamNdjson(
      async (signal) => {
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        );
        return { images: [] };
      },
      { requestSignal: ac.signal, heartbeatMs: 60_000 },
    );
    const reader = res.body!.getReader();
    const first = await reader.read();
    const firstByteMs = performance.now() - startedAt;
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe('{"type":"heartbeat"}\n');
    await reader.cancel();

    const ac2 = new AbortController();
    let resolveOutcome!: (value: { images: never[] }) => void;
    const res2 = streamNdjson(
      () => new Promise<{ images: never[] }>((resolve) => { resolveOutcome = resolve; }),
      { requestSignal: ac2.signal, heartbeatMs: 60_000 },
    );
    const reader2 = res2.body!.getReader();
    await reader2.read();
    const resultStartedAt = performance.now();
    resolveOutcome({ images: [] });
    const frame = await reader2.read();
    const resultFrameMs = performance.now() - resultStartedAt;
    expect(new TextDecoder().decode(frame.value)).toContain('"type":"result"');
    await reader2.cancel();

    const ac3 = new AbortController();
    let resolveAborted!: () => void;
    const aborted = new Promise<void>((resolve) => { resolveAborted = resolve; });
    const res3 = streamNdjson(
      (signal) => {
        signal.addEventListener("abort", () => resolveAborted());
        return new Promise<{ images: never[] }>(() => {});
      },
      { requestSignal: ac3.signal, heartbeatMs: 60_000 },
    );
    const reader3 = res3.body!.getReader();
    await reader3.read();
    const abortStartedAt = performance.now();
    await reader3.cancel();
    await aborted;
    const abortMs = performance.now() - abortStartedAt;

    reportPerf("P-10", {
      firstByteMs: Number(firstByteMs.toFixed(3)),
      resultFrameMs: Number(resultFrameMs.toFixed(3)),
      abortMs: Number(abortMs.toFixed(3)),
    });
    expect(firstByteMs).toBeLessThanOrEqual(perfLatencyBudget(20));
    expect(resultFrameMs).toBeLessThanOrEqual(perfLatencyBudget(50));
    expect(abortMs).toBeLessThanOrEqual(perfLatencyBudget(200));
  });

  it("emits a result line with request_id and clears timers", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const res = streamNdjson(
      async () => ({ images: [{ b64_json: "aGVsbG8=", mime: "image/png" }], requestId: "req-9" }),
      { requestSignal: ac.signal, heartbeatMs: 1000 },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    const text = await res.text();
    const lines = text.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0]).toEqual({ type: "heartbeat" });
    expect(lines.at(-1)).toEqual({
      type: "result",
      images: [{ b64_json: "aGVsbG8=", mime: "image/png" }],
      request_id: "req-9",
    });
  });

  it("emits an error frame whose outer status equals error.status, then closes", async () => {
    const ac = new AbortController();
    const res = streamNdjson(
      async () => { throw new ApiError("AUTH_INVALID_KEY"); },
      { requestSignal: ac.signal, heartbeatMs: 60_000 },
    );
    const text = await res.text();
    const frames = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(frames[0]).toEqual({ type: "heartbeat" });
    const errorFrame = frames.at(-1) as { type: string; status: number; error: { status: number; code: string } };
    expect(errorFrame.type).toBe("error");
    expect(errorFrame.status).toBe(401);
    expect(errorFrame.status).toBe(errorFrame.error.status);
    expect(errorFrame.error.code).toBe("AUTH_INVALID_KEY");
  });

  it("clears timers on error and never emits an error frame after request abort", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const res = streamNdjson(
      async () => { throw new ApiError("UNKNOWN"); },
      { requestSignal: ac.signal, heartbeatMs: 1000 },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    const text = await res.text();
    expect(text).toContain('"type":"error"');

    const pending = new AbortController();
    const res2 = streamNdjson(
      async (signal) => {
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new HttpError("ABORTED"))));
        return { images: [] };
      },
      { requestSignal: pending.signal, heartbeatMs: 1000 },
    );
    const reader = res2.body!.getReader();
    await reader.read();
    pending.abort();
    const after = await reader.read();
    expect(after.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reader.cancel resolves promptly, aborts the signal, and leaves no timers", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    let aborted = false;
    const res = streamNdjson(
      async (signal) => {
        signal.addEventListener("abort", () => { aborted = true; });
        await new Promise(() => {});
        return { images: [] };
      },
      { requestSignal: ac.signal, heartbeatMs: 1000 },
    );
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never calls produce when requestSignal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const produce = vi.fn(async () => ({ images: [] }));
    const res = streamNdjson(produce, { requestSignal: ac.signal });
    expect(produce).not.toHaveBeenCalled();
    await res.text();
  });
});

describe("beginStandardGeneration (T14 helper)", () => {
  it("returns an async outcome without running a sync fallback", async () => {
    const { http, calls } = mockHttp([{ json: { data: { task_id: "t-9" } } }]);
    const started = await beginStandardGeneration(input(), ctx(http));
    expect(started).toEqual({ kind: "async", taskId: "t-9" });
    expect(calls).toHaveLength(1);
  });

  it("returns a sync continuation that reuses the assembled body and honours the stream abort signal", async () => {
    const { http, calls } = mockHttp([{ status: 404 }, { hang: true }]);
    const ac = new AbortController();
    const started = await beginStandardGeneration(
      input({ images: [img()], prompt: "改图" }),
      ctx(http, { signal: ac.signal }),
    );
    expect(started.kind).toBe("sync");
    if (started.kind !== "sync") throw new Error("expected sync");
    const res = streamNdjson(started.run, { requestSignal: ac.signal, heartbeatMs: 1000 });
    const reader = res.body!.getReader();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].url).toBe("https://upstream.example/v1/images/edits");
    expect(calls[1].init.body).toBe(calls[0].init.body);
    await reader.cancel();
    expect(calls[1].init.signal?.aborted).toBe(true);
  });
});
