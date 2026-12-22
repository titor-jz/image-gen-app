import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/core/errors";
import { HttpError } from "@/lib/server/http";
import type { HttpClient } from "@/lib/server/http";
import type { RouteContext } from "@/lib/server/upstream";
import {
  handleTaskContent,
  handleTaskPoll,
  jsonResponse,
  parseTaskStatus,
} from "@/lib/server/task";
import { perfLatencyBudget, reportPerf } from "../helpers/perf-report";

const encoder = new TextEncoder();

function ctxFor(
  http: HttpClient,
  env: Record<string, string | undefined> = {},
): RouteContext {
  return { env, http, now: () => 0 };
}

type CapturedCall = {
  kind: "request" | "stream";
  url: string;
  init:
    | Parameters<HttpClient["request"]>[1]
    | Parameters<HttpClient["stream"]>[1];
};

function stubHttp(
  handlers: {
    request?: HttpClient["request"];
    stream?: HttpClient["stream"];
  } = {},
): { http: HttpClient; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const http: HttpClient = {
    request: async (url, init) => {
      calls.push({ kind: "request", url, init });
      if (!handlers.request) throw new Error("unexpected http.request call");
      return handlers.request(url, init);
    },
    stream: async (url, init) => {
      calls.push({ kind: "stream", url, init });
      if (!handlers.stream) throw new Error("unexpected http.stream call");
      return handlers.stream(url, init);
    },
    multipart: async () => {
      throw new Error("unexpected http.multipart call");
    },
    close: async () => {},
  };
  return { http, calls };
}

function okJson(
  payload: unknown,
  status = 200,
  headers: Record<string, string> = {},
): HttpClient["request"] {
  const bytes = encoder.encode(JSON.stringify(payload));
  return async () => ({ status, headers, bytes });
}

const AUTH_HEADERS = {
  "x-api-key": "sk-test",
  "x-base-url": "https://api.example.com/v1/",
};

function pollRequest(taskId = "t1", headers: HeadersInit = AUTH_HEADERS): Request {
  return new Request(`http://localhost/api/task/${taskId}`, { headers });
}

const PNG_PREFIX = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngHead(size = 512): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(PNG_PREFIX);
  return bytes;
}

function controllableBody(): {
  body: ReadableStream<Uint8Array>;
  push: (bytes: Uint8Array) => void;
  close: () => void;
  wasCanceled: () => boolean;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      canceled = true;
    },
  });
  return {
    body,
    push: (bytes) => controller.enqueue(bytes),
    close: () => controller.close(),
    wasCanceled: () => canceled,
  };
}

function contentRequest(index?: number): Request {
  const suffix = index === undefined ? "" : `?index=${index}`;
  return new Request(`http://localhost/api/task/t1/content${suffix}`, {
    headers: AUTH_HEADERS,
  });
}

describe("parseTaskStatus", () => {
  it("normalizes the explicit pending/success/failure status tables", () => {
    for (const raw of ["PENDING", "IN_PROGRESS", "PROCESSING", "QUEUE", "QUEUED"]) {
      expect(parseTaskStatus({ data: { status: raw } })).toMatchObject({ status: "PENDING" });
      expect(parseTaskStatus({ status: raw })).toMatchObject({ status: "PENDING" });
    }
    for (const raw of ["SUCCESS", "COMPLETED"]) {
      expect(parseTaskStatus({ data: { status: raw } })).toMatchObject({ status: "SUCCESS" });
    }
    for (const raw of ["FAILURE", "FAILED", "CANCELLED", "CANCELED", "EXPIRED"]) {
      expect(parseTaskStatus({ data: { status: raw } })).toMatchObject({ status: "FAILED" });
    }
  });

  it("keeps fail_reason from nested and top-level payloads", () => {
    expect(parseTaskStatus({ data: { status: "FAILURE", fail_reason: "内容违规" } })).toEqual({
      status: "FAILED",
      failReason: "内容违规",
    });
    expect(parseTaskStatus({ status: "FAILED", fail_reason: "上游挂了" })).toEqual({
      status: "FAILED",
      failReason: "上游挂了",
    });
  });

  it("[SRV-12] rejects unknown, missing or non-string statuses as TASK_BAD_RESPONSE", () => {
    for (const payload of [null, {}, { data: {} }, { data: { status: "WEIRD" } }, { data: { status: 42 } }]) {
      let caught: unknown;
      try {
        parseTaskStatus(payload);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ApiError);
      expect(caught).toMatchObject({ code: "TASK_BAD_RESPONSE" });
    }
  });
});

describe("handleTaskPoll", () => {
  it("polls the configured upstream with the bearer key and maps QUEUE to PENDING", async () => {
    const { http, calls } = stubHttp({ request: okJson({ data: { status: "QUEUE" } }) });
    const res = await handleTaskPoll(pollRequest(), "t1", ctxFor(http));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res.json()).toEqual({
      task_id: "t1",
      status: "PENDING",
      image_url: null,
      fail_reason: null,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].kind).toBe("request");
    expect(calls[0].url).toBe("https://api.example.com/v1/images/tasks/t1");
    const init = calls[0].init as Parameters<HttpClient["request"]>[1];
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ Authorization: "Bearer sk-test" });
    expect(init.timeoutMs).toBeGreaterThan(0);
  });

  it("[SRV-12] returns an encoded fixed image_url", async () => {
    const { http } = stubHttp({
      request: okJson({ data: { status: "COMPLETED" } }),
    });
    const res = await handleTaskPoll(pollRequest("t:1"), "t:1", ctxFor(http));
    expect(await res.json()).toEqual({
      task_id: "t:1",
      status: "SUCCESS",
      image_url: "/api/task/t%3A1/content",
      fail_reason: null,
    });
  });

  it("never emits request_id from the poll response headers", async () => {
    const { http } = stubHttp({
      request: okJson(
        { data: { status: "IN_PROGRESS" } },
        200,
        { "x-oneapi-request-id": "req-poll-1" },
      ),
    });
    const res = await handleTaskPoll(pollRequest(), "t1", ctxFor(http));
    const body = await res.json();
    expect(body).toEqual({
      task_id: "t1",
      status: "PENDING",
      image_url: null,
      fail_reason: null,
    });
    expect(body).not.toHaveProperty("request_id");
  });

  it("maps FAILED statuses and falls back to 未知原因 when fail_reason is absent", async () => {
    const first = stubHttp({
      request: okJson({ data: { status: "CANCELLED", fail_reason: "用户取消" } }),
    });
    expect(await (await handleTaskPoll(pollRequest(), "t1", ctxFor(first.http))).json()).toEqual({
      task_id: "t1",
      status: "FAILED",
      image_url: null,
      fail_reason: "用户取消",
    });

    const second = stubHttp({ request: okJson({ data: { status: "EXPIRED" } }) });
    expect(await (await handleTaskPoll(pollRequest(), "t1", ctxFor(second.http))).json()).toEqual({
      task_id: "t1",
      status: "FAILED",
      image_url: null,
      fail_reason: "未知原因",
    });
  });

  it("rejects invalid taskId values with REQ_BAD_FORMAT before any upstream call", async () => {
    for (const taskId of ["", "a/b", "a b", "../x", "a".repeat(201)]) {
      const { http, calls } = stubHttp({ request: okJson({ data: { status: "PENDING" } }) });
      await expect(handleTaskPoll(pollRequest(), taskId, ctxFor(http))).rejects.toMatchObject({
        code: "REQ_BAD_FORMAT",
        details: "任务 ID 无效",
      });
      expect(calls).toHaveLength(0);
    }
  });

  it("requires a key through resolveUpstream", async () => {
    const { http, calls } = stubHttp({ request: okJson({ data: { status: "PENDING" } }) });
    await expect(
      handleTaskPoll(pollRequest("t1", {}), "t1", ctxFor(http)),
    ).rejects.toMatchObject({ code: "AUTH_MISSING_KEY" });
    expect(calls).toHaveLength(0);
  });

  it("maps 401/403/non-2xx, network and timeout failures", async () => {
    for (const [status, code] of [
      [401, "AUTH_INVALID_KEY"],
      [403, "AUTH_FORBIDDEN"],
      [500, "TASK_POLL_FAILED"],
    ] as const) {
      const { http } = stubHttp({ request: async () => ({ status, headers: {}, bytes: new Uint8Array() }) });
      await expect(handleTaskPoll(pollRequest(), "t1", ctxFor(http))).rejects.toMatchObject({
        code,
        ...(code === "TASK_POLL_FAILED" ? { details: "上游 500" } : {}),
      });
    }

    const network = stubHttp({
      request: async () => {
        throw new HttpError("NETWORK", "网络请求失败: boom");
      },
    });
    await expect(handleTaskPoll(pollRequest(), "t1", ctxFor(network.http))).rejects.toMatchObject({
      code: "GEN_UPSTREAM_NETWORK",
    });

    const timeout = stubHttp({
      request: async () => {
        throw new HttpError("TIMEOUT", "请求超时");
      },
    });
    await expect(handleTaskPoll(pollRequest(), "t1", ctxFor(timeout.http))).rejects.toMatchObject({
      code: "TASK_TIMEOUT",
    });
  });

  it("throws TASK_BAD_RESPONSE when the upstream body is not JSON", async () => {
    const { http } = stubHttp({
      request: async () => ({ status: 200, headers: {}, bytes: encoder.encode("not json") }),
    });
    await expect(handleTaskPoll(pollRequest(), "t1", ctxFor(http))).rejects.toMatchObject({
      code: "TASK_BAD_RESPONSE",
    });
  });
});

describe("handleTaskContent", () => {
  it("[SRV-18][P-11] streams before upstream completes and sniffs Content-Type from the first 512 bytes", async () => {
    const source = controllableBody();
    const { http, calls } = stubHttp({
      stream: async () => ({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: source.body,
      }),
    });
    source.push(pngHead(512));

    const requestStartedAt = performance.now();
    const res = await handleTaskContent(contentRequest(), "t1", ctxFor(http));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private");

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://api.example.com/v1/images/tasks/t1/content?index=0",
    );
    const init = calls[0].init as Parameters<HttpClient["stream"]>[1];
    expect(init.headers).toEqual({ Authorization: "Bearer sk-test" });

    const reader = res.body!.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("first chunk waited for upstream EOF")), 1000),
      ),
    ]);
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBe(512);
    const firstByteMs = performance.now() - requestStartedAt;

    const tail = new Uint8Array([1, 2, 3, 4]);
    source.push(tail);
    source.close();
    const second = await reader.read();
    expect(second.value).toEqual(tail);
    expect((await reader.read()).done).toBe(true);

    const big = new Uint8Array(16 * 1024 * 1024);
    big.set(PNG_PREFIX);
    const bigSource = controllableBody();
    bigSource.push(big);
    bigSource.close();
    const { http: bigHttp } = stubHttp({
      stream: async () => ({ status: 200, headers: {}, body: bigSource.body }),
    });
    const arrayBuffersBefore = process.memoryUsage().arrayBuffers;
    const bigRes = await handleTaskContent(contentRequest(), "t1", ctxFor(bigHttp));
    const bigReader = bigRes.body!.getReader();
    let totalBytes = 0;
    let peakArrayBuffers = arrayBuffersBefore;
    for (;;) {
      const chunk = await bigReader.read();
      if (chunk.done) break;
      totalBytes += chunk.value?.byteLength ?? 0;
      peakArrayBuffers = Math.max(peakArrayBuffers, process.memoryUsage().arrayBuffers);
    }
    expect(totalBytes).toBe(big.byteLength);
    reportPerf("P-11", {
      firstByteMs: Number(firstByteMs.toFixed(3)),
      extraMemoryBytes: Math.max(0, peakArrayBuffers - arrayBuffersBefore),
      base64Encodes: 0,
      streamedBytes: totalBytes,
    });
    expect(firstByteMs).toBeLessThanOrEqual(perfLatencyBudget(50));
    expect(peakArrayBuffers - arrayBuffersBefore).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it("only buffers the first 512 bytes for sniffing from a large chunk", async () => {
    const source = controllableBody();
    const large = pngHead(2048);
    source.push(large);
    source.close();
    const { http } = stubHttp({
      stream: async () => ({ status: 200, headers: {}, body: source.body }),
    });

    const res = await handleTaskContent(contentRequest(), "t1", ctxFor(http));
    expect(res.headers.get("content-type")).toBe("image/png");
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value?.byteLength).toBe(512);
    const rest = await reader.read();
    expect(rest.value).toEqual(large.subarray(512));
    expect((await reader.read()).done).toBe(true);
  });

  it("honors the optional index query parameter", async () => {
    const source = controllableBody();
    source.push(pngHead());
    source.close();
    const { http, calls } = stubHttp({
      stream: async () => ({ status: 200, headers: {}, body: source.body }),
    });
    const res = await handleTaskContent(contentRequest(2), "t1", ctxFor(http));
    expect(calls[0].url).toBe("https://api.example.com/v1/images/tasks/t1/content?index=2");
    await res.body!.cancel();
  });

  it("falls back to upstream image/* content-type only for non-signature formats", async () => {
    const source = controllableBody();
    source.push(new Uint8Array(600).fill(7));
    source.close();
    const { http } = stubHttp({
      stream: async () => ({
        status: 200,
        headers: { "content-type": "image/avif" },
        body: source.body,
      }),
    });
    const res = await handleTaskContent(contentRequest(), "t1", ctxFor(http));
    expect(res.headers.get("content-type")).toBe("image/avif");
    await res.body!.cancel();
  });

  it("rejects content that is not a sniffable image", async () => {
    const source = controllableBody();
    source.push(encoder.encode("<!doctype html><html>not an image</html>"));
    source.close();
    const { http } = stubHttp({
      stream: async () => ({
        status: 200,
        headers: { "content-type": "text/html" },
        body: source.body,
      }),
    });
    await expect(handleTaskContent(contentRequest(), "t1", ctxFor(http))).rejects.toMatchObject({
      code: "TASK_DOWNLOAD_FAILED",
    });
  });

  it("[P-11] aborts the upstream request and errors the stream when max bytes are exceeded", async () => {
    const source = controllableBody();
    let upstreamSignal: AbortSignal | undefined;
    const { http } = stubHttp({
      stream: async (_url, init) => {
        upstreamSignal = init.signal;
        return { status: 200, headers: {}, body: source.body };
      },
    });
    source.push(pngHead(512));

    const res = await handleTaskContent(
      contentRequest(),
      "t1",
      ctxFor(http, { TASK_CONTENT_MAX_BYTES: "600" }),
    );
    const reader = res.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(512);
    source.push(new Uint8Array(200).fill(1));
    await expect(reader.read()).rejects.toMatchObject({
      code: "TASK_DOWNLOAD_FAILED",
      details: expect.stringContaining("上限"),
    });
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it("propagates a downstream cancel to the upstream request", async () => {
    const source = controllableBody();
    let upstreamSignal: AbortSignal | undefined;
    const { http } = stubHttp({
      stream: async (_url, init) => {
        upstreamSignal = init.signal;
        return { status: 200, headers: {}, body: source.body };
      },
    });
    source.push(pngHead(512));
    const res = await handleTaskContent(contentRequest(), "t1", ctxFor(http));
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("client closed");
    expect(upstreamSignal?.aborted).toBe(true);
    expect(source.wasCanceled()).toBe(true);
  });

  it("maps upstream 401/403/non-2xx and network failures", async () => {
    for (const [status, code] of [
      [401, "AUTH_INVALID_KEY"],
      [403, "AUTH_FORBIDDEN"],
      [500, "TASK_DOWNLOAD_FAILED"],
    ] as const) {
      const { http } = stubHttp({
        stream: async () => ({
          status,
          headers: {},
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.close();
            },
          }),
        }),
      });
      await expect(handleTaskContent(contentRequest(), "t1", ctxFor(http))).rejects.toMatchObject({
        code,
        ...(code === "TASK_DOWNLOAD_FAILED" ? { details: "上游 500" } : {}),
      });
    }

    const network = stubHttp({
      stream: async () => {
        throw new HttpError("NETWORK", "网络请求失败: boom");
      },
    });
    await expect(
      handleTaskContent(contentRequest(), "t1", ctxFor(network.http)),
    ).rejects.toMatchObject({ code: "TASK_DOWNLOAD_FAILED" });

    const timeout = stubHttp({
      stream: async () => {
        throw new HttpError("TIMEOUT", "请求超时");
      },
    });
    await expect(
      handleTaskContent(contentRequest(), "t1", ctxFor(timeout.http)),
    ).rejects.toMatchObject({ code: "TASK_TIMEOUT" });
  });

  it("only calls the configured baseURL with the task credentials", async () => {
    const source = controllableBody();
    source.push(pngHead());
    source.close();
    const { http, calls } = stubHttp({
      stream: async () => ({ status: 200, headers: {}, body: source.body }),
    });
    const res = await handleTaskContent(contentRequest(), "t1", ctxFor(http));
    await res.arrayBuffer();
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).origin).toBe("https://api.example.com");
    const init = calls[0].init as Parameters<HttpClient["stream"]>[1];
    expect(init.headers?.Authorization).toBe("Bearer sk-test");
  });

  it("validates taskId like the poll handler", async () => {
    const { http, calls } = stubHttp();
    await expect(handleTaskContent(contentRequest(), "bad/id", ctxFor(http))).rejects.toMatchObject({
      code: "REQ_BAD_FORMAT",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("jsonResponse", () => {
  it("always sets UTF-8 JSON content type and merges extra headers", async () => {
    const res = jsonResponse({ ok: true }, 201, { "x-test": "yes" });
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("x-test")).toBe("yes");
    expect(await res.json()).toEqual({ ok: true });
  });
});
