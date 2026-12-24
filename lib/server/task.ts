/**
 * 任务状态轮询与图片内容流式转发。
 */
import { ApiError } from "../core/errors";
import { sniffImageMime } from "../core/rules";
import { envInt } from "./env";
import { DEFAULT_MAX_RESPONSE_BYTES, HttpError } from "./http";
import type { HttpStreamResponse } from "./http";
import { resolveUpstream, upstreamUrl } from "./upstream";
import type { RouteContext } from "./upstream";

export type TaskStatus = "PENDING" | "SUCCESS" | "FAILED";

export interface ParsedTaskStatus {
  status: TaskStatus;
  failReason?: string;
}

const TASK_ID_MAX_LENGTH = 200;
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SNIFF_BYTES = 512;
const DEFAULT_GET_TIMEOUT_MS = 30_000;

function assertValidTaskId(taskId: string): void {
  if (!taskId || taskId.length > TASK_ID_MAX_LENGTH || !TASK_ID_PATTERN.test(taskId)) {
    throw new ApiError("REQ_BAD_FORMAT", "任务 ID 无效");
  }
}

/** 统一 JSON 响应：始终 UTF-8，并保留调用方附加的响应头。 */
export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const merged = new Headers(headers);
  merged.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers: merged });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** [SRV-12] 把上游状态归类为三种前端状态；缺失或未知状态是协议错误。 */
export function parseTaskStatus(raw: unknown): ParsedTaskStatus {
  let rawStatus: unknown;
  let rawReason: unknown;
  if (typeof raw === "string") {
    rawStatus = raw;
  } else if (isRecord(raw)) {
    const data = isRecord(raw.data) ? raw.data : null;
    rawStatus = data?.status ?? raw.status;
    rawReason = data?.fail_reason ?? raw.fail_reason;
  }
  if (typeof rawStatus !== "string") throw new ApiError("TASK_BAD_RESPONSE");
  let status: TaskStatus | null = null;
  switch (rawStatus.trim().toUpperCase()) {
    case "PENDING":
    case "IN_PROGRESS":
    case "PROCESSING":
    case "QUEUE":
    case "QUEUED":
      status = "PENDING";
      break;
    case "SUCCESS":
    case "COMPLETED":
      status = "SUCCESS";
      break;
    case "FAILURE":
    case "FAILED":
    case "CANCELLED":
    case "CANCELED":
    case "EXPIRED":
      status = "FAILED";
      break;
    default:
      status = null;
  }
  if (!status) throw new ApiError("TASK_BAD_RESPONSE");
  const failReason = typeof rawReason === "string" ? rawReason.trim() : "";
  return failReason ? { status, failReason } : { status };
}

function pollHttpError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof HttpError && error.code === "TIMEOUT") {
    return new ApiError("TASK_TIMEOUT", error.message);
  }
  return new ApiError(
    "GEN_UPSTREAM_NETWORK",
    error instanceof Error ? error.message : undefined,
  );
}

export async function handleTaskPoll(
  request: Request,
  taskId: string,
  ctx: RouteContext,
): Promise<Response> {
  assertValidTaskId(taskId);
  const upstream = resolveUpstream(request.headers, ctx.env);
  const url = upstreamUrl(upstream.baseURL, ["images", "tasks", taskId]);
  let response;
  try {
    response = await ctx.http.request(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${upstream.apiKey}` },
      ...(upstream.proxyUrl ? { proxyUrl: upstream.proxyUrl } : {}),
      timeoutMs: envInt(ctx.env, "HTTP_GET_TIMEOUT_MS", DEFAULT_GET_TIMEOUT_MS),
      signal: request.signal,
    });
  } catch (error) {
    throw pollHttpError(error);
  }
  if (response.status === 401) throw new ApiError("AUTH_INVALID_KEY");
  if (response.status === 403) throw new ApiError("AUTH_FORBIDDEN");
  if (response.status < 200 || response.status >= 300) {
    throw new ApiError("TASK_POLL_FAILED", `上游 ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(response.bytes));
  } catch {
    throw new ApiError("TASK_BAD_RESPONSE");
  }
  const parsed = parseTaskStatus(payload);
  return jsonResponse({
    task_id: taskId,
    status: parsed.status,
    image_url:
      parsed.status === "SUCCESS"
        ? `/api/task/${encodeURIComponent(taskId)}/content`
        : null,
    fail_reason:
      parsed.status === "FAILED" ? parsed.failReason || "未知原因" : null,
  });
}

function contentHttpError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof HttpError && error.code === "TIMEOUT") {
    return new ApiError("TASK_TIMEOUT", error.message);
  }
  return new ApiError(
    "TASK_DOWNLOAD_FAILED",
    error instanceof Error ? error.message : undefined,
  );
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * 流式转发上游图片：不在内存中缓存整图，先嗅探前 512B 决定 Content-Type。
 * 超过 TASK_CONTENT_MAX_BYTES 或下游取消时中止上游。
 */
export async function handleTaskContent(
  request: Request,
  taskId: string,
  ctx: RouteContext,
): Promise<Response> {
  assertValidTaskId(taskId);
  const upstream = resolveUpstream(request.headers, ctx.env);
  let index = "0";
  try {
    const wanted = new URL(request.url).searchParams.get("index");
    if (wanted && wanted.trim()) index = wanted.trim();
  } catch {
    index = "0";
  }
  const contentUrl = upstreamUrl(
    upstream.baseURL,
    ["images", "tasks", taskId, "content"],
    { index },
  );
  const timeoutMs = envInt(ctx.env, "HTTP_GET_TIMEOUT_MS", DEFAULT_GET_TIMEOUT_MS);
  const maxBytes = envInt(ctx.env, "TASK_CONTENT_MAX_BYTES", DEFAULT_MAX_RESPONSE_BYTES);
  const requestAbort = new AbortController();
  const onRequestAbort = () => requestAbort.abort(request.signal.reason);
  if (request.signal.aborted) requestAbort.abort(request.signal.reason);
  else request.signal.addEventListener("abort", onRequestAbort, { once: true });
  const cleanup = () => request.signal.removeEventListener("abort", onRequestAbort);

  let upstreamResponse: HttpStreamResponse;
  try {
    upstreamResponse = await ctx.http.stream(contentUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${upstream.apiKey}` },
      ...(upstream.proxyUrl ? { proxyUrl: upstream.proxyUrl } : {}),
      timeoutMs,
      signal: requestAbort.signal,
    });
  } catch (error) {
    cleanup();
    throw contentHttpError(error);
  }

  if (upstreamResponse.status < 200 || upstreamResponse.status >= 300) {
    try {
      await upstreamResponse.body.cancel();
    } catch {
      /* 忽略关闭错误响应流失败 */
    }
    cleanup();
    if (upstreamResponse.status === 401) throw new ApiError("AUTH_INVALID_KEY");
    if (upstreamResponse.status === 403) throw new ApiError("AUTH_FORBIDDEN");
    throw new ApiError("TASK_DOWNLOAD_FAILED", `上游 ${upstreamResponse.status}`);
  }

  const reader = upstreamResponse.body.getReader();
  const sniffBuffer = new Uint8Array(SNIFF_BYTES);
  let sniffLength = 0;
  let leftover: Uint8Array | null = null;
  let total = 0;
  let finished = false;
  try {
    while (sniffLength < SNIFF_BYTES) {
      const next = await reader.read();
      if (next.done) {
        finished = true;
        break;
      }
      if (!next.value || next.value.byteLength === 0) continue;
      const chunk = next.value;
      total += chunk.byteLength;
      if (total > maxBytes) {
        throw new ApiError("TASK_DOWNLOAD_FAILED", `图片超过 ${maxBytes} 字节上限`);
      }
      // 只为嗅探复制前 512B；大块的其余字节保留视图，后续原样转发，避免大块复制。
      const take = Math.min(SNIFF_BYTES - sniffLength, chunk.byteLength);
      sniffBuffer.set(chunk.subarray(0, take), sniffLength);
      sniffLength += take;
      if (take < chunk.byteLength) leftover = chunk.subarray(take);
    }
  } catch (error) {
    cleanup();
    requestAbort.abort(error);
    try {
      await reader.cancel(error);
    } catch {
      /* 忽略取消上游流失败 */
    }
    throw contentHttpError(error);
  }

  const sniffed = sniffImageMime(
    sniffBuffer.subarray(0, sniffLength),
    headerValue(upstreamResponse.headers, "content-type"),
  );
  if (!sniffed) {
    cleanup();
    requestAbort.abort();
    try {
      await reader.cancel();
    } catch {
      /* 忽略取消上游流失败 */
    }
    throw new ApiError("TASK_DOWNLOAD_FAILED", "上游返回的内容不是有效图片");
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (sniffLength > 0) controller.enqueue(sniffBuffer.subarray(0, sniffLength));
      if (finished) {
        cleanup();
        controller.close();
      }
    },
    async pull(controller) {
      try {
        if (leftover) {
          const chunk = leftover;
          leftover = null;
          controller.enqueue(chunk);
          return;
        }
        const next = await reader.read();
        if (next.done) {
          cleanup();
          controller.close();
          return;
        }
        if (!next.value || next.value.byteLength === 0) return;
        total += next.value.byteLength;
        if (total > maxBytes) {
          const limitError = new ApiError(
            "TASK_DOWNLOAD_FAILED",
            `图片超过 ${maxBytes} 字节上限`,
          );
          cleanup();
          requestAbort.abort(limitError);
          void reader.cancel(limitError).catch(() => {});
          controller.error(limitError);
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        cleanup();
        controller.error(contentHttpError(error));
      }
    },
    async cancel(reason) {
      cleanup();
      requestAbort.abort(reason);
      try {
        await reader.cancel(reason);
      } catch {
        /* 忽略取消上游流失败 */
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": sniffed,
      "x-content-type-options": "nosniff",
      "cache-control": "private",
    },
  });
}
