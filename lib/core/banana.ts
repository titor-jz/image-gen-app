/**
 * 香蕉（Gemini 原生 generateContent）纯逻辑：URL 根剥离、原生 URL 构造、请求体组装。
 *
 * 这里不碰网络，请求头、超时与错误映射留在 lib/server/generate.ts。
 */
import { ApiError } from "./errors";
import { bananaAspectRatio, type Quality } from "./rules";

/** banana 原生端点的 imageSize 不能带小写 q。 */
const BANANA_IMAGE_SIZE: Record<Quality, "1K" | "2K" | "4K"> = {
  "1k": "1K",
  "2k": "2K",
  "4k": "4K",
};

function parseBaseUrl(baseURL: string): URL {
  let url: URL;
  try {
    url = new URL(baseURL.trim());
  } catch {
    throw new ApiError("REQ_INVALID_UPSTREAM_URL", "baseURL 不是合法 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ApiError("REQ_INVALID_UPSTREAM_URL", "baseURL 仅支持 http(s)");
  }
  // URL 对象会把空查询/空片段序列化成空串，所以同时看原始输入里有没有 ? / #。
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(baseURL)) {
    throw new ApiError("REQ_INVALID_UPSTREAM_URL", "baseURL 不能带查询串、片段或凭据");
  }
  return url;
}

/**
 * 站点根：去掉末尾斜杠和最后一个精确的 /v1 路径段，保留站点子路径。
 * 例如 https://x.com/sub/v1/ -> https://x.com/sub。
 * 不猜 /api 之类的前缀，也不删（尚未识别的）/v1beta（交给调用方按需处理）。
 */
export function relayRootOf(baseURL: string): string {
  const url = parseBaseUrl(baseURL);
  let path = url.pathname.replace(/\/+$/, "");
  if (/\/v1$/i.test(path)) path = path.slice(0, -3);
  return url.origin + path;
}

/**
 * Gemini 原生端点：{root}/v1beta/models/{model}:generateContent。
 *
 * baseURL 已经是 /v1beta 时不能再拼一次；模型 id 的斜杠是路径分隔符
 * （如 google/gemini-3-pro），逐段 encode，保留 `/`。
 */
export function bananaNativeUrl(baseURL: string, model: string): string {
  parseBaseUrl(baseURL);
  const root = relayRootOf(baseURL).replace(/\/v1beta$/i, "");
  const rawModelPath = model.trim().replace(/^models\//, "");
  if (!rawModelPath) {
    throw new ApiError("REQ_BAD_FORMAT", "缺少模型名");
  }
  const modelPath = rawModelPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${root}/v1beta/models/${modelPath}:generateContent`;
}

export interface BananaPayloadInput {
  prompt: string;
  quality: Quality;
  size: string;
  transparent: boolean;
  svgLayer: boolean;
  refs: Array<{ mime: string; base64: string }>;
  mask?: { mime: string; base64: string };
}

/** 组装 Gemini 原生 generateContent 请求体（只接受服务端已经组装好的完整 prompt）。 */
export function buildBananaPayload(input: BananaPayloadInput): Record<string, unknown> {
  const parts: Array<Record<string, unknown>> = [{ text: input.prompt }];

  for (const ref of input.refs) {
    parts.push({ inlineData: { mimeType: ref.mime, data: ref.base64 } });
  }
  if (input.mask) {
    parts.push({
      inlineData: { mimeType: input.mask.mime, data: input.mask.base64 },
      imageMetadata: { referenceType: "MASK" },
    });
  }

  const imageConfig: Record<string, string> = {
    imageSize: input.svgLayer ? "1K" : BANANA_IMAGE_SIZE[input.quality],
  };
  const aspectRatio = bananaAspectRatio(input.size);
  if (aspectRatio) imageConfig.aspectRatio = aspectRatio;

  if (input.svgLayer) {
    // SVG 图层：强制 1K、不透明（不透传 transparent），带任务标记。
    imageConfig.task = "SVG_LAYERING";
  } else if (input.transparent) {
    imageConfig.background = "TRANSPARENT";
  }

  return {
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseModalities: ["IMAGE"],
      imageConfig,
    },
  };
}
