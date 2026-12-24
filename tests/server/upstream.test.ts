import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/core/errors";
import { parseGenerateMeta } from "@/lib/core/schema";
import {
  readBodyLimited,
  readJsonLimited,
  readMultipartGenerate,
  relayRequestIdFromHeaders,
  relayRootOf,
  resolveUpstream,
  timeoutBudget,
  upstreamUrl,
} from "@/lib/server/upstream";
import type { RouteContext, UpstreamConfig } from "@/lib/server/upstream";

afterEach(() => {
  vi.unstubAllGlobals();
});

function errorFrom(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected an ApiError");
}

async function rejectionFrom(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected a rejected ApiError");
}

function streamRequest(chunks: string[], headers?: HeadersInit): Request {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Request("http://localhost/api/generate", {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit);
}

function imageFile(name: string, bytes: number[] = [1, 2, 3], type = "image/png"): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

function baseMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: "standard",
    prompt: "一只猫",
    model: "gpt-image-2",
    size: "auto",
    quality: "1k",
    outputFormat: "static",
    refLabels: [],
    primaryRef: null,
    asyncMode: "auto",
    ...overrides,
  };
}

function formRequest(form: FormData): Request {
  return new Request("http://localhost/api/generate", { method: "POST", body: form });
}

function newMetaForm(meta: unknown, imageCount = 0): FormData {
  const form = new FormData();
  form.append("meta", typeof meta === "string" ? meta : JSON.stringify(meta));
  for (let index = 0; index < imageCount; index += 1) {
    form.append("image", imageFile("image_" + (index + 1) + ".png", [index + 1]));
  }
  return form;
}

function legacyForm(prompt = "一只猫"): FormData {
  const form = new FormData();
  form.append("prompt", prompt);
  return form;
}

describe("resolveUpstream", () => {
  it("[SRV-19] trims x-api-key and uses the default client base URL", () => {
    const config = resolveUpstream(new Headers({ "x-api-key": "  sk-client  " }), {});
    expect(config).toEqual({
      apiKey: "sk-client",
      baseURL: "https://api.openai.com/v1",
      proxyUrl: "",
      usingServerKey: false,
    });
  });

  it("[SRV-19] treats whitespace-only and missing keys as missing", () => {
    expect(errorFrom(() => resolveUpstream(new Headers({ "x-api-key": "   " }), {})).code).toBe(
      "AUTH_MISSING_KEY",
    );
    expect(errorFrom(() => resolveUpstream(new Headers(), {})).code).toBe("AUTH_MISSING_KEY");
  });

  it("trims client base and proxy URLs", () => {
    const config = resolveUpstream(
      new Headers({
        "x-api-key": "sk",
        "x-base-url": "  https://api.example.com/v1  ",
        "x-proxy-url": "  https://proxy.example.com:8443  ",
      }),
      {},
    );
    expect(config.baseURL).toBe("https://api.example.com/v1");
    expect(config.proxyUrl).toBe("https://proxy.example.com:8443");
  });

  it("maps invalid client base and proxy URLs to REQ_INVALID_UPSTREAM_URL", () => {
    const env = { NODE_ENV: "production" };
    const baseErr = errorFrom(() =>
      resolveUpstream(
        new Headers({ "x-api-key": "sk", "x-base-url": "http://127.0.0.1:1234/v1" }),
        env,
      ),
    );
    expect(baseErr.code).toBe("REQ_INVALID_UPSTREAM_URL");
    expect(baseErr.details).toBeTruthy();

    const proxyErr = errorFrom(() =>
      resolveUpstream(
        new Headers({ "x-api-key": "sk", "x-proxy-url": "http://169.254.169.254:80" }),
        env,
      ),
    );
    expect(proxyErr.code).toBe("REQ_INVALID_UPSTREAM_URL");
    expect(proxyErr.details).toBeTruthy();
  });

  it("defaults blank client base and proxy to the documented values", () => {
    const config = resolveUpstream(
      new Headers({ "x-api-key": "sk", "x-base-url": "   ", "x-proxy-url": " 	 " }),
      {},
    );
    expect(config.baseURL).toBe("https://api.openai.com/v1");
    expect(config.proxyUrl).toBe("");
    expect(config.usingServerKey).toBe(false);
  });

  it("[SRV-37] env-key mode ignores client URLs and validates env URLs", () => {
    const config = resolveUpstream(
      new Headers({
        "x-api-key": "   ",
        "x-base-url": "http://127.0.0.1:1",
        "x-proxy-url": "not a url",
      }),
      {
        OPENAI_API_KEY: " sk-env ",
        OPENAI_BASE_URL: " https://up.example.com/v1 ",
        OPENAI_PROXY_URL: " https://proxy.example.com ",
      },
    );
    expect(config).toEqual({
      apiKey: "sk-env",
      baseURL: "https://up.example.com/v1",
      proxyUrl: "https://proxy.example.com",
      usingServerKey: true,
    });
  });

  it("env-key mode defaults base URL and proxy and rejects a blank env key", () => {
    const config = resolveUpstream(new Headers(), { OPENAI_API_KEY: "sk-env" });
    expect(config.baseURL).toBe("https://api.openai.com/v1");
    expect(config.proxyUrl).toBe("");
    expect(config.usingServerKey).toBe(true);
    expect(errorFrom(() => resolveUpstream(new Headers(), { OPENAI_API_KEY: "   " })).code).toBe(
      "AUTH_MISSING_KEY",
    );
  });

  it("validates environment-supplied base and proxy URLs", () => {
    const env = { NODE_ENV: "production", OPENAI_API_KEY: "sk-env" };
    expect(
      errorFrom(() =>
        resolveUpstream(new Headers(), { ...env, OPENAI_BASE_URL: "http://127.0.0.1:1/v1" }),
      ).code,
    ).toBe("REQ_INVALID_UPSTREAM_URL");
    expect(
      errorFrom(() =>
        resolveUpstream(new Headers(), { ...env, OPENAI_PROXY_URL: "http://169.254.169.254" }),
      ).code,
    ).toBe("REQ_INVALID_UPSTREAM_URL");
  });

  it("exports the UpstreamConfig and RouteContext contracts", () => {
    const config: UpstreamConfig = {
      apiKey: "k",
      baseURL: "https://api.openai.com/v1",
      proxyUrl: "",
      usingServerKey: false,
    };
    const context: RouteContext = { env: {}, http: {} as RouteContext["http"], now: () => 7 };
    expect(config.apiKey).toBe("k");
    expect(context.now()).toBe(7);
  });
});

describe("upstreamUrl and relayRootOf", () => {
  it("[SRV-15] joins path segments and preserves a /v1 prefix", () => {
    expect(upstreamUrl("https://api.example.com/v1/", ["images", "generations"])).toBe(
      "https://api.example.com/v1/images/generations",
    );
    expect(upstreamUrl("https://api.example.com/v1///", ["images", "generations"])).toBe(
      "https://api.example.com/v1/images/generations",
    );
    expect(upstreamUrl("https://api.example.com/base/v1", ["models"])).toBe(
      "https://api.example.com/base/v1/models",
    );
    expect(upstreamUrl("https://api.example.com", ["images", "generations"])).toBe(
      "https://api.example.com/images/generations",
    );
  });

  it("encodes each path segment, including embedded slashes", () => {
    expect(upstreamUrl("https://x.com/base/v1", ["models", "a/b"])).toBe(
      "https://x.com/base/v1/models/a%2Fb",
    );
    expect(upstreamUrl("https://x.com/v1", ["files", "a b?c#d"])).toBe(
      "https://x.com/v1/files/a%20b%3Fc%23d",
    );
  });

  it("appends query parameters through URLSearchParams", () => {
    const url = upstreamUrl("https://x.com/v1", ["models"], { type: "image", "a b": "c&d" });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe("https://x.com/v1/models");
    expect(parsed.searchParams.get("type")).toBe("image");
    expect(parsed.searchParams.get("a b")).toBe("c&d");
  });

  it("rejects bases with query, hash, credentials or an invalid scheme", () => {
    const badBases = [
      "not a url",
      "ftp://x.com/v1",
      "https://user:pass@x.com/v1",
      "https://user@x.com/v1",
      "https://x.com/v1?x=1",
      "https://x.com/v1?",
      "https://x.com/v1#frag",
    ];
    for (const base of badBases) {
      expect(errorFrom(() => upstreamUrl(base, ["a"])).code).toBe("REQ_INVALID_UPSTREAM_URL");
    }
  });

  it("[SRV-15] relayRootOf is re-exported and strips a trailing /v1", () => {
    expect(relayRootOf("https://x.com/sub/v1/")).toBe("https://x.com/sub");
    expect(relayRootOf("https://x.com/v1")).toBe("https://x.com");
  });
});

describe("readBodyLimited", () => {
  it("[SRV-01] counts actual bytes across chunks and rejects once the total exceeds the limit", async () => {
    const request = streamRequest(["x".repeat(600), "x".repeat(600)]);
    const error = await rejectionFrom(readBodyLimited(request, 1000));
    expect(error.code).toBe("REQ_BODY_TOO_LARGE");
  });

  it("concatenates chunks and accepts a body exactly at the limit", async () => {
    const bytes = await readBodyLimited(streamRequest(["hel", "lo"]), 5);
    expect(new TextDecoder().decode(bytes)).toBe("hello");
    expect(bytes).toBeInstanceOf(Uint8Array);
  });

  it("returns an empty Uint8Array when there is no request body", async () => {
    const bytes = await readBodyLimited(new Request("http://localhost/empty"), 10);
    expect(bytes).toEqual(new Uint8Array(0));
  });

  it("cancels a live stream immediately when a chunk crosses the limit", async () => {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls <= 2) controller.enqueue(new Uint8Array(600));
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const request = new Request("http://localhost/api/generate", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    const error = await rejectionFrom(readBodyLimited(request, 1000));
    expect(error.code).toBe("REQ_BODY_TOO_LARGE");
    expect(cancelled).toBe(true);
    expect(pulls).toBe(2);
  });

  it("does not trust Content-Length in either direction", async () => {
    const underClaimed = new Request("http://localhost/api/generate", {
      method: "POST",
      headers: { "content-length": "1" },
      body: (() => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(600));
            controller.enqueue(new Uint8Array(600));
            controller.close();
          },
        });
        return stream;
      })(),
      duplex: "half",
    } as RequestInit);
    expect((await rejectionFrom(readBodyLimited(underClaimed, 1000))).code).toBe(
      "REQ_BODY_TOO_LARGE",
    );

    const overClaimed = streamRequest(["abc"], { "content-length": "99999" });
    expect(new TextDecoder().decode(await readBodyLimited(overClaimed, 3))).toBe("abc");
  });
});

describe("readJsonLimited", () => {
  it("[SRV-09] returns null and arrays so the schema rejects them with REQ_BAD_FORMAT", async () => {
    const nullValue = await readJsonLimited(
      new Request("http://localhost/api/optimize", { method: "POST", body: "null" }),
      1024,
    );
    expect(nullValue).toBeNull();
    expect(errorFrom(() => parseGenerateMeta(nullValue)).code).toBe("REQ_BAD_FORMAT");

    const arrayValue = await readJsonLimited(
      new Request("http://localhost/api/optimize", { method: "POST", body: "[]" }),
      1024,
    );
    expect(arrayValue).toEqual([]);
    expect(errorFrom(() => parseGenerateMeta(arrayValue)).code).toBe("REQ_BAD_FORMAT");
  });

  it("parses valid JSON objects", async () => {
    const value = await readJsonLimited(
      new Request("http://localhost/api/optimize", {
        method: "POST",
        body: JSON.stringify({ prompt: "猫", nested: [1, 2] }),
      }),
      1024,
    );
    expect(value).toEqual({ prompt: "猫", nested: [1, 2] });
  });

  it("rejects empty, malformed and non-UTF-8 bodies with REQ_BAD_FORMAT", async () => {
    for (const body of ["", "{", "{\"a\":", "not json"]) {
      const error = await rejectionFrom(
        readJsonLimited(new Request("http://localhost/json", { method: "POST", body }), 1024),
      );
      expect(error.code).toBe("REQ_BAD_FORMAT");
    }
  });

  it("applies the byte limit before parsing", async () => {
    const error = await rejectionFrom(
      readJsonLimited(
        new Request("http://localhost/json", { method: "POST", body: "123456" }),
        3,
      ),
    );
    expect(error.code).toBe("REQ_BODY_TOO_LARGE");
  });
});

describe("timeoutBudget", () => {
  it("[SRV-06] uses GEN_TIMEOUT_MS and leaves the full budget before work starts", () => {
    expect(timeoutBudget({}, "standard", 60_000, 0, 0)).toBe(55_000);
    expect(timeoutBudget({ GEN_TIMEOUT_MS: "30000" }, "standard", 30_000, 1_000, 5_000)).toBe(
      26_000,
    );
    expect(timeoutBudget({}, "standard", 10_000, 1_000, 2_000)).toBe(10_000);
  });

  it("applies the Vercel 50s cap and returns zero after the shared budget is spent", () => {
    expect(timeoutBudget({ VERCEL: "1" }, "standard", 60_000, 0, 0)).toBe(50_000);
    expect(timeoutBudget({ VERCEL: "1" }, "standard", 60_000, 0, 10_000)).toBe(40_000);
    expect(timeoutBudget({ VERCEL: "1", GEN_TIMEOUT_MS: "30000" }, "standard", 30_000, 0, 0)).toBe(
      30_000,
    );
    expect(timeoutBudget({}, "standard", 60_000, 0, 60_000)).toBe(0);
    expect(timeoutBudget({}, "standard", 60_000, 0, 999_999)).toBe(0);
  });

  it("applies the Workers 90s cap, which takes precedence over VERCEL", () => {
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    expect(timeoutBudget({ GEN_TIMEOUT_MS: "100000" }, "standard", 100_000, 0, 0)).toBe(90_000);
    expect(
      timeoutBudget({ GEN_TIMEOUT_MS: "100000" }, "standard", 100_000, 0, 10_000),
    ).toBe(80_000);
    expect(
      timeoutBudget({ VERCEL: "1", GEN_TIMEOUT_MS: "100000" }, "standard", 100_000, 0, 0),
    ).toBe(90_000);
  });

  it("uses BANANA_TIMEOUT_MS for banana calls", () => {
    expect(timeoutBudget({}, "banana", 999_999, 0, 0)).toBe(55_000);
    expect(timeoutBudget({ BANANA_TIMEOUT_MS: "20000" }, "banana", 20_000, 0, 5_000)).toBe(15_000);
    expect(timeoutBudget({ VERCEL: "1" }, "banana", 999_999, 0, 0)).toBe(50_000);
  });

  it("caps optimize per-call time by OPT_TOTAL_BUDGET_MS and the platform cap", () => {
    expect(timeoutBudget({}, "optimize", 45_000, 0, 0)).toBe(45_000);
    expect(timeoutBudget({}, "optimize", 45_000, 0, 6_000)).toBe(44_000);
    expect(timeoutBudget({}, "optimize", 45_000, 0, 49_000)).toBe(1_000);
    expect(timeoutBudget({}, "optimize", 45_000, 0, 50_000)).toBe(0);
    expect(timeoutBudget({}, "optimize", 60_000, 0, 0)).toBe(50_000);
    expect(timeoutBudget({ OPT_TOTAL_BUDGET_MS: "8000" }, "optimize", 45_000, 0, 0)).toBe(8_000);
    expect(
      timeoutBudget({ VERCEL: "1", OPT_TOTAL_BUDGET_MS: "100000" }, "optimize", 999_999, 0, 0),
    ).toBe(50_000);
  });
});

describe("relayRequestIdFromHeaders", () => {
  it("reads the request id case-insensitively, trims it and prefers the NewAPI header", () => {
    expect(relayRequestIdFromHeaders(new Headers({ "x-oneapi-request-id": "  req-1  " }))).toBe(
      "req-1",
    );
    expect(relayRequestIdFromHeaders({ "X-Request-ID": " r2 " })).toBe("r2");
    expect(relayRequestIdFromHeaders({ "Request-Id": "r3" })).toBe("r3");
    expect(
      relayRequestIdFromHeaders(
        new Headers([
          ["x-request-id", "fallback"],
          ["x-oneapi-request-id", "preferred"],
          ["request-id", "last"],
        ]),
      ),
    ).toBe("preferred");
    expect(
      relayRequestIdFromHeaders({ "x-oneapi-request-id": "   ", "x-request-id": " fallback " }),
    ).toBe("fallback");
  });

  it("returns undefined when no supported header has a non-empty value", () => {
    expect(relayRequestIdFromHeaders({})).toBeUndefined();
    expect(relayRequestIdFromHeaders(new Headers({ "l-request-id": "cdn-only" }))).toBeUndefined();
    expect(relayRequestIdFromHeaders({ "x-oneapi-request-id": "  " })).toBeUndefined();
  });
});

describe("readMultipartGenerate: new meta layout", () => {
  it("parses meta, defaults omitted asyncMode to auto and preserves image order", async () => {
    const meta = baseMeta({ prompt: "  猫猫  ", model: "  gpt-image-2  ", refLabels: [1, 2], primaryRef: 2 });
    delete meta.asyncMode;
    const form = new FormData();
    form.append("meta", JSON.stringify(meta));
    form.append("image", imageFile("second.png", [2, 2]));
    form.append("image", imageFile("first.png", [1, 1]));
    const input = await readMultipartGenerate(formRequest(form), {});
    expect(input.meta.asyncMode).toBe("auto");
    expect(input.meta.prompt).toBe("猫猫");
    expect(input.meta.model).toBe("gpt-image-2");
    expect(input.meta.refLabels).toEqual([1, 2]);
    expect(input.meta.primaryRef).toBe(2);
    expect(input.images.map((image) => image.filename)).toEqual(["second.png", "first.png"]);
    expect(input.images.map((image) => Array.from(image.bytes))).toEqual([[2, 2], [1, 1]]);
    expect(input.images.map((image) => image.mime)).toEqual(["image/png", "image/png"]);
    expect(input.mask).toBeUndefined();
  });

  it("accepts banana meta with a mask and exposes its mime and bytes", async () => {
    const meta = baseMeta({ mode: "banana", model: "nano-banana-3", banana: { transparent: true } });
    const form = newMetaForm(meta, 1);
    form.append("mask", imageFile("mask.webp", [9, 9], "image/webp"));
    const input = await readMultipartGenerate(formRequest(form), {});
    expect(input.meta.mode).toBe("banana");
    expect(input.meta.banana).toEqual({ transparent: true });
    expect(input.images).toHaveLength(1);
    expect(input.mask?.mime).toBe("image/webp");
    expect(Array.from(input.mask?.bytes ?? [])).toEqual([9, 9]);
  });

  it("accepts the allowed reference MIME types case-insensitively", async () => {
    for (const mime of ["IMAGE/PNG", "Image/JPEG", "image/WEBP", "IMAGE/GIF"]) {
      const form = newMetaForm(baseMeta(), 0);
      form.append("image", imageFile("image_1.bin", [1], mime));
      const input = await readMultipartGenerate(formRequest(form), {});
      expect(input.images[0].mime).toBe(mime.toLowerCase());
    }
  });

  it("rejects unsupported reference MIME types in the new layout", async () => {
    for (const mime of ["text/plain", "image/jpg", "image/svg+xml", "image/png; charset=binary"]) {
      const form = newMetaForm(baseMeta(), 0);
      form.append("image", imageFile("bad.bin", [1], mime));
      const error = await rejectionFrom(readMultipartGenerate(formRequest(form), {}));
      expect(error.code).toBe("REQ_BAD_FORMAT");
      expect(error.details).toBe("第 1 张参考图格式不支持，仅支持 PNG、JPEG、WebP 或 GIF");
    }
  });

  it("rejects a zero-byte reference image in the new layout", async () => {
    const form = newMetaForm(baseMeta(), 0);
    form.append("image", imageFile("empty.png", [], "image/png"));
    const error = await rejectionFrom(readMultipartGenerate(formRequest(form), {}));
    expect(error.code).toBe("REQ_BAD_FORMAT");
    expect(error.details).toBe("第 1 张参考图为空文件");
  });

  it("accepts a non-empty PNG mask and normalizes its MIME", async () => {
    const form = newMetaForm(baseMeta({ mode: "banana", model: "nano-banana-3" }), 1);
    form.append("mask", imageFile("mask.png", [7, 8, 9], "IMAGE/PNG"));
    const input = await readMultipartGenerate(formRequest(form), {});
    expect(input.mask?.mime).toBe("image/png");
    expect(Array.from(input.mask?.bytes ?? [])).toEqual([7, 8, 9]);
  });

  it("rejects mask files with unsupported MIME types or no bytes", async () => {
    for (const mime of ["text/plain", "image/jpg", "image/svg+xml", "image/png; charset=binary"]) {
      const form = newMetaForm(baseMeta({ mode: "banana", model: "nano-banana-3" }), 1);
      form.append("mask", imageFile("mask.bin", [9], mime));
      const error = await rejectionFrom(readMultipartGenerate(formRequest(form), {}));
      expect(error.code).toBe("REQ_BAD_FORMAT");
      expect(error.details).toBe("蒙版格式不支持，仅支持 PNG、JPEG、WebP 或 GIF");
    }
    const empty = newMetaForm(baseMeta({ mode: "banana", model: "nano-banana-3" }), 1);
    empty.append("mask", imageFile("mask.png", [], "image/png"));
    const error = await rejectionFrom(readMultipartGenerate(formRequest(empty), {}));
    expect(error.code).toBe("REQ_BAD_FORMAT");
    expect(error.details).toBe("蒙版为空文件");
  });

  it("keeps the spec validation order for combined invalid image contents", async () => {
    const invalidImage = (): File => imageFile("bad.txt", [1], "text/plain");
    const withInvalid = (meta: Record<string, unknown>): FormData => {
      const form = newMetaForm(meta, 0);
      form.append("image", invalidImage());
      return form;
    };

    const blank = withInvalid(baseMeta({ prompt: "   " }));
    const blankError = await rejectionFrom(readMultipartGenerate(formRequest(blank), {}));
    expect(blankError.code).toBe("REQ_MISSING_PROMPT");

    const tooLong = withInvalid(baseMeta({ prompt: "x".repeat(2001) }));
    const longError = await rejectionFrom(readMultipartGenerate(formRequest(tooLong), {}));
    expect(longError.code).toBe("REQ_PROMPT_TOO_LONG");

    const svg = withInvalid(baseMeta({ model: "gpt-image-2.6", outputFormat: "svg" }));
    const svgError = await rejectionFrom(readMultipartGenerate(formRequest(svg), {}));
    expect(svgError.details).toBe("SVG 仅支持纯文生图，不能带参考图");

    const tooMany = newMetaForm(baseMeta(), 8);
    tooMany.append("image", invalidImage());
    const countError = await rejectionFrom(readMultipartGenerate(formRequest(tooMany), {}));
    expect(countError.details).toBe("参考图最多 8 张");

    const imageBeforeMask = withInvalid(baseMeta());
    imageBeforeMask.append("mask", imageFile("mask.png"));
    const imageError = await rejectionFrom(readMultipartGenerate(formRequest(imageBeforeMask), {}));
    expect(imageError.details).toBe("第 1 张参考图格式不支持，仅支持 PNG、JPEG、WebP 或 GIF");

    const maskRuleBeforeMime = newMetaForm(baseMeta(), 1);
    maskRuleBeforeMime.append("mask", imageFile("mask.bin", [9], "text/plain"));
    const maskRuleError = await rejectionFrom(
      readMultipartGenerate(formRequest(maskRuleBeforeMime), {}),
    );
    expect(maskRuleError.details).toBe("蒙版仅支持香蕉模式，且需要恰好 1 张参考图");
  });

  it("keeps legacy subset refLabels when their count matches and clears mismatch without error", async () => {
    const subset = newMetaForm(baseMeta({ refLabels: [2, 4], primaryRef: 4 }), 2);
    const ok = await readMultipartGenerate(formRequest(subset), {});
    expect(ok.meta.refLabels).toEqual([2, 4]);
    expect(ok.meta.primaryRef).toBe(4);

    const mismatch = newMetaForm(baseMeta({ refLabels: [1, 2], primaryRef: 1 }), 1);
    const cleared = await readMultipartGenerate(formRequest(mismatch), {});
    expect(cleared.meta.refLabels).toEqual([]);
    expect(cleared.meta.primaryRef).toBeNull();
  });

  it("clears out-of-order or duplicate refLabels without error", async () => {
    for (const labels of [[2, 1], [1, 1]]) {
      const form = newMetaForm(baseMeta({ refLabels: labels, primaryRef: labels[0] }), 2);
      const input = await readMultipartGenerate(formRequest(form), {});
      expect(input.meta.refLabels).toEqual([]);
      expect(input.meta.primaryRef).toBeNull();
    }
  });

  it("accepts exactly 8 images and rejects 9 through validateGenerateRules", async () => {
    const ok = await readMultipartGenerate(formRequest(newMetaForm(baseMeta(), 8)), {});
    expect(ok.images).toHaveLength(8);
    const error = await rejectionFrom(
      readMultipartGenerate(formRequest(newMetaForm(baseMeta(), 9)), {}),
    );
    expect(error.code).toBe("REQ_BAD_FORMAT");
    expect(error.details).toBe("参考图最多 8 张");
  });

  it("reports prompt errors and shared generate rules", async () => {
    const blank = await rejectionFrom(
      readMultipartGenerate(formRequest(newMetaForm(baseMeta({ prompt: "   " }))), {}),
    );
    expect(blank.code).toBe("REQ_MISSING_PROMPT");

    const tooLong = await rejectionFrom(
      readMultipartGenerate(
        formRequest(newMetaForm(baseMeta({ prompt: "x".repeat(2001) }))),
        {},
      ),
    );
    expect(tooLong.code).toBe("REQ_PROMPT_TOO_LONG");

    const svgWithImage = await rejectionFrom(
      readMultipartGenerate(
        formRequest(newMetaForm(baseMeta({ model: "gpt-image-2.6", outputFormat: "svg" }), 1)),
        {},
      ),
    );
    expect(svgWithImage.code).toBe("REQ_BAD_FORMAT");
    expect(svgWithImage.details).toBe("SVG 仅支持纯文生图，不能带参考图");

    const standardMask = newMetaForm(baseMeta(), 1);
    standardMask.append("mask", imageFile("mask.png"));
    const maskError = await rejectionFrom(readMultipartGenerate(formRequest(standardMask), {}));
    expect(maskError.code).toBe("REQ_BAD_FORMAT");
    expect(maskError.details).toBe("蒙版仅支持香蕉模式，且需要恰好 1 张参考图");
  });

  it("rejects malformed JSON, non-string meta, duplicate meta and extra meta keys", async () => {
    const first = newMetaForm(baseMeta());
    first.append("meta", JSON.stringify(baseMeta()));
    expect((await rejectionFrom(readMultipartGenerate(formRequest(first), {}))).code).toBe(
      "REQ_BAD_FORMAT",
    );

    const cases = [
      newMetaForm("{not json"),
      newMetaForm("[]"),
      newMetaForm("null"),
      newMetaForm(baseMeta({ extra: true })),
      newMetaForm(baseMeta({ quality: "8k" })),
      newMetaForm(baseMeta({ asyncMode: "later" })),
      newMetaForm(baseMeta({ mode: "banana", model: "nano-banana-3", banana: { wat: true } })),
    ];
    for (const form of cases) {
      expect((await rejectionFrom(readMultipartGenerate(formRequest(form), {}))).code).toBe(
        "REQ_BAD_FORMAT",
      );
    }
    const fileMeta = new FormData();
    fileMeta.append("meta", imageFile("meta.png"));
    expect((await rejectionFrom(readMultipartGenerate(formRequest(fileMeta), {}))).code).toBe(
      "REQ_BAD_FORMAT",
    );
  });

  it("reports multipart field errors before prompt semantic errors", async () => {
    const form = newMetaForm(baseMeta({ prompt: "   " }));
    form.append("image", "not a file");
    const error = await rejectionFrom(readMultipartGenerate(formRequest(form), {}));
    expect(error.code).toBe("REQ_BAD_FORMAT");
  });

  it("[SRV-20] rejects bad field types, masked duplicates and fields from the other layout", async () => {
    const badForms: FormData[] = [];

    const textImage = newMetaForm(baseMeta());
    textImage.append("image", "not a file");
    badForms.push(textImage);

    const legacyImageField = newMetaForm(baseMeta());
    legacyImageField.append("images", imageFile("a.png"));
    badForms.push(legacyImageField);

    const promptField = newMetaForm(baseMeta());
    promptField.append("prompt", "猫");
    badForms.push(promptField);

    const extraFile = newMetaForm(baseMeta());
    extraFile.append("attachment", imageFile("a.png"));
    badForms.push(extraFile);

    const textMask = newMetaForm(baseMeta({ mode: "banana", model: "nano-banana-3" }), 1);
    textMask.append("mask", "mask");
    badForms.push(textMask);

    const twoMasks = newMetaForm(baseMeta({ mode: "banana", model: "nano-banana-3" }), 1);
    twoMasks.append("mask", imageFile("m1.png"));
    twoMasks.append("mask", imageFile("m2.png"));
    badForms.push(twoMasks);

    for (const form of badForms) {
      expect((await rejectionFrom(readMultipartGenerate(formRequest(form), {}))).code).toBe(
        "REQ_BAD_FORMAT",
      );
    }
  });
});

describe("readMultipartGenerate: legacy flat layout", () => {
  it("accepts old UI fields and maps format to outputFormat", async () => {
    const form = legacyForm("  一只狐狸  ");
    form.append("model", "gpt-image-2.6-flare");
    form.append("size", "16:9");
    form.append("quality", "2k");
    form.append("format", "gif");
    form.append("n", "1");
    form.append("asyncMode", "skip");
    form.append("images", imageFile("image_1.png", [1]));
    form.append("images", imageFile("image_2.png", [2, 3]));
    form.append("refLabels", "1,2");
    form.append("refPrimary", "2");
    const input = await readMultipartGenerate(formRequest(form), {});
    expect(input.meta).toEqual({
      mode: "standard",
      prompt: "一只狐狸",
      model: "gpt-image-2.6-flare",
      size: "16:9",
      quality: "2k",
      outputFormat: "gif",
      refLabels: [1, 2],
      primaryRef: 2,
      asyncMode: "skip",
    });
    expect(input.images.map((image) => image.filename)).toEqual(["image_1.png", "image_2.png"]);
    expect(Array.from(input.images[1].bytes)).toEqual([2, 3]);
    expect(input.mask).toBeUndefined();
  });

  it("applies documented legacy defaults when only prompt is sent", async () => {
    const input = await readMultipartGenerate(formRequest(legacyForm()), {});
    expect(input.meta).toEqual({
      mode: "standard",
      prompt: "一只猫",
      model: "gpt-image-2",
      size: "auto",
      quality: "1k",
      outputFormat: "static",
      refLabels: [],
      primaryRef: null,
      asyncMode: "auto",
    });
    expect(input.images).toEqual([]);
  });

  it("keeps valid legacy subset refLabels and normalizes invalid or unordered labels", async () => {
    const subset = legacyForm();
    subset.append("images", imageFile("a.png"));
    subset.append("images", imageFile("b.png"));
    subset.append("refLabels", " 2 , 4 ");
    subset.append("refPrimary", "4");
    const subsetInput = await readMultipartGenerate(formRequest(subset), {});
    expect(subsetInput.meta.refLabels).toEqual([2, 4]);
    expect(subsetInput.meta.primaryRef).toBe(4);

    const badLabels = ["2,1", "1,1", "1,abc", "1.5,2", "1,2,3", ""];
    for (const labels of badLabels) {
      const form = legacyForm();
      form.append("images", imageFile("a.png"));
      if (labels === "1,2,3") {
        form.append("images", imageFile("b.png"));
      } else if (labels !== "") {
        form.append("images", imageFile("b.png"));
      }
      form.append("refLabels", labels);
      form.append("refPrimary", "2");
      const input = await readMultipartGenerate(formRequest(form), {});
      expect(input.meta.refLabels).toEqual([]);
      expect(input.meta.primaryRef).toBeNull();
    }
  });

  it("ignores an invalid refPrimary and clears a primaryRef not present in refLabels", async () => {
    const form = legacyForm();
    form.append("images", imageFile("a.png"));
    form.append("images", imageFile("b.png"));
    form.append("refLabels", "1,2");
    form.append("refPrimary", "abc");
    expect((await readMultipartGenerate(formRequest(form), {})).meta.primaryRef).toBeNull();

    form.set("refPrimary", "3");
    expect((await readMultipartGenerate(formRequest(form), {})).meta.primaryRef).toBeNull();
  });

  it("[SRV-20] rejects duplicate fields, wrong types, bad enums, unknown fields and bad n", async () => {
    const duplicatePrompt = legacyForm();
    duplicatePrompt.append("prompt", "另一只猫");
    duplicatePrompt.append("quality", "1k");
    duplicatePrompt.append("quality", "2k");
    const promptFile = legacyForm();
    promptFile.set("prompt", imageFile("prompt.png"));
    const imagesText = legacyForm();
    imagesText.append("images", "a.png");
    const extra = legacyForm();
    extra.append("surprise", "1");
    const wrongFileField = legacyForm();
    wrongFileField.append("image", imageFile("a.png"));
    const badN = legacyForm();
    badN.append("n", "2");
    const maskInLegacy = legacyForm();
    maskInLegacy.append("mask", imageFile("m.png"));
    const badQuality = legacyForm();
    badQuality.append("quality", "8k");
    const badFormat = legacyForm();
    badFormat.append("format", "bmp");
    const badAsyncMode = legacyForm();
    badAsyncMode.append("asyncMode", "later");
    const missingPrompt = new FormData();
    missingPrompt.append("model", "gpt-image-2");
    const duplicatePromptOnly = legacyForm();
    duplicatePromptOnly.append("prompt", "again");

    const badForms = [
      duplicatePrompt,
      promptFile,
      imagesText,
      extra,
      wrongFileField,
      badN,
      maskInLegacy,
      badQuality,
      badFormat,
      badAsyncMode,
      missingPrompt,
      duplicatePromptOnly,
    ];
    for (const form of badForms) {
      expect((await rejectionFrom(readMultipartGenerate(formRequest(form), {}))).code).toBe(
        "REQ_BAD_FORMAT",
      );
    }
  });

  it("enforces prompt length, SVG-with-image and image-count rules for legacy bodies", async () => {
    expect(
      (await rejectionFrom(readMultipartGenerate(formRequest(legacyForm("x".repeat(2001))), {})))
        .code,
    ).toBe("REQ_PROMPT_TOO_LONG");

    const svg = legacyForm();
    svg.append("model", "gpt-image-2.6");
    svg.append("format", "svg");
    svg.append("images", imageFile("a.png"));
    const svgErr = await rejectionFrom(readMultipartGenerate(formRequest(svg), {}));
    expect(svgErr.code).toBe("REQ_BAD_FORMAT");

    const nine = legacyForm();
    for (let index = 0; index < 9; index += 1) {
      nine.append("images", imageFile("i" + index + ".png"));
    }
    const nineErr = await rejectionFrom(readMultipartGenerate(formRequest(nine), {}));
    expect(nineErr.code).toBe("REQ_BAD_FORMAT");
    expect(nineErr.details).toBe("参考图最多 8 张");
  });

  it("rejects unsupported and empty reference images in the legacy layout", async () => {
    for (const mime of ["text/plain", "image/jpg", "image/svg+xml"]) {
      const form = legacyForm();
      form.append("images", imageFile("bad.bin", [1], mime));
      const error = await rejectionFrom(readMultipartGenerate(formRequest(form), {}));
      expect(error.code).toBe("REQ_BAD_FORMAT");
      expect(error.details).toBe("第 1 张参考图格式不支持，仅支持 PNG、JPEG、WebP 或 GIF");
    }

    const empty = legacyForm();
    empty.append("images", imageFile("empty.png", [], "image/png"));
    const error = await rejectionFrom(readMultipartGenerate(formRequest(empty), {}));
    expect(error.code).toBe("REQ_BAD_FORMAT");
    expect(error.details).toBe("第 1 张参考图为空文件");
  });
});

describe("readMultipartGenerate: body handling", () => {
  it("reads the request body exactly once and accepts a chunked multipart stream", async () => {
    const form = newMetaForm(baseMeta({ prompt: "一次读取" }), 1);
    const seed = formRequest(form);
    const contentType = seed.headers.get("content-type");
    expect(contentType).toBeTruthy();
    const encoded = new Uint8Array(await seed.arrayBuffer());
    const split = Math.floor(encoded.length / 2);

    let pullCount = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pullCount += 1;
          if (pullCount === 1) {
            controller.enqueue(encoded.slice(0, split));
          } else if (pullCount === 2) {
            controller.enqueue(encoded.slice(split));
            controller.close();
          } else {
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
    const request = new Request("http://localhost/api/generate", {
      method: "POST",
      headers: { "content-type": contentType ?? "" },
      body,
      duplex: "half",
    } as RequestInit);
    const originalReader = request.body!.getReader.bind(request.body!);
    let bodyGetCalls = 0;
    request.body!.getReader = ((...args: Parameters<typeof originalReader>) => {
      bodyGetCalls += 1;
      return originalReader(...args);
    }) as typeof originalReader;

    const input = await readMultipartGenerate(request, {});
    expect(input.meta.prompt).toBe("一次读取");
    expect(input.images).toHaveLength(1);
    expect(bodyGetCalls).toBe(1);
    expect(pullCount).toBe(2);
    expect(request.bodyUsed).toBe(true);
    await expect(request.text()).rejects.toThrow();
  });

  it("applies the default 4 MB cap and the GEN_MAX_BODY_MB env override", async () => {
    const huge = new Request("http://localhost/api/generate", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      body: new Uint8Array(4 * 1024 * 1024 + 1),
    });
    expect((await rejectionFrom(readMultipartGenerate(huge, {}))).code).toBe("REQ_BODY_TOO_LARGE");

    const form = legacyForm();
    expect(
      (await rejectionFrom(readMultipartGenerate(formRequest(form), { GEN_MAX_BODY_MB: "0" }))).code,
    ).toBe("REQ_BODY_TOO_LARGE");
  });

  it("maps a malformed multipart body or wrong content type to REQ_BAD_FORMAT", async () => {
    const malformed = new Request("http://localhost/api/generate", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=broken" },
      body: "--broken\r\nnot a valid part",
    });
    const err = await rejectionFrom(readMultipartGenerate(malformed, {}));
    expect(err.code).toBe("REQ_BAD_FORMAT");

    const json = new Request("http://localhost/api/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect((await rejectionFrom(readMultipartGenerate(json, {}))).code).toBe("REQ_BAD_FORMAT");
  });
});
