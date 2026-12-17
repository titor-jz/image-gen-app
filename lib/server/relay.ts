/**
 * 中转站日志与余额 Route Handler 实现（无状态，凭据仅从请求头透传）。
 * 外层 handleApi（Task 14）负责把 ApiError 转成统一错误信封。
 */
import { relayRootOf } from "@/lib/core/banana";
import { ApiError } from "@/lib/core/errors";
import {
  DEFAULT_RELAY_CURRENCY,
  extractRelayLogItems,
  normalizeRelayCurrency,
  normalizeRelayLogItem,
  normalizeRelayUser,
  pickRelayLog,
  type RelayBalanceResult,
  type RelayCurrency,
  type RelayLogRecord,
  type RelayLogResult,
} from "@/lib/core/relay";
import type { Env } from "@/lib/server/env";
import { envInt } from "@/lib/server/env";
import { proxyUrlError, upstreamUrlError } from "@/lib/server/guard";
import type { HttpClient } from "@/lib/server/http";
import { timeoutBudget, type RouteContext } from "@/lib/server/upstream";

const RELAY_TIMEOUT_MS = 30_000;

export interface RelayTarget {
  root: string;
  accessToken: string;
  proxyUrl: string;
}

/**
 * 校验顺序保持：先缺令牌（400），再过 SSRF 基线（400），最后折回站点根。
 * env 是可选第三个参数，方便路由传 ctx.env；直接调用时默认读 process.env。
 */
export function resolveRelayTarget(
  input: { baseUrl?: string; accessToken?: string; proxyUrl?: string },
  missingTokenCode: "LOG_MISSING_TOKEN" | "BALANCE_MISSING_TOKEN",
  env?: Env
): RelayTarget {
  const accessToken = (input.accessToken ?? "").trim();
  if (!accessToken) throw new ApiError(missingTokenCode);
  const baseUrl = (input.baseUrl ?? "").trim();
  const proxyUrl = (input.proxyUrl ?? "").trim();
  const envToUse =
    env ?? (typeof process !== "undefined" ? (process.env as Env) : ({} as Env));
  const urlError =
    upstreamUrlError(baseUrl, envToUse) ?? (proxyUrl ? proxyUrlError(proxyUrl, envToUse) : null);
  if (urlError) throw new ApiError("REQ_INVALID_UPSTREAM_URL", urlError);
  return { root: relayRootOf(baseUrl), accessToken, proxyUrl };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timeoutForRequest(ctx: RouteContext, startedAt: number): number {
  return timeoutBudget(
    ctx.env,
    "standard",
    envInt(ctx.env, "RELAY_TIMEOUT_MS", RELAY_TIMEOUT_MS),
    startedAt,
    ctx.now()
  );
}

/**
 * /api/status 是公开接口：任何失败路径（网络、非 2xx、坏 JSON、200 空体、
 * success:false）都返回带 approximate:true 的默认口径，绝不抛出。
 */
export async function readRelayCurrency(
  root: string,
  ctx: RouteContext,
  proxyUrl: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<RelayCurrency> {
  const fallback: RelayCurrency = { ...DEFAULT_RELAY_CURRENCY, approximate: true };
  try {
    const res = await ctx.http.request(`${root}/api/status`, {
      method: "GET",
      proxyUrl: proxyUrl || undefined,
      timeoutMs,
      signal,
    });
    if (res.status < 200 || res.status >= 300) return fallback;
    const text = new TextDecoder().decode(res.bytes).trim();
    if (!text) return fallback;
    const payload: unknown = JSON.parse(text);
    if (!payload || typeof payload !== "object") return fallback;
    if ((payload as { success?: unknown }).success === false) return fallback;
    return normalizeRelayCurrency(payload);
  } catch {
    return fallback;
  }
}

async function readJsonOrFail(
  res: Awaited<ReturnType<HttpClient["request"]>>,
  badCode: "LOG_BAD_RESPONSE" | "BALANCE_BAD_RESPONSE"
): Promise<unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(res.bytes)) as unknown;
  } catch {
    throw new ApiError(badCode);
  }
}

export async function handleRelayLog(request: Request, ctx: RouteContext): Promise<Response> {
  const startedAt = ctx.now();
  const target = resolveRelayTarget(
    {
      baseUrl: request.headers.get("x-base-url") ?? "",
      accessToken: request.headers.get("x-access-token") ?? "",
      proxyUrl: request.headers.get("x-proxy-url") ?? "",
    },
    "LOG_MISSING_TOKEN",
    ctx.env
  );

  const timeoutMs = timeoutForRequest(ctx, startedAt);
  const nowSec = Math.floor(ctx.now() / 1000);
  const search = new URL(request.url).searchParams;
  const requestIds = (search.get("requestIds") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const sinceRaw = Number(search.get("since"));
  const startSec = (Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : nowSec - 3600) - 300;
  const endSec = nowSec + 120;
  const query = new URLSearchParams({
    p: "0",
    page_size: "100",
    type: "0",
    start_timestamp: String(startSec),
    end_timestamp: String(endSec),
  });
  const logUrl = `${target.root}/api/log/self?${query.toString()}`;

  const fetchLog = async (): Promise<unknown> => {
    let res;
    try {
      res = await ctx.http.request(logUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${target.accessToken}` },
        proxyUrl: target.proxyUrl || undefined,
        timeoutMs,
        signal: request.signal,
      });
    } catch (error) {
      throw new ApiError("LOG_UPSTREAM_FAILED", errorMessage(error));
    }
    if (res.status === 401) throw new ApiError("LOG_UPSTREAM_FAILED", "上游返回 401");
    if (res.status === 403) throw new ApiError("LOG_FORBIDDEN", "上游返回 403");
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError("LOG_UPSTREAM_FAILED", `中转站返回 ${res.status}`);
    }
    const payload = await readJsonOrFail(res, "LOG_BAD_RESPONSE");
    const envelope = payload as { success?: unknown; message?: unknown } | null;
    if (envelope && envelope.success === false) {
      const message = typeof envelope.message === "string" ? envelope.message.slice(0, 120) : "";
      throw new ApiError("LOG_UPSTREAM_FAILED", message || undefined);
    }
    return payload;
  };

  const [logOutcome, currency] = await Promise.all([
    fetchLog().then(
      (payload) => ({ ok: true as const, payload }),
      (error: unknown) => ({ ok: false as const, error })
    ),
    readRelayCurrency(target.root, ctx, target.proxyUrl, timeoutMs, request.signal),
  ]);

  if (!logOutcome.ok) throw logOutcome.error;
  const items = extractRelayLogItems(logOutcome.payload)
    .map((item) => normalizeRelayLogItem(item))
    .filter((item): item is RelayLogRecord => item !== null);
  const picked = pickRelayLog(items, requestIds);
  const result: RelayLogResult = {
    log: picked.log,
    currency,
    matchedBy: picked.matchedBy,
    scanned: items.length,
  };
  return Response.json(result, { headers: { "cache-control": "no-store" } });
}

export async function handleRelayBalance(request: Request, ctx: RouteContext): Promise<Response> {
  const startedAt = ctx.now();
  const target = resolveRelayTarget(
    {
      baseUrl: request.headers.get("x-base-url") ?? "",
      accessToken: request.headers.get("x-access-token") ?? "",
      proxyUrl: request.headers.get("x-proxy-url") ?? "",
    },
    "BALANCE_MISSING_TOKEN",
    ctx.env
  );

  const timeoutMs = timeoutForRequest(ctx, startedAt);

  const fetchUser = async (): Promise<unknown> => {
    let res;
    try {
      res = await ctx.http.request(`${target.root}/api/user/self`, {
        method: "GET",
        headers: { Authorization: `Bearer ${target.accessToken}` },
        proxyUrl: target.proxyUrl || undefined,
        timeoutMs,
        signal: request.signal,
      });
    } catch (error) {
      throw new ApiError("BALANCE_UPSTREAM_FAILED", errorMessage(error));
    }
    if (res.status === 401) throw new ApiError("BALANCE_UPSTREAM_FAILED", "上游返回 401");
    if (res.status === 403) throw new ApiError("BALANCE_FORBIDDEN", "上游返回 403");
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError("BALANCE_UPSTREAM_FAILED", `中转站返回 ${res.status}`);
    }
    const payload = await readJsonOrFail(res, "BALANCE_BAD_RESPONSE");
    const envelope = payload as { success?: unknown; message?: unknown } | null;
    if (envelope && envelope.success === false) {
      const message = typeof envelope.message === "string" ? envelope.message.slice(0, 120) : "";
      throw new ApiError("BALANCE_UPSTREAM_FAILED", message || undefined);
    }
    return payload;
  };

  const [userOutcome, currency] = await Promise.all([
    fetchUser().then(
      (payload) => ({ ok: true as const, payload }),
      (error: unknown) => ({ ok: false as const, error })
    ),
    readRelayCurrency(target.root, ctx, target.proxyUrl, timeoutMs, request.signal),
  ]);

  if (!userOutcome.ok) throw userOutcome.error;
  const result: RelayBalanceResult = { balance: normalizeRelayUser(userOutcome.payload), currency };
  return Response.json(result, { headers: { "cache-control": "no-store" } });
}
