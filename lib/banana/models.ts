/**
 * 香蕉模式：识别 Gemini 系图像模型。
 *
 * 中转的模型命名不统一（`gemini-3-pro-image-preview`、`nano-banana`、
 * `google/imagen-4.0-generate` 都见过），所以按「特征词」判断而不是白名单：
 * - 名字里带 `nano-banana` / `banana`
 * - `gemini-*` 且带 `image`
 * - `imagen-*`
 *
 * 明确排除文本、向量、视频、语音类模型，避免把聊天模型塞进香蕉模式。
 */
const BANANA_RE = /nano[-_\s]?banana|banana/;
const GEMINI_IMAGE_RE = /^gemini[\w.-]*image/;
const IMAGEN_RE = /^imagen[\w.-]*/;
const EXCLUDE_RE = /embedding|veo|tts|audio|live|native-audio/;

function baseName(id: string): string {
  return (id.split("/").pop() || id).trim().toLowerCase();
}

export function isBananaImageModel(id: string): boolean {
  const name = baseName(id);
  if (!name || EXCLUDE_RE.test(name)) return false;
  return GEMINI_IMAGE_RE.test(name) || BANANA_RE.test(name) || IMAGEN_RE.test(name);
}

/**
 * 能力层级：只有 Nano Banana 3 支持透明/放大/SVG 图层/蒙版这些新能力；
 * 2.x、imagen、gemini-*-image 等只做基础生图。
 */
export type BananaTier = "full" | "basic";

const NANO_BANANA_MAJOR_RE = /nano[-_\s]?banana[-_\s.]?(\d+)/i;

export function bananaModelTier(id: string): BananaTier {
  const name = baseName(id);
  const match = NANO_BANANA_MAJOR_RE.exec(name);
  return match && Number(match[1]) === 3 ? "full" : "basic";
}

export type BananaFeatureId = "transparent" | "upscale" | "svg-layer" | "mask";

export interface BananaFeature {
  id: BananaFeatureId;
  label: string;
  hint: string;
}

/**
 * 香蕉模式的新增能力；全部只在 full 层级（Banana 3）开放。
 * 实测结论（见 docs/banana-mode/PLAN.md）：原生 UPSCALE 在本中转 400，
 * 所以 4K 是「重绘」不是放大；原生 MASK 可用（白色区域重画、黑色保留），
 * 局部重绘直接发 mask，不做客户端合成。
 */
export const BANANA_FEATURES: BananaFeature[] = [
  { id: "transparent", label: "透明 PNG", hint: "输出带 alpha 通道的 PNG" },
  { id: "upscale", label: "4K 重绘", hint: "原图当参考重出 4K 高清版（非无损放大）" },
  { id: "svg-layer", label: "SVG 图层", hint: "输出可编辑的矢量图层" },
  { id: "mask", label: "局部重绘", hint: "涂抹/框选区域，只重画该区域（上游原生蒙版）" },
];

export function bananaSupportsFeature(modelId: string): boolean {
  return bananaModelTier(modelId) === "full";
}

/** 从 `/models` 结果里挑出香蕉候选，保持上游顺序 */
export function pickBananaModelIds(ids: string[]): string[] {
  return ids.filter((id) => typeof id === "string" && isBananaImageModel(id));
}
