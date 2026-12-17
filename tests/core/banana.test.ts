import { describe, expect, it } from "vitest";
import { bananaNativeUrl, buildBananaPayload, relayRootOf } from "@/lib/core/banana";

type BananaInput = Parameters<typeof buildBananaPayload>[0];

type BananaPart = {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  imageMetadata?: { referenceType: string };
};

type BananaPayload = {
  contents: Array<{ role: string; parts: BananaPart[] }>;
  generationConfig: {
    responseModalities: string[];
    imageConfig: Record<string, unknown>;
  };
};

function input(overrides: Partial<BananaInput> = {}): BananaInput {
  return {
    prompt: "一只猫",
    quality: "1k",
    size: "1:1",
    transparent: false,
    svgLayer: false,
    refs: [],
    ...overrides,
  };
}

function payload(overrides: Partial<BananaInput> = {}): BananaPayload {
  return buildBananaPayload(input(overrides)) as BananaPayload;
}

describe("banana: URL construction", () => {
  it("[ENG-16] keeps slash segments and encodes each model path segment", () => {
    expect(bananaNativeUrl("https://x.com/v1", "google/gemini-3-pro")).toBe(
      "https://x.com/v1beta/models/google/gemini-3-pro:generateContent"
    );
  });

  it("encodes spaces and percent signs per segment without escaping slashes", () => {
    expect(bananaNativeUrl("https://x.com/v1", "google/gemini 3% pro")).toBe(
      "https://x.com/v1beta/models/google/gemini%203%25%20pro:generateContent"
    );
    expect(bananaNativeUrl("https://x.com/v1", "models/google/gemini-3-pro")).toBe(
      "https://x.com/v1beta/models/google/gemini-3-pro:generateContent"
    );
  });

  it("does not duplicate /v1beta when the base URL already carries it", () => {
    expect(bananaNativeUrl("https://x.com/v1beta", "gemini-3-pro")).toBe(
      "https://x.com/v1beta/models/gemini-3-pro:generateContent"
    );
    expect(bananaNativeUrl("https://x.com/v1beta/", "gemini-3-pro")).toBe(
      "https://x.com/v1beta/models/gemini-3-pro:generateContent"
    );
    expect(bananaNativeUrl("https://x.com", "gemini-3-pro")).toBe(
      "https://x.com/v1beta/models/gemini-3-pro:generateContent"
    );
  });

  it("preserves site subpaths and strips only the /v1 suffix", () => {
    expect(bananaNativeUrl("https://x.com/sub/v1/", "gemini-3-pro")).toBe(
      "https://x.com/sub/v1beta/models/gemini-3-pro:generateContent"
    );
    expect(relayRootOf("https://x.com/sub/v1/")).toBe("https://x.com/sub");
    expect(relayRootOf("https://x.com/v1/")).toBe("https://x.com");
    expect(relayRootOf("https://x.com/sub/v1beta")).toBe("https://x.com/sub/v1beta");
    expect(relayRootOf("https://x.com/sub/")).toBe("https://x.com/sub");
    expect(relayRootOf("https://x.com")).toBe("https://x.com");
  });

  it("rejects query strings, hashes and credentials", () => {
    expect(() => bananaNativeUrl("https://x.com/v1?key=1", "gemini-3-pro")).toThrow();
    expect(() => bananaNativeUrl("https://x.com/v1#hash", "gemini-3-pro")).toThrow();
    expect(() => bananaNativeUrl("https://user:pass@x.com/v1", "gemini-3-pro")).toThrow();
    expect(() => bananaNativeUrl("not a url", "gemini-3-pro")).toThrow();
  });
});

describe("banana: buildBananaPayload", () => {
  it("[ENG-16] takes the raw prompt only and adds no client prefix", () => {
    const p = payload({ prompt: "一只猫" });
    expect(p.contents).toHaveLength(1);
    expect(p.contents[0].role).toBe("user");
    expect(p.contents[0].parts).toHaveLength(1);
    expect(p.contents[0].parts[0]).toEqual({ text: "一只猫" });
    expect(p.generationConfig.responseModalities).toEqual(["IMAGE"]);
  });

  it("maps quality to imageSize and whitelisted sizes to aspectRatio", () => {
    expect(payload({ quality: "1k" }).generationConfig.imageConfig.imageSize).toBe("1K");
    expect(payload({ quality: "2k" }).generationConfig.imageConfig.imageSize).toBe("2K");
    expect(payload({ quality: "4k" }).generationConfig.imageConfig.imageSize).toBe("4K");
    expect(payload({ size: "16:9" }).generationConfig.imageConfig.aspectRatio).toBe("16:9");
    expect(payload({ size: "4:5" }).generationConfig.imageConfig.aspectRatio).toBe("4:5");
  });

  it("omits aspectRatio for auto and for values outside the whitelist", () => {
    const auto = payload({ size: "auto" }).generationConfig.imageConfig;
    expect(auto).not.toHaveProperty("aspectRatio");
    const nonWhitelisted = payload({ size: "3:1" }).generationConfig.imageConfig;
    expect(nonWhitelisted).not.toHaveProperty("aspectRatio");
  });

  it("forces 1K SVG layering with task and without background", () => {
    const config = payload({
      quality: "4k",
      size: "16:9",
      transparent: true,
      svgLayer: true,
    }).generationConfig.imageConfig;
    expect(config.imageSize).toBe("1K");
    expect(config.aspectRatio).toBe("16:9");
    expect(config.task).toBe("SVG_LAYERING");
    expect(config).not.toHaveProperty("background");
  });

  it("only sends TRANSPARENT background for non-SVG images", () => {
    const transparent = payload({ quality: "4k", transparent: true }).generationConfig.imageConfig;
    expect(transparent.background).toBe("TRANSPARENT");
    expect(transparent.imageSize).toBe("4K");
    expect(transparent).not.toHaveProperty("task");

    const opaque = payload({ transparent: false }).generationConfig.imageConfig;
    expect(opaque).not.toHaveProperty("background");
    expect(opaque).not.toHaveProperty("task");
  });

  it("preserves reference order and base64 verbatim, then appends the MASK part", () => {
    const refs = [
      { mime: "image/png", base64: "QUJD+/==" },
      { mime: "image/jpeg", base64: "REVGRA==" },
    ];
    const mask = { mime: "image/png", base64: "TUFTIw==" };
    const parts = payload({ refs, mask }).contents[0].parts;
    expect(parts).toHaveLength(4);
    expect(parts[0].text).toBe("一只猫");
    expect(parts[1].inlineData).toEqual({ mimeType: "image/png", data: "QUJD+/==" });
    expect(parts[2].inlineData).toEqual({ mimeType: "image/jpeg", data: "REVGRA==" });
    expect(parts[3]).toEqual({
      inlineData: { mimeType: "image/png", data: "TUFTIw==" },
      imageMetadata: { referenceType: "MASK" },
    });
  });

  it("does not add a mask part when mask is absent", () => {
    const parts = payload({ refs: [{ mime: "image/png", base64: "QQ==" }] }).contents[0].parts;
    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({ text: "一只猫" });
    expect(parts[1]).toEqual({ inlineData: { mimeType: "image/png", data: "QQ==" } });
  });
});
