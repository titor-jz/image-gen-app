import { describe, expect, it } from "vitest";
import type { ModelInfo } from "@/lib/client/catalog";
import { pickFallbackModel, requestSizeLabel, selectableModelsB, selectableModelsFor, selectableOutputFormats } from "@/lib/client/input-options";

function model(id: string): ModelInfo {
  return { id, name: id, supportedSizes: ["1:1"] };
}

const MODELS: ModelInfo[] = [
  model("gpt-image-2"),
  model("gpt-image-2.5"),
  model("gpt-image-2.6"),
  model("gpt-image-2.6-flare"),
  model("gpt-image-2.6-sunburst"),
  model("gpt-image-2.7"),
  model("nano-banana-3"),
  model("gemini-2.5-flash-image"),
  model("imagen-4"),
];
const ids = (models: ModelInfo[]) => models.map((m) => m.id);
const GPT_IDS = ["gpt-image-2", "gpt-image-2.5", "gpt-image-2.6", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.7"];

describe("selectableModelsFor", () => {
  it("returns only GPT models for standard/static", () => {
    expect(ids(selectableModelsFor(MODELS, "standard", "static"))).toEqual(GPT_IDS);
    expect(ids(selectableModelsFor([model("dall-e-3"), model("unknown-image")], "standard", "static"))).toEqual([]);
  });

  it("filters by animation support for gif", () => {
    expect(ids(selectableModelsFor(MODELS, "standard", "gif"))).toEqual([
      "gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.7",
    ]);
  });

  it("filters by svg support for svg (>=2.6 family)", () => {
    expect(ids(selectableModelsFor(MODELS, "standard", "svg"))).toEqual([
      "gpt-image-2.6", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.7",
    ]);
  });

  it("never falls back to unsupported models when the format filter is empty", () => {
    const onlyOld = [model("gpt-image-2"), model("gpt-image-2.5")];
    expect(selectableModelsFor(onlyOld, "standard", "gif")).toEqual([]);
    expect(selectableModelsFor(onlyOld, "standard", "svg")).toEqual([]);
    expect(selectableModelsFor([model("gpt-image-2")], "standard", "gif")).toEqual([]);
  });

  it("banana filters to gemini image models and never falls back to all models", () => {
    expect(ids(selectableModelsFor(MODELS, "banana", "static"))).toEqual([
      "nano-banana-3", "gemini-2.5-flash-image", "imagen-4",
    ]);
    expect(selectableModelsFor([model("gpt-image-2")], "banana", "static")).toEqual([]);
    expect(selectableModelsFor([], "banana", "static")).toEqual([]);
  });
});

describe("selectableOutputFormats", () => {
  it("offers only the formats supported by GPT models in GPT mode", () => {
    expect(selectableOutputFormats(MODELS, "standard")).toEqual(["static", "gif", "svg"]);
    expect(selectableOutputFormats([model("gpt-image-2")], "standard")).toEqual(["static"]);
    expect(selectableOutputFormats([model("gpt-image-2.6-flare")], "standard")).toEqual(["static", "gif", "svg"]);
    expect(selectableOutputFormats([model("nano-banana-3")], "standard")).toEqual(["static"]);
  });

  it("offers static only in banana mode", () => {
    expect(selectableOutputFormats(MODELS, "banana")).toEqual(["static"]);
    expect(selectableOutputFormats([], "banana")).toEqual(["static"]);
  });
});

describe("selectableModelsB", () => {
  const B: ModelInfo[] = [model("gpt-image-2.6-flare"), model("gpt-image-2")];

  it("uses modelsB only for cross-node comparison and keeps only GPT models", () => {
    expect(ids(selectableModelsB(MODELS, B, true, "static"))).toEqual(["gpt-image-2.6-flare", "gpt-image-2"]);
    expect(ids(selectableModelsB(MODELS, B, false, "static"))).toEqual(GPT_IDS);
    expect(ids(selectableModelsB(MODELS, null, true, "static"))).toEqual(GPT_IDS);
    expect(selectableModelsB([model("nano-banana-3")], null, false, "static")).toEqual([]);
  });

  it("applies the format filter without falling back to unsupported models", () => {
    expect(ids(selectableModelsB(MODELS, null, false, "gif"))).toEqual([
      "gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.7",
    ]);
    expect(ids(selectableModelsB(B, null, false, "svg"))).toEqual(["gpt-image-2.6-flare"]);
    expect(selectableModelsB([model("gpt-image-2")], null, false, "svg")).toEqual([]);
    expect(selectableModelsB([model("gpt-image-2.6-flare"), model("nano-banana-3")], null, false, "static")).toEqual([model("gpt-image-2.6-flare")]);
  });
});

describe("pickFallbackModel", () => {
  it("prefers the first full tier banana model", () => {
    expect(pickFallbackModel([model("gemini-2.5-flash-image"), model("nano-banana-3")], "banana")).toBe("nano-banana-3");
    expect(pickFallbackModel([model("gemini-2.5-flash-image")], "banana")).toBe("gemini-2.5-flash-image");
    expect(pickFallbackModel([model("gpt-image-2"), model("gpt-image-2.6-flare")], "standard")).toBe("gpt-image-2");
    expect(pickFallbackModel([], "banana")).toBeNull();
  });
});

describe("requestSizeLabel", () => {
  it("banana shows a fixed phrase", () => {
    expect(requestSizeLabel("banana", "16:9", "4k", "static")).toBe("分辨率由质量档决定");
  });

  it("renders pixel sizes with a multiplication sign for static", () => {
    expect(requestSizeLabel("standard", "1:1", "1k", "static")).toBe("1024×1024");
    expect(requestSizeLabel("standard", "1:1", "4k", "static")).toBe("3072×3072");
    expect(requestSizeLabel("standard", "auto", "1k", "static")).toBe("尺寸由模型定");
  });

  it("gif always shows 1024×1024", () => {
    expect(requestSizeLabel("standard", "16:9", "4k", "gif")).toBe("1024×1024");
  });
});