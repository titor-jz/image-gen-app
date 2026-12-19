/**
 * Zero-based 请求 schema：生成元数据、旧香蕉 JSON、optimize 与 probe。
 *
 * 所有公开 parse 包装都只抛 ApiError（结构错误统一 REQ_BAD_FORMAT）；任何
 * 非对象输入都不能读到属性后抛 TypeError。GenerateMeta 的图片数量相关规则
 * （单图格式、mask 数量、SVG + 参考图等）在调用方拿到 images 后经 Task 5 的
 * validateGenerateRules 校验；旧香蕉 JSON 带齐 images/mask，所以这里直接校验。
 */
import { z } from "zod";
import { ApiError } from "./errors";
import {
  MAX_PROMPT_CHARS,
  MAX_REFERENCE_IMAGES,
  normalizeBananaQuality,
  validateGenerateRules,
  type GenerateMode,
  type OutputFormat,
  type Quality,
} from "./rules";

const badFormat = (): ApiError => new ApiError("REQ_BAD_FORMAT");
const badFormatWith = (details: string): ApiError => new ApiError("REQ_BAD_FORMAT", details);

export const generateMetaSchema = z
  .object({
    mode: z.enum(["standard", "banana"]),
    prompt: z.string(),
    model: z.string(),
    size: z.string(),
    quality: z.enum(["1k", "2k", "4k"]),
    outputFormat: z.enum(["static", "gif", "svg"]),
    refLabels: z.array(z.number().int().positive()),
    primaryRef: z.number().nullable(),
    asyncMode: z.enum(["auto", "skip"]),
    banana: z
      .object({
        transparent: z.boolean().optional(),
        svgLayer: z.boolean().optional(),
        brandColor: z.string().optional(),
        brandFont: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type GenerateMeta = z.infer<typeof generateMetaSchema>;

export interface GenerateImageInput {
  filename: string;
  mime: string;
  bytes: Uint8Array;
}

export interface GenerateMaskInput {
  mime: string;
  bytes: Uint8Array;
}

export interface GenerateInput {
  meta: GenerateMeta;
  images: GenerateImageInput[];
  mask?: GenerateMaskInput;
}

/** 旧香蕉 JSON 的图片项额外保留 base64，供 Task 11/14 复用同一套 payload 构造。 */
export type BananaLegacyImageInput = GenerateImageInput & { base64: string };
export type BananaLegacyMaskInput = GenerateMaskInput & { base64: string };
export type BananaLegacyInput = Omit<GenerateInput, "images" | "mask"> & {
  images: BananaLegacyImageInput[];
  mask?: BananaLegacyMaskInput;
};

/**
 * 正式校验（结构合法后）：empty -> missing，raw UTF-16 length -> too long，
 * 通过后才 trim。primaryRef 不在 refLabels 中时归一化成 null（忽略）。
 */
export function parseGenerateMeta(input: unknown): GenerateMeta {
  const parsed = generateMetaSchema.safeParse(input);
  if (!parsed.success) throw badFormat();

  const value = parsed.data;
  if (value.prompt.trim() === "") throw new ApiError("REQ_MISSING_PROMPT");
  if (value.prompt.length > MAX_PROMPT_CHARS) {
    throw new ApiError("REQ_PROMPT_TOO_LONG", "提示词最多 " + MAX_PROMPT_CHARS + " 字");
  }

  return {
    ...value,
    prompt: value.prompt.trim(),
    model: value.model.trim(),
    primaryRef:
      value.primaryRef !== null && value.refLabels.includes(value.primaryRef) ? value.primaryRef : null,
  };
}

const legacyReferenceSchema = z.union([
  z.string(),
  z.object({ mime: z.string(), b64: z.string() }).strict(),
]);

export const bananaLegacyRequestSchema = z
  .object({
    model: z.string(),
    prompt: z.string(),
    promptLength: z.unknown().optional(),
    size: z.string().optional(),
    quality: z.string().optional(),
    transparent: z.boolean().optional(),
    task: z.string().optional(),
    images: z.array(legacyReferenceSchema).optional(),
    mask: z.union([legacyReferenceSchema, z.null()]).optional(),
  })
  .strict();

export type BananaLegacyRequest = z.infer<typeof bananaLegacyRequestSchema>;

const ALLOWED_REFERENCE_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([\s\S]*)$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeBase64(value: string): Uint8Array | null {
  const cleaned = value.replace(/\s+/g, "");
  if (!cleaned || !BASE64_RE.test(cleaned)) return null;
  try {
    const binary = atob(cleaned);
    if (binary.length === 0) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function decodeLegacyReference(item: string | { mime: string; b64: string }): {
  mime: string;
  base64: string;
  bytes: Uint8Array;
} {
  let mime: string;
  let rawBase64: string;
  if (typeof item === "string") {
    const match = DATA_URL_RE.exec(item);
    if (!match) throw badFormat();
    mime = match[1].toLowerCase();
    rawBase64 = match[2];
  } else {
    mime = item.mime.trim().toLowerCase();
    rawBase64 = item.b64;
  }
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_REFERENCE_MIME, mime)) throw badFormat();
  const base64 = rawBase64.replace(/\s+/g, "");
  const bytes = decodeBase64(base64);
  if (!bytes) throw badFormat();
  return { mime, base64, bytes };
}

/**
 * 旧 /api/banana/generate JSON 兼容适配。
 *
 * - 旧客户端发送的是用户原文（不含蒙版前缀）；蒙版前缀由 buildBananaPayloadFor 经
 *   assembleBananaPrompt 在服务端补且只补一次，这里不加也不剥离；meta.refLabels 设为 []。
 * - promptLength 完全忽略，只按真实 prompt 长度校验（SRV-07/SRV-33）。
 * - 最后用共享 validateGenerateRules 校验完整规则（模型 tier、SVG、mask 等）。
 */
export function parseBananaLegacy(input: unknown): BananaLegacyInput {
  const parsed = bananaLegacyRequestSchema.safeParse(input);
  if (!parsed.success) throw badFormat();
  const raw = parsed.data;

  const prompt = raw.prompt.trim();
  if (!prompt) throw new ApiError("REQ_MISSING_PROMPT");
  if (raw.prompt.length > MAX_PROMPT_CHARS) {
    throw new ApiError("REQ_PROMPT_TOO_LONG", "提示词最多 " + MAX_PROMPT_CHARS + " 字");
  }
  const model = raw.model.trim();
  if (!model) throw badFormatWith("缺少 model");

  const rawImages = raw.images ?? [];
  if (rawImages.length > MAX_REFERENCE_IMAGES) {
    throw badFormatWith("参考图最多 " + MAX_REFERENCE_IMAGES + " 张");
  }
  const images: BananaLegacyImageInput[] = rawImages.map((item, index) => {
    const decoded = decodeLegacyReference(item);
    return {
      filename: "image_" + (index + 1) + "." + ALLOWED_REFERENCE_MIME[decoded.mime],
      ...decoded,
    };
  });

  const hasRawMask = raw.mask !== undefined && raw.mask !== null;
  const mask: BananaLegacyMaskInput | undefined = hasRawMask
    ? decodeLegacyReference(raw.mask as string | { mime: string; b64: string })
    : undefined;

  const meta: GenerateMeta = {
    mode: "banana",
    prompt,
    model,
    size: raw.size !== undefined ? raw.size.trim() || "auto" : "auto",
    quality: normalizeBananaQuality(raw.quality),
    outputFormat: "static",
    refLabels: [],
    primaryRef: null,
    asyncMode: "auto",
    banana: { transparent: raw.transparent === true, svgLayer: raw.task === "svg" },
  };

  validateGenerateRules(meta, images.length, Boolean(mask));

  return mask ? { meta, images, mask } : { meta, images };
}

export const optimizeRequestSchema = z
  .object({
    prompt: z.string(),
    model: z.string().optional(),
    size: z.string().optional(),
    hasReference: z.boolean().optional(),
    avoid: z.string().optional(),
  })
  .strict();

export interface OptimizeRequest {
  prompt: string;
  model?: string;
  size?: string;
  hasReference?: boolean;
  avoid?: string;
}

export function parseOptimizeBody(input: unknown): OptimizeRequest {
  const parsed = optimizeRequestSchema.safeParse(input);
  if (!parsed.success) throw badFormat();
  const value = parsed.data;
  if (value.prompt.trim() === "") throw new ApiError("REQ_MISSING_PROMPT");
  if (value.prompt.length > MAX_PROMPT_CHARS) {
    throw new ApiError("REQ_PROMPT_TOO_LONG", "提示词最多 " + MAX_PROMPT_CHARS + " 字");
  }

  const result: OptimizeRequest = {
    prompt: value.prompt.trim(),
    hasReference: value.hasReference ?? false,
  };
  if (value.model !== undefined) result.model = value.model.trim();
  if (value.size !== undefined) result.size = value.size.trim();
  if (value.avoid !== undefined) result.avoid = value.avoid;
  return result;
}

export const probeStepSchema = z.enum(["models", "image", "transparent", "chat", "gemini"]);
export type ProbeStep = z.infer<typeof probeStepSchema>;

export const probeRequestSchema = z
  .object({
    step: probeStepSchema,
    model: z.string().optional(),
  })
  .strict();

export interface ProbeRequest {
  step: ProbeStep;
  model: string;
}

export function parseProbeBody(input: unknown): ProbeRequest {
  const parsed = probeRequestSchema.safeParse(input);
  if (!parsed.success) {
    const stepOnly = (input as { step?: unknown } | null)?.step;
    if (typeof stepOnly === "string" && !probeStepSchema.safeParse(stepOnly).success) {
      throw badFormatWith("step 必须是 models/image/transparent/chat/gemini");
    }
    throw badFormat();
  }
  const value = parsed.data;
  const model = value.model === undefined ? "" : value.model.trim();
  if (value.step !== "models" && !model) throw badFormatWith("缺少模型 id");
  return { step: value.step, model };
}

// Keep these imported types referenced in the public schema surface documentation.
export type { GenerateMode, OutputFormat, Quality };
