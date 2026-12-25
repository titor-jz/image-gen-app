/**
 * 蒙版草稿与提交渲染（纯客户端）。
 *
 * 草稿坐标是相对源图的 0..1 归一化值。pointermove 只做纯数据更新，不触碰
 * canvas；提交时 renderMaskToPngBlob 才画黑底 + 白形状（白=可改，黑=保留）
 * 并输出 PNG Blob。
 */

export type MaskPoint = { x: number; y: number };
export type MaskStroke = { kind: "brush"; size: number; points: MaskPoint[] };
export type MaskRect = { kind: "rect"; x0: number; y0: number; x1: number; y1: number };
export type MaskRaster = { kind: "raster"; width: number; height: number; bitmap: ImageBitmap; point?: MaskPoint };
export type MaskShape = MaskStroke | MaskRect | MaskRaster;

export type MaskDraft = {
  width: number;
  height: number;
  shapes: MaskShape[];
  redo: MaskShape[];
  /**
   * pointer 手势尚未提交时为 true，shapes 的最后一项是进行中的草稿；
   * 已提交的草稿对象不带这个 key（也仅供 isMaskDrawing 使用）。
   */
  active?: boolean;
};

export type MaskRenderer = (draft: MaskDraft, outWidth: number, outHeight: number) => Promise<Blob>;

export type MaskRenderDeps = {
  document?: Document;
  OffscreenCanvas?: typeof OffscreenCanvas;
  renderer?: MaskRenderer;
};

export type PaintQuality = "1k" | "2k" | "4k";

/** 撤销栈上限：只保留最近 30 个 shape。 */
export const MAX_MASK_UNDO = 30;
const DEFAULT_MAX_EDGE = 2048;
const DEFAULT_MIN_STEP = 0.0015;
const MIN_RECT_EXTENT = 0.01;

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function createMaskDraft(width: number, height: number): MaskDraft {
  return { width, height, shapes: [], redo: [] };
}

export function beginStroke(draft: MaskDraft, x: number, y: number, size: number): MaskDraft {
  // 新的 pointerdown 会替换掉上一次还没提交的手势，避免留下半笔。
  const committed = draft.active ? draft.shapes.slice(0, -1) : draft.shapes;
  const stroke: MaskStroke = {
    kind: "brush",
    size,
    points: [{ x: clampUnit(x), y: clampUnit(y) }],
  };
  return {
    width: draft.width,
    height: draft.height,
    shapes: [...committed, stroke],
    redo: draft.redo,
    active: true,
  };
}

export function extendStroke(draft: MaskDraft, x: number, y: number, minStep = DEFAULT_MIN_STEP): MaskDraft {
  if (!draft.active) return draft;
  const current = draft.shapes[draft.shapes.length - 1];
  if (!current || current.kind !== "brush") return draft;
  const point = { x: clampUnit(x), y: clampUnit(y) };
  const last = current.points[current.points.length - 1];
  if (last && Math.hypot(point.x - last.x, point.y - last.y) < minStep) return draft;
  const updated: MaskStroke = { ...current, points: [...current.points, point] };
  return {
    width: draft.width,
    height: draft.height,
    shapes: [...draft.shapes.slice(0, -1), updated],
    redo: draft.redo,
    active: true,
  };
}

export function endStroke(draft: MaskDraft): MaskDraft {
  if (!draft.active) return draft;
  const shape = draft.shapes[draft.shapes.length - 1];
  const idle = (shapes: MaskShape[], redo: MaskShape[]): MaskDraft => ({
    width: draft.width,
    height: draft.height,
    shapes,
    redo,
  });
  if (!shape) return idle(draft.shapes, draft.redo);
  if (
    shape.kind === "rect" &&
    (Math.abs(shape.x1 - shape.x0) <= MIN_RECT_EXTENT || Math.abs(shape.y1 - shape.y0) <= MIN_RECT_EXTENT)
  ) {
    // 误点出的小矩形不算一次提交：丢弃，但 redo 历史保持不变。
    return idle(draft.shapes.slice(0, -1), draft.redo);
  }
  // 真正提交了：清 redo，并把撤销栈裁到最近 MAX_MASK_UNDO 个 shape。
  return idle(draft.shapes.slice(-MAX_MASK_UNDO), []);
}

export function addRect(draft: MaskDraft, x0: number, y0: number, x1: number, y1: number): MaskDraft {
  const ax = clampUnit(x0);
  const ay = clampUnit(y0);
  const bx = clampUnit(x1);
  const by = clampUnit(y1);
  const rect: MaskRect = {
    kind: "rect",
    x0: Math.min(ax, bx),
    y0: Math.min(ay, by),
    x1: Math.max(ax, bx),
    y1: Math.max(ay, by),
  };
  // 拖动中的矩形下一次 addRect 会原地替换（仍然只有一项）。
  const committed = draft.active ? draft.shapes.slice(0, -1) : draft.shapes;
  return {
    width: draft.width,
    height: draft.height,
    shapes: [...committed, rect],
    redo: draft.redo,
    active: true,
  };
}

export function addMaskRaster(draft: MaskDraft, raster: MaskRaster): MaskDraft {
  const committed = draft.active ? draft.shapes.slice(0, -1) : draft.shapes;
  return { width: draft.width, height: draft.height, shapes: [...committed, raster].slice(-MAX_MASK_UNDO), redo: [] };
}

export function cancelShape(draft: MaskDraft): MaskDraft {
  if (!draft.active) return draft;
  return {
    width: draft.width,
    height: draft.height,
    shapes: draft.shapes.slice(0, -1),
    redo: draft.redo,
  };
}

export function undoMask(draft: MaskDraft): MaskDraft {
  // 未完成的手势只是丢弃，不进 redo。
  if (draft.active) return cancelShape(draft);
  if (draft.shapes.length === 0) return draft;
  const removed = draft.shapes[draft.shapes.length - 1];
  return {
    width: draft.width,
    height: draft.height,
    shapes: draft.shapes.slice(0, -1),
    redo: [...draft.redo, removed].slice(-MAX_MASK_UNDO),
  };
}

export function redoMask(draft: MaskDraft): MaskDraft {
  if (draft.redo.length === 0) return draft;
  const restored = draft.redo[draft.redo.length - 1];
  return {
    width: draft.width,
    height: draft.height,
    shapes: [...draft.shapes, restored].slice(-MAX_MASK_UNDO),
    redo: draft.redo.slice(0, -1),
  };
}

export function clearMask(draft: MaskDraft): MaskDraft {
  if (draft.shapes.length === 0 && draft.redo.length === 0 && !draft.active) return draft;
  return { width: draft.width, height: draft.height, shapes: [], redo: [] };
}

function isDrawable(shape: MaskShape): boolean {
  if (shape.kind === "brush") return shape.points.length > 0;
  if (shape.kind === "raster") return shape.width > 0 && shape.height > 0;
  return Math.abs(shape.x1 - shape.x0) > 0 && Math.abs(shape.y1 - shape.y0) > 0;
}

export function hasMaskContent(draft: MaskDraft): boolean {
  return draft.shapes.some(isDrawable);
}

export function isMaskDrawing(draft: MaskDraft): boolean {
  return draft.active === true;
}

export function describeMaskSelection(draft: MaskDraft): string {
  const rasters = draft.shapes.filter((shape) => shape.kind === "raster").length;
  if (rasters > 0) return `${rasters} 个智能选区${draft.shapes.some((shape) => shape.kind !== "raster" && isDrawable(shape)) ? " + 手动选区" : ""}`;
  for (let i = draft.shapes.length - 1; i >= 0; i--) {
    const shape = draft.shapes[i];
    if (shape.kind === "rect" && isDrawable(shape)) {
      const width = Math.abs(shape.x1 - shape.x0) * 100;
      const height = Math.abs(shape.y1 - shape.y0) * 100;
      return `${width.toFixed(1)}% × ${height.toFixed(1)}% 选区`;
    }
  }
  const strokes = draft.shapes.filter(
    (shape) => shape.kind === "brush" && shape.points.length > 0,
  ).length;
  if (strokes > 0) return `${strokes} 笔涂抹`;
  return "未选择区域";
}

export function paintQualityFor(sourceWidth: number | undefined, sourceHeight: number | undefined): PaintQuality {
  if (sourceWidth === undefined || sourceHeight === undefined) return "1k";
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight)) return "1k";
  const edge = Math.max(sourceWidth, sourceHeight);
  if (edge >= 3000) return "4k";
  if (edge >= 1900) return "2k";
  return "1k";
}

type Mask2DContext = {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  drawImage(image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number): void;
};

function paintMaskShapes(ctx: Mask2DContext, draft: MaskDraft, outWidth: number, outHeight: number): void {
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, outWidth, outHeight);
  ctx.fillStyle = "#fff";
  ctx.strokeStyle = "#fff";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const shape of draft.shapes) {
    if (shape.kind === "raster") {
      ctx.drawImage(shape.bitmap, 0, 0, outWidth, outHeight);
      continue;
    }
    if (shape.kind === "rect") {
      const x0 = clampUnit(Math.min(shape.x0, shape.x1));
      const y0 = clampUnit(Math.min(shape.y0, shape.y1));
      const x1 = clampUnit(Math.max(shape.x0, shape.x1));
      const y1 = clampUnit(Math.max(shape.y0, shape.y1));
      ctx.fillRect(x0 * outWidth, y0 * outHeight, (x1 - x0) * outWidth, (y1 - y0) * outHeight);
      continue;
    }
    if (shape.points.length === 0) continue;
    ctx.lineWidth = Math.max(1, shape.size * outWidth);
    ctx.beginPath();
    const first = shape.points[0];
    const firstX = clampUnit(first.x) * outWidth;
    const firstY = clampUnit(first.y) * outHeight;
    ctx.moveTo(firstX, firstY);
    if (shape.points.length === 1) {
      // 单点也要画出一个圆点（legacy 用 +0.01px 的极短线段）。
      ctx.lineTo(firstX + 0.01, firstY);
    } else {
      for (let i = 1; i < shape.points.length; i++) {
        const point = shape.points[i];
        ctx.lineTo(clampUnit(point.x) * outWidth, clampUnit(point.y) * outHeight);
      }
    }
    ctx.stroke();
  }
}

function maskError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function requireNonEmptyBlob(blob: Blob | null | undefined): Blob {
  if (!blob || blob.size === 0) {
    throw maskError("MASK_EMPTY", "蒙版渲染结果为空");
  }
  return blob;
}

export async function renderMaskToPngBlob(
  draft: MaskDraft,
  maxEdge: number = DEFAULT_MAX_EDGE,
  deps: MaskRenderDeps = {},
): Promise<Blob> {
  if (draft.shapes.length === 0 || !hasMaskContent(draft)) {
    throw maskError("MASK_EMPTY", "蒙版为空，请先涂抹或框选要修改的区域");
  }

  const sourceWidth = Number.isFinite(draft.width) && draft.width > 0 ? draft.width : 1;
  const sourceHeight = Number.isFinite(draft.height) && draft.height > 0 ? draft.height : 1;
  const limit = Number.isFinite(maxEdge) && maxEdge > 0 ? Math.floor(maxEdge) : DEFAULT_MAX_EDGE;
  const scale = Math.min(1, limit / Math.max(sourceWidth, sourceHeight));
  const outWidth = Math.max(1, Math.round(sourceWidth * scale));
  const outHeight = Math.max(1, Math.round(sourceHeight * scale));

  if (deps.renderer) {
    const rendered = await deps.renderer(draft, outWidth, outHeight);
    return requireNonEmptyBlob(rendered);
  }

  const hasInjectedOffscreen = Object.prototype.hasOwnProperty.call(deps, "OffscreenCanvas");
  const OffscreenCtor = hasInjectedOffscreen
    ? deps.OffscreenCanvas
    : typeof globalThis.OffscreenCanvas === "function"
      ? globalThis.OffscreenCanvas
      : undefined;

  if (OffscreenCtor) {
    let canvas: OffscreenCanvas | null = null;
    let ctx: OffscreenCanvasRenderingContext2D | null = null;
    try {
      canvas = new OffscreenCtor(outWidth, outHeight);
      ctx = canvas.getContext("2d");
    } catch {
      canvas = null;
      ctx = null;
    }
    if (canvas && ctx) {
      paintMaskShapes(ctx, draft, outWidth, outHeight);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      return requireNonEmptyBlob(blob);
    }
  }

  const doc = deps.document ?? (typeof document === "undefined" ? undefined : document);
  if (!doc) {
    throw maskError("MASK_RENDER_FAILED", "当前环境不支持蒙版渲染");
  }
  const canvas = doc.createElement("canvas");
  canvas.width = outWidth;
  canvas.height = outHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw maskError("MASK_RENDER_FAILED", "浏览器无法创建 2D 画布");
  }
  paintMaskShapes(ctx, draft, outWidth, outHeight);
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((result) => resolve(result), "image/png");
  });
  return requireNonEmptyBlob(blob);
}
