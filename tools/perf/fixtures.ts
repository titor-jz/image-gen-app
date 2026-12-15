import { deflateSync } from "node:zlib";
import type { GenerateResult, HistoryRecord } from "../../lib/types";

export const PERF_DIMS = {
  h1: { standardRecords: 20, standardImages: 4, bananaRecords: 1, bananaSvgImages: 1, bananaPngImages: 2 },
  h2: { standardRecords: 100, standardImages: 4, bananaRecords: 20 },
  r1: { width: 4096, height: 4096, count: 4 },
  g1: { groups: 4, perGroup: 5 },
  s1: { count: 4, totalBytes: 4 * 1024 * 1024 },
  s2: { bytes: 16 * 1024 * 1024 },
  s3: { requests: 50 },
} as const;

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function xorshift(seed: number): () => number {
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
}

const pngCache = new Map<string, Uint8Array>();

function encodePng(width: number, height: number, seed: number): Uint8Array {
  const key = width + "x" + height + "x" + (seed >>> 0);
  const cached = pngCache.get(key);
  if (cached) return cached;
  // 8-bit grayscale noise: ~1.05MB raw / ~1.4MB base64 for 1024x1024, matching Spec §7.1.
  const rowBytes = width + 1;
  const raw = Buffer.alloc(rowBytes * height);
  const rand = xorshift(seed);
  for (let y = 0; y < height; y += 1) {
    const row = y * rowBytes;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) raw[row + 1 + x] = rand() & 0xff;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 1 })),
    chunk("IEND", new Uint8Array(0)),
  ]);
  const bytes = new Uint8Array(png.buffer.slice(png.byteOffset, png.byteOffset + png.length));
  pngCache.set(key, bytes);
  return bytes;
}

/** Deterministic, valid 8-bit grayscale PNG. Seed controls the pixel pattern. */
export async function generatePng(width: number, height: number, seed: number): Promise<Uint8Array> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error("generatePng: width and height must be positive integers");
  }
  if (width * height > 4096 * 4096) throw new Error("generatePng: dimensions too large");
  return encodePng(width, height, seed);
}

export function generatePngSync(width: number, height: number, seed: number): Uint8Array {
  return encodePng(width, height, seed);
}

const b64Cache = new Map<string, string>();
export function pngBase64(width: number, height: number, seed: number): string {
  const key = width + "x" + height + "x" + (seed >>> 0);
  const hit = b64Cache.get(key);
  if (hit) return hit;
  const b64 = Buffer.from(encodePng(width, height, seed)).toString("base64");
  b64Cache.set(key, b64);
  return b64;
}

const svgB64 = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" fill="#4f46e5"/><text x="64" y="512" font-size="48" fill="white">PERF SVG LAYER 1</text></svg>'
).toString("base64");

const standardB64 = [1, 2, 3, 4].map((seed) => pngBase64(1024, 1024, 100 + seed));
const bananaPngB64 = [11, 12].map((seed) => pngBase64(1024, 1024, 200 + seed));

function makeStandardRecord(kind: "H1" | "H2", index: number): HistoryRecord {
  const createdAt = Date.UTC(2026, 11, 15, 8, 0, 0) + index * 60000;
  const prompt = "Perf fixture " + kind + " standard record " + (index + 1);
  return {
    id: "perf-" + kind.toLowerCase() + "-standard-" + String(index + 1).padStart(3, "0"),
    createdAt,
    mode: "standard",
    params: { prompt, model: "gpt-image-2", size: "1:1", quality: "1k", n: 4 },
    results: standardB64.map((b64, i) => ({
      id: "perf-" + kind.toLowerCase() + "-s-" + (index + 1) + "-" + i,
      b64_json: b64,
      mime: "image/png",
      prompt,
      model: "gpt-image-2",
      size: "1:1" as const,
      createdAt: createdAt + i,
    })),
  };
}

function makeBananaRecord(kind: "H1" | "H2", index: number): HistoryRecord {
  const createdAt = Date.UTC(2026, 11, 15, 8, 0, 0) + (kind === "H1" ? 100 : 200) * 60000 + index * 60000;
  const prompt = "Perf fixture " + kind + " banana record " + (index + 1);
  const groupKey = "perf-" + kind.toLowerCase() + "-" + (index + 1) + "-group";
  const results: GenerateResult[] = [
    {
      id: "perf-" + kind.toLowerCase() + "-b-" + (index + 1) + "-svg",
      b64_json: svgB64,
      mime: "image/svg+xml",
      prompt,
      model: "nano-banana-pro",
      size: "1:1",
      createdAt,
      groupKey,
      groupLabel: "SVG 图层 · 矢量 + 预览",
    },
    ...bananaPngB64.map((b64, i) => ({
      id: "perf-" + kind.toLowerCase() + "-b-" + (index + 1) + "-" + i,
      b64_json: b64,
      mime: "image/png",
      prompt,
      model: "nano-banana-pro",
      size: "1:1" as const,
      createdAt: createdAt + i + 1,
      groupKey,
      groupLabel: "SVG 图层 · 矢量 + 预览",
    })),
  ];
  return {
    id: "perf-" + kind.toLowerCase() + "-banana-" + String(index + 1).padStart(3, "0"),
    createdAt,
    mode: "banana",
    params: { prompt, model: "nano-banana-pro", size: "1:1", quality: "1k", n: 1 },
    results,
  };
}

const historyCache = new Map<string, HistoryRecord[]>();

/** H1 = 20 standard x4 + 1 banana (SVG + 2 PNG) = 21. H2 = 100 standard x4 + 20 banana = 120. */
export async function buildHistoryFixture(kind: "H1" | "H2"): Promise<HistoryRecord[]> {
  const hit = historyCache.get(kind);
  if (hit) return hit;
  const records: HistoryRecord[] = [];
  if (kind === "H1") {
    for (let i = 0; i < PERF_DIMS.h1.standardRecords; i += 1) records.push(makeStandardRecord(kind, i));
    records.push(makeBananaRecord(kind, 0));
  } else if (kind === "H2") {
    for (let i = 0; i < PERF_DIMS.h2.standardRecords; i += 1) records.push(makeStandardRecord(kind, i));
    for (let i = 0; i < PERF_DIMS.h2.bananaRecords; i += 1) records.push(makeBananaRecord(kind, i));
  } else {
    throw new Error("Unknown history fixture: " + kind);
  }
  historyCache.set(kind, records);
  return records;
}

/** G1: 20 1024 PNG results in four groups of five. */
export async function buildG1Results(): Promise<GenerateResult[]> {
  const out: GenerateResult[] = [];
  for (let group = 0; group < PERF_DIMS.g1.groups; group += 1) {
    for (let i = 0; i < PERF_DIMS.g1.perGroup; i += 1) {
      out.push({
        id: "perf-g1-" + group + "-" + i,
        b64_json: standardB64[i % standardB64.length],
        mime: "image/png",
        prompt: "Perf fixture G1",
        model: "gpt-image-2",
        size: "1:1",
        createdAt: Date.UTC(2026, 11, 15, 8, 0, 0) + group * 1000 + i,
        groupKey: "perf-g1-group-" + group,
        groupLabel: "G1 group " + (group + 1),
      });
    }
  }
  return out;
}
