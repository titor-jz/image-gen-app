/**
 * 中转站（NewAPI 系）账户余额：字段归一 + 客户端拉取
 *
 * 为什么单独一条：日志（/api/log/self）回答「这一次花了多少」，余额
 * （/api/user/self）回答「还剩多少」。两者都只用「系统访问令牌」，但用途不同，
 * 界面上也不是一处（日志在结果卡里点开，余额常驻顶栏）。
 *
 * 链路与日志一致，走自家路由，令牌与 baseURL 只经请求头透传，服务端不落库：
 *   顶栏 BalanceChip → GET /api/relay-balance（x-base-url / x-access-token / x-proxy-url）
 *        → 中转站 /api/user/self + /api/status（货币口径）
 *
 * 本模块是纯函数 + 浏览器 fetch，服务端路由与前端共用同一套类型。
 */

import { buildApiHeaders } from "@/lib/api-headers";
import { getErrorMessage } from "@/lib/error-messages";
import {
  asNumber,
  asText,
  readRelayFailure,
  type RelayCurrency,
  type RelayFetchFailure,
} from "@/lib/relay-log";

/** 账户余额（已归一：额度单位，换算成钱看 currency） */
export interface RelayBalance {
  /** 剩余额度 */
  quota: number;
  /** 已用额度 */
  usedQuota: number;
  /** 累计请求数（中转站口径，含非生图调用） */
  requestCount: number;
  /** 账户分组（如 image2）：决定倍率，和日志里的「分组」是同一个东西 */
  group: string;
}

export interface RelayBalanceResult {
  /** 拿不到账户信息时为 null（令牌只有日志权限、面板关闭了用户接口等） */
  balance: RelayBalance | null;
  currency: RelayCurrency;
}

/** 与 /api/relay-balance 返回一致（失败体由 lib/relay-log.ts 的 readRelayFailure 统一解） */
export type RelayBalanceFetchResult =
  | ({ ok: true } & RelayBalanceResult)
  | RelayFetchFailure;

/**
 * 从 /api/user/self 的返回里读余额。
 *
 * 兼容两种信封：{ data: {...} }（NewAPI 标准）与直接平铺在根上（个别改造版）。
 * quota 缺失（键不存在）时返回 null —— 「余额 0」和「读不到余额」必须分开，
 * 否则会把「令牌没权限」显示成「你没钱了」。
 */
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

export interface RelayBalanceQuery {
  /** 节点 baseURL（含 /v1，服务端会自己剥掉） */
  baseUrl: string;
  /** 系统访问令牌（不是 sk- 生图 key） */
  accessToken: string;
  proxyUrl?: string;
}

export async function fetchRelayBalance(
  query: RelayBalanceQuery
): Promise<RelayBalanceFetchResult> {
  let response: Response;
  try {
    response = await fetch("/api/relay-balance", {
      headers: buildApiHeaders({
        baseUrl: query.baseUrl,
        accessToken: query.accessToken,
        proxyUrl: query.proxyUrl,
      }),
      cache: "no-store",
    });
  } catch {
    return {
      ok: false,
      code: "BALANCE_UPSTREAM_FAILED",
      message: "无法连接中转站账户接口",
    };
  }

  if (!response.ok) return readRelayFailure(response);

  try {
    return { ok: true, ...((await response.json()) as RelayBalanceResult) };
  } catch {
    return {
      ok: false,
      code: "BALANCE_BAD_RESPONSE",
      message: getErrorMessage("BALANCE_BAD_RESPONSE"),
    };
  }
}
