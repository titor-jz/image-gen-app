/**
 * 标准生成管线 + NDJSON 流（Task 10）。
 *
 * T14（路由）契约：
 * - 先 'const attempt = await beginStandardGeneration(input, ctx)'（只做一次轻量 async 探测，不发同步请求）。
 * - 'attempt.kind === "async"' → 返回 JSON '{task_id, status:"PENDING", request_id?}'。
 * - 'attempt.kind === "images"' → 上游 async 端点直接返回了图（少见），走 NDJSON result 帧即可。
 * - 'attempt.kind === "sync"' → 'streamNdjson(attempt.run, { requestSignal: request.signal })'，
 *   Response 立刻返回（首个心跳已入队），同一次组装的上游请求体复用，不重新读客户端请求。
 *   'run(signal)' 的 signal 会传给同步上游请求；streamNdjson 在 requestSignal abort 或
 *   reader.cancel 时 abort 它，并清理心跳 timer 与监听器。
 * - 'runStandardGeneration(input, ctx)' 是便捷封装：异步成功返回 async，否则直接 await attempt.run(ctx.signal)；
 *   plan 的测试（含 SRV-11 的 200 直出图）都按这个默认行为断言。
 */
import { bananaNativeUrl, buildBananaPayload } from "../core/banana";
import { ApiError, ERROR_MESSAGES, ERROR_STATUS } from "../core/errors";
import type { ErrorCode } from "../core/errors";
import { assembleBananaPrompt, assembleStandardPrompt } from "../core/prompts";
import {
  qualityParam,
  sniffImageMime,
  upstreamSizeFor,
  validateGenerateRules,
} from "../core/rules";
import { upstreamUrlError } from "./guard";
import { DEFAULT_MAX_RESPONSE_BYTES, HttpError, buildMultipart } from "./http";
import type { HttpClient, HttpResponse, MultipartPart } from "./http";
import type { Env } from "./env";
import { envInt } from "./env";
import type { GenerateInput } from "../core/schema";
import {
  relayRequestIdFromHeaders,
  timeoutBudget,
  upstreamUrl,
} from "./upstream";
import type { UpstreamConfig } from "./upstream";

export type { GenerateInput, GenerateMeta } from "../core/schema";

export interface GeneratedImage {
  b64_json: string;
  mime: string;
}

/** 同步结果（也是 streamNdjson result 帧的载荷、香蕉管线的返回类型）。 */
export interface ImagesOutcome {
  kind: "images";
  images: GeneratedImage[];
  requestId?: string;
}

export type StandardOutcome =
  | { kind: "async"; taskId: string; requestId?: string }
  | ImagesOutcome;

/** T14 用：async 成功 / 直接拿到图片 / 惰性同步回落。 */
export type StandardAttempt =
  | StandardOutcome
  | { kind: "sync"; run: (signal: AbortSignal) => Promise<ImagesOutcome> };

export type BananaOutcome = ImagesOutcome;

export interface GenerationContext {
  env: Env;
  http: HttpClient;
  upstream: UpstreamConfig;
  now: () => number;
  signal: AbortSignal;
}

export interface NdjsonResult {
  images: Array<{ b64_json: string; mime: string }>;
  requestId?: string;
}

export interface NdjsonOptions {
  requestSignal: AbortSignal;
  heartbeatMs?: number;
}

export interface ErrorFrame {
  type: "error";
  status: number;
  error: { code: string; message: string; details?: string; status: number };
}

interface PreparedRequest {
  body: string | Uint8Array;
  contentType: string;
}

interface ParsedImageResult {
  b64Json?: unknown;
  url?: unknown;
  mimeType?: unknown;
  contentType?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function validLabels(labels: readonly number[], imageCount: number): number[] {
  if (labels.length !== imageCount) return [];
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    if (!Number.isSafeInteger(label) || label <= 0) return [];
    if (i > 0 && label <= labels[i - 1]) return [];
  }
  return labels as number[];
}

/** 旧 lib/upstream-errors.ts 的提示（T14 删除旧文件后的本地副本，逐字一致）。 */
function upstreamErrorHint(message: string): string {
  const m = (message || "").toLowerCase();
  if (m.includes("no available compatible account")) {
    return "该模型在当前节点没有可用的上游渠道（额度用尽或未开通）";
  }
  if (m.includes("not supported model")) {
    return "当前节点不支持这个模型，请在节点的「自定义模型」里填写服务商支持的模型名";
  }
  if (m.includes("model not found") || m.includes("does not exist")) {
    return "模型名不存在，请核对模型 id";
  }
  if (m.includes("insufficient") || m.includes("quota") || m.includes("balance")) {
    return "额度不足，请检查该节点余额";
  }
  if (m.includes("invalid token") || m.includes("unauthorized") || m.includes("invalid api key")) {
    return "API Key 无效或已过期";
  }
  if (
    (m.includes("size") ||
      m.includes("resolution") ||
      m.includes("dimension") ||
      m.includes("尺寸") ||
      m.includes("分辨率")) &&
    (m.includes("invalid") ||
      m.includes("unsupported") ||
      m.includes("not supported") ||
      m.includes("must be") ||
      m.includes("exceed"))
  ) {
    return "该节点/Key 可能不支持这个画幅档位（分辨率越高越容易被限制），可把「质量」降到 2K 或 1K 再试";
  }
  return "";
}

function collapseDetail(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 300);
}

function upstreamFailureDetail(status: number, bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes).trim();
  let message = "";
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const nested = parsed.error;
        if (isRecord(nested) && typeof nested.message === "string" && nested.message.trim()) {
          message = nested.message;
        } else if (isRecord(nested) && typeof nested.detail === "string" && nested.detail.trim()) {
          message = nested.detail;
        } else if (typeof nested === "string" && nested.trim()) {
          message = nested;
        } else if (typeof parsed.message === "string" && parsed.message.trim()) {
          message = parsed.message;
        } else if (typeof parsed.detail === "string" && parsed.detail.trim()) {
          message = parsed.detail;
        }
      } else if (typeof parsed === "string" && parsed.trim()) {
        message = parsed;
      }
    } catch {
      message = text;
    }
    if (!message) message = text;
  }
  if (!message) message = "上游服务返回错误 (" + status + ")";
  const hint = upstreamErrorHint(message);
  return collapseDetail(String(status) + " " + message + (hint ? " · " + hint : ""));
}

function timeoutError(timeoutMs: number): ApiError {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return new ApiError(
    "TASK_TIMEOUT",
    "上游超过 " + seconds + "s 未返回，请重试或调大 GEN_TIMEOUT_MS",
  );
}

function rethrowUpstreamError(error: unknown, timeoutMs: number, signal: AbortSignal): never {
  if (error instanceof HttpError) {
    if (error.code === "ABORTED") throw error;
    if (error.code === "TIMEOUT") throw timeoutError(timeoutMs);
    if (error.code === "NETWORK") throw new ApiError("GEN_UPSTREAM_NETWORK");
    // TOO_LARGE 及其它 HttpError：按无效上游响应处理，不带内部细节。
    throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
  }
  if (error instanceof ApiError) throw error;
  if (signal.aborted) throw new HttpError("ABORTED");
  throw error;
}

function assertUpstreamOk(res: HttpResponse): void {
  if (res.status === 401) throw new ApiError("AUTH_INVALID_KEY");
  if (res.status === 403) throw new ApiError("AUTH_FORBIDDEN");
  if (res.status === 413) throw new ApiError("REQ_BODY_TOO_LARGE");
  if (res.status >= 200 && res.status < 300) return;
  throw new ApiError("GEN_UPSTREAM_FAILED", upstreamFailureDetail(res.status, res.bytes));
}

function parseJsonResponse(res: HttpResponse): unknown {
  const text = new TextDecoder().decode(res.bytes);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
  }
}

function extractTaskId(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const data = isRecord(payload.data) ? payload.data : null;
  const candidates: unknown[] = [data?.task_id, payload.task_id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

function firstImagePayload(payload: unknown): ParsedImageResult | null {
  let list: unknown = null;
  if (Array.isArray(payload)) list = payload;
  else if (isRecord(payload) && Array.isArray(payload.data)) list = payload.data;
  if (!Array.isArray(list) || list.length === 0) return null;
  const first: unknown = list[0];
  if (!isRecord(first)) return null;
  return {
    b64Json: first.b64_json,
    url: first.url,
    mimeType: first.mime_type,
    contentType: first.content_type,
  };
}

function upstreamImageMime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const mime = value.split(";")[0].trim().toLowerCase();
  if (mime === "image/jpg") return "image/jpeg";
  return /^image\/[a-z0-9.+-]+$/.test(mime) ? mime : null;
}

/** 只解码 base64 的头几 KB 用于 sniff（不复制大字符串、不产生长串拼接）。 */
function sniffBase64Image(b64: string): string | null {
  const head = b64.slice(0, 4096);
  const usable = head.slice(0, head.length - (head.length % 4));
  if (!usable) return null;
  try {
    const binary = atob(usable);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return sniffImageMime(bytes);
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, bytes.length);
    let chunk = "";
    for (let j = i; j < end; j++) chunk += String.fromCharCode(bytes[j]);
    chunks.push(chunk);
  }
  return btoa(chunks.join(""));
}

function prepareStandardRequest(input: GenerateInput, prompt: string): PreparedRequest {
  const meta = input.meta;
  const size = upstreamSizeFor(meta.size, meta.quality, meta.outputFormat);
  const quality = qualityParam(meta.quality);
  const isSvg = meta.outputFormat === "svg";

  if (input.images.length === 0) {
    const payload: Record<string, unknown> = {
      model: meta.model,
      prompt,
      size,
      quality,
      response_format: "url",
    };
    if (isSvg) payload.output_format = "svg";
    return { body: JSON.stringify(payload), contentType: "application/json" };
  }

  const parts: MultipartPart[] = [
    { name: "model", value: meta.model },
    { name: "prompt", value: prompt, contentType: "text/plain; charset=utf-8" },
    { name: "size", value: size },
    { name: "quality", value: quality },
    { name: "response_format", value: "url" },
  ];
  if (isSvg) parts.push({ name: "output_format", value: "svg" });
  input.images.forEach((image, index) => {
    parts.push({
      name: "image",
      filename: "image_" + (index + 1) + ".png",
      contentType: image.mime,
      data: image.bytes,
    });
  });
  const multipart = buildMultipart(parts);
  return { body: multipart.body, contentType: multipart.contentType };
}

/**
 * T14 契约：做一次 async 探测并返回决定性结果。
 * - 返回 async / images：已经完成（async 成功或 async 直接回图）。
 * - 返回 sync：路由可立刻调用 streamNdjson(attempt.run, {requestSignal})；run 复用同一请求体。
 * - 只尝试一次 async；404/405 才返回 sync，其它非 2xx 抛 ApiError。
 */
export async function beginStandardGeneration(
  input: GenerateInput,
  ctx: GenerationContext,
): Promise<StandardAttempt> {
  validateGenerateRules(input.meta, input.images.length, input.mask !== undefined);

  const startedAtMs = ctx.now();
  const labels = validLabels(input.meta.refLabels, input.images.length);
  const primaryRef =
    input.meta.primaryRef !== null && labels.includes(input.meta.primaryRef)
      ? input.meta.primaryRef
      : null;
  const prompt = assembleStandardPrompt(input.meta.prompt, {
    labels,
    primaryRef,
    format: input.meta.outputFormat,
  });
  const prepared = prepareStandardRequest(input, prompt);

  const remainingMs = (): number =>
    timeoutBudget(ctx.env, "standard", Number.POSITIVE_INFINITY, startedAtMs, ctx.now());

  const requestUpstream = async (
    url: string,
    signal: AbortSignal,
  ): Promise<HttpResponse> => {
    const timeoutMs = remainingMs();
    if (timeoutMs <= 0) throw timeoutError(timeoutMs);
    try {
      return await ctx.http.request(url, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ctx.upstream.apiKey,
          "Content-Type": prepared.contentType,
        },
        body: prepared.body,
        ...(ctx.upstream.proxyUrl ? { proxyUrl: ctx.upstream.proxyUrl } : {}),
        timeoutMs,
        signal,
      });
    } catch (error) {
      rethrowUpstreamError(error, timeoutMs, signal);
    }
  };

  const downloadImage = async (
    url: string,
    signal: AbortSignal,
  ): Promise<{ bytes: Uint8Array; headers: Record<string, string> }> => {
    const timeoutMs = remainingMs();
    if (timeoutMs <= 0) throw timeoutError(timeoutMs);
    let downloaded: HttpResponse;
    try {
      downloaded = await ctx.http.request(url, {
        method: "GET",
        headers: { accept: "image/*" },
        ...(ctx.upstream.proxyUrl ? { proxyUrl: ctx.upstream.proxyUrl } : {}),
        timeoutMs,
        signal,
      });
    } catch (error) {
      if (error instanceof HttpError && error.code === "ABORTED") throw error;
      if (signal.aborted) throw new HttpError("ABORTED");
      // 下载阶段的所有失败（含 TIMEOUT/NETWORK/TOO_LARGE）都是 TASK_DOWNLOAD_FAILED。
      throw new ApiError("TASK_DOWNLOAD_FAILED");
    }
    if (downloaded.status < 200 || downloaded.status >= 300) {
      throw new ApiError("TASK_DOWNLOAD_FAILED", "下载图片失败 (" + downloaded.status + ")");
    }
    return { bytes: downloaded.bytes, headers: downloaded.headers };
  };

  const collectImages = async (
    payload: unknown,
    response: HttpResponse,
    signal: AbortSignal,
  ): Promise<ImagesOutcome | null> => {
    const first = firstImagePayload(payload);
    if (!first) return null;
    const requestId = relayRequestIdFromHeaders(response.headers);

    if (typeof first.b64Json === "string" && first.b64Json.length > 0) {
      const mime =
        sniffBase64Image(first.b64Json) ??
        upstreamImageMime(first.mimeType) ??
        upstreamImageMime(first.contentType);
      if (!mime) throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
      return {
        kind: "images",
        images: [{ b64_json: first.b64Json, mime }],
        ...(requestId ? { requestId } : {}),
      };
    }

    if (typeof first.url === "string" && first.url.trim()) {
      const url = first.url.trim();
      if (upstreamUrlError(url, ctx.env)) {
        // 不把 guard 的原文（可能包含内部地址）放进 detail。
        throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "上游返回的图片地址不合法");
      }
      const downloaded = await downloadImage(url, signal);
      const mime = sniffImageMime(
        downloaded.bytes,
        headerValue(downloaded.headers, "content-type"),
      );
      if (!mime) throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
      return {
        kind: "images",
        images: [{ b64_json: bytesToBase64(downloaded.bytes), mime }],
        ...(requestId ? { requestId } : {}),
      };
    }

    return null;
  };

  if (input.meta.asyncMode !== "skip") {
    const asyncUrl = upstreamUrl(ctx.upstream.baseURL, [
      "images",
      "generations",
      "async",
    ]);
    const response = await requestUpstream(asyncUrl, ctx.signal);
    if (response.status !== 404 && response.status !== 405) {
      assertUpstreamOk(response);
      const payload = parseJsonResponse(response);
      const taskId = extractTaskId(payload);
      if (taskId) {
        const requestId = relayRequestIdFromHeaders(response.headers);
        return { kind: "async", taskId, ...(requestId ? { requestId } : {}) };
      }
      const images = await collectImages(payload, response, ctx.signal);
      if (images) return images;
      throw new ApiError("GEN_UPSTREAM_NO_TASK_ID");
    }
  }

  return {
    kind: "sync",
    run: async (signal: AbortSignal): Promise<ImagesOutcome> => {
      const syncUrl =
        input.images.length > 0
          ? upstreamUrl(ctx.upstream.baseURL, ["images", "edits"])
          : upstreamUrl(ctx.upstream.baseURL, ["images", "generations"]);
      const response = await requestUpstream(syncUrl, signal);
      assertUpstreamOk(response);
      const payload = parseJsonResponse(response);
      const images = await collectImages(payload, response, signal);
      if (images) return images;
      throw new ApiError("GEN_UPSTREAM_NO_TASK_ID");
    },
  };
}

/** 默认标准流程：async 探测成功后返回，404/405/skip 回落（共享同一请求体）并等待同步结果。 */
export async function runStandardGeneration(
  input: GenerateInput,
  ctx: GenerationContext,
): Promise<StandardOutcome> {
  const attempt = await beginStandardGeneration(input, ctx);
  if (attempt.kind === "sync") return await attempt.run(ctx.signal);
  return attempt;
}

/** 香蕉参考图/蒙版只接受这四种位图 MIME（请求侧不嗅探，以声明为准）。 */
const BANANA_REFERENCE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** 校验原始输入并组装 Gemini 原生请求体；Task 14 的旧 JSON 入口也复用这个纯函数。 */
export function buildBananaPayloadFor(input: GenerateInput): Record<string, unknown> {
  const { meta, images } = input;
  validateGenerateRules(meta, images.length, input.mask !== undefined);

  const refs: Array<{ mime: string; base64: string }> = [];
  for (let index = 0; index < images.length; index++) {
    const image = images[index];
    const mime = image.mime.trim().toLowerCase();
    if (!BANANA_REFERENCE_MIMES.has(mime)) {
      throw new ApiError(
        "REQ_BAD_FORMAT",
        "第 " + (index + 1) + " 张参考图格式不支持，仅支持 PNG、JPEG、WebP 或 GIF",
      );
    }
    if (image.bytes.length === 0) {
      throw new ApiError("REQ_BAD_FORMAT", "第 " + (index + 1) + " 张参考图为空文件");
    }
    refs.push({ mime, base64: bytesToBase64(image.bytes) });
  }

  let mask: { mime: string; base64: string } | undefined;
  if (input.mask !== undefined) {
    const mime = input.mask.mime.trim().toLowerCase();
    if (!BANANA_REFERENCE_MIMES.has(mime)) {
      throw new ApiError("REQ_BAD_FORMAT", "蒙版格式不支持，仅支持 PNG、JPEG、WebP 或 GIF");
    }
    if (input.mask.bytes.length === 0) {
      throw new ApiError("REQ_BAD_FORMAT", "蒙版为空文件");
    }
    mask = { mime, base64: bytesToBase64(input.mask.bytes) };
  }

  const labels = validLabels(meta.refLabels, images.length);
  const svgLayer = Boolean(meta.banana?.svgLayer);
  const transparent = Boolean(meta.banana?.transparent) && !svgLayer;
  const prompt = assembleBananaPrompt(meta.prompt, {
    labels,
    hasMask: input.mask !== undefined,
    brandColor: meta.banana?.brandColor,
    brandFont: meta.banana?.brandFont,
  });
  return buildBananaPayload({
    prompt,
    quality: meta.quality,
    size: meta.size,
    transparent,
    svgLayer,
    refs,
    ...(mask ? { mask } : {}),
  });
}

function bananaTimeoutError(timeoutMs: number): ApiError {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return new ApiError(
    "TASK_TIMEOUT",
    "上游超过 " + seconds + "s 未返回，请重试或调大 BANANA_TIMEOUT_MS",
  );
}

function bananaImagesFromPayload(payload: unknown): GeneratedImage[] {
  const images: GeneratedImage[] = [];
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) return images;
  for (const candidate of payload.candidates) {
    if (!isRecord(candidate) || !isRecord(candidate.content)) continue;
    const parts = candidate.content.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const inline = part.inlineData ?? part.inline_data;
      if (inline === undefined) continue;
      if (!isRecord(inline) || typeof inline.data !== "string") {
        throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
      }
      const b64 = inline.data.replace(/\s+/g, "");
      if (!b64 || b64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
        throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
      }
      let binary: string;
      try {
        binary = atob(b64);
      } catch {
        throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
      }
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const mime = sniffImageMime(bytes);
      if (!mime) throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
      images.push({ b64_json: b64, mime });
    }
  }
  return images;
}

/** 香蕉原生（Gemini generateContent）同步管线：一次请求，无异步轮询、重试或缓存。 */
export async function runBananaGeneration(
  input: GenerateInput,
  ctx: GenerationContext,
): Promise<BananaOutcome> {
  const payload = buildBananaPayloadFor(input);
  const startedAt = ctx.now();
  const timeoutMs = timeoutBudget(
    ctx.env,
    "banana",
    envInt(ctx.env, "BANANA_TIMEOUT_MS", 55_000),
    startedAt,
    ctx.now(),
  );
  if (timeoutMs <= 0) throw bananaTimeoutError(timeoutMs);
  const maxResponseBytes = envInt(ctx.env, "TASK_CONTENT_MAX_BYTES", DEFAULT_MAX_RESPONSE_BYTES);
  const url = bananaNativeUrl(ctx.upstream.baseURL, input.meta.model);
  const apiKey = ctx.upstream.apiKey;
  let response: HttpResponse;
  try {
    response = await ctx.http.request(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      ...(ctx.upstream.proxyUrl ? { proxyUrl: ctx.upstream.proxyUrl } : {}),
      maxResponseBytes,
      timeoutMs,
      signal: ctx.signal,
    });
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.code === "ABORTED") throw error;
      if (error.code === "TIMEOUT") throw bananaTimeoutError(timeoutMs);
      if (error.code === "NETWORK") throw new ApiError("GEN_UPSTREAM_NETWORK");
      if (error.code === "TOO_LARGE") {
        throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "上游返回的图片响应超过大小上限，请降低清晰度或层数");
      }
      throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
    }
    if (error instanceof ApiError) throw error;
    if (ctx.signal.aborted) throw new HttpError("ABORTED");
    throw new ApiError("UNKNOWN");
  }
  assertUpstreamOk(response);
  const images = bananaImagesFromPayload(parseJsonResponse(response));
  if (images.length === 0) {
    throw new ApiError(
      "GEN_UPSTREAM_BAD_RESPONSE",
      "上游返回成功但没有图片（promptFeedback 可能拦截了这次请求）",
    );
  }
  const requestId = relayRequestIdFromHeaders(response.headers);
  return { kind: "images", images, ...(requestId ? { requestId } : {}) };
}

export function toErrorFrame(err: unknown): ErrorFrame {
  if (err instanceof ApiError) {
    const code = err.code;
    const status = ERROR_STATUS[code];
    const error: ErrorFrame["error"] = { code, message: err.message, status };
    if (err.details !== undefined) error.details = err.details;
    return { type: "error", status, error };
  }
  if (err instanceof HttpError) {
    switch (err.code) {
      case "ABORTED":
        throw err;
      case "TIMEOUT":
        return errorFrameForCode("TASK_TIMEOUT");
      case "NETWORK":
        return errorFrameForCode("GEN_UPSTREAM_NETWORK");
      case "TOO_LARGE":
        return errorFrameForCode("GEN_UPSTREAM_BAD_RESPONSE");
    }
  }
  return errorFrameForCode("UNKNOWN");
}

function errorFrameForCode(code: ErrorCode): ErrorFrame {
  const status = ERROR_STATUS[code];
  return {
    type: "error",
    status,
    error: { code, message: ERROR_MESSAGES[code], status },
  };
}

const NDJSON_HEADERS = {
  "content-type": "application/x-ndjson; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
};
const NDJSON_ENCODER = new TextEncoder();
const HEARTBEAT_FRAME = '{"type":"heartbeat"}\n';
const HEARTBEAT_BYTES = NDJSON_ENCODER.encode(HEARTBEAT_FRAME);

/**
 * 返回 NDJSON Response（立即返回；start 内先入队一行心跳）。
 * 心跳默认 10s；成功一行 result/失败一行 error。
 * requestSignal abort 或 reader.cancel 都会 abort produce 的 signal 并清理 timer；
 * 取消后 produce 的 rejection 不再写任何帧。
 */
export function streamNdjson(
  produce: (signal: AbortSignal) => Promise<NdjsonResult>,
  opts: NdjsonOptions,
): Response {
  const heartbeatMs = opts.heartbeatMs ?? 10_000;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let finished = false;
  const abort = new AbortController();

  function cleanup(close: boolean): void {
    if (finished) return;
    finished = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    opts.requestSignal.removeEventListener("abort", onRequestAbort);
    if (!abort.signal.aborted) abort.abort();
    if (close) {
      try {
        controllerRef?.close();
      } catch {
        // reader already cancelled/closed.
      }
    }
  }

  function onRequestAbort(): void {
    cleanup(true);
  }

  function onFulfilled(outcome: NdjsonResult): void {
    if (finished) return;
    const frame = outcome.requestId
      ? { type: "result", images: outcome.images, request_id: outcome.requestId }
      : { type: "result", images: outcome.images };
    try {
      controllerRef?.enqueue(NDJSON_ENCODER.encode(JSON.stringify(frame) + "\n"));
    } catch {
      cleanup(false);
      return;
    }
    cleanup(true);
  }

  function onRejected(error: unknown): void {
    if (finished) return;
    let frame: ErrorFrame;
    try {
      frame = toErrorFrame(error);
    } catch {
      // toErrorFrame rethrows ABORTED: client went away, never write an error frame.
      cleanup(false);
      return;
    }
    try {
      controllerRef?.enqueue(NDJSON_ENCODER.encode(JSON.stringify(frame) + "\n"));
    } catch {
      cleanup(false);
      return;
    }
    cleanup(true);
  }

  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controllerRef = streamController;
      if (opts.requestSignal.aborted) {
        finished = true;
        try {
          streamController.close();
        } catch {
          // ignore
        }
        return;
      }
      streamController.enqueue(HEARTBEAT_BYTES);
      opts.requestSignal.addEventListener("abort", onRequestAbort, { once: true });
      if (heartbeatMs > 0) {
        timer = setInterval(() => {
          if (finished) return;
          try {
            streamController.enqueue(HEARTBEAT_BYTES);
          } catch {
            cleanup(false);
          }
        }, heartbeatMs);
      }
      produce(abort.signal).then(onFulfilled, onRejected);
    },
    cancel() {
      cleanup(false);
    },
  });

  return new Response(body, { status: 200, headers: NDJSON_HEADERS });
}
