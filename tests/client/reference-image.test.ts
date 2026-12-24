import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCEPTED_REFERENCE_TYPES,
  MAX_REFERENCES,
  ORIGINAL_MAX_MB,
  REMOVAL_TOASTS,
  prepareReferences,
  rewritePromptAfterRemoval,
} from "@/lib/client/reference-input";

const GENERIC_DECODE_ERROR = "无法读取这张图片，请换一张 JPG / PNG / WEBP";
const LIMIT_ERROR = "最多上传 8 张";
const ORIGINAL_TOO_LARGE = "原图超过 4MB，请改用「高清压缩」或「自动压缩」";

afterEach(() => { vi.restoreAllMocks(); });

function makeFile(name: string, type = "image/png", size = 10): File {
  return new File([new Uint8Array(size)], name, { type });
}

function fakePrepared(file: Blob) {
  return { blob: file, mime: "image/png", width: 10, height: 10, sha256: "h" };
}

describe("reference constants", () => {
  it("exports the agreed limits, accepted types and default original ceiling", () => {
    expect(MAX_REFERENCES).toBe(8);
    expect(ACCEPTED_REFERENCE_TYPES).toEqual(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
    expect(ORIGINAL_MAX_MB).toBe(4);
  });
});

describe("prepareReferences", () => {
  it("[ENG-23] prepares Blobs, enforces type/limit, aggregates errors and never base64-encodes", async () => {
    const prepare = vi.fn(async (file: Blob) => fakePrepared(file));
    const readSpy = typeof FileReader === "undefined" ? null : vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(() => { throw new Error("no base64"); });
    const btoaSpy = typeof globalThis.btoa === "function" ? vi.spyOn(globalThis, "btoa") : null;
    const files = [makeFile("a.png", "image/png", 10), makeFile("b.txt", "text/plain", 10), makeFile("c.png", "image/png", 10)];

    const out = await prepareReferences(files, 7, "auto", { prepare });

    expect(out.references).toHaveLength(1);
    expect(out.errors).toEqual([LIMIT_ERROR, "仅支持 JPG, PNG, WEBP"]);
    expect(out.references[0]).toEqual({ fileName: "a.png", blob: files[0], mime: "image/png", width: 10, height: 10, sha256: "h" });
    expect(out.references[0].blob).toBe(files[0]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(files[0], "auto");
    if (readSpy) expect(readSpy).not.toHaveBeenCalled();
    if (btoaSpy) expect(btoaSpy).not.toHaveBeenCalled();
  });

  it("does not use base64 helpers anywhere in the module source", () => {
    const source = readFileSync(new URL("../../lib/client/reference-input.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\b(?:FileReader|readAsDataURL|btoa|atob)\b/);
  });

  it("rejects when there is no remaining capacity without calling prepare", async () => {
    const prepare = vi.fn(async (file: Blob) => fakePrepared(file));
    const out = await prepareReferences([makeFile("a.png")], 8, "auto", { prepare });
    expect(out).toEqual({ references: [], errors: [LIMIT_ERROR] });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("only processes the remaining slots and reports the limit once", async () => {
    const prepare = vi.fn(async (file: Blob) => fakePrepared(file));
    const files = Array.from({ length: 5 }, (_, i) => makeFile(`f${i}.png`));
    const out = await prepareReferences(files, 5, "auto", { prepare });
    expect(out.errors).toEqual([LIMIT_ERROR]);
    expect(out.references.map((r) => r.fileName)).toEqual(["f0.png", "f1.png", "f2.png"]);
    expect(prepare.mock.calls.map(([file]) => (file as File).name)).toEqual(["f0.png", "f1.png", "f2.png"]);
  });

  it("accepts all supported types and rejects empty/unsupported types per file", async () => {
    const prepare = vi.fn(async (file: Blob) => fakePrepared(file));
    const files = [
      makeFile("a.jpg", "image/jpeg"),
      makeFile("b.jpg", "image/jpg"),
      makeFile("c.png", "image/png"),
      makeFile("d.webp", "image/webp"),
      makeFile("e.txt", "text/plain"),
      makeFile("f", ""),
    ];
    const out = await prepareReferences(files, 0, "auto", { prepare });
    expect(out.references.map((r) => r.fileName)).toEqual(["a.jpg", "b.jpg", "c.png", "d.webp"]);
    expect(out.errors).toEqual(["仅支持 JPG, PNG, WEBP", "仅支持 JPG, PNG, WEBP"]);
  });

  it("rejects original files above the ceiling without calling prepare", async () => {
    const prepare = vi.fn(async (file: Blob) => fakePrepared(file));
    const big = makeFile("big.png", "image/png", ORIGINAL_MAX_MB * 1024 * 1024 + 1);
    const out = await prepareReferences([big], 0, "original", { prepare });
    expect(out).toEqual({ references: [], errors: [ORIGINAL_TOO_LARGE] });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("allows a file exactly at the original ceiling and auto/hd still prepare large files", async () => {
    const prepare = vi.fn(async (file: Blob) => fakePrepared(file));
    const exact = makeFile("exact.png", "image/png", ORIGINAL_MAX_MB * 1024 * 1024);
    const big = makeFile("big.png", "image/png", ORIGINAL_MAX_MB * 1024 * 1024 + 1);
    const out = await prepareReferences([exact, big, big], 0, "original", { prepare });
    expect(out.references).toHaveLength(1);
    expect(out.errors).toEqual([ORIGINAL_TOO_LARGE, ORIGINAL_TOO_LARGE]);
    expect(prepare).toHaveBeenCalledTimes(1);

    prepare.mockClear();
    const auto = await prepareReferences([big], 0, "auto", { prepare });
    const hd = await prepareReferences([big], 0, "hd", { prepare });
    expect(auto.references).toHaveLength(1);
    expect(hd.references).toHaveLength(1);
    expect(prepare).toHaveBeenNthCalledWith(1, big, "auto");
    expect(prepare).toHaveBeenNthCalledWith(2, big, "hd");
  });

  it("keeps allowed prepare errors and maps unreadable files to the generic message without stopping", async () => {
    const prepare = vi.fn(async (file: Blob) => fakePrepared(file));
    prepare
      .mockRejectedValueOnce(new Error("仅支持 HEIC 文件"))
      .mockRejectedValueOnce(new Error("原图超过 20MB，请改用「高清压缩」或「自动压缩」"))
      .mockRejectedValueOnce(new Error("decode exploded"))
      .mockRejectedValueOnce("not an Error")
      .mockResolvedValueOnce({ ...fakePrepared(new Blob(["ok"])), sha256: "ok" });
    const files = ["a.png", "b.png", "c.png", "d.png", "e.png"].map((name) => makeFile(name));
    const out = await prepareReferences(files, 0, "auto", { prepare });
    expect(out.errors).toEqual([
      "仅支持 HEIC 文件",
      "原图超过 20MB，请改用「高清压缩」或「自动压缩」",
      GENERIC_DECODE_ERROR,
      GENERIC_DECODE_ERROR,
    ]);
    expect(out.references).toHaveLength(1);
    expect(out.references[0]).toMatchObject({ fileName: "e.png", sha256: "ok" });
    expect(prepare).toHaveBeenCalledTimes(5);
  });
});

describe("rewritePromptAfterRemoval", () => {
  it("shifts later 图N references after deleting the first image", () => {
    expect(rewritePromptAfterRemoval("把图2的背景换成图3的", 0, 2)).toEqual({
      prompt: "把图1的背景换成图2的",
      toast: "shifted",
    });
  });

  it("handles two-digit references when they shift", () => {
    expect(rewritePromptAfterRemoval("只改图10，保留主体", 0, 9)).toEqual({ prompt: "只改图9，保留主体", toast: "shifted" });
  });

  it("marks a still-present reference to the removed index as dangling", () => {
    expect(rewritePromptAfterRemoval("把图1改成红色", 0, 1)).toEqual({ prompt: "把图1改成红色", toast: "dangling" });
    expect(rewritePromptAfterRemoval("去掉图2", 1, 2)).toEqual({ prompt: "去掉图2", toast: "dangling" });
  });

  it("returns no toast when deleting the last image removes nothing to rewrite", () => {
    expect(rewritePromptAfterRemoval("图1和图2 对比", 1, 1)).toEqual({ prompt: "图1和图2 对比", toast: null });
  });

  it("is a safe no-op for prompts without references, empty strings or invalid indices", () => {
    const prompt = "一只坐着的猫";
    expect(rewritePromptAfterRemoval(prompt, 0, 3)).toEqual({ prompt, toast: null });
    expect(rewritePromptAfterRemoval("", 0, 0)).toEqual({ prompt: "", toast: null });
    expect(rewritePromptAfterRemoval("把图1改成红色", -1, 1)).toEqual({ prompt: "把图1改成红色", toast: null });
  });
});

describe("REMOVAL_TOASTS", () => {
  it("matches the agreed user-facing copy exactly", () => {
    expect(REMOVAL_TOASTS).toEqual({
      shifted: { title: "提示词里的「图N」已跟着前移", description: "引用关系没变；被删那张本身的引用请核对" },
      dangling: { title: "提示词引用了刚删掉的那张图", description: "它现在指向后面的图了，请核对" },
    });
  });
});
