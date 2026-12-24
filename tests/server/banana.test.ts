import { afterEach, describe, expect, it, vi } from "vitest";
import { bananaNativeUrl, buildBananaPayload } from "@/lib/core/banana";
import { ApiError, ERROR_STATUS } from "@/lib/core/errors";
import { assembleBananaPrompt } from "@/lib/core/prompts";
import type { GenerateInput, GenerateMeta } from "@/lib/core/schema";
import {
  buildBananaPayloadFor,
  runBananaGeneration,
  streamNdjson,
  toErrorFrame,
} from "@/lib/server/generate";
import type { GenerationContext } from "@/lib/server/generate";
import { DEFAULT_MAX_RESPONSE_BYTES, HttpError } from "@/lib/server/http";
import type { HttpClient, HttpRequestInit, HttpResponse } from "@/lib/server/http";
import { resolveUpstream } from "@/lib/server/upstream";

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
const decoder = new TextDecoder();
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64");
const JPEG_BYTES = new Uint8Array([255, 216, 255, 224]);
const JPEG_B64 = Buffer.from(JPEG_BYTES).toString("base64");
const NO_IMAGE_DETAIL = "上游返回成功但没有图片（promptFeedback 可能拦截了这次请求）";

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

interface BananaOverrides {
  prompt?: string;
  model?: string;
  size?: string;
  quality?: GenerateMeta["quality"];
  outputFormat?: GenerateMeta["outputFormat"];
  refLabels?: number[];
  banana?: GenerateMeta["banana"];
  images?: GenerateInput["images"];
  mask?: GenerateInput["mask"];
}

function bananaInput(overrides: BananaOverrides = {}): GenerateInput {
  const { banana, images, mask, ...metaOverrides } = overrides;
  const meta: GenerateMeta = {
    mode: "banana",
    prompt: "猫",
    model: "nano-banana-3",
    size: "1:1",
    quality: "1k",
    outputFormat: "static",
    refLabels: [],
    primaryRef: null,
    asyncMode: "auto",
    ...metaOverrides,
  };
  if (banana !== undefined) meta.banana = banana;
  return { meta, images: images ?? [], ...(mask ? { mask } : {}) };
}

function img(name = "ref.png", bytes: Uint8Array = PNG_BYTES, mime = "image/png") {
  return { filename: name, mime, bytes: new Uint8Array(bytes) };
}

function syncRejection(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected an ApiError throw");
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

interface PayloadShape {
  contents: Array<{ parts: Array<Record<string, unknown>> }>;
  generationConfig: { imageConfig: Record<string, unknown> };
}

function payloadOf(input: GenerateInput): PayloadShape {
  return buildBananaPayloadFor(input) as unknown as PayloadShape;
}

function promptTextOf(input: GenerateInput): string {
  const text = payloadOf(input).contents[0].parts[0].text;
  return typeof text === "string" ? text : "";
}

function imageConfigOf(input: GenerateInput): Record<string, unknown> {
  return payloadOf(input).generationConfig.imageConfig;
}

function successPayload(parts: unknown[] = [{ inlineData: { data: PNG_B64, mimeType: "image/png" } }]) {
  return { candidates: [{ content: { parts } }] };
}

describe("buildBananaPayloadFor validation", () => {
  it("validates the raw prompt length and ignores client promptLength", () => {
    const tooLong = syncRejection(() =>
      buildBananaPayloadFor(bananaInput({ prompt: "成".repeat(2001) })),
    );
    expect(tooLong.code).toBe("REQ_PROMPT_TOO_LONG");
    expect(tooLong.details).toBe("提示词最多 2000 字");

    const missing = syncRejection(() => buildBananaPayloadFor(bananaInput({ prompt: "   " })));
    expect(missing.code).toBe("REQ_MISSING_PROMPT");

    const withPromptLength: GenerateInput = Object.assign(
      bananaInput({ prompt: "成".repeat(2001) }),
      { promptLength: 2000 },
    );
    expect(syncRejection(() => buildBananaPayloadFor(withPromptLength)).code).toBe("REQ_PROMPT_TOO_LONG");

    const longest = bananaInput({ prompt: "成".repeat(2000), images: [img()], refLabels: [1] });
    expect(() => buildBananaPayloadFor(longest)).not.toThrow();
    expect(promptTextOf(longest).length).toBeGreaterThan(2000);
  });

  it("enforces banana enums, tier capabilities, mask reference count and the 8 image cap", () => {
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ quality: "8k" as GenerateMeta["quality"] }))).details).toBe("质量档位不合法");
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ outputFormat: "gif" }))).details).toBe("香蕉模式仅支持静图输出");

    const basicModel = "nano-banana";
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ model: basicModel, banana: { svgLayer: true } }))).details).toBe("SVG 图层仅支持 Nano Banana 3");
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ model: basicModel, banana: { transparent: true } }))).details).toBe("透明背景仅支持 Nano Banana 3");

    const mask = { mime: "image/png", bytes: PNG_BYTES };
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ mask }))).details).toBe("蒙版仅支持香蕉模式，且需要恰好 1 张参考图");
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ images: [img(), img()], mask }))).details).toBe("蒙版仅支持香蕉模式，且需要恰好 1 张参考图");
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ model: basicModel, images: [img()], mask }))).details).toBe("局部重绘仅支持 Nano Banana 3");

    const nine = Array.from({ length: 9 }, (_, index) => img("ref-" + index + ".png"));
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ images: nine }))).details).toBe("参考图最多 8 张");

    const eight = Array.from({ length: 8 }, (_, index) => img("ref-" + index + ".png"));
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ images: eight, mask }))).details).toBe("参考图与蒙版合计最多 8 张");
    expect(() => buildBananaPayloadFor(bananaInput({ images: eight }))).not.toThrow();
  });

  it("[SRV-33] rejects non-whitelisted MIME and empty reference/mask bytes", () => {
    const badMime = syncRejection(() => buildBananaPayloadFor(bananaInput({ images: [img("ref.bmp", PNG_BYTES, "image/bmp")] })));
    expect(badMime.code).toBe("REQ_BAD_FORMAT");
    expect(badMime.details).toBe("第 1 张参考图格式不支持，仅支持 PNG、JPEG、WebP 或 GIF");
    expect(syncRejection(() => buildBananaPayloadFor(bananaInput({ images: [img("ref.svg", PNG_BYTES, "image/svg+xml")] }))).code).toBe("REQ_BAD_FORMAT");

    const empty = syncRejection(() => buildBananaPayloadFor(bananaInput({ images: [img("empty.png", new Uint8Array(), "image/png")] })));
    expect(empty.code).toBe("REQ_BAD_FORMAT");
    expect(empty.details).toBe("第 1 张参考图为空文件");

    const validWithMask = bananaInput({ images: [img()], mask: { mime: "image/png", bytes: PNG_BYTES } });
    const badMaskMime = syncRejection(() => buildBananaPayloadFor({ ...validWithMask, mask: { mime: "image/bmp", bytes: PNG_BYTES } }));
    expect(badMaskMime.code).toBe("REQ_BAD_FORMAT");
    expect(badMaskMime.details).toBe("蒙版格式不支持，仅支持 PNG、JPEG、WebP 或 GIF");
    const emptyMask = syncRejection(() => buildBananaPayloadFor({ ...validWithMask, mask: { mime: "image/png", bytes: new Uint8Array() } }));
    expect(emptyMask.code).toBe("REQ_BAD_FORMAT");
    expect(emptyMask.details).toBe("蒙版为空文件");

    const normalized = bananaInput({ images: [img("ref.png", PNG_BYTES, " IMAGE/PNG ")] });
    expect(() => buildBananaPayloadFor(normalized)).not.toThrow();
    expect(payloadOf(normalized).contents[0].parts[1]).toEqual({
      inlineData: { mimeType: "image/png", data: PNG_B64 },
    });
  });
});

describe("buildBananaPayloadFor prompt and payload assembly", () => {
  it("matches buildBananaPayload after assembling legend, brand and reference order", () => {
    const input = bananaInput({
      prompt: "保留图1人物，把图2的衣服换成品牌色",
      quality: "2k",
      size: "4:5",
      refLabels: [2, 5],
      banana: { brandColor: "#aabbcc", brandFont: "Noto Sans SC" },
      images: [
        img("a.png", PNG_BYTES, "image/png"),
        img("b.jpeg", JPEG_BYTES, "image/jpeg"),
      ],
    });
    const expectedPrompt = assembleBananaPrompt(input.meta.prompt, {
      labels: [2, 5],
      hasMask: false,
      brandColor: "#aabbcc",
      brandFont: "Noto Sans SC",
    });
    const expected = buildBananaPayload({
      prompt: expectedPrompt,
      quality: "2k",
      size: "4:5",
      transparent: false,
      svgLayer: false,
      refs: [
        { mime: "image/png", base64: PNG_B64 },
        { mime: "image/jpeg", base64: JPEG_B64 },
      ],
    });
    const payload = payloadOf(input);
    expect(payload).toEqual(expected);
    expect(promptTextOf(input)).toBe(expectedPrompt);
    expect(promptTextOf(input)).toContain("主色 #AABBCC");
    expect(promptTextOf(input)).toContain("字体 Noto Sans SC");
    expect(promptTextOf(input)).toContain("第2张=图5");
  });

  it("adds the mask instruction via assembleBananaPrompt and emits mask metadata", () => {
    const maskBytes = new Uint8Array([9, 8, 7, 6]);
    const input = bananaInput({
      images: [img("ref.png", PNG_BYTES, "image/png")],
      mask: { mime: "image/png", bytes: maskBytes },
    });
    const payload = payloadOf(input);
    const expectedPrompt = assembleBananaPrompt("猫", { labels: [], hasMask: true });
    expect(promptTextOf(input)).toBe(expectedPrompt);
    expect(promptTextOf(input).startsWith("只修改蒙版白色区域覆盖的部分")).toBe(true);
    expect(payload.contents[0].parts).toHaveLength(3);
    expect(payload.contents[0].parts[2]).toEqual({
      inlineData: { mimeType: "image/png", data: Buffer.from(maskBytes).toString("base64") },
      imageMetadata: { referenceType: "MASK" },
    });
  });

  it("omits an invalid legend instead of rejecting valid references", () => {
    const input = bananaInput({ images: [img("a.png"), img("b.png")], refLabels: [2, 2] });
    expect(promptTextOf(input)).toBe("猫");
  });

  it("applies the aspect whitelist and drops auto or unsupported ratios", () => {
    for (const size of ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]) {
      expect(imageConfigOf(bananaInput({ size })).aspectRatio).toBe(size);
    }
    for (const size of ["auto", "3:1", "16:10", ""]) {
      expect(imageConfigOf(bananaInput({ size }))).not.toHaveProperty("aspectRatio");
    }
  });

  it("SVG layer forces 1K and opaque with the task flag while plain transparency keeps background", () => {
    const svg = bananaInput({ quality: "4k", size: "16:9", banana: { svgLayer: true, transparent: true } });
    expect(imageConfigOf(svg)).toEqual({ imageSize: "1K", aspectRatio: "16:9", task: "SVG_LAYERING" });
    expect(imageConfigOf(svg)).not.toHaveProperty("background");

    const transparent = bananaInput({ quality: "4k", size: "16:9", banana: { transparent: true } });
    expect(imageConfigOf(transparent)).toEqual({ imageSize: "4K", aspectRatio: "16:9", background: "TRANSPARENT" });
  });
});

describe("runBananaGeneration", () => {
  it("sends exactly one native request with both auth headers, payload, proxy and signal", async () => {
    const input = bananaInput({ prompt: "画一只猫", quality: "2k", size: "4:5" });
    const { http, calls } = mockHttp([
      {
        json: successPayload(),
        headers: { "X-Oneapi-Request-Id": "req-banana-1" },
      },
    ]);
    const context = ctx(http);
    const out = await runBananaGeneration(input, context);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(bananaNativeUrl(context.upstream.baseURL, input.meta.model));
    expect(calls[0].url).toBe("https://upstream.example/v1beta/models/nano-banana-3:generateContent");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers).toEqual({
      Authorization: "Bearer sk-test-key",
      "x-goog-api-key": "sk-test-key",
      "Content-Type": "application/json",
    });
    expect(calls[0].init.proxyUrl).toBe("http://127.0.0.1:7890");
    expect(calls[0].init.timeoutMs).toBe(55_000);
    expect(calls[0].init.maxResponseBytes).toBe(DEFAULT_MAX_RESPONSE_BYTES);
    expect(calls[0].init.signal).toBe(context.signal);
    expect(calls[0].init.body).toBe(JSON.stringify(buildBananaPayloadFor(input)));
    expect(JSON.parse(calls[0].init.body as string)).toEqual(buildBananaPayloadFor(input));
    expect(out).toEqual({
      kind: "images",
      images: [{ b64_json: PNG_B64, mime: "image/png" }],
      requestId: "req-banana-1",
    });
  });

  it("uses TASK_CONTENT_MAX_BYTES as the banana response-size budget", async () => {
    const envLimit = 200 * 1024 * 1024;
    const { http, calls } = mockHttp([{ json: successPayload() }]);
    await runBananaGeneration(bananaInput(), ctx(http, { env: { TASK_CONTENT_MAX_BYTES: String(envLimit) } }));
    expect(calls[0].init.maxResponseBytes).toBe(envLimit);
  });

  it("uses bananaNativeUrl with stripped roots and per-segment encoded models", async () => {
    const input = bananaInput({ model: "models/google/nano banana 3" });
    const { http, calls } = mockHttp([{ json: successPayload() }]);
    const base = ctx(http);
    const context = { ...base, upstream: { ...base.upstream, baseURL: "https://relay.example/api/v1beta/" } };
    await runBananaGeneration(input, context);
    expect(calls[0].url).toBe(bananaNativeUrl(context.upstream.baseURL, input.meta.model));
    expect(calls[0].url).toBe("https://relay.example/api/v1beta/models/google/nano%20banana%203:generateContent");
  });

  it("[SRV-23] collects all candidates/parts and trusts sniffed MIME rather than upstream mimeType", async () => {
    const { http } = mockHttp([
      {
        json: {
          candidates: [
            {
              content: {
                parts: [
                  { text: "ignored text part" },
                  { inlineData: { data: PNG_B64, mimeType: "image/jpeg" } },
                  { inline_data: { data: JPEG_B64, mime_type: "text/plain" } },
                ],
              },
            },
            { content: { parts: [{ inlineData: { data: PNG_B64 } }] } },
          ],
        },
      },
    ]);
    const out = await runBananaGeneration(bananaInput(), ctx(http));
    expect(out).toEqual({
      kind: "images",
      images: [
        { b64_json: PNG_B64, mime: "image/png" },
        { b64_json: JPEG_B64, mime: "image/jpeg" },
        { b64_json: PNG_B64, mime: "image/png" },
      ],
    });
    expect(out).not.toHaveProperty("requestId");
  });

  it("throws the exact no-image detail for an empty response or prompt feedback", async () => {
    for (const json of [
      { candidates: [] },
      { promptFeedback: { blockReason: "SAFETY" } },
      successPayload([{ text: "no image here" }]),
    ]) {
      const { http } = mockHttp([{ json }]);
      const err = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(http)));
      expect(err.code).toBe("GEN_UPSTREAM_BAD_RESPONSE");
      expect(err.status).toBe(502);
      expect(err.details).toBe(NO_IMAGE_DETAIL);
    }
  });

  it("rejects invalid base64, decoded non-images and malformed JSON as bad upstream responses", async () => {
    const cases: Reply[] = [
      { json: successPayload([{ inlineData: { data: "not base64!!", mimeType: "image/png" } }]) },
      { json: successPayload([{ inlineData: { data: Buffer.from("hello").toString("base64"), mimeType: "image/png" } }]) },
      { json: successPayload([{ inlineData: { data: "", mimeType: "image/png" } }]) },
      { text: "not json at all" },
    ];
    for (const reply of cases) {
      const { http } = mockHttp([reply]);
      const err = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(http)));
      expect(err.code).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    }
  });

  it("maps 401/403/413 and other non-2xx bodies with error detail and hint, without retrying", async () => {
    for (const [status, code] of [[401, "AUTH_INVALID_KEY"], [403, "AUTH_FORBIDDEN"], [413, "REQ_BODY_TOO_LARGE"]] as const) {
      const { http, calls } = mockHttp([{ status, json: { error: { message: "denied" } } }]);
      const err = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(http)));
      expect(err.code).toBe(code);
      expect(err.status).toBe(ERROR_STATUS[code]);
      expect(calls).toHaveLength(1);
    }

    const detailReply = {
      status: 500,
      json: { error: { detail: "  size   unsupported   for   this   model  " } },
    };
    const detail = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(mockHttp([detailReply]).http)));
    expect(detail.code).toBe("GEN_UPSTREAM_FAILED");
    expect(detail.details).toContain("size unsupported for this model");
    expect(detail.details).toContain("画幅");
    expect(detail.details!.length).toBeLessThanOrEqual(300);

    const plain = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(mockHttp([{ status: 500, text: "  upstream   exploded  " }]).http)));
    expect(plain.details).toBe("500 upstream exploded");

    const long = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(mockHttp([{ status: 500, json: { error: { message: "x".repeat(500) } } }]).http)));
    expect(long.details!.length).toBeLessThanOrEqual(300);
  });

  it("[SRV-13] maps network to 502 GEN_UPSTREAM_NETWORK and timeout to 504 TASK_TIMEOUT", async () => {
    expect(toErrorFrame(new HttpError("NETWORK"))).toMatchObject({
      status: 502,
      error: { code: "GEN_UPSTREAM_NETWORK", status: 502 },
    });
    expect(toErrorFrame(new ApiError("TASK_TIMEOUT"))).toMatchObject({
      status: 504,
      error: { code: "TASK_TIMEOUT", status: 504 },
    });

    const network = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(mockHttp([{ error: new HttpError("NETWORK") }]).http)));
    expect(network.code).toBe("GEN_UPSTREAM_NETWORK");
    expect(network.status).toBe(502);

    const timed = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(mockHttp([{ error: new HttpError("TIMEOUT") }]).http)));
    expect(timed.code).toBe("TASK_TIMEOUT");
    expect(timed.status).toBe(504);
    expect(timed.details).toBe("上游超过 55s 未返回，请重试或调大 BANANA_TIMEOUT_MS");

    const tooLarge = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(mockHttp([{ error: new HttpError("TOO_LARGE") }]).http)));
    expect(tooLarge.code).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect(tooLarge.details).toContain("降低清晰度或层数");
  });

  it("propagates ABORTED unchanged and maps unexpected transport errors to typed UNKNOWN", async () => {
    const aborted = new HttpError("ABORTED");
    await expect(runBananaGeneration(bananaInput(), ctx(mockHttp([{ error: aborted }]).http))).rejects.toBe(aborted);

    const unknown = await rejectionFrom(runBananaGeneration(bananaInput(), ctx(mockHttp([{ error: new Error("boom") }]).http)));
    expect(unknown.code).toBe("UNKNOWN");
  });

  it("uses BANANA_TIMEOUT_MS in the request and the timeout detail, capped at the Vercel platform budget", async () => {
    const short = mockHttp([{ error: new HttpError("TIMEOUT") }]);
    const timed = await rejectionFrom(
      runBananaGeneration(bananaInput(), ctx(short.http, { env: { BANANA_TIMEOUT_MS: "12000" } })),
    );
    expect(short.calls[0].init.timeoutMs).toBe(12_000);
    expect(timed.details).toBe("上游超过 12s 未返回，请重试或调大 BANANA_TIMEOUT_MS");

    const capped = mockHttp([{ json: successPayload() }]);
    await runBananaGeneration(
      bananaInput(),
      ctx(capped.http, { env: { BANANA_TIMEOUT_MS: "120000", VERCEL: "1" } }),
    );
    expect(capped.calls[0].init.timeoutMs).toBe(50_000);
  });

  it("[SRV-07][SRV-08] rejects before any upstream call and requires a resolved key", async () => {
    const { http, calls } = mockHttp([]);
    const err = await rejectionFrom(runBananaGeneration(bananaInput({ prompt: "成".repeat(2001) }), ctx(http)));
    expect(err.code).toBe("REQ_PROMPT_TOO_LONG");
    expect(calls).toHaveLength(0);
    expect(() => resolveUpstream(new Headers(), {})).toThrow();
  });

  it("streams the result frame with request_id through streamNdjson", async () => {
    vi.useFakeTimers();
    const { http } = mockHttp([{
      json: successPayload(),
      headers: { "x-oneapi-request-id": "req-stream" },
    }]);
    const ac = new AbortController();
    const res = streamNdjson(
      (signal) => runBananaGeneration(bananaInput(), ctx(http, { signal })),
      { requestSignal: ac.signal, heartbeatMs: 1000 },
    );
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe('{"type":"heartbeat"}\n');
    const second = await reader.read();
    expect(JSON.parse(decoder.decode(second.value))).toEqual({
      type: "result",
      images: [{ b64_json: PNG_B64, mime: "image/png" }],
      request_id: "req-stream",
    });
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends the NDJSON stream on client abort without a result/error frame and aborts upstream", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const { http, calls } = mockHttp([{ hang: true }]);
    const res = streamNdjson(
      (signal) => runBananaGeneration(bananaInput(), ctx(http, { signal })),
      { requestSignal: ac.signal, heartbeatMs: 1000 },
    );
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe('{"type":"heartbeat"}\n');
    expect(calls).toHaveLength(1);
    ac.abort();
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(calls[0].init.signal?.aborted).toBe(true);
  });
});
