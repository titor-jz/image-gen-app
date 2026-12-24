/**
 * Zero-based 服务端提示词组装（标准 + 香蕉）。
 *
 * 任何模式/品牌/蒙版/图例前缀都只在这里生成；长度始终只量用户原文。
 */
import type { OutputFormat } from "./rules";

const STANDARD_LEGEND_HEADER = "参考图按上传顺序编号：";
const STANDARD_LEGEND_TAIL = "。提示词中的「图N」即指编号为图N的那张参考图。";
const GIF_PREFIX = "生成无缝循环的GIF动图：";
const GIF_SUFFIX = "，画面包含持续的循环动态动作，帧与帧之间连续变化";
const BANANA_LEGEND_TAIL = "。提示词里的「图N」指第N张图。\n\n";
const BRAND_TAIL = "；所有元素与文字必须严格遵循该规范。\n\n";
const MASK_PREFIX = "只修改蒙版白色区域覆盖的部分；蒙版黑色区域必须与原图完全一致。";

/** 用户原文长度（UTF-16 code unit 数），供客户端/服务端共用同一口径。 */
export function serverPromptLength(rawPrompt: string): number {
  return rawPrompt.length;
}

function legendLabels(labels: number[]): string {
  return labels.map((label, index) => "第" + (index + 1) + "张=图" + label).join("，");
}

/**
 * 标准模式：图例（≥2 张且标签数已由调用方核对）→ 主体句（位置 > 0 才加）
 * → GIF 包装（只包用户原文）→ 用户原文。
 *
 * refLabels 与图片数不一致的兼容处理由调用方负责：此时请传 labels: []，
 * 这样不会生成图例/主体句，但请求照常成功。
 */
export function assembleStandardPrompt(
  rawPrompt: string,
  opts: { labels: number[]; primaryRef: number | null; format: OutputFormat },
): string {
  const { labels, primaryRef, format } = opts;
  let legend = "";
  if (labels.length >= 2) {
    legend = STANDARD_LEGEND_HEADER + legendLabels(labels) + STANDARD_LEGEND_TAIL;

    let primaryNo: number | null = null;
    if (primaryRef !== null && primaryRef !== undefined && labels.includes(primaryRef)) {
      primaryNo = primaryRef;
    } else {
      const mentioned = Array.from(rawPrompt.matchAll(/图(\d+)/g), (match) => Number(match[1]));
      const distinct = Array.from(new Set(mentioned)).filter((n) => n >= 1 && n <= labels.length);
      if (distinct.length === 1) primaryNo = distinct[0];
    }
    const primaryPos = primaryNo !== null ? labels.indexOf(primaryNo) + 1 : 0;
    if (primaryPos > 0) {
      legend +=
        "本次只需要修改图" + primaryNo + "（第" + primaryPos + "张），其余参考图只作参考，保持原样不要修改。";
    }
  }

  const formatted =
    format === "gif" ? GIF_PREFIX + rawPrompt + GIF_SUFFIX : rawPrompt;
  return legend + formatted;
}

/**
 * 香蕉模式：图例 → 品牌规范 → 蒙版指令 → 用户原文。
 * 颜色不 trim（旧行为，带首尾空格的 #hex 不视为合法）；字体 trim 后非空才加入。
 */
export function assembleBananaPrompt(
  rawPrompt: string,
  opts: { labels: number[]; hasMask: boolean; brandColor?: string; brandFont?: string },
): string {
  const { labels, hasMask, brandColor, brandFont } = opts;
  let prefix = "";

  if (labels.length >= 1) {
    prefix +=
      "参考图共" + labels.length + "张，按顺序编号：" + legendLabels(labels) + BANANA_LEGEND_TAIL;
  }

  const bits: string[] = [];
  if (typeof brandColor === "string" && /^#[0-9a-f]{6}$/i.test(brandColor)) {
    bits.push("主色 " + brandColor.toUpperCase());
  }
  const font = typeof brandFont === "string" ? brandFont.trim() : "";
  if (font) bits.push("字体 " + font);
  if (bits.length > 0) {
    prefix += "品牌规范：" + bits.join("；") + BRAND_TAIL;
  }

  if (hasMask) prefix += MASK_PREFIX;
  return prefix + rawPrompt;
}

/** 创作须知：写什么 / 长度上限 / 禁止内容（从旧 lib/prompt-rules.ts 逐字迁移）。 */
export const PROMPT_GUIDE = {
  what:
    "写清「画什么、在什么场景、什么风格」：主体 + 动作/环境 + 风格/光线/画幅。一句话到几句话即可，越具体越接近你想要的画面。",
  forbidden: [
    "色情、裸露、性暗示",
    "暴力、血腥、自残、恐怖",
    "涉及未成年人的任何不当内容",
    "政治敏感人物、事件，或对国家象征的不当使用",
    "仇恨、歧视、侮辱特定群体",
    "真实人物肖像 / 名人形象（代言、误导性使用）",
    "违禁品、武器制造、毒品",
    "他人隐私信息（证件、住址、联系方式）",
  ],
  note: "以上为常见拒绝类别；上游服务商可能还有自己的审核词表，命中时会直接返回失败而不会出图。",
} as const;
