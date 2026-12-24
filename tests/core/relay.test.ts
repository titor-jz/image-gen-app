import { describe, expect, it } from "vitest";
import {
  DEFAULT_RELAY_CURRENCY,
  asNumber,
  asText,
  extractRelayLogItems,
  formatRelayCost,
  normalizeRelayCurrency,
  normalizeRelayLogItem,
  normalizeRelayUser,
  parseOther,
  pickRelayLog,
  relayRequestIdFromHeaders,
  typeNameOf,
  type RelayLogRecord,
} from "@/lib/core/relay";

function row(overrides: Partial<RelayLogRecord> = {}): RelayLogRecord {
  return {
    id: 1,
    requestId: "",
    upstreamRequestId: "",
    createdAtSec: 100,
    typeName: "消费",
    modelName: "",
    tokenName: "",
    group: "",
    channel: "",
    quota: 0,
    promptTokens: 0,
    completionTokens: 0,
    imageTokens: 0,
    cacheTokens: 0,
    useTimeSec: 0,
    isStream: false,
    content: "",
    other: {},
    ...overrides,
  };
}

describe("relay log normalizers (SRV-38)", () => {
  it("normalizes a snake_case NewAPI row with an object/JSON other field", () => {
    const record = normalizeRelayLogItem({
      id: 7,
      request_id: "req-1",
      upstream_request_id: "up-1",
      created_at: 1700000000,
      type: 2,
      model_name: "gpt-image-1",
      token_name: "img-token",
      group: "image2",
      channel_name: "default",
      quota: 5000,
      prompt_tokens: "12",
      completion_tokens: 34,
      use_time: 1.5,
      is_stream: true,
      content: "大小 1024x1024",
      other: JSON.stringify({
        image_tokens: 99,
        cache_tokens: "7",
        ratio: 0.25,
        flag: true,
        nested: { a: 1 },
      }),
    });

    expect(record).not.toBeNull();
    expect(record).toMatchObject({
      id: 7,
      requestId: "req-1",
      upstreamRequestId: "up-1",
      createdAtSec: 1700000000,
      typeName: "消费",
      modelName: "gpt-image-1",
      tokenName: "img-token",
      group: "image2",
      channel: "default",
      quota: 5000,
      promptTokens: 12,
      completionTokens: 34,
      useTimeSec: 1.5,
      isStream: true,
      content: "大小 1024x1024",
    });
    expect(record?.other.image_tokens).toBe(99);
    expect(record?.other.cache_tokens).toBe("7");
    expect(record?.other).not.toHaveProperty("flag");
    expect(record?.other).not.toHaveProperty("nested");
  });

  it("accepts camelCase fields and falls back to other for request ids/group/tokens", () => {
    const record = normalizeRelayLogItem({
      id: "3",
      createdAt: 10,
      type: 1,
      modelName: "m",
      tokenName: "t",
      channelName: "ch",
      other: {
        request_id: "req-other",
        upstreamRequestId: "up-other",
        imageTokens: 5,
        cacheTokens: 2,
        group: "g",
        is_stream: true,
      },
    });
    expect(record).toMatchObject({
      id: 3,
      requestId: "req-other",
      upstreamRequestId: "up-other",
      createdAtSec: 10,
      typeName: "充值",
      modelName: "m",
      tokenName: "t",
      channel: "ch",
      group: "g",
      imageTokens: 5,
      cacheTokens: 2,
      isStream: true,
    });
  });

  it("rejects non-object rows and exposes the legacy type/as helpers", () => {
    expect(normalizeRelayLogItem(null)).toBeNull();
    expect(normalizeRelayLogItem("nope")).toBeNull();
    expect(normalizeRelayLogItem([])).toBeNull();
    expect(normalizeRelayLogItem(42)).toBeNull();

    expect(asNumber("42")).toBe(42);
    expect(asNumber(Number.POSITIVE_INFINITY)).toBe(0);
    expect(asNumber("abc")).toBe(0);
    expect(asNumber(undefined)).toBe(0);
    expect(asText(12)).toBe("12");
    expect(asText(null)).toBe("");
    expect([1, 2, 3, 4, 5, 9].map((n) => typeNameOf(n))).toEqual([
      "充值",
      "消费",
      "管理",
      "系统",
      "错误",
      "记录",
    ]);
  });

  it("parseOther accepts objects and JSON strings, rejects bad values", () => {
    const obj = { a: 1, s: "x" };
    expect(parseOther(obj)).toBe(obj);
    expect(parseOther(JSON.stringify(obj))).toEqual(obj);
    expect(parseOther("{not json")).toEqual({});
    expect(parseOther("[]")).toEqual({});
    expect(parseOther("null")).toEqual({});
    expect(parseOther(null)).toEqual({});
    expect(parseOther([1, 2])).toEqual({});
    expect(parseOther(false)).toEqual({});
  });

  it("extracts rows from data, data.items and data.data envelopes", () => {
    const a = [{ id: 1 }];
    expect(extractRelayLogItems({ data: a })).toBe(a);
    expect(extractRelayLogItems({ data: { items: a } })).toBe(a);
    expect(extractRelayLogItems({ data: { data: a } })).toBe(a);
    expect(extractRelayLogItems({ data: { items: [] } })).toEqual([]);
    expect(extractRelayLogItems(null)).toEqual([]);
    expect(extractRelayLogItems({ data: "x" })).toEqual([]);
  });

  it("pickRelayLog prefers exact request ids then latest consumption row", () => {
    const a = row({ id: 1, requestId: "req-a", createdAtSec: 100 });
    const b = row({ id: 2, upstreamRequestId: "up-b", createdAtSec: 300 });
    const c = row({ id: 3, requestId: "req-c", createdAtSec: 200 });
    const top = row({ id: 4, typeName: "充值", createdAtSec: 999 });
    const items = [a, b, c, top];

    expect(pickRelayLog(items, ["", "req-c"])).toEqual({ log: c, matchedBy: "request-id" });
    expect(pickRelayLog(items, ["up-b"])).toEqual({ log: b, matchedBy: "request-id" });
    expect(pickRelayLog(items, ["req-a", "req-c"])).toEqual({ log: a, matchedBy: "request-id" });
    expect(pickRelayLog(items, ["missing"])).toEqual({ log: b, matchedBy: "latest" });
    expect(pickRelayLog([top], [])).toEqual({ log: top, matchedBy: "latest" });
    expect(pickRelayLog([], ["req-x"])).toEqual({ log: null, matchedBy: "latest" });
  });
});

describe("relay currency normalizers (SRV-10 / SRV-25)", () => {
  it("uses the documented default and preserves stability on invalid payloads", () => {
    expect(DEFAULT_RELAY_CURRENCY).toMatchObject({
      quotaPerUnit: 500000,
      symbol: "¥",
      displayInCurrency: true,
      usdExchangeRate: 1,
    });
    expect(normalizeRelayCurrency(null)).toBe(DEFAULT_RELAY_CURRENCY);
    expect(normalizeRelayCurrency("nope")).toBe(DEFAULT_RELAY_CURRENCY);
  });

  it("reads a NewAPI status envelope and currency display type", () => {
    expect(
      normalizeRelayCurrency({
        success: true,
        data: {
          quota_display_type: "USD",
          custom_currency_symbol: "$",
          quota_per_unit: 100000,
          usd_exchange_rate: 7.2,
          display_in_currency: true,
        },
      })
    ).toEqual({
      quotaPerUnit: 100000,
      symbol: "$",
      displayInCurrency: true,
      usdExchangeRate: 7.2,
    });
    expect(normalizeRelayCurrency({ quota_display_type: "CNY" })).toMatchObject({
      symbol: "¥",
      quotaPerUnit: 500000,
      usdExchangeRate: 1,
      displayInCurrency: true,
    });
    expect(normalizeRelayCurrency({ custom_currency_symbol: "¤" }).symbol).toBe("¥");
    expect(normalizeRelayCurrency({ display_in_currency: false }).displayInCurrency).toBe(false);
  });

  it("clamps negative or non-finite currency rates back to safe defaults", () => {
    const c = normalizeRelayCurrency({ quota_per_unit: -1, usd_exchange_rate: -2 });
    expect(c.quotaPerUnit).toBe(500000);
    expect(c.usdExchangeRate).toBe(1);
    expect(c.approximate).toBeUndefined();
    const d = normalizeRelayCurrency({ quota_per_unit: "inf" as unknown, usd_exchange_rate: Number.NaN });
    expect(d.quotaPerUnit).toBe(500000);
    expect(d.usdExchangeRate).toBe(1);
  });

  it("formats costs with adaptive digits and the approximate marker", () => {
    expect(formatRelayCost(0, DEFAULT_RELAY_CURRENCY)).toBe("—");
    expect(formatRelayCost(5000, DEFAULT_RELAY_CURRENCY)).toBe("¥0.01");
    expect(formatRelayCost(5000, { ...DEFAULT_RELAY_CURRENCY, approximate: true })).toBe("≈¥0.01");
    expect(formatRelayCost(500000, DEFAULT_RELAY_CURRENCY)).toBe("¥1");
    expect(formatRelayCost(1234567, DEFAULT_RELAY_CURRENCY)).toBe("¥2.47");
    expect(formatRelayCost(1234, DEFAULT_RELAY_CURRENCY)).toBe("¥0.002468");
    expect(formatRelayCost(5000, { ...DEFAULT_RELAY_CURRENCY, displayInCurrency: false })).toBe(
      "5000 额度"
    );
  });
});

describe("relay balance normalizers", () => {
  it("normalizes snake_case/camelCase and never turns a missing quota into zero", () => {
    expect(
      normalizeRelayUser({
        success: true,
        data: { quota: 1234, used_quota: 200, request_count: 5, group: "vip" },
      })
    ).toEqual({ quota: 1234, usedQuota: 200, requestCount: 5, group: "vip" });

    expect(
      normalizeRelayUser({ quota: "0", usedQuota: 1, requestCount: "3", group: "g" })
    ).toEqual({ quota: 0, usedQuota: 1, requestCount: 3, group: "g" });

    expect(normalizeRelayUser({ data: { used_quota: 5 } })).toBeNull();
    expect(normalizeRelayUser({ quota: null })).toBeNull();
    expect(normalizeRelayUser(null)).toBeNull();
    expect(normalizeRelayUser("x")).toBeNull();
  });

  it("reads request ids from header maps and Headers with precedence", () => {
    expect(relayRequestIdFromHeaders({ "x-oneapi-request-id": " req-1 " })).toBe("req-1");
    expect(
      relayRequestIdFromHeaders({
        "X-Request-Id": "req-2",
        "x-oneapi-request-id": "",
      })
    ).toBe("req-2");
    expect(
      relayRequestIdFromHeaders(new Headers({ "X-Oneapi-Request-Id": "req-3", "x-request-id": "no" }))
    ).toBe("req-3");
    expect(relayRequestIdFromHeaders({})).toBe("");
  });
});
