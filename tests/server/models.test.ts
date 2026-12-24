import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/core/errors";
import { SIZES } from "@/lib/core/rules";
import { HttpError } from "@/lib/server/http";
import type { HttpClient } from "@/lib/server/http";
import type { RouteContext } from "@/lib/server/upstream";
import { handleModels, handleTestKey } from "@/lib/server/models";

const encoder = new TextEncoder();

function ctxFor(
  http: HttpClient,
  env: Record<string, string | undefined> = {},
): RouteContext {
  return { env, http, now: () => 0 };
}

type CapturedCall = { url: string; init: Parameters<HttpClient["request"]>[1] };

function stubHttp(request?: HttpClient["request"]): {
  http: HttpClient;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const http: HttpClient = {
    request: async (url, init) => {
      calls.push({ url, init });
      if (!request) throw new Error("unexpected http.request call");
      return request(url, init);
    },
    stream: async () => {
      throw new Error("unexpected http.stream call");
    },
    multipart: async () => {
      throw new Error("unexpected http.multipart call");
    },
    close: async () => {},
  };
  return { http, calls };
}

function jsonBody(
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): HttpClient["request"] {
  const bytes = encoder.encode(JSON.stringify(payload));
  return async () => ({ status, headers, bytes });
}

const AUTH_HEADERS = {
  "x-api-key": "sk-test",
  "x-base-url": "https://api.example.com/v1",
};

function modelsRequest(type?: string, headers: HeadersInit = AUTH_HEADERS): Request {
  const query = type === undefined ? "" : `?type=${type}`;
  return new Request(`http://localhost/api/models${query}`, { headers });
}

function testKeyRequest(key?: string, extra: HeadersInit = {}): Request {
  const headers = new Headers(extra);
  if (key !== undefined) headers.set("x-api-key", key);
  return new Request("http://localhost/api/test-key", { method: "POST", headers });
}

const EXPECTED_SIZES = ["auto", "1:1", "16:9", "9:16", "4:3", "3:4"];

describe("handleModels", () => {
  it("requires a key and never calls the upstream without one", async () => {
    const { http, calls } = stubHttp();
    await expect(handleModels(modelsRequest("image", {}), ctxFor(http))).rejects.toMatchObject({
      code: "AUTH_MISSING_KEY",
    });
    expect(calls).toHaveLength(0);
  });

  it("rejects unsafe base URLs with REQ_INVALID_UPSTREAM_URL before any call", async () => {
    const { http, calls } = stubHttp();
    await expect(
      handleModels(
        modelsRequest("image", {
          "x-api-key": "sk-test",
          "x-base-url": "http://169.254.169.254/v1",
        }),
        ctxFor(http),
      ),
    ).rejects.toMatchObject({ code: "REQ_INVALID_UPSTREAM_URL" });
    expect(calls).toHaveLength(0);
  });

  it("[SRV-16] returns source upstream image models with imagen support and fixed supportedSizes", async () => {
    const { http, calls } = stubHttp(
      jsonBody(200, {
        data: [
          { id: "gpt-image-2" },
          { id: "imagen-4" },
          { id: "gpt-4o-mini" },
          { id: "models/gpt-image-2" },
          { id: "custom-image-endpoint", supported_endpoint_types: ["openai-image"] },
        ],
      }),
    );
    const res = await handleModels(modelsRequest("image"), ctxFor(http));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const body = (await res.json()) as {
      models: Array<{ id: string; name: string; supportedSizes: string[] }>;
      source: string;
    };
    expect(body.source).toBe("upstream");
    expect(body.models.map((m) => m.id)).toEqual([
      "gpt-image-2",
      "imagen-4",
      "custom-image-endpoint",
    ]);
    for (const model of body.models) {
      expect(model.name).toBe(model.id);
      expect(model.supportedSizes).toEqual(EXPECTED_SIZES);
    }
    expect(EXPECTED_SIZES).toEqual(SIZES.map((size) => size.value));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.com/v1/models");
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.headers).toEqual({ Authorization: "Bearer sk-test" });
  });

  it("parses array, {data} and {models} shapes, strips the models/ prefix and dedupes", async () => {
    const payloads: unknown[] = [
      [{ id: "models/imagen-4" }, { id: "imagen-4" }],
      { data: [{ id: "models/gpt-image-2" }] },
      { models: [{ name: "models/imagen-4" }] },
    ];
    const expectedIds = [["imagen-4"], ["gpt-image-2"], ["imagen-4"]];
    for (let i = 0; i < payloads.length; i += 1) {
      const { http } = stubHttp(jsonBody(200, payloads[i]));
      const res = await handleModels(modelsRequest(), ctxFor(http));
      const body = (await res.json()) as { models: Array<{ id: string }> };
      expect(body.models.map((m) => m.id)).toEqual(expectedIds[i]);
    }
  });

  it("type=chat only returns text chat models as {id,name} and filters image/audio/video families", async () => {
    const { http } = stubHttp(
      jsonBody(200, {
        data: [
          "gpt-4o-mini",
          { id: "claude-3-7-sonnet" },
          "gemini-2.5-flash",
          { id: "gpt-image-2" },
          { id: "dall-e-3" },
          { id: "imagen-4" },
          { id: "nano-banana" },
          { id: "flux-kontext" },
          { id: "text-embedding-3-small" },
          { id: "whisper-1" },
          { id: "sora-2" },
          { id: "tts-1" },
        ],
      }),
    );
    const res = await handleModels(modelsRequest("chat"), ctxFor(http));
    expect(await res.json()).toEqual({
      models: [
        { id: "gpt-4o-mini", name: "gpt-4o-mini" },
        { id: "claude-3-7-sonnet", name: "claude-3-7-sonnet" },
        { id: "gemini-2.5-flash", name: "gemini-2.5-flash" },
      ],
      source: "upstream",
    });
  });

  it("[SRV-16] maps 401/403/other non-2xx, bad JSON and unknown shapes to contract errors", async () => {
    for (const [status, code] of [
      [401, "AUTH_INVALID_KEY"],
      [403, "AUTH_FORBIDDEN"],
      [500, "GEN_UPSTREAM_FAILED"],
    ] as const) {
      const { http } = stubHttp(async () => ({
        status,
        headers: {},
        bytes: new Uint8Array(),
      }));
      await expect(handleModels(modelsRequest(), ctxFor(http))).rejects.toMatchObject({ code });
    }

    const badJson = stubHttp(async () => ({
      status: 200,
      headers: {},
      bytes: encoder.encode("not json"),
    }));
    await expect(
      handleModels(modelsRequest(), ctxFor(badJson.http)),
    ).rejects.toMatchObject({ code: "GEN_UPSTREAM_BAD_RESPONSE" });

    const unknownShape = stubHttp(jsonBody(200, { nope: [] }));
    await expect(
      handleModels(modelsRequest(), ctxFor(unknownShape.http)),
    ).rejects.toMatchObject({ code: "GEN_UPSTREAM_BAD_RESPONSE" });

    const network = stubHttp(async () => {
      throw new HttpError("NETWORK", "网络请求失败: boom");
    });
    await expect(
      handleModels(modelsRequest(), ctxFor(network.http)),
    ).rejects.toMatchObject({ code: "GEN_UPSTREAM_NETWORK" });
  });

  it("uses exactly one upstream /models call per request and does not cache", async () => {
    const { http, calls } = stubHttp(jsonBody(200, { data: [{ id: "gpt-image-2" }] }));
    const ctx = ctxFor(http);
    const first = await handleModels(modelsRequest("image"), ctx);
    expect(first.status).toBe(200);
    expect(calls).toHaveLength(1);
    const second = await handleModels(modelsRequest("image"), ctx);
    expect(second.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/v1/models", "/v1/models"]);
  });
});

describe("handleTestKey", () => {
  it("trims x-api-key, calls /models once and returns the legacy success body", async () => {
    const { http, calls } = stubHttp(jsonBody(200, { data: [] }));
    const res = await handleTestKey(
      testKeyRequest("  sk-live  ", { "x-base-url": "https://api.example.com/v1" }),
      ctxFor(http),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: "API Key 验证通过" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.com/v1/models");
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.headers).toEqual({ Authorization: "Bearer sk-live" });
  });

  it("rejects missing or whitespace-only x-api-key without falling back to env", async () => {
    for (const request of [
      testKeyRequest(undefined, { "x-base-url": "https://api.example.com/v1" }),
      testKeyRequest("   ", { "x-base-url": "https://api.example.com/v1" }),
    ]) {
      const { http, calls } = stubHttp(jsonBody(200, {}));
      await expect(
        handleTestKey(
          request,
          ctxFor(http, {
            OPENAI_API_KEY: "sk-env-must-not-be-used",
            OPENAI_BASE_URL: "https://env.example.com/v1",
          }),
        ),
      ).rejects.toMatchObject({ code: "AUTH_MISSING_KEY" });
      expect(calls).toHaveLength(0);
    }
  });

  it("defaults the client base URL and still enforces SSRF/base URL validation", async () => {
    const ok = stubHttp(jsonBody(200, {}));
    await handleTestKey(testKeyRequest("sk-live"), ctxFor(ok.http));
    expect(ok.calls[0].url).toBe("https://api.openai.com/v1/models");

    const unsafe = stubHttp(jsonBody(200, {}));
    await expect(
      handleTestKey(
        testKeyRequest("sk-live", { "x-base-url": "http://169.254.169.254/v1" }),
        ctxFor(unsafe.http),
      ),
    ).rejects.toMatchObject({ code: "REQ_INVALID_UPSTREAM_URL" });
    expect(unsafe.calls).toHaveLength(0);
  });

  it("maps 401/403 and other non-2xx with error message details", async () => {
    for (const [status, code] of [
      [401, "AUTH_INVALID_KEY"],
      [403, "AUTH_FORBIDDEN"],
    ] as const) {
      const { http } = stubHttp(async () => ({ status, headers: {}, bytes: new Uint8Array() }));
      await expect(handleTestKey(testKeyRequest("sk-live"), ctxFor(http))).rejects.toMatchObject({
        code,
      });
    }

    const { http } = stubHttp(
      jsonBody(500, { error: { message: "模型列表不可用" } }),
    );
    await expect(handleTestKey(testKeyRequest("sk-live"), ctxFor(http))).rejects.toMatchObject({
      code: "GEN_UPSTREAM_FAILED",
      details: "500 模型列表不可用",
    });
  });

  it("only accepts a 2xx with parseable JSON", async () => {
    const invalid = stubHttp(async () => ({
      status: 200,
      headers: {},
      bytes: encoder.encode("not json"),
    }));
    await expect(
      handleTestKey(testKeyRequest("sk-live"), ctxFor(invalid.http)),
    ).rejects.toMatchObject({ code: "GEN_UPSTREAM_BAD_RESPONSE", details: "verify" });

    const empty = stubHttp(async () => ({ status: 204, headers: {}, bytes: new Uint8Array() }));
    await expect(
      handleTestKey(testKeyRequest("sk-live"), ctxFor(empty.http)),
    ).rejects.toMatchObject({ code: "GEN_UPSTREAM_BAD_RESPONSE", details: "verify" });
  });

  it("truncates long error details to at most 300 chars", async () => {
    const longMessage = "x".repeat(1000);
    const { http } = stubHttp(jsonBody(500, { error: { message: longMessage } }));
    let caught: unknown;
    try {
      await handleTestKey(testKeyRequest("sk-live"), ctxFor(http));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const apiError = caught as ApiError;
    expect(apiError.code).toBe("GEN_UPSTREAM_FAILED");
    expect(apiError.details).toBeTruthy();
    expect(apiError.details!.length).toBeLessThanOrEqual(300);
    expect(apiError.details!.startsWith("500 xxx")).toBe(true);
  });

  it("maps network errors to GEN_UPSTREAM_NETWORK", async () => {
    const { http } = stubHttp(async () => {
      throw new HttpError("NETWORK", "网络请求失败: boom");
    });
    await expect(handleTestKey(testKeyRequest("sk-live"), ctxFor(http))).rejects.toMatchObject({
      code: "GEN_UPSTREAM_NETWORK",
    });
  });
});
