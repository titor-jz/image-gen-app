"use client";

import { classifyErrorCode, suggestPromptFixes } from "@/lib/core/errors";
import { MAX_PROMPT_CHARS, OUTPUT_FORMATS, SIZES, modeLabel } from "@/lib/core/rules";
import { catalogForActiveMode, reconcileSelectedModel, resolveActiveProfileForMode } from "@/lib/client/routing";
import { useConfigStore, useSettingsStore, useTaskStore } from "@/lib/client/state";

export function StudioStatus() {
  const prompt = useSettingsStore((s) => s.prompt);
  const selectedModel = useSettingsStore((s) => s.model);
  const size = useSettingsStore((s) => s.size);
  const quality = useSettingsStore((s) => s.quality);
  const n = useSettingsStore((s) => s.n);
  const mode = useSettingsStore((s) => s.mode);
  const compareMode = useSettingsStore((s) => s.compareMode);
  const outputFormat = useSettingsStore((s) => s.outputFormat);
  const bananaSvgLayer = useSettingsStore((s) => s.bananaSvgLayer);

  const catalog = useConfigStore((s) => s.catalog);
  const catalogLoading = useConfigStore((s) => s.catalogLoading);
  const profiles = useConfigStore((s) => s.profiles);
  const activeId = useConfigStore((s) => s.activeId);

  const error = useTaskStore((s) => s.error);
  const errorCode = useTaskStore((s) => s.errorCode);

  const effectiveModel = reconcileSelectedModel(catalogForActiveMode(catalog, profiles, activeId, mode), selectedModel, catalogLoading, mode, outputFormat);
  const activeProfile = resolveActiveProfileForMode(profiles, activeId, mode);
  const nodeName = activeProfile ? (activeProfile.name.trim() || "未命名节点") : profiles.length > 0 ? "未选择" : "未配置";

  const sizeLabel = SIZES.find((s) => s.value === size)?.label ?? size;
  const qualityLabel = mode === "banana" && bananaSvgLayer ? "1K" : quality.toUpperCase();
  const formatLabel = OUTPUT_FORMATS.find((item) => item.value === outputFormat)?.label ?? "静图";
  const countLabel = mode === "banana" ? "1 张" : compareMode ? "对比 · 每模型 1 张" : `${n} 张`;
  const errorOrigin = error ? classifyErrorCode(errorCode) : null;
  const promptFix = error ? suggestPromptFixes(error) : null;

  return (
    <>
      <div className="mx-auto w-full max-w-[1320px] px-6 lg:px-10">
        <div
          aria-label="当前参数"
          className="inst-state animate-fade-up [animation-delay:60ms]"
        >
          <span>{mode === "banana" ? <><span aria-hidden="true">🍌 </span>{modeLabel(mode)}</> : modeLabel(mode)}</span>
          <span className="sep" aria-hidden="true" />
          <span>
            模型 <b>{effectiveModel || "未选择"}</b>
          </span>
          <span className="sep" aria-hidden="true" />
          <span>{sizeLabel}</span>
          <span className="sep" aria-hidden="true" />
          <span>{qualityLabel}</span>
          <span className="sep" aria-hidden="true" />
          <span>{formatLabel}</span>
          <span className="sep" aria-hidden="true" />
          <span>{countLabel}</span>
          <span className="sep" aria-hidden="true" />
          <span>节点 {nodeName}</span>
          <span className="ml-auto">
            提示词 {prompt.length} / {MAX_PROMPT_CHARS}
          </span>
        </div>
      </div>

      {error && (
        <div className="mx-auto w-full max-w-[1320px] px-6 lg:px-10 pt-4">
          <div
            role="alert"
            className="animate-fade-in p-3.5 rounded-[3px] bg-destructive/8 border border-destructive/35 text-destructive text-sm"
          >
            {errorOrigin && (
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <span className="rounded-[2px] bg-destructive/12 px-2 py-0.5 text-xs font-medium">
                  来源：{errorOrigin.label}
                </span>
                <span className="text-xs text-destructive/80">{errorOrigin.advice}</span>
              </div>
            )}
            <div className="flex items-start gap-2">
              <span className="font-medium shrink-0">提示：</span>
              <span>{error}</span>
            </div>
            {promptFix && (
              <div className="mt-2 pl-6 text-xs text-destructive/85">
                <p className="font-medium">{promptFix.title}，可以这样改：</p>
                <ul className="mt-1 space-y-0.5">
                  {promptFix.tips.map((tip) => (
                    <li key={tip}>· {tip}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
