/**
 * 模型列表（生图 / 文本对话）与 API Key 验证。
 * 所有失败都以 ApiError 抛出，由路由层统一封装；不再静默回退到内置列表。
 */
import { ApiError } from "../core/errors";
import { SIZES } from "../core/rules";
import { envInt } from "./env";
import { jsonResponse } from "./task";
import { resolveUpstream, upstreamUrl } from "./upstream";
import type { RouteContext } from "./upstream";

export { jsonResponse };

const DEFAULT_GET_TIMEOUT_MS = 30_000;

export interface ModelEntry {
  id: string;
  endpointTypes: string[];
}

const IMAGE_MODEL_KEYWORDS = [
  "image",
  "dall",
  "gpt-image",
  "midjourney",
  "stable-diffusion",
  "sd-",
  "flux",
  "nano-banana",
  "banana",
  "imagen",
];

const NON_CHAT_HINTS = [
  "image",
  "dall",
  "dalle",
  "banana",
  "flux",
  "midjourney",
  "stable-diffusion",
  "sd-",
  "embed",
  "rerank",
  "moderation",
  "whisper",
  "tts",
  "audio",
  "speech",
  "sora",
  "video",
  "veo",
  "kling",
  "seedance",
  "seedream",
  "imagen",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelIdFrom(entry: unknown): string | null {
  if (typeof entry === "string") {
    const id = entry.trim().replace(/^models\//, "");
    return id || null;
  }
  if (!isRecord(entry)) return null;
  const raw = typeof entry.id === "string" ? entry.id : entry.name;
  if (typeof raw !== "string") return null;
  const id = raw.trim().replace(/^models\//, "");
  return id || null;
}

/** 兼容上游的三种列表形态：数组、{data}、{models}。 */
export function parseModelEntries(payload: unknown): ModelEntry[] | null {
  let list: unknown;
  if (Array.isArray(payload)) list = payload;
  else if (isRecord(payload)) {
    if (Array.isArray(payload.data)) list = payload.data;
    else if (Array.isArray(payload.models)) list = payload.models;
    else return null;
  } else return null;

  const entries: ModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of list as unknown[]) {
    const id = modelIdFrom(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let endpointTypes: string[] = [];
    if (isRecord(item) && Array.isArray(item.supported_endpoint_types)) {
      endpointTypes = item.supported_endpoint_types.filter(
        (type): type is string => typeof type === "string",
      );
    }
    entries.push({ id, endpointTypes });
  }
  return entries;
}

/** 文本对话模型：排除生图 / 音视频 / 向量等非对话模型。 */
export function isChatModel(id: string): boolean {
  const lower = id.toLowerCase();
  return Boolean(lower) && !NON_CHAT_HINTS.some((hint) => lower.includes(hint));
}

function isImageModel(entry: ModelEntry): boolean {
  const lower = entry.id.toLowerCase();
  return (
    entry.endpointTypes.some((type) => type.toLowerCase().includes("image")) ||
    IMAGE_MODEL_KEYWORDS.some((keyword) => lower.includes(keyword))
  );
}

function upstreamHttpError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(
    "GEN_UPSTREAM_NETWORK",
    error instanceof Error ? error.message : undefined,
  );
}

function extractUpstreamErrorMessage(bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return "未知错误";
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const error = parsed.error;
      if (typeof error === "string" && error.trim()) return error.trim();
      if (isRecord(error) && typeof error.message === "string" && error.message.trim()) {
        return error.message.trim();
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return parsed.message.trim();
      }
    }
  } catch {
    /* 非 JSON 错误体直接使用原文 */
  }
  return text;
}

export async function handleModels(request: Request, ctx: RouteContext): Promise<Response> {
  const wantChat = new URL(request.url).searchParams.get("type") === "chat";
  const upstream = resolveUpstream(request.headers, ctx.env);
  const url = upstreamUrl(upstream.baseURL, ["models"]);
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
    throw upstreamHttpError(error);
  }
  if (response.status === 401) throw new ApiError("AUTH_INVALID_KEY");
  if (response.status === 403) throw new ApiError("AUTH_FORBIDDEN");
  if (response.status < 200 || response.status >= 300) {
    throw new ApiError("GEN_UPSTREAM_FAILED", `上游 ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(response.bytes));
  } catch {
    throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
  }
  const entries = parseModelEntries(payload);
  if (!entries) throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");

  if (wantChat) {
    return jsonResponse({
      models: entries
        .filter((entry) => isChatModel(entry.id))
        .map((entry) => ({ id: entry.id, name: entry.id })),
      source: "upstream",
    });
  }
  const supportedSizes = SIZES.map((size) => size.value);
  return jsonResponse({
    models: entries
      .filter(isImageModel)
      .map((entry) => ({
        id: entry.id,
        name: entry.id,
        supportedSizes: [...supportedSizes],
      })),
    source: "upstream",
  });
}

export async function handleTestKey(request: Request, ctx: RouteContext): Promise<Response> {
  const suppliedKey = request.headers.get("x-api-key")?.trim() ?? "";
  if (!suppliedKey) throw new ApiError("AUTH_MISSING_KEY");
  // 验证只使用调用方显式提供的 Key：绝不因缺省而回落到服务端环境变量。
  const clientHeaders = new Headers(request.headers);
  clientHeaders.set("x-api-key", suppliedKey);
  const upstream = resolveUpstream(clientHeaders, ctx.env);
  const url = upstreamUrl(upstream.baseURL, ["models"]);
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
    throw upstreamHttpError(error);
  }
  if (response.status === 401) throw new ApiError("AUTH_INVALID_KEY");
  if (response.status === 403) throw new ApiError("AUTH_FORBIDDEN");
  if (response.status < 200 || response.status >= 300) {
    const detail = extractUpstreamErrorMessage(response.bytes);
    throw new ApiError("GEN_UPSTREAM_FAILED", `${response.status} ${detail}`);
  }
  try {
    JSON.parse(new TextDecoder().decode(response.bytes));
  } catch {
    throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "verify");
  }
  return jsonResponse({ ok: true, message: "API Key 验证通过" });
}
