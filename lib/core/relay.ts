/**
 * 中转站（NewAPI 系）日志 / 余额 / 货币的纯逻辑（无网络、无存储）。
 * 从旧 lib/relay-log.ts 与 lib/relay-balance.ts 迁来，字段归一与展示口径保持一致。
 */

export type RelayLogOther = Record<string, string | number>;

export interface RelayLogRecord {
  id: number;
  requestId: string;
  upstreamRequestId: string;
  createdAtSec: number;
  typeName: string;
  modelName: string;
  tokenName: string;
  group: string;
  channel: string;
  quota: number;
  promptTokens: number;
  completionTokens: number;
  imageTokens: number;
  cacheTokens: number;
  useTimeSec: number;
  isStream: boolean;
  content: string;
  other: RelayLogOther;
}

export interface RelayCurrency {
  quotaPerUnit: number;
  symbol: string;
  displayInCurrency: boolean;
  usdExchangeRate: number;
  approximate?: boolean;
}

export const DEFAULT_RELAY_CURRENCY: RelayCurrency = {
  quotaPerUnit: 500000,
  symbol: "¥",
  displayInCurrency: true,
  usdExchangeRate: 1,
};

export type RelayLogMatch = "request-id" | "latest";

export interface RelayLogResult {
  log: RelayLogRecord | null;
  currency: RelayCurrency;
  matchedBy: RelayLogMatch;
  scanned: number;
}

export interface RelayLogQuery {
  baseUrl: string;
  accessToken: string;
  proxyUrl?: string;
  requestIds: string[];
  sinceSec?: number;
}

export interface RelayBalance {
  quota: number;
  usedQuota: number;
  requestCount: number;
  group: string;
}

export interface RelayBalanceResult {
  balance: RelayBalance | null;
  currency: RelayCurrency;
}

const REQUEST_ID_HEADERS = ["x-oneapi-request-id", "x-request-id", "request-id"];

/** 从响应头取中转站请求 ID；接受 Headers 或（小写化过的）普通对象。 */
export function relayRequestIdFromHeaders(headers: Headers | Record<string, string>): string {
  if (typeof (headers as Headers).get === "function") {
    for (const name of REQUEST_ID_HEADERS) {
      const value = (headers as Headers).get(name);
      if (value && value.trim()) return value.trim();
    }
    return "";
  }
  const record = headers as Record<string, string>;
  for (const name of REQUEST_ID_HEADERS) {
    const value = record[name];
    if (value && value.trim()) return value.trim();
  }
  for (const [key, value] of Object.entries(record)) {
    if (value && REQUEST_ID_HEADERS.includes(key.toLowerCase()) && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

/** 中转站字段可能是数字、数字字符串或缺失：统一成 number（缺失记 0）。 */
export function asNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

/** other 字段可能是对象，也可能是 JSON 字符串（不同版本不一致）。 */
export function parseOther(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 不是 JSON：当没有明细
  }
  return {};
}

/** 日志类型 → 文案（NewAPI：1充值 2消费 3管理 4系统 5错误）。 */
export function typeNameOf(type: unknown): string {
  switch (asNumber(type)) {
    case 1:
      return "充值";
    case 2:
      return "消费";
    case 3:
      return "管理";
    case 4:
      return "系统";
    case 5:
      return "错误";
    default:
      return "记录";
  }
}

export function normalizeRelayLogItem(raw: unknown): RelayLogRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const otherRaw = parseOther(item.other ?? item.Other);

  const other: RelayLogOther = {};
  for (const [key, value] of Object.entries(otherRaw)) {
    if (typeof value === "string" || typeof value === "number") other[key] = value;
  }

  const requestId =
    asText(item.request_id ?? item.requestId) ||
    asText(otherRaw.request_id ?? otherRaw.requestId);
  const upstreamRequestId =
    asText(item.upstream_request_id ?? item.upstreamRequestId) ||
    asText(otherRaw.upstream_request_id ?? otherRaw.upstreamRequestId);

  return {
    id: asNumber(item.id),
    requestId,
    upstreamRequestId,
    createdAtSec: asNumber(item.created_at ?? item.createdAt),
    typeName: typeNameOf(item.type),
    modelName: asText(item.model_name ?? item.modelName),
    tokenName: asText(item.token_name ?? item.tokenName),
    group: asText(item.group ?? otherRaw.group),
    channel: asText(item.channel_name ?? item.channelName ?? item.channel),
    quota: asNumber(item.quota),
    promptTokens: asNumber(item.prompt_tokens ?? item.promptTokens),
    completionTokens: asNumber(item.completion_tokens ?? item.completionTokens),
    imageTokens: asNumber(otherRaw.image_tokens ?? otherRaw.imageTokens),
    cacheTokens: asNumber(otherRaw.cache_tokens ?? otherRaw.cacheTokens),
    useTimeSec: asNumber(item.use_time ?? item.useTime),
    isStream: item.is_stream === true || item.isStream === true || otherRaw.is_stream === true,
    content: asText(item.content),
    other,
  };
}

/** 日志数组可能在 data / data.items / data.data 里（版本差异）。 */
export function extractRelayLogItems(payload: unknown): unknown[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const candidates = [root.data, (root.data as Record<string, unknown> | undefined)?.items];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  const nested = (root.data as Record<string, unknown> | undefined)?.data;
  return Array.isArray(nested) ? nested : [];
}

export function pickRelayLog(
  items: RelayLogRecord[],
  requestIds: string[]
): { log: RelayLogRecord | null; matchedBy: RelayLogMatch } {
  for (const wanted of requestIds) {
    if (!wanted) continue;
    const hit = items.find(
      (item) => item.requestId === wanted || item.upstreamRequestId === wanted
    );
    if (hit) return { log: hit, matchedBy: "request-id" };
  }
  const candidates = items
    .filter((item) => item.typeName === "消费")
    .sort((a, b) => b.createdAtSec - a.createdAtSec);
  const fallback = candidates[0] ?? items[0] ?? null;
  return { log: fallback, matchedBy: "latest" };
}

function positiveOr(value: unknown, fallback: number): number {
  const n = asNumber(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 从 /api/status 的返回里读货币换算配置（读不到就用默认值）。 */
export function normalizeRelayCurrency(payload: unknown): RelayCurrency {
  if (!payload || typeof payload !== "object") return DEFAULT_RELAY_CURRENCY;
  const root = payload as Record<string, unknown>;
  const data = (root.data && typeof root.data === "object" ? root.data : root) as Record<
    string,
    unknown
  >;
  const displayType = asText(data.quota_display_type).toUpperCase();
  const symbol =
    asText(data.custom_currency_symbol) ||
    (displayType === "USD" ? "$" : displayType === "CNY" ? "¥" : "¥");
  const quotaPerUnit = positiveOr(data.quota_per_unit, DEFAULT_RELAY_CURRENCY.quotaPerUnit);
  const usdExchangeRate = positiveOr(data.usd_exchange_rate, 1);
  return {
    quotaPerUnit,
    symbol: symbol === "¤" ? "¥" : symbol,
    displayInCurrency: data.display_in_currency !== false,
    usdExchangeRate,
  };
}

/** 额度 → 展示文案（与中转站控制台换算口径一致，近似值加「≈」）。 */
export function formatRelayCost(quota: number, currency: RelayCurrency): string {
  if (!quota) return "—";
  if (!currency.displayInCurrency) return `${quota} 额度`;
  const amount = (quota / currency.quotaPerUnit) * currency.usdExchangeRate;
  const digits = amount >= 1 ? 2 : amount >= 0.01 ? 4 : 6;
  const text = amount.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
  return `${currency.approximate ? "≈" : ""}${currency.symbol}${text}`;
}

/** 从 /api/user/self 的返回里读余额；quota 缺失时返回 null（不是 0）。 */
export function normalizeRelayUser(payload: unknown): RelayBalance | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const data = (root.data && typeof root.data === "object" ? root.data : root) as Record<
    string,
    unknown
  >;
  const hasQuota = data.quota !== undefined && data.quota !== null;
  if (!hasQuota) return null;
  return {
    quota: asNumber(data.quota),
    usedQuota: asNumber(data.used_quota ?? data.usedQuota),
    requestCount: asNumber(data.request_count ?? data.requestCount),
    group: asText(data.group),
  };
}
