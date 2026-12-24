import { describe, expect, it } from "vitest";
import { buildHistoryFixture, generatePng, PERF_DIMS } from "../../tools/perf/fixtures";

function pngSize(buf: Uint8Array): { width: number; height: number } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

describe("perf fixtures [PRJ-12]", () => {
  it("generatePng is deterministic, valid PNG and honours width/height", async () => {
    const a = await generatePng(1024, 1024, 7);
    const b = await generatePng(1024, 1024, 7);
    expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).toBe(0);
    expect(Array.from(a.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(pngSize(a)).toEqual({ width: 1024, height: 1024 });
    const other = await generatePng(1024, 1024, 8);
    expect(Buffer.compare(Buffer.from(a), Buffer.from(other))).not.toBe(0);
    const small = await generatePng(32, 16, 3);
    expect(pngSize(small)).toEqual({ width: 32, height: 16 });
  });

  it("builds H1: 20 standard records x4 PNG + 1 banana record (1 SVG + 2 PNG)", async () => {
    const h1 = await buildHistoryFixture("H1");
    expect(h1.length).toBe(21);
    const standard = h1.filter((r) => r.mode === "standard");
    const banana = h1.filter((r) => r.mode === "banana");
    expect(standard.length).toBe(20);
    expect(banana.length).toBe(1);
    for (const r of standard) {
      expect(r.results.length).toBe(PERF_DIMS.h1.standardImages);
      expect(r.results.every((x) => x.mime === "image/png")).toBe(true);
      expect(Buffer.from(r.results[0].b64_json, "base64").subarray(0, 4).toString("hex")).toBe("89504e47");
    }
    expect(banana[0].results.filter((x) => x.mime === "image/svg+xml").length).toBe(1);
    expect(banana[0].results.filter((x) => x.mime === "image/png").length).toBe(2);
  });

  it("builds H2: 100 standard records x4 + 20 banana records", async () => {
    const h2 = await buildHistoryFixture("H2");
    expect(h2.length).toBe(120);
    expect(h2.filter((r) => r.mode === "standard").length).toBe(100);
    expect(h2.filter((r) => r.mode === "banana").length).toBe(20);
    expect(h2.filter((r) => r.mode === "standard").every((r) => r.results.length === 4)).toBe(true);
    const ids = new Set(h2.map((r) => r.id));
    expect(ids.size).toBe(120);
  });
});
