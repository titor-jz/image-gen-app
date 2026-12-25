import type { MaskDraft } from "@/lib/client/mask";
import type { ClientResult } from "@/lib/client/state";

export type PreviewContext = Pick<
  CanvasRenderingContext2D,
  | "fillStyle"
  | "strokeStyle"
  | "lineWidth"
  | "lineCap"
  | "lineJoin"
  | "clearRect"
  | "fillRect"
  | "strokeRect"
  | "beginPath"
  | "moveTo"
  | "lineTo"
  | "stroke"
  | "drawImage"
  | "globalAlpha"
>;

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function initialDimensions(result: ClientResult): { width: number; height: number } {
  const actualWidth = Number(result.actualWidth);
  const actualHeight = Number(result.actualHeight);
  if (
    Number.isFinite(actualWidth) &&
    actualWidth > 0 &&
    Number.isFinite(actualHeight) &&
    actualHeight > 0
  ) {
    return { width: Math.round(actualWidth), height: Math.round(actualHeight) };
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)\s*$/i.exec(result.size ?? "");
  if (match) {
    const w = Number(match[1]);
    const h = Number(match[2]);
    if (w > 0 && h > 0) {
      const scale = 1024 / Math.max(w, h);
      return {
        width: Math.max(1, Math.round(w * scale)),
        height: Math.max(1, Math.round(h * scale)),
      };
    }
  }
  return { width: 1024, height: 1024 };
}

/** 在 2D 画布上按草稿的归一化坐标画预览；导出供单测直接验证。 */
export function drawMaskPreview(
  ctx: PreviewContext,
  draft: MaskDraft,
  width: number,
  height: number,
): void {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "rgba(255,59,48,0.38)";
  ctx.strokeStyle = "rgba(255,59,48,0.9)";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const shape of draft.shapes) {
    if (shape.kind === "raster") {
      ctx.globalAlpha = 0.38;
      ctx.drawImage(shape.bitmap, 0, 0, width, height);
      ctx.globalAlpha = 1;
      continue;
    }
    if (shape.kind === "rect") {
      const x0 = clamp01(Math.min(shape.x0, shape.x1));
      const y0 = clamp01(Math.min(shape.y0, shape.y1));
      const x1 = clamp01(Math.max(shape.x0, shape.x1));
      const y1 = clamp01(Math.max(shape.y0, shape.y1));
      ctx.lineWidth = Math.max(1, Math.min(width, height) * 0.005);
      ctx.fillRect(x0 * width, y0 * height, (x1 - x0) * width, (y1 - y0) * height);
      ctx.strokeRect(x0 * width, y0 * height, (x1 - x0) * width, (y1 - y0) * height);
      continue;
    }
    if (shape.points.length === 0) continue;
    ctx.lineWidth = Math.max(1, shape.size * width);
    const firstX = clamp01(shape.points[0].x) * width;
    const firstY = clamp01(shape.points[0].y) * height;
    ctx.beginPath();
    ctx.moveTo(firstX, firstY);
    if (shape.points.length === 1) {
      ctx.lineTo(firstX + 0.01, firstY);
    } else {
      for (let i = 1; i < shape.points.length; i += 1) {
        ctx.lineTo(clamp01(shape.points[i].x) * width, clamp01(shape.points[i].y) * height);
      }
    }
    ctx.stroke();
  }
}
