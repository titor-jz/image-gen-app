import { describe, expect, it } from "vitest";
import type { ModelInfo } from "@/lib/client/catalog";
import { pickFallbackModel, requestSizeLabel, selectableModelsB, selectableModelsFor } from "@/lib/client/input-options";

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

describe("selectableModelsFor", () => {
  it("returns all models for standard/static", () => {
    expect(ids(selectableModelsFor(MODELS, "standard", "static"))).toEqual(ids(MODELS));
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

  it("falls back to the unfiltered model list when the format filter is empty", () => {
    const onlyOld = [model("gpt-image-2"), model("gpt-image-2.5")];
    expect(ids(selectableModelsFor(onlyOld, "standard", "gif"))).toEqual(["gpt-image-2", "gpt-image-2.5"]);
    expect(ids(selectableModelsFor(onlyOld, "standard", "svg"))).toEqual(["gpt-image-2", "gpt-image-2.5"]);
  });

  it("banana filters to gemini image models and never falls back to all models", () => {
    expect(ids(selectableModelsFor(MODELS, "banana", "static"))).toEqual([
      "nano-banana-3", "gemini-2.5-flash-image", "imagen-4",
    ]);
    expect(selectableModelsFor([model("gpt-image-2")], "banana", "static")).toEqual([]);
    expect(selectableModelsFor([], "banana", "static")).toEqual([]);
  });
});

describe("selectableModelsB", () => {
  const B: ModelInfo[] = [model("gpt-image-2.6-flare"), model("gpt-image-2")];

  it("uses modelsB only for cross-node comparison", () => {
    expect(ids(selectableModelsB(MODELS, B, true, "static"))).toEqual(["gpt-image-2.6-flare", "gpt-image-2"]);
    expect(ids(selectableModelsB(MODELS, B, false, "static"))).toEqual(ids(MODELS));
    expect(ids(selectableModelsB(MODELS, null, true, "static"))).toEqual(ids(MODELS));
  });

  it("applies the format filter, falls back to the source list, and never filters banana models", () => {
    expect(ids(selectableModelsB(MODELS, null, false, "gif"))).toEqual([
      "gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.7",
    ]);
    expect(ids(selectableModelsB(B, null, false, "svg"))).toEqual(["gpt-image-2.6-flare"]);
    expect(ids(selectableModelsB([model("gpt-image-2")], null, false, "svg"))).toEqual(["gpt-image-2"]);
    expect(ids(selectableModelsB([model("nano-banana-3")], null, false, "static"))).toEqual(["nano-banana-3"]);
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