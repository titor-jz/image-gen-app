import { describe, expect, it, vi } from "vitest";
import { handleRelayBalance, handleRelayLog, resolveRelayTarget } from "@/lib/server/relay";
import { HttpError } from "@/lib/server/http";
import type { HttpClient, HttpRequestInit, HttpResponse } from "@/lib/server/http";
import type { RouteContext } from "@/lib/server/upstream";

interface Reply {
  status?: number;
  body?: unknown;
  error?: Error;
}

type Handler = (url: string, init: HttpRequestInit) => Reply | Promise<Reply>;

function makeHttp(handler: Handler, delayMs = 0) {
  const calls: Array<{ url: string; init: HttpRequestInit }> = [];
  let active = 0;
  let maxConcurrent = 0;

  const request = async (url: string, init: HttpRequestInit): Promise<HttpResponse> => {
    calls.push({ url, init });
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const reply = await handler(url, init);
      if (reply.error) throw reply.error;
      const text =
        reply.body === undefined
          ? ""
          : typeof reply.body === "string"
            ? reply.body
            : JSON.stringify(reply.body);
      return { status: reply.status ?? 200, headers: {}, bytes: new TextEncoder().encode(text) };
    } finally {
      active -= 1;
    }
  };

  const http = {
    request,
    stream: vi.fn(),
    multipart: vi.fn(),
    close: vi.fn(),
  } as unknown as HttpClient;

  return { http, calls, stats: { get maxConcurrent() { return maxConcurrent; } } };
}

function pathOf(url: string): string {
  return new URL(url).pathname;
}

function context(http: HttpClient, env: RouteContext["env"] = {}, now = 1_700_000_000_000): RouteContext {
  return { env, http, now: () => now };
}

interface RequestOptions {
  token?: string | null;
  base?: string;
  proxy?: string;
  query?: string;
}

function logRequest(options: RequestOptions = {}): Request {
  const headers = new Headers();
  const token = options.token === undefined ? "admin-token" : options.token;
  if (token !== null) headers.set("x-access-token", token);
  headers.set("x-base-url", options.base ?? "https://relay.example/v1");
  if (options.proxy) headers.set("x-proxy-url", options.proxy);
  return new Request("https://app.example/api/relay-log" + (options.query ?? ""), { headers });
}

function balanceRequest(options: RequestOptions = {}): Request {
  const headers = new Headers();
  const token = options.token === undefined ? "admin-token" : options.token;
  if (token !== null) headers.set("x-access-token", token);
  headers.set("x-base-url", options.base ?? "https://relay.example/v1");
  if (options.proxy) headers.set("x-proxy-url", options.proxy);
  return new Request("https://app.example/api/relay-balance", { headers });
}

const LOG_PAYLOAD = {
  success: true,
  data: [
    {
      id: 11,
      request_id: "req-1",
      created_at: 1700000000,
      type: 2,
      model_name: "gpt-image-1",
      token_name: "img-token",
      group: "image2",
      channel_name: "default",
      quota: 5000,
      prompt_tokens: 10,
      completion_tokens: 20,
      use_time: 1,
      is_stream: false,
      content: "1024x1024",
    },
  ],
};

const STATUS_PAYLOAD = {
  success: true,
  data: {
    quota_display_type: "CNY",
    quota_per_unit: 500000,
    usd_exchange_rate: 1,
    display_in_currency: true,
  },
};

const USER_PAYLOAD = {
  success: true,
  data: { quota: 1234, used_quota: 200, request_count: 5, group: "vip" },
};

describe("relay-log handler [SRV-28]", () => {
  it("[SRV-28] fetches log and currency together in parallel and preserves result fields", async () => {
    const { http, calls, stats } = makeHttp((url) => {
      return pathOf(url) === "/api/log/self" ? { body: LOG_PAYLOAD } : { body: STATUS_PAYLOAD };
    }, 15);
    const request = logRequest({ query: "?requestIds=req-1&since=1700000000" });
    const response = await handleRelayLog(request, context(http));

    expect(stats.maxConcurrent).toBe(2);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");

    const data = await response.json();
    expect(data).toMatchObject({
      matchedBy: "request-id",
      scanned: 1,
      log: { id: 11, requestId: "req-1", quota: 5000, typeName: "消费" },
      currency: {
        quotaPerUnit: 500000,
        symbol: "¥",
        displayInCurrency: true,
        usdExchangeRate: 1,
      },
    });
    expect(data.currency.approximate).toBeUndefined();

    expect(calls).toHaveLength(2);
    const logCall = calls.find((call) => pathOf(call.url) === "/api/log/self");
    const currencyCall = calls.find((call) => pathOf(call.url) === "/api/status");
    expect(logCall).toBeDefined();
    expect(currencyCall).toBeDefined();

    const logUrl = new URL(logCall!.url);
    expect(logUrl.origin).toBe("https://relay.example");
    expect(logUrl.searchParams.get("p")).toBe("0");
    expect(logUrl.searchParams.get("page_size")).toBe("100");
    expect(logUrl.searchParams.get("type")).toBe("0");
    expect(logUrl.searchParams.get("start_timestamp")).toBe("1699999700");
    expect(logUrl.searchParams.get("end_timestamp")).toBe("1700000120");
    expect(logCall!.init.headers?.Authorization).toBe("Bearer admin-token");
    expect(currencyCall!.init.headers?.Authorization).toBeUndefined();
    for (const call of calls) {
      expect(call.init.signal).toBe(request.signal);
      expect(call.init.proxyUrl).toBeUndefined();
      expect(call.init.timeoutMs).toBeGreaterThan(0);
    }
  });

  it("[SRV-10] falls back to approximate default currency on every status failure", async () => {
    const failures: Array<[string, Reply]> = [
      ["empty 200", { body: "" }],
      ["bad JSON", { body: "<html>not json</html>" }],
      ["non-2xx", { status: 500, body: "oops" }],
      ["success false", { body: { success: false, message: "no" } }],
      ["network error", { error: new HttpError("NETWORK", "connection reset") }],
    ];
    for (const [name, statusReply] of failures) {
      const { http } = makeHttp((url) =>
        pathOf(url) === "/api/status" ? statusReply : { body: LOG_PAYLOAD }
      );
      const response = await handleRelayLog(logRequest(), context(http));
      expect(response.status, name).toBe(200);
      const data = await response.json();
      expect(data.currency, name).toMatchObject({
        quotaPerUnit: 500000,
        symbol: "¥",
        displayInCurrency: true,
        usdExchangeRate: 1,
        approximate: true,
      });
      expect(data.log.requestId, name).toBe("req-1");
    }
  });

  it("maps upstream failures to LOG_* domain codes", async () => {
    const cases: Array<[string, Reply, string]> = [
      ["401", { status: 401, body: "{}" }, "LOG_UPSTREAM_FAILED"],
      ["403", { status: 403, body: "{}" }, "LOG_FORBIDDEN"],
      ["500", { status: 500, body: "oops" }, "LOG_UPSTREAM_FAILED"],
      ["bad JSON", { status: 200, body: "<html>" }, "LOG_BAD_RESPONSE"],
      ["success false", { status: 200, body: { success: false, message: "denied" } }, "LOG_UPSTREAM_FAILED"],
      ["network", { error: new HttpError("NETWORK", "down") }, "LOG_UPSTREAM_FAILED"],
    ];
    for (const [name, logReply, code] of cases) {
      const { http } = makeHttp((url) =>
        pathOf(url) === "/api/log/self" ? logReply : { body: STATUS_PAYLOAD }
      );
      await expect(handleRelayLog(logRequest(), context(http)), name).rejects.toMatchObject({ code });
    }
  });
});

describe("relay-balance handler [SRV-28]", () => {
  it("[SRV-28] fetches account and currency in parallel and returns normalized balance", async () => {
    const { http, calls, stats } = makeHttp((url) =>
      pathOf(url) === "/api/user/self" ? { body: USER_PAYLOAD } : { body: STATUS_PAYLOAD }, 15
    );
    const request = balanceRequest();
    const response = await handleRelayBalance(request, context(http));

    expect(stats.maxConcurrent).toBe(2);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      balance: { quota: 1234, usedQuota: 200, requestCount: 5, group: "vip" },
      currency: {
        quotaPerUnit: 500000,
        symbol: "¥",
        displayInCurrency: true,
        usdExchangeRate: 1,
      },
    });

    const userCall = calls.find((call) => pathOf(call.url) === "/api/user/self");
    const statusCall = calls.find((call) => pathOf(call.url) === "/api/status");
    expect(new URL(userCall!.url).origin).toBe("https://relay.example");
    expect(userCall!.init.headers?.Authorization).toBe("Bearer admin-token");
    expect(statusCall!.init.headers?.Authorization).toBeUndefined();
    for (const call of calls) {
      expect(call.init.signal).toBe(request.signal);
      expect(call.init.timeoutMs).toBeGreaterThan(0);
    }
  });

  it("returns null balance when quota is missing, not zero", async () => {
    const { http } = makeHttp((url) =>
      pathOf(url) === "/api/user/self"
        ? { body: { success: true, data: { used_quota: 20, request_count: 1, group: "g" } } }
        : { body: STATUS_PAYLOAD }
    );
    const response = await handleRelayBalance(balanceRequest(), context(http));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.balance).toBeNull();
    expect(data.currency.quotaPerUnit).toBe(500000);
  });

  it("maps upstream failures to BALANCE_* domain codes", async () => {
    const cases: Array<[string, Reply, string]> = [
      ["401", { status: 401, body: "{}" }, "BALANCE_UPSTREAM_FAILED"],
      ["403", { status: 403, body: "{}" }, "BALANCE_FORBIDDEN"],
      ["500", { status: 500, body: "oops" }, "BALANCE_UPSTREAM_FAILED"],
      ["bad JSON", { status: 200, body: "<html>" }, "BALANCE_BAD_RESPONSE"],
      ["success false", { status: 200, body: { success: false, message: "denied" } }, "BALANCE_UPSTREAM_FAILED"],
      ["network", { error: new HttpError("NETWORK", "down") }, "BALANCE_UPSTREAM_FAILED"],
    ];
    for (const [name, userReply, code] of cases) {
      const { http } = makeHttp((url) =>
        pathOf(url) === "/api/user/self" ? userReply : { body: STATUS_PAYLOAD }
      );
      await expect(handleRelayBalance(balanceRequest(), context(http)), name).rejects.toMatchObject({
        code,
      });
    }
  });
});

describe("relay target validation order", () => {
  it("validates the missing token before the URL guard and never calls upstream", async () => {
    const { http, calls } = makeHttp(() => {
      throw new Error("upstream must not be called");
    });
    await expect(
      handleRelayLog(logRequest({ token: null, base: "not a url" }), context(http))
    ).rejects.toMatchObject({ code: "LOG_MISSING_TOKEN" });
    await expect(
      handleRelayBalance(balanceRequest({ token: null, base: "not a url" }), context(http))
    ).rejects.toMatchObject({ code: "BALANCE_MISSING_TOKEN" });
    expect(calls).toHaveLength(0);
  });

  it("rejects invalid base and proxy URLs only after a token exists", async () => {
    const { http, calls } = makeHttp(() => {
      throw new Error("upstream must not be called");
    });
    await expect(
      handleRelayLog(logRequest({ base: "not a url" }), context(http))
    ).rejects.toMatchObject({ code: "REQ_INVALID_UPSTREAM_URL" });
    await expect(
      handleRelayBalance(balanceRequest({ base: "not a url" }), context(http))
    ).rejects.toMatchObject({ code: "REQ_INVALID_UPSTREAM_URL" });
    await expect(
      handleRelayLog(logRequest({ proxy: "not a url" }), context(http))
    ).rejects.toMatchObject({ code: "REQ_INVALID_UPSTREAM_URL" });
    expect(calls).toHaveLength(0);
  });

  it("resolves relay targets by stripping only a literal trailing /v1", () => {
    expect(
      resolveRelayTarget(
        { baseUrl: "https://relay.example/openai/v1/", accessToken: "tok" },
        "LOG_MISSING_TOKEN"
      )
    ).toEqual({ root: "https://relay.example/openai", accessToken: "tok", proxyUrl: "" });
  });
});
