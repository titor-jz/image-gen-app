"use client";

/**
 * 局部重绘对话框（香蕉模式 · 全能力层）。
 *
 * 交互：在图上用画笔涂抹（或拖矩形框）要改的区域 → 写一句要改成什么 → 提交。
 * 涂白的地方会被画成黑白蒙版（白=可改、黑=保留），随原图发到原生 generateContent，
 * 由模型按原生蒙版执行（实测有效），不做客户端贴图。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Brush, Crop, Loader2, Redo2, Square, Undo2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { getResultImageSrc } from "@/lib/image-actions";
import {
  hasMaskContent,
  renderMaskPngB64,
  type MaskDraft,
  type MaskStroke,
  type RegionRect,
} from "@/lib/mask-image";
import type { GenerateResult } from "@/lib/types";

interface Props {
  result: GenerateResult;
  onClose: () => void;
  /** 完成一次重绘（返回 Promise 便于显示进度）；maskB64 为源图尺寸的黑白蒙版 */
  onSubmit: (maskB64: string, instruction: string, note: string) => Promise<void>;
}

type Mode = "brush" | "rect";

export function RegionRepaintDialog({ result, onClose, onSubmit }: Props) {
  const imageRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const activeStroke = useRef<MaskStroke | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);

  const [mode, setMode] = useState<Mode>("brush");
  const [brush, setBrush] = useState(0.04);
  const [strokes, setStrokes] = useState<MaskStroke[]>([]);
  const [rect, setRect] = useState<RegionRect | null>(null);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [box, setBox] = useState({ width: 0, height: 0 });

  const draft: MaskDraft = { strokes, rect };
  const canSubmit = hasMaskContent(draft) && instruction.trim().length > 0 && !busy;

  // 显示尺寸变化时重设画布内部分辨率（DPR），保证预览不模糊
  useEffect(() => {
    const img = imageRef.current;
    if (!img) return;
    const sync = () => setBox({ width: img.clientWidth, height: img.clientHeight });
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(img);
    return () => ro.disconnect();
  }, []);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || box.width === 0 || box.height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(box.width * dpr);
    canvas.height = Math.round(box.height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, box.width, box.height);
    ctx.fillStyle = "rgba(255,59,48,0.38)";
    ctx.strokeStyle = "rgba(255,59,48,0.9)";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (rect && rect.width > 0 && rect.height > 0) {
      const x = rect.x * box.width;
      const y = rect.y * box.height;
      const w = rect.width * box.width;
      const h = rect.height * box.height;
      ctx.fillRect(x, y, w, h);
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, y, w, h);
      ctx.setLineDash([]);
    }

    for (const stroke of strokes) {
      if (stroke.points.length === 0) continue;
      ctx.lineWidth = Math.max(1, stroke.size * box.width);
      ctx.beginPath();
      const first = stroke.points[0];
      ctx.moveTo(first.x * box.width, first.y * box.height);
      if (stroke.points.length === 1) {
        ctx.lineTo(first.x * box.width + 0.01, first.y * box.height);
      } else {
        for (const p of stroke.points.slice(1)) {
          ctx.lineTo(p.x * box.width, p.y * box.height);
        }
      }
      ctx.stroke();
    }
  }, [box.height, box.width, rect, strokes]);

  useEffect(() => {
    draw();
  }, [draw]);

  const pointOf = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const b = canvas.getBoundingClientRect();
    if (b.width === 0 || b.height === 0) return null;
    return {
      x: Math.min(1, Math.max(0, (clientX - b.left) / b.width)),
      y: Math.min(1, Math.max(0, (clientY - b.top) / b.height)),
    };
  };

  const clearAll = () => {
    setStrokes([]);
    setRect(null);
  };

  const undo = () => {
    if (rect) {
      setRect(null);
      return;
    }
    setStrokes((prev) => prev.slice(0, -1));
  };

  const submit = async () => {
    if (!hasMaskContent(draft)) {
      toast.error(mode === "brush" ? "先涂出要改的区域" : "先在图上拖出一个选区");
      return;
    }
    if (!instruction.trim()) {
      toast.error("写一句这块要改成什么");
      return;
    }
    const img = imageRef.current;
    const width = img?.naturalWidth ?? 0;
    const height = img?.naturalHeight ?? 0;
    if (!width || !height) {
      toast.error("图片还没加载完，稍后再试");
      return;
    }
    const maskB64 = renderMaskPngB64(width, height, draft);
    const note = rect
      ? `${(rect.width * 100).toFixed(1)}% × ${(rect.height * 100).toFixed(1)}% 选区`
      : `${strokes.length} 笔涂抹`;
    setBusy(true);
    try {
      await onSubmit(maskB64, instruction.trim(), note);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col gap-3 overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <Crop className="w-4 h-4 text-primary" />
              局部重绘
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              涂抹或框选要改的区域，其余部分由模型按原生蒙版保持原样（白=可改，黑=保留）。
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0 press"
            onClick={onClose}
            aria-label="关闭"
          >
            <X className="w-4 h-4" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg border border-border p-0.5">
            <button
              type="button"
              onClick={() => setMode("brush")}
              className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs ${
                mode === "brush" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Brush className="w-3.5 h-3.5" />
              画笔
            </button>
            <button
              type="button"
              onClick={() => setMode("rect")}
              className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs ${
                mode === "rect" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Square className="w-3.5 h-3.5" />
              矩形
            </button>
          </div>

          {mode === "brush" && (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              笔刷
              <input
                type="range"
                min={1}
                max={20}
                step={1}
                value={Math.round(brush * 100)}
                onChange={(e) => setBrush(Number(e.target.value) / 100)}
                className="w-28 accent-primary"
              />
              <span className="w-8 tabular-nums">{Math.round(brush * 100)}%</span>
            </label>
          )}

          <div className="ml-auto flex gap-1.5">
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={undo} disabled={busy || (!rect && strokes.length === 0)}>
              <Undo2 className="w-3.5 h-3.5" />
              撤销
            </Button>
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={clearAll} disabled={busy || (!rect && strokes.length === 0)}>
              <Redo2 className="w-3.5 h-3.5" />
              清空
            </Button>
          </div>
        </div>

        <div className="flex justify-center">
          <div className="relative inline-block max-w-full">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              ref={imageRef}
              src={getResultImageSrc(result)}
              alt={result.prompt}
              className="max-h-[55vh] max-w-full rounded-lg border border-border"
              draggable={false}
            />
            <canvas
              ref={canvasRef}
              className={`absolute inset-0 h-full w-full touch-none select-none ${
                mode === "brush" ? "cursor-crosshair" : "cursor-cell"
              }`}
              style={{ borderRadius: "0.5rem" }}
              onPointerDown={(e) => {
                if (busy) return;
                const p = pointOf(e.clientX, e.clientY);
                if (!p) return;
                (e.target as HTMLElement).setPointerCapture(e.pointerId);
                if (mode === "rect") {
                  dragStart.current = p;
                  setRect({ x: p.x, y: p.y, width: 0, height: 0 });
                  return;
                }
                activeStroke.current = { points: [p], size: brush };
                setStrokes((prev) => [...prev, { points: [p], size: brush }]);
              }}
              onPointerMove={(e) => {
                if (busy) return;
                const p = pointOf(e.clientX, e.clientY);
                if (!p) return;
                if (mode === "rect") {
                  if (!dragStart.current) return;
                  const s = dragStart.current;
                  setRect({
                    x: Math.min(s.x, p.x),
                    y: Math.min(s.y, p.y),
                    width: Math.abs(p.x - s.x),
                    height: Math.abs(p.y - s.y),
                  });
                  return;
                }
                const stroke = activeStroke.current;
                if (!stroke) return;
                const last = stroke.points[stroke.points.length - 1];
                if (last && Math.hypot(p.x - last.x, p.y - last.y) < 0.0015) return;
                stroke.points.push(p);
                setStrokes((prev) => [...prev.slice(0, -1), { ...stroke, points: [...stroke.points] }]);
              }}
              onPointerUp={() => {
                if (mode === "rect") {
                  dragStart.current = null;
                  setRect((r) => (r && r.width > 0.01 && r.height > 0.01 ? r : null));
                } else {
                  activeStroke.current = null;
                }
              }}
              onPointerCancel={() => {
                dragStart.current = null;
                activeStroke.current = null;
              }}
            />
          </div>
        </div>

        <div className="space-y-2">
          <label className="text-xs font-medium text-muted-foreground" htmlFor="repaint-instruction">
            这块要改成什么
          </label>
          <textarea
            id="repaint-instruction"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            rows={2}
            placeholder="例如：把涂抹的杯身换成玻璃材质，保持桌面光影不变"
            className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary"
            disabled={busy}
          />
          {busy && (
            <p className="text-[11px] text-muted-foreground">
              可以在后台继续：关掉这个窗口不会中断重绘，完成后结果会出现在结果区。
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-3">
          <p className="text-[11px] text-muted-foreground">
            {rect
              ? `矩形选区：${(rect.width * 100).toFixed(1)}% × ${(rect.height * 100).toFixed(1)}%`
              : strokes.length > 0
                ? `已涂抹 ${strokes.length} 笔（${Math.round(brush * 100)}% 笔刷）`
                : "未选择区域"}
          </p>
          <div className="flex gap-2">
            <Button variant="outline" onClick={onClose}>
              取消
            </Button>
            <Button onClick={() => void submit()} disabled={!canSubmit} className="press">
              {busy ? <Loader2 className="mr-1.5 w-4 h-4 animate-spin" /> : null}
              {busy ? "重绘中…" : "开始重绘"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
