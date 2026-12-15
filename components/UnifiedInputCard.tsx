"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import { createPortal } from "react-dom";
import { X, Image as ImageIcon, Eraser, AtSign, Server, Wand2, Loader2, RotateCcw, Palette } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SelectChip } from "@/components/SelectChip";
import { PromptGuide } from "@/components/PromptGuide";
import { MAX_PROMPT_CHARS } from "@/lib/prompt-rules";
import { ACCEPTED_TYPES, validateAndCompress, toVerifiedDataUrl, type RefQuality } from "@/lib/reference-image";
import { useNodeBModels } from "@/hooks/useNodeBModels";
import { useAutoGrowTextarea } from "@/hooks/useAutoGrowTextarea";
import { TaskList } from "@/components/TaskList";
import { ColorPicker } from "@/components/ColorPicker";
import type { AspectRatio, GenerateMode, GenTask, ModelInfo, OutputFormat } from "@/lib/types";
import type { ApiProfile } from "@/lib/api-config-context";
import { capabilitySummary, type NodeSizeCapability } from "@/lib/node-size-capability";
import { upstreamSizeFor } from "@/lib/size-map";
import {
  BANANA_FEATURES,
  bananaModelTier,
  isBananaImageModel,
} from "@/lib/banana/models";

export interface ReferenceImage {
  id: string;
  name: string;
  base64: string;
  mimeType: string;
}

export type Quality = "1k" | "2k" | "4k";

export type { RefQuality } from "@/lib/reference-image";

interface UnifiedInputCardProps {
  prompt: string;
  onPromptChange: (v: string) => void;
  /** 工作模式：标准 / 香蕉（只面向 Gemini 图像模型） */
  mode: GenerateMode;
  onModeChange: (m: GenerateMode) => void;
  /** 香蕉模式透明背景（下发 imageConfig.background=TRANSPARENT，仅 Nano Banana 3 生效） */
  bananaTransparent?: boolean;
  onBananaTransparentChange?: (v: boolean) => void;
  /** 香蕉模式 SVG 图层（原生 SVG_LAYERING，返回 svg + png 两个结果） */
  bananaSvgLayer?: boolean;
  onBananaSvgLayerChange?: (v: boolean) => void;
  /** 品牌规范：主色 #RRGGBB 与字体名，拼进提示词前缀（仅香蕉模式） */
  bananaBrandColor?: string;
  onBananaBrandColorChange?: (v: string) => void;
  bananaBrandFont?: string;
  onBananaBrandFontChange?: (v: string) => void;
  referenceImages: ReferenceImage[];
  /** 输出格式（static=静图 / gif=动图）；gif 时仅列出支持动图的模型，且服务端注入动图指令 */
  outputFormat: OutputFormat;
  onOutputFormatChange: (f: OutputFormat) => void;
  /** 参考图清晰度模式：自动压缩 / 高清压缩 / 原图直传（选择持久化） */
  refQuality: RefQuality;
  onRefQualityChange: (q: RefQuality) => void;

  /** 当前节点各清晰度档的实测能力（被动学习自真实生成，未测过的档位不显示标记） */
  sizeCapability?: NodeSizeCapability | null;
  /**
   * 模型自动路由提示：选中模型不在激活节点、改为其他节点生成时传值。
   * 页头节点 chip 显示的是「激活节点」，而本次实际调用的是路由后的节点；
   * 不解释一句，两处名字不同就会被当成 bug。
   */
  routingHint?: { model: string; fromNode: string; toNode: string } | null;
  /** 探测该节点最高可用档位：传 undefined 不显示入口 */
  onProbeSize?: () => void;
  /** idle / confirm（再点一次才真跑）/ running */
  probeState?: "idle" | "confirm" | "running";

  /** 支持直接传新数组或函数式更新（批量上传并发追加时必须用函数式，避免旧闭包互相覆盖） */
  onReferenceImagesChange: React.Dispatch<React.SetStateAction<ReferenceImage[]>>;
  /**
   * 本轮要修改的参考图 id（点缩略图切换）。仅多张参考图时有意义：
   * 有值时上传全部参考图，并告知上游「只改这张，其余别动」。
   */
  primaryRefId?: string | null;
  onPrimaryRefChange?: (id: string | null) => void;
  /** 节点切换后新模型列表加载中（chip 显示加载提示，避免误以为旧列表可用） */
  modelsLoading?: boolean;
  /** 模型列表拉取失败原因（null=成功）；失败时 UI 显示兜底列表+重试入口 */
  modelsError?: string | null;
  /** 重拉模型列表（设置弹窗改完 Key 后也可用） */
  onReloadModels?: () => void;
  models: ModelInfo[];
  selectedModel: string;
  onModelChange: (m: string) => void;
  selectedSize: AspectRatio;
  onSizeChange: (s: AspectRatio) => void;
  selectedQuality: Quality;
  onQualityChange: (q: Quality) => void;
  selectedN: 1 | 2 | 3 | 4;
  onNChange: (n: 1 | 2 | 3 | 4) => void;
  /** 对比模式开关 */
  compareMode: boolean;
  onCompareModeChange: (on: boolean) => void;
  /** 对比模式第二个模型 */
  modelB: string;
  onModelBChange: (m: string) => void;
  /** 全部 API 节点配置与当前激活 id（对比模式选 B 侧线路用） */
  profiles: ApiProfile[];
  activeNodeId: string;
  /** 对比模式 B 侧节点 id（null = 跟随当前节点） */
  nodeBId: string | null;
  onNodeBChange: (id: string | null) => void;
  /** 全部会话任务（进行中 + 终态淡出期），用于渲染进度列表 */
  tasks: GenTask[];
  /** 取消单个任务 */
  onCancelTask: (id: string) => void;
  /** 超时任务续一轮轮询 */
  onResumeTask: (id: string) => void;
  /** 移除超时/残留任务行 */
  onDismissTask: (id: string) => void;
  onGenerate: () => void;
  /** 优化提示词：走节点上游的对话模型改写，结果回填输入框（见 app/api/optimize） */
  onOptimizePrompt: () => void;
  /** 改写请求进行中（按钮转 loading，防连点） */
  optimizeLoading?: boolean;
}

export const SIZES: { value: AspectRatio; label: string }[] = [
  { value: "auto", label: "自动" },
  { value: "1:1", label: "1:1" },
  { value: "16:9", label: "16:9" },
  { value: "9:16", label: "9:16" },
  { value: "4:3", label: "4:3" },
  { value: "3:4", label: "3:4" },
];

/** 输出格式选项：动图仅 gpt-image ≥2.6 支持（服务端会注入动图指令） */
export const OUTPUT_FORMATS: { value: OutputFormat; label: string }[] = [
  { value: "static", label: "静图" },
  { value: "gif", label: "GIF 动图" },
  { value: "svg", label: "SVG 矢量图" },
];

/** 工作模式选项：香蕉模式把模型目录收窄到 Gemini 图像模型 */
export const MODE_OPTIONS: { value: GenerateMode; label: string }[] = [
  { value: "standard", label: "标准" },
  { value: "banana", label: "香蕉" },
];

/** SVG 导出为 2.6 全家族能力（基础版/flare 实测均出真矢量），≥2.6 即可 */
function supportsSvg(modelId: string): boolean {
  const m = /gpt-image-(\d+)(?:\.(\d+))?/i.exec(modelId);
  if (!m) return false;
  return Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2] ?? 0) >= 6);
}

/** gpt-image ≥2.6 才可能支持动图输出；2.6 系里实测仅 flare/sunburst 变体出动画
 *  （基础版 2.6 同提示词实测只出静图），非 gpt-image 系一律按静图处理 */
function supportsAnimation(modelId: string): boolean {
  const m = /gpt-image-(\d+)(?:\.(\d+))?(?:-(flare|sunburst))?$/i.exec(modelId);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  if (major > 2 || (major === 2 && minor > 6)) return true; // 2.7+ 假定继承能力
  if (major === 2 && minor === 6) return Boolean(m[3]); // 基础版 2.6 实测静图，变体才动
  return false;
}
export const QUALITIES: { value: Quality; label: string }[] = [
  { value: "1k", label: "1K" },
  { value: "2k", label: "2K" },
  { value: "4k", label: "4K" },
];
/** 单次生成图片数量选项。值用 string 是为了复用 SelectChip<string> */
export const COUNTS: { value: string; label: string }[] = [
  { value: "1", label: "1张" },
  { value: "2", label: "2张" },
  { value: "3", label: "3张" },
  { value: "4", label: "4张" },
];

const MAX_COUNT = 8;

/** 品牌字体的常用候选（只是输入建议，仍可手填任意字体名；上游按名字理解，不保证精确匹配） */
const BRAND_FONT_PRESETS = [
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
];

export function UnifiedInputCard({
  prompt, onPromptChange, mode, onModeChange, referenceImages, onReferenceImagesChange,
  bananaTransparent, onBananaTransparentChange,
  bananaSvgLayer, onBananaSvgLayerChange,
  bananaBrandColor, onBananaBrandColorChange,
  bananaBrandFont, onBananaBrandFontChange,
  primaryRefId, onPrimaryRefChange,
  models, modelsLoading, modelsError, onReloadModels, selectedModel, onModelChange, selectedSize, onSizeChange,
  selectedQuality, onQualityChange, selectedN, onNChange,
  compareMode, onCompareModeChange, modelB, onModelBChange,
  outputFormat, onOutputFormatChange,
  profiles, activeNodeId, nodeBId, onNodeBChange,
  refQuality, onRefQualityChange,
  sizeCapability,
  routingHint,
  onProbeSize, probeState = "idle",
  tasks, onCancelTask, onResumeTask, onDismissTask,
  onGenerate, onOptimizePrompt, optimizeLoading,
}: UnifiedInputCardProps) {
  const [isDragging, setIsDragging] = useState(false);
  /** 整卡拖放：拖文件悬停在卡片任意位置时高亮（区别于小虚线框的 isDragging） */
  const [cardDragOver, setCardDragOver] = useState(false);
  const [imgError, setImgError] = useState<string | null>(null);
  /** 创作须知展开态（写什么/长度/禁止内容） */
  const [showGuide, setShowGuide] = useState(false);
  const [brandColorOpen, setBrandColorOpen] = useState(false);
  const [showMentions, setShowMentions] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionPos, setMentionPos] = useState(0);
  const [selectedMentionIdx, setSelectedMentionIdx] = useState(0);
  /** @ 弹窗用 portal + fixed 渲染，避免被卡片 overflow-hidden 裁剪 */
  const [mentionRect, setMentionRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // 优化后文本会变长，输入框跟着长高（超过 240px 转内部滚动）
  useAutoGrowTextarea(textareaRef, prompt, 240);

  // 对比模式跨节点：B 侧节点的模型列表按需拉取（hook 抽取，便于单独复用）
  const nodeBProfile = profiles.find((p) => p.id === nodeBId) ?? null;
  const { modelsB, isCrossNode } = useNodeBModels({
    compareMode,
    nodeBProfile,
    activeNodeId,
    modelB,
    onModelBChange,
  });
  const modelBOptions = isCrossNode && modelsB ? modelsB : models;

  // 按输出格式过滤模型：GIF 仅 flare/sunburst（基础版 2.6 实测静图）；
  // SVG 需 ≥2.6（全家族实测）；静图不限。无匹配型号时回退全量（避免死下拉）
  const requiredCapable =
    outputFormat === "gif" ? supportsAnimation : outputFormat === "svg" ? supportsSvg : null;
  // 香蕉模式先把目录收窄到 Gemini 图像模型，再套格式能力过滤
  const modeModels = mode === "banana" ? models.filter((m) => isBananaImageModel(m.id)) : models;
  const capableModels = requiredCapable ? modeModels.filter((m) => requiredCapable(m.id)) : modeModels;
  const selectableModels =
    capableModels.length > 0 ? capableModels : mode === "banana" ? modeModels : models;
  const capableModelB = requiredCapable ? modelBOptions.filter((m) => requiredCapable(m.id)) : modelBOptions;
  const selectableModelB = capableModelB.length > 0 ? capableModelB : modelBOptions;
  // 当前模型的香蕉能力层级：full = Nano Banana 3（新能力仅这一层有）
  const bananaTier = bananaModelTier(selectedModel);

  // 切换格式 / 切到香蕉模式后当前模型不适用时，自动切到第一个可用的型号
  useEffect(() => {
    if (mode !== "banana" && !requiredCapable) return;
    if (selectableModels.some((m) => m.id === selectedModel)) return;
    if (modelsLoading && models.length === 0) return;
    // 香蕉模式优先落到 Nano Banana 3（完整能力层），再退回目录里的第一个
    const preferred =
      mode === "banana"
        ? selectableModels.find((m) => bananaModelTier(m.id) === "full") ?? selectableModels[0]
        : selectableModels[0];
    if (preferred) onModelChange(preferred.id);
  }, [mode, requiredCapable, selectableModels, selectedModel, onModelChange, modelsLoading, models.length]);

  // 香蕉模式只做静图：GIF/SVG 是 gpt-image 的能力，带过去会让格式与模型互相打架
  useEffect(() => {
    if (mode === "banana" && outputFormat !== "static") onOutputFormatChange("static");
  }, [mode, outputFormat, onOutputFormatChange]);

  // 弹窗打开时锚定到 textarea 下方；滚动/缩放窗口时跟随。
  // 初始定位/复位经 rAF 异步执行，避免在 effect 体内同步 setState（级联渲染）
  useEffect(() => {
    const update = () => {
      const ta = textareaRef.current;
      if (!ta) return;
      const rect = ta.getBoundingClientRect();
      setMentionRect({ top: rect.bottom + 6, left: rect.left, width: Math.max(224, rect.width) });
    };
    const raf = requestAnimationFrame(() => {
      if (showMentions) update();
      else setMentionRect(null);
    });
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [showMentions]);

  const processFile = useCallback(async (file: File) => {
    setImgError(null);
    const result = await validateAndCompress(file, refQuality);
    if ("error" in result) { setImgError(result.error); return; }
    const dataUrl = await toVerifiedDataUrl(result.blob);
    if (!dataUrl) {
      // 解码失败（如 MIME 谎报的 HEIC）：直接拒收，避免列表里出现空白缩略图
      setImgError("无法读取这张图片，请换一张 JPG / PNG / WEBP");
      return;
    }
    // 函数式更新:批量多张并发处理时,闭包里的 referenceImages 是旧值,
    // 直接展开会互相覆盖,只留最后一张
    onReferenceImagesChange((prev) => [...prev, {
      id: `ref-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name, base64: dataUrl, mimeType: result.mime,
    }]);
  }, [onReferenceImagesChange, refQuality]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault(); setIsDragging(false); setCardDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    const remaining = MAX_COUNT - referenceImages.length;
    for (const file of files.slice(0, remaining)) processFile(file);
    if (files.length > remaining) setImgError(`最多上传 ${MAX_COUNT} 张`);
  }, [referenceImages.length, processFile]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    for (const item of e.clipboardData.items) {
      if (item.type.startsWith("image/")) { const file = item.getAsFile(); if (file) processFile(file); break; }
    }
  }, [processFile]);

  const removeImage = useCallback((id: string) => {
    const removedIdx = referenceImages.findIndex((img) => img.id === id);
    const next = referenceImages.filter((img) => img.id !== id);

    // 删图会让后面所有「图N」前移，而提示词是按序号解析的 ——
    // 所以直接把提示词里的序号一起前移，保证引用仍然指向同一张图。
    // 被删那张自己的引用没法自愈（没有别的图能顶上），保留原文由 toast 提醒核对。
    if (removedIdx >= 0 && /图\d+/.test(prompt)) {
      const rewritten = prompt.replace(/图(\d+)/g, (m, n) =>
        Number(n) - 1 > removedIdx ? `图${Number(n) - 1}` : m
      );
      if (rewritten !== prompt) {
        onPromptChange(rewritten);
        toast.info("提示词里的「图N」已跟着前移", {
          description: "引用关系没变；被删那张本身的引用请核对",
        });
      } else if (removedIdx < referenceImages.length - 1) {
        toast.info("提示词引用了刚删掉的那张图", {
          description: "它现在指向后面的图了，请核对",
        });
      }
    }

    onReferenceImagesChange(next);
  }, [referenceImages, onReferenceImagesChange, prompt, onPromptChange]);

  const filteredMentions = referenceImages
    .map((img, i) => ({ img, no: i + 1 }))
    .filter(({ img, no }) => {
      const q = mentionQuery.trim().toLowerCase();
      if (!q) return true;
      // 文件名和序号都能搜：输入「图2」或直接「2」都能定位到第 2 张
      return img.name.toLowerCase().includes(q) || `图${no}`.includes(q) || String(no) === q;
    });

  const insertMention = useCallback((img: ReferenceImage, no: number) => {
    // 插入**序号**而不是文件名：
    //  - 文件名可能很长，塞进提示词里把正文冲得没法读
    //  - 文件可能重名/互为前缀（产品图.png / 产品图2.png），按名字匹配根本无法
    //    判断你指的是哪张；序号天然唯一
    // 解析侧 resolveReferencedImages 本来就支持「图N」写法
    const tag = `@图${no} `;
    const textBefore = prompt.slice(0, mentionPos);
    const atIndex = textBefore.lastIndexOf("@");
    const beforeAt = atIndex >= 0 ? prompt.slice(0, atIndex) : prompt.slice(0, mentionPos);
    const afterCursor = prompt.slice(mentionPos);
    onPromptChange(beforeAt + tag + afterCursor);
    setShowMentions(false);
    setTimeout(() => { if (textareaRef.current) { const newPos = beforeAt.length + tag.length; textareaRef.current.focus(); textareaRef.current.setSelectionRange(newPos, newPos); } }, 0);
  }, [prompt, mentionPos, onPromptChange]);

  const handlePromptKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (showMentions && filteredMentions.length > 0) {
      if (e.key === "Escape") { setShowMentions(false); return; }
      if (e.key === "ArrowDown") { e.preventDefault(); setSelectedMentionIdx((p) => (p + 1) % filteredMentions.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setSelectedMentionIdx((p) => (p - 1 + filteredMentions.length) % filteredMentions.length); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); const pick = filteredMentions[selectedMentionIdx]; if (pick) insertMention(pick.img, pick.no); return; }
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onGenerate(); }
  }, [showMentions, filteredMentions, selectedMentionIdx, insertMention, onGenerate]);

  const handlePromptChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newValue = e.target.value;
    const cursorPos = e.target.selectionStart;
    const textBefore = newValue.slice(0, cursorPos);
    const atIndex = textBefore.lastIndexOf("@");
    if (atIndex !== -1) {
      const afterAt = textBefore.slice(atIndex + 1);
      if (!afterAt.includes(" ")) { setShowMentions(true); setMentionQuery(afterAt); setMentionPos(cursorPos); setSelectedMentionIdx(0); onPromptChange(newValue); return; }
    }
    setShowMentions(false);
    onPromptChange(newValue);
  }, [onPromptChange]);

  const isFull = referenceImages.length >= MAX_COUNT;

  const sizeLabel = SIZES.find((s) => s.value === selectedSize)?.label ?? selectedSize;

  // 当前「画幅 + 质量档」实际会请求的像素尺寸。
  // 走 upstreamSizeFor 而不是在这里拼：GIF 强制 1024×1024、auto 等规则都在 lib/size-map.ts，
  // 两处各写一份就会各说各话（之前这里硬编码过 "1024×1024"）。
  const requestSizeLabel = (() => {
    // 香蕉走原生 imageConfig.imageSize：像素由上游按画幅比例算，
    // 这里套 gpt-image 的像素表只会显示一个不存在的尺寸
    if (mode === "banana") return "分辨率由质量档决定";
    const raw = upstreamSizeFor(selectedSize, selectedQuality, outputFormat);
    return /^\d+x\d+$/.test(raw) ? raw.replace("x", "×") : "尺寸由模型定";
  })();
  // 每渲染只算一次（原来在 JSX 里调了两次）
  const capSummary = capabilitySummary(sizeCapability);

  return (
    <div
      className={`input-card relative overflow-hidden transition-slow ${cardDragOver ? "ring-2 ring-[color:var(--inst-accent)]" : ""}`}
      // 整卡拖放：只接管文件拖拽（types 含 Files），文字拖入文本框不受影响
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setCardDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        // 在卡片内部子元素间移动会冒泡 dragleave，只有真正离开卡片才取消高亮
        if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget as Node)) return;
        setCardDragOver(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        handleDrop(e);
      }}
    >
      {cardDragOver && (
        <div className="absolute inset-x-0 top-0 z-30 bg-[color:var(--inst-accent)] text-white text-xs text-center py-1.5 pointer-events-none animate-fade-in">
          松开鼠标，添加为参考图
        </div>
      )}

      {/* 三栏控制台：提示词 | 参数 | 生成。窄屏纵向堆叠。 */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_396px_172px]">

        {/* ── 1 · 提示词 ── */}
        <div className="p-5">
          <div className="mb-2 flex items-baseline gap-2.5">
            <span className="inst-label">提示词</span>
            <span
              className={`inst-mono text-[12px] ${
                prompt.length > MAX_PROMPT_CHARS * 0.9 ? "text-amber-600" : "text-muted-foreground"
              }`}
            >
              {prompt.length} / {MAX_PROMPT_CHARS}
            </span>
            {/* 提示词优化：走节点上游的对话模型改写（消耗少量额度）；连点可换一版，撤销在 toast 里 */}
            <button
              type="button"
              onClick={onOptimizePrompt}
              disabled={!prompt.trim() || optimizeLoading}
              title="用节点上游的对话模型改写提示词（消耗少量额度）"
              className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-[2px] px-1 font-[family-name:var(--inst-mono)] text-[12px] tracking-[0.08em] text-[color:var(--inst-accent)] transition-colors hover:text-foreground disabled:opacity-40 disabled:hover:text-[color:var(--inst-accent)]"
            >
              {optimizeLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Wand2 className="w-3.5 h-3.5" />
              )}
              {optimizeLoading ? "优化中…" : "优化提示词"}
            </button>
          </div>

          {/* 提示词输入 */}
          <div className="relative">
            <textarea
              ref={textareaRef}
              value={prompt}
              onChange={handlePromptChange}
              onKeyDown={handlePromptKeyDown}
              onPaste={handlePaste}
              placeholder="在此处拖入图片，并写入提示词"
              /* pr-7 给右上角「清空」按钮留位：优化后的长文本首行会跑到它下面 */
              className="w-full min-h-[100px] resize-none bg-transparent text-foreground text-base placeholder:text-muted-foreground/60 outline-none leading-relaxed pr-7"
              maxLength={MAX_PROMPT_CHARS}
              rows={4}
            />
            {prompt && (
              <Button
                variant="ghost"
                size="icon"
                className="absolute top-0 right-0 w-7 h-7 press transition-base"
                onClick={() => onPromptChange("")}
                aria-label="清空"
              >
                <Eraser className="w-3.5 h-3.5 text-muted-foreground" />
              </Button>
            )}
          </div>

          {/* 参考图行：缩略图 + 添加入口 + 压缩档位（从工具栏移到这里，语义归位） */}
          <div className="mt-3 flex flex-wrap items-center gap-2.5 border-t border-dashed border-border/70 pt-3">
            {referenceImages.map((img, i) => (
              (() => {
                // 多张参考图时才提供「改这张」的选择：单张不存在歧义
                const canPickPrimary = referenceImages.length >= 2 && Boolean(onPrimaryRefChange);
                const isPrimary = img.id === primaryRefId;
                const togglePrimary = canPickPrimary
                  ? () => onPrimaryRefChange?.(isPrimary ? null : img.id)
                  : undefined;
                return (
              <div
                key={img.id}
                className="animate-fade-up flex flex-col items-center gap-1"
                style={{ animationDelay: `${i * 30}ms` }}
              >
                {/* 外层不裁剪，删除按钮悬浮在缩略图右上角才能完整显示 */}
                <div className="relative group">
                  <div
                    className={`h-14 w-11 overflow-hidden rounded-[2px] border transition-base ${
                      isPrimary
                        ? "border-[color:var(--inst-accent)] ring-2 ring-[color:var(--inst-accent)] ring-offset-1 ring-offset-background"
                        : "border-[color:var(--inst-line-2)] hover:border-foreground"
                    }${canPickPrimary ? " cursor-pointer" : ""}`}
                    onClick={togglePrimary}
                    role={canPickPrimary ? "button" : undefined}
                    tabIndex={canPickPrimary ? 0 : undefined}
                    onKeyDown={
                      canPickPrimary
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              togglePrimary?.();
                            }
                          }
                        : undefined
                    }
                    title={
                      canPickPrimary
                        ? isPrimary
                          ? "点一下取消「这次只改这张」"
                          : "点一下设为本轮要修改的那张，其余参考图只作参考"
                        : undefined
                    }
                  >
                    <img
                      src={img.base64}
                      alt={img.name}
                      className="h-full w-full object-cover transition-slow group-hover:scale-110"
                    />
                  </div>

                  {/* 主体角标：与「图N」徽标分列左右，避免和删除钮挤在一起 */}
                  {isPrimary && (
                    <span className="pointer-events-none absolute top-0 left-0 rounded-br-[2px] bg-[color:var(--inst-accent)] px-1 text-[10px] leading-4 text-white">
                      改
                    </span>
                  )}

                  {/* 序号徽标：提示词里写的就是这个编号，必须看得见对应关系 */}
                  <span className="pointer-events-none absolute bottom-0 left-0 rounded-tr-[2px] bg-black/60 px-1 text-[10px] leading-4 tabular-nums text-white/90">
                    图{i + 1}
                  </span>
                  <button
                    type="button"
                    className="absolute -top-2 -right-2 flex h-6 w-6 items-center justify-center rounded-full bg-destructive text-white shadow-md ring-2 ring-background transition-base hover:bg-destructive/90 sm:-top-1.5 sm:-right-1.5"
                    onClick={() => removeImage(img.id)}
                    aria-label={`删除 ${img.name}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
                <span className="max-w-14 truncate text-xs text-muted-foreground" title={img.name}>
                  {img.name}
                </span>
              </div>
                );
              })()
            ))}

            {!isFull && (
              <>
                <button
                  type="button"
                  onDrop={handleDrop}
                  onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                  onDragLeave={(e) => { e.preventDefault(); setIsDragging(false); }}
                  onPaste={handlePaste}
                  className={`flex h-14 w-11 items-center justify-center rounded-[2px] border border-dashed transition-base ${
                    isDragging
                      ? "border-[color:var(--inst-accent)] bg-[color:var(--inst-accent-weak)]"
                      : "border-[color:var(--inst-line-2)] hover:border-foreground"
                  }`}
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="添加参考图"
                >
                  <ImageIcon className="w-4 h-4 text-muted-foreground" />
                </button>
              </>
            )}

            {/* 参考图清晰度：自动/高清/原图（选择持久化到用户设置） */}
            <SelectChip
              value={refQuality}
              onChange={onRefQualityChange}
              options={[
                { value: "auto", label: "自动压缩" },
                { value: "hd", label: "高清压缩" },
                { value: "original", label: "原图直传" },
              ]}
            />

            {/* 多张参考图时的用法提示：点缩略图即可声明「这次只改这张」，
                不需要在提示词里写编号，也不用担心模型改错哪张 */}
            {referenceImages.length >= 2 && onPrimaryRefChange && (
              <span className="text-xs text-muted-foreground">
                {primaryRefId
                  ? "已指定「改这张」，其余图只作参考"
                  : "点缩略图可指定「这次只改这张」"}
              </span>
            )}




            <span className="inst-label ml-auto hidden xl:inline">
              {referenceImages.length > 0
                ? `${referenceImages.length} / ${MAX_COUNT} 张参考`
                : "拖入或 ⌘V 粘贴"}
            </span>
          </div>

          {imgError && <p className="text-xs text-destructive mt-1 animate-fade-in">{imgError}</p>}
        </div>

        {/* ── 2 · 参数 ── */}
        <div className="border-t border-border/70 p-5 lg:border-t-0 lg:border-l">
          <div className="flex flex-col gap-3.5">
            {/* 模式：标准 / 香蕉。香蕉只面向 Gemini 图像模型，新能力仅 Nano Banana 3 */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="inst-label w-9 shrink-0">模式</span>
              <div className="flex overflow-hidden rounded-[2px] border border-border/80">
                {MODE_OPTIONS.map((option) => {
                  const active = mode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => onModeChange(option.value)}
                      aria-pressed={active}
                      className={`px-3 py-0.5 text-[11px] tracking-wide transition-colors ${
                        active
                          ? "bg-[color:var(--inst-accent)] text-white"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
              {mode === "banana" && (
                <>
                  <span className="inst-label min-w-0 truncate text-muted-foreground">
                    仅 Gemini 图像模型
                  </span>
                  {process.env.NODE_ENV !== "production" && (
                    <a
                      href="/banana-probe"
                      className="inst-label ml-auto shrink-0 underline decoration-dotted underline-offset-2 hover:text-foreground"
                    >
                      能力探测 →
                    </a>
                  )}
                </>
              )}
            </div>

            {/* 张数：四个刻度位，当前值点亮仪器橙 */}
            <div className="flex items-center gap-3">
              <span className="inst-label w-9 shrink-0">张数</span>
              <div className="flex gap-2">
                {COUNTS.map((c) => {
                  const n = Number(c.value) as 1 | 2 | 3 | 4;
                  const countDisabled = compareMode || mode === "banana";
                  const on = !countDisabled && selectedN === n;
                  return (
                    <button
                      key={c.value}
                      type="button"
                      className="inst-dot"
                      data-on={on}
                      disabled={countDisabled}
                      onClick={() => onNChange(n)}
                      aria-pressed={on}
                      title={
                        mode === "banana"
                          ? "香蕉模式每次只生成 1 张"
                          : compareMode
                            ? "对比模式下每个模型固定 1 张"
                            : `${n} 张`
                      }
                    >
                      {c.value}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 画幅 + 质量：GIF 模式下画幅禁用（上游动图管线挑剔尺寸，统一 1024x1024，
                输出画幅由模型自定），质量不受限（实测 low/high 均可动画）。
                这一行元素较多（画幅/分辨率/质量/能力/探测），窄屏允许换行避免横向溢出 */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="inst-label w-9 shrink-0">画幅</span>
              <SelectChip
                value={selectedSize}
                onChange={onSizeChange}
                options={SIZES}
                disabled={outputFormat === "gif"}
                disabledTitle="动图尺寸由模型自定"
              />
              {/* 该画幅 + 质量档下实际会请求多少像素：换档位时数字跟着变，
                  「档位名」和「真实产出」对不上时能当场看出来 */}
              <span className="inst-label shrink-0 tabular-nums text-muted-foreground" title="当前画幅与质量档下实际请求的像素尺寸">
                {requestSizeLabel}
              </span>
              <span className="inst-label shrink-0">质量</span>
              <SelectChip
                value={selectedQuality}
                onChange={onQualityChange}
                options={QUALITIES}
                disabled={mode === "banana" && bananaSvgLayer}
                disabledTitle="SVG 图层固定按 1K 画布基准生成"
              />
              {/* 能力用文字概括，不用勾/叉：下拉里的勾会和「当前选中项」的勾混淆。
                  分辨率是包含关系，「可用至 X」本身就表达了更低档也可用。 */}
              {capSummary && (
                <span className="inst-label shrink-0" title="由真实生成的出图尺寸得出；带「推断」的是从相邻档位推出来的，未实测">
                  {capSummary}
                </span>
              )}
              {/* 该节点在所选档位上的实测结论：有据可依地提醒，而不是拦着用户不让点 */}
              {sizeCapability?.[selectedQuality]?.state === "degraded" && (
                <span
                  className="inst-label shrink-0"
                  title={
                    sizeCapability?.[selectedQuality]?.inferred
                      ? "由相邻档位推断，该档未实测"
                      : "实测出图明显小于该档应有尺寸"
                  }
                >
                  {sizeCapability?.[selectedQuality]?.inferred
                    ? "该节点此档可能出图偏小"
                    : "该节点此档出图偏小"}
                </span>
              )}
              {/* 探测：真跑最多 3 次生成，从 4K 往下试到能用为止。二次点击才执行，防误触花钱 */}
              {onProbeSize && (
                <button
                  type="button"
                  onClick={onProbeSize}
                  disabled={probeState === "running"}
                  title="真实生成最多 3 次：从 4K 往下试，遇到能用的档位就停"
                  className={`inst-label shrink-0 underline decoration-dotted underline-offset-2 transition-base hover:text-foreground ${
                    probeState === "confirm" ? "text-[color:var(--inst-accent)]" : ""
                  } ${probeState === "running" ? "opacity-60" : ""}`}
                >
                  {probeState === "running"
                    ? "探测中…"
                    : probeState === "confirm"
                    ? "确认？最多 3 次生成"
                    : "探测档位"}
                </button>
              )}
              {sizeCapability?.[selectedQuality]?.state === "unsupported" && (
                <span className="inst-label shrink-0 text-[color:var(--inst-accent)]" title={sizeCapability?.[selectedQuality]?.inferred ? "由更低档失败推断，未实测" : "上一轮该档被上游拒绝"}>
                  {sizeCapability?.[selectedQuality]?.inferred ? "该节点可能不支持此档" : "该节点此档失败过"}
                </span>
              )}
            </div>

            {/* 输出格式：动图仅 2.6 系支持，选中后模型下拉只留可动图的型号。
                香蕉模式只做静图（GIF/SVG 是 gpt-image 的能力），整行隐藏 */}
            {mode !== "banana" && (
            <div className="flex items-center gap-3">
              <span className="inst-label w-9 shrink-0">格式</span>
              <SelectChip value={outputFormat} onChange={onOutputFormatChange} options={OUTPUT_FORMATS} />
              {outputFormat === "gif" && (
                <span
                  className="inst-label text-muted-foreground"
                  title="服务端会自动在提示词前后加动图与循环动作指令，历史里仍保留你的原文。注意：写实人像题材上游不支持生成动图（会得到静图），建议卡通/插画/动物等题材"
                >
                  已自动加动图与循环动作指令 · 写实人像不支持
                </span>
              )}
              {outputFormat === "svg" && (
                <span
                  className="inst-label text-muted-foreground"
                  title="已透传 SVG 输出参数，画幅即画布比例（viewBox）。适合图标/Logo/扁平插画。注意：官方模型仅支持纯文字生成 SVG（图生图端点不支持 SVG、不接受参考图），写实照片类内容也不适合矢量风格"
                >
                  已透传 SVG 输出 · 画幅即画布比例 · 仅纯文字
                </span>
              )}
            </div>
            )}

            {/* 模型 */}
            <div className="flex items-center gap-3">
              <span className="inst-label w-9 shrink-0">模型</span>
              <div className="min-w-0 flex-1">
                {/* 节点切换后加载中显示提示，避免误用旧节点模型列表 */}
                <SelectChip
                  value={selectedModel}
                  onChange={onModelChange}
                  options={selectableModels.map((m) => ({ value: m.id, label: m.name }))}
                  displayLabel={
                    modelsLoading && models.length === 0
                      ? "模型加载中…"
                      : mode === "banana" && selectableModels.length === 0
                      ? "无 Gemini 图像模型"
                      : undefined
                  }
                />
              </div>
            </div>

            {/* 香蕉能力：旧 Gemini / imagen 只做基础生图，新能力只认 Nano Banana 3 */}
            {mode === "banana" && (
              <div className="self-start pl-12 space-y-1.5">
                {selectableModels.length === 0 && !modelsLoading ? (
                  <p className="text-xs text-destructive">
                    当前节点的模型列表里没有 Gemini 图像模型：先去{" "}
                    <a className="underline" href="/banana-probe">
                      能力探测
                    </a>{" "}
                    看节点有没有开这些模型，或在设置里补模型 id。
                  </p>
                ) : (
                  <>
                    <p className="text-[11px] text-muted-foreground">
                      {bananaTier === "full"
                        ? "Nano Banana 3 · 新能力层（透明 / 4K 重绘 / SVG 图层 / 局部重绘）"
                        : "基础生图层 · 透明、4K 重绘、SVG 图层、局部重绘仅 Nano Banana 3 支持"}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {BANANA_FEATURES.map((feature) => (
                        <span
                          key={feature.id}
                          title={
                            bananaTier === "full"
                              ? feature.hint
                              : "仅 Nano Banana 3 支持"
                          }
                          className={`rounded-full border px-2 py-[1px] text-[11px] ${
                            bananaTier === "full"
                              ? "border-border text-[color:var(--inst-accent)]"
                              : "border-border/70 text-muted-foreground/60"
                          }`}
                        >
                          {feature.label}
                        </span>
                      ))}
                    </div>
                    {/* 透明背景 / SVG 图层：两条原生支线，只有 Nano Banana 3 认 */}
                    {bananaTier === "full" && (
                      <div className="flex flex-wrap gap-1.5">
                        {onBananaTransparentChange && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={Boolean(bananaTransparent)}
                            onClick={() => {
                              const next = !bananaTransparent;
                              onBananaTransparentChange(next);
                              // 与 SVG 图层互斥：上游组合下发只回位图，打开一个就关掉另一个
                              if (next) onBananaSvgLayerChange?.(false);
                            }}
                            title="透明背景：下发 imageConfig.background=TRANSPARENT，输出带 alpha 的 PNG。实测 4K 透明约 50s，比不透明慢"
                            className={`rounded-full border px-2.5 py-[1px] text-[11px] transition-colors ${
                              bananaTransparent
                                ? "border-[color:var(--inst-accent)] text-[color:var(--inst-accent)]"
                                : "border-border text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            透明背景 {bananaTransparent ? "开" : "关"}
                          </button>
                        )}
                        {onBananaSvgLayerChange && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={Boolean(bananaSvgLayer)}
                            onClick={() => {
                              const next = !bananaSvgLayer;
                              onBananaSvgLayerChange(next);
                              // 与透明背景互斥：SVG 图层模式下上游不认透明背景
                              if (next) onBananaTransparentChange?.(false);
                            }}
                            title="SVG 图层：下发原生 imageConfig.task=SVG_LAYERING，一次返回可编辑 SVG + PNG 预览（实测 50~66s、SVG 6~12MB）。与透明背景互斥"
                            className={`rounded-full border px-2.5 py-[1px] text-[11px] transition-colors ${
                              bananaSvgLayer
                                ? "border-[color:var(--inst-accent)] text-[color:var(--inst-accent)]"
                                : "border-border text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            SVG 图层 {bananaSvgLayer ? "开" : "关"}
                          </button>
                        )}
                      </div>
                    )}
                    {/* 品牌规范：色值/字体写进提示词前缀（原生 API 没有这两个字段），
                        留空不注入，避免污染普通生图 */}
                    {bananaTier === "full" && (onBananaBrandColorChange || onBananaBrandFontChange) && (
                      <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        {onBananaBrandColorChange && (
                          <>
                            <label className="inline-flex items-center gap-1">
                              主色
                              <input
                                value={bananaBrandColor ?? ""}
                                onChange={(e) => onBananaBrandColorChange(e.target.value)}
                                placeholder="#BB800C"
                                title="十六进制品牌主色，例如 #BB800C；格式不对不会下发"
                                className="w-24 rounded border border-border bg-transparent px-1.5 py-[1px] font-mono text-[11px] text-foreground outline-none focus:border-[color:var(--inst-accent)]"
                              />
                            </label>
                            <button
                              type="button"
                              onClick={() => setBrandColorOpen((v) => !v)}
                              aria-label="打开取色器"
                              aria-expanded={brandColorOpen}
                              title="打开取色器"
                              className="flex h-5 w-5 shrink-0 items-center justify-center rounded border border-border transition-transform hover:scale-110"
                              style={{
                                backgroundColor: /^#[0-9a-f]{6}$/i.test(bananaBrandColor ?? "")
                                  ? bananaBrandColor
                                  : undefined,
                              }}
                            >
                              {/* 没设色值时显示调色盘图标，避免一个白色小方块看起来像坏掉的色块 */}
                              {!/^#[0-9a-f]{6}$/i.test(bananaBrandColor ?? "") && (
                                <Palette className="h-3 w-3 text-muted-foreground" />
                              )}
                            </button>
                          </>
                        )}
                        {bananaBrandColor &&
                          !/^#[0-9a-f]{6}$/i.test(bananaBrandColor) && (
                            <span className="text-[10px] text-destructive">
                              色值需 #RRGGBB，否则不会下发
                            </span>
                          )}
                        {onBananaBrandFontChange && (
                          <label className="inline-flex items-center gap-1">
                            字体
                            <input
                              value={bananaBrandFont ?? ""}
                              onChange={(e) => onBananaBrandFontChange(e.target.value)}
                              placeholder="Noto Sans SC"
                              list="banana-brand-fonts"
                              title="品牌字体名：模型重排图中文字时会按这个名字指定字体"
                              className="w-32 rounded border border-border bg-transparent px-1.5 py-[1px] text-[11px] text-foreground outline-none focus:border-[color:var(--inst-accent)]"
                            />
                            {/* 常用字体候选：只是建议，仍可手填任意字体名 */}
                            <datalist id="banana-brand-fonts">
                              {BRAND_FONT_PRESETS.map((font) => (
                                <option key={font} value={font} />
                              ))}
                            </datalist>
                          </label>
                        )}
                      </div>
                      {brandColorOpen && onBananaBrandColorChange && (
                        <ColorPicker
                          value={bananaBrandColor ?? ""}
                          onChange={onBananaBrandColorChange}
                          onClose={() => setBrandColorOpen(false)}
                        />
                      )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* 模型自动路由：页头 chip 是「激活节点」，实际生成会换节点，必须先说清 */}
            {routingHint && (
              <p className="self-start pl-12 text-xs text-muted-foreground">
                <b className="font-normal text-foreground">{routingHint.fromNode}</b>
                {" 没有这个模型，本次将使用 "}
                <b className="font-normal text-foreground">{routingHint.toNode}</b>
              </p>
            )}

            {/* 模型列表拉取失败：不再静默吞掉，给出原因与重试入口 */}
            {modelsError && !modelsLoading && (
              <button
                type="button"
                onClick={onReloadModels}
                className="self-start inline-flex items-center gap-1.5 pl-12 text-xs text-destructive transition-colors hover:text-foreground"
                title={modelsError}
              >
                <RotateCcw className="h-3 w-3" />
                模型列表获取失败：{modelsError}（点按重试）
              </button>
            )}

            {/* 对比开关 */}
            <div className="flex items-center gap-3">
              <span className="inst-label w-9 shrink-0">对比</span>
              <button
                type="button"
                className={`inst-toggle ${mode === "banana" ? "cursor-not-allowed opacity-40" : ""}`}
                data-on={compareMode}
                onClick={() => onCompareModeChange(!compareMode)}
                aria-pressed={compareMode}
                disabled={mode === "banana"}
                title={mode === "banana" ? "香蕉模式只对 Gemini 模型，不做跨模型对比" : undefined}
              >
                <i className="pip" />
                {compareMode ? "已开启" : "关闭"}
              </button>

              {/* 跨节点对比时的提示徽标：B 侧走独立线路 */}
              {compareMode && isCrossNode && nodeBProfile && (
                <span
                  className="inst-label flex min-w-0 items-center gap-1 text-foreground"
                  title={`对比线路 B：${nodeBProfile.baseUrl}`}
                >
                  <Server className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{nodeBProfile.name || "未命名节点"}</span>
                </span>
              )}
            </div>

            {/* 对比模式：B 模型 / B 节点（跨线路对比） */}
            {compareMode && (
              <div className="flex flex-col gap-3 border-t border-dashed border-border/70 pt-3">
                <div className="flex items-center gap-3">
                  <span className="inst-label w-9 shrink-0">B 模型</span>
                  <div className="min-w-0 flex-1">
                    {/* 跨节点时列表来自节点 B 的 /api/models */}
                    <SelectChip
                      value={modelBOptions.some((m) => m.id === modelB) ? modelB : (modelBOptions[0]?.id ?? "")}
                      onChange={onModelBChange}
                      options={selectableModelB.map((m) => ({ value: m.id, label: m.name }))}
                    />
                  </div>
                </div>
                {profiles.length > 1 && (
                  <div className="flex items-center gap-3">
                    <span className="inst-label w-9 shrink-0">B 线路</span>
                    <div className="min-w-0 flex-1">
                      <SelectChip
                        value={nodeBId ?? activeNodeId}
                        onChange={(id) => onNodeBChange(id === activeNodeId ? null : id)}
                        options={[
                          { value: activeNodeId, label: "同当前节点" },
                          ...profiles
                            .filter((p) => p.id !== activeNodeId)
                            .map((p) => ({ value: p.id, label: p.name || "未命名节点" })),
                        ]}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* ── 3 · 生成 ── */}
        <div className="flex flex-col justify-between gap-4 border-t border-border/70 bg-[color:var(--inst-sunken)] p-5 lg:border-t-0 lg:border-l">
          <div>
            <div className="inst-label">本次</div>
            <div className="mt-1.5 inst-mono text-[15px] leading-relaxed text-foreground">
              {compareMode ? "2 张（对比）" : `${selectedN} 张`}
            </div>
            <div className="mt-0.5 inst-mono text-[12px] text-muted-foreground">
              {mode === "banana" && bananaSvgLayer ? "1K" : selectedQuality.toUpperCase()} · {sizeLabel}
            </div>
          </div>

          <div>
            <button
              type="button"
              onClick={onGenerate}
              disabled={!prompt.trim()}
              className="btn-go"
            >
              生成
            </button>
            <button
              type="button"
              onClick={() => setShowGuide((v) => !v)}
              className="inst-label mt-2 flex h-8 w-full items-center justify-center transition-colors hover:text-foreground"
              aria-expanded={showGuide}
            >
              {showGuide ? "收起须知" : "创作须知"}
            </button>
          </div>
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_TYPES.join(",")}
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          const remaining = MAX_COUNT - referenceImages.length;
          for (const file of files.slice(0, remaining)) processFile(file);
          e.target.value = "";
        }}
      />

      {/* 创作须知：展开后横跨整块面板 */}
      {showGuide && (
        <div className="animate-fade-in border-t border-border/70 px-5 py-4">
          <PromptGuide />
        </div>
      )}

      {/* @ 提及建议：portal 到 body + fixed 定位，避免被卡片 overflow-hidden 裁剪导致图片多时看不到 */}
      {showMentions && filteredMentions.length > 0 && mentionRect && createPortal(
        <div
          className="fixed z-[60] overflow-hidden rounded-[3px] border border-border bg-popover shadow-xl animate-fade-up"
          style={{ top: mentionRect.top, left: mentionRect.left, width: mentionRect.width }}
        >
          <div className="px-3 py-1.5 text-xs text-muted-foreground border-b border-border flex items-center gap-1.5">
            <AtSign className="w-3 h-3" /> 选择参考图片（{filteredMentions.length} 张）
          </div>
          <div className="max-h-64 overflow-y-auto scrollbar-thin">
            {filteredMentions.map(({ img, no }, idx) => (
              <button key={img.id}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left transition-base ${idx === selectedMentionIdx ? "bg-accent" : "hover:bg-accent/60"}`}
                onClick={() => insertMention(img, no)} onMouseEnter={() => setSelectedMentionIdx(idx)}>
                <img src={img.base64} alt={img.name} className="w-9 h-9 rounded-[2px] object-cover flex-shrink-0 border border-border/60" />
                {/* 插入的是序号，所以把序号摆在最显眼的位置；文件名退到次要位置做辨识 */}
                <span className="shrink-0 rounded-[2px] border border-[color:var(--inst-line-2)] px-1 text-[11px] tabular-nums">图{no}</span>
                <span className="truncate flex-1 text-muted-foreground">{img.name}</span>
              </button>
            ))}
          </div>
        </div>,
        document.body
      )}

      <TaskList
        tasks={tasks}
        onCancelTask={onCancelTask}
        onResumeTask={onResumeTask}
        onDismissTask={onDismissTask}
        className="border-t border-border/70 px-5 py-3"
      />

    </div>
  );
}
