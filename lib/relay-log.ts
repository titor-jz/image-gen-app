/**
 * 中转站（NewAPI 系）「使用日志」：字段归一 + 客户端拉取
 *
 * 生图结束后，用户想核对这次到底走了哪个令牌/分组、上游请求 ID 是什么、扣了多少钱——
 * 这些只有中转站的 /api/log/self 才有，且它要的是「系统访问令牌」（不是生图的 sk- key，
 * 实测带 sk- 一律 401）。所以链路是：
 *
 *   生图响应头 X-Oneapi-Request-Id（免凭据可得）
 *        → 存进 GenerateResult.requestId
 *        → 点「日志」时带着请求 ID 请求自家 /api/relay-log
 *        → 路由用系统访问令牌查 /api/log/self，按请求 ID 匹配那一条
 *
 * 本模块是纯函数 + 浏览器 fetch（不 import http-client），服务端路由与前端共用同一套类型。
 */

import { buildApiHeaders } from "@/lib/api-headers";
import { getErrorMessage, parseErrorResponse, type ErrorCode } from "@/lib/error-messages";

/** 日志行的「其它」字段：中转站把倍率、价格等明细塞在这里，原样展示给用户 */
export type RelayLogOther = Record<string, string | number>;

/** 一条使用日志（已归一，字段名与中转站控制台「日志详情」对齐） */
export interface RelayLogRecord {
  /** 日志行 id */
  id: number;
  /** 本站请求 ID（NewAPI 的 X-Oneapi-Request-Id，形如 202611211559369602744148268d9d6…） */
  requestId: string;
  /** 上游（真实供应商）请求 ID，中转站转发过来时才有 */
  upstreamRequestId: string;
  /** 落库时间（秒） */
  createdAtSec: number;
  /** 日志类型文案：消费 / 充值 / 管理 / 系统 / 错误 */
  typeName: string;
  modelName: string;
  /** 令牌名（如 image2_0.2_1k） */
  tokenName: string;
  /** 分组名（如 image2） */
  group: string;
  /** 渠道名（有则显示） */
  channel: string;
  /** 扣费额度（内部单位，换算看 quotaPerUnit） */
  quota: number;
  promptTokens: number;
  completionTokens: number;
  /** 图片 token（图像生成计费口径） */
  imageTokens: number;
  cacheTokens: number;
  /** 响应时间（秒） */
  useTimeSec: number;
  isStream: boolean;
  /** 内容摘要，如「大小 1920x2560, 品质 medium, 生成数量 1」 */
  content: string;
  /** 其它明细（模型倍率 / 分组倍率 / 图片价格…），键名沿用中转站原样 */
  other: RelayLogOther;
}

/** 中转站的货币换算配置（取自公开的 /api/status） */
export interface RelayCurrency {
  /** 多少额度单位 = 1 个货币单位（本站 quota_per_unit = 500000） */
  quotaPerUnit: number;
  /** 货币符号：¥ / $ */
  symbol: string;
  /** 中转站是否按货币展示（false 时只能显示额度原始数字） */
  displayInCurrency: boolean;
  /** 美元汇率（quota 先按 quotaPerUnit 折美元，再乘它） */
  usdExchangeRate: number;
  /**
   * true = 没读到中转站的 /api/status，用的是默认换算口径。
   * 这时算出来的金额只能当近似值（不同站点的 quota_per_unit 并不一样），
   * 显示时加「≈」，别让用户拿它去对账。
   */
  approximate?: boolean;
}

export const DEFAULT_RELAY_CURRENCY: RelayCurrency = {
  quotaPerUnit: 500000,
  symbol: "¥",
  displayInCurrency: true,
  usdExchangeRate: 1,
};

/** 日志是否已匹配到本次请求（未匹配时 UI 要如实说明「只拿到最近一条」） */
export type RelayLogMatch = "request-id" | "latest";

export interface RelayLogResult {
  /** 匹配到的日志；中转站日志是异步落库的，刚生成完可能还没有 */
  log: RelayLogRecord | null;
  currency: RelayCurrency;
  /** request-id=按请求 ID 精确命中；latest=没命中，取的是时间窗内最近一条 */
  matchedBy: RelayLogMatch;
  /** 本次扫描的日志行数（用于给用户一个「查了但没匹配上」的解释） */
  scanned: number;
}

// ============================================================
// 归一工具
// ============================================================

/** 中转站响应头里的请求 ID 候选（NewAPI 系：X-Oneapi-Request-Id；兼容标准 X-Request-Id） */
const REQUEST_ID_HEADERS = ["x-oneapi-request-id", "x-request-id", "request-id"];

/**
 * 从（已小写化的）上游响应头里取请求 ID。
 *
 * 这个值免凭据可得，是事后在中转站日志里精确对上「这一次」的唯一钥匙；
 * CDN 的 L-Request-Id 属于边缘节点命名空间，不在候选里（对不上日志行）。
 */
export function relayRequestIdFromHeaders(headers: Record<string, string>): string {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers[name];
    if (value && value.trim()) return value.trim();
  }
  // 个别运行时/代理不做小写化，退化成一次不区分大小写的扫描
  for (const [key, value] of Object.entries(headers)) {
    if (value && REQUEST_ID_HEADERS.includes(key.toLowerCase()) && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

/** 中转站字段可能是数字、数字字符串或缺失：统一成 number（缺失记 0） */
export function asNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** 同上，但保留原文（缺省为空串），用于令牌名/分组这类展示字段 */
export function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

/** other 字段可能是对象，也可能是 JSON 字符串（不同版本不一致） */
function parseOther(value: unknown): Record<string, unknown> {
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

/** 日志类型 → 文案（NewAPI：1充值 2消费 3管理 4系统 5错误） */
function typeNameOf(type: unknown): string {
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

/**
 * 把中转站返回的日志行归一。字段名在「下划线 / 驼峰」两种写法间都认，
 * 因为不同 NewAPI 版本、以及本站与上游的字段风格并不统一。
 */
export function normalizeRelayLogItem(raw: unknown): RelayLogRecord | null {
  if (!raw || typeof raw !== "object") return null;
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
    // 图像 token 只认 image_tokens 这一个来源。
    // 曾经把 other.image_generation_call 当兜底，但那个字段在 NewAPI 里是
    // 「图片调用次数」（通常是 1），拿来展示会静默把 1,245 tokens 显示成 1。
    imageTokens: asNumber(otherRaw.image_tokens ?? otherRaw.imageTokens),
    cacheTokens: asNumber(otherRaw.cache_tokens ?? otherRaw.cacheTokens),
    useTimeSec: asNumber(item.use_time ?? item.useTime),
    isStream: item.is_stream === true || item.isStream === true || otherRaw.is_stream === true,
    content: asText(item.content),
    other,
  };
}

/** 日志数组可能在 data / data.items / data.data 里（版本差异） */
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

/**
 * 按请求 ID 挑出本次的日志行。
 *
 * 优先精确匹配（本站请求 ID，其次上游请求 ID）；都没有命中时退到「时间窗内最近一条」，
 * 但 matchedBy 会标明不是精确命中——不能让用户把别人的账当成自己的。
 */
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
  // 消费类优先：充值/管理日志没有 token 与费用，拿来展示只会误导。
  // 同一页里可能有多次生成，按时间倒序取最近一条，别把更早一次的账当成这次。
  const candidates = items
    .filter((item) => item.typeName === "消费")
    .sort((a, b) => b.createdAtSec - a.createdAtSec);
  const fallback = candidates[0] ?? items[0] ?? null;
  return { log: fallback, matchedBy: "latest" };
}

/** 从 /api/status 的返回里读货币换算配置（读不到就用默认值） */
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
  const quotaPerUnit = asNumber(data.quota_per_unit) || DEFAULT_RELAY_CURRENCY.quotaPerUnit;
  const usdExchangeRate = asNumber(data.usd_exchange_rate) || 1;
  return {
    quotaPerUnit,
    symbol: symbol === "¤" ? "¥" : symbol,
    displayInCurrency: data.display_in_currency !== false,
    usdExchangeRate,
  };
}

/**
 * 额度 → 展示文案（与中转站控制台的换算口径一致）。
 * 例：quota=5000、quotaPerUnit=500000、symbol=¥ → ¥0.01
 * 换算口径读不到时（currency.approximate）加「≈」，免得拿近似值去对账。
 */
export function formatRelayCost(quota: number, currency: RelayCurrency): string {
  if (!quota) return "—";
  if (!currency.displayInCurrency) return `${quota} 额度`;
  const amount = (quota / currency.quotaPerUnit) * currency.usdExchangeRate;
  // 小额很常见（一次生图 0.01 元）：至少保留到能看出差异的位数
  const digits = amount >= 1 ? 2 : amount >= 0.01 ? 4 : 6;
  const text = amount.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
  return `${currency.approximate ? "≈" : ""}${currency.symbol}${text}`;
}

// ============================================================
// 客户端拉取（走自家 /api/relay-log，令牌不出浏览器以外的第三方）
// ============================================================

export interface RelayLogQuery {
  /** 节点 baseURL（含 /v1，服务端会自己剥掉） */
  baseUrl: string;
  /** 系统访问令牌（NewAPI 控制台「令牌」页生成，不是 sk- 生图 key） */
  accessToken: string;
  proxyUrl?: string;
  /** 候选请求 ID（生图提交 / 轮询 / 取图几个响应头里抓到的） */
  requestIds: string[];
  /** 日志落库有延迟：从这次生成开始时间往前留一点余量 */
  sinceSec?: number;
}

/** 拉取失败：code 是 /api/* 的稳定错误码，message 已按 lib/error-messages 拼好可直接展示 */
export interface RelayFetchFailure {
  ok: false;
  code: ErrorCode;
  message: string;
}

export type RelayLogFetchResult = ({ ok: true } & RelayLogResult) | RelayFetchFailure;

/**
 * 中转站管理接口的失败体统一在这里解：路由回的是项目契约的
 * `{ error: { code, message, details } }`，不要各自按 body.error.code 硬取。
 */
export async function readRelayFailure(response: Response): Promise<RelayFetchFailure> {
  try {
    const parsed = parseErrorResponse(await response.json());
    return {
      ok: false,
      code: parsed.code,
      message: getErrorMessage(parsed.code, parsed.details),
    };
  } catch {
    return { ok: false, code: "UNKNOWN", message: getErrorMessage("UNKNOWN") };
  }
}

export async function fetchRelayLog(query: RelayLogQuery): Promise<RelayLogFetchResult> {
  const params = new URLSearchParams();
  if (query.requestIds.length > 0) params.set("requestIds", query.requestIds.join(","));
  if (query.sinceSec) params.set("since", String(query.sinceSec));

  let response: Response;
  try {
    response = await fetch(`/api/relay-log?${params.toString()}`, {
      headers: buildApiHeaders({
        baseUrl: query.baseUrl,
        accessToken: query.accessToken,
        proxyUrl: query.proxyUrl,
      }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, code: "LOG_UPSTREAM_FAILED", message: "无法连接中转站日志接口" };
  }

  if (!response.ok) return readRelayFailure(response);

  try {
    return { ok: true, ...((await response.json()) as RelayLogResult) };
  } catch {
    return { ok: false, code: "LOG_BAD_RESPONSE", message: getErrorMessage("LOG_BAD_RESPONSE") };
  }
}
