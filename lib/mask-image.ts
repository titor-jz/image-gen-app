/**
 * 局部重绘的蒙版工具：把用户的画笔/矩形选区渲染成上游认的黑白蒙版（白=可改，黑=保留）。
 *
 * 实测（docs/banana-mode/PLAN.md）：原生 generateContent 接受第二张 inlineData +
 * `imageMetadata.referenceType="MASK"`，白色区域会被改、黑色区域保持原样。
 * 坐标全部用归一化值（0~1），渲染时再按源图真实像素放大，避免预览尺寸与蒙版尺寸不一致。
 */

export interface RegionRect {
  /** 归一化坐标（0~1，相对图片左上角） */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MaskStroke {
  /** 归一化点序列（0~1） */
  points: Array<{ x: number; y: number }>;
  /** 笔刷直径，相对图片宽度的比例（0.02 = 图宽的 2%） */
  size: number;
}

export interface MaskDraft {
  strokes: MaskStroke[];
  rect: RegionRect | null;
}

export function hasMaskContent(draft: MaskDraft): boolean {
  return (
    draft.strokes.some((s) => s.points.length > 0) ||
    Boolean(draft.rect && draft.rect.width > 0.005 && draft.rect.height > 0.005)
  );
}

/** 渲染蒙版 PNG（纯 base64，不含 data: 前缀）；尺寸 = 源图像素尺寸 */
export function renderMaskPngB64(width: number, height: number, draft: MaskDraft): string {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 2d context 不可用");

  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#fff";

  if (draft.rect && draft.rect.width > 0 && draft.rect.height > 0) {
    const r = draft.rect;
    ctx.fillRect(
      Math.round(r.x * w),
      Math.round(r.y * h),
      Math.max(1, Math.round(r.width * w)),
      Math.max(1, Math.round(r.height * h))
    );
  }

  ctx.strokeStyle = "#fff";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const stroke of draft.strokes) {
    if (stroke.points.length === 0) continue;
    ctx.lineWidth = Math.max(1, stroke.size * w);
    ctx.beginPath();
    const first = stroke.points[0];
    ctx.moveTo(first.x * w, first.y * h);
    if (stroke.points.length === 1) {
      // 单击 = 一个圆点
      ctx.lineTo(first.x * w + 0.01, first.y * h);
    } else {
      for (const p of stroke.points.slice(1)) ctx.lineTo(p.x * w, p.y * h);
    }
    ctx.stroke();
  }

  return canvas.toDataURL("image/png").split(",")[1];
}
