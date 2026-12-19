import { afterEach, describe, expect, it, vi } from "vitest";
import { handleApi } from "@/lib/server/app";
import { ERROR_MESSAGES, ERROR_STATUS, getErrorMessage } from "@/lib/core/errors";
import { HttpError } from "@/lib/server/http";
import type { HttpClient, HttpRequestInit, HttpResponse } from "@/lib/server/http";
import type { RouteContext } from "@/lib/server/upstream";

afterEach(() => {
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

type LogEntry = { code: string; status: number; method: string; path: string };

type ApiDeps = RouteContext & {
  log?: (entry: LogEntry) => void;
  signal?: AbortSignal;
};

type ErrorEnvelope = {
  error: { code: string; message: string; details?: string; status: number };
};

type Frame = {
  type: string;
  images?: Array<{ b64_json: string; mime: string }>;
  request_id?: string;
  status?: number;
  error?: { code: string; message: string; details?: string; status: number };
};

const encoder = new TextEncoder();
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64");

const API_HEADERS: Record<string, string> = {
  "x-api-key": "sk-test-key",
  "x-base-url": "https://upstream.example/v1",
};

const RELAY_HEADERS: Record<string, string> = {
  "x-base-url": "https://relay.example/v1",
  "x-access-token": "admin-token",
};

const STANDARD_META = {
  mode: "standard",
  prompt: "一只猫",
  model: "gpt-image-2",
  size: "1:1",
  quality: "1k",
  outputFormat: "static",
  refLabels: [],
  primaryRef: null,
  asyncMode: "auto",
};

function mockHttp(replies: Reply[] = [], streamReplies: Reply[] = []) {
  const calls: Array<{ url: string; init: HttpRequestInit }> = [];
  let cursor = 0;
  let streamCursor = 0;

  const request = vi.fn(
    async (url: string, init: HttpRequestInit): Promise<HttpResponse> => {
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
    }
  );

  const stream = vi.fn(async (url: string, init: HttpRequestInit) => {
    calls.push({ url, init });
    const reply = streamReplies[streamCursor++];
    if (!reply) throw new Error("unexpected stream request: " + url);
    if (reply.error !== undefined) throw reply.error;
    const bytes = reply.bytes ?? encoder.encode(reply.text ?? "");
    return {
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          if (bytes.byteLength > 0) controller.enqueue(bytes);
          controller.close();
        },
      }),
    };
  });

  const http = {
    request,
    stream,
    multipart: vi.fn(async () => {
      throw new Error("multipart should not be called");
    }),
    close: vi.fn(async () => {}),
  } as unknown as HttpClient;

  return { http, calls };
}

function routeCtx(http: HttpClient, extra: Partial<ApiDeps> = {}): ApiDeps {
  return { env: {}, http, now: () => 1000, log: vi.fn(), ...extra };
}

function standardForm(
  overrides: Record<string, unknown> = {},
  images: File[] = []
): FormData {
  const form = new FormData();
  form.append("meta", JSON.stringify({ ...STANDARD_META, ...overrides }));
  for (const image of images) form.append("image", image);
  return form;
}

function imageFile(name = "ref.png"): File {
  return new File([new Uint8Array(PNG_BYTES)], name, { type: "image/png" });
}

function jsonPost(
  path: string,
  body: unknown,
  headers: Record<string, string> = API_HEADERS
): Request {
  return new Request("http://localhost" + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function bananaSuccess() {
  return {
    candidates: [
      {
        content: {
          parts: [{ inlineData: { data: PNG_B64, mimeType: "image/png" } }],
        },
      },
    ],
  };
}

async function readError(res: Response): Promise<ErrorEnvelope> {
  return (await res.json()) as ErrorEnvelope;
}

async function ndjsonFrames(res: Response): Promise<Frame[]> {
  const text = await res.text();
  return text
    .split(String.fromCharCode(10))
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Frame);
}

function expectNosniff(res: Response): void {
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

describe("handleApi routing", () => {
  it("returns a JSON UNKNOWN 404 envelope for unmatched, undefined and arbitrary paths", async () => {
    const paths: Array<string[] | undefined> = [
      undefined,
      [],
      ["missing"],
      ["generate", "extra"],
      ["task"],
      ["task", "task-1", "content", "extra"],
      ["banana"],
    ];
    for (const path of paths) {
      const log = vi.fn();
      const res = await handleApi(
        new Request("http://x/api/missing?token=secret"),
        path,
        routeCtx(mockHttp().http, { log })
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expectNosniff(res);
      const body = await readError(res);
      expect(body).toEqual({
        error: { code: "UNKNOWN", message: ERROR_MESSAGES.UNKNOWN, status: 404 },
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
    }
  });

  it("returns a JSON UNKNOWN 405 envelope for every known route with the wrong method", async () => {
    const wrong: Array<[Request, string[]]> = [
      [new Request("http://x/api/generate"), ["generate"]],
      [new Request("http://x/api/banana/generate"), ["banana", "generate"]],
      [new Request("http://x/api/optimize"), ["optimize"]],
      [new Request("http://x/api/banana/probe"), ["banana", "probe"]],
      [new Request("http://x/api/test-key"), ["test-key"]],
      [new Request("http://x/api/task/task-1", { method: "POST" }), ["task", "task-1"]],
      [
        new Request("http://x/api/task/task-1/content", { method: "POST" }),
        ["task", "task-1", "content"],
      ],
      [new Request("http://x/api/models", { method: "POST" }), ["models"]],
      [new Request("http://x/api/relay-log", { method: "POST" }), ["relay-log"]],
      [new Request("http://x/api/relay-balance", { method: "POST" }), ["relay-balance"]],
    ];
    for (const [request, path] of wrong) {
      const { http, calls } = mockHttp();
      const res = await handleApi(request, path, routeCtx(http));
      expect(res.status).toBe(405);
      expectNosniff(res);
      expect(await readError(res)).toEqual({
        error: { code: "UNKNOWN", message: ERROR_MESSAGES.UNKNOWN, status: 405 },
      });
      expect(calls).toHaveLength(0);
    }
  });

  it("normalizes empty path segments as Next catch-all params can contain them", async () => {
    const { http } = mockHttp([{ json: { data: [{ id: "gpt-image-2" }] } }]);
    const res = await handleApi(
      new Request("http://x/api/models", { headers: API_HEADERS }),
      ["", "models", ""],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expectNosniff(res);
    const body = (await res.json()) as { models: Array<{ id: string }> };
    expect(body.models.map((model) => model.id)).toEqual(["gpt-image-2"]);
  });
});

describe("POST /api/generate", () => {
  it("returns async JSON with task_id, PENDING and optional request_id", async () => {
    const { http, calls } = mockHttp([
      {
        json: { data: { task_id: "task-1" } },
        headers: { "x-oneapi-request-id": "req-1" },
      },
    ]);
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        headers: API_HEADERS,
        body: standardForm(),
      }),
      ["generate"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expectNosniff(res);
    expect(await res.json()).toEqual({
      task_id: "task-1",
      status: "PENDING",
      request_id: "req-1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://upstream.example/v1/images/generations/async");
    expect(calls[0].init.method).toBe("POST");
    const payload = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      model: "gpt-image-2",
      prompt: "一只猫",
      response_format: "url",
    });
  });

  it("omits request_id when the upstream submit response has no relay header", async () => {
    const { http } = mockHttp([{ json: { data: { task_id: "task-2" } } }]);
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        headers: API_HEADERS,
        body: standardForm(),
      }),
      ["generate"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ task_id: "task-2", status: "PENDING" });
  });

  it("asyncMode skip streams a heartbeat then a result NDJSON frame", async () => {
    const { http, calls } = mockHttp([
      { json: { data: [{ b64_json: PNG_B64 }] } },
    ]);
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        headers: API_HEADERS,
        body: standardForm({ asyncMode: "skip" }),
      }),
      ["generate"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expectNosniff(res);
    const frames = await ndjsonFrames(res);
    expect(frames[0]).toEqual({ type: "heartbeat" });
    expect(frames.at(-1)).toMatchObject({
      type: "result",
      images: [{ b64_json: PNG_B64, mime: "image/png" }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://upstream.example/v1/images/generations");
  });

  it.each([404, 405])(
    "falls back synchronously once after async %i and reuses the same request body",
    async (status) => {
      const { http, calls } = mockHttp([
        { status },
        { json: { data: [{ b64_json: PNG_B64 }] } },
      ]);
      const res = await handleApi(
        new Request("http://localhost/api/generate", {
          method: "POST",
          headers: API_HEADERS,
          body: standardForm(),
        }),
        ["generate"],
        routeCtx(http)
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
      expectNosniff(res);
      const frames = await ndjsonFrames(res);
      expect(frames.at(-1)).toMatchObject({
        type: "result",
        images: [{ b64_json: PNG_B64, mime: "image/png" }],
      });
      expect(calls).toHaveLength(2);
      expect(calls[0].url).toBe("https://upstream.example/v1/images/generations/async");
      expect(calls[1].url).toBe("https://upstream.example/v1/images/generations");
      expect(calls[1].init.body).toEqual(calls[0].init.body);
    }
  );

  it("turns a sync upstream failure into an error NDJSON frame with a bounded detail", async () => {
    const { http } = mockHttp([
      { status: 422, json: { error: { message: "x".repeat(500) } } },
    ]);
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        headers: API_HEADERS,
        body: standardForm({ asyncMode: "skip" }),
      }),
      ["generate"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    const frames = await ndjsonFrames(res);
    const last = frames.at(-1);
    expect(last?.type).toBe("error");
    expect(last?.error?.code).toBe("GEN_UPSTREAM_FAILED");
    expect(last?.status).toBe(ERROR_STATUS.GEN_UPSTREAM_FAILED);
    expect(last?.error?.status).toBe(last?.status);
    expect(last?.error?.details?.length ?? 0).toBeLessThanOrEqual(300);
    expect(last?.error?.message).toBe(
      getErrorMessage("GEN_UPSTREAM_FAILED", last?.error?.details)
    );
  });

  it("aborts the upstream sync request when the NDJSON reader is cancelled", async () => {
    const { http, calls } = mockHttp([{ hang: true }]);
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        headers: API_HEADERS,
        body: standardForm({ asyncMode: "skip" }),
      }),
      ["generate"],
      routeCtx(http)
    );
    const reader = res.body?.getReader();
    if (!reader) throw new Error("missing response body");
    await reader.read();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await reader.cancel();
    await vi.waitFor(() => expect(calls[0].init.signal?.aborted).toBe(true));
  });

  it("propagates a request AbortSignal abort to the upstream request", async () => {
    const ac = new AbortController();
    const { http, calls } = mockHttp([{ hang: true }]);
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        headers: API_HEADERS,
        body: standardForm({ asyncMode: "skip" }),
        signal: ac.signal,
      }),
      ["generate"],
      routeCtx(http)
    );
    const reader = res.body?.getReader();
    if (!reader) throw new Error("missing response body");
    await reader.read();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    ac.abort();
    await vi.waitFor(() => expect(calls[0].init.signal?.aborted).toBe(true));
    const after = await reader.read();
    expect(after.done).toBe(true);
  });

  it("uses deps.signal when explicitly provided", async () => {
    const ac = new AbortController();
    const { http, calls } = mockHttp([{ hang: true }]);
    const pending = handleApi(
      new Request("http://x/api/models", { headers: API_HEADERS }),
      ["models"],
      routeCtx(http, { signal: ac.signal })
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    ac.abort();
    const res = await pending;
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(calls[0].init.signal?.aborted).toBe(true);
  });

  it("maps missing credentials to a JSON AUTH_MISSING_KEY envelope before streaming", async () => {
    const { http } = mockHttp();
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        body: standardForm(),
      }),
      ["generate"],
      routeCtx(http)
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
    expectNosniff(res);
    expect((await readError(res)).error).toMatchObject({
      code: "AUTH_MISSING_KEY",
      status: 401,
    });
  });

  it("[SRV-01] rejects oversized chunked /api/generate body with REQ_BODY_TOO_LARGE", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(5 * 1024 * 1024));
        controller.close();
      },
    });
    const res = await handleApi(
      new Request("http://x/api/generate", { method: "POST", body, duplex: "half" } as RequestInit),
      ["generate"],
      routeCtx(mockHttp().http)
    );
    expect(res.status).toBe(413);
    expectNosniff(res);
    expect((await readError(res)).error.code).toBe("REQ_BODY_TOO_LARGE");
  });

  it("rejects a non-multipart make-request with REQ_BAD_FORMAT after the bounded read", async () => {
    const res = await handleApi(
      new Request("http://x/api/generate", {
        method: "POST",
        headers: { ...API_HEADERS, "content-type": "text/plain" },
        body: "hello",
      }),
      ["generate"],
      routeCtx(mockHttp().http)
    );
    expect(res.status).toBe(400);
    expect((await readError(res)).error.code).toBe("REQ_BAD_FORMAT");
  });

  it("maps legacy multipart flat fields to the new meta contract", async () => {
    const form = new FormData();
    form.append("prompt", "一只猫");
    form.append("model", "gpt-image-2.6-flare");
    form.append("size", "16:9");
    form.append("quality", "2k");
    form.append("format", "gif");
    form.append("n", "1");
    form.append("asyncMode", "skip");
    form.append("images", imageFile("image_1.png"));
    form.append("images", imageFile("image_2.png"));
    form.append("refLabels", "1,2");
    form.append("refPrimary", "2");

    const { http, calls } = mockHttp([
      { json: { data: [{ b64_json: PNG_B64 }] } },
    ]);
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        headers: API_HEADERS,
        body: form,
      }),
      ["generate"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    const frames = await ndjsonFrames(res);
    expect(frames.at(-1)?.type).toBe("result");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://upstream.example/v1/images/edits");
    const bodyText = new TextDecoder().decode(calls[0].init.body as Uint8Array);
    expect(bodyText).toContain("第1张=图1");
    expect(bodyText).toContain("第2张=图2");
    expect(bodyText).toContain("本次只需要修改图2");
    expect(bodyText).toContain("GIF动图");
    expect(bodyText).toContain("1024x1024");
    expect(bodyText).toContain("medium");
    // GIF is prompt-driven; only SVG passes output_format through (legacy contract).
    expect(bodyText).not.toContain('name="output_format"');
  });
});

describe("banana routes", () => {
  it("POST /api/generate banana mode always returns an NDJSON result stream", async () => {
    const { http, calls } = mockHttp([{ json: bananaSuccess() }]);
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        headers: API_HEADERS,
        body: standardForm({ mode: "banana", model: "nano-banana-3" }),
      }),
      ["generate"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expectNosniff(res);
    const frames = await ndjsonFrames(res);
    expect(frames[0]).toEqual({ type: "heartbeat" });
    expect(frames.at(-1)).toMatchObject({
      type: "result",
      images: [{ b64_json: PNG_B64, mime: "image/png" }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("nano-banana-3:generateContent");
  });

  it("banana missing key returns a pre-stream JSON envelope instead of NDJSON", async () => {
    const { http } = mockHttp();
    const res = await handleApi(
      new Request("http://localhost/api/generate", {
        method: "POST",
        body: standardForm({ mode: "banana", model: "nano-banana-3" }),
      }),
      ["generate"],
      routeCtx(http)
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await readError(res)).error.code).toBe("AUTH_MISSING_KEY");
  });

  it("POST /api/banana/generate keeps the legacy JSON contract, ignores promptLength, and adds the mask prefix exactly once", async () => {
    const { http, calls } = mockHttp([{ json: bananaSuccess() }]);
    const body = {
      model: "nano-banana-3",
      prompt: "把这只猫改成狗",
      promptLength: 999999,
      size: "1:1",
      quality: "1k",
      images: ["data:image/png;base64," + PNG_B64],
      mask: { mime: "image/png", b64: PNG_B64 },
    };
    const res = await handleApi(jsonPost("/api/banana/generate", body), ["banana", "generate"], routeCtx(http));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expectNosniff(res);
    const frames = await ndjsonFrames(res);
    expect(frames[0]).toEqual({ type: "heartbeat" });
    expect(frames.at(-1)).toMatchObject({
      type: "result",
      images: [{ b64_json: PNG_B64, mime: "image/png" }],
    });
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(String(calls[0].init.body)) as {
      contents: Array<{ parts: Array<{ text?: string }> }>;
    };
    const sentPrompt = payload.contents[0]?.parts[0]?.text ?? "";
    const prefix = "只修改蒙版白色区域覆盖的部分";
    expect(sentPrompt.split(prefix).length - 1).toBe(1);
    expect(sentPrompt).toContain("把这只猫改成狗");
  });

  it("invalid legacy banana JSON is a REQ_BAD_FORMAT JSON envelope", async () => {
    const res = await handleApi(
      new Request("http://x/api/banana/generate", {
        method: "POST",
        headers: { ...API_HEADERS, "content-type": "application/json" },
        body: "not json",
      }),
      ["banana", "generate"],
      routeCtx(mockHttp().http)
    );
    expect(res.status).toBe(400);
    expect((await readError(res)).error.code).toBe("REQ_BAD_FORMAT");
  });
});

describe("other API handlers through handleApi", () => {
  it("POST /api/test-key validates an explicit key and returns the old success shape", async () => {
    const { http, calls } = mockHttp([{ json: { data: [] } }]);
    const res = await handleApi(
      new Request("http://x/api/test-key", { method: "POST", headers: API_HEADERS }),
      ["test-key"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expectNosniff(res);
    expect(await res.json()).toEqual({ ok: true, message: "API Key 验证通过" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://upstream.example/v1/models");
  });

  it("maps a long upstream error to a canonical envelope with details capped at 300", async () => {
    const { http } = mockHttp([
      { status: 500, json: { error: { message: "x".repeat(500) } } },
    ]);
    const res = await handleApi(
      new Request("http://x/api/test-key", { method: "POST", headers: API_HEADERS }),
      ["test-key"],
      routeCtx(http)
    );
    expect(res.status).toBe(ERROR_STATUS.GEN_UPSTREAM_FAILED);
    expectNosniff(res);
    const body = await readError(res);
    expect(body.error.code).toBe("GEN_UPSTREAM_FAILED");
    expect(body.error.status).toBe(res.status);
    expect(body.error.details?.length ?? 0).toBeLessThanOrEqual(300);
    expect(body.error.message).toBe(getErrorMessage("GEN_UPSTREAM_FAILED", body.error.details));
  });

  it("GET /api/models returns image models by default and chat models for ?type=chat", async () => {
    const payload = { data: [{ id: "gpt-image-2" }, { id: "gpt-4o-mini" }] };
    for (const [query, expected] of [
      ["", ["gpt-image-2"]],
      ["?type=chat", ["gpt-4o-mini"]],
    ] as Array<[string, string[]]>) {
      const { http } = mockHttp([{ json: payload }]);
      const res = await handleApi(
        new Request("http://x/api/models" + query, { headers: API_HEADERS }),
        ["models"],
        routeCtx(http)
      );
      expect(res.status).toBe(200);
      expectNosniff(res);
      const body = (await res.json()) as {
        models: Array<{ id: string; name: string; supportedSizes?: string[] }>;
        source: string;
      };
      expect(body.source).toBe("upstream");
      expect(body.models.map((model) => model.id)).toEqual(expected);
      expect(body.models[0]?.name).toBe(expected[0]);
      if (query === "") expect((body.models[0]?.supportedSizes?.length ?? 0) > 0).toBe(true);
    }
  });

  it("POST /api/optimize returns {prompt, model} and no-store", async () => {
    const { http, calls } = mockHttp([
      { json: { choices: [{ message: { content: "优化后的提示词" } }] } },
    ]);
    const res = await handleApi(
      jsonPost("/api/optimize", { prompt: "一只猫", model: "gpt-4o-mini" }),
      ["optimize"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expectNosniff(res);
    expect(await res.json()).toEqual({ prompt: "优化后的提示词", model: "gpt-4o-mini" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://upstream.example/v1/chat/completions");
  });

  it("GET /api/task/:id returns poll fields without request_id", async () => {
    const { http, calls } = mockHttp([{ json: { status: "SUCCESS" } }]);
    const res = await handleApi(
      new Request("http://x/api/task/task-1", { headers: API_HEADERS }),
      ["task", "task-1"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expectNosniff(res);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      task_id: "task-1",
      status: "SUCCESS",
      image_url: "/api/task/task-1/content",
      fail_reason: null,
    });
    expect(body).not.toHaveProperty("request_id");
    expect(calls[0].url).toBe("https://upstream.example/v1/images/tasks/task-1");
  });

  it("GET /api/task/:id/content streams the sniffed image with nosniff", async () => {
    const { http, calls } = mockHttp([], [
      { headers: { "content-type": "image/png" }, bytes: PNG_BYTES },
    ]);
    const res = await handleApi(
      new Request("http://x/api/task/task-1/content?index=2", { headers: API_HEADERS }),
      ["task", "task-1", "content"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expectNosniff(res);
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(PNG_BYTES))).toBe(true);
    expect(calls[0].url).toBe(
      "https://upstream.example/v1/images/tasks/task-1/content?index=2"
    );
  });

  it("POST /api/banana/probe returns the models step shape", async () => {
    const { http, calls } = mockHttp([
      { json: { data: [{ id: "nano-banana-pro" }, { id: "gpt-4o-mini" }] } },
    ]);
    const res = await handleApi(
      jsonPost("/api/banana/probe", { step: "models" }),
      ["banana", "probe"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expectNosniff(res);
    const body = (await res.json()) as {
      step: string;
      ok: boolean;
      status: number;
      modelCount: number;
      candidates: string[];
      detail: string;
    };
    expect(body).toMatchObject({
      step: "models",
      ok: true,
      status: 200,
      modelCount: 2,
      candidates: ["nano-banana-pro"],
    });
    expect(calls[0].url).toBe("https://upstream.example/v1/models");
  });

  it("GET /api/relay-log returns the RelayLogResult shape", async () => {
    const { http, calls } = mockHttp([
      { json: { success: true, data: [] } },
      { json: { success: true, data: { quota_per_unit: 500000 } } },
    ]);
    const res = await handleApi(
      new Request("http://x/api/relay-log?requestIds=req-1", { headers: RELAY_HEADERS }),
      ["relay-log"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expectNosniff(res);
    const body = (await res.json()) as {
      log: unknown;
      matchedBy: string;
      scanned: number;
      currency: { quotaPerUnit: number };
    };
    expect(body.log).toBeNull();
    expect(body.matchedBy).toBe("latest");
    expect(body.scanned).toBe(0);
    expect(body.currency.quotaPerUnit).toBe(500000);
    expect(calls).toHaveLength(2);
    expect(calls.some((call) => call.url.includes("https://relay.example/api/log/self?"))).toBe(true);
    expect(calls.some((call) => call.url === "https://relay.example/api/status")).toBe(true);
  });

  it("GET /api/relay-balance returns balance and currency", async () => {
    const { http, calls } = mockHttp([
      {
        json: {
          success: true,
          data: { quota: 123, used_quota: 5, request_count: 2, group: "default" },
        },
      },
      { json: { success: true, data: { quota_per_unit: 500000 } } },
    ]);
    const res = await handleApi(
      new Request("http://x/api/relay-balance", { headers: RELAY_HEADERS }),
      ["relay-balance"],
      routeCtx(http)
    );
    expect(res.status).toBe(200);
    expectNosniff(res);
    const body = (await res.json()) as {
      balance: { quota: number; usedQuota: number; requestCount: number; group: string };
      currency: { quotaPerUnit: number };
    };
    expect(body.balance).toEqual({ quota: 123, usedQuota: 5, requestCount: 2, group: "default" });
    expect(body.currency.quotaPerUnit).toBe(500000);
    expect(calls).toHaveLength(2);
    expect(calls.some((call) => call.url === "https://relay.example/api/user/self")).toBe(true);
  });

  it("relay handlers keep missing-token errors in their own domains", async () => {
    for (const [path, code] of [
      [["relay-log"], "LOG_MISSING_TOKEN"],
      [["relay-balance"], "BALANCE_MISSING_TOKEN"],
    ] as Array<[string[], string]>) {
      const res = await handleApi(
        new Request("http://x/api/" + path[0]),
        path,
        routeCtx(mockHttp().http)
      );
      expect(res.status).toBe(400);
      const body = await readError(res);
      expect(body.error.code).toBe(code);
      expect(body.error.status).toBe(400);
    }
  });
});

describe("unexpected errors and logging", () => {
  it("[SRV-29] converts unknown exceptions to UNKNOWN envelope and logs only redacted summary", async () => {
    const log = vi.fn();
    const { http } = mockHttp([]);
    const res = await handleApi(
      jsonPost("/api/optimize?secret=1", { prompt: "一只猫", model: "gpt-4o-mini" }),
      ["optimize"],
      routeCtx(http, {
        now: () => {
          throw new Error("boom sk-secret-token Bearer abc");
        },
        log,
      })
    );
    expect(res.status).toBe(500);
    expectNosniff(res);
    const body = await readError(res);
    expect(body).toEqual({
      error: { code: "UNKNOWN", message: ERROR_MESSAGES.UNKNOWN, status: 500 },
    });
    expect(JSON.stringify(body)).not.toMatch(/secret|sk-|Bearer/);
    expect(log).toHaveBeenCalledTimes(1);
    const entry = log.mock.calls[0]?.[0] as LogEntry;
    expect(entry).toMatchObject({
      code: "UNKNOWN",
      status: 500,
      method: "POST",
      path: "/api/optimize",
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|sk-|Bearer/);
  });
});
