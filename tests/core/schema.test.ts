import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/core/errors";
import {
  parseBananaLegacy,
  parseGenerateMeta,
  parseOptimizeBody,
  parseProbeBody,
} from "@/lib/core/schema";

function codeOf(run: () => unknown): string {
  let result: unknown;
  try {
    result = run();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return (error as ApiError).code;
  }
  throw new Error("Expected ApiError, got " + String(result));
}

const B64 = "cG5nLWJ5dGVz";
const DATA_URL = "data:image/png;base64," + B64;
const MASK = { mime: "image/png", b64: B64 };
const META = {
  mode: "standard",
  prompt: "一只猫",
  model: "gpt-image-2",
  size: "auto",
  quality: "1k",
  outputFormat: "static",
  refLabels: [1, 2],
  primaryRef: 2,
  asyncMode: "auto",
};

describe("generate meta schema", () => {
  it("parses the exact GenerateMeta shape and trims only user prompt/model whitespace", () => {
    expect(parseGenerateMeta(META)).toEqual(META);
    expect(parseGenerateMeta({ ...META, prompt: "  一只猫  ", model: "  gpt-image-2  " })).toEqual(META);
    expect(
      parseGenerateMeta({
        ...META,
        mode: "banana",
        outputFormat: "static",
        banana: { transparent: true, svgLayer: true, brandColor: "#BB800C", brandFont: "Noto Sans" },
      }),
    ).toMatchObject({ banana: { brandColor: "#BB800C", brandFont: "Noto Sans", svgLayer: true } });
  });

  it("[SRV-09] rejects null, arrays, wrong types and unknown fields with REQ_BAD_FORMAT", () => {
    for (const input of [null, undefined, [], "x", 42, true, { ...META, extra: true }, { ...META, banana: { nope: true } }]) {
      expect(codeOf(() => parseGenerateMeta(input))).toBe("REQ_BAD_FORMAT");
    }
    for (const patch of [
      { mode: "other" },
      { quality: "8k" },
      { outputFormat: "png" },
      { asyncMode: "sometimes" },
      { prompt: 123 },
      { refLabels: "1,2" },
      { refLabels: [1, "2"] },
      { refLabels: [1, null] },
      { refLabels: [1, 0] },
      { refLabels: [1, -1] },
      { refLabels: [1, 1.5] },
      { primaryRef: "2" },
      { banana: "yes" },
      { banana: { transparent: "true" } },
    ]) {
      expect(codeOf(() => parseGenerateMeta({ ...META, ...patch }))).toBe("REQ_BAD_FORMAT");
    }
  });

  it("enforces prompt missing/length checks in the fixed order with their specific error codes", () => {
    expect(codeOf(() => parseGenerateMeta({ ...META, prompt: "   " }))).toBe("REQ_MISSING_PROMPT");
    expect(codeOf(() => parseGenerateMeta({ ...META, prompt: "" }))).toBe("REQ_MISSING_PROMPT");
    expect(codeOf(() => parseGenerateMeta({ ...META, prompt: "成".repeat(2001) }))).toBe("REQ_PROMPT_TOO_LONG");
    expect(parseGenerateMeta({ ...META, prompt: "成".repeat(2000) }).prompt).toBe("成".repeat(2000));
    expect(codeOf(() => parseGenerateMeta({ ...META, prompt: " ".repeat(5) + "成".repeat(2000) }))).toBe(
      "REQ_PROMPT_TOO_LONG",
    );
  });

  it("[SRV-20] accepts positive integer refLabels (including legacy subset labels) and ignores invalid primaryRef", () => {
    expect(parseGenerateMeta({ ...META, refLabels: [2, 4], primaryRef: 4 }).refLabels).toEqual([2, 4]);
    expect(parseGenerateMeta({ ...META, refLabels: [], primaryRef: null }).refLabels).toEqual([]);
    expect(parseGenerateMeta({ ...META, refLabels: [1, 2], primaryRef: 99 }).primaryRef).toBeNull();
    expect(parseGenerateMeta({ ...META, refLabels: [1, 2], primaryRef: null }).primaryRef).toBeNull();
  });

  it("schema itself is strict and rejects arrays instead of trusting JSON shape", () => {
    expect(codeOf(() => parseGenerateMeta([META]))).toBe("REQ_BAD_FORMAT");
    expect(codeOf(() => parseGenerateMeta({ ...META, banana: [] }))).toBe("REQ_BAD_FORMAT");
  });
});

describe("legacy banana JSON schema", () => {
  it("[SRV-33] maps old fields to a banana GenerateMeta and decodes image bytes without duplicating prompt prefixes", () => {
    const parsed = parseBananaLegacy({
      model: " nano-banana-3 ",
      prompt: "  改成红色  ",
      quality: "2K",
      size: "16:9",
      transparent: false,
      task: "svg",
      images: [{ mime: "image/png", b64: B64 }, DATA_URL],
      promptLength: 0,
    });
    expect(parsed.meta).toMatchObject({
      mode: "banana",
      prompt: "改成红色",
      model: "nano-banana-3",
      size: "16:9",
      quality: "2k",
      outputFormat: "static",
      refLabels: [],
      primaryRef: null,
      asyncMode: "auto",
      banana: { transparent: false, svgLayer: true },
    });
    expect(parsed.meta.banana).not.toHaveProperty("brandColor");
    expect(parsed.meta.banana).not.toHaveProperty("brandFont");
    expect(parsed.images).toHaveLength(2);
    expect(parsed.images[0]).toMatchObject({
      filename: "image_1.png",
      mime: "image/png",
      base64: B64,
    });
    expect(new TextDecoder().decode(parsed.images[0].bytes)).toBe("png-bytes");
    expect(parsed.images[1]).toMatchObject({ filename: "image_2.png", mime: "image/png", base64: B64 });
  });

  it("[SRV-33] decodes a mask only when there is exactly one reference image", () => {
    const parsed = parseBananaLegacy({
      model: "nano-banana-3",
      prompt: "  改成红色  ",
      images: [{ mime: "image/png", b64: B64 }],
      mask: MASK,
    });
    expect(parsed.images).toHaveLength(1);
    expect(parsed.mask).toMatchObject({ mime: "image/png", base64: B64 });
    expect(new TextDecoder().decode(parsed.mask!.bytes)).toBe("png-bytes");
  });

  it("does not add a server legend or brand prefix to the legacy prompt", () => {
    const clientPrompt =
      "参考图共1张，按顺序编号：第1张=图1。提示词里的「图N」指第N张图。\n\n" +
      "品牌规范：主色 #BB800C；所有元素与文字必须严格遵循该规范。\n\n改成红色";
    const parsed = parseBananaLegacy({
      model: "nano-banana-3",
      prompt: clientPrompt,
      images: [{ mime: "image/png", b64: B64 }],
    });
    expect(parsed.meta.prompt).toBe(clientPrompt);
    expect(parsed.meta.refLabels).toEqual([]);
    expect(parsed.meta.banana).toEqual({ transparent: false, svgLayer: false });
  });

  it("normalizes quality/size defaults and accepts payloads without images or mask", () => {
    const parsed = parseBananaLegacy({ model: "nano-banana-3", prompt: "猫", quality: "8K" });
    expect(parsed.meta).toMatchObject({ quality: "1k", size: "auto", outputFormat: "static", mode: "banana" });
    expect(parsed.images).toEqual([]);
    expect(parsed.mask).toBeUndefined();
  });

  it("[SRV-33] ignores promptLength: 0 and validates the actual prompt length", () => {
    expect(codeOf(() => parseBananaLegacy({ model: "nano-banana-3", prompt: "成".repeat(2001), promptLength: 0 }))).toBe(
      "REQ_PROMPT_TOO_LONG",
    );
    expect(parseBananaLegacy({ model: "nano-banana-3", prompt: "x", promptLength: 99999 }).meta.prompt).toBe("x");
    expect(parseBananaLegacy({ model: "nano-banana-3", prompt: "成".repeat(2000), promptLength: 0 }).meta.prompt).toBe(
      "成".repeat(2000),
    );
    expect(codeOf(() => parseBananaLegacy({ model: "nano-banana-3", prompt: "  " }))).toBe("REQ_MISSING_PROMPT");
  });

  it("[SRV-33] rejects non-array images, illegal data URLs, non-whitelisted MIME and wrong base64", () => {
    const badImages: unknown[] = [
      "not-an-array",
      null,
      {},
      [123],
      ["not a data url"],
      ["data:text/plain;base64," + B64],
      ["data:image/bmp;base64," + B64],
      ["data:image/png;base64,"],
      ["data:image/png;base64,!!!!"],
      [{ mime: "image/bmp", b64: B64 }],
      [{ mime: "image/png", b64: "" }],
      [{ mime: "image/png", b64: "!!!!" }],
      [{ mime: "image/png" }],
    ];
    for (const images of badImages) {
      expect(codeOf(() => parseBananaLegacy({ model: "nano-banana-3", prompt: "x", images }))).toBe("REQ_BAD_FORMAT");
    }
  });

  it("[SRV-33] rejects more than 8 images and invalid mask shapes before any loading", () => {
    expect(
      codeOf(() =>
        parseBananaLegacy({
          model: "nano-banana-3",
          prompt: "x",
          images: Array.from({ length: 9 }, () => DATA_URL),
        }),
      ),
    ).toBe("REQ_BAD_FORMAT");
    expect(
      codeOf(() =>
        parseBananaLegacy({
          model: "nano-banana-3",
          prompt: "x",
          images: Array.from({ length: 8 }, () => DATA_URL),
          mask: MASK,
        }),
      ),
    ).toBe("REQ_BAD_FORMAT");
    expect(codeOf(() => parseBananaLegacy({ model: "nano-banana-3", prompt: "x", mask: "bad" }))).toBe(
      "REQ_BAD_FORMAT",
    );
    expect(codeOf(() => parseBananaLegacy({ model: "nano-banana-3", prompt: "x", mask: "" }))).toBe(
      "REQ_BAD_FORMAT",
    );
    expect(
      codeOf(() =>
        parseBananaLegacy({ model: "nano-banana-3", prompt: "x", images: [DATA_URL, DATA_URL], mask: MASK }),
      ),
    ).toBe("REQ_BAD_FORMAT");
    expect(
      codeOf(() =>
        parseBananaLegacy({ model: "nano-banana-3", prompt: "x", images: [DATA_URL], mask: { mime: "image/bmp", b64: B64 } }),
      ),
    ).toBe("REQ_BAD_FORMAT");
  });

  it("[SRV-09] rejects null, arrays, unknown fields and missing model/prompt with contract errors", () => {
    for (const input of [null, undefined, [], "x", 42, true]) {
      expect(codeOf(() => parseBananaLegacy(input))).toBe("REQ_BAD_FORMAT");
    }
    expect(codeOf(() => parseBananaLegacy({ prompt: "x", model: "nano-banana-3", unknown: 1 }))).toBe("REQ_BAD_FORMAT");
    expect(codeOf(() => parseBananaLegacy({ prompt: "x" }))).toBe("REQ_BAD_FORMAT");
    expect(codeOf(() => parseBananaLegacy({ model: "", prompt: "x" }))).toBe("REQ_BAD_FORMAT");
    expect(codeOf(() => parseBananaLegacy({ model: "nano-banana-3" }))).toBe("REQ_BAD_FORMAT");
    expect(codeOf(() => parseBananaLegacy({ model: "nano-banana-3", prompt: 7 }))).toBe("REQ_BAD_FORMAT");
  });
});

describe("optimize JSON schema", () => {
  it("parses the old optimize shape, trims prompt/model, and defaults hasReference to false", () => {
    expect(
      parseOptimizeBody({ prompt: "  一只猫  ", model: "  gpt-4o ", size: "1:1", hasReference: true, avoid: "重复" }),
    ).toEqual({ prompt: "一只猫", model: "gpt-4o", size: "1:1", hasReference: true, avoid: "重复" });
    expect(parseOptimizeBody({ prompt: "一只猫" })).toEqual({ prompt: "一只猫", hasReference: false });
  });

  it("[SRV-09] rejects null/arrays/bad types/unknown fields, including non-string avoid", () => {
    for (const input of [null, undefined, [], "x", 42, true]) {
      expect(codeOf(() => parseOptimizeBody(input))).toBe("REQ_BAD_FORMAT");
    }
    for (const patch of [
      { prompt: 7 },
      { prompt: null },
      { model: 4 },
      { size: {} },
      { hasReference: "true" },
      { avoid: 123 },
      { variant: "a" },
      { unknown: true },
    ]) {
      expect(codeOf(() => parseOptimizeBody({ prompt: "x", ...patch }))).toBe("REQ_BAD_FORMAT");
    }
    expect(() => parseOptimizeBody({ prompt: "x", avoid: 123 })).toThrow();
  });

  it("uses prompt-specific errors for empty and overlong prompts", () => {
    expect(codeOf(() => parseOptimizeBody({ prompt: "   " }))).toBe("REQ_MISSING_PROMPT");
    expect(codeOf(() => parseOptimizeBody({}))).toBe("REQ_BAD_FORMAT");
    expect(codeOf(() => parseOptimizeBody({ prompt: "成".repeat(2001) }))).toBe("REQ_PROMPT_TOO_LONG");
    expect(parseOptimizeBody({ prompt: "成".repeat(2000) }).prompt).toBe("成".repeat(2000));
  });
});

describe("probe JSON schema", () => {
  it("accepts all five probe steps and requires model for non-models steps", () => {
    for (const step of ["models", "image", "transparent", "chat", "gemini"] as const) {
      expect(parseProbeBody({ step, model: "  nano-banana-3  " })).toEqual({ step, model: "nano-banana-3" });
    }
    expect(parseProbeBody({ step: "models" })).toEqual({ step: "models", model: "" });
  });

  it("[SRV-09] rejects invalid steps, wrong types, unknown fields and missing model", () => {
    for (const input of [null, undefined, [], "x", 42, true, {}]) {
      expect(codeOf(() => parseProbeBody(input))).toBe("REQ_BAD_FORMAT");
    }
    for (const input of [
      { step: "nope", model: "x" },
      { step: 1, model: "x" },
      { step: "image" },
      { step: "image", model: "  " },
      { step: "image", model: 3 },
      { step: "models", extra: true },
    ]) {
      expect(codeOf(() => parseProbeBody(input))).toBe("REQ_BAD_FORMAT");
    }
  });
});
