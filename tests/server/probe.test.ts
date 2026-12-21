import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { PROBE_STEPS, handleBananaProbe } from "@/lib/server/probe";
import { HttpError } from "@/lib/server/http";
import type { HttpClient, HttpRequestInit, HttpResponse } from "@/lib/server/http";
import type { RouteContext } from "@/lib/server/upstream";

interface Reply {
  status?: number;
  body?: unknown;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  error?: Error;
}

type Handler = (url: string, init: HttpRequestInit) => Reply | Promise<Reply>;

function makeHttp(handler: Handler) {
  const calls: Array<{ url: string; init: HttpRequestInit }> = [];
  const request = async (url: string, init: HttpRequestInit): Promise<HttpResponse> => {
    calls.push({ url, init });
    const reply = await handler(url, init);
    if (reply.error) throw reply.error;
    if (reply.bytes !== undefined) {
      return { status: reply.status ?? 200, headers: reply.headers ?? {}, bytes: reply.bytes };
    }
    const text =
      reply.body === undefined
        ? ""
        : typeof reply.body === "string"
          ? reply.body
          : JSON.stringify(reply.body);
    return {
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
      bytes: new TextEncoder().encode(text),
    };
  };
  const http = {
    request,
    stream: vi.fn(),
    multipart: vi.fn(),
    close: vi.fn(),
  } as unknown as HttpClient;
  return { http, calls };
}

function pathOf(url: string): string {
  return new URL(url).pathname;
}

function context(
  http: HttpClient,
  env: RouteContext["env"] = {},
  now: () => number = () => 1000
): RouteContext {
  return { env, http, now };
}

function probeRequest(
  body: unknown,
  options: { key?: string | null; base?: string; signal?: AbortSignal } = {}
): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.key !== null) headers["x-api-key"] = options.key ?? "sk-test";
  headers["x-base-url"] = options.base ?? "https://api.example/v1";
  return new Request("https://app.example/api/banana/probe", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: options.signal,
  });
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const PNG_B64 = Buffer.from(PNG).toString("base64");
const OPAQUE = "A single red apple centered on a plain white background, soft studio light, no text, no border.";
const TRANSPARENT = "A single red apple centered, isolated on a fully transparent background, no shadow, no backdrop.";

describe("banana probe [SRV-32] steps", () => {
  it("exports the five probe steps in order", () => {
    expect(PROBE_STEPS).toEqual(["models", "image", "transparent", "chat", "gemini"]);
  });

  it("models step lists models, filters banana candidates and records summary", async () => {
    let now = 1000;
    const { http, calls } = makeHttp(() => {
      now += 25;
      return {
        body: {
          data: [
            { id: "gpt-image-1" },
            { id: "nano-banana-pro" },
            { id: "nano-banana-pro" },
            { id: "gemini-2.0-flash-image" },
            { id: "text-embedding-3" },
          ],
        },
      };
    });
    const request = probeRequest({ step: "models" });
    const response = await handleBananaProbe(request, context(http, {}, () => now));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toMatchObject({
      step: "models",
      ok: true,
      status: 200,
      modelCount: 4,
      detail: "共 4 个模型，香蕉候选 2 个",
    });
    expect(data.candidates).toEqual(["nano-banana-pro", "gemini-2.0-flash-image"]);
    expect(data.ms).toBe(25);
    expect(data.url).toBe("https://api.example/v1/models");
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.headers?.Authorization).toBe("Bearer sk-test");
    expect(calls[0].init.signal).toBe(request.signal);
    expect(calls[0].init.timeoutMs).toBe(55000);
  });

  it("models step reports HTTP errors with clipped error text", async () => {
    const { http } = makeHttp(() => ({
      status: 500,
      body: { error: { message: "x".repeat(2000) } },
    }));
    const response = await handleBananaProbe(probeRequest({ step: "models" }), context(http));
    const data = await response.json();
    expect(data.ok).toBe(false);
    expect(data.status).toBe(500);
    expect(data.errorText).toContain("HTTP 500");
    expect(data.errorText.length).toBeLessThanOrEqual(400);
    expect(data.detail).toBe("共 0 个模型，香蕉候选 0 个");
  });

  it("image step posts the generation body and returns b64/mime compat fields", async () => {
    let sent: Record<string, unknown> | undefined;
    const { http, calls } = makeHttp((_url, init) => {
      sent = JSON.parse(String(init.body));
      return { body: { data: [{ b64_json: PNG_B64 }] } };
    });
    const response = await handleBananaProbe(
      probeRequest({ step: "image", model: "gpt-image-1" }),
      context(http)
    );
    const data = await response.json();
    expect(data).toMatchObject({ step: "image", ok: true, status: 200, b64: PNG_B64, mime: "image/png" });
    expect(data.detail).toBe("返回图片 image/png");
    expect(data.url).toBe("https://api.example/v1/images/generations");
    expect(sent).toEqual({
      model: "gpt-image-1",
      prompt: OPAQUE,
      n: 1,
      size: "1024x1024",
      response_format: "b64_json",
    });
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers?.Authorization).toBe("Bearer sk-test");
    expect(calls[0].init.headers?.["content-type"]).toBe("application/json");
  });

  it("transparent step adds background/output_format and its transparent prompt", async () => {
    let sent: Record<string, unknown> | undefined;
    const { http } = makeHttp((_url, init) => {
      sent = JSON.parse(String(init.body));
      return { body: { data: [{ b64_json: PNG_B64 }] } };
    });
    const response = await handleBananaProbe(
      probeRequest({ step: "transparent", model: "gpt-image-1" }),
      context(http)
    );
    const data = await response.json();
    expect(data.ok).toBe(true);
    expect(sent).toEqual({
      model: "gpt-image-1",
      prompt: TRANSPARENT,
      n: 1,
      size: "1024x1024",
      response_format: "b64_json",
      background: "transparent",
      output_format: "png",
    });
  });

  it("image step downloads first.url without credentials and sniffs the bytes", async () => {
    const { http, calls } = makeHttp((url) => {
      if (pathOf(url) === "/v1/images/generations") {
        return { body: { data: [{ url: "https://cdn.example/out.png?sig=1" }] } };
      }
      if (url === "https://cdn.example/out.png?sig=1") {
        return { bytes: PNG, headers: { "content-type": "image/png" } };
      }
      throw new Error("unexpected url " + url);
    });
    const request = probeRequest({ step: "image", model: "gpt-image-1" });
    const response = await handleBananaProbe(request, context(http));
    const data = await response.json();
    expect(data).toMatchObject({ ok: true, status: 200, b64: PNG_B64, mime: "image/png" });
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe("https://cdn.example/out.png?sig=1");
    expect(calls[1].init.method).toBe("GET");
    const headers = calls[1].init.headers ?? {};
    expect(headers.Authorization).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["x-goog-api-key"]).toBeUndefined();
    expect(headers.accept).toBe("image/*");
    expect(calls[1].init.signal).toBe(request.signal);
    expect(calls[1].init.timeoutMs).toBe(55000);
    expect(calls[1].init.proxyUrl).toBeUndefined();
  });

  it("[SRV-02] blocks a private first.url before downloading and returns a step-level failure", async () => {
    const { http, calls } = makeHttp((url) => {
      if (pathOf(url) === "/v1/images/generations") {
        return { body: { data: [{ url: "http://127.0.0.1/secret.png" }] } };
      }
      throw new Error("download must not be attempted");
    });
    const response = await handleBananaProbe(
      probeRequest({ step: "image", model: "gpt-image-1" }),
      context(http, { NODE_ENV: "production" })
    );
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(data.ok).toBe(false);
    expect(data.status).toBe(0);
    expect(data.url).toBe("");
    expect(data.errorText).toMatch(/不允许/);
    expect(data.errorText.length).toBeLessThanOrEqual(400);
    expect(calls).toHaveLength(1);
  });

  it("chat step sends modalities and parses a data URL from message.images", async () => {
    let sent: Record<string, unknown> | undefined;
    const { http } = makeHttp((_url, init) => {
      sent = JSON.parse(String(init.body));
      return {
        body: { choices: [{ message: { images: ["data:image/png;base64," + PNG_B64] } }] },
      };
    });
    const response = await handleBananaProbe(
      probeRequest({ step: "chat", model: "nano-banana-pro" }),
      context(http)
    );
    const data = await response.json();
    expect(data).toMatchObject({ ok: true, b64: PNG_B64, mime: "image/png", status: 200 });
    expect(data.detail).toContain("chat");
    expect(sent).toEqual({
      model: "nano-banana-pro",
      messages: [{ role: "user", content: TRANSPARENT }],
      modalities: ["image", "text"],
    });
  });

  it("gemini step avoids duplicate v1beta and per-segment encodes the model path", async () => {
    let sent: Record<string, unknown> | undefined;
    const { http, calls } = makeHttp((_url, init) => {
      sent = JSON.parse(String(init.body));
      return {
        body: {
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "image/png", data: PNG_B64 } }],
              },
            },
          ],
        },
      };
    });
    const response = await handleBananaProbe(
      probeRequest({ step: "gemini", model: "vendors/acme/nano banana" }, { base: "https://api.example/v1beta" }),
      context(http)
    );
    const data = await response.json();
    expect(data).toMatchObject({ step: "gemini", ok: true, status: 200, b64: PNG_B64, mime: "image/png" });
    expect(data.detail).toContain("Gemini");
    expect(calls[0].url).toBe(
      "https://api.example/v1beta/models/vendors/acme/nano%20banana:generateContent"
    );
    expect(calls[0].init.headers?.Authorization).toBe("Bearer sk-test");
    expect(calls[0].init.headers?.["x-goog-api-key"]).toBe("sk-test");
    expect(sent).toMatchObject({
      contents: [{ role: "user", parts: [{ text: OPAQUE }] }],
      generationConfig: { responseModalities: ["IMAGE"] },
    });
  });

  it("returns a clipped step-level error when a 200 image response has no image", async () => {
    const { http } = makeHttp(() => ({ body: { data: [] } }));
    const data = await (await handleBananaProbe(
      probeRequest({ step: "image", model: "gpt-image-1" }),
      context(http)
    )).json();
    expect(data.ok).toBe(false);
    expect(data.status).toBe(200);
    expect(data.detail).toBe("HTTP 200，但没有解析到图片");
    expect(data.errorText.length).toBeLessThanOrEqual(400);
  });

  it("returns a step-level failure for non-2xx generation responses", async () => {
    const { http } = makeHttp(() => ({
      status: 400,
      body: { error: { message: "bad model" } },
    }));
    const data = await (await handleBananaProbe(
      probeRequest({ step: "image", model: "gpt-image-1" }),
      context(http)
    )).json();
    expect(data).toMatchObject({ ok: false, status: 400 });
    expect(data.errorText).toContain("HTTP 400");
    expect(data.errorText).toContain("bad model");
  });
});

describe("banana probe bounds and validation [SRV-06 / SRV-32]", () => {
  it("uses a 55s per-step timeout and clamps to the platform cap", async () => {
    const a = makeHttp(() => ({ body: { data: [] } }));
    await handleBananaProbe(probeRequest({ step: "models" }), context(a.http));
    expect(a.calls[0].init.timeoutMs).toBe(55000);

    const b = makeHttp(() => ({ body: { data: [] } }));
    await handleBananaProbe(
      probeRequest({ step: "models" }),
      context(b.http, { VERCEL: "1" })
    );
    expect(b.calls[0].init.timeoutMs).toBe(50000);
  });

  it("[SRV-32] rejects a missing API key before any upstream request", async () => {
    const { http, calls } = makeHttp(() => ({ body: {} }));
    await expect(
      handleBananaProbe(probeRequest({ step: "models" }, { key: null }), context(http))
    ).rejects.toMatchObject({ code: "AUTH_MISSING_KEY" });
    expect(calls).toHaveLength(0);
  });

  it("rejects invalid probe bodies before any upstream request", async () => {
    const { http, calls } = makeHttp(() => ({ body: {} }));
    await expect(
      handleBananaProbe(probeRequest({ step: "nope" }), context(http))
    ).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    await expect(
      handleBananaProbe(probeRequest({ step: "image" }), context(http))
    ).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    await expect(
      handleBananaProbe(probeRequest({ step: "models", extra: 1 }), context(http))
    ).rejects.toMatchObject({ code: "REQ_BAD_FORMAT" });
    expect(calls).toHaveLength(0);
  });

  it("forwards the request AbortSignal and stops as a step-level failure when aborted", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const { http } = makeHttp((_url, init) => {
      seen = init.signal;
      controller.abort();
      throw new HttpError("ABORTED", "请求已取消");
    });
    const request = probeRequest({ step: "models" }, { signal: controller.signal });
    const data = await (await handleBananaProbe(request, context(http))).json();
    expect(seen).toBe(request.signal);
    expect(data.ok).toBe(false);
    expect(data.status).toBe(0);
    expect(data.errorText).toContain("取消");
  });

  it("rejects an oversized probe body with REQ_BODY_TOO_LARGE", async () => {
    const { http, calls } = makeHttp(() => ({ body: {} }));
    const huge = JSON.stringify({ step: "models", padding: "x".repeat(1024 * 1024 + 10) });
    await expect(
      handleBananaProbe(probeRequest(JSON.parse(huge)), context(http, { GEN_MAX_BODY_MB: "1" }))
    ).rejects.toMatchObject({ code: "REQ_BODY_TOO_LARGE" });
    expect(calls).toHaveLength(0);
  });
});
