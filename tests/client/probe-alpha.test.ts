import { describe, expect, it, vi } from "vitest";
import { measureAlpha, type AlphaDeps } from "@/lib/client/probe-alpha";

type PixelData = Uint8ClampedArray<ArrayBuffer>;

function pixels(alphaValues: number[]): PixelData {
  const data = new Uint8ClampedArray(alphaValues.length * 4);
  alphaValues.forEach((alpha, index) => {
    data[index * 4] = 10;
    data[index * 4 + 1] = 20;
    data[index * 4 + 2] = 30;
    data[index * 4 + 3] = alpha;
  });
  return data;
}

function makeBitmap(width: number, height: number, close = vi.fn()) {
  return { width, height, close };
}

function makeDeps(data: PixelData) {
  const bitmap = makeBitmap(1024, 512);
  const createImageBitmap = vi.fn(async () => bitmap);
  const drawImage = vi.fn();
  const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => ({
    data,
    width: w,
    height: h,
  }));
  const getContext = vi.fn(() => ({ drawImage, getImageData }));
  const makeCanvas = vi.fn(() => ({ getContext }));
  const deps = {
    createImageBitmap: createImageBitmap as unknown as typeof createImageBitmap,
    makeCanvas: makeCanvas as unknown as AlphaDeps["makeCanvas"],
  };
  return { bitmap, createImageBitmap, drawImage, getImageData, getContext, makeCanvas, deps };
}

const BLOB = new Blob(["pixels"], { type: "image/png" });

describe("measureAlpha (probe-alpha)", () => {
  it("[UI-24][DATA-18] downscales to a 512 long edge once, draws once and reads pixels once", async () => {
    const harness = makeDeps(pixels(Array.from({ length: 512 * 256 }, () => 255)));
    const result = await measureAlpha(BLOB, "image/png", harness.deps);

    expect(harness.createImageBitmap).toHaveBeenCalledTimes(1);
    expect(harness.createImageBitmap).toHaveBeenCalledWith(BLOB);
    expect(harness.makeCanvas).toHaveBeenCalledTimes(1);
    expect(harness.makeCanvas).toHaveBeenCalledWith(512, 256);
    expect(harness.getContext).toHaveBeenCalledTimes(1);
    expect(harness.getContext).toHaveBeenCalledWith("2d");
    expect(harness.drawImage).toHaveBeenCalledTimes(1);
    expect(harness.drawImage).toHaveBeenCalledWith(harness.bitmap, 0, 0, 512, 256);
    expect(harness.getImageData).toHaveBeenCalledTimes(1);
    expect(harness.getImageData).toHaveBeenCalledWith(0, 0, 512, 256);
    expect(result).toEqual({ width: 1024, height: 512, transparentRatio: 0 });
  });

  it("never upscales an already small image and reports the original dimensions", async () => {
    const bitmap = makeBitmap(200, 100);
    const data = pixels([255, 255, 255, 255]);
    const getImageData = vi.fn(() => ({ data }));
    const drawImage = vi.fn();
    const makeCanvas = vi.fn(() => ({ getContext: () => ({ drawImage, getImageData }) }));
    const deps: AlphaDeps = {
      createImageBitmap: (async () => bitmap) as unknown as typeof createImageBitmap,
      makeCanvas,
    };

    const result = await measureAlpha(BLOB, "image/png", deps);

    expect(makeCanvas).toHaveBeenCalledWith(200, 100);
    expect(result).toEqual({ width: 200, height: 100, transparentRatio: 0 });
  });

  it("counts pixels with alpha below 250 (250 itself is opaque) as transparent", async () => {
    const harness = makeDeps(pixels([255, 249, 250, 0]));
    const result = await measureAlpha(BLOB, "image/png", harness.deps);

    expect(result).toEqual({ width: 1024, height: 512, transparentRatio: 0.5 });
  });

  it("rounds the downscaled size but keeps both edges at least one pixel", async () => {
    const harness = makeDeps(pixels([255]));
    harness.createImageBitmap.mockResolvedValueOnce(makeBitmap(1, 1000));
    await measureAlpha(BLOB, "image/png", harness.deps);
    expect(harness.makeCanvas).toHaveBeenCalledWith(1, 512);
  });

  it("closes the bitmap after a successful measurement", async () => {
    const harness = makeDeps(pixels([255, 0]));
    await measureAlpha(BLOB, "image/png", harness.deps);
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
  });

  it("closes the bitmap and returns null when drawImage throws", async () => {
    const harness = makeDeps(pixels([255]));
    harness.drawImage.mockImplementation(() => {
      throw new Error("tainted canvas");
    });

    await expect(measureAlpha(BLOB, "image/png", harness.deps)).resolves.toBeNull();
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
  });

  it("closes the bitmap and returns null when getImageData throws", async () => {
    const harness = makeDeps(pixels([255]));
    harness.getImageData.mockImplementation(() => {
      throw new Error("read failed");
    });

    await expect(measureAlpha(BLOB, "image/png", harness.deps)).resolves.toBeNull();
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
  });

  it("returns null without throwing when a 2d context is unavailable, still closing the bitmap", async () => {
    const harness = makeDeps(pixels([255]));
    harness.getContext.mockReturnValue(null as unknown as ReturnType<typeof harness.getContext>);

    await expect(measureAlpha(BLOB, "image/png", harness.deps)).resolves.toBeNull();
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
  });

  it("returns null for SVG without decoding or creating a canvas", async () => {
    const harness = makeDeps(pixels([255]));
    await expect(measureAlpha(BLOB, "image/svg+xml", harness.deps)).resolves.toBeNull();
    await expect(measureAlpha(BLOB, " IMAGE/SVG+XML; charset=utf-8", harness.deps)).resolves.toBeNull();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
    expect(harness.makeCanvas).not.toHaveBeenCalled();
  });

  it("returns null for non-image mimes without calling the decoder", async () => {
    const harness = makeDeps(pixels([255]));
    await expect(measureAlpha(BLOB, "application/json", harness.deps)).resolves.toBeNull();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
  });

  it("returns null without throwing when canvas/bitmap APIs are unavailable", async () => {
    const createImageBitmap = vi.fn(async () => makeBitmap(10, 10));
    await expect(
      measureAlpha(BLOB, "image/png", { createImageBitmap: createImageBitmap as unknown as typeof createImageBitmap })
    ).resolves.toBeNull();
    await expect(measureAlpha(BLOB, "image/png", {})).resolves.toBeNull();
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("returns null without throwing when createImageBitmap rejects", async () => {
    const harness = makeDeps(pixels([255]));
    harness.createImageBitmap.mockRejectedValueOnce(new Error("decode failed"));
    await expect(measureAlpha(BLOB, "image/png", harness.deps)).resolves.toBeNull();
  });

  it("returns null and closes the bitmap for zero-sized bitmaps", async () => {
    const harness = makeDeps(pixels([255]));
    const zeroSized = makeBitmap(0, 100);
    harness.createImageBitmap.mockResolvedValueOnce(zeroSized);
    await expect(measureAlpha(BLOB, "image/png", harness.deps)).resolves.toBeNull();
    expect(zeroSized.close).toHaveBeenCalledTimes(1);
  });

  it("returns a zero ratio for an empty pixel buffer", async () => {
    const harness = makeDeps(pixels([]));
    await expect(measureAlpha(BLOB, "image/png", harness.deps)).resolves.toEqual({
      width: 1024,
      height: 512,
      transparentRatio: 0,
    });
  });
});