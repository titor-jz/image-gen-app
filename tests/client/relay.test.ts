import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchRelayBalance, fetchRelayLog, relayLogUrl, type RelayTarget } from "@/lib/client/relay";
import { getErrorMessage } from "@/lib/core/errors";
import {
  DEFAULT_RELAY_CURRENCY,
  type RelayBalanceResult,
  type RelayLogRecord,
  type RelayLogResult,
} from "@/lib/core/relay";

const target: RelayTarget = {
  baseUrl: "https://relay.example",
  accessToken: "system-token",
  proxyUrl: "http://127.0.0.1:7897",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function makeLog(patch: Partial<RelayLogRecord> = {}): RelayLogRecord {
  return {
    id: 1,
    requestId: "req-1",
    upstreamRequestId: "up-1",
    createdAtSec: 1_700_000_000,
    typeName: "consume",
    modelName: "gpt-image-2",
    tokenName: "default-token",
    group: "default",
    channel: "官方渠道",
    quota: 500_000,
    promptTokens: 100,
    completionTokens: 50,
    imageTokens: 80,
    cacheTokens: 5,
    useTimeSec: 1.5,
    isStream: false,
    content: "一只猫",
    other: {},
    ...patch,
  };
}

function makeLogResult(patch: Partial<RelayLogResult> = {}): RelayLogResult {
  return { log: makeLog(), matchedBy: "request-id", currency: DEFAULT_RELAY_CURRENCY, scanned: 3, ...patch };
}

function makeBalanceResult(patch: Partial<RelayBalanceResult> = {}): RelayBalanceResult {
  return {
    balance: { quota: 500_000, usedQuota: 250_000, requestCount: 3, group: "default" },
    currency: DEFAULT_RELAY_CURRENCY,
    ...patch,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("relayLogUrl", () => {
  it("encodes the joined request ids and floors optional since seconds", () => {
    expect(relayLogUrl(["req-1", "req-2"])).toBe("/api/relay-log?requestIds=req-1%2Creq-2");
    expect(relayLogUrl([])).toBe("/api/relay-log?requestIds=");
    expect(relayLogUrl(["a b,c"], 1_700_000_000.9)).toBe(
      "/api/relay-log?requestIds=a%20b%2Cc&since=1700000000",
    );
    expect(relayLogUrl(["x"], 0)).toBe("/api/relay-log?requestIds=x&since=0");
  });
});

describe("fetchRelayLog", () => {
  it("sends a no-store GET with relay headers and spreads the result", async () => {
    const payload = makeLogResult();
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    const controller = new AbortController();

    const res = await fetchRelayLog(target, ["req-1"], 1_700_000_000.8, {
      signal: controller.signal,
      fetch: fetchMock,
    });

    expect(res).toEqual({ ok: true, ...payload });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/relay-log?requestIds=req-1&since=1700000000");
    expect(init?.method).toBe("GET");
    expect(init?.cache).toBe("no-store");
    expect(init?.signal).toBe(controller.signal);
    expect(init?.headers).toEqual({
      "x-base-url": target.baseUrl,
      "x-access-token": target.accessToken,
      "x-proxy-url": target.proxyUrl,
    });
    expect(JSON.stringify(init?.headers)).not.toContain("x-api-key");
  });

  it("omits the proxy header when the target has no proxyUrl and trims values", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(makeLogResult()));
    await fetchRelayLog(
      { baseUrl: " https://relay.example ", accessToken: " token " },
      ["req-1"],
      undefined,
      { fetch: fetchMock },
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/relay-log?requestIds=req-1");
    expect(init?.headers).toEqual({ "x-base-url": "https://relay.example", "x-access-token": "token" });
  });

  it("returns recognized non-2xx error payloads as a value", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { code: "LOG_FORBIDDEN", message: "令牌没有日志权限" } }, 403),
    );
    const res = await fetchRelayLog(target, ["req-1"], undefined, { fetch: fetchMock });
    expect(res).toEqual({ ok: false, code: "LOG_FORBIDDEN", message: "令牌没有日志权限" });
  });

  it("falls back to LOG_UPSTREAM_FAILED when a non-2xx body has no usable error code", async () => {
    const bodies = [
      { status: 502, make: () => new Response("bad gateway", { status: 502 }) },
      { status: 500, make: () => jsonResponse({ error: "旧格式错误" }, 500) },
      { status: 500, make: () => jsonResponse({ error: { code: "NOPE", message: "nope" } }, 500) },
    ];
    for (const body of bodies) {
      const fetchMock = vi.fn<typeof fetch>(async () => body.make());
      const res = await fetchRelayLog(target, ["req-1"], undefined, { fetch: fetchMock });
      expect(res).toEqual({
        ok: false,
        code: "LOG_UPSTREAM_FAILED",
        message: getErrorMessage("LOG_UPSTREAM_FAILED"),
      });
    }
  });

  it("turns network failures into LOG_UPSTREAM_FAILED instead of throwing", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed");
    });
    const res = await fetchRelayLog(target, [], undefined, { fetch: fetchMock });
    expect(res).toEqual({
      ok: false,
      code: "LOG_UPSTREAM_FAILED",
      message: getErrorMessage("LOG_UPSTREAM_FAILED"),
    });
  });

  it("rethrows AbortError so a cancelled request can be ignored by the caller", async () => {
    const abort = new DOMException("aborted", "AbortError");
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw abort;
    });
    await expect(fetchRelayLog(target, ["req-1"], undefined, { fetch: fetchMock })).rejects.toBe(abort);
  });

  it("returns LOG_BAD_RESPONSE for unusable 2xx bodies", async () => {
    const bodies: Array<() => Response> = [
      () => new Response("not json", { status: 200 }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => jsonResponse({ matchedBy: "request-id", currency: DEFAULT_RELAY_CURRENCY, scanned: 3 }),
      () => jsonResponse({ log: null, currency: DEFAULT_RELAY_CURRENCY, scanned: 3 }),
      () => jsonResponse({ log: null, matchedBy: "request-id", scanned: 3 }),
      () => jsonResponse({ log: null, matchedBy: "request-id", currency: DEFAULT_RELAY_CURRENCY }),
      () => jsonResponse({ log: "wrong", matchedBy: "request-id", currency: DEFAULT_RELAY_CURRENCY, scanned: 3 }),
    ];
    for (const make of bodies) {
      const fetchMock = vi.fn<typeof fetch>(async () => make());
      const res = await fetchRelayLog(target, ["req-1"], undefined, { fetch: fetchMock });
      expect(res).toEqual({
        ok: false,
        code: "LOG_BAD_RESPONSE",
        message: getErrorMessage("LOG_BAD_RESPONSE"),
      });
    }
  });

  it("accepts a null log as a valid lookup result", async () => {
    const payload = makeLogResult({ log: null, scanned: 0 });
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    const res = await fetchRelayLog(target, ["req-missing"], undefined, { fetch: fetchMock });
    expect(res).toEqual({ ok: true, ...payload });
  });
});

describe("fetchRelayBalance", () => {
  it("GETs /api/relay-balance with relay headers and returns the decoded balance", async () => {
    const payload = makeBalanceResult();
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    const controller = new AbortController();

    const res = await fetchRelayBalance(target, { signal: controller.signal, fetch: fetchMock });

    expect(res).toEqual({ ok: true, ...payload });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/relay-balance");
    expect(init?.method).toBe("GET");
    expect(init?.cache).toBe("no-store");
    expect(init?.signal).toBe(controller.signal);
    expect(init?.headers).toEqual({
      "x-base-url": target.baseUrl,
      "x-access-token": target.accessToken,
      "x-proxy-url": target.proxyUrl,
    });
  });

  it("accepts a null balance as a valid result", async () => {
    const payload = makeBalanceResult({ balance: null });
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    const res = await fetchRelayBalance(target, { fetch: fetchMock });
    expect(res).toEqual({ ok: true, ...payload });
  });

  it("maps a recognised non-2xx error envelope to its error code", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { code: "BALANCE_FORBIDDEN", message: "账户信息无权限" } }, 403),
    );
    const res = await fetchRelayBalance(target, { fetch: fetchMock });
    expect(res).toEqual({ ok: false, code: "BALANCE_FORBIDDEN", message: "账户信息无权限" });
  });

  it("uses BALANCE_UPSTREAM_FAILED when the error body has no usable code", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("oops", { status: 500 }));
    const res = await fetchRelayBalance(target, { fetch: fetchMock });
    expect(res).toEqual({
      ok: false,
      code: "BALANCE_UPSTREAM_FAILED",
      message: getErrorMessage("BALANCE_UPSTREAM_FAILED"),
    });
  });

  it("turns network failures into BALANCE_UPSTREAM_FAILED", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError("network down");
    });
    const res = await fetchRelayBalance(target, { fetch: fetchMock });
    expect(res).toEqual({
      ok: false,
      code: "BALANCE_UPSTREAM_FAILED",
      message: getErrorMessage("BALANCE_UPSTREAM_FAILED"),
    });
  });

  it("returns BALANCE_BAD_RESPONSE for unusable 2xx balance bodies", async () => {
    const bodies: Array<() => Response> = [
      () => new Response("not json", { status: 200 }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => jsonResponse({ currency: DEFAULT_RELAY_CURRENCY }),
      () => jsonResponse({ balance: null }),
      () => jsonResponse({ balance: "wrong", currency: DEFAULT_RELAY_CURRENCY }),
    ];
    for (const make of bodies) {
      const fetchMock = vi.fn<typeof fetch>(async () => make());
      const res = await fetchRelayBalance(target, { fetch: fetchMock });
      expect(res).toEqual({
        ok: false,
        code: "BALANCE_BAD_RESPONSE",
        message: getErrorMessage("BALANCE_BAD_RESPONSE"),
      });
    }
  });

  it("rethrows AbortError from the balance request", async () => {
    const abort = new DOMException("aborted", "AbortError");
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw abort;
    });
    await expect(fetchRelayBalance(target, { fetch: fetchMock })).rejects.toBe(abort);
  });
});
