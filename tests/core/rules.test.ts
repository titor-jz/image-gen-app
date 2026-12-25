import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/core/errors";
import {
  BANANA_FEATURES,
  BRAND_FONT_PRESETS,
  COUNTS,
  MAX_PROMPT_CHARS,
  MAX_REFERENCE_IMAGES,
  MAX_SVG_LAYERS,
  MODE_OPTIONS,
  OUTPUT_FORMATS,
  QUALITIES,
  QUALITY_MAP,
  SIZE_1K_MAP,
  SIZE_2K_MAP,
  SIZE_4K_MAP,
  SIZES,
  bananaAspectRatio,
  bananaModelTier,
  isBananaImageModel,
  isGptImageModel,
  modeForNodeKind,
  modeLabel,
  nodeKindForMode,
  normalizeBananaQuality,
  pixelSizeFor,
  qualityParam,
  sniffImageMime,
  supportsAnimation,
  supportsOutputFormat,
  supportsSvg,
  upstreamSizeFor,
  validateGenerateRules,
} from "@/lib/core/rules";
import type { AspectRatio, GenerateMode, OutputFormat, Quality } from "@/lib/core/rules";

const ascii = (value: string) => new TextEncoder().encode(value);
const bytes = (...values: number[]) => new Uint8Array(values);

type RuleMeta = Parameters<typeof validateGenerateRules>[0];

function makeMeta(overrides: Partial<RuleMeta> = {}): RuleMeta {
  return {
    mode: "standard",
    prompt: "一只猫",
    model: "gpt-image-2.6-flare",
    quality: "1k",
    outputFormat: "static",
    ...overrides,
  };
}

function captureError(fn: () => void): ApiError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("Expected validateGenerateRules to throw");
}

describe("core rules constants", () => {
  it("exports the shared limits and the quality map", () => {
    expect(MAX_PROMPT_CHARS).toBe(2000);
    expect(MAX_REFERENCE_IMAGES).toBe(8);
    expect(MAX_SVG_LAYERS).toBe(40);
    expect(QUALITY_MAP["1k"]).toBe("low");
    expect(QUALITY_MAP["2k"]).toBe("medium");
    expect(QUALITY_MAP["4k"]).toBe("high");
  });

  it("[DATA-20] freezes lookup tables with a null prototype", () => {
    expect(Object.isFrozen(QUALITY_MAP)).toBe(true);
    expect(Object.getPrototypeOf(QUALITY_MAP)).toBeNull();
    expect((QUALITY_MAP as Record<string, unknown>)["toString"]).toBeUndefined();
    expect((QUALITY_MAP as Record<string, unknown>)["constructor"]).toBeUndefined();

    for (const table of [SIZE_1K_MAP, SIZE_2K_MAP, SIZE_4K_MAP]) {
      expect(Object.isFrozen(table)).toBe(true);
      expect(Object.getPrototypeOf(table)).toBeNull();
      expect((table as Record<string, unknown>)["toString"]).toBeUndefined();
      expect((table as Record<string, unknown>)["constructor"]).toBeUndefined();
    }
  });

  it("exports the option arrays with the expected labels and freezes them", () => {
    const ratios: AspectRatio[] = SIZES.map((item) => item.value);
    const qualities: Quality[] = QUALITIES.map((item) => item.value);
    const formats: OutputFormat[] = OUTPUT_FORMATS.map((item) => item.value);
    const modes: GenerateMode[] = MODE_OPTIONS.map((item) => item.value);

    expect(ratios).toEqual(["auto", "1:1", "16:9", "9:16", "4:3", "3:4"]);
    expect(SIZES.map((item) => item.label)).toEqual(["自动", "1:1", "16:9", "9:16", "4:3", "3:4"]);
    expect(qualities).toEqual(["1k", "2k", "4k"]);
    expect(QUALITIES.map((item) => item.label)).toEqual(["1K", "2K", "4K"]);
    expect(formats).toEqual(["static", "gif", "svg"]);
    expect(OUTPUT_FORMATS.map((item) => item.label)).toEqual(["静图", "GIF 动图", "SVG 矢量图"]);
    expect(COUNTS).toEqual([
      { value: "1", label: "1张" },
      { value: "2", label: "2张" },
      { value: "3", label: "3张" },
      { value: "4", label: "4张" },
    ]);
    expect(modes).toEqual(["standard", "banana"]);
    expect(MODE_OPTIONS.map((item) => item.label)).toEqual(["GPT", "香蕉"]);
    expect(modeLabel("standard")).toBe("GPT 模式");
    expect(modeLabel("banana")).toBe("香蕉模式");
    expect(modeForNodeKind("gpt")).toBe("standard");
    expect(modeForNodeKind("banana")).toBe("banana");
    expect(nodeKindForMode("standard")).toBe("gpt");
    expect(nodeKindForMode("banana")).toBe("banana");

    for (const options of [SIZES, QUALITIES, OUTPUT_FORMATS, MODE_OPTIONS, COUNTS]) {
      expect(Object.isFrozen(options)).toBe(true);
      for (const option of options) expect(Object.isFrozen(option)).toBe(true);
    }
  });
});

describe("size tables", () => {
  it("[DATA-04][ENG-17] maps GIF to 1024 and rejects prototype keys", () => {
    expect(upstreamSizeFor("16:9", "4k", "gif")).toBe("1024x1024");
    expect(pixelSizeFor("16:9", "4k", "gif")).toEqual({ width: 1024, height: 1024 });
    expect(upstreamSizeFor("constructor", "1k", "static")).toBe("auto");
    expect(upstreamSizeFor("1:1", "2k", "static")).toBe("2048x2048");
    expect(upstreamSizeFor("toString", "4k", "static")).toBe("auto");
    expect(upstreamSizeFor("constructor", "4k", "gif")).toBe("1024x1024");
    expect(pixelSizeFor("toString", "4k")).toBeNull();
  });

  it("migrates every 1K/2K/4K ratio and the auto values", () => {
    expect(SIZE_1K_MAP).toMatchObject({
      "1:1": "1024x1024", "16:9": "2048x1152", "9:16": "1152x2048", "4:3": "2048x1536",
      "3:4": "1536x2048", "3:2": "1536x1024", "2:3": "1024x1536", "21:9": "2048x878",
      "3:1": "2048x683", auto: "auto",
    });
    expect(SIZE_2K_MAP).toMatchObject({
      "1:1": "2048x2048", "16:9": "2560x1440", "9:16": "1440x2560", "4:3": "2560x1920",
      "3:4": "1920x2560", "3:2": "2544x1696", "2:3": "1696x2544", "21:9": "2520x1080",
      "3:1": "2520x840", auto: "auto",
    });
    expect(SIZE_4K_MAP).toMatchObject({
      "1:1": "3072x3072", "16:9": "3840x2160", "9:16": "2160x3840", "4:3": "3840x2880",
      "3:4": "2880x3840", "3:2": "3840x2560", "2:3": "2560x3840", "21:9": "3840x1646",
      "3:1": "3840x1280", auto: "auto",
    });
    expect(upstreamSizeFor("21:9", "1k", "static")).toBe("2048x878");
    expect(upstreamSizeFor("3:1", "4k", "static")).toBe("3840x1280");
    expect(upstreamSizeFor("auto", "4k", "static")).toBe("auto");
    expect(pixelSizeFor("auto", "4k")).toBeNull();
  });

  it("defaults pixelSizeFor to static and parses explicit formats", () => {
    expect(pixelSizeFor("16:9", "4k")).toEqual({ width: 3840, height: 2160 });
    expect(pixelSizeFor("16:9", "1k", "static")).toEqual({ width: 2048, height: 1152 });
    expect(pixelSizeFor("16:9", "4k", "gif")).toEqual({ width: 1024, height: 1024 });
    expect(pixelSizeFor("unknown", "4k")).toBeNull();
    expect(qualityParam("1k")).toBe("low");
    expect(qualityParam("2k")).toBe("medium");
    expect(qualityParam("4k")).toBe("high");
  });
});

describe("banana helpers", () => {
  it("only passes through native aspect ratios", () => {
    for (const ratio of ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]) {
      expect(bananaAspectRatio(ratio)).toBe(ratio);
    }
    expect(bananaAspectRatio("auto")).toBeUndefined();
    expect(bananaAspectRatio("3:1")).toBeUndefined();
    expect(bananaAspectRatio("constructor")).toBeUndefined();
    expect(bananaAspectRatio("toString")).toBeUndefined();
  });

  it("normalizes banana quality and falls back to 1k", () => {
    expect(normalizeBananaQuality("1K")).toBe("1k");
    expect(normalizeBananaQuality("2k")).toBe("2k");
    expect(normalizeBananaQuality(" 4K ")).toBe("4k");
    expect(normalizeBananaQuality("8K")).toBe("1k");
    expect(normalizeBananaQuality("weird")).toBe("1k");
    expect(normalizeBananaQuality(null)).toBe("1k");
    expect(normalizeBananaQuality(undefined)).toBe("1k");
    expect(normalizeBananaQuality({})).toBe("1k");
  });

  it("detects banana image models and tiers", () => {
    expect(isBananaImageModel("nano-banana-3")).toBe(true);
    expect(isBananaImageModel("google/nano-banana-3")).toBe(true);
    expect(isBananaImageModel("gemini-3-pro-image-preview")).toBe(true);
    expect(isBananaImageModel("imagen-4.0-generate")).toBe(true);
    expect(isBananaImageModel("gpt-image-2.6")).toBe(false);
    expect(isBananaImageModel("text-embedding-4")).toBe(false);
    expect(isBananaImageModel("veo-3")).toBe(false);
    expect(isBananaImageModel("")).toBe(false);
    expect(isBananaImageModel("nano-banana-voice-tts")).toBe(false);
    expect(bananaModelTier("nano-banana-3")).toBe("full");
    expect(bananaModelTier("openai/nano-banana-3")).toBe("full");
    expect(bananaModelTier("gemini-3-pro-image-preview")).toBe("basic");
    expect(bananaModelTier("nano-banana-2")).toBe("basic");
  });

  it("detects GPT image models without claiming banana or unrelated models", () => {
    expect(isGptImageModel("gpt-image-2.7")).toBe(true);
    expect(isGptImageModel("openai/gpt-image-2.6-flare")).toBe(true);
    expect(isGptImageModel("chatgpt-image-latest")).toBe(true);
    expect(isGptImageModel("gemini-3-pro-image-preview")).toBe(false);
    expect(isGptImageModel("nano-banana-3")).toBe(false);
    expect(isGptImageModel("dall-e-3")).toBe(false);
    expect(isGptImageModel("gpt-imagery")).toBe(false);
  });

  it("detects SVG and animation support by model family", () => {
    expect(supportsOutputFormat("gpt-image-2.6", "static")).toBe(true);
    expect(supportsOutputFormat("gpt-image-2.6", "gif")).toBe(false);
    expect(supportsOutputFormat("gpt-image-2.6-flare", "gif")).toBe(true);
    expect(supportsOutputFormat("gpt-image-2.6", "svg")).toBe(true);
    expect(supportsOutputFormat("nano-banana-3", "gif")).toBe(false);
    expect(supportsSvg("gpt-image-2.6-flare")).toBe(true);
    expect(supportsSvg("gpt-image-2.6")).toBe(true);
    expect(supportsSvg("gpt-image-2.7")).toBe(true);
    expect(supportsSvg("gpt-image-3")).toBe(true);
    expect(supportsSvg("gpt-image-2.5-flare")).toBe(false);
    expect(supportsSvg("gpt-image-1")).toBe(false);
    expect(supportsSvg("nano-banana-3")).toBe(false);
    expect(supportsAnimation("gpt-image-2.6")).toBe(false);
    expect(supportsAnimation("gpt-image-2.6-flare")).toBe(true);
    expect(supportsAnimation("gpt-image-2.6-sunburst")).toBe(true);
    expect(supportsAnimation("gpt-image-2.7")).toBe(true);
    expect(supportsAnimation("gpt-image-3")).toBe(true);
    expect(supportsAnimation("gpt-image-2.5-flare")).toBe(false);
    expect(supportsAnimation("gpt-image-1")).toBe(false);
  });
});

describe("sniffImageMime", () => {
  it("[SRV-23] sniffs MIME strictly with whitespace/BOM SVG and PNG/GIF/WebP", () => {
    expect(sniffImageMime(new TextEncoder().encode("  \n<svg viewBox='0 0 1 1'>"))).toBe("image/svg+xml");
    expect(sniffImageMime(new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0]))).toBe("image/png");
    expect(sniffImageMime(new Uint8Array([0x89,0x50,0x4e,0x47]), "image/png")).toBeNull();
    expect(sniffImageMime(new Uint8Array([1,2,3]), "image/png")).toBeNull();
  });

  it("detects SVG with a BOM, an XML declaration, or uppercase tags", () => {
    expect(sniffImageMime(new Uint8Array([0xef, 0xbb, 0xbf, ...ascii("  <svg>")]))).toBe("image/svg+xml");
    expect(sniffImageMime(ascii("<?xml version='1.0'?><svg></svg>"))).toBe("image/svg+xml");
    expect(sniffImageMime(ascii("  <SVG viewBox='0 0 1 1'>"))).toBe("image/svg+xml");
    expect(sniffImageMime(ascii("hello <svg>"))).toBeNull();
  });

  it("checks full JPEG, GIF and WebP headers", () => {
    expect(sniffImageMime(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(sniffImageMime(bytes(0xff, 0xd8))).toBeNull();
    expect(sniffImageMime(ascii("GIF87a rest"))).toBe("image/gif");
    expect(sniffImageMime(ascii("GIF89a rest"))).toBe("image/gif");
    expect(sniffImageMime(ascii("GIF88a rest"))).toBeNull();
    expect(sniffImageMime(ascii("GIF89"))).toBeNull();
    expect(sniffImageMime(ascii("RIFF1234WEBP"))).toBe("image/webp");
    expect(sniffImageMime(ascii("NOPE1234WEBP"))).toBeNull();
    expect(sniffImageMime(ascii("RIFF1234WAVE"))).toBeNull();
    expect(sniffImageMime(ascii("RIFF1234"))).toBeNull();
  });

  it("uses a fallback content type only for un-sniffable image types", () => {
    expect(sniffImageMime(bytes(1, 2, 3), "image/avif")).toBe("image/avif");
    expect(sniffImageMime(bytes(1, 2, 3), "image/AVIF; charset=utf-8")).toBe("image/avif");
    expect(sniffImageMime(bytes(1, 2, 3), "text/html")).toBeNull();
    expect(sniffImageMime(bytes(1, 2, 3), "image/*")).toBeNull();
    expect(sniffImageMime(bytes(1, 2, 3))).toBeNull();
    expect(sniffImageMime(new Uint8Array(), "image/avif")).toBeNull();
    expect(sniffImageMime(bytes(1, 2, 3), "image/jpg")).toBeNull();
    expect(sniffImageMime(bytes(1, 2, 3), "image/svg+xml")).toBeNull();
    expect(sniffImageMime(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), "image/jpeg")).toBe("image/png");
  });
});

describe("validateGenerateRules", () => {
  it("accepts valid standard and banana requests", () => {
    expect(() => validateGenerateRules(makeMeta(), 1, false)).not.toThrow();
    expect(() => validateGenerateRules(makeMeta({ outputFormat: "svg" }), 0, false)).not.toThrow();
    expect(() => validateGenerateRules(makeMeta({ outputFormat: "gif", quality: "4k" }), 2, false)).not.toThrow();
    expect(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3" }), 1, false)).not.toThrow();
    expect(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3" }), 1, true)).not.toThrow();
    expect(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3", banana: { svgLayer: true } }), 0, false)).not.toThrow();
    expect(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3", banana: { svgLayer: true } }), 1, false)).not.toThrow();
  });

  it("rejects models from the other family in both directions", () => {
    const standard = captureError(() => validateGenerateRules(makeMeta({ mode: "standard", model: "gemini-3-pro-image-preview" }), 0, false));
    expect(standard.code).toBe("REQ_BAD_FORMAT");
    expect(standard.details).toBe("GPT 模式仅支持 GPT 图像模型");
    const banana = captureError(() => validateGenerateRules(makeMeta({ mode: "banana", model: "gpt-image-2" }), 0, false));
    expect(banana.code).toBe("REQ_BAD_FORMAT");
    expect(banana.details).toBe("香蕉模式仅支持香蕉系图像模型");
  });

  it("checks an empty prompt before anything else", () => {
    const empty = captureError(() => validateGenerateRules(makeMeta({ prompt: "  \n\t " }), 99, true));
    expect(empty.code).toBe("REQ_MISSING_PROMPT");
    const emptyLong = captureError(() => validateGenerateRules(makeMeta({ prompt: " ".repeat(2001) }), 0, false));
    expect(emptyLong.code).toBe("REQ_MISSING_PROMPT");
  });

  it("measures the raw prompt length at 2000 UTF-16 code units", () => {
    expect(() => validateGenerateRules(makeMeta({ prompt: "a".repeat(2000) }), 0, false)).not.toThrow();
    const tooLong = captureError(() => validateGenerateRules(makeMeta({ prompt: "成".repeat(2001) }), 0, false));
    expect(tooLong.code).toBe("REQ_PROMPT_TOO_LONG");
    expect(tooLong.details).toContain("2000");
  });

  it("keeps the spec validation order before invalid enum checks", () => {
    const error = captureError(() => validateGenerateRules(
      makeMeta({ quality: "8k" as Quality, outputFormat: "svg" }), 1, false,
    ));
    expect(error.code).toBe("REQ_BAD_FORMAT");
    expect(error.details).toContain("SVG 仅支持纯文生图，不能带参考图");
  });

  it("[SRV-36] rejects standard SVG with reference images and keeps the SVG wording", () => {
    const error = captureError(() => validateGenerateRules(
      { mode: "standard", prompt: "x", model: "gpt-image-2", quality: "1k", outputFormat: "svg" },
      1,
      false,
    ));
    expect(error.code).toBe("REQ_BAD_FORMAT");
    expect(error.details).toContain("SVG 仅支持纯文生图，不能带参考图");
    expect(error.message).toMatch(/SVG/);
  });

  it("enforces reference limits and banana mask rules", () => {
    expect(() => validateGenerateRules(makeMeta(), 8, false)).not.toThrow();
    expect(captureError(() => validateGenerateRules(makeMeta(), 9, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3" }), 9, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3" }), 8, true)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta(), 1, true)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3" }), 0, true)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3" }), 2, true)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta(), -1, false)).code).toBe("REQ_BAD_FORMAT");
  });

  it("rejects invalid enums, an empty model, and banana GIF/SVG output formats", () => {
    expect(captureError(() => validateGenerateRules(makeMeta({ quality: "8k" as Quality }), 0, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ outputFormat: "webp" as OutputFormat }), 0, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ mode: "unknown" as GenerateMode }), 0, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ model: "   " }), 0, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3", outputFormat: "gif" }), 0, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ mode: "banana", model: "nano-banana-3", outputFormat: "svg" }), 0, false)).code).toBe("REQ_BAD_FORMAT");
  });

  it("gates SVG/GIF and banana-only features on model capability and full tier", () => {
    expect(captureError(() => validateGenerateRules(makeMeta({ model: "gpt-image-2.5", outputFormat: "svg" }), 0, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(makeMeta({ model: "gpt-image-2.6", outputFormat: "gif" }), 0, false)).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(
      makeMeta({ mode: "banana", model: "gemini-3-pro-image-preview", banana: { svgLayer: true } }), 0, false,
    )).code).toBe("REQ_BAD_FORMAT");
    expect(captureError(() => validateGenerateRules(
      makeMeta({ mode: "banana", model: "gemini-3-pro-image-preview" }), 1, true,
    )).code).toBe("REQ_BAD_FORMAT");
  });
});

describe("banana option copy", () => {
  it("exports the four frozen feature chips with exact labels and hints", () => {
    expect(BANANA_FEATURES).toEqual([
      { id: "transparent", label: "透明 PNG", hint: "输出带 alpha 通道的 PNG" },
      { id: "upscale", label: "4K 重绘", hint: "原图当参考重出 4K 高清版（非无损放大）" },
      { id: "svg-layer", label: "SVG 图层", hint: "输出可编辑的矢量图层" },
      { id: "mask", label: "局部重绘", hint: "涂抹/框选区域，只重画该区域（上游原生蒙版）" },
    ]);
    expect(Object.isFrozen(BANANA_FEATURES)).toBe(true);
    for (const feature of BANANA_FEATURES) expect(Object.isFrozen(feature)).toBe(true);
  });

  it("exports the frozen brand font presets in order", () => {
    expect(BRAND_FONT_PRESETS).toEqual([
      "Noto Sans SC", "Noto Serif SC", "Source Han Sans SC", "思源黑体", "思源宋体",
      "Alibaba PuHuiTi", "HarmonyOS Sans", "OPPO Sans", "Inter", "Playfair Display",
      "Poppins", "Montserrat",
    ]);
    expect(Object.isFrozen(BRAND_FONT_PRESETS)).toBe(true);
  });
});
