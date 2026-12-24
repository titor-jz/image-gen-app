/**
 * 中转站日志 / 余额的浏览器侧网络层。
 * 只发请求并校验返回结构；权限、存储、节点选择都不归这里管。
 */

import { buildRelayHeaders } from "@/lib/client/headers";
import { getErrorMessage, parseErrorResponse } from "@/lib/core/errors";
import type { ErrorCode } from "@/lib/core/errors";
import type { RelayBalance, RelayBalanceResult, RelayCurrency, RelayLogRecord, RelayLogResult } from "@/lib/core/relay";

export type RelayTarget = { baseUrl: string; accessToken: string; proxyUrl?: string };

export type RelayFetchResult<T> = ({ ok: true } & T) | { ok: false; code: ErrorCode; message: string };

type RelayFetchOptions = { signal?: AbortSignal; fetch?: typeof fetch };

export function relayLogUrl(requestIds: string[], sinceSec?: number): string {
  const query = `/api/relay-log?requestIds=${encodeURIComponent(requestIds.join(","))}`;
  return sinceSec === undefined ? query : `${query}&since=${Math.floor(sinceSec)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isCurrency(value: unknown): value is RelayCurrency {
  return (
    isRecord(value) &&
    isFiniteNumber(value.quotaPerUnit) &&
    typeof value.symbol === "string" &&
    typeof value.displayInCurrency === "boolean" &&
    isFiniteNumber(value.usdExchangeRate) &&
    (value.approximate === undefined || typeof value.approximate === "boolean")
  );
}

function isLogRecord(value: unknown): value is RelayLogRecord {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.id) &&
    typeof value.requestId === "string" &&
    typeof value.upstreamRequestId === "string" &&
    isFiniteNumber(value.createdAtSec) &&
    typeof value.typeName === "string" &&
    typeof value.modelName === "string" &&
    typeof value.tokenName === "string" &&
    typeof value.group === "string" &&
    typeof value.channel === "string" &&
    isFiniteNumber(value.quota) &&
    isFiniteNumber(value.promptTokens) &&
    isFiniteNumber(value.completionTokens) &&
    isFiniteNumber(value.imageTokens) &&
    isFiniteNumber(value.cacheTokens) &&
    isFiniteNumber(value.useTimeSec) &&
    typeof value.isStream === "boolean" &&
    typeof value.content === "string" &&
    isRecord(value.other)
  );
}

function isLogResult(value: unknown): value is RelayLogResult {
  if (!isRecord(value)) return false;
  return (
    (value.log === null || isLogRecord(value.log)) &&
    (value.matchedBy === "request-id" || value.matchedBy === "latest") &&
    isCurrency(value.currency) &&
    isFiniteNumber(value.scanned)
  );
}

function isBalance(value: unknown): value is RelayBalance {
  return (
    isRecord(value) &&
    isFiniteNumber(value.quota) &&
    isFiniteNumber(value.usedQuota) &&
    isFiniteNumber(value.requestCount) &&
    typeof value.group === "string"
  );
}

function isBalanceResult(value: unknown): value is RelayBalanceResult {
  if (!isRecord(value)) return false;
  return (value.balance === null || isBalance(value.balance)) && isCurrency(value.currency);
}

function isAbortError(error: unknown): boolean {
  return isRecord(error) && error.name === "AbortError";
}

function failure(code: ErrorCode): RelayFetchResult<never> {
  return { ok: false, code, message: getErrorMessage(code) };
}

async function fetchRelayJson<T extends object>(
  target: RelayTarget,
  url: string,
  opts: RelayFetchOptions | undefined,
  upstreamCode: ErrorCode,
  badCode: ErrorCode,
  accepts: (value: Record<string, unknown>) => boolean,
): Promise<RelayFetchResult<T>> {
  const fetcher = opts?.fetch ?? fetch;
  try {
    const response = await fetcher(url, {
      method: "GET",
      cache: "no-store",
      headers: buildRelayHeaders(target),
      signal: opts?.signal,
    });

    if (!response.ok) {
      let parsed = parseErrorResponse(undefined);
      try {
        parsed = parseErrorResponse(await response.json());
      } catch (error) {
        if (isAbortError(error)) throw error;
        // 非 JSON 的错误响应：退回该接口的通用失败文案。
      }
      if (parsed.code !== "UNKNOWN") {
        return { ok: false, code: parsed.code, message: parsed.message };
      }
      return failure(upstreamCode);
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      if (isAbortError(error)) throw error;
      return failure(badCode);
    }
    if (!isRecord(data) || !accepts(data)) return failure(badCode);
    return { ok: true, ...data } as RelayFetchResult<T>;
  } catch (error) {
    if (isAbortError(error)) throw error;
    return failure(upstreamCode);
  }
}

export function fetchRelayLog(
  target: RelayTarget,
  requestIds: string[],
  sinceSec: number | undefined,
  opts?: RelayFetchOptions,
): Promise<RelayFetchResult<RelayLogResult>> {
  return fetchRelayJson<RelayLogResult>(
    target,
    relayLogUrl(requestIds, sinceSec),
    opts,
    "LOG_UPSTREAM_FAILED",
    "LOG_BAD_RESPONSE",
    isLogResult,
  );
}

export function fetchRelayBalance(
  target: RelayTarget,
  opts?: RelayFetchOptions,
): Promise<RelayFetchResult<RelayBalanceResult>> {
  return fetchRelayJson<RelayBalanceResult>(
    target,
    "/api/relay-balance",
    opts,
    "BALANCE_UPSTREAM_FAILED",
    "BALANCE_BAD_RESPONSE",
    isBalanceResult,
  );
}
