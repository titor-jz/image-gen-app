import { relayRootOf } from "../core/banana";
import { ApiError } from "../core/errors";
import { MAX_REFERENCE_IMAGES, validateGenerateRules } from "../core/rules";
import { parseGenerateMeta } from "../core/schema";
import type {
  GenerateImageInput,
  GenerateInput,
  GenerateMaskInput,
  GenerateMeta,
} from "../core/schema";
import { envInt, platformCapMs } from "./env";
import type { Env } from "./env";
import { proxyUrlError, upstreamUrlError } from "./guard";
import type { HttpClient } from "./http";

export { relayRootOf };

export interface UpstreamConfig {
  apiKey: string;
  baseURL: string;
  proxyUrl: string;
  usingServerKey: boolean;
}

export type RouteContext = {
  env: Env;
  http: HttpClient;
  now: () => number;
};

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

function assertSafeUrl(kind: "upstream" | "proxy", value: string, env: Env): void {
  const message = kind === "upstream" ? upstreamUrlError(value, env) : proxyUrlError(value, env);
  if (message) throw new ApiError("REQ_INVALID_UPSTREAM_URL", message);
}

/** 客户端 Key 优先；客户端 Key 缺省时才回落到环境变量模式。 */
export function resolveUpstream(headers: Headers, env: Env): UpstreamConfig {
  const clientKey = (headers.get("x-api-key") ?? "").trim();
  if (clientKey) {
    const baseURL = (headers.get("x-base-url") ?? "").trim() || DEFAULT_BASE_URL;
    const proxyUrl = (headers.get("x-proxy-url") ?? "").trim();
    assertSafeUrl("upstream", baseURL, env);
    if (proxyUrl) assertSafeUrl("proxy", proxyUrl, env);
    return { apiKey: clientKey, baseURL, proxyUrl, usingServerKey: false };
  }

  const apiKey = (env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) throw new ApiError("AUTH_MISSING_KEY");
  const baseURL = (env.OPENAI_BASE_URL ?? "").trim() || DEFAULT_BASE_URL;
  const proxyUrl = (env.OPENAI_PROXY_URL ?? "").trim();
  assertSafeUrl("upstream", baseURL, env);
  if (proxyUrl) assertSafeUrl("proxy", proxyUrl, env);
  return { apiKey, baseURL, proxyUrl, usingServerKey: true };
}

/** 在保留 base path 的同时逐段编码路径段（段内斜杠变成 %2F）。 */
export function upstreamUrl(
  baseURL: string,
  segments: string[],
  query: Record<string, string> = {},
): string {
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    throw new ApiError("REQ_INVALID_UPSTREAM_URL", "上游地址格式不合法");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ApiError("REQ_INVALID_UPSTREAM_URL", "上游地址仅支持 http 或 https");
  }
  if (url.username || url.password) {
    throw new ApiError("REQ_INVALID_UPSTREAM_URL", "上游地址不能包含用户名或密码");
  }
  if (url.search || url.hash || /[?#]/.test(baseURL)) {
    throw new ApiError("REQ_INVALID_UPSTREAM_URL", "上游地址不能包含查询参数或片段");
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = basePath + segments.map((segment) => "/" + encodeURIComponent(segment)).join("");
  for (const [key, value] of Object.entries(query)) url.searchParams.append(key, value);
  return url.toString();
}

export async function readBodyLimited(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ApiError("REQ_BODY_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readJsonLimited(request: Request, maxBytes: number): Promise<unknown> {
  const bytes = await readBodyLimited(request, maxBytes);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError("REQ_BAD_FORMAT", "请求体不是合法 JSON");
  }
}

function overallBudget(env: Env, kind: "standard" | "banana" | "optimize"): number {
  if (kind === "banana") return envInt(env, "BANANA_TIMEOUT_MS", 55_000);
  if (kind === "optimize") return envInt(env, "OPT_TOTAL_BUDGET_MS", 50_000);
  return envInt(env, "GEN_TIMEOUT_MS", 55_000);
}

/** 一次调用还能等多久：请求值、整体预算、平台上限和已耗时四者取最小，永不为负。 */
export function timeoutBudget(
  env: Env,
  kind: "standard" | "banana" | "optimize",
  requestedMs: number,
  startedAtMs: number,
  nowMs: number,
): number {
  const cap = platformCapMs(env, kind);
  const overall = overallBudget(env, kind);
  const budget = cap === null ? overall : Math.min(overall, cap);
  const allowed = Math.min(requestedMs, budget, startedAtMs + budget - nowMs);
  return Number.isFinite(allowed) ? Math.max(0, Math.floor(allowed)) : 0;
}

const REQUEST_ID_HEADERS = ["x-oneapi-request-id", "x-request-id", "request-id"] as const;

function headerValue(headers: Headers | Record<string, string>, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

export function relayRequestIdFromHeaders(
  headers: Headers | Record<string, string>,
): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headerValue(headers, name)?.trim();
    if (value) return value;
  }
  return undefined;
}

type FieldValue = string | File;
type FieldMap = Map<string, FieldValue[]>;

const NEW_FIELDS: ReadonlySet<string> = new Set(["meta", "image", "mask"]);
const LEGACY_FIELDS: ReadonlySet<string> = new Set([
  "prompt",
  "model",
  "size",
  "quality",
  "format",
  "images",
  "refLabels",
  "refPrimary",
  "asyncMode",
  "n",
]);

function badFormat(details?: string): ApiError {
  return new ApiError("REQ_BAD_FORMAT", details);
}

function collectFields(form: FormData): FieldMap {
  const fields: FieldMap = new Map();
  for (const [name, value] of form.entries()) {
    const list = fields.get(name);
    if (list) list.push(value);
    else fields.set(name, [value]);
  }
  return fields;
}

function assertOnlyFields(fields: FieldMap, allowed: ReadonlySet<string>): void {
  for (const name of fields.keys()) {
    if (!allowed.has(name)) throw badFormat();
  }
}

function singleText(fields: FieldMap, name: string): string | undefined {
  const values = fields.get(name);
  if (values === undefined) return undefined;
  if (values.length !== 1 || typeof values[0] !== "string") throw badFormat();
  return values[0];
}

function filesOf(fields: FieldMap, name: string): File[] {
  const values = fields.get(name) ?? [];
  const files: File[] = [];
  for (const value of values) {
    if (typeof value === "string") throw badFormat();
    files.push(value);
  }
  return files;
}

function cleanMime(file: File): string {
  return file.type.trim().toLowerCase();
}

const ALLOWED_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** SVG+参考图、张数上限之后的单图检查；保持 §4.2.4 的固定校验顺序。 */
function assertImageContents(meta: GenerateMeta, images: GenerateImageInput[]): void {
  if (meta.mode !== "banana" && meta.outputFormat === "svg" && images.length > 0) {
    throw badFormat("SVG 仅支持纯文生图，不能带参考图");
  }
  if (images.length > MAX_REFERENCE_IMAGES) {
    throw badFormat(`参考图最多 ${MAX_REFERENCE_IMAGES} 张`);
  }
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    if (!ALLOWED_IMAGE_MIMES.has(image.mime)) {
      throw badFormat(`第 ${index + 1} 张参考图格式不支持，仅支持 PNG、JPEG、WebP 或 GIF`);
    }
    if (image.bytes.length === 0) throw badFormat(`第 ${index + 1} 张参考图为空文件`);
  }
}

function assertMaskContent(mask: GenerateMaskInput): void {
  if (!ALLOWED_IMAGE_MIMES.has(mask.mime)) {
    throw badFormat("蒙版格式不支持，仅支持 PNG、JPEG、WebP 或 GIF");
  }
  if (mask.bytes.length === 0) throw badFormat("蒙版为空文件");
}

async function toImageInputs(files: File[]): Promise<GenerateImageInput[]> {
  const images: GenerateImageInput[] = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    images.push({
      filename: file.name || "image_" + (index + 1) + ".png",
      mime: cleanMime(file),
      bytes: new Uint8Array(await file.arrayBuffer()),
    });
  }
  return images;
}

/** 合法图例：数量与图片一致、正整数且严格递增；否则图例不生成（不报错）。 */
function labelsUsable(labels: number[], imageCount: number): boolean {
  if (labels.length !== imageCount) return false;
  for (let index = 0; index < labels.length; index += 1) {
    if (!Number.isSafeInteger(labels[index]) || labels[index] <= 0) return false;
    if (index > 0 && labels[index] <= labels[index - 1]) return false;
  }
  return true;
}

function compatibleMeta(meta: GenerateMeta, imageCount: number): GenerateMeta {
  if (labelsUsable(meta.refLabels, imageCount)) return meta;
  return { ...meta, refLabels: [], primaryRef: null };
}

function parseLegacyLabels(raw: string | undefined, imageCount: number): number[] {
  if (raw === undefined) return [];
  const text = raw.trim();
  if (text === "") return [];
  const tokens = text.split(",").map((token) => token.trim());
  if (tokens.some((token) => !/^[0-9]+$/.test(token))) return [];
  const labels = tokens.map((token) => Number(token));
  return labelsUsable(labels, imageCount) ? labels : [];
}

function parseLegacyPrimary(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const text = raw.trim();
  if (!/^[0-9]+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function parseMetaLayout(fields: FieldMap): Promise<GenerateInput> {
  assertOnlyFields(fields, NEW_FIELDS);
  const metaValues = fields.get("meta") ?? [];
  if (metaValues.length !== 1 || typeof metaValues[0] !== "string") throw badFormat();
  let input: unknown;
  try {
    input = JSON.parse(metaValues[0]);
  } catch {
    throw badFormat();
  }
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, "asyncMode")) record.asyncMode = "auto";
  }
  const imageFiles = filesOf(fields, "image");
  const maskFiles = filesOf(fields, "mask");
  if (maskFiles.length > 1) throw badFormat();

  let mask: GenerateMaskInput | undefined;
  if (maskFiles.length === 1) {
    const file = maskFiles[0];
    mask = { mime: cleanMime(file), bytes: new Uint8Array(await file.arrayBuffer()) };
  }
  const images = await toImageInputs(imageFiles);
  const parsedMeta = parseGenerateMeta(input);
  const meta = compatibleMeta(parsedMeta, images.length);
  assertImageContents(meta, images);
  validateGenerateRules(meta, images.length, mask !== undefined);
  if (mask) {
    assertMaskContent(mask);
    return { meta, images, mask };
  }
  return { meta, images };
}

async function parseLegacyLayout(fields: FieldMap): Promise<GenerateInput> {
  assertOnlyFields(fields, LEGACY_FIELDS);
  const rawPrompt = singleText(fields, "prompt");
  if (rawPrompt === undefined) throw badFormat();
  const n = singleText(fields, "n");
  if (n !== undefined && n.trim() !== "1") throw badFormat();

  const images = await toImageInputs(filesOf(fields, "images"));
  const refLabels = parseLegacyLabels(singleText(fields, "refLabels"), images.length);
  const primaryRef = parseLegacyPrimary(singleText(fields, "refPrimary"));
  const trimmed = (name: string, fallback: string): string => {
    const value = singleText(fields, name);
    if (value === undefined) return fallback;
    return value.trim() || fallback;
  };

  const meta = parseGenerateMeta({
    mode: "standard",
    prompt: rawPrompt,
    model: trimmed("model", "gpt-image-2"),
    size: trimmed("size", "auto"),
    quality: trimmed("quality", "1k"),
    outputFormat: trimmed("format", "static"),
    refLabels,
    primaryRef,
    asyncMode: trimmed("asyncMode", "auto"),
  });
  assertImageContents(meta, images);
  validateGenerateRules(meta, images.length, false);
  return { meta, images };
}

export async function readMultipartGenerate(request: Request, env: Env): Promise<GenerateInput> {
  const contentType = request.headers.get("content-type") ?? "";
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "multipart/form-data") throw badFormat("请求必须为 multipart/form-data");

  const maxBytes = envInt(env, "GEN_MAX_BODY_MB", 4) * 1024 * 1024;
  const bytes = await readBodyLimited(request, maxBytes);
  let form: FormData;
  try {
    form = await new Request(request.url || "http://localhost/", {
      method: "POST",
      headers: { "content-type": contentType },
      body: bytes as unknown as BodyInit,
    }).formData();
  } catch {
    throw badFormat("multipart 请求体解析失败");
  }
  const fields = collectFields(form);
  return fields.has("meta") ? parseMetaLayout(fields) : parseLegacyLayout(fields);
}
