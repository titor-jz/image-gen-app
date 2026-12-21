"use client";
import * as React from "react";
import { Brush, Loader2, Square, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/overlays/Modal";
import {
  addRect, beginStroke, cancelShape, clearMask, createMaskDraft, describeMaskSelection,
  endStroke, extendStroke, hasMaskContent, isMaskDrawing, renderMaskToPngBlob, undoMask,
  type MaskDraft,
} from "@/lib/client/mask";
import type { ClientResult } from "@/lib/client/state";
import { useObjectUrl } from "@/lib/client/use-object-url";
import { getErrorMessage, toApiError } from "@/lib/core/errors";
import { clamp01, drawMaskPreview, initialDimensions } from "@/components/overlays/repaint-preview";
export { drawMaskPreview };
export type RegionRepaintDialogProps = { result: ClientResult; onClose: () => void; onSubmit: (mask: Blob, instruction: string, note: string) => Promise<void> };
type RepaintMode = "brush" | "rect"; type Gesture = { pointerId: number; anchor: { x: number; y: number }; mode: RepaintMode };

const MIN_RECT_EXTENT = 0.01; const DEFAULT_BRUSH_SIZE = 0.04;

const chipClass = "inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40";
const primaryClass = "inline-flex items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background transition-opacity disabled:cursor-not-allowed disabled:opacity-40";
const quietClass = "rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

export function RegionRepaintDialog({ result, onClose, onSubmit }: RegionRepaintDialogProps) {
  const [draft, setDraft] = React.useState<MaskDraft>(() => {
    const size = initialDimensions(result);
    return createMaskDraft(size.width, size.height);
  });
  const [mode, setMode] = React.useState<RepaintMode>("brush");
  const [brushSize, setBrushSize] = React.useState(DEFAULT_BRUSH_SIZE);
  const [instruction, setInstruction] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const draftRef = React.useRef(draft);
  const busyRef = React.useRef(false);
  const gestureRef = React.useRef<Gesture | null>(null);
  const rafRef = React.useRef<number | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const [canvasNode, setCanvasNode] = React.useState<HTMLCanvasElement | null>(null);
  const setCanvas = React.useCallback((node: HTMLCanvasElement | null) => {
    canvasRef.current = node;
    setCanvasNode(node);
  }, []);
  const previewUrl = useObjectUrl(result.blob);

  const scheduleDraw = React.useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (ctx) drawMaskPreview(ctx, draftRef.current, canvas.width, canvas.height);
      // pointermove 期间只更新 ref，UI 状态随这一帧一起提交，避免每次
      // pointermove 都触发整个对话框重渲染。
      const latest = draftRef.current;
      setDraft((previous) => (previous === latest ? previous : latest));
    });
  }, []);

  const updateDraft = React.useCallback(
    (next: MaskDraft, defer = false) => {
      draftRef.current = next;
      if (defer) {
        scheduleDraw();
        return;
      }
      setDraft(next);
      scheduleDraw();
    },
    [scheduleDraw],
  );

  const syncCanvasSize = React.useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width === width && canvas.height === height) return;
    canvas.width = width;
    canvas.height = height;
    scheduleDraw();
  }, [scheduleDraw]);

  React.useEffect(() => {
    if (!canvasNode) return;
    syncCanvasSize();
    const observer = new ResizeObserver(syncCanvasSize);
    observer.observe(canvasNode);
    return () => observer.disconnect();
  }, [canvasNode, syncCanvasSize]);

  React.useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  const pointFromEvent = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: clamp01(rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0),
      y: clamp01(rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0),
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (busyRef.current) return;
    event.preventDefault();
    const anchor = pointFromEvent(event);
    gestureRef.current = { pointerId: event.pointerId, anchor, mode };
    const target = event.currentTarget;
    if (typeof target.setPointerCapture === "function") {
      try {
        target.setPointerCapture(event.pointerId);
      } catch {
        // happy-dom 等环境可能没有指针捕获实现，不影响指针事件本身。
      }
    }
    updateDraft(
      mode === "brush"
        ? beginStroke(draftRef.current, anchor.x, anchor.y, brushSize)
        : addRect(draftRef.current, anchor.x, anchor.y, anchor.x, anchor.y),
    );
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (busyRef.current) return;
    const gesture = gestureRef.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const point = pointFromEvent(event);
    updateDraft(
      gesture.mode === "brush"
        ? extendStroke(draftRef.current, point.x, point.y)
        : addRect(draftRef.current, gesture.anchor.x, gesture.anchor.y, point.x, point.y),
      true,
    );
  };

  const finishGesture = (event: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    const gesture = gestureRef.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    gestureRef.current = null;
    if (busyRef.current) return;
    const current = draftRef.current;
    const last = current.shapes[current.shapes.length - 1];
    if (
      cancelled ||
      (last?.kind === "rect" &&
        (Math.abs(last.x1 - last.x0) <= MIN_RECT_EXTENT ||
          Math.abs(last.y1 - last.y0) <= MIN_RECT_EXTENT))
    ) {
      updateDraft(cancelShape(current));
      return;
    }
    updateDraft(endStroke(current));
  };

  const handleLostPointerCapture = () => {
    if (!gestureRef.current) return;
    gestureRef.current = null;
    if (!busyRef.current) updateDraft(cancelShape(draftRef.current));
  };

  const handleUndo = () => {
    if (busyRef.current) return;
    const current = draftRef.current;
    updateDraft(isMaskDrawing(current) ? cancelShape(current) : undoMask(current));
  };

  const handleClear = () => {
    if (busyRef.current) return;
    gestureRef.current = null;
    updateDraft(clearMask(draftRef.current));
  };

  const handleImageLoad = (event: React.SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    if (naturalWidth <= 0 || naturalHeight <= 0) return;
    const current = draftRef.current;
    updateDraft(
      current.shapes.length === 0
        ? createMaskDraft(naturalWidth, naturalHeight)
        : { ...current, width: naturalWidth, height: naturalHeight },
    );
  };

  const handleSubmit = async () => {
    if (busyRef.current) return;
    const current = draftRef.current;
    if (!hasMaskContent(current)) {
      toast.error(mode === "brush" ? "先涂出要改的区域" : "先在图上拖出一个选区");
      return;
    }
    const trimmed = instruction.trim();
    if (trimmed.length === 0) {
      toast.error("写一句这块要改成什么");
      return;
    }
    const note = describeMaskSelection(current);
    busyRef.current = true;
    setBusy(true);
    try {
      const blob = await renderMaskToPngBlob(current, 2048);
      await onSubmit(blob, trimmed, note);
      onClose();
    } catch (error) {
      const apiError = toApiError(error);
      toast.error(getErrorMessage(apiError.code, apiError.details));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const canStart = !busy && draft.shapes.length > 0 && instruction.trim().length > 0;

  return (
    <Modal
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title="局部重绘"
      ariaLabel="局部重绘"
      description="涂抹或框选要改的区域，其余部分由模型按原生蒙版保持原样（白=可改，黑=保留）。"
      placement="center"
      contentClassName="flex max-h-[90vh] max-w-full flex-col gap-3 overflow-x-hidden overflow-y-auto"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1" role="group" aria-label="绘制工具">
          <button
            type="button"
            aria-pressed={mode === "brush"}
            onClick={() => setMode("brush")}
            className={chipClass}
          >
            <Brush className="size-3.5" aria-hidden="true" />
            画笔
          </button>
          <button
            type="button"
            aria-pressed={mode === "rect"}
            onClick={() => setMode("rect")}
            className={chipClass}
          >
            <Square className="size-3.5" aria-hidden="true" />
            矩形
          </button>
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          笔刷
          <input
            type="range"
            min={1}
            max={20}
            step={1}
            aria-label="笔刷"
            value={Math.round(brushSize * 100)}
            onChange={(event) => setBrushSize(Number(event.target.value) / 100)}
            className="h-1 w-20 accent-foreground"
          />
          <span className="w-8 text-right tabular-nums text-foreground">
            {Math.round(brushSize * 100)}%
          </span>
        </label>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={handleUndo}
            disabled={busy || draft.shapes.length === 0}
            className={chipClass}
          >
            <Undo2 className="size-3.5" aria-hidden="true" />
            撤销
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={busy || draft.shapes.length === 0}
            className={chipClass}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            清空
          </button>
        </div>
      </div>

      <div className="relative mx-auto w-fit max-w-full overflow-hidden rounded-lg border border-border bg-muted">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={previewUrl}
          alt={result.prompt || "原图"}
          className="block max-h-[55vh] max-w-full cursor-crosshair select-none"
          draggable={false}
          onLoad={handleImageLoad}
        />
        <canvas
          ref={setCanvas}
          aria-label="蒙版绘制区"
          role="img"
          className="absolute inset-0 block h-full w-full cursor-crosshair touch-none select-none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(event) => finishGesture(event, false)}
          onPointerCancel={(event) => finishGesture(event, true)}
          onLostPointerCapture={handleLostPointerCapture}
        />
      </div>

      <p className="text-xs text-muted-foreground" aria-live="polite">
        {describeMaskSelection(draft)}
      </p>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="repaint-instruction" className="text-sm font-medium">
          这块要改成什么
        </label>
        <textarea
          id="repaint-instruction"
          rows={2}
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
          placeholder="例如：把涂抹的杯身换成玻璃材质，保持桌面光影不变"
          disabled={busy}
          className="w-full resize-none rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        />
      </div>

      {busy ? (
        <p role="status" className="text-xs text-muted-foreground">
          可以在后台继续：关掉这个窗口不会中断重绘，完成后结果会出现在结果区。
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={onClose} className={quietClass}>
          取消
        </button>
        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={!canStart}
          aria-busy={busy}
          className={primaryClass}
        >
          {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {busy ? "重绘中…" : "开始重绘"}
        </button>
      </div>
    </Modal>
  );
}
