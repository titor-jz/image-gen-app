"use client";

import * as React from "react";
import { Hand, ZoomIn, ZoomOut } from "lucide-react";
import {
  addRect, beginStroke, cancelShape, endStroke, extendStroke, type MaskDraft, type MaskPoint,
} from "@/lib/client/mask";
import { clamp01, drawMaskPreview } from "./repaint-preview";

export type MaskEditorMode = "brush" | "rect" | "smart";

export type MaskCanvasEditorProps = {
  imageUrl: string;
  imageAlt: string;
  mode: MaskEditorMode;
  brushSize: number;
  draft: MaskDraft;
  disabled?: boolean;
  onDraftChange: (next: MaskDraft) => void;
  onNaturalSize?: (width: number, height: number) => void;
  onSmartPoint?: (point: MaskPoint) => void;
};

type Gesture =
  | { kind: "draw"; pointerId: number; anchor: { x: number; y: number }; mode: MaskEditorMode }
  | { kind: "pan"; pointerId: number; startX: number; startY: number; left: number; top: number };

const MIN_RECT_EXTENT = 0.01;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const FIT_HEIGHT_VH = 55;
const zoomButton = "inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-md px-2 text-xs text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

export function MaskCanvasEditor({
  imageUrl, imageAlt, mode, brushSize, draft, disabled = false, onDraftChange, onNaturalSize, onSmartPoint,
}: MaskCanvasEditorProps) {
  const [zoom, setZoom] = React.useState(1);
  const [natural, setNatural] = React.useState<{ width: number; height: number } | null>(null);
  const [handMode, setHandMode] = React.useState(false);
  const draftRef = React.useRef(draft);
  const pendingDraftRef = React.useRef<MaskDraft | null>(null);
  const gestureRef = React.useRef<Gesture | null>(null);
  const rafRef = React.useRef<number | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const spaceRef = React.useRef(false);
  const [canvasNode, setCanvasNode] = React.useState<HTMLCanvasElement | null>(null);
  const setCanvas = React.useCallback((node: HTMLCanvasElement | null) => {
    canvasRef.current = node;
    setCanvasNode(node);
  }, []);

  const scheduleDraw = React.useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const pending = pendingDraftRef.current;
      if (pending) {
        pendingDraftRef.current = null;
        onDraftChange(pending);
      }
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (ctx) drawMaskPreview(ctx, draftRef.current, canvas.width, canvas.height);
    });
  }, [onDraftChange]);

  const applyDraft = React.useCallback((next: MaskDraft, defer = false) => {
    draftRef.current = next;
    if (defer) {
      pendingDraftRef.current = next;
    } else {
      pendingDraftRef.current = null;
      onDraftChange(next);
    }
    scheduleDraw();
  }, [onDraftChange, scheduleDraw]);

  React.useEffect(() => {
    if (draftRef.current !== draft) {
      draftRef.current = draft;
      scheduleDraw();
    }
  }, [draft, scheduleDraw]);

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
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" || isEditableTarget(event.target)) return;
      spaceRef.current = true;
      event.preventDefault();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") spaceRef.current = false;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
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
    if (disabled) return;
    event.preventDefault();
    const target = event.currentTarget;
    if (handMode || spaceRef.current) {
      const viewport = scrollRef.current;
      gestureRef.current = {
        kind: "pan", pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
        left: viewport?.scrollLeft ?? 0, top: viewport?.scrollTop ?? 0,
      };
    } else if (mode === "smart") {
      onSmartPoint?.(pointFromEvent(event));
      return;
    } else {
      gestureRef.current = { kind: "draw", pointerId: event.pointerId, anchor: pointFromEvent(event), mode };
      const anchor = gestureRef.current.anchor;
      applyDraft(mode === "brush"
        ? beginStroke(draftRef.current, anchor.x, anchor.y, brushSize)
        : addRect(draftRef.current, anchor.x, anchor.y, anchor.x, anchor.y));
    }
    if (typeof target.setPointerCapture === "function") {
      try { target.setPointerCapture(event.pointerId); } catch { /* happy-dom 没有指针捕获实现。 */ }
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (disabled) return;
    const gesture = gestureRef.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    if (gesture.kind === "pan") {
      const viewport = scrollRef.current;
      if (viewport) {
        viewport.scrollLeft = gesture.left - (event.clientX - gesture.startX);
        viewport.scrollTop = gesture.top - (event.clientY - gesture.startY);
      }
      return;
    }
    const point = pointFromEvent(event);
    if (gesture.mode === "brush") applyDraft(extendStroke(draftRef.current, point.x, point.y), true);
    else applyDraft(addRect(draftRef.current, gesture.anchor.x, gesture.anchor.y, point.x, point.y), true);
  };

  const finishDraw = (event: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.kind !== "draw") return;
    gestureRef.current = null;
    if (disabled) return;
    const current = draftRef.current;
    const last = current.shapes[current.shapes.length - 1];
    if (cancelled || (last?.kind === "rect" &&
      (Math.abs(last.x1 - last.x0) <= MIN_RECT_EXTENT || Math.abs(last.y1 - last.y0) <= MIN_RECT_EXTENT))) {
      applyDraft(cancelShape(current));
      return;
    }
    applyDraft(endStroke(current));
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (gesture.kind === "pan") { gestureRef.current = null; return; }
    finishDraw(event, false);
  };

  const handlePointerCancel = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (gesture.kind === "pan") { gestureRef.current = null; return; }
    finishDraw(event, true);
  };

  const handleLostPointerCapture = () => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    gestureRef.current = null;
    if (gesture.kind === "draw" && !disabled) applyDraft(cancelShape(draftRef.current));
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    setZoom((current) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP))));
  };

  React.useEffect(() => { syncCanvasSize(); }, [zoom, syncCanvasSize]);
  const ratio = natural && natural.height > 0 ? natural.width / natural.height : 1;
  const stageWidth = `calc(min(100%, ${FIT_HEIGHT_VH * ratio}vh) * ${zoom})`;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="画布缩放" className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
          <button type="button" aria-label="缩小蒙版视图" className={zoomButton} disabled={zoom <= MIN_ZOOM} onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - ZOOM_STEP))}><ZoomOut className="h-3.5 w-3.5" aria-hidden="true" /></button>
          <output aria-label="缩放比例" className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">{Math.round(zoom * 100)}%</output>
          <button type="button" aria-label="放大蒙版视图" className={zoomButton} disabled={zoom >= MAX_ZOOM} onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + ZOOM_STEP))}><ZoomIn className="h-3.5 w-3.5" aria-hidden="true" /></button>
          <button type="button" aria-label="适应窗口" className={zoomButton} onClick={() => setZoom(1)}>适应</button>
        </div>
        <button type="button" aria-label="切换移动视图" aria-pressed={handMode} className={zoomButton + (handMode ? " bg-muted" : "")} onClick={() => setHandMode((v) => !v)}><Hand className="h-3.5 w-3.5" aria-hidden="true" />移动</button>
      </div>
      <div ref={scrollRef} data-mask-viewport style={{ height: `${FIT_HEIGHT_VH}vh` }} className="relative mx-auto w-full max-w-full overflow-auto rounded-lg border border-border bg-muted" onWheel={handleWheel}>
        <div data-mask-stage className="relative mx-auto" style={{ width: stageWidth }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={imageUrl}
            alt={imageAlt}
            className={"block h-auto w-full select-none " + (handMode ? "cursor-grab" : "cursor-crosshair")}
            draggable={false}
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              if (naturalWidth > 0 && naturalHeight > 0) {
                setNatural({ width: naturalWidth, height: naturalHeight });
                onNaturalSize?.(naturalWidth, naturalHeight);
              }
            }}
          />
          <canvas
            ref={setCanvas}
            aria-label="蒙版绘制区"
            role="img"
            className={"absolute inset-0 block h-full w-full touch-none select-none " + (handMode ? "cursor-grab" : "cursor-crosshair")}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onLostPointerCapture={handleLostPointerCapture}
          />
          {draft.shapes.map((shape, index) => shape.kind === "raster" && shape.point ? (
            <span key={index} aria-hidden="true" data-smart-point className="pointer-events-none absolute z-10 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-sky-500 shadow" style={{ left: `${clamp01(shape.point.x) * 100}%`, top: `${clamp01(shape.point.y) * 100}%` }} />
          ) : null)}
        </div>
      </div>
    </div>
  );
}
