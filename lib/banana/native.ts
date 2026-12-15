/**
 * Gemini 原生（generateContent）香蕉生图：请求构造与响应解析。
 *
 * 为什么不用 /images/generations：该中转只把 imagen 系列挂在图像端点上，
 * 香蕉模型一律 500 `not supported model for image generation`（2026-12 实测），
 * 原生端点才是主通道。也正因为走原生，画幅/分辨率/透明背景都以 imageConfig
 * 字段下发——OpenAI 兼容层根本没有这些字段，只有原生通道认。
 */

import { relayRootOf } from "@/lib/relay-server";
import { sniffImageMime } from "@/lib/image-mime";

export type BananaImageSize = "1K" | "2K" | "4K" | "8K";

/** 原生端点支持的画幅（app 的 AspectRatio 是其子集；auto 表示不指定、随模型默认） */
const NATIVE_ASPECTS = new Set([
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

export interface BananaReference {
  mime: string;
  /** 纯 base64（不含 data: 前缀） */
  b64: string;
}

export interface BananaGenerateInput {
  prompt: string;
  /** 画幅比例；"auto" 或不在白名单内时不下发 aspectRatio */
  aspectRatio: string;
  imageSize: BananaImageSize;
  transparent: boolean;
  references?: BananaReference[];
  /**
   * 原生蒙版（实测有效）：作为第二个 inlineData part，带 `imageMetadata.referenceType="MASK"`。
   * 语义：白色 = 允许修改，黑色 = 必须保持原样（左红右蓝图 + 右半白蒙版实测：右变绿、左不变）。
   */
  mask?: BananaReference;
  /** 上游原生任务：目前只有 SVG 图层（实测返回 svg + png 两个 part） */
  task?: "SVG_LAYERING";
}

/** 上游地址可能带 /v1（OpenAI 兼容前缀），原生端点挂站点根上 */
export function bananaNativeUrl(baseURL: string, model: string): string {
  // relayRootOf 只剥 /v1；有的中转会填到 /v1beta，再拼一次就成了 /v1beta/v1beta
  const root = relayRootOf(baseURL).replace(/\/v1beta\/?$/i, "");
  const modelPath = model
    .replace(/^models\//, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return `${root}/v1beta/models/${modelPath}:generateContent`;
}

/** 组装原生 generateContent 请求体 */
export function buildBananaPayload(input: BananaGenerateInput): Record<string, unknown> {
  const parts: Array<Record<string, unknown>> = [{ text: input.prompt }];
  for (const ref of input.references ?? []) {
    parts.push({ inlineData: { mimeType: ref.mime, data: ref.b64 } });
  }
  if (input.mask) {
    parts.push({
      inlineData: { mimeType: input.mask.mime, data: input.mask.b64 },
      imageMetadata: { referenceType: "MASK" },
    });
  }

  const imageConfig: Record<string, string> = { imageSize: input.imageSize };
  if (NATIVE_ASPECTS.has(input.aspectRatio)) {
    imageConfig.aspectRatio = input.aspectRatio;
  }
  if (input.transparent) {
    imageConfig.background = "TRANSPARENT";
  }
  if (input.task) {
    imageConfig.task = input.task;
  }

  return {
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseModalities: ["IMAGE"],
      imageConfig,
    },
  };
}

export interface BananaImagePart {
  b64: string;
  mime: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 原生响应：candidates[0].content.parts[].inlineData（兼容 snake_case） */
export function parseBananaResponse(json: unknown): BananaImagePart[] {
  const root = asRecord(json);
  const candidates = root && Array.isArray(root.candidates) ? root.candidates : [];
  const images: BananaImagePart[] = [];

  for (const candidate of candidates) {
    const content = asRecord(asRecord(candidate)?.content);
    const parts = content && Array.isArray(content.parts) ? content.parts : [];
    for (const part of parts) {
      const record = asRecord(part);
      const inline = asRecord(record?.inlineData) ?? asRecord(record?.inline_data);
      if (typeof inline?.data === "string" && inline.data) {
        const mime =
          typeof inline.mimeType === "string"
            ? inline.mimeType
            : typeof inline.mime_type === "string"
              ? inline.mime_type
              : sniffImageMime(inline.data);
        images.push({ b64: inline.data, mime });
      }
    }
  }

  return images;
}

/** 从上游错误体里抠出人能看懂的原文（Gemini 错误嵌套在 error.message） */
export function upstreamErrorDetail(status: number, body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }

  const root = asRecord(parsed);
  const err = asRecord(root?.error) ?? root;
  const message =
    (typeof err?.message === "string" && err.message) ||
    (typeof err?.detail === "string" && err.detail) ||
    "";

  const text = message || body.replace(/\s+/g, " ").trim();
  const clipped = text.length > 400 ? `${text.slice(0, 400)}…` : text;
  return clipped || `上游返回 HTTP ${status}`;
}
