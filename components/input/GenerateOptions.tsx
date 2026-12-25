"use client";

import * as React from "react";
import { RotateCcw, Server } from "lucide-react";
import { SelectChip } from "@/components/controls/SelectChip";
import type { ModelInfo } from "@/lib/client/catalog";
import type { SizeTier } from "@/lib/client/capabilities";
import { pickFallbackModel, requestSizeLabel, selectableModelsB, selectableModelsFor, selectableOutputFormats } from "@/lib/client/input-options";
import { profileMatchesMode } from "@/lib/client/routing";
import type { ApiProfile, NodeSizeCapability } from "@/lib/client/storage";
import {
  COUNTS,
  MODE_OPTIONS,
  OUTPUT_FORMATS,
  QUALITIES,
  SIZES,
  type AspectRatio,
  type GenerateMode,
  type OutputFormat,
  type Quality,
} from "@/lib/core/rules";

export type GenerateOptionsProps = {
  mode: GenerateMode; onModeChange: (m: GenerateMode) => void; n: 1 | 2 | 3 | 4; onNChange: (n: 1 | 2 | 3 | 4) => void;
  size: AspectRatio; onSizeChange: (s: AspectRatio) => void; quality: Quality; onQualityChange: (q: Quality) => void;
  outputFormat: OutputFormat; onOutputFormatChange: (f: OutputFormat) => void; model: string; onModelChange: (id: string) => void;
  models: ModelInfo[]; modelsLoading: boolean; modelsError?: string | null; onReloadModels: () => void;
  modelsB?: ModelInfo[] | null; isCrossNode?: boolean; compareMode: boolean; onCompareModeChange: (on: boolean) => void;
  modelB: string; onModelBChange: (id: string) => void; nodeBId: string; onNodeBIdChange: (id: string) => void;
  profiles: ApiProfile[]; activeId: string; nodeBProfile?: ApiProfile | null; sizeCapability: Partial<Record<SizeTier, NodeSizeCapability>>;
  capSummary: string; probeState: "idle" | "confirm" | "running"; onProbeSize: () => void;
  bananaOptions?: React.ReactNode; promptEmpty: boolean; onGenerate: () => void;
  bananaSvgLayer?: boolean;
  /** 三栏控制台把「汇总 + 生成」放到右栏时，由外部渲染，中栏不重复。 */
  hideAction?: boolean;
};

function GenerateOptionsImpl({
  mode, onModeChange,
  n, onNChange,
  size, onSizeChange,
  quality, onQualityChange,
  outputFormat, onOutputFormatChange,
  model, onModelChange,
  models, modelsLoading, modelsError, onReloadModels,
  modelsB, isCrossNode = false,
  compareMode, onCompareModeChange,
  modelB, onModelBChange,
  nodeBId, onNodeBIdChange,
  profiles, activeId, nodeBProfile,
  sizeCapability,
  capSummary,
  probeState, onProbeSize,
  bananaOptions,
  promptEmpty, onGenerate,
  bananaSvgLayer = false,
  hideAction = false,
}: GenerateOptionsProps): React.ReactElement {
  const selectable = React.useMemo(() => selectableModelsFor(models, mode, outputFormat), [models, mode, outputFormat]);
  const formats = React.useMemo(() => selectableOutputFormats(models, mode), [models, mode]);
  const selectableB = React.useMemo(() => selectableModelsB(models, modelsB, isCrossNode, outputFormat), [models, modelsB, isCrossNode, outputFormat]);
  const modeProfiles = profiles.filter((profile) => profileMatchesMode(profile, mode)); const countDisabled = compareMode;
  const loadingEmpty = modelsLoading && models.length === 0;
  const modelPlaceholder = loadingEmpty
    ? "模型加载中…"
    : selectable.length === 0
      ? (mode === "banana" ? "无 Gemini 图像模型" : "无可用 GPT 模型")
      : undefined;

  // Fix an unavailable format first; then reconcile the model exactly once.
  React.useEffect(() => {
    if (modelsLoading) return;
    if (!formats.includes(outputFormat)) { onOutputFormatChange("static"); return; }
    if (selectable.some((option) => option.id === model)) return;
    const fallback = pickFallbackModel(selectable, mode);
    if (fallback) onModelChange(fallback);
  }, [modelsLoading, formats, outputFormat, onOutputFormatChange, selectable, model, mode, onModelChange]);

  function chooseMode(next: GenerateMode) {
    onModeChange(next);
    if (next === "banana") {
      onCompareModeChange(false);
      if (outputFormat !== "static") onOutputFormatChange("static");
    }
  }

  const capability = sizeCapability[quality];
  const sizeLabel = SIZES.find((item) => item.value === size)?.label ?? size;
  const bModelOptions = selectableB.map((option) => ({ value: option.id, label: option.name }));
  const bModelValue = bModelOptions.some((option) => option.value === modelB)
    ? modelB
    : (bModelOptions[0]?.value ?? "");
  const bNodeValue = nodeBId || activeId;

  React.useEffect(() => {
    if (nodeBId && !profiles.some((profile) => profile.id === nodeBId && profileMatchesMode(profile, mode))) onNodeBIdChange("");
    if (compareMode && mode !== "banana" && modelB !== bModelValue) onModelBChange(bModelValue);
  }, [compareMode, mode, bModelValue, modelB, onModelBChange, nodeBId, profiles, onNodeBIdChange]);

  return (
    <div className="flex flex-col gap-3.5">
      {/* 模式 */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="inst-label w-9 shrink-0">模式</span>
        <div className="flex overflow-hidden rounded-[2px] border border-border/80">
          {MODE_OPTIONS.map((option) => {
            const active = mode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => chooseMode(option.value)}
                aria-pressed={active}
                className={`px-3 py-0.5 text-[11px] tracking-wide transition-colors ${
                  active
                    ? "bg-[color:var(--inst-accent)] text-white"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {option.value === "banana" ? <span aria-hidden="true">🍌 </span> : null}{option.label}
              </button>
            );
          })}
        </div>
        {mode !== "banana" && <span className="inst-label min-w-0 truncate text-muted-foreground">仅 GPT 图像模型</span>}
        {mode === "banana" && (
          <>
            <span className="inst-label min-w-0 truncate text-muted-foreground">仅 Gemini 图像模型</span>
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

      {/* 张数 */}
      {mode !== "banana" && (
      <div className="flex items-center gap-3">
        <span className="inst-label w-9 shrink-0">张数</span>
        <div className="flex gap-2">
          {COUNTS.map((count) => {
            const value = Number(count.value) as 1 | 2 | 3 | 4;
            const on = !countDisabled && n === value;
            return (
              <button
                key={count.value}
                type="button"
                className="inst-dot"
                data-on={on}
                disabled={countDisabled}
                onClick={() => onNChange(value)}
                aria-pressed={on}
                title={
                  compareMode ? "对比模式下每个模型固定 1 张" : `${value} 张`
                }
              >
                {count.value}
              </button>
            );
          })}
        </div>
      </div>
      )}

      {/* 画幅 + 质量 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <SelectChip
          label="画幅"
          value={size}
          onChange={onSizeChange}
          options={SIZES}
          disabled={outputFormat === "gif"}
          title={outputFormat === "gif" ? "动图尺寸由模型自定" : undefined}
        />
        <span
          className="inst-label shrink-0 tabular-nums text-muted-foreground"
          title="当前画幅与质量档下实际请求的像素尺寸"
        >
          {requestSizeLabel(mode, size, quality, outputFormat)}
        </span>
        <SelectChip
          label="质量"
          value={quality}
          onChange={onQualityChange}
          options={QUALITIES}
          disabled={mode === "banana" && Boolean(bananaSvgLayer)}
          title={mode === "banana" && bananaSvgLayer ? "SVG 图层固定按 1K 画布基准生成" : undefined}
        />
        {capSummary && (
          <span
            className="inst-label shrink-0"
            title="由真实生成的出图尺寸得出；带「推断」的是从相邻档位推出来的，未实测"
          >
            {capSummary}
          </span>
        )}
        {capability?.status === "degraded" && (
          <span
            className="inst-label shrink-0"
            title={capability.inferred ? "由相邻档位推断，该档未实测" : "实测出图明显小于该档应有尺寸"}
          >
            {capability.inferred ? "该节点此档可能出图偏小" : "该节点此档出图偏小"}
          </span>
        )}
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
        {capability?.status === "unsupported" && (
          <span
            className="inst-label shrink-0 text-[color:var(--inst-accent)]"
            title={capability.inferred ? "由更低档失败推断，未实测" : "上一轮该档被上游拒绝"}
          >
            {capability.inferred ? "该节点可能不支持此档" : "该节点此档失败过"}
          </span>
        )}
      </div>

      {/* 格式：香蕉模式只做静图 */}
      {mode !== "banana" && (
        <div className="flex flex-wrap items-center gap-3">
          <SelectChip
            label="格式"
            value={outputFormat}
            onChange={onOutputFormatChange}
            options={OUTPUT_FORMATS.filter((option) => formats.includes(option.value))}
          />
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
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <SelectChip
            label="模型"
            value={model}
            onChange={onModelChange}
            options={selectable.map((option) => ({ value: option.id, label: option.name }))}
            placeholder={modelPlaceholder}
            className="w-full"
          />
        </div>
      </div>
      {mode === "banana" && bananaOptions ? bananaOptions : null}


      {modelsError && !modelsLoading && (
        <button
          type="button"
          onClick={onReloadModels}
          className="self-start inline-flex items-center gap-1.5 text-xs text-destructive transition-colors hover:text-foreground"
          title={modelsError}
        >
          <RotateCcw className="h-3 w-3" aria-hidden="true" />
          模型列表获取失败：{modelsError}（点按重试）
        </button>
      )}

      {/* 对比 */}
      <div className="flex flex-wrap items-center gap-3">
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
        {compareMode && isCrossNode && nodeBProfile && (
          <span
            className="inst-label flex min-w-0 items-center gap-1 text-foreground"
            title={`对比线路 B：${nodeBProfile.baseUrl}`}
          >
            <Server className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{nodeBProfile.name || "未命名节点"}</span>
          </span>
        )}
      </div>

      {compareMode && mode !== "banana" && (
        <div className="flex flex-col gap-3 border-t border-dashed border-border/70 pt-3">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <SelectChip
                label="B 模型"
                value={bModelValue}
                onChange={onModelBChange}
                options={bModelOptions}
                className="w-full"
              />
            </div>
          </div>
          {modeProfiles.length > 1 && modeProfiles.some((profile) => profile.id === activeId) && (
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <SelectChip
                  label="B 线路"
                  value={bNodeValue}
                  onChange={(id) => onNodeBIdChange(id === activeId ? "" : id)}
                  options={[
                    { value: activeId, label: "同当前节点" },
                    ...modeProfiles
                      .filter((profile) => profile.id !== activeId)
                      .map((profile) => ({ value: profile.id, label: profile.name || "未命名节点" })),
                  ]}
                  className="w-full"
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* 汇总 + 生成 */}
      {!hideAction && (
        <div className="flex flex-col gap-3 border-t border-dashed border-border/70 pt-3">
          <div>
            <div className="inst-label">本次</div>
            <div className="mt-1.5 inst-mono text-[15px] leading-relaxed text-foreground">
              {compareMode && mode !== "banana" ? "2 张（对比）" : `${mode === "banana" ? 1 : n} 张`}
            </div>
            <div className="mt-0.5 inst-mono text-[12px] text-muted-foreground">
              {`${mode === "banana" && bananaSvgLayer ? "1K" : quality.toUpperCase()} · ${sizeLabel}`}
            </div>
          </div>
          <button type="button" onClick={onGenerate} disabled={promptEmpty} className="btn-go">
            生成
          </button>
        </div>
      )}
    </div>
  );
}

export const GenerateOptions = React.memo(GenerateOptionsImpl);
