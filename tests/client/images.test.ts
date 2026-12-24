// @vitest-environment happy-dom
import { StrictMode, createElement } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unzipSync } from "fflate";
import { ApiError } from "@/lib/core/errors";
import {
  base64ToBlob,
  blobToBase64,
  blobToDataUrl,
  contentHash,
  createThumbnail,
  dataUrlToBlob,
  downloadBatch,
  downloadBlob,
  downloadZip,
  extOf,
  imageDims,
  imageHasAlpha,
  prepareReference,
  saveToGallery,
  scanAlpha,
  sha256Hex,
  type ImageCodecDeps,
} from "@/lib/client/images";
import { useObjectUrl } from "@/lib/client/use-object-url";

type CloseSpy = ReturnType<typeof vi.fn>;
type FakeBitmap = { width: number; height: number; close: CloseSpy };

type FakeCodec = {
  deps: ImageCodecDeps;
  conversions: Array<{ type: string; quality?: number }>;
  canvasSizes: Array<[number, number]>;
  drawnSizes: Array<{ width: number; height: number }>;
  getImageDataCalls: Array<[number, number, number, number]>;
  createSpy: ReturnType<typeof vi.fn>;
  close: CloseSpy;
  bitmap: FakeBitmap;
};

/** A tiny, fully injectable ImageCodecDeps double. Defaults to an opaque black 100x100 image. */
function fakeCodec(options: {
  width?: number;
  height?: number;
  bitmap?: FakeBitmap;
  onConvert?: (o: { type: string; quality?: number }) => void;
  pixels?: (w: number, h: number) => Uint8ClampedArray;
  outSize?: number;
  failDecode?: Error;
} = {}): FakeCodec {
  const width = options.width ?? 100;
  const height = options.height ?? 100;
  const close = options.bitmap?.close ?? vi.fn();
  const bitmap = options.bitmap ?? { width, height, close };
  const conversions: Array<{ type: string; quality?: number }> = [];
  const canvasSizes: Array<[number, number]> = [];
  const drawnSizes: Array<{ width: number; height: number }> = [];
  const getImageDataCalls: Array<[number, number, number, number]> = [];

  const ctx = {
    drawImage: vi.fn((_img: unknown, _x: number, _y: number, w?: number, h?: number) => {
      drawnSizes.push({ width: w ?? bitmap.width, height: h ?? bitmap.height });
    }),
    getImageData: vi.fn((x: number, y: number, w: number, h: number) => {
      getImageDataCalls.push([x, y, w, h]);
      const data = options.pixels ? options.pixels(w, h) : new Uint8ClampedArray(w * h * 4).fill(255);
      return { data, width: w, height: h };
    }),
  };
  const canvas = {
    getContext: vi.fn(() => ctx),
    convertToBlob: vi.fn(async (o: { type: string; quality?: number }) => {
      conversions.push(o);
      options.onConvert?.(o);
      return new Blob([new Uint8Array(options.outSize ?? 1024)], { type: o.type });
    }),
  };
  const createSpy = vi.fn(async () => {
    if (options.failDecode) throw options.failDecode;
    return bitmap as unknown as ImageBitmap;
  });
  const deps: ImageCodecDeps = {
    createImageBitmap: createSpy as unknown as ImageCodecDeps["createImageBitmap"],
    makeCanvas: vi.fn((w: number, h: number) => {
      canvasSizes.push([w, h]);
      return canvas as unknown as ReturnType<NonNullable<ImageCodecDeps["makeCanvas"]>>;
    }),
  };
  return { deps, conversions, canvasSizes, drawnSizes, getImageDataCalls, createSpy, close, bitmap };
}

function sizedBlob(bytes: number, type: string): Blob {
  const data = new Uint8Array(bytes);
  data.fill(7);
  return new Blob([data], { type });
}

function fakeDoc() {
  const clicked = vi.fn();
  const doc: {
    createdUrl?: string;
    clicked: ReturnType<typeof vi.fn>;
    createElement: ReturnType<typeof vi.fn>;
    body: { appendChild: ReturnType<typeof vi.fn> };
  } = { clicked, createElement: vi.fn(), body: { appendChild: vi.fn() } };
  const anchor: { href: string; download: string; click: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } = {
    href: "",
    download: "",
    click: clicked,
    remove: vi.fn(),
  };
  Object.defineProperty(anchor, "href", {
    get: () => doc.createdUrl ?? "",
    set: (value: string) => {
      doc.createdUrl = value;
    },
  });
  doc.createElement = vi.fn(() => anchor);
  return doc as unknown as Document & typeof doc;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("base64 / data URL helpers", () => {
  it("[ENG-23] blobToBase64/base64ToBlob round-trips 4MB byte-for-byte", async () => {
    const original = new Uint8Array(4 * 1024 * 1024);
    for (let i = 0; i < original.length; i++) original[i] = (i * 131 + (i >>> 8)) & 0xff;
    const blob = new Blob([original], { type: "image/png" });

    const b64 = await blobToBase64(blob);
    expect(b64.length).toBeGreaterThan(5_000_000);
    expect(b64).not.toMatch(/\s/);

    const back = base64ToBlob(b64, "image/png; charset=utf-8");
    expect(back.type).toBe("image/png");
    expect(back.size).toBe(original.length);
    const bytes = new Uint8Array(await back.arrayBuffer());
    for (let i = 0; i < original.length; i++) {
      if (bytes[i] !== original[i]) throw new Error("byte mismatch at " + i);
    }
  });

  it("encodes base64 in chunks instead of one enormous btoa call", async () => {
    const spy = vi.spyOn(globalThis, "btoa");
    const b64 = await blobToBase64(new Blob([new Uint8Array(300_000).fill(65)]));
    expect(b64.length).toBeGreaterThan(300_000);
    expect(spy.mock.calls.length).toBeGreaterThan(1);
    for (const call of spy.mock.calls) expect(String(call[0]).length).toBeLessThan(100_000);
  });

  it("normalizes MIME parameters for blobs and converts in both directions", async () => {
    const blob = new Blob(["hello image"], { type: "image/webp" });
    const dataUrl = await blobToDataUrl(blob);
    expect(dataUrl.startsWith("data:image/webp;base64,")).toBe(true);
    const parsed = dataUrlToBlob(dataUrl);
    expect(parsed.mime).toBe("image/webp");
    expect(parsed.blob.type).toBe("image/webp");
    expect(await parsed.blob.text()).toBe("hello image");

    const plain = base64ToBlob("aGVsbG8=", "IMAGE/PNG; charset=utf-8");
    expect(plain.type).toBe("image/png");
    expect(await plain.text()).toBe("hello");

    const spaced = base64ToBlob("aGVs\nbG8=", "image/png");
    expect(await spaced.text()).toBe("hello");
  });

  it("extOf normalizes case and MIME parameters", () => {
    expect(extOf("image/png; charset=utf-8")).toBe("png");
    expect(extOf(" IMAGE/JPEG ; q=1")).toBe("jpg");
    expect(extOf("image/webp")).toBe("webp");
    expect(extOf("IMAGE/SVG+XML")).toBe("svg");
    expect(extOf("image/svg+xml;charset=utf-8")).toBe("svg");
    expect(extOf("")).toBe("png");
  });
});

describe("hashing", () => {
  it("computes the standard sha256 vector with WebCrypto", async () => {
    const blob = new Blob(["abc"]);
    expect(await sha256Hex(blob)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("JS fallback equals WebCrypto for long and short inputs", async () => {
    for (const bytes of [new Uint8Array(0), new TextEncoder().encode("abc"), new Uint8Array(1000).map((_, i) => i & 0xff)]) {
      const blob = new Blob([bytes]);
      const subtle = globalThis.crypto.subtle;
      const expected = Array.from(new Uint8Array(await subtle.digest("SHA-256", await blob.arrayBuffer())))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      vi.stubGlobal("crypto", {});
      expect(await sha256Hex(blob)).toBe(expected);
      vi.unstubAllGlobals();
    }
  });

  it("contentHash caches per Blob object: one digest call for repeated/concurrent calls", async () => {
    const digest = vi.spyOn(crypto.subtle, "digest");
    const blob = new Blob(["same blob"]);
    const [a, b] = await Promise.all([contentHash(blob), contentHash(blob)]);
    expect(a).toBe(b);
    expect(a).toHaveLength(64);
    expect(digest).toHaveBeenCalledTimes(1);
    await contentHash(blob);
    expect(digest).toHaveBeenCalledTimes(1);
    await contentHash(new Blob(["same blob"]));
    expect(digest).toHaveBeenCalledTimes(2);
  });
});

describe("image codecs", () => {
  it("[DATA-18] scanAlpha finds tiny transparent regions and imageHasAlpha closes bitmap", async () => {
    const rgba = new Uint8ClampedArray(100 * 100 * 4).fill(255);
    rgba[(50 * 100 + 50) * 4 + 3] = 0;
    expect(scanAlpha(rgba, 100, 100)).toBe(true);
    expect(scanAlpha(new Uint8ClampedArray(4).fill(255), 1, 1)).toBe(false);
    const close = vi.fn();
    let converted = 0;
    const deps = fakeCodec({ width: 100, height: 100, bitmap: { width: 100, height: 100, close }, onConvert: () => converted++ });
    await imageHasAlpha(new Blob(["x"]), "image/png", deps.deps);
    expect(close).toHaveBeenCalledOnce();
  });

  it("imageHasAlpha returns false immediately for JPEG and scans all pixels without missing a tiny region", async () => {
    const jpegCodec = fakeCodec();
    expect(await imageHasAlpha(new Blob(["x"]), "image/jpeg", jpegCodec.deps)).toBe(false);
    expect(jpegCodec.createSpy).not.toHaveBeenCalled();

    const opaque = fakeCodec({ width: 400, height: 400 });
    expect(await imageHasAlpha(new Blob(["x"]), "image/png", opaque.deps)).toBe(false);

    const tiny = fakeCodec({
      width: 400,
      height: 400,
      pixels: (w, h) => {
        const data = new Uint8ClampedArray(w * h * 4).fill(255);
        if (w === 400 && h === 400) data[(123 * 400 + 321) * 4 + 3] = 249;
        return data;
      },
    });
    expect(await imageHasAlpha(new Blob(["x"]), "image/webp", tiny.deps)).toBe(true);
    expect(tiny.getImageDataCalls.some((c) => c[2] === 256 && c[3] === 256)).toBe(true);
    expect(tiny.getImageDataCalls.some((c) => c[2] === 400 && c[3] === 400)).toBe(true);
    expect(tiny.close).toHaveBeenCalledOnce();
  });

  it("imageHasAlpha closes the bitmap even when reading pixels fails", async () => {
    const broken = fakeCodec({
      width: 100,
      height: 100,
      pixels: () => {
        throw new Error("getImageData failed");
      },
    });
    expect(await imageHasAlpha(new Blob(["x"]), "image/png", broken.deps)).toBe(false);
    expect(broken.close).toHaveBeenCalledOnce();
  });

  it("imageDims reads real dimensions and always closes the bitmap", async () => {
    const codec = fakeCodec({ width: 1234, height: 567 });
    expect(await imageDims(new Blob(["x"]), codec.deps)).toEqual({ width: 1234, height: 567 });
    expect(codec.close).toHaveBeenCalledOnce();
    expect(codec.createSpy).toHaveBeenCalledOnce();

    const bad = fakeCodec({ failDecode: new Error("bad image") });
    await expect(imageDims(new Blob(["x"]), bad.deps)).rejects.toThrow("bad image");
  });

  it("createThumbnail caps the longest edge at 320 and preserves transparent PNG/WebP formats", async () => {
    const pngCodec = fakeCodec({ width: 1000, height: 500, outSize: 2000 });
    const png = await createThumbnail(new Blob(["x"], { type: "image/png" }), undefined, pngCodec.deps);
    expect(png.type).toBe("image/png");
    expect(pngCodec.canvasSizes.at(-1)).toEqual([320, 160]);
    expect(pngCodec.conversions[0].type).toBe("image/png");
    expect(pngCodec.close).toHaveBeenCalledOnce();

    const webpCodec = fakeCodec({ width: 500, height: 1000, outSize: 2000 });
    const webp = await createThumbnail(new Blob(["x"], { type: "image/webp" }), 100, webpCodec.deps);
    expect(webp.type).toBe("image/webp");
    expect(webpCodec.canvasSizes.at(-1)).toEqual([50, 100]);
    expect(webpCodec.conversions[0].type).toBe("image/webp");
  });
});

describe("prepareReference", () => {
  it("auto: >512KB becomes <=1024-long-edge JPEG q0.85 and returns its sha256", async () => {
    const blob = sizedBlob(600 * 1024, "image/png");
    const codec = fakeCodec({ width: 4000, height: 2000, outSize: 40_000 });
    const out = await prepareReference(blob, "auto", { deps: codec.deps });
    expect(out.blob).not.toBe(blob);
    expect(out.mime).toBe("image/jpeg");
    expect(out.blob.type).toBe("image/jpeg");
    expect(out.width).toBe(1024);
    expect(out.height).toBe(512);
    expect(Math.max(out.width, out.height)).toBeLessThanOrEqual(1024);
    expect(codec.conversions).toEqual([{ type: "image/jpeg", quality: 0.85 }]);
    expect(out.sha256).toBe(await sha256Hex(out.blob));
    expect(codec.close).toHaveBeenCalledOnce();
  });

  it("hd: >2MB becomes <=2048-long-edge JPEG q0.9", async () => {
    const blob = sizedBlob(2 * 1024 * 1024 + 1, "image/png");
    const codec = fakeCodec({ width: 5000, height: 1000, outSize: 90_000 });
    const out = await prepareReference(blob, "hd", { deps: codec.deps });
    expect(out.mime).toBe("image/jpeg");
    expect(Math.max(out.width, out.height)).toBe(2048);
    expect(out.height).toBe(410);
    expect(codec.conversions).toEqual([{ type: "image/jpeg", quality: 0.9 }]);
  });

  it("auto at exactly the threshold stays original", async () => {
    const blob = sizedBlob(512 * 1024, "image/png");
    const codec = fakeCodec({ width: 300, height: 200 });
    const out = await prepareReference(blob, "auto", { deps: codec.deps });
    expect(out.blob).toBe(blob);
    expect(out.mime).toBe("image/png");
    expect(out.width).toBe(300);
    expect(codec.conversions).toHaveLength(0);
  });

  it("original >4MB is rejected; original <=4MB is returned untouched", async () => {
    const codec = fakeCodec({ width: 100, height: 100 });
    await expect(prepareReference(sizedBlob(4 * 1024 * 1024 + 1, "image/png"), "original", { deps: codec.deps }))
      .rejects.toThrow(/^原图超过/);

    const blob = sizedBlob(1024, "image/png");
    const out = await prepareReference(blob, "original", { deps: codec.deps });
    expect(out.blob).toBe(blob);
    expect(out.mime).toBe("image/png");
    expect(out.sha256).toBe(await contentHash(blob));
    expect(codec.close).toHaveBeenCalled();
  });

  it("keeps the original when compression makes it larger, but rejects if the result still exceeds the limit", async () => {
    const blob = sizedBlob(600 * 1024, "image/png");
    const larger = fakeCodec({ width: 2000, height: 1000, outSize: 700 * 1024 });
    const kept = await prepareReference(blob, "auto", { deps: larger.deps });
    expect(kept.blob).toBe(blob);
    expect(kept.mime).toBe("image/png");
    expect(kept.width).toBe(2000);
    expect(kept.height).toBe(1000);
    expect(kept.sha256).toBe(await contentHash(blob));

    const big = sizedBlob(1200 * 1024, "image/png");
    const notSmaller = fakeCodec({ width: 2000, height: 1000, outSize: 1300 * 1024 });
    await expect(prepareReference(big, "auto", {
      deps: notSmaller.deps,
      thresholds: { autoKB: 512, hdKB: 2048, originalMB: 1 },
    })).rejects.toThrow(/^原图超过/);
  });

  it("[SRV-24] rejects when a smaller result is still over the single-file limit", async () => {
    const blob = sizedBlob(1200 * 1024, "image/png");
    const codec = fakeCodec({ width: 2000, height: 1000, outSize: 1100 * 1024 });
    await expect(prepareReference(blob, "auto", {
      deps: codec.deps,
      thresholds: { autoKB: 512, hdKB: 2048, originalMB: 1 },
    })).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects disallowed MIME, empty files and corrupt images", async () => {
    const codec = fakeCodec();
    await expect(prepareReference(new Blob(["x"], { type: "text/plain" }), "auto", { deps: codec.deps }))
      .rejects.toBeInstanceOf(ApiError);
    await expect(prepareReference(new Blob([], { type: "image/png" }), "auto", { deps: codec.deps }))
      .rejects.toBeInstanceOf(ApiError);
    await expect(prepareReference(sizedBlob(100, "image/png"), "auto", {
      deps: fakeCodec({ failDecode: new Error("decode failed") }).deps,
    })).rejects.toBeInstanceOf(ApiError);
  });

  it("normalizes MIME parameters and honors env threshold/edge overrides", async () => {
    const codec = fakeCodec({ width: 400, height: 200, outSize: 100 });
    const plain = await prepareReference(sizedBlob(100, "IMAGE/PNG; charset=utf-8"), "auto", { deps: codec.deps });
    expect(plain.mime).toBe("image/png");

    vi.stubEnv("NEXT_PUBLIC_REF_COMPRESS_THRESHOLD_KB", "1");
    vi.stubEnv("NEXT_PUBLIC_REF_COMPRESS_MAX_EDGE", "100");
    const out = await prepareReference(sizedBlob(2048, "image/png"), "auto", { deps: codec.deps });
    expect(out.mime).toBe("image/jpeg");
    expect(out.width).toBe(100);
    expect(out.height).toBe(50);
  });
});

describe("download and gallery", () => {
  it("[DATA-15] extOf strips MIME parameters and download revokes lazily", () => {
    expect(extOf("image/png; charset=utf-8")).toBe("png");
    expect(extOf("IMAGE/SVG+XML")).toBe("svg");
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-url");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const schedule = vi.fn();
    const doc = fakeDoc();
    downloadBlob(new Blob(["x"]), "a.png", { doc, revokeMs: 10_000, schedule } as never);
    expect(doc.createdUrl).toMatch(/^blob:/);
    expect(doc.clicked).toHaveBeenCalledOnce();
    expect(createSpy).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 10_000);
    expect(revokeSpy).not.toHaveBeenCalled();
    schedule.mock.calls[0][0]();
    expect(revokeSpy).toHaveBeenCalledWith("blob:test-url");
  });

  it("[DATA-15] downloadBatch awaits sequentially and summarizes successes/failures", async () => {
    const calls: string[] = [];
    const download = vi.fn(async (_blob: Blob, name: string) => {
      calls.push(name);
      if (name === "b.png") throw new Error("网络中断");
    });
    const result = await downloadBatch(
      [
        { blob: new Blob(["a"]), filename: "a.png" },
        { blob: new Blob(["b"]), filename: "b.png" },
        { blob: new Blob(["c"]), filename: "c.png" },
      ],
      download,
    );
    expect(download).toHaveBeenCalledTimes(3);
    expect(calls).toEqual(["a.png", "b.png", "c.png"]);
    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.failures[0]).toContain("b.png");
    expect(result.failures[0]).toContain("网络中断");
    expect(result.summary).toContain("成功 2");
    expect(result.summary).toContain("失败 1");
    expect(result.summary).toContain("网络中断");
  });

  it("[DATA-15] downloadZip creates one zip with every image, deduplicates names, and rejects an empty batch", async () => {
    const download = vi.fn(async (_blob: Blob, _name: string) => undefined);
    const result = await downloadZip(
      [
        { blob: new Blob(["a"]), filename: "a.png" },
        { blob: new Blob(["b"]), filename: "b.png" },
        { blob: new Blob(["a"]), filename: "a.png" },
        { blob: new Blob(["x"]), filename: "  " },
      ],
      "layers",
      download,
    );
    expect(download).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ count: 4, filename: "layers.zip", bytes: expect.any(Number) });
    const [blob, name] = download.mock.calls[0];
    expect(name).toBe("layers.zip");
    expect(blob.type).toBe("application/zip");
    const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual(["a-2.png", "a.png", "b.png", "image.png"].sort());
    expect(new TextDecoder().decode(entries["a-2.png"])).toBe("a");
    expect(new TextDecoder().decode(entries["b.png"])).toBe("b");
    await expect(downloadZip([], "empty.zip")).rejects.toThrow("没有可打包的图片");
  });

  it("saveToGallery uses only Capacitor media and always passes albumIdentifier", async () => {
    const media = {
      savePhoto: vi.fn(async (options: { path?: string; albumIdentifier?: string }) => {
        void options;
        return undefined;
      }),
    };
    const createElement = vi.spyOn(document, "createElement");
    await saveToGallery(new Blob(["x"], { type: "image/png" }), {
      filename: "a.png",
      albumIdentifier: "AI Image Gen",
      isAndroid: false,
      media,
    });
    expect(media.savePhoto).toHaveBeenCalledOnce();
    expect(media.savePhoto.mock.calls[0][0].albumIdentifier).toBe("AI Image Gen");
    expect(String(media.savePhoto.mock.calls[0][0].path)).toMatch(/^data:image\/png;base64,/);
    expect(createElement).not.toHaveBeenCalled();
  });

  it("saveToGallery on Android uses chunked base64 and rethrows failures", async () => {
    const media = {
      savePhoto: vi.fn(async () => undefined),
      savePhotoFromBase64: vi.fn(async (options: { base64: string; albumIdentifier: string; fileName: string }) => {
        void options;
        return undefined;
      }),
    };
    await saveToGallery(new Blob(["x"], { type: "image/png" }), {
      filename: "photo.png",
      albumIdentifier: "AI Image Gen",
      isAndroid: true,
      media,
    });
    expect(media.savePhotoFromBase64).toHaveBeenCalledOnce();
    expect(media.savePhoto).not.toHaveBeenCalled();
    const arg = media.savePhotoFromBase64.mock.calls[0][0];
    expect(arg.albumIdentifier).toBe("AI Image Gen");
    expect(arg.base64).not.toContain("data:");
    expect(arg.fileName).toBe("photo");

    media.savePhotoFromBase64.mockRejectedValueOnce(new Error("gallery failed"));
    await expect(saveToGallery(new Blob(["x"], { type: "image/png" }), {
      filename: "photo.png",
      albumIdentifier: "AI Image Gen",
      isAndroid: true,
      media,
    })).rejects.toThrow("gallery failed");

    await expect(saveToGallery(new Blob(["x"], { type: "image/png" }), {
      filename: "photo.png",
      albumIdentifier: "",
      isAndroid: true,
      media,
    })).rejects.toThrow(/albumIdentifier|相册/);
  });
});

describe("useObjectUrl", () => {
  let seq = 0;
  let created: string[];
  let revoked: string[];

  beforeEach(() => {
    seq = 0;
    created = [];
    revoked = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = "blob:test-" + ++seq;
      created.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      revoked.push(url);
    });
  });

  function Probe({ blob }: { blob: Blob | null }) {
    const url = useObjectUrl(blob);
    return createElement("span", { "data-testid": "url" }, url ?? "");
  }

  const strict = (blob: Blob | null) => createElement(StrictMode, null, createElement(Probe, { blob }));

  it("StrictMode keeps exactly one live URL, revokes on blob change, and revokes on unmount", async () => {
    const first = new Blob(["first"], { type: "image/png" });
    const second = new Blob(["second"], { type: "image/png" });
    const view = render(strict(first));
    await waitFor(() => expect(screen.getByTestId("url").textContent).toMatch(/^blob:/));
    const live = created.filter((u) => !revoked.includes(u));
    expect(live).toHaveLength(1);
    expect(screen.getByTestId("url").textContent).toBe(live[0]);
    expect(created.length).toBeLessThanOrEqual(2);

    view.rerender(strict(second));
    await waitFor(() => expect(screen.getByTestId("url").textContent).not.toBe(live[0]));
    expect(revoked).toContain(live[0]);
    const next = screen.getByTestId("url").textContent;
    expect(next).toMatch(/^blob:/);
    expect(created).toContain(next);

    view.unmount();
    expect(revoked).toContain(next);
  });

  it("does not recreate the URL on an unrelated re-render", async () => {
    const blob = new Blob(["same"], { type: "image/png" });
    const view = render(createElement(Probe, { blob }));
    await waitFor(() => expect(screen.getByTestId("url").textContent).toMatch(/^blob:/));
    const count = created.length;
    view.rerender(createElement(Probe, { blob }));
    expect(created.length).toBe(count);
  });
});
