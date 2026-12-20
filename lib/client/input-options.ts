import type { ModelInfo } from "@/lib/client/catalog";
import {
  bananaModelTier,
  isBananaImageModel,
  supportsAnimation,
  supportsSvg,
  upstreamSizeFor,
  type AspectRatio,
  type GenerateMode,
  type OutputFormat,
  type Quality,
} from "@/lib/core/rules";

export type SelectableModelsInput = {
  models: ModelInfo[];
  modelsB?: ModelInfo[] | null;
  isCrossNode?: boolean;
  mode: GenerateMode;
  outputFormat: OutputFormat;
};

/** Models allowed for a generate-mode + output-format combination; falls back safely. */
export function selectableModelsFor(
  models: ModelInfo[],
  mode: GenerateMode,
  outputFormat: OutputFormat,
): ModelInfo[] {
  const inMode = mode === "banana" ? models.filter((model) => isBananaImageModel(model.id)) : models;
  const filtered =
    outputFormat === "gif"
      ? inMode.filter((model) => supportsAnimation(model.id))
      : outputFormat === "svg"
        ? inMode.filter((model) => supportsSvg(model.id))
        : inMode;
  if (filtered.length > 0) return filtered;
  // Banana never falls back to the full model list (only Gemini image models).
  return inMode;
}

/** Models allowed for the B slot of a comparison (never banana-filtered). */
export function selectableModelsB(
  models: ModelInfo[],
  modelsB: ModelInfo[] | null | undefined,
  isCrossNode: boolean,
  outputFormat: OutputFormat,
): ModelInfo[] {
  const source = isCrossNode && modelsB ? modelsB : models;
  const filtered =
    outputFormat === "gif"
      ? source.filter((model) => supportsAnimation(model.id))
      : outputFormat === "svg"
        ? source.filter((model) => supportsSvg(model.id))
        : source;
  return filtered.length > 0 ? filtered : source;
}

/** Best default model for the active mode: full-tier banana models win. */
export function pickFallbackModel(selectable: ModelInfo[], mode: GenerateMode): string | null {
  if (selectable.length === 0) return null;
  if (mode === "banana") {
    const full = selectable.find((model) => bananaModelTier(model.id) === "full");
    if (full) return full.id;
  }
  return selectable[0].id;
}

/** Human-readable pixel-size preview for the current parameters. */
export function requestSizeLabel(
  mode: GenerateMode,
  size: AspectRatio,
  quality: Quality,
  format: OutputFormat,
): string {
  if (mode === "banana") return "分辨率由质量档决定";
  const raw = upstreamSizeFor(size, quality, format);
  return /^\d+x\d+$/.test(raw) ? raw.replace("x", "×") : "尺寸由模型定";
}

export type { SelectableModelsInput as _SelectableModelsInput };