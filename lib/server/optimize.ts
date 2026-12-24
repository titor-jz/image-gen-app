/**
 * /api/optimize 的 Route Handler 实现（无状态；靠 ctx.http 统一 SSRF 与超时）。
 * 业务错误抛 ApiError，由 handleApi（Task 14）转统一错误信封。
 */
import { ApiError } from "@/lib/core/errors";
import {
  FALLBACK_CHAT_MODELS,
  MAX_INPUT_CHARS,
  buildOptimizeMessages,
  normalizeOptimizeSize,
  pickChatModel,
  sanitizeOptimizedPrompt,
  shouldRetryConnectError,
  shouldRetryModelStatus,
} from "@/lib/core/optimize";
import { parseOptimizeBody } from "@/lib/core/schema";
import { envInt, platformCapMs } from "@/lib/server/env";
import type { HttpResponse } from "@/lib/server/http";
import {
  readJsonLimited,
  resolveUpstream,
  upstreamUrl,
  type RouteContext,
  type UpstreamConfig,
} from "@/lib/server/upstream";

const DEFAULT_OPT_TIMEOUT_MS = 45_000;
const DEFAULT_TOTAL_BUDGET_MS = 50_000;
const MODELS_PROBE_TIMEOUT_MS = 8_000;
const MIN_REMAINING_MS = 3_000;

type FailureKind = "no-model" | "bad-response" | "upstream";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extractErrorCode(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof record.code === "string" && record.code) {
      if (!["NETWORK", "TIMEOUT", "ABORTED", "TOO_LARGE"].includes(record.code)) {
        return record.code;
      }
    }
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) {
        const nestedCode = extractErrorCode(nested);
        if (nestedCode) return nestedCode;
      }
    }
    current = record.cause;
  }
  return "";
}

function isTimeoutFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; name?: unknown };
  if (record.code === "TIMEOUT") return true;
  if (record.code === "ABORTED") return false;
  return record.name === "TimeoutError";
}

function parseModelIds(payload: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(payload)) {
    list = payload;
  } else if (payload && typeof payload === "object") {
    const root = payload as Record<string, unknown>;
    if (Array.isArray(root.data)) list = root.data;
    else if (Array.isArray(root.models)) list = root.models;
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    let id = "";
    if (typeof entry === "string") id = entry;
    else if (entry && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      id = typeof record.id === "string" ? record.id : typeof record.name === "string" ? record.name : "";
    }
    const normalized = id.trim().replace(/^models\//i, "").trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    ids.push(normalized);
  }
  return ids;
}

async function listModelIds(
  upstream: UpstreamConfig,
  ctx: RouteContext,
  request: Request,
  deadline: number
): Promise<string[]> {
  const remaining = deadline - ctx.now();
  if (remaining <= 0) return [];
  try {
    const res = await ctx.http.request(upstreamUrl(upstream.baseURL, ["models"]), {
      method: "GET",
      headers: { Authorization: `Bearer ${upstream.apiKey}` },
      proxyUrl: upstream.proxyUrl || undefined,
      timeoutMs: Math.min(MODELS_PROBE_TIMEOUT_MS, remaining),
      signal: request.signal,
    });
    if (res.status < 200 || res.status >= 300) return [];
    return parseModelIds(JSON.parse(new TextDecoder().decode(res.bytes)) as unknown);
  } catch (error) {
    if (request.signal.aborted) throw error;
    return [];
  }
}

function extractOptimizedContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const root = payload as Record<string, unknown>;
  const choices = root.choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const choice = choices[0];
  if (!choice || typeof choice !== "object") return "";
  const choiceRecord = choice as Record<string, unknown>;
  const messageValue = choiceRecord.message;
  const message =
    messageValue && typeof messageValue === "object"
      ? (messageValue as Record<string, unknown>)
      : choiceRecord;
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const record = part as Record<string, unknown>;
          return typeof record.text === "string" ? record.text : "";
        }
        return "";
      })
      .join("");
  }
  if (typeof message.text === "string") return message.text;
  if (typeof choiceRecord.text === "string") return choiceRecord.text;
  return "";
}

function upstreamErrorDetail(res: HttpResponse): string {
  let detail = `上游返回 ${res.status}`;
  try {
    const payload = JSON.parse(new TextDecoder().decode(res.bytes)) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const errorMessage =
      typeof payload.error === "string"
        ? payload.error
        : payload.error && typeof payload.error === "object"
          ? payload.error.message
          : undefined;
    const message =
      typeof errorMessage === "string" && errorMessage.trim()
        ? errorMessage.trim()
        : typeof payload.message === "string" && payload.message.trim()
          ? payload.message.trim()
          : "";
    if (message) detail = `${res.status} ${message}`;
  } catch {
    // 非 JSON 错误体：保留状态码摘要
  }
  return detail.slice(0, 200);
}

export async function handleOptimize(request: Request, ctx: RouteContext): Promise<Response> {
  const upstream = resolveUpstream(request.headers, ctx.env);
  const bodyLimitBytes = envInt(ctx.env, "OPT_MAX_BODY_MB", 1) * 1024 * 1024;
  const parsed = await readJsonLimited(request, bodyLimitBytes);
  const input = parseOptimizeBody(parsed);

  const startedAt = ctx.now();
  const budgetEnv = envInt(ctx.env, "OPT_TOTAL_BUDGET_MS", DEFAULT_TOTAL_BUDGET_MS);
  const cap = platformCapMs(ctx.env, "optimize");
  const totalBudget = cap === null ? budgetEnv : Math.min(budgetEnv, cap);
  const deadline = startedAt + totalBudget;

  const messages = buildOptimizeMessages(input.prompt, {
    size: normalizeOptimizeSize(input.size),
    hasReference: input.hasReference === true,
    avoid: input.avoid ? input.avoid.slice(0, MAX_INPUT_CHARS) : undefined,
  });

  const requested = (input.model ?? "").trim() || (ctx.env.OPT_MODEL ?? "").trim();
  let candidates: string[];
  if (requested) {
    candidates = [requested];
  } else {
    const ids = await listModelIds(upstream, ctx, request, deadline);
    candidates = [];
    const picked = pickChatModel(ids);
    if (picked) candidates.push(picked);
    for (const fallback of FALLBACK_CHAT_MODELS) {
      if (!candidates.includes(fallback)) candidates.push(fallback);
    }
  }

  let lastFailure: { kind: FailureKind; message: string } | null = null;

  for (const model of candidates) {
    if (deadline - ctx.now() < MIN_REMAINING_MS) {
      lastFailure ??= { kind: "upstream", message: "请求总时长超出预算" };
      break;
    }

    let result: HttpResponse | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remaining = deadline - ctx.now();
      if (remaining < MIN_REMAINING_MS) break;
      const timeoutMs = Math.min(
        envInt(ctx.env, "OPT_TIMEOUT_MS", DEFAULT_OPT_TIMEOUT_MS),
        remaining
      );
      try {
        result = await ctx.http.request(upstreamUrl(upstream.baseURL, ["chat", "completions"]), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${upstream.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model, messages }),
          proxyUrl: upstream.proxyUrl || undefined,
          timeoutMs,
          signal: request.signal,
        });
        break;
      } catch (error) {
        if (request.signal.aborted) throw error;
        const code = extractErrorCode(error);
        const message = messageOf(error);
        if (shouldRetryConnectError({ code, message }) && attempt === 0) continue;
        if (isTimeoutFailure(error)) {
          lastFailure = { kind: "upstream", message: `${model} 请求超时` };
          break;
        }
        throw new ApiError(
          "OPT_UPSTREAM_FAILED",
          (code ? `${message} (${code})` : message).slice(0, 200)
        );
      }
    }
    if (!result) continue;

    if (result.status === 401) throw new ApiError("AUTH_INVALID_KEY");
    if (result.status === 403) throw new ApiError("AUTH_FORBIDDEN");

    if (result.status < 200 || result.status >= 300) {
      const detail = upstreamErrorDetail(result);
      if (shouldRetryModelStatus(result.status)) {
        lastFailure = { kind: "no-model", message: detail };
        continue;
      }
      lastFailure = { kind: "upstream", message: detail };
      break;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(result.bytes)) as unknown;
    } catch {
      lastFailure = { kind: "bad-response", message: `${model} 响应非 JSON` };
      continue;
    }

    const optimized = sanitizeOptimizedPrompt(extractOptimizedContent(payload));
    if (!optimized) {
      lastFailure = { kind: "bad-response", message: `${model} 返回空结果` };
      continue;
    }

    return Response.json(
      { prompt: optimized, model },
      { headers: { "cache-control": "no-store" } }
    );
  }

  if (lastFailure?.kind === "no-model") {
    throw new ApiError("OPT_NO_CHAT_MODEL", lastFailure.message);
  }
  if (lastFailure?.kind === "bad-response") {
    throw new ApiError("OPT_BAD_RESPONSE", lastFailure.message);
  }
  if (lastFailure?.kind === "upstream") {
    throw new ApiError("OPT_UPSTREAM_FAILED", lastFailure.message);
  }
  throw new ApiError("OPT_NO_CHAT_MODEL");
}
