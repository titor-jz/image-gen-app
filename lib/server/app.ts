/**
 * 单一 API 入口：路径 → 方法路由 + 统一错误 envelope。
 *
 * 这里只做与 Next.js 无关的纯函数组合；app/api/[[...path]]/route.ts 负责
 * await params / request.signal / http client 等适配。所有响应都带
 * x-content-type-options: nosniff（包括 NDJSON 与图片流）。
 */
import { ApiError, ERROR_STATUS, getErrorMessage, logSummary, truncateDetail } from "../core/errors";
import type { ErrorCode } from "../core/errors";
import { parseBananaLegacy } from "../core/schema";
import { envInt } from "./env";
import { beginStandardGeneration, runBananaGeneration, streamNdjson } from "./generate";
import { HttpError } from "./http";
import type { HttpErrorCode } from "./http";
import { handleModels, handleTestKey } from "./models";
import { handleOptimize } from "./optimize";
import { handleBananaProbe } from "./probe";
import { handleRelayBalance, handleRelayLog } from "./relay";
import { handleTaskContent, handleTaskPoll, jsonResponse } from "./task";
import { readBodyLimited, readJsonLimited, readMultipartGenerate, resolveUpstream } from "./upstream";
import type { RouteContext, UpstreamConfig } from "./upstream";
import type { GenerationContext } from "./generate";

export interface ApiLogEntry {
  code: ErrorCode;
  status: number;
  method: string;
  path: string;
}

export type ApiDeps = RouteContext & {
  /** 测试或其它调用方可注入的取消信号；未提供时使用 request.signal。 */
  signal?: AbortSignal;
  /** 默认 console.error(logSummary(entry))；只会收到脱敏摘要字段，绝不包含 body/message。 */
  log?: (entry: ApiLogEntry) => void;
};

type ApiRouteKey =
  | "generate"
  | "banana-generate"
  | "banana-probe"
  | "optimize"
  | "test-key"
  | "task-poll"
  | "task-content"
  | "models"
  | "relay-log"
  | "relay-balance";

interface ApiRoute {
  key: ApiRouteKey;
  method: "GET" | "POST";
  taskId?: string;
}

function matchRoute(segments: string[]): ApiRoute | null {
  if (segments.length === 1) {
    switch (segments[0]) {
      case "generate":
        return { key: "generate", method: "POST" };
      case "optimize":
        return { key: "optimize", method: "POST" };
      case "test-key":
        return { key: "test-key", method: "POST" };
      case "models":
        return { key: "models", method: "GET" };
      case "relay-log":
        return { key: "relay-log", method: "GET" };
      case "relay-balance":
        return { key: "relay-balance", method: "GET" };
      default:
        return null;
    }
  }
  if (segments.length === 2) {
    if (segments[0] === "banana" && segments[1] === "generate") {
      return { key: "banana-generate", method: "POST" };
    }
    if (segments[0] === "banana" && segments[1] === "probe") {
      return { key: "banana-probe", method: "POST" };
    }
    if (segments[0] === "task") {
      return { key: "task-poll", method: "GET", taskId: segments[1] };
    }
  }
  if (segments.length === 3 && segments[0] === "task" && segments[2] === "content") {
    return { key: "task-content", method: "GET", taskId: segments[1] };
  }
  return null;
}

function normalizePath(path: string[] | undefined): string[] {
  return (path ?? []).filter((segment) => segment.length > 0);
}

function requestPathname(request: Request): string {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "/api";
  }
}

function addNosniff(response: Response): Response {
  response.headers.set("x-content-type-options", "nosniff");
  return response;
}

function errorResponse(error: ApiError, statusOverride?: number): Response {
  const details = error.details === undefined ? undefined : truncateDetail(error.details);
  const status = statusOverride ?? ERROR_STATUS[error.code];
  const payload = {
    error: {
      code: error.code,
      message: getErrorMessage(error.code, details),
      ...(details ? { details } : {}),
      status,
    },
  };
  return jsonResponse(payload, status);
}

function logApiError(request: Request, deps: ApiDeps, entry: ApiLogEntry): void {
  try {
    if (deps.log) deps.log(entry);
    else console.error(logSummary(entry));
  } catch {
    // 日志钩子本身出错不能覆盖真正的错误响应。
  }
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof HttpError) return error.code === "ABORTED";
  return error instanceof DOMException && error.name === "AbortError";
}

function httpErrorCode(route: ApiRouteKey | null, code: HttpErrorCode): ErrorCode {
  if (code === "TOO_LARGE") return "GEN_UPSTREAM_BAD_RESPONSE";
  if (code === "TIMEOUT") {
    switch (route) {
      case "optimize":
        return "OPT_UPSTREAM_FAILED";
      case "relay-log":
        return "LOG_UPSTREAM_FAILED";
      case "relay-balance":
        return "BALANCE_UPSTREAM_FAILED";
      case "models":
      case "test-key":
        return "GEN_UPSTREAM_NETWORK";
      default:
        return "TASK_TIMEOUT";
    }
  }
  if (code === "NETWORK") {
    switch (route) {
      case "optimize":
        return "OPT_UPSTREAM_FAILED";
      case "relay-log":
        return "LOG_UPSTREAM_FAILED";
      case "relay-balance":
        return "BALANCE_UPSTREAM_FAILED";
      case "task-content":
        return "TASK_DOWNLOAD_FAILED";
      default:
        return "GEN_UPSTREAM_NETWORK";
    }
  }
  return "UNKNOWN";
}

function asApiError(error: unknown, route: ApiRouteKey | null): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof HttpError) return new ApiError(httpErrorCode(route, error.code), error.message);
  // 未预期的异常永远不能把原始 message/details 带给客户端。
  return new ApiError("UNKNOWN");
}

function withInjectedSignal(request: Request, signal: AbortSignal | undefined): Request {
  if (!signal || signal === request.signal) return request;
  return new Request(request, { signal });
}

function generationContext(deps: ApiDeps, upstream: UpstreamConfig, signal: AbortSignal): GenerationContext {
  return { env: deps.env, http: deps.http, upstream, now: deps.now, signal };
}

/**
 * POST /api/generate —— 新 multipart 元数据布局与旧 flat 字段都走同一个
 * readMultipartGenerate。先做一次有上限的预读，确保无 content-type 的超大
 * chunked 请求也得 413（readMultipartGenerate 会先检查 media type，不能让它
 * 抢在限额前返回 400）。随后按 attempt 类型决定响应：
 * - async → JSON {task_id,status:'PENDING',request_id?}
 * - images → NDJSON result
 * - sync → NDJSON；每一条路径只尝试一次 async，404/405/skip 的回落闭包复用
 *   同一次组装的上游请求体，不再读客户端请求、不再上传参考图。
 */
async function handleGenerate(request: Request, deps: ApiDeps): Promise<Response> {
  const maxBytes = envInt(deps.env, "GEN_MAX_BODY_MB", 4) * 1024 * 1024;
  const bytes = await readBodyLimited(request, maxBytes);
  const rebuilt = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    // Uint8Array<ArrayBufferLike> is not assignable to BodyInit; slice() yields ArrayBuffer-backed bytes.
    body: bytes.slice().buffer,
    signal: request.signal,
  });
  const input = await readMultipartGenerate(rebuilt, deps.env);
  const upstream = resolveUpstream(request.headers, deps.env);
  const ctx = generationContext(deps, upstream, request.signal);
  if (input.meta.mode === "banana") {
    return streamNdjson((signal) => runBananaGeneration(input, { ...ctx, signal }), {
      requestSignal: request.signal,
    });
  }
  const attempt = await beginStandardGeneration(input, ctx);
  if (attempt.kind === "async") {
    return jsonResponse({
      task_id: attempt.taskId,
      status: "PENDING",
      ...(attempt.requestId ? { request_id: attempt.requestId } : {}),
    });
  }
  if (attempt.kind === "images") {
    return streamNdjson(
      async () => ({
        images: attempt.images,
        ...(attempt.requestId ? { requestId: attempt.requestId } : {}),
      }),
      { requestSignal: request.signal },
    );
  }
  return streamNdjson(attempt.run, { requestSignal: request.signal });
}

/** 旧 /api/banana/generate JSON 契约：parseBananaLegacy 会忽略 promptLength，并保留 raw prompt。 */
async function handleBananaLegacy(request: Request, deps: ApiDeps): Promise<Response> {
  const maxBytes = envInt(deps.env, "GEN_MAX_BODY_MB", 4) * 1024 * 1024;
  const body = await readJsonLimited(request, maxBytes);
  const input = parseBananaLegacy(body);
  const upstream = resolveUpstream(request.headers, deps.env);
  const ctx = generationContext(deps, upstream, request.signal);
  return streamNdjson((signal) => runBananaGeneration(input, { ...ctx, signal }), {
    requestSignal: request.signal,
  });
}

async function dispatch(route: ApiRoute, request: Request, deps: ApiDeps): Promise<Response> {
  switch (route.key) {
    case "generate":
      return handleGenerate(request, deps);
    case "banana-generate":
      return handleBananaLegacy(request, deps);
    case "banana-probe":
      return handleBananaProbe(request, deps);
    case "optimize":
      return handleOptimize(request, deps);
    case "test-key":
      return handleTestKey(request, deps);
    case "task-poll":
      return handleTaskPoll(request, route.taskId ?? "", deps);
    case "task-content":
      return handleTaskContent(request, route.taskId ?? "", deps);
    case "models":
      return handleModels(request, deps);
    case "relay-log":
      return handleRelayLog(request, deps);
    case "relay-balance":
      return handleRelayBalance(request, deps);
  }
}

export async function handleApi(
  request: Request,
  path: string[] | undefined,
  deps: ApiDeps,
): Promise<Response> {
  const effectiveRequest = withInjectedSignal(request, deps.signal);
  let routeKey: ApiRouteKey | null = null;
  try {
    const route = matchRoute(normalizePath(path));
    if (!route) {
      const error = new ApiError("UNKNOWN");
      const response = addNosniff(errorResponse(error, 404));
      logApiError(effectiveRequest, deps, {
        code: error.code,
        status: 404,
        method: effectiveRequest.method.toUpperCase(),
        path: requestPathname(effectiveRequest),
      });
      return response;
    }
    routeKey = route.key;
    if (effectiveRequest.method.toUpperCase() !== route.method) {
      const error = new ApiError("UNKNOWN");
      const response = addNosniff(errorResponse(error, 405));
      response.headers.set("allow", route.method);
      logApiError(effectiveRequest, deps, {
        code: error.code,
        status: 405,
        method: effectiveRequest.method.toUpperCase(),
        path: requestPathname(effectiveRequest),
      });
      return response;
    }
    const response = await dispatch(route, effectiveRequest, deps);
    return addNosniff(response);
  } catch (error) {
    if (isAbortError(error, effectiveRequest.signal)) {
      return addNosniff(new Response(null, { status: 499 }));
    }
    const apiError = asApiError(error, routeKey);
    const response = addNosniff(errorResponse(apiError));
    logApiError(effectiveRequest, deps, {
      code: apiError.code,
      status: response.status,
      method: effectiveRequest.method.toUpperCase(),
      path: requestPathname(effectiveRequest),
    });
    return response;
  }
}
