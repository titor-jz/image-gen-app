// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_MASK_UNDO,
  addMaskRaster,
  addRect,
  beginStroke,
  cancelShape,
  clearMask,
  createMaskDraft,
  describeMaskSelection,
  endStroke,
  extendStroke,
  hasMaskContent,
  isMaskDrawing,
  paintQualityFor,
  redoMask,
  renderMaskToPngBlob,
  undoMask,
  type MaskDraft,
  type MaskRaster,
  type MaskRect,
  type MaskRenderer,
  type MaskStroke,
} from "@/lib/client/mask";

afterEach(() => {
  vi.unstubAllGlobals();
});

type PaintOp = Record<string, unknown>;

function createRecorder(): { ctx: Record<string, unknown>; ops: PaintOp[] } {
  const ops: PaintOp[] = [];
  const ctx: Record<string, unknown> = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
  };
  ctx.fillRect = vi.fn((x: number, y: number, w: number, h: number) => {
    ops.push({ kind: "fillRect", x, y, w, h, style: ctx.fillStyle });
  });
  ctx.beginPath = vi.fn(() => {
    ops.push({ kind: "beginPath" });
  });
  ctx.moveTo = vi.fn((x: number, y: number) => {
    ops.push({ kind: "moveTo", x, y });
  });
  ctx.lineTo = vi.fn((x: number, y: number) => {
    ops.push({ kind: "lineTo", x, y });
  });
  ctx.stroke = vi.fn(() => {
    ops.push({
      kind: "stroke",
      style: ctx.strokeStyle,
      lineWidth: ctx.lineWidth,
      cap: ctx.lineCap,
      join: ctx.lineJoin,
    });
  });
  ctx.drawImage = vi.fn((image: unknown, ...args: unknown[]) => {
    ops.push({ kind: "drawImage", image, args });
  });
  return { ctx, ops };
}

function createOffscreenHarness(blobFactory?: () => Blob | null) {
  const recorder = createRecorder();
  const instances: Array<{ width: number; height: number }> = [];
  const convertToBlob = vi.fn(async (opts?: { type?: string }) =>
    blobFactory ? blobFactory() : new Blob(["png"], { type: opts?.type ?? "image/png" }));
  class FakeOffscreenCanvas {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      instances.push(this);
    }
    getContext = vi.fn((id: string) => (id === "2d" ? recorder.ctx : null));
    convertToBlob = convertToBlob;
  }
  return {
    OffscreenCanvas: FakeOffscreenCanvas as unknown as typeof OffscreenCanvas,
    instances,
    convertToBlob,
    ops: recorder.ops,
  };
}

function createDomHarness(blob: Blob | null = new Blob(["png"], { type: "image/png" })) {
  const recorder = createRecorder();
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn((id: string) => (id === "2d" ? recorder.ctx : null)),
    toBlob: vi.fn((callback: (b: Blob | null) => void) => callback(blob)),
  };
  const doc = { createElement: vi.fn(() => canvas) } as unknown as Document;
  return { doc, canvas, ops: recorder.ops, toBlob: canvas.toBlob };
}

function withStroke(d: MaskDraft, size = 0.05): MaskDraft {
  d = beginStroke(d, 0.1, 0.1, size);
  d = extendStroke(d, 0.2, 0.2);
  return endStroke(d);
}

function withRect(d: MaskDraft, x0 = 0.1, y0 = 0.1, x1 = 0.2, y1 = 0.2): MaskDraft {
  return endStroke(addRect(d, x0, y0, x1, y1));
}

describe("mask draft primitives", () => {
  it("starts empty with independent arrays and keeps the source size", () => {
    const a = createMaskDraft(4000, 3000);
    const b = createMaskDraft(4000, 3000);
    expect(a).toStrictEqual({ width: 4000, height: 3000, shapes: [], redo: [] });
    expect(a.shapes).not.toBe(b.shapes);
    expect(a.redo).not.toBe(b.redo);
    expect(isMaskDrawing(a)).toBe(false);
    expect(hasMaskContent(a)).toBe(false);
  });

  it("runs the pointer gesture on an active brush and commits it with endStroke", () => {
    let d = beginStroke(createMaskDraft(100, 100), 0.1, 0.1, 0.05);
    expect(isMaskDrawing(d)).toBe(true);
    expect(d.shapes).toHaveLength(1);
    expect(d.shapes[0]).toEqual({
      kind: "brush",
      size: 0.05,
      points: [{ x: 0.1, y: 0.1 }],
    });
    d = extendStroke(d, 0.2, 0.2);
    expect((d.shapes[0] as MaskStroke).points).toHaveLength(2);
    d = endStroke(d);
    expect(isMaskDrawing(d)).toBe(false);
    expect(d.active).toBeUndefined();
    expect("active" in d).toBe(false);
    expect(d.shapes).toHaveLength(1);
    expect(d.redo).toEqual([]);
  });

  it("keeps every draft update immutable", () => {
    const start = createMaskDraft(100, 100);
    const down = beginStroke(start, 0.1, 0.1, 0.05);
    expect(start.shapes).toHaveLength(0);
    expect(down.shapes).toHaveLength(1);
    expect(down.shapes).not.toBe(start.shapes);
    const moved = extendStroke(down, 0.2, 0.2);
    expect((down.shapes[0] as MaskStroke).points).toEqual([{ x: 0.1, y: 0.1 }]);
    expect((moved.shapes[0] as MaskStroke).points).toHaveLength(2);
    const snapshot = JSON.stringify(moved);
    const up = endStroke(moved);
    expect(JSON.stringify(moved)).toBe(snapshot);
    expect(up.shapes).not.toBe(moved.shapes);
    expect(moved.active).toBe(true);
    expect(up.active).toBeUndefined();
  });

  it("filters pointer moves below minStep (default 0.0015)", () => {
    const d = beginStroke(createMaskDraft(100, 100), 0.5, 0.5, 0.05);
    expect(extendStroke(d, 0.501, 0.5)).toBe(d);
    expect(extendStroke(d, 0.5005, 0.5)).toBe(d);
    const accepted = extendStroke(d, 0.502, 0.5);
    expect(accepted).not.toBe(d);
    expect((accepted.shapes[0] as MaskStroke).points).toHaveLength(2);
    expect(extendStroke(accepted, 0.5025, 0.5)).toBe(accepted);
    expect((extendStroke(accepted, 0.504, 0.5).shapes[0] as MaskStroke).points).toHaveLength(3);
    const coarse = extendStroke(d, 0.52, 0.5, 0.05);
    expect(coarse).toBe(d);
    expect((extendStroke(d, 0.56, 0.5, 0.05).shapes[0] as MaskStroke).points).toHaveLength(2);
  });

  it("ignores extendStroke when there is no active brush stroke", () => {
    const d = withRect(createMaskDraft(100, 100));
    expect(extendStroke(d, 0.2, 0.2)).toBe(d);
    const s = beginStroke(createMaskDraft(100, 100), 0.1, 0.1, 0.05);
    expect(extendStroke(s, 0.2, 0.2)).not.toBe(s);
    const r = addRect(createMaskDraft(100, 100), 0.1, 0.1, 0.2, 0.2);
    expect(extendStroke(r, 0.2, 0.2)).toBe(r);
  });

  it("replaces an unfinished stroke when a new pointerdown begins", () => {
    let d = beginStroke(createMaskDraft(100, 100), 0.1, 0.1, 0.05);
    d = extendStroke(d, 0.2, 0.2);
    d = beginStroke(d, 0.5, 0.5, 0.02);
    expect(d.shapes).toHaveLength(1);
    expect((d.shapes[0] as MaskStroke).points).toEqual([{ x: 0.5, y: 0.5 }]);
    expect((d.shapes[0] as MaskStroke).size).toBe(0.02);
  });

  it("normalizes reversed rectangles and clamps them to 0..1", () => {
    let d = addRect(createMaskDraft(100, 100), 0.8, 0.6, 0.2, 0.3);
    expect(d.active).toBe(true);
    const normalized = d.shapes[0] as MaskRect;
    expect(normalized).toEqual({ kind: "rect", x0: 0.2, y0: 0.3, x1: 0.8, y1: 0.6 });
    d = endStroke(d);
    expect(d.shapes).toHaveLength(1);
    expect(d.active).toBeUndefined();

    let clamped = addRect(createMaskDraft(100, 100), -2, 3, 5, -0.5);
    expect(clamped.shapes[0]).toEqual({ kind: "rect", x0: 0, y0: 0, x1: 1, y1: 1 });
    clamped = endStroke(clamped);
    expect(describeMaskSelection(clamped)).toBe("100.0% × 100.0% 选区");
  });

  it("updates the live rectangle while dragging and keeps a single shape", () => {
    let d = addRect(createMaskDraft(100, 100), 0.1, 0.1, 0.2, 0.2);
    d = addRect(d, 0.15, 0.15, 0.25, 0.25);
    expect(d.shapes).toHaveLength(1);
    expect(d.shapes[0]).toEqual({ kind: "rect", x0: 0.15, y0: 0.15, x1: 0.25, y1: 0.25 });
    d = endStroke(d);
    expect(d.shapes).toHaveLength(1);
    expect(d.active).toBeUndefined();
    const next = addRect(d, 0.3, 0.3, 0.4, 0.4);
    expect(next.shapes).toHaveLength(2);
  });

  it("discards a finished rectangle thinner than 1% in either dimension", () => {
    let d = addRect(createMaskDraft(1000, 1000), 0.1, 0.1, 0.105, 0.4);
    d = endStroke(d);
    expect(d.shapes).toHaveLength(0);
    expect(isMaskDrawing(d)).toBe(false);
    expect(hasMaskContent(d)).toBe(false);

    let flat = addRect(createMaskDraft(1000, 1000), 0.1, 0.1, 0.5, 0.105);
    flat = endStroke(flat);
    expect(flat.shapes).toHaveLength(0);

    let ok = addRect(createMaskDraft(1000, 1000), 0.1, 0.1, 0.5, 0.12);
    ok = endStroke(ok);
    expect(ok.shapes).toHaveLength(1);
  });

  it("[DATA-07] cancels an incomplete shape on pointercancel without adding redo history", () => {
    const before = withRect(createMaskDraft(100, 100));
    let d = beginStroke(before, 0.1, 0.1, 0.05);
    d = extendStroke(d, 0.2, 0.2);
    expect(isMaskDrawing(d)).toBe(true);
    d = cancelShape(d);
    expect(d.shapes).toEqual(before.shapes);
    expect(d.redo).toEqual(before.redo);
    expect(d.active).toBeUndefined();
    expect(cancelShape(d)).toBe(d);
  });

  it("undoes and redoes in stack order, then clears redo on the next commit", () => {
    let d = createMaskDraft(100, 100);
    d = withRect(d);
    d = withStroke(d);
    d = withRect(d, 0.3, 0.3, 0.4, 0.4);
    expect(d.shapes).toHaveLength(3);

    d = undoMask(d);
    expect(d.shapes).toHaveLength(2);
    expect(d.redo).toHaveLength(1);
    expect(describeMaskSelection(d)).toBe("10.0% × 10.0% 选区");
    d = undoMask(d);
    expect(d.shapes).toHaveLength(1);
    expect(d.shapes[0].kind).toBe("rect");

    d = redoMask(d);
    expect(d.shapes).toHaveLength(2);
    expect(d.shapes[1].kind).toBe("brush");
    expect(d.redo).toHaveLength(1);
    d = redoMask(d);
    expect(d.shapes).toHaveLength(3);
    expect(d.redo).toHaveLength(0);
    expect(redoMask(d)).toBe(d);

    d = undoMask(d);
    d = withRect(d, 0.5, 0.5, 0.6, 0.6);
    expect(d.redo).toHaveLength(0);
    expect(d.shapes).toHaveLength(3);
  });

  it("caps the undo stack at 30 shapes", () => {
    expect(MAX_MASK_UNDO).toBe(30);
    let d = createMaskDraft(1000, 1000);
    for (let i = 0; i < 35; i++) {
      d = endStroke(addRect(d, 0.01, 0.01, 0.05, 0.05));
    }
    expect(d.shapes).toHaveLength(30);
    for (let i = 0; i < 30; i++) d = undoMask(d);
    expect(d.shapes).toHaveLength(0);
    expect(d.redo).toHaveLength(30);
    expect(undoMask(d)).toBe(d);
    for (let i = 0; i < 30; i++) d = redoMask(d);
    expect(d.shapes).toHaveLength(30);
    expect(redoMask(d)).toBe(d);
  });

  it("undoMask cancels an unfinished gesture without rewriting redo", () => {
    let d = withRect(createMaskDraft(100, 100));
    d = undoMask(d);
    expect(d.redo).toHaveLength(1);
    d = extendStroke(beginStroke(d, 0.5, 0.5, 0.05), 0.6, 0.6);
    const after = undoMask(d);
    expect(after.shapes).toHaveLength(0);
    expect(after.redo).toHaveLength(1);
    expect(isMaskDrawing(after)).toBe(false);
    expect(redoMask(after).shapes).toHaveLength(1);
  });

  it("clearMask empties shapes and redo but keeps the source dimensions", () => {
    let d = withRect(createMaskDraft(100, 60));
    d = undoMask(d);
    expect(d.redo).toHaveLength(1);
    const cleared = clearMask(d);
    expect(cleared).toStrictEqual({ width: 100, height: 60, shapes: [], redo: [] });
    const live = clearMask(beginStroke(cleared, 0.5, 0.5, 0.05));
    expect(live.shapes).toHaveLength(0);
    expect(isMaskDrawing(live)).toBe(false);
  });

  it("describes rect, brush and empty selections with the exact copy", () => {
    let d = createMaskDraft(100, 100);
    expect(describeMaskSelection(d)).toBe("未选择区域");
    d = withStroke(d);
    expect(describeMaskSelection(d)).toBe("1 笔涂抹");
    d = withStroke(d);
    expect(describeMaskSelection(d)).toBe("2 笔涂抹");
    d = withRect(d, 0.123, 0.1, 0.45, 0.5);
    expect(describeMaskSelection(d)).toBe("32.7% × 40.0% 选区");
    d = withStroke(d);
    expect(describeMaskSelection(d)).toBe("32.7% × 40.0% 选区");
    d = withRect(d, 0, 0, 0.5, 0.5);
    expect(describeMaskSelection(d)).toBe("50.0% × 50.0% 选区");
    for (let i = 0; i < 4; i++) d = undoMask(d);
    expect(d.shapes).toHaveLength(1);
    expect(describeMaskSelection(d)).toBe("1 笔涂抹");
  });

  it("hasMaskContent ignores zero-size shapes and empty brush point lists", () => {
    const d = createMaskDraft(100, 100);
    expect(hasMaskContent(d)).toBe(false);
    expect(hasMaskContent(beginStroke(d, 0.5, 0.5, 0.05))).toBe(true);
    expect(hasMaskContent(addRect(d, 0.1, 0.1, 0.2, 0.2))).toBe(true);
    expect(hasMaskContent(addRect(d, 0.1, 0.1, 0.1, 0.2))).toBe(false);
    expect(hasMaskContent({ ...d, shapes: [{ kind: "brush", size: 0.1, points: [] }] })).toBe(false);
  });
});

describe("automatic smart-mask regions", () => {
  function raster(): MaskRaster {
    return { kind: "raster", width: 2, height: 1, bitmap: { width: 2, height: 1 } as ImageBitmap, point: { x: 0.25, y: 0.75 } };
  }

  it("adds an undoable smart region, counts it as content, and describes it", () => {
    const d = addMaskRaster(createMaskDraft(100, 50), raster());
    expect(d.shapes).toHaveLength(1);
    expect(d.shapes[0]).toMatchObject({ kind: "raster", point: { x: 0.25, y: 0.75 } });
    expect(hasMaskContent(d)).toBe(true);
    expect(describeMaskSelection(d)).toBe("1 个智能选区");
    expect(describeMaskSelection(addMaskRaster(withRect(createMaskDraft(100, 50)), raster()))).toBe("1 个智能选区 + 手动选区");
    expect(undoMask(d).shapes).toHaveLength(0);
  });

  it("draws the raster bitmap scaled to the output canvas and keeps later shapes", async () => {
    const h = createOffscreenHarness();
    const masks = addMaskRaster(createMaskDraft(1000, 500), raster());
    const d = withStroke(masks);
    await renderMaskToPngBlob(d, 1000, { OffscreenCanvas: h.OffscreenCanvas });
    const drew = h.ops.find((op) => op.kind === "drawImage");
    expect(drew?.image).toBe(masks.shapes[0].kind === "raster" ? masks.shapes[0].bitmap : undefined);
    expect(drew?.args).toEqual([0, 0, 1000, 500]);
    expect(h.ops.indexOf(drew!)).toBeLessThan(h.ops.findIndex((op) => op.kind === "stroke"));
  });
});

describe("paintQualityFor", () => {
  it("buckets by the long edge with 1900 and 3000 thresholds", () => {
    expect(paintQualityFor(2999, 1000)).toBe("2k");
    expect(paintQualityFor(3000, 1000)).toBe("4k");
    expect(paintQualityFor(1899, 1000)).toBe("1k");
    expect(paintQualityFor(1900, 1000)).toBe("2k");
    expect(paintQualityFor(1000, 2999)).toBe("2k");
    expect(paintQualityFor(1000, 3000)).toBe("4k");
    expect(paintQualityFor(undefined, undefined)).toBe("1k");
    expect(paintQualityFor(undefined, 4000)).toBe("1k");
    expect(paintQualityFor(4000, undefined)).toBe("1k");
  });
});

describe("renderMaskToPngBlob", () => {
  it("[P-07] pointer moves only update normalized draft; canvas render happens once at submit", async () => {
    const renderer = vi.fn<MaskRenderer>(async () => new Blob(["png"], { type: "image/png" }));
    let d = createMaskDraft(4000, 3000);
    d = beginStroke(d, 0.1, 0.1, 0.05);
    for (let i = 0; i < 100; i++) d = extendStroke(d, 0.1 + i * 0.002, 0.2 + i * 0.002);
    d = endStroke(d);
    expect(renderer).not.toHaveBeenCalled();
    await renderMaskToPngBlob(d, 2048, { renderer });
    expect(renderer).toHaveBeenCalledTimes(1);
    expect(renderer.mock.calls[0][1]).toBeLessThanOrEqual(2048);
    expect(renderer.mock.calls[0][0]).toBe(d);
  });

  it("[DATA-07] rejects empty mask with MASK_EMPTY before calling the renderer", async () => {
    const renderer = vi.fn<MaskRenderer>(async () => new Blob(["x"]));
    let d = createMaskDraft(100, 100);
    await expect(renderMaskToPngBlob(d, 2048, { renderer })).rejects.toMatchObject({ code: "MASK_EMPTY" });
    d = extendStroke(beginStroke(d, 0.1, 0.1, 0.05), 0.2, 0.2);
    d = cancelShape(d);
    expect(d.shapes).toHaveLength(0);
    await expect(renderMaskToPngBlob(d, 2048, { renderer })).rejects.toMatchObject({ code: "MASK_EMPTY" });
    expect(renderer).not.toHaveBeenCalled();
  });

  it("keeps output dimensions proportional and the long edge within maxEdge", async () => {
    const cases: Array<{ width: number; height: number; maxEdge?: number; outWidth: number; outHeight: number }> = [
      { width: 4000, height: 3000, outWidth: 2048, outHeight: 1536 },
      { width: 3000, height: 4000, outWidth: 1536, outHeight: 2048 },
      { width: 800, height: 600, outWidth: 800, outHeight: 600 },
      { width: 1000, height: 500, maxEdge: 500, outWidth: 500, outHeight: 250 },
    ];
    for (const c of cases) {
      const renderer = vi.fn<MaskRenderer>(async () => new Blob(["png"]));
      await renderMaskToPngBlob(withRect(createMaskDraft(c.width, c.height)), c.maxEdge, { renderer });
      expect(renderer).toHaveBeenCalledTimes(1);
      expect(renderer.mock.calls[0][1]).toBe(c.outWidth);
      expect(renderer.mock.calls[0][2]).toBe(c.outHeight);
      expect(Math.max(renderer.mock.calls[0][1], renderer.mock.calls[0][2])).toBeLessThanOrEqual(c.maxEdge ?? 2048);
    }
  });

  it("rejects an empty or null renderer result", async () => {
    const d = withRect(createMaskDraft(100, 100));
    await expect(
      renderMaskToPngBlob(d, 2048, { renderer: async () => new Blob([]) }),
    ).rejects.toMatchObject({ code: "MASK_EMPTY" });
    await expect(
      renderMaskToPngBlob(d, 2048, { renderer: async () => null as unknown as Blob }),
    ).rejects.toMatchObject({ code: "MASK_EMPTY" });
  });

  it("paints a black background with white rect and brush shapes on OffscreenCanvas", async () => {
    const h = createOffscreenHarness();
    let d = createMaskDraft(1000, 500);
    d = endStroke(addRect(d, 0.1, 0.2, 0.3, 0.4));
    d = endStroke(extendStroke(beginStroke(d, 0.5, 0.5, 0.1), 0.75, 0.75));
    const blob = await renderMaskToPngBlob(d, 1000, { OffscreenCanvas: h.OffscreenCanvas });
    expect(blob.type).toBe("image/png");
    expect(h.instances).toHaveLength(1);
    expect(h.instances[0]).toMatchObject({ width: 1000, height: 500 });
    expect(h.convertToBlob).toHaveBeenCalledWith({ type: "image/png" });

    const fills = h.ops.filter((o) => o.kind === "fillRect");
    expect(fills[0]).toMatchObject({ x: 0, y: 0, w: 1000, h: 500, style: "#000" });
    expect(fills[1]).toMatchObject({ x: 100, y: 100, style: "#fff" });
    expect(fills[1].w).toBeCloseTo(200);
    expect(fills[1].h).toBeCloseTo(100);
    expect(h.ops.find((o) => o.kind === "moveTo")).toMatchObject({ x: 500, y: 250 });
    expect(h.ops.find((o) => o.kind === "lineTo")).toMatchObject({ x: 750, y: 375 });
    expect(h.ops.find((o) => o.kind === "stroke")).toMatchObject({
      style: "#fff",
      lineWidth: 100,
      cap: "round",
      join: "round",
    });
  });

  it("scales painted geometry to the output canvas size", async () => {
    const h = createOffscreenHarness();
    const d = withRect(createMaskDraft(4000, 3000), 0.1, 0.1, 0.6, 0.6);
    await renderMaskToPngBlob(d, 2048, { OffscreenCanvas: h.OffscreenCanvas });
    expect(h.instances[0]).toMatchObject({ width: 2048, height: 1536 });
    const fills = h.ops.filter((o) => o.kind === "fillRect");
    expect(fills[1]).toMatchObject({ style: "#fff" });
    expect(fills[1].x).toBeCloseTo(204.8);
    expect(fills[1].y).toBeCloseTo(153.6);
    expect(fills[1].w).toBeCloseTo(1024);
    expect(fills[1].h).toBeCloseTo(768);
  });

  it("draws a one-point stroke as a tiny round dot instead of a no-op", async () => {
    const h = createOffscreenHarness();
    const d = endStroke(beginStroke(createMaskDraft(1000, 500), 0.5, 0.5, 0.05));
    await renderMaskToPngBlob(d, 1000, { OffscreenCanvas: h.OffscreenCanvas });
    expect(h.ops.find((o) => o.kind === "lineTo")).toMatchObject({ x: 500.01, y: 250 });
    expect(h.ops.find((o) => o.kind === "stroke")).toMatchObject({ lineWidth: 50, cap: "round" });
  });

  it("falls back to a DOM canvas when OffscreenCanvas is unavailable", async () => {
    const draft = withRect(createMaskDraft(1000, 500));
    const explicit = createDomHarness();
    const viaUndefined = await renderMaskToPngBlob(draft, 1000, {
      document: explicit.doc,
      OffscreenCanvas: undefined,
    });
    expect(viaUndefined.type).toBe("image/png");
    expect(explicit.canvas.width).toBe(1000);
    expect(explicit.canvas.height).toBe(500);

    vi.stubGlobal("OffscreenCanvas", undefined);
    const dom = createDomHarness();
    const blob = await renderMaskToPngBlob(draft, 1000, { document: dom.doc });
    expect(dom.doc.createElement).toHaveBeenCalledWith("canvas");
    expect(dom.canvas.width).toBe(1000);
    expect(dom.canvas.height).toBe(500);
    expect(dom.toBlob).toHaveBeenCalledWith(expect.any(Function), "image/png");
    expect(dom.ops[0]).toMatchObject({ kind: "fillRect", x: 0, y: 0, w: 1000, h: 500, style: "#000" });
    expect(blob.type).toBe("image/png");
  });

  it("rejects when DOM canvas toBlob yields null or an empty Blob", async () => {
    vi.stubGlobal("OffscreenCanvas", undefined);
    const d = withRect(createMaskDraft(100, 100));
    const nullHarness = createDomHarness(null);
    await expect(renderMaskToPngBlob(d, 100, { document: nullHarness.doc })).rejects.toMatchObject({
      code: "MASK_EMPTY",
    });
    const emptyHarness = createDomHarness(new Blob([]));
    await expect(renderMaskToPngBlob(d, 100, { document: emptyHarness.doc })).rejects.toMatchObject({
      code: "MASK_EMPTY",
    });
  });

  it("rejects when OffscreenCanvas convertToBlob yields null or an empty Blob", async () => {
    const d = withRect(createMaskDraft(100, 100));
    const nullHarness = createOffscreenHarness(() => null);
    await expect(
      renderMaskToPngBlob(d, 100, { OffscreenCanvas: nullHarness.OffscreenCanvas }),
    ).rejects.toMatchObject({ code: "MASK_EMPTY" });
    const emptyHarness = createOffscreenHarness(() => new Blob([]));
    await expect(
      renderMaskToPngBlob(d, 100, { OffscreenCanvas: emptyHarness.OffscreenCanvas }),
    ).rejects.toMatchObject({ code: "MASK_EMPTY" });
  });

  it("uses the global OffscreenCanvas when present", async () => {
    const h = createOffscreenHarness();
    vi.stubGlobal("OffscreenCanvas", h.OffscreenCanvas);
    const d = withRect(createMaskDraft(800, 600));
    const blob = await renderMaskToPngBlob(d, 2048);
    expect(blob.type).toBe("image/png");
    expect(h.instances[0]).toMatchObject({ width: 800, height: 600 });
  });
});
