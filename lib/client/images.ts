/**
 * Blob-first 图片管线（zero-based）：编解码、哈希、透明检测、参考图压缩与下载。
 *
 * 约定：图片本体始终是 Blob/File；这里不把整图转成 base64 字符串来回搬运。
 * base64 仅用于真正需要它的边界（data URL、Capacitor 相册原生接口）。
 */
import { ApiError, type ErrorCode } from "@/lib/core/errors";
import { sniffImageMime } from "@/lib/core/rules";
import { zipSync } from "fflate";

export type ReferenceQuality = "auto" | "hd" | "original";

export type ImageCodecDeps = {
  createImageBitmap?: typeof createImageBitmap;
  makeCanvas?: (w: number, h: number) => {
    getContext: (id: "2d") => CanvasRenderingContext2D | null;
    convertToBlob?: (o: { type: string; quality?: number }) => Promise<Blob>;
    toBlob?: (cb: (b: Blob | null) => void, type?: string, q?: number) => void;
  };
};

export type PrepareReferenceOptions = {
  thresholds?: { autoKB: number; hdKB: number; originalMB: number };
  maxEdge?: { auto: number; hd: number };
  /** 测试注入；生产环境使用浏览器全局。 */
  deps?: ImageCodecDeps;
};

export type PreparedReference = {
  blob: Blob;
  mime: string;
  width: number;
  height: number;
  sha256: string;
};

type CanvasHandle = {
  getContext: (
    id: "2d",
    options?: { willReadFrequently?: boolean },
  ) => CanvasRenderingContext2D | null;
  convertToBlob?: (o: { type: string; quality?: number }) => Promise<Blob>;
  toBlob?: (cb: (b: Blob | null) => void, type?: string, q?: number) => void;
};

type BitmapLike = { width: number; height: number; close: () => void };

const ALLOWED_REF_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALPHA_MIMES = new Set(["image/png", "image/webp", "image/gif"]);
const DEFAULT_AUTO_KB = 512;
const DEFAULT_HD_KB = 2048;
const DEFAULT_ORIGINAL_MB = 4;
const DEFAULT_AUTO_EDGE = 1024;
const DEFAULT_HD_EDGE = 2048;
const DEFAULT_THUMBNAIL_EDGE = 320;
const B64_ENCODE_CHUNK = 3 * 8192;
const B64_DECODE_CHUNK = 4 * 8192;
const ALPHA_FAST_EDGE = 256;
const ALPHA_STRIP_PIXELS = 1_000_000;

function normalizeMime(mime: string): string {
  const base = (mime || "").split(";")[0].trim().toLowerCase();
  return base === "image/jpg" ? "image/jpeg" : base;
}

/** 下载后缀：MIME 参数先剥掉；SVG 的特例用 svg，jpeg 用 jpg。 */
export function extOf(mime: string): string {
  const normalized = normalizeMime(mime);
  if (!normalized) return "png";
  if (normalized === "image/svg+xml") return "svg";
  const sub = normalized.split("/")[1];
  if (!sub) return "png";
  return sub === "jpeg" ? "jpg" : sub;
}

function apiError(code: ErrorCode, message: string): ApiError {
  const error = new ApiError(code);
  error.message = message;
  return error;
}

function unsupportedMessage(): string {
  return "仅支持 JPG, PNG, WEBP";
}

function originalTooLargeMessage(originalMB: number): string {
  return "原图超过 " + originalMB + "MB，请改用「高清压缩」或「自动压缩」";
}

function corruptMessage(): string {
  return "无法读取这张图片，请换一张 JPG / PNG / WEBP";
}

/* -------------------------------------------------------------------------- */
/* base64 / data URL                                                           */
/* -------------------------------------------------------------------------- */

function bytesToBinary(bytes: Uint8Array): string {
  let out = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + step) as unknown as number[]);
  }
  return out;
}

/** 分块 btoa：每块长度是 3 的倍数，因此块间不需要补位。 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let out = "";
  for (let i = 0; i < bytes.length; i += B64_ENCODE_CHUNK) {
    out += btoa(bytesToBinary(bytes.subarray(i, Math.min(i + B64_ENCODE_CHUNK, bytes.length))));
  }
  return out;
}

function decodeBase64Bytes(clean: string): Uint8Array {
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  const expected = Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  const bytes = new Uint8Array(expected);
  let offset = 0;
  for (let i = 0; i < clean.length; i += B64_DECODE_CHUNK) {
    const binary = atob(clean.slice(i, i + B64_DECODE_CHUNK));
    for (let j = 0; j < binary.length; j++) bytes[offset++] = binary.charCodeAt(j);
  }
  return offset === expected ? bytes : bytes.slice(0, offset);
}

export function base64ToBlob(b64: string, mime: string): Blob {
  let clean = b64.trim();
  if (clean.startsWith("data:")) {
    const comma = clean.indexOf(",");
    if (comma >= 0) clean = clean.slice(comma + 1);
  }
  clean = clean.replace(/\s+/g, "");
  const bytes = decodeBase64Bytes(clean);
  return new Blob([bytes.buffer as ArrayBuffer], { type: normalizeMime(mime) });
}

export function dataUrlToBlob(dataUrl: string): { blob: Blob; mime: string } {
  if (!dataUrl.startsWith("data:")) throw new Error("无效的 data URL");
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("无效的 data URL");
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const parts = meta.split(";");
  const isBase64 = parts.some((p) => p.trim().toLowerCase() === "base64");
  const head = parts[0].trim().toLowerCase();
  const mime = head && head !== "base64" ? normalizeMime(head) : "text/plain";
  if (isBase64) return { blob: base64ToBlob(payload, mime), mime };
  let text: string;
  try {
    text = decodeURIComponent(payload);
  } catch {
    text = payload;
  }
  return { blob: new Blob([new TextEncoder().encode(text)], { type: mime }), mime };
}

export async function blobToDataUrl(blob: Blob): Promise<string> {
  const mime = normalizeMime(blob.type) || "application/octet-stream";
  return "data:" + mime + ";base64," + (await blobToBase64(blob));
}

/* -------------------------------------------------------------------------- */
/* SHA-256（WebCrypto 不可用时使用 JS 回退）                                    */
/* -------------------------------------------------------------------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Fallback(data: Uint8Array): Uint8Array {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const paddedLength = (((data.length + 9) + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(data.length / 0x20000000));
  view.setUint32(paddedLength - 4, (data.length << 3) >>> 0);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = h[i] >>> 24;
    out[i * 4 + 1] = (h[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (h[i] >>> 8) & 0xff;
    out[i * 4 + 3] = h[i] & 0xff;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const data = new Uint8Array(await blob.arrayBuffer());
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const digest = await subtle.digest("SHA-256", data);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      /* WebCrypto 可能因非安全上下文而拒绝，落到 JS 实现 */
    }
  }
  return bytesToHex(sha256Fallback(data));
}

const hashCache = new WeakMap<Blob, Promise<string>>();

/** 同一 Blob 对象只计算一次（WeakMap 为键，对象回收后自动释放）。 */
export function contentHash(blob: Blob): Promise<string> {
  const cached = hashCache.get(blob);
  if (cached) return cached;
  const pending = sha256Hex(blob).catch((error: unknown) => {
    hashCache.delete(blob);
    throw error;
  });
  hashCache.set(blob, pending);
  return pending;
}

/* -------------------------------------------------------------------------- */
/* Canvas 测量 / 透明检测                                                      */
/* -------------------------------------------------------------------------- */

function bitmapCreator(deps?: ImageCodecDeps): typeof createImageBitmap | undefined {
  if (deps?.createImageBitmap) return deps.createImageBitmap;
  const g = globalThis as { createImageBitmap?: typeof createImageBitmap };
  if (typeof g.createImageBitmap === "function") return g.createImageBitmap.bind(globalThis) as typeof createImageBitmap;
  return undefined;
}

function makeDefaultCanvas(w: number, h: number): CanvasHandle {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(w, h);
    return canvas as unknown as CanvasHandle;
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    return canvas as unknown as CanvasHandle;
  }
  throw new Error("当前环境不支持 canvas");
}

function accessCanvas(w: number, h: number, deps?: ImageCodecDeps): CanvasHandle | null {
  try {
    const maker = deps?.makeCanvas ?? makeDefaultCanvas;
    return maker(w, h) as unknown as CanvasHandle;
  } catch {
    return null;
  }
}

function contextFor(canvas: CanvasHandle): CanvasRenderingContext2D | null {
  try {
    return canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    return null;
  }
}

async function canvasToBlob(canvas: CanvasHandle, type: string, quality?: number): Promise<Blob | null> {
  try {
    if (typeof canvas.convertToBlob === "function") {
      return await canvas.convertToBlob(quality === undefined ? { type } : { type, quality });
    }
    if (typeof canvas.toBlob === "function") {
      return await new Promise<Blob | null>((resolve) => {
        canvas.toBlob!((b) => resolve(b), type, quality);
      });
    }
    return null;
  } catch {
    return null;
  }
}

function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export async function imageDims(blob: Blob, deps?: ImageCodecDeps): Promise<{ width: number; height: number }> {
  const create = bitmapCreator(deps);
  if (!create) throw new Error("当前环境不支持图片解码");
  const bitmap = (await create(blob)) as unknown as BitmapLike;
  try {
    return { width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

/**
 * 扫描 RGBA 像素（alpha 通道在每 4 字节的第 4 位）。
 * 默认阈值 250：任何 alpha < 250 的像素都视为透明区域；阈值可显式覆盖。
 */
export function scanAlpha(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 250,
): boolean {
  const count = Math.min(Math.max(0, width * height), Math.floor(data.length / 4));
  for (let i = 0; i < count; i++) {
    if (data[i * 4 + 3] < threshold) return true;
  }
  return false;
}

/**
 * 透明检测：JPEG 直接 false；PNG/WebP/GIF 用 256 降采样快速路径，
 * 但没命中时不放弃——继续全分辨率分条扫描，避免漏掉小面积透明区域。
 */
export async function imageHasAlpha(blob: Blob, mime: string, deps?: ImageCodecDeps): Promise<boolean> {
  const normalized = normalizeMime(mime);
  if (!ALPHA_MIMES.has(normalized)) return false;
  const create = bitmapCreator(deps);
  if (!create) return false;
  let bitmap: BitmapLike | null = null;
  try {
    bitmap = (await create(blob)) as unknown as BitmapLike;
    const width = bitmap.width;
    const height = bitmap.height;
    if (!width || !height) return false;

    const fast = fitWithin(width, height, ALPHA_FAST_EDGE);
    const fastCanvas = accessCanvas(fast.width, fast.height, deps);
    if (!fastCanvas) return false;
    const fastCtx = contextFor(fastCanvas);
    if (!fastCtx) return false;
    fastCtx.drawImage(bitmap as unknown as CanvasImageSource, 0, 0, fast.width, fast.height);
    const fastData = fastCtx.getImageData(0, 0, fast.width, fast.height).data;
    if (scanAlpha(fastData, fast.width, fast.height)) return true;
    if (fast.width === width && fast.height === height) return false;

    // 降采样没有发现：进行全分辨率分条扫描（同时覆盖角落/边缘抽检）。
    const fullCanvas = accessCanvas(width, height, deps);
    if (!fullCanvas) return false;
    const fullCtx = contextFor(fullCanvas);
    if (!fullCtx) return false;
    fullCtx.drawImage(bitmap as unknown as CanvasImageSource, 0, 0, width, height);
    const stripRows = Math.max(1, Math.floor(ALPHA_STRIP_PIXELS / width));
    for (let y = 0; y < height; y += stripRows) {
      const rows = Math.min(stripRows, height - y);
      const strip = fullCtx.getImageData(0, y, width, rows).data;
      if (scanAlpha(strip, width, rows)) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (bitmap) bitmap.close();
  }
}

/** 缩略图：长边压到 maxEdge（默认 320）；PNG/WebP 保持原格式（透明），其余转 JPEG。 */
export async function createThumbnail(
  blob: Blob,
  maxEdge = DEFAULT_THUMBNAIL_EDGE,
  deps?: ImageCodecDeps,
): Promise<Blob> {
  const create = bitmapCreator(deps);
  if (!create) throw new Error("当前环境不支持图片解码");
  const edge = Math.max(1, Math.floor(maxEdge));
  const bitmap = (await create(blob)) as unknown as BitmapLike;
  try {
    const width = bitmap.width;
    const height = bitmap.height;
    if (!width || !height) throw new Error("图片尺寸无效");
    const sourceMime = normalizeMime(blob.type);
    const type = sourceMime === "image/png" || sourceMime === "image/webp" ? sourceMime : "image/jpeg";
    if (Math.max(width, height) <= edge) return blob;
    const dims = fitWithin(width, height, edge);
    const canvas = accessCanvas(dims.width, dims.height, deps);
    if (!canvas) throw new Error("当前环境不支持 canvas");
    const ctx = contextFor(canvas);
    if (!ctx) throw new Error("无法创建 canvas 2d 上下文");
    ctx.drawImage(bitmap as unknown as CanvasImageSource, 0, 0, dims.width, dims.height);
    const encoded = await canvasToBlob(canvas, type, type === "image/jpeg" ? 0.85 : undefined);
    if (!encoded || encoded.size === 0) throw new Error("缩略图编码失败");
    return normalizeMime(encoded.type) === type ? encoded : new Blob([encoded], { type });
  } finally {
    bitmap.close();
  }
}

/* -------------------------------------------------------------------------- */
/* 参考图校验 / 压缩                                                           */
/* -------------------------------------------------------------------------- */

function readThresholds(): { autoKB: number; hdKB: number; originalMB: number } {
  return {
    autoKB: Number(process.env.NEXT_PUBLIC_REF_COMPRESS_THRESHOLD_KB) || DEFAULT_AUTO_KB,
    hdKB: DEFAULT_HD_KB,
    originalMB: Number(process.env.NEXT_PUBLIC_ORIGINAL_MAX_MB) || DEFAULT_ORIGINAL_MB,
  };
}

function readMaxEdge(): { auto: number; hd: number } {
  return {
    auto: Number(process.env.NEXT_PUBLIC_REF_COMPRESS_MAX_EDGE) || DEFAULT_AUTO_EDGE,
    hd: DEFAULT_HD_EDGE,
  };
}

async function readMimeForValidation(blob: Blob, declared: string): Promise<string> {
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const sniffed = sniffImageMime(head, declared);
  if (sniffed && sniffed !== "image/svg+xml" && !ALLOWED_REF_MIMES.has(sniffed) && sniffed !== "image/gif") {
    throw apiError("REQ_BAD_FORMAT", unsupportedMessage());
  }
  if (sniffed === "image/svg+xml" || sniffed === "image/gif") {
    throw apiError("REQ_BAD_FORMAT", unsupportedMessage());
  }
  return sniffed && ALLOWED_REF_MIMES.has(sniffed) ? sniffed : declared;
}

/**
 * 校验并准备参考图：auto/hd 按阈值压到长边上限的 JPEG；原图档仅校验并原样返回。
 * 压缩后反而更大时保留原图；最终结果仍超单文件上限则抛 ApiError。
 */
export async function prepareReference(
  blob: Blob,
  quality: ReferenceQuality,
  opts: PrepareReferenceOptions = {},
): Promise<PreparedReference> {
  const thresholds = { ...readThresholds(), ...(opts.thresholds ?? {}) };
  const maxEdge = { ...readMaxEdge(), ...(opts.maxEdge ?? {}) };
  const deps = opts.deps;

  const declared = normalizeMime(blob.type);
  if (!ALLOWED_REF_MIMES.has(declared)) throw apiError("REQ_BAD_FORMAT", unsupportedMessage());
  if (blob.size === 0) throw apiError("REQ_BAD_FORMAT", "图片为空，请换一张 JPG / PNG / WEBP");
  const mime = await readMimeForValidation(blob, declared);
  const limitBytes = thresholds.originalMB * 1024 * 1024;

  if (quality === "original") {
    if (blob.size > limitBytes) {
      throw apiError("REQ_BODY_TOO_LARGE", originalTooLargeMessage(thresholds.originalMB));
    }
    try {
      const dims = await imageDims(blob, deps);
      const sha256 = await contentHash(blob);
      return { blob, mime, width: dims.width, height: dims.height, sha256 };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw apiError("REQ_BAD_FORMAT", corruptMessage());
    }
  }

  const create = bitmapCreator(deps);
  if (!create) throw apiError("REQ_BAD_FORMAT", corruptMessage());
  let bitmap: BitmapLike | null = null;
  try {
    try {
      bitmap = (await create(blob)) as unknown as BitmapLike;
    } catch {
      throw apiError("REQ_BAD_FORMAT", corruptMessage());
    }
    const width = bitmap.width;
    const height = bitmap.height;
    if (!width || !height) throw apiError("REQ_BAD_FORMAT", corruptMessage());

    const thresholdBytes = (quality === "hd" ? thresholds.hdKB : thresholds.autoKB) * 1024;
    let resultBlob = blob;
    let resultMime = mime;
    let resultWidth = width;
    let resultHeight = height;

    if (blob.size > thresholdBytes) {
      const edge = quality === "hd" ? maxEdge.hd : maxEdge.auto;
      const dims = fitWithin(width, height, edge);
      const canvas = accessCanvas(dims.width, dims.height, deps);
      if (!canvas) throw apiError("REQ_BAD_FORMAT", corruptMessage());
      const ctx = contextFor(canvas);
      if (!ctx) throw apiError("REQ_BAD_FORMAT", corruptMessage());
      ctx.drawImage(bitmap as unknown as CanvasImageSource, 0, 0, dims.width, dims.height);
      const encoded = await canvasToBlob(canvas, "image/jpeg", quality === "hd" ? 0.9 : 0.85);
      if (encoded && encoded.size > 0 && encoded.size < blob.size) {
        resultBlob = normalizeMime(encoded.type) === "image/jpeg" ? encoded : new Blob([encoded], { type: "image/jpeg" });
        resultMime = "image/jpeg";
        resultWidth = dims.width;
        resultHeight = dims.height;
      }
    }

    if (resultBlob.size > limitBytes) {
      throw apiError("REQ_BODY_TOO_LARGE", originalTooLargeMessage(thresholds.originalMB));
    }
    const sha256 = await contentHash(resultBlob);
    return { blob: resultBlob, mime: resultMime, width: resultWidth, height: resultHeight, sha256 };
  } finally {
    if (bitmap) bitmap.close();
  }
}

/* -------------------------------------------------------------------------- */
/* 下载 / 相册                                                                 */
/* -------------------------------------------------------------------------- */

export type DownloadBlobOptions = {
  doc?: Document;
  revokeMs?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
};

export function downloadBlob(blob: Blob, filename: string, opts: DownloadBlobOptions = {}): void {
  const doc = opts.doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!doc) throw new Error("当前环境不支持下载");
  const url = URL.createObjectURL(blob);
  const anchor = doc.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  const body = doc.body;
  if (body && typeof body.appendChild === "function") body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    const parent = anchor.parentNode;
    if (parent && typeof parent.removeChild === "function") parent.removeChild(anchor);
    const delay = opts.revokeMs ?? 10_000;
    const schedule = opts.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    schedule(() => URL.revokeObjectURL(url), delay);
  }
}

export type BatchDownloadItem = { blob: Blob; filename: string };
export type BatchDownloadResult = {
  succeeded: number;
  failed: number;
  failures: string[];
  summary: string;
};
export type ZipDownloadResult = { count: number; filename: string; bytes: number };

/**
 * 批量下载：逐张 await，失败收集但不中断；summary 可直接给 toast 文案。
 * 调用方通常在 download 回调里决定文件名/后缀。
 */
export async function downloadBatch(
  items: ReadonlyArray<BatchDownloadItem>,
  download: (blob: Blob, filename: string) => void | Promise<void> = (blob, filename) => {
    downloadBlob(blob, filename);
  },
): Promise<BatchDownloadResult> {
  let succeeded = 0;
  const failures: string[] = [];
  for (const item of items) {
    try {
      await download(item.blob, item.filename);
      succeeded++;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures.push(item.filename + "：" + (reason || "未知错误"));
    }
  }
  const failed = failures.length;
  const summary =
    failed === 0
      ? "成功 " + succeeded + " 张"
      : "成功 " + succeeded + " 张，失败 " + failed + " 张：" + failures.join("；");
  return { succeeded, failed, failures, summary };
}

/**
 * 批量下载改为单个 ZIP：逐张读取 Blob，保留原始文件字节。
 * 图片本身已经压缩，level 0 存储避免对 4K 图重复压缩造成卡顿。
 */
export async function downloadZip(
  items: ReadonlyArray<BatchDownloadItem>,
  zipName: string,
  download: (blob: Blob, filename: string) => void | Promise<void> = (blob, filename) => {
    downloadBlob(blob, filename);
  },
): Promise<ZipDownloadResult> {
  if (items.length === 0) throw new Error("没有可打包的图片");
  const entries: Record<string, Uint8Array> = {};
  const used = new Set<string>();
  for (const item of items) {
    const original = item.filename.trim() || "image.png";
    let filename = original;
    for (let n = 2; used.has(filename); n += 1) {
      const dot = original.lastIndexOf(".");
      const stem = dot > 0 ? original.slice(0, dot) : original;
      const suffix = dot > 0 ? original.slice(dot) : "";
      filename = `${stem}-${n}${suffix}`;
    }
    used.add(filename);
    entries[filename] = new Uint8Array(await item.blob.arrayBuffer());
  }
  const bytes = zipSync(entries, { level: 0 });
  const filename = zipName.endsWith(".zip") ? zipName : `${zipName}.zip`;
  await download(new Blob([bytes], { type: "application/zip" }), filename);
  return { count: items.length, filename, bytes: bytes.byteLength };
}

export type GalleryMedia = {
  savePhoto: (o: { path?: string; albumIdentifier?: string }) => Promise<unknown>;
  savePhotoFromBase64?: (o: { base64: string; albumIdentifier: string; fileName: string }) => Promise<unknown>;
};

export type SaveToGalleryOptions = {
  filename: string;
  albumIdentifier: string;
  isAndroid: boolean;
  media: GalleryMedia;
};

/**
 * 保存到相册：只走调用方传入的 Capacitor Media 适配器。
 * Android 若提供 savePhotoFromBase64 则用分块 base64（不构造巨型 data URL）；
 * 否则用 data URL 的 path。albumIdentifier 必填，失败原样上抛由 UI toast。
 */
export async function saveToGallery(blob: Blob, opts: SaveToGalleryOptions): Promise<void> {
  const albumIdentifier = opts.albumIdentifier?.trim();
  if (!albumIdentifier) throw new Error("缺少 albumIdentifier，无法保存到相册");
  const filename = opts.filename || "image";
  const baseName = filename.replace(/\.[^.]+$/, "") || filename;
  if (opts.isAndroid && opts.media.savePhotoFromBase64) {
    const base64 = await blobToBase64(blob);
    await opts.media.savePhotoFromBase64({ base64, albumIdentifier, fileName: baseName });
    return;
  }
  const dataUrl = await blobToDataUrl(blob);
  await opts.media.savePhoto({ path: dataUrl, albumIdentifier });
}
