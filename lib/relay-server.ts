/**
 * 中转站（NewAPI 系）管理接口的服务端公用件
 *
 * `/api/relay-log`（使用日志）与 `/api/relay-balance`（余额）都要做同样三件事：
 * 把 baseURL 折回站点根、读公开的 /api/status 拿货币口径、按项目契约回错误体。
 * 放在一处，免得两个路由各抄一份、改一处忘一处。
 *
 * 仅供 Route Handler 使用（import http-client 与 next/server）。
 */

import { NextResponse } from "next/server";
import { httpRequest } from "@/lib/http-client";
import { errorResponse, type ErrorCode } from "@/lib/error-messages";
import { proxyUrlError, upstreamUrlError } from "@/lib/url-guard";
import {
  DEFAULT_RELAY_CURRENCY,
  normalizeRelayCurrency,
  type RelayCurrency,
} from "@/lib/relay-log";

/**
 * baseURL 可能是 https://host/v1：管理接口（/api/status、/api/log/self、
 * /api/user/self）都挂在站点根上，所以要把结尾的 /v1 剥掉。
 *
 * 只剥结尾的 /v1（都是字面量），不会猜前缀：像 https://host/openai/v1 这种
 * 部署在子路径下的站点，管理接口本来就挂在同一子路径下，剥多了反而 404。
 */
export function relayRootOf(baseURL: string): string {
  return baseURL.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

/** 按项目契约回错误体（{ error: { code, message, details } }），状态码由错误码表给 */
export function relayJsonError(
  code: Parameters<typeof errorResponse>[0],
  details?: string
): NextResponse {
  const { body, status } = errorResponse(code, details);
  return NextResponse.json({ error: body }, { status });
}

/** 已折好的中转站目标：根地址 + 可选代理 */
export interface RelayTarget {
  root: string;
  proxyUrl: string;
}

/**
 * 把客户端透传的头折成「要打的中转站根地址」。
 *
 * 校验顺序与既有路由一致：先缺令牌（400），再过 SSRF 基线（400）。
 * 返回 response 表示已经可以提前返回；返回 target 才是继续往下查。
 */
export function resolveRelayTarget(input: {
  baseUrl: string;
  accessToken: string;
  proxyUrl: string;
  /** 该路由缺令牌时用的错误码（LOG_MISSING_TOKEN / BALANCE_MISSING_TOKEN） */
  missingTokenCode: ErrorCode;
}): { target: RelayTarget } | { response: NextResponse } {
  if (!input.accessToken) {
    return { response: relayJsonError(input.missingTokenCode) };
  }
  const urlError =
    upstreamUrlError(input.baseUrl) ?? (input.proxyUrl ? proxyUrlError(input.proxyUrl) : null);
  if (urlError) {
    return { response: relayJsonError("REQ_INVALID_UPSTREAM_URL", urlError) };
  }
  return { target: { root: relayRootOf(input.baseUrl), proxyUrl: input.proxyUrl } };
}

export interface RelayUpstreamCodes {
  /** 上游 403：令牌有效，但面板没给这项权限 */
  forbidden: ErrorCode;
  /** 上游 401：令牌无效 / 过期 */
  unauthorized: ErrorCode;
  /** 其它非 2xx */
  failed: ErrorCode;
  /** 日志前缀，如 "relay-log"（只用于 console 定位） */
  label: string;
}

/**
 * 用系统访问令牌打一次中转站管理接口。
 * 401 / 403 / 网络 / 非 2xx 都在这里翻成项目契约的错误体，路由只管业务字段。
 */
export async function relayUpstreamGet(
  url: string,
  options: { accessToken: string; proxyUrl: string },
  codes: RelayUpstreamCodes
): Promise<{ ok: true; body: string } | { ok: false; response: NextResponse }> {
  let res;
  try {
    res = await httpRequest(url, {
      headers: { Authorization: `Bearer ${options.accessToken}` },
      proxyUrl: options.proxyUrl || undefined,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "网络请求失败";
    console.error(`[${codes.label}] 请求中转站接口失败:`, msg, err);
    return { ok: false, response: relayJsonError("GEN_UPSTREAM_NETWORK", msg) };
  }

  if (res.status === 401) {
    return { ok: false, response: relayJsonError(codes.unauthorized, "上游返回 401") };
  }
  if (res.status === 403) {
    // 新版面板的访问令牌是按权限勾选的：令牌本身有效，没勾这项权限也是 403，
    // 所以「权限不足」必须有独立的错误码与文案，不能和「令牌错了」混为一谈
    return { ok: false, response: relayJsonError(codes.forbidden, "上游返回 403") };
  }
  if (res.status < 200 || res.status >= 300) {
    console.error(`[${codes.label}] 中转站返回错误:`, res.status, res.body.slice(0, 200));
    return { ok: false, response: relayJsonError(codes.failed, `中转站返回 ${res.status}`) };
  }
  return { ok: true, body: res.body };
}

/**
 * 解析中转站的 JSON 响应。
 * NewAPI 正常回 `{ success: true, data: ... }`，拒绝时回 `{ success: false, message }`。
 */
export function relayParseJson(
  body: string,
  options: { badCode: ErrorCode; failedCode: ErrorCode; label: string }
): { ok: true; payload: unknown } | { ok: false; response: NextResponse } {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    console.error(`[${options.label}] 响应不是 JSON:`, body.slice(0, 200));
    return { ok: false, response: relayJsonError(options.badCode) };
  }
  const envelope = payload as { success?: boolean; message?: string };
  if (envelope.success === false) {
    return {
      ok: false,
      response: relayJsonError(
        options.failedCode,
        (envelope.message ?? "").slice(0, 120) || undefined
      ),
    };
  }
  return { ok: true, payload };
}

/**
 * 中转站 /api/status 是公开接口：读不到时退回默认换算，但会打上 approximate 标记，
 * 让界面把金额显示成「≈¥0.01」——各站的 quota_per_unit 并不相同，静默套默认值
 * 等于给用户一个看起来精确、实际可能差几倍的数。
 */
export async function readRelayCurrency(
  root: string,
  proxyUrl: string
): Promise<RelayCurrency> {
  const fallback: RelayCurrency = { ...DEFAULT_RELAY_CURRENCY, approximate: true };
  try {
    const res = await httpRequest(`${root}/api/status`, { proxyUrl: proxyUrl || undefined });
    if (res.status < 200 || res.status >= 300) return fallback;
    return normalizeRelayCurrency(JSON.parse(res.body));
  } catch {
    return fallback;
  }
}
