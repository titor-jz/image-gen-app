import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  HttpError,
  HttpTooLarge,
  buildMultipart,
  createHttpClient,
  type HttpClient,
  type HttpRequestInit,
} from "@/lib/server/http";
import type { DnsResolver } from "@/lib/server/guard";
import { createMockUpstream, type MockUpstream } from "../helpers/mockUpstream";
import { reportPerf } from "../helpers/perf-report";

const env = { NODE_ENV: "production", SSRF_ALLOW_LOOPBACK: "1" };
const allowedResolve = async () => [{ address: "93.184.216.34", family: 4 as const }];

let upstream: MockUpstream;
let client: HttpClient;

beforeAll(async () => {
  upstream = await createMockUpstream();
  client = createHttpClient(env);
});

afterAll(async () => {
  await client.close();
  await upstream.close();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function bytesToText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function baseInit(overrides: Partial<HttpRequestInit> = {}): HttpRequestInit {
  return { method: "GET", timeoutMs: 5_000, ...overrides };
}

interface TrackedSettlement<T> {
  settled: boolean;
  value?: T;
  error?: unknown;
}

function trackSettlement<T>(promise: Promise<T>): TrackedSettlement<T> {
  const tracked: TrackedSettlement<T> = { settled: false };
  promise.then(
    (value) => { tracked.settled = true; tracked.value = value; },
    (error: unknown) => { tracked.settled = true; tracked.error = error; },
  );
  return tracked;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function beginRequest(
  c: HttpClient,
  operation: "request" | "stream",
  url: string,
  init: HttpRequestInit,
): Promise<unknown> {
  return operation === "request" ? c.request(url, init) : c.stream(url, init);
}

function fakeFetchFromHandler(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init ?? {}));
}

// Run fake-timer tests before any real HTTP request so undici's socket timers from
// other tests cannot show up in these global timer-count assertions.
describe("[SRV-14] timeout, abort and timer cleanup (fake timers)", () => {
  it("[SRV-14] aborts an in-flight request and cleans up its timer and abort listener (fake timers)", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const fetchMock = fakeFetchFromHandler((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
      });
    }));
    const c = createHttpClient(env, { fetch: fetchMock as unknown as typeof fetch });
    const pending = c.request("https://api.example.com/hang", baseInit({ timeoutMs: 60_000, signal: controller.signal }));
    await Promise.resolve();
    controller.abort();
    const error = await pending.catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("ABORTED");
    expect(vi.getTimerCount()).toBe(0);
    expect(addSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(removeSpy.mock.calls.length).toBe(addSpy.mock.calls.length);
    await c.close();
  });

  it("[SRV-14] timeout timer is cleaned up after a successful request", async () => {
    vi.useFakeTimers();
    const fetchMock = fakeFetchFromHandler(() => new Response("fast"));
    const c = createHttpClient(env, { fetch: fetchMock as unknown as typeof fetch });
    const res = await c.request("https://api.example.com/fast", baseInit({ timeoutMs: 60_000 }));
    expect(bytesToText(res.bytes)).toBe("fast");
    expect(vi.getTimerCount()).toBe(0);
    await c.close();
  });
  it("propagates reader.cancel() to the source stream and clears its timeout timer", async () => {
    vi.useFakeTimers();
    let sourceCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
      cancel() { sourceCancelled = true; },
    });
    const fetchMock = fakeFetchFromHandler(() => new Response(body));
    const c = createHttpClient(env, { fetch: fetchMock as unknown as typeof fetch });
    const res = await c.stream("https://api.example.com/stream", baseInit({ timeoutMs: 60_000 }));
    const reader = res.body.getReader();
    expect(Array.from((await reader.read()).value ?? [])).toEqual([1, 2, 3]);
    await reader.cancel();
    expect(sourceCancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await c.close();
  });
  it("[SRV-14] timeout fires through the shared AbortController and clears the timer", async () => {
    vi.useFakeTimers();
    const fetchMock = fakeFetchFromHandler((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const c = createHttpClient(env, { fetch: fetchMock as unknown as typeof fetch });
    const pending = c.request("https://api.example.com/timeout", baseInit({ timeoutMs: 1000 }));
    const observed = pending.catch((e) => e);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await observed;
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("TIMEOUT");
    expect(vi.getTimerCount()).toBe(0);
    await c.close();
  });

  for (const operation of ["request", "stream"] as const) {
    for (const lateDns of ["resolve", "reject"] as const) {
      it(`[SRV-14] ${operation}() timeout bounds a pending DNS lookup; late DNS ${lateDns} is still TIMEOUT (fake timers)`, async () => {
        vi.useFakeTimers();
        const dnsStarted = deferred<undefined>();
        const dns = deferred<Array<{ address: string; family: 4 }>>();
        const resolver: DnsResolver = () => {
          dnsStarted.resolve(undefined);
          return dns.promise;
        };
        const fetchMock = vi.fn(async () => new Response("should not be called"));
        const c = createHttpClient(env, {
          fetch: fetchMock as unknown as typeof fetch,
          resolveHost: resolver,
        });
        const startedAt = Date.now();
        const tracked = trackSettlement(beginRequest(
          c,
          operation,
          "https://dns-stall.example.com/timeout",
          baseInit({ timeoutMs: 100 }),
        ));
        await dnsStarted.promise;
        await vi.advanceTimersByTimeAsync(100);
        await flushMicrotasks();

        expect(tracked.settled).toBe(true);
        expect(tracked.error).toBeInstanceOf(HttpError);
        expect((tracked.error as HttpError).code).toBe("TIMEOUT");
        expect(vi.getTimerCount()).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(Date.now() - startedAt).toBeLessThan(150);

        if (lateDns === "resolve") {
          dns.resolve([{ address: "93.184.216.34", family: 4 }]);
        } else {
          dns.reject(new Error("late DNS failure"));
        }
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(1);
        expect(fetchMock).not.toHaveBeenCalled();
        await c.close();
      });
    }

    it(`[SRV-14] ${operation}() external abort during pending DNS rejects promptly as ABORTED and cleans its timer (fake timers)`, async () => {
      vi.useFakeTimers();
      const dnsStarted = deferred<undefined>();
      const resolver: DnsResolver = () => {
        dnsStarted.resolve(undefined);
        return new Promise(() => undefined);
      };
      const fetchMock = vi.fn(async () => new Response("should not be called"));
      const c = createHttpClient(env, {
        fetch: fetchMock as unknown as typeof fetch,
        resolveHost: resolver,
      });
      const controller = new AbortController();
      const tracked = trackSettlement(beginRequest(
        c,
        operation,
        "https://dns-abort.example.com/wait",
        baseInit({ timeoutMs: 60_000, signal: controller.signal }),
      ));
      await dnsStarted.promise;
      controller.abort();
      await flushMicrotasks();

      expect(tracked.settled).toBe(true);
      expect(tracked.error).toBeInstanceOf(HttpError);
      expect((tracked.error as HttpError).code).toBe("ABORTED");
      expect(vi.getTimerCount()).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
      await c.close();
    });
  }

  it("[SRV-14] timeout settles near the real deadline while DNS is pending and ignores a later DNS rejection", async () => {
    const lateDns = deferred<never>();
    const fetchMock = vi.fn(async () => new Response("should not be called"));
    const c = createHttpClient(env, {
      fetch: fetchMock as unknown as typeof fetch,
      resolveHost: () => {
        setTimeout(() => lateDns.reject(new Error("late DNS rejection")), 120);
        return lateDns.promise;
      },
    });
    const startedAt = Date.now();
    const error = await c.request(
      "https://dns-real-timer.example.com/timeout",
      baseInit({ timeoutMs: 25 }),
    ).catch((e) => e);
    const elapsed = Date.now() - startedAt;

    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("TIMEOUT");
    expect(elapsed).toBeLessThan(100);
    expect(fetchMock).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 140));
    await c.close();
  });
});

describe("http request basics", () => {
  it("sends method, headers and body and returns status, headers and raw bytes", async () => {
    const payload = new TextEncoder().encode("{\"hello\":\"世界\"}");
    upstream.setReply({
      status: 201,
      headers: { "content-type": "application/json", "x-answer": "42" },
      body: payload,
    });
    const res = await client.request(upstream.url("/echo"), baseInit({
      method: "POST",
      headers: { "content-type": "application/json", "x-test": "yes" },
      body: payload,
    }));
    expect(res.status).toBe(201);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.headers["x-answer"]).toBe("42");
    expect(Array.from(res.bytes)).toEqual(Array.from(payload));
    expect(bytesToText(res.bytes)).toBe("{\"hello\":\"世界\"}");
    const received = upstream.requests.at(-1)!;
    expect(received.method).toBe("POST");
    expect(received.headers["x-test"]).toBe("yes");
    expect(Array.from(received.body)).toEqual(Array.from(payload));
  });

  it("returns non-2xx responses as normal HttpResponse instead of throwing", async () => {
    upstream.setReply({ status: 418, headers: { "content-type": "text/plain" }, body: "teapot" });
    const res = await client.request(upstream.url("/teapot"), baseInit());
    expect(res.status).toBe(418);
    expect(bytesToText(res.bytes)).toBe("teapot");
  });

  it("[SRV-26] preserves binary response bytes exactly (no UTF-8 round trip)", async () => {
    const binary = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x7f, 0x00]);
    upstream.setReply({ headers: { "content-type": "application/octet-stream" }, body: binary });
    const res = await client.request(upstream.url("/binary"), baseInit());
    expect(res.bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(res.bytes)).toEqual(Array.from(binary));
    expect(res.headers["content-type"]).toBe("application/octet-stream");
  });

  it("[SRV-26] never JSON-decodes: the caller gets the exact raw UTF-8 bytes", async () => {
    const json = " { \"n\": 1.10 } ";
    upstream.setReply({ headers: { "content-type": "application/json" }, body: json });
    const res = await client.request(upstream.url("/json"), baseInit());
    expect(bytesToText(res.bytes)).toBe(json);
    expect(res.bytes).toBeInstanceOf(Uint8Array);
  });
});

describe("timeouts, abort signals and cleanup", () => {
  it("[SRV-14] times out a slow response with HttpError code TIMEOUT", async () => {
    upstream.setReply({ delayMs: 500, body: "too late" });
    const started = Date.now();
    const error = await client.request(upstream.url("/slow"), baseInit({ timeoutMs: 30 })).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("TIMEOUT");
    expect(error.status).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("[SRV-14] an already-aborted external signal rejects with ABORTED without a request", async () => {
    const controller = new AbortController();
    controller.abort();
    const before = upstream.requests.length;
    const error = await client.request(upstream.url("/never"), baseInit({ signal: controller.signal })).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("ABORTED");
    expect(upstream.requests.length).toBe(before);
  });

});

describe("response size cap", () => {
  it("[SRV-26] exposes the 16MB default cap and enforces a smaller maxResponseBytes", async () => {
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(16 * 1024 * 1024);
    upstream.setReply({ body: "x".repeat(20) });
    const error = await client.request(upstream.url("/big"), baseInit({ maxResponseBytes: 10 })).catch((e) => e);
    expect(error).toBeInstanceOf(HttpTooLarge);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("TOO_LARGE");
    expect(error.status).toBe(200);

    upstream.setReply({ body: "x".repeat(10) });
    const boundary = await client.request(upstream.url("/exact"), baseInit({ maxResponseBytes: 10 }));
    expect(boundary.bytes.length).toBe(10);
  });

  it("[SRV-26] applies the 16MB default cap when maxResponseBytes is omitted", async () => {
    upstream.setReply({ body: new Uint8Array(DEFAULT_MAX_RESPONSE_BYTES + 1) });
    const error = await client.request(upstream.url("/huge"), baseInit({ timeoutMs: 15_000 })).catch((e) => e);
    expect(error).toBeInstanceOf(HttpTooLarge);
    expect(error.code).toBe("TOO_LARGE");
  });

  it("[SRV-26] cancels the upstream stream as soon as the cap is exceeded", async () => {
    upstream.setReply({
      chunks: ["a".repeat(20), "b".repeat(20), "c".repeat(20)],
      chunkDelayMs: 20,
    });
    await client.request(upstream.url("/streaming-big"), baseInit({ maxResponseBytes: 25 })).catch(() => undefined);
    const deadline = Date.now() + 1_000;
    while (upstream.abortedResponses === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(upstream.abortedResponses).toBeGreaterThan(0);
  });
});

describe("stream()", () => {
  it("forwards status, headers and streaming chunks and handles a normal end", async () => {
    upstream.setReply({ status: 206, headers: { "content-type": "image/png", "x-part": "1" }, chunks: ["ab", "cd", "ef"] });
    const res = await client.stream(upstream.url("/stream"), baseInit());
    expect(res.status).toBe(206);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["x-part"]).toBe("1");
    const reader = res.body.getReader();
    const parts: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(bytesToText(value));
    }
    expect(parts.join("")).toBe("abcdef");
  });

});

describe("multipart", () => {
  it("[SRV-21] uses CRLF framing, a UTF-8 text default and ordered file parts", () => {
    const boundary = "TESTBOUNDARY";
    const file1 = Uint8Array.from([0, 1, 2, 250, 255]);
    const file2 = new TextEncoder().encode("second-file");
    const out = buildMultipart([
      { name: "prompt", value: "画一只猫" },
      { name: "image", filename: "image_1.png", contentType: "image/png", data: file1 },
      { name: "image", filename: "image_2.png", contentType: "image/jpeg", data: file2 },
    ], boundary);
    expect(out.contentType).toBe("multipart/form-data; boundary=TESTBOUNDARY");
    const text = bytesToText(out.body);
    expect(text).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n画一只猫\r\n`);
    expect(text).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="image_1.png"\r\nContent-Type: image/png\r\n\r\n`);
    expect(text).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="image_2.png"\r\nContent-Type: image/jpeg\r\n\r\n`);
    expect(text.indexOf("name=\"image\"; filename=\"image_1.png\"")).toBeLessThan(text.indexOf("name=\"image\"; filename=\"image_2.png\""));
    expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
    // File bytes are untouched inside the assembled body.
    const pos = new TextEncoder().encode("Content-Type: image/png\r\n\r\n").length;
    const start = new TextEncoder().encode(text.slice(0, text.indexOf("Content-Type: image/png\r\n\r\n"))).length + pos;
    expect(Array.from(out.body.slice(start, start + file1.length))).toEqual(Array.from(file1));
  });

  it("[SRV-21] escapes quotes, backslashes and newlines in names and filenames (no header injection)", () => {
    const out = buildMultipart([
      { name: "a\"b\r\nX-Injected: 1\\c", value: "v" },
      { name: "file", filename: "evil\"name\r\nX-Bad: 2.png", contentType: "image/png", data: new Uint8Array([1]) },
    ], "B");
    const text = bytesToText(out.body);
    expect(text).toContain('name="a\\"b\\r\\nX-Injected: 1\\\\c"');
    expect(text).toContain('filename="evil\\"name\\r\\nX-Bad: 2.png"');
    expect(text).not.toMatch(/\r\nX-Injected:/);
    expect(text).not.toMatch(/\r\nX-Bad:/);
    // The escaped header must still be one physical line.
    const dispositionLines = text.split("\r\n").filter((line) => line.includes("Content-Disposition"));
    expect(dispositionLines.every((line) => !line.includes("\r") && !line.includes("\n"))).toBe(true);
  });

  it("[SRV-21] provides a file default content-type and a random boundary when omitted", () => {
    const a = buildMultipart([{ name: "image", filename: "image_1.png", data: new Uint8Array([9]) }]);
    const b = buildMultipart([{ name: "image", filename: "image_1.png", data: new Uint8Array([9]) }]);
    expect(a.contentType).toMatch(/^multipart\/form-data; boundary=.+/);
    expect(a.contentType).not.toBe(b.contentType);
    expect(bytesToText(a.body)).toContain("Content-Type: application/octet-stream\r\n");
  });

  it("[SRV-21] posts the built multipart body with a matching content-type and preserves text charset", async () => {
    upstream.setReply({ body: "{\"ok\":true}" });
    const res = await client.multipart(upstream.url("/multipart"), [
      { name: "prompt", value: "中文 prompt" },
      { name: "image", filename: "image_1.png", contentType: "image/png", data: Uint8Array.from([137, 80, 78, 71]) },
    ], { method: "POST", headers: { "content-type": "text/plain", "x-extra": "1" }, timeoutMs: 5_000 });
    expect(res.status).toBe(200);
    const received = upstream.requests.at(-1)!;
    expect(String(received.headers["content-type"])).toMatch(/^multipart\/form-data; boundary=/);
    expect(received.headers["x-extra"]).toBe("1");
    const bodyText = bytesToText(received.body);
    expect(bodyText).toContain("Content-Type: text/plain; charset=utf-8");
    expect(bodyText).toContain("中文 prompt");
    expect(bodyText).toContain('filename="image_1.png"');
  });
});

describe("redirects", () => {
  it("[SRV-03] follows at most 3 redirects and stops before a 4th", async () => {
    upstream.setRoute("/r1", { status: 302, headers: { location: "/r2" }, body: "" });
    upstream.setRoute("/r2", { status: 307, headers: { location: "/r3" }, body: "" });
    upstream.setRoute("/r3", { status: 308, headers: { location: "/final" }, body: "" });
    upstream.setRoute("/final", { status: 200, body: "made it" });
    const res = await client.request(upstream.url("/r1"), baseInit());
    expect(res.status).toBe(200);
    expect(bytesToText(res.bytes)).toBe("made it");

    upstream.setRoute("/x1", { status: 302, headers: { location: "/x2" }, body: "" });
    upstream.setRoute("/x2", { status: 302, headers: { location: "/x3" }, body: "" });
    upstream.setRoute("/x3", { status: 302, headers: { location: "/x4" }, body: "" });
    upstream.setRoute("/x4", { status: 302, headers: { location: "/x5" }, body: "" });
    upstream.setRoute("/x5", { status: 200, body: "too far" });
    const before = upstream.requests.length;
    const error = await client.request(upstream.url("/x1"), baseInit()).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("NETWORK");
    expect(String(error.message)).toMatch(/重定向/);
    expect(upstream.requests.length - before).toBe(4); // initial + 3 follows, never /x5
  });

  it("[SRV-03] re-runs the guard on every redirect target and blocks private/metadata hops", async () => {
    upstream.setRoute("/evil", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" }, body: "" });
    const error = await client.request(upstream.url("/evil"), baseInit()).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("NETWORK");

    upstream.setRoute("/loop", { status: 302, headers: { location: "http://127.0.0.2:1/" }, body: "" });
    const e2 = await client.request(upstream.url("/loop"), baseInit()).catch((e) => e);
    expect(e2).toBeInstanceOf(HttpError);
    expect(e2.code).toBe("NETWORK");
  });

  it("[SRV-03] rejects an https -> http downgrade on redirect", async () => {
    const fetchMock = fakeFetchFromHandler(() => new Response(null, { status: 302, headers: { location: "http://api.example.com/next" } }));
    const c = createHttpClient({ NODE_ENV: "production" }, { fetch: fetchMock as unknown as typeof fetch, resolveHost: allowedResolve });
    const error = await c.request("https://api.example.com/start", baseInit()).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("NETWORK");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await c.close();
  });

  it("[SRV-03] strips credential headers on cross-origin redirects but not same-origin ones", async () => {
    const other = await createMockUpstream();
    try {
      other.setReply({ status: 200, body: "cross" });
      upstream.setRoute("/to-other", { status: 302, headers: { location: other.url("/landing") }, body: "" });
      const credentials: Record<string, string> = {
        authorization: "Bearer secret",
        "x-api-key": "sk-1",
        "x-goog-api-key": "g-1",
        cookie: "session=abc",
        "x-keep": "keep",
      };
      const res = await client.request(upstream.url("/to-other"), baseInit({ headers: credentials }));
      expect(res.status).toBe(200);
      const seen = other.requests.at(-1)!.headers;
      expect(seen["authorization"]).toBeUndefined();
      expect(seen["x-api-key"]).toBeUndefined();
      expect(seen["x-goog-api-key"]).toBeUndefined();
      expect(seen["cookie"]).toBeUndefined();
      expect(seen["x-keep"]).toBe("keep");

      upstream.setRoute("/same-origin", { status: 302, headers: { location: "/same-final" }, body: "" });
      upstream.setRoute("/same-final", { status: 200, body: "same" });
      await client.request(upstream.url("/same-origin"), baseInit({ headers: credentials }));
      const same = upstream.requests.at(-1)!.headers;
      expect(same["authorization"]).toBe("Bearer secret");
      expect(same["x-api-key"]).toBe("sk-1");
      expect(same["cookie"]).toBe("session=abc");
    } finally {
      await other.close();
    }
  });

  it("[SRV-03] a 303 redirect switches to GET and drops the request body", async () => {
    upstream.setRoute("/see-other", { status: 303, headers: { location: "/after-303" }, body: "" });
    upstream.setRoute("/after-303", { status: 200, body: "after" });
    const res = await client.request(upstream.url("/see-other"), baseInit({ method: "POST", body: "payload" }));
    expect(res.status).toBe(200);
    const after = upstream.requests.at(-1)!;
    expect(after.method).toBe("GET");
    expect(after.body.length).toBe(0);
  });
});

describe("dispatchers, proxy LRU and close()", () => {
  it("[P-12] shares one Agent, reuses one ProxyAgent per proxyUrl, evicts LRU(8) with close(), and close() closes all", async () => {
    const createdAgents: Array<{ close: ReturnType<typeof vi.fn>; opts: unknown }> = [];
    const createdProxies: Array<{ close: ReturnType<typeof vi.fn>; arg: unknown }> = [];
    class FakeAgent {
      opts: unknown;
      close = vi.fn(async () => undefined);
      constructor(opts: unknown) { this.opts = opts; createdAgents.push(this as never); }
    }
    class FakeProxyAgent {
      arg: unknown;
      close = vi.fn(async () => undefined);
      constructor(arg: unknown) { this.arg = arg; createdProxies.push(this as never); }
    }
    const undiciFetch = vi.fn(async () => new Response("ok"));
    const loadUndici = vi.fn(async () => ({ Agent: FakeAgent, ProxyAgent: FakeProxyAgent, fetch: undiciFetch }));
    const c = createHttpClient(env, { loadUndici, resolveHost: allowedResolve });
    const url = "https://api.example.com/v1/ping";
    const p = "http://127.0.0.1:9100";

    await c.request(url, baseInit({ proxyUrl: p }));
    await c.request(url, baseInit({ proxyUrl: p }));
    expect(createdAgents.length).toBe(0); // a proxied request only builds its ProxyAgent dispatcher
    expect(createdProxies.length).toBe(1);
    expect(createdProxies[0].arg).toMatchObject({
      uri: p,
      proxyTls: { lookup: expect.any(Function) },
      requestTls: { lookup: expect.any(Function) },
    });
    expect(undiciFetch).toHaveBeenCalledTimes(2);
    expect((undiciFetch.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: "manual" });
    expect((undiciFetch.mock.calls[0] as unknown[])[1]).toHaveProperty("dispatcher");

    // Fill the cache to 8 more distinct proxy urls: the first proxy agent must be evicted and closed.
    for (let i = 1; i <= 8; i += 1) {
      await c.request(url, baseInit({ proxyUrl: `http://127.0.0.1:${9100 + i}` }));
    }
    expect(createdProxies.length).toBe(9);
    expect(createdProxies[0].close).toHaveBeenCalledTimes(1);
    expect(createdProxies[8].close).not.toHaveBeenCalled();

    // Touching the still-cached proxy again does not recreate it; an evicted one would be recreated.
    await c.request(url, baseInit({ proxyUrl: "http://127.0.0.1:9108" }));
    expect(createdProxies.length).toBe(9);
    await c.request(url, baseInit());
    expect(createdAgents.length).toBe(1);
    expect((undiciFetch.mock.calls as unknown[][]).every((call) => Boolean(call[1]))).toBe(true);
    expect(createdAgents[0].opts).toMatchObject({ connect: { timeout: 30_000 } });
    expect(typeof (createdAgents[0].opts as { connect: { lookup: unknown } }).connect.lookup).toBe("function");

    await c.close();
    expect(createdAgents[0].close).toHaveBeenCalledTimes(1);
    expect(createdProxies.every((a) => a.close.mock.calls.length === 1)).toBe(true);
    await c.close();
    expect(createdAgents[0].close).toHaveBeenCalledTimes(1);
    const afterClose = await c.request(url, baseInit()).catch((e) => e);
    expect(afterClose).toBeInstanceOf(HttpError);
    expect(afterClose.code).toBe("NETWORK");
  });

  it("[P-12] reuses one ProxyAgent across 50 sequential proxied requests", async () => {
    let constructions = 0;
    class FakeAgent {
      close = vi.fn(async () => undefined);
    }
    class FakeProxyAgent {
      close = vi.fn(async () => undefined);
      constructor() { constructions += 1; }
    }
    const undiciFetch = vi.fn(async () => new Response("ok"));
    const c = createHttpClient(env, {
      loadUndici: async () => ({ Agent: FakeAgent, ProxyAgent: FakeProxyAgent, fetch: undiciFetch }),
      resolveHost: allowedResolve,
    });
    const url = "https://api.example.com/v1/ping";
    const proxy = "http://127.0.0.1:9200";
    for (let i = 0; i < 50; i += 1) {
      await c.request(url, baseInit({ proxyUrl: proxy }));
    }
    expect(constructions).toBe(1);
    expect(undiciFetch).toHaveBeenCalledTimes(50);
    reportPerf("P-12", { proxyAgentConstructions: constructions, requests: 50 });
    await c.close();
  });

  it("[P-12] sends a request through the shared Agent when no proxy is given", async () => {
    const agents: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    class FakeAgent { close = vi.fn(async () => undefined); constructor() { agents.push(this as never); } }
    class FakeProxyAgent { close = vi.fn(async () => undefined); }
    const undiciFetch = vi.fn(async () => new Response("lean"));
    const c = createHttpClient(env, {
      loadUndici: async () => ({ Agent: FakeAgent, ProxyAgent: FakeProxyAgent, fetch: undiciFetch }),
      resolveHost: allowedResolve,
    });
    const res = await c.request("https://api.example.com/lean", baseInit());
    expect(bytesToText(res.bytes)).toBe("lean");
    const init = (undiciFetch.mock.calls[0] as unknown[])[1] as { dispatcher: unknown };
    expect(init.dispatcher).toBe(agents[0]);
    await c.close();
  });
});

describe("Workers runtime branch", () => {
  it("[SRV-30] uses global fetch, never loads undici and ignores proxyUrl", async () => {
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    const globalFetch = vi.fn(async () => new Response("from-workers", { status: 200, headers: { "content-type": "text/plain" } }));
    vi.stubGlobal("fetch", globalFetch);
    const loadUndici = vi.fn(async () => { throw new Error("undici must not be loaded on Workers"); });
    const c = createHttpClient({ NODE_ENV: "production" }, { loadUndici });
    const res = await c.request("https://api.example.com/worker", { ...baseInit(), proxyUrl: "http://127.0.0.1:7890" });
    expect(bytesToText(res.bytes)).toBe("from-workers");
    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(loadUndici).not.toHaveBeenCalled();
    expect(String((globalFetch.mock.calls[0] as unknown[])[0])).toContain("api.example.com");
    expect((globalFetch.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: "manual" });
    await c.close();
  });

  it("[SRV-30] uses the injected deps.fetch in the fetch branch without loading undici", async () => {
    const injected = vi.fn(async () => new Response("injected"));
    const loadUndici = vi.fn(async () => { throw new Error("must not load"); });
    const c = createHttpClient(env, { fetch: injected as unknown as typeof fetch, loadUndici });
    const res = await c.request("https://api.example.com/injected", baseInit());
    expect(bytesToText(res.bytes)).toBe("injected");
    expect(loadUndici).not.toHaveBeenCalled();
    await c.close();
  });
});
