/**
 * 生成规则的唯一实现：尺寸 / 质量 / 模式选项、模型能力判断、MIME 魔数嗅探与请求校验。
 * 客户端与两条服务端管线共用这里的常量，避免各处再抄一份。
 */
import { ApiError } from "./errors";

export const MAX_PROMPT_CHARS = 2000;
export const MAX_REFERENCE_IMAGES = 8;
export const MAX_SVG_LAYERS = 40;

export type AspectRatio =
  | "auto"
  | "1:1"
  | "16:9"
  | "9:16"
  | "4:3"
  | "3:4"
  | "3:2"
  | "2:3"
  | "21:9"
  | "3:1";
export type Quality = "1k" | "2k" | "4k";
export type OutputFormat = "static" | "gif" | "svg";
export type GenerateMode = "standard" | "banana";
export type NodeKind = "gpt" | "banana";
export type BananaTier = "full" | "basic";

type QualityParam = "low" | "medium" | "high";

/** 建一个原型为 null 的冻结查找表：避免 `constructor` / `toString` 命中原型链。 */
function freezeLookup<T>(entries: ReadonlyArray<readonly [string, T]>): Readonly<Record<string, T>> {
  const table = Object.create(null) as Record<string, T>;
  for (const [key, value] of entries) table[key] = value;
  return Object.freeze(table);
}

export const QUALITY_MAP: Readonly<Record<Quality, QualityParam>> = freezeLookup<QualityParam>([
  ["1k", "low"],
  ["2k", "medium"],
  ["4k", "high"],
]);

/** 1K 档：1:1 是 1024，其余画幅沿用上游实测可用的 2048 级尺寸。 */
export const SIZE_1K_MAP: Readonly<Record<string, string>> = freezeLookup([
  ["1:1", "1024x1024"],
  ["16:9", "2048x1152"],
  ["9:16", "1152x2048"],
  ["4:3", "2048x1536"],
  ["3:4", "1536x2048"],
  ["3:2", "1536x1024"],
  ["2:3", "1024x1536"],
  ["21:9", "2048x878"],
  ["3:1", "2048x683"],
  ["auto", "auto"],
]);

/** 2K 档：长边约 2560。 */
export const SIZE_2K_MAP: Readonly<Record<string, string>> = freezeLookup([
  ["1:1", "2048x2048"],
  ["16:9", "2560x1440"],
  ["9:16", "1440x2560"],
  ["4:3", "2560x1920"],
  ["3:4", "1920x2560"],
  ["3:2", "2544x1696"],
  ["2:3", "1696x2544"],
  ["21:9", "2520x1080"],
  ["3:1", "2520x840"],
  ["auto", "auto"],
]);

/** 4K 档：长边 3840；方形受上游上限限制为 3072。 */
export const SIZE_4K_MAP: Readonly<Record<string, string>> = freezeLookup([
  ["1:1", "3072x3072"],
  ["16:9", "3840x2160"],
  ["9:16", "2160x3840"],
  ["4:3", "3840x2880"],
  ["3:4", "2880x3840"],
  ["3:2", "3840x2560"],
  ["2:3", "2560x3840"],
  ["21:9", "3840x1646"],
  ["3:1", "3840x1280"],
  ["auto", "auto"],
]);

/**
 * 解析最终送给上游的 size。GIF 模式一律 1024x1024：上游动图管线对尺寸挑剔，
 * 且动图输出画幅本就由模型自定。
 */
export function upstreamSizeFor(size: string, quality: Quality, format: OutputFormat): string {
  if (format === "gif") return "1024x1024";
  const table = quality === "4k" ? SIZE_4K_MAP : quality === "2k" ? SIZE_2K_MAP : SIZE_1K_MAP;
  return table[size] ?? "auto";
}

/** 前端展示用：把档位解析出的像素尺寸摊平；auto / 未知返回 null。 */
export function pixelSizeFor(
  size: string,
  quality: Quality,
  format: OutputFormat = "static",
): { width: number; height: number } | null {
  const match = /^(\d+)x(\d+)$/.exec(upstreamSizeFor(size, quality, format));
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

export function qualityParam(quality: Quality): QualityParam {
  return QUALITY_MAP[quality] ?? "low";
}

function frozenOptions<T extends string>(options: ReadonlyArray<{ value: T; label: string }>): ReadonlyArray<{ value: T; label: string }> {
  return Object.freeze(options.map((option) => Object.freeze({ ...option })));
}

export const SIZES: ReadonlyArray<{ value: AspectRatio; label: string }> = frozenOptions<AspectRatio>([
  { value: "auto", label: "自动" }, { value: "1:1", label: "1:1" },
  { value: "16:9", label: "16:9" }, { value: "9:16", label: "9:16" },
  { value: "4:3", label: "4:3" }, { value: "3:4", label: "3:4" },
]);

export const QUALITIES: ReadonlyArray<{ value: Quality; label: string }> = frozenOptions<Quality>([
  { value: "1k", label: "1K" }, { value: "2k", label: "2K" }, { value: "4k", label: "4K" },
]);

export const OUTPUT_FORMATS: ReadonlyArray<{ value: OutputFormat; label: string }> = frozenOptions<OutputFormat>([
  { value: "static", label: "静图" }, { value: "gif", label: "GIF 动图" }, { value: "svg", label: "SVG 矢量图" },
]);

export const MODE_OPTIONS: ReadonlyArray<{ value: GenerateMode; label: string }> = frozenOptions<GenerateMode>([
  { value: "standard", label: "GPT" }, { value: "banana", label: "香蕉" },
]);
export const modeLabel = (mode: GenerateMode): string => mode === "banana" ? "香蕉模式" : "GPT 模式";
export const nodeKindLabel = (kind: NodeKind | undefined): string => kind === "gpt" ? "GPT 节点" : kind === "banana" ? "香蕉节点" : "未分类节点";
export const modeForNodeKind = (kind: NodeKind): GenerateMode => kind === "gpt" ? "standard" : "banana";
export const nodeKindForMode = (mode: GenerateMode): NodeKind => mode === "banana" ? "banana" : "gpt";

export const COUNTS: ReadonlyArray<{ value: string; label: string }> = frozenOptions<string>([
  { value: "1", label: "1张" }, { value: "2", label: "2张" }, { value: "3", label: "3张" }, { value: "4", label: "4张" },
]);

export type BananaFeatureId = "transparent" | "upscale" | "svg-layer" | "mask";

export const BANANA_FEATURES: ReadonlyArray<{
  id: BananaFeatureId;
  label: string;
  hint: string;
}> = Object.freeze([
  Object.freeze({ id: "transparent", label: "透明 PNG", hint: "输出带 alpha 通道的 PNG" }),
  Object.freeze({ id: "upscale", label: "4K 重绘", hint: "原图当参考重出 4K 高清版（非无损放大）" }),
  Object.freeze({ id: "svg-layer", label: "SVG 图层", hint: "输出可编辑的矢量图层" }),
  Object.freeze({ id: "mask", label: "局部重绘", hint: "涂抹/框选区域，只重画该区域（上游原生蒙版）" }),
]);

export const BRAND_FONT_PRESETS: readonly string[] = Object.freeze([
  "Noto Sans SC",
  "Noto Serif SC",
  "Source Han Sans SC",
  "思源黑体",
  "思源宋体",
  "Alibaba PuHuiTi",
  "HarmonyOS Sans",
  "OPPO Sans",
  "Inter",
  "Playfair Display",
  "Poppins",
  "Montserrat",
]);

/** 香蕉原生接口支持的 aspectRatio 白名单（auto / 其它值不下发）。 */
const BANANA_ASPECT_RATIOS: ReadonlyArray<string> = Object.freeze([
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
]);

export function bananaAspectRatio(size: string): string | undefined {
  return BANANA_ASPECT_RATIOS.includes(size) ? size : undefined;
}

/** 香蕉兼容旧接口的 quality 规范化：只认 1k/2k/4k，其它一律回 1k。 */
export function normalizeBananaQuality(raw: unknown): Quality {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return normalized === "1k" || normalized === "2k" || normalized === "4k" ? normalized : "1k";
}

const BANANA_RE = /nano[-_\s]?banana|banana/;
const GEMINI_IMAGE_RE = /^gemini[\w.-]*image/;
const IMAGEN_RE = /^imagen[\w.-]*/;
const EXCLUDE_RE = /embedding|veo|tts|audio|live|native-audio/;
const NANO_BANANA_MAJOR_RE = /nano[-_\s]?banana[-_\s.]?(\d+)/i;

function baseName(id: string): string {
  return (id.split("/").pop() || id).trim().toLowerCase();
}

export function isBananaImageModel(id: string): boolean {
  const name = baseName(id);
  if (!name || EXCLUDE_RE.test(name)) return false;
  return GEMINI_IMAGE_RE.test(name) || BANANA_RE.test(name) || IMAGEN_RE.test(name);
}

export function isGptImageModel(id: string): boolean {
  return /^(?:gpt-image|chatgpt-image)(?:$|[-_.])/i.test(baseName(id));
}

/** 只有 Nano Banana 3 是 full tier；其余香蕉系模型只做基础生图。 */
export function bananaModelTier(model: string): BananaTier {
  const match = NANO_BANANA_MAJOR_RE.exec(baseName(model));
  return match && Number(match[1]) === 3 ? "full" : "basic";
}

/** gpt-image 2.6 全系及 2.7+ 支持 SVG 输出。 */
export function supportsSvg(model: string): boolean {
  const match = /gpt-image-(\d+)(?:\.(\d+))?/i.exec(model);
  if (!match) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2] ?? 0) >= 6);
}

/** 2.6 只有 flare / sunburst 可靠出动画；2.7+ 全部支持。 */
export function supportsAnimation(model: string): boolean {
  const match = /gpt-image-(\d+)(?:\.(\d+))?(?:-(flare|sunburst))?$/i.exec(model);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  if (major > 2 || (major === 2 && minor > 6)) return true;
  if (major === 2 && minor === 6) return Boolean(match[3]);
  return false;
}

export function supportsOutputFormat(model: string, format: OutputFormat): boolean {
  return format === "static" || (format === "gif" ? supportsAnimation(model) : supportsSvg(model));
}

function hasSignature(bytes: Uint8Array, signature: ReadonlyArray<number>, offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[offset + index] !== signature[index]) return false;
  }
  return true;
}

function hasAscii(bytes: Uint8Array, text: string, offset = 0): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const SNIFFABLE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"]);

function fallbackMime(contentType: string | undefined): string | null {
  if (!contentType) return null;
  const base = contentType.split(";", 1)[0].trim().toLowerCase();
  if (!/^image\/[a-z0-9][a-z0-9.+-]*$/.test(base) || base === "image/*") return null;
  const normalized = base === "image/jpg" ? "image/jpeg" : base;
  // 对可魔数校验的类型，绝不能因为上游声明了 content-type 就放行坏字节。
  return SNIFFABLE_MIME_TYPES.has(normalized) ? null : normalized;
}

/**
 * 严格魔数嗅探；无法嗅探但上游声明了其它 image/* 类型（如 avif）才兜底。
 * 对 png/jpeg/gif/webp/svg 的坏头一律返回 null（哪怕 fallbackContentType 声明为它们）。
 */
export function sniffImageMime(bytes: Uint8Array, fallbackContentType?: string): string | null {
  if (bytes.length === 0) return null;
  if (hasSignature(bytes, PNG_SIGNATURE)) return "image/png";
  if (hasSignature(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (hasAscii(bytes, "GIF87a") || hasAscii(bytes, "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && hasAscii(bytes, "RIFF") && hasAscii(bytes, "WEBP", 8)) return "image/webp";

  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 1024)).replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (head.startsWith("<svg") || head.startsWith("<?xml")) return "image/svg+xml";

  return fallbackMime(fallbackContentType);
}

export interface GenerateRulesMeta {
  mode: GenerateMode;
  prompt: string;
  model: string;
  quality: Quality;
  outputFormat: OutputFormat;
  banana?: { svgLayer?: boolean; transparent?: boolean };
}

function isQuality(value: string): value is Quality {
  return value === "1k" || value === "2k" || value === "4k";
}

function isOutputFormat(value: string): value is OutputFormat {
  return value === "static" || value === "gif" || value === "svg";
}

function isGenerateMode(value: string): value is GenerateMode {
  return value === "standard" || value === "banana";
}

/**
 * 两条生成管线共用的请求规则校验。顺序固定：提示词 → §4.2.4 的 SVG / 参考图 / mask
 * 约束 → 枚举 / 模型 → 能力约束；所有违反都抛 ApiError 的 REQ_MISSING_PROMPT /
 * REQ_PROMPT_TOO_LONG / REQ_BAD_FORMAT。
 */
export function validateGenerateRules(
  meta: GenerateRulesMeta,
  imageCount: number,
  hasMask: boolean,
): void {
  if (typeof meta.prompt !== "string" || meta.prompt.trim() === "") {
    throw new ApiError("REQ_MISSING_PROMPT");
  }
  if (meta.prompt.length > MAX_PROMPT_CHARS) {
    throw new ApiError("REQ_PROMPT_TOO_LONG", `提示词最多 ${MAX_PROMPT_CHARS} 字`);
  }

  // §4.2.4 的固定顺序：SVG + 参考图、参考图上限、mask 约束先于枚举 / 能力校验。
  const isBanana = meta.mode === "banana";
  if (!isBanana && meta.outputFormat === "svg" && imageCount > 0) {
    throw new ApiError("REQ_BAD_FORMAT", "SVG 仅支持纯文生图，不能带参考图");
  }
  if (imageCount > MAX_REFERENCE_IMAGES) {
    throw new ApiError("REQ_BAD_FORMAT", `参考图最多 ${MAX_REFERENCE_IMAGES} 张`);
  }
  if (imageCount + (hasMask ? 1 : 0) > MAX_REFERENCE_IMAGES) {
    throw new ApiError("REQ_BAD_FORMAT", `参考图与蒙版合计最多 ${MAX_REFERENCE_IMAGES} 张`);
  }
  if (hasMask && (!isBanana || imageCount !== 1)) {
    throw new ApiError("REQ_BAD_FORMAT", "蒙版仅支持香蕉模式，且需要恰好 1 张参考图");
  }

  if (typeof meta.mode !== "string" || !isGenerateMode(meta.mode)) {
    throw new ApiError("REQ_BAD_FORMAT", "生成模式不合法");
  }
  if (typeof meta.quality !== "string" || !isQuality(meta.quality)) {
    throw new ApiError("REQ_BAD_FORMAT", "质量档位不合法");
  }
  if (typeof meta.outputFormat !== "string" || !isOutputFormat(meta.outputFormat)) {
    throw new ApiError("REQ_BAD_FORMAT", "输出格式不合法");
  }
  if (typeof meta.model !== "string" || meta.model.trim() === "") {
    throw new ApiError("REQ_BAD_FORMAT", "模型不能为空");
  }
  if (!isBanana && !isGptImageModel(meta.model)) throw new ApiError("REQ_BAD_FORMAT", "GPT 模式仅支持 GPT 图像模型");
  if (isBanana && !isBananaImageModel(meta.model)) throw new ApiError("REQ_BAD_FORMAT", "香蕉模式仅支持香蕉系图像模型");
  if (!Number.isInteger(imageCount) || imageCount < 0) {
    throw new ApiError("REQ_BAD_FORMAT", "参考图数量不合法");
  }

  if (isBanana && meta.outputFormat !== "static") {
    throw new ApiError("REQ_BAD_FORMAT", "香蕉模式仅支持静图输出");
  }

  if (!isBanana && meta.outputFormat === "svg" && !supportsSvg(meta.model)) {
    throw new ApiError("REQ_BAD_FORMAT", "当前模型不支持 SVG 输出");
  }
  if (!isBanana && meta.outputFormat === "gif" && !supportsAnimation(meta.model)) {
    throw new ApiError("REQ_BAD_FORMAT", "当前模型不支持 GIF 动图输出");
  }
  if (isBanana && bananaModelTier(meta.model) !== "full") {
    if (meta.banana?.svgLayer) {
      throw new ApiError("REQ_BAD_FORMAT", "SVG 图层仅支持 Nano Banana 3");
    }
    if (meta.banana?.transparent) {
      throw new ApiError("REQ_BAD_FORMAT", "透明背景仅支持 Nano Banana 3");
    }
    if (hasMask) {
      throw new ApiError("REQ_BAD_FORMAT", "局部重绘仅支持 Nano Banana 3");
    }
  }
}
