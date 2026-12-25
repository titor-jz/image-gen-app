import type { ModelInfo } from "@/lib/client/catalog";
import {
  OUTPUT_FORMATS,
  bananaModelTier,
  isBananaImageModel,
  isGptImageModel,
  supportsOutputFormat,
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

/** Models allowed by the mode family and the requested output format; no fallback. */
export function selectableModelsFor(models: ModelInfo[], mode: GenerateMode, outputFormat: OutputFormat): ModelInfo[] {
  return models.filter((model) => (mode === "banana" ? isBananaImageModel(model.id) : isGptImageModel(model.id)) && supportsOutputFormat(model.id, outputFormat));
}

export function selectableOutputFormats(models: ModelInfo[], mode: GenerateMode): OutputFormat[] {
  if (mode === "banana") return ["static"];
  const gpt = models.filter((model) => isGptImageModel(model.id));
  return OUTPUT_FORMATS.map((item) => item.value).filter((format) => format === "static" || gpt.some((model) => supportsOutputFormat(model.id, format)));
}

/** Comparison is GPT-only; both source and B must support the requested format. */
export function selectableModelsB(models: ModelInfo[], modelsB: ModelInfo[] | null | undefined, isCrossNode: boolean, outputFormat: OutputFormat): ModelInfo[] {
  return (isCrossNode && modelsB ? modelsB : models).filter((model) => isGptImageModel(model.id) && supportsOutputFormat(model.id, outputFormat));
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