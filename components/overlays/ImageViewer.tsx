"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Layers,
  Minus,
  Plus,
  ScrollText,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useBackLayer } from "@/components/app/BackStackProvider";
import { SvgLayerPanel } from "@/components/overlays/SvgLayerPanel";
import { FadeInImage } from "@/components/results/FadeInImage";
import { useBodyScrollLock } from "@/components/ui/scroll-lock";
import { downloadBlob } from "@/lib/client/images";
import {
  MAX_SVG_LAYERS,
  SvgInvalidError,
  SvgLayerLimitError,
  extractSvgLayer,
  parseSvgCached,
  renderSvgBlob,
  serializeSvgWithHidden,
  type SvgDocument,
  type SvgLayer,
} from "@/lib/client/svg";
import { useObjectUrl } from "@/lib/client/use-object-url";
import { clampZoom, nextZoomForPinch, singleFingerAction, ZOOM_MAX, ZOOM_MIN, ZOOM_STEP } from "@/lib/client/viewer-gesture";
import { Z_LAYERS } from "@/lib/client/z";
import type { ClientResult } from "@/lib/client/state";

export type ImageViewerProps = {
  results: ClientResult[];
  currentId: string | null;
  appMode: boolean;
  nestedDialogOpen?: boolean;
  onClose: () => void;
  onNavigate: (id: string) => void;
  onShowLog: (id: string) => void;
  onDownload: (r: ClientResult) => void;
  onSaveToGallery?: (r: ClientResult) => void;
};

type ZoomState = { id: string; zoom: number };
type SvgUiState = { id: string; doc: SvgDocument | null; hidden: ReadonlySet<string>; error: string | null };
type SvgDisplay = { id: string; url: string };
type NaturalSize = { id: string; width: number; height: number };
type GestureMode = "idle" | "single" | "pinch" | "suppress";
type Gesture = {
  mode: GestureMode;
  startX: number;
  startY: number;
  startZoom: number;
  startDistance: number;
};

const EMPTY_HIDDEN: ReadonlySet<string> = new Set<string>();
const STAGE_PAD = 24;
const INITIAL_GESTURE: Gesture = { mode: "idle", startX: 0, startY: 0, startZoom: 1, startDistance: 0 };

function svgErrorMessage(error: unknown): string {
  if (error instanceof SvgLayerLimitError) return "SVG 图层超过 " + MAX_SVG_LAYERS + " 层，无法显示全部图层";
  if (error instanceof SvgInvalidError) return "SVG 解析失败，无法显示图层";
  return "SVG 读取失败，无法显示图层";
}

export function ImageViewer(props: ImageViewerProps): React.ReactElement | null {
  const { results, currentId } = props;
  const current = results.find((result) => result.id === currentId) ?? null;
  if (typeof document === "undefined" || !current) return null;
  return <ImageViewerSurface {...props} current={current} />;
}

type SurfaceProps = ImageViewerProps & { current: ClientResult };

function ImageViewerSurface(props: SurfaceProps): React.ReactElement {
  const { results, appMode, nestedDialogOpen = false, onClose, onNavigate, onShowLog, onDownload, onSaveToGallery, current } =
    props;

  const [stageDims, setStageDims] = React.useState<{ width: number; height: number }>(() => ({
    width: typeof window === "undefined" ? 0 : window.innerWidth,
    height: typeof window === "undefined" ? 0 : window.innerHeight,
  }));
  const [zoomState, setZoomState] = React.useState<ZoomState | null>(null);
  const [svgState, setSvgState] = React.useState<SvgUiState | null>(null);
  const [svgDisplay, setSvgDisplay] = React.useState<SvgDisplay | null>(null);
  const [panelOpen, setPanelOpen] = React.useState(false);
  const [naturalSize, setNaturalSize] = React.useState<NaturalSize | null>(null);
  const [dragOffset, setDragOffset] = React.useState<{ x: number; y: number } | null>(null);
  const [lastId, setLastId] = React.useState(current.id);

  if (lastId !== current.id) {
    // 单 state 以 id 归属：切图即清空，避免旧图的缩放、图层或 URL 泄漏到新图。
    setLastId(current.id);
    setZoomState(null);
    setSvgState(null);
    setSvgDisplay(null);
    setPanelOpen(false);
    setNaturalSize(null);
    setDragOffset(null);
  }

  const rootRef = React.useRef<HTMLDivElement>(null);
  const closeRef = React.useRef<HTMLButtonElement>(null);
  const stageRef = React.useRef<HTMLDivElement>(null);
  const gestureRef = React.useRef<Gesture>({ ...INITIAL_GESTURE });

  const index = results.findIndex((result) => result.id === current.id);
  const hasMultiple = results.length > 1;
  const prevId = index > 0 ? results[index - 1].id : null;
  const nextId = index >= 0 && index < results.length - 1 ? results[index + 1].id : null;
  const isSvg = current.mime === "image/svg+xml";
  const svgBlob = isSvg ? current.blob : null;
  const normalUrl = useObjectUrl(isSvg ? null : current.blob);

  const zoom = zoomState && zoomState.id === current.id ? zoomState.zoom : 1;
  const activeSvg = svgState && svgState.id === current.id ? svgState : null;
  const activeDoc = activeSvg?.doc ?? null;
  const hidden = activeSvg?.hidden ?? EMPTY_HIDDEN;
  const activeSvgUrl = svgDisplay && svgDisplay.id === current.id ? svgDisplay.url : null;

  const changeZoom = React.useCallback(
    (delta: number) => {
      setZoomState((previous) => ({
        id: current.id,
        zoom: clampZoom((previous && previous.id === current.id ? previous.zoom : 1) + delta),
      }));
    },
    [current.id]
  );
  const resetZoom = React.useCallback(() => {
    setZoomState({ id: current.id, zoom: 1 });
  }, [current.id]);

  useBodyScrollLock(true);
  useBackLayer("viewer:" + current.id, true, onClose);

  React.useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    return () => {
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  React.useEffect(() => {
    if (nestedDialogOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      let handled = true;
      switch (event.key) {
        case "Escape":
          onClose();
          break;
        case "ArrowLeft":
          if (prevId) onNavigate(prevId);
          break;
        case "ArrowRight":
          if (nextId) onNavigate(nextId);
          break;
        case "+":
        case "=":
          changeZoom(ZOOM_STEP);
          break;
        case "-":
        case "_":
          changeZoom(-ZOOM_STEP);
          break;
        case "0":
          resetZoom();
          break;
        default:
          handled = false;
      }
      if (handled) event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [nestedDialogOpen, prevId, nextId, changeZoom, resetZoom, onClose, onNavigate]);

  React.useEffect(() => {
    if (!isSvg || !svgBlob) return;
    let cancelled = false;
    parseSvgCached("svg:" + current.id, () => svgBlob.text())
      .then((doc) => {
        if (cancelled) return;
        setSvgState({ id: current.id, doc, hidden: new Set<string>(), error: null });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = svgErrorMessage(error);
        setSvgState({ id: current.id, doc: null, hidden: new Set<string>(), error: message });
        toast.error(message);
      });
    return () => {
      cancelled = true;
    };
  }, [current.id, isSvg, svgBlob]);

  React.useEffect(() => {
    if (!activeDoc) return;
    const url = URL.createObjectURL(renderSvgBlob(serializeSvgWithHidden(activeDoc, hidden)));
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 每次隐藏集合变化都要换一个新预览 URL，旧 URL 在 cleanup 中回收
    setSvgDisplay({ id: current.id, url });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [activeDoc, hidden, current.id]);

  React.useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    const measure = () => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      if (width <= 0 || height <= 0) return;
      setStageDims((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height }
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [current.id]);

  const measuredNatural = naturalSize && naturalSize.id === current.id ? naturalSize : null;
  const naturalWidth = measuredNatural?.width ?? current.actualWidth ?? 0;
  const naturalHeight = measuredNatural?.height ?? current.actualHeight ?? 0;
  const usableWidth = Math.max(1, stageDims.width - STAGE_PAD * 2);
  const usableHeight = Math.max(1, stageDims.height - STAGE_PAD * 2);
  const fit =
    naturalWidth > 0 && naturalHeight > 0 && stageDims.width > 0 && stageDims.height > 0
      ? Math.min(1, usableWidth / naturalWidth, usableHeight / naturalHeight)
      : 1;
  const displayWidth = naturalWidth > 0 ? Math.max(1, Math.round(naturalWidth * fit * zoom)) : undefined;
  const displayHeight = naturalHeight > 0 ? Math.max(1, Math.round(naturalHeight * fit * zoom)) : undefined;

  React.useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    node.scrollLeft = Math.max(0, (node.scrollWidth - node.clientWidth) / 2);
    node.scrollTop = Math.max(0, (node.scrollHeight - node.clientHeight) / 2);
  }, [zoom, current.id, stageDims.width, stageDims.height, naturalWidth, naturalHeight]);

  function handleDialogKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab") return;
    const root = rootRef.current;
    if (!root) return;
    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    ).filter((element) => element.getAttribute("aria-hidden") !== "true");
    if (focusables.length === 0) return;
    const activeIndex = focusables.indexOf(document.activeElement as HTMLElement);
    if (event.shiftKey) {
      if (activeIndex <= 0) {
        event.preventDefault();
        focusables[focusables.length - 1].focus();
      }
    } else if (activeIndex === -1 || activeIndex === focusables.length - 1) {
      event.preventDefault();
      focusables[0].focus();
    }
  }

  function handleStageClick(event: React.MouseEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) onClose();
  }

  function handleTouchStart(event: React.TouchEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (event.touches.length >= 2) {
      const first = event.touches[0];
      const second = event.touches[1];
      gesture.mode = "pinch";
      gesture.startDistance = Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY);
      gesture.startZoom = zoom;
      setDragOffset(null);
      return;
    }
    if (gesture.mode === "pinch" || gesture.mode === "suppress") return;
    if (event.touches.length === 1) {
      if (zoom > 1) {
        gesture.mode = "idle";
        return;
      }
      const touch = event.touches[0];
      gesture.mode = "single";
      gesture.startX = touch.clientX;
      gesture.startY = touch.clientY;
      setDragOffset({ x: 0, y: 0 });
    }
  }

  function handleTouchMove(event: React.TouchEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (gesture.mode === "pinch") {
      if (event.touches.length < 2) return;
      const first = event.touches[0];
      const second = event.touches[1];
      const distance = Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY);
      setZoomState({ id: current.id, zoom: nextZoomForPinch(gesture.startZoom, gesture.startDistance, distance) });
      return;
    }
    if (gesture.mode === "single" && event.touches.length === 1) {
      const touch = event.touches[0];
      setDragOffset({ x: touch.clientX - gesture.startX, y: touch.clientY - gesture.startY });
    }
  }

  function handleTouchEnd(event: React.TouchEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (gesture.mode === "pinch") {
      gesture.mode = event.touches.length === 0 ? "idle" : "suppress";
      setDragOffset(null);
      return;
    }
    if (gesture.mode === "suppress") {
      if (event.touches.length === 0) gesture.mode = "idle";
      return;
    }
    if (gesture.mode !== "single") return;
    if (event.touches.length > 0) {
      gesture.mode = "suppress";
      setDragOffset(null);
      return;
    }
    const touch = event.changedTouches[0];
    const endX = touch ? touch.clientX : gesture.startX;
    const endY = touch ? touch.clientY : gesture.startY;
    const action = singleFingerAction(endX - gesture.startX, endY - gesture.startY, zoom);
    gesture.mode = "idle";
    setDragOffset(null);
    if (action === "close") onClose();
    else if (action === "next" && nextId) onNavigate(nextId);
    else if (action === "prev" && prevId) onNavigate(prevId);
  }

  function handleTouchCancel() {
    gestureRef.current.mode = "idle";
    setDragOffset(null);
  }

  function toggleLayer(id: string) {
    setSvgState((previous) => {
      if (!previous || previous.id !== current.id) return previous;
      const nextHidden = new Set(previous.hidden);
      if (nextHidden.has(id)) nextHidden.delete(id);
      else nextHidden.add(id);
      return { ...previous, hidden: nextHidden };
    });
  }

  function showAllLayers() {
    setSvgState((previous) => (previous && previous.id === current.id ? { ...previous, hidden: new Set<string>() } : previous));
  }

  function downloadLayer(layer: SvgLayer) {
    if (!activeDoc) return;
    try {
      const text = extractSvgLayer(activeDoc, layer.id);
      downloadBlob(new Blob([text], { type: "image/svg+xml" }), current.id + "-" + layer.label + ".svg");
    } catch {
      toast.error("这层导不出来", { description: "上游 SVG 结构里没有可单独拆出的图层节点" });
    }
  }

  function handleSave() {
    if (appMode) onSaveToGallery?.(current);
    else onDownload(current);
  }

  const infoBits = [
    current.nodeName,
    current.model,
    current.actualWidth && current.actualHeight ? current.actualWidth + "×" + current.actualHeight : null,
  ].filter(Boolean);
  const info = infoBits.join(" · ");
  const zoomPercent = Math.round(zoom * 100) + "%";
  const dragStyle: React.CSSProperties | undefined = dragOffset
    ? { transform: "translate3d(" + dragOffset.x + "px, " + dragOffset.y + "px, 0)" }
    : undefined;
  const imageStyle: React.CSSProperties | undefined =
    displayWidth !== undefined && displayHeight !== undefined
      ? { width: displayWidth, height: displayHeight }
      : undefined;
  const showImage = isSvg ? Boolean(activeDoc && activeSvgUrl) : Boolean(normalUrl);

  const controlClass =
    "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-white/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-35 sm:h-9 sm:w-9";
  const navClass =
    "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-white/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-35 sm:h-9 sm:w-9";

  const topNav = (direction: "prev" | "next") => {
    const isPrev = direction === "prev";
    return (
      <button
        type="button"
        aria-label={isPrev ? "上一张" : "下一张"}
        title={isPrev ? "上一张（←）" : "下一张（→）"}
        disabled={isPrev ? !prevId : !nextId}
        onClick={() => {
          if (isPrev) {
            if (prevId) onNavigate(prevId);
          } else if (nextId) onNavigate(nextId);
        }}
        className={navClass + " hidden sm:inline-flex"}
      >
        {isPrev ? <ChevronLeft aria-hidden="true" className="h-5 w-5" /> : <ChevronRight aria-hidden="true" className="h-5 w-5" />}
      </button>
    );
  };

  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      onKeyDown={handleDialogKeyDown}
      style={{ zIndex: Z_LAYERS.viewer }}
      className="fixed inset-0 flex flex-col bg-black/95 text-white"
    >
      <header className="flex min-w-0 shrink-0 items-center gap-1 overflow-hidden px-2 py-2 sm:gap-2 sm:px-4">
        <button ref={closeRef} type="button" aria-label="关闭" title="Esc" onClick={onClose} className={controlClass}>
          <X aria-hidden="true" className="h-5 w-5" />
        </button>
        {hasMultiple ? topNav("prev") : null}
        <span className="shrink-0 text-center text-xs tabular-nums text-white/80 sm:text-sm">
          {index + 1} / {results.length}
        </span>
        {hasMultiple ? topNav("next") : null}
        {info ? <div className="hidden min-w-0 flex-1 truncate text-center text-xs text-white/65 sm:block">{info}</div> : null}
        <div className="ml-auto flex min-w-0 shrink-0 items-center gap-0.5 sm:gap-1">
          <button
            type="button"
            aria-label="缩小"
            title="缩小（−）"
            disabled={zoom <= ZOOM_MIN}
            onClick={() => changeZoom(-ZOOM_STEP)}
            className={controlClass}
          >
            <Minus aria-hidden="true" className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label="复位到 100%"
            title="复位到 100%（0）"
            onClick={resetZoom}
            className="inline-flex h-8 min-w-11 shrink-0 items-center justify-center rounded-full px-1 text-xs tabular-nums text-white/85 hover:bg-white/15 sm:h-9"
          >
            {zoomPercent}
          </button>
          <button
            type="button"
            aria-label="放大"
            title="放大（+）"
            disabled={zoom >= ZOOM_MAX}
            onClick={() => changeZoom(ZOOM_STEP)}
            className={controlClass}
          >
            <Plus aria-hidden="true" className="h-4 w-4" />
          </button>
          {isSvg ? (
            <button
              type="button"
              aria-label="SVG 图层"
              aria-expanded={panelOpen}
              aria-controls="svg-layer-panel"
              title="SVG 图层"
              onClick={() => setPanelOpen((open) => !open)}
              className={controlClass + " text-white " + (panelOpen ? "bg-white/15" : "")}
            >
              <Layers aria-hidden="true" className="h-4 w-4" />
            </button>
          ) : null}
          {onShowLog ? (
            <button
              type="button"
              aria-label="查看日志"
              title="查看日志"
              onClick={() => onShowLog(current.id)}
              className={controlClass}
            >
              <ScrollText aria-hidden="true" className="h-4 w-4" />
            </button>
          ) : null}
          <button
            type="button"
            aria-label={appMode ? "保存到相册" : "下载"}
            title={appMode ? "保存到相册" : "下载"}
            onClick={handleSave}
            className={controlClass}
          >
            <Download aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col sm:flex-row">
        <div
          ref={stageRef}
          data-viewer-stage=""
          onClick={handleStageClick}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchCancel}
          className="relative min-w-0 flex-1 overflow-auto overscroll-contain"
          style={{ touchAction: zoom > 1 ? "pan-x pan-y" : "none" }}
        >
          <div
            data-viewer-blank=""
            onClick={handleStageClick}
            style={dragStyle}
            className="flex min-h-full w-max min-w-full items-center justify-center p-6"
          >
            {isSvg ? (
              activeSvg?.error ? (
                <p role="alert" className="max-w-md rounded-lg bg-red-950/70 px-4 py-3 text-center text-sm text-red-200">
                  {activeSvg.error}
                </p>
              ) : showImage ? (
                <FadeInImage
                  src={activeSvgUrl as string}
                  alt={current.prompt || "SVG 图片"}
                  draggable={false}
                  onNatural={(width, height) => setNaturalSize({ id: current.id, width, height })}
                  style={imageStyle}
                  className="block max-w-none select-none rounded-lg shadow-2xl"
                />
              ) : (
                <p role="status" className="text-sm text-white/60">
                  正在解析 SVG 图层…
                </p>
              )
            ) : showImage ? (
              <FadeInImage
                src={normalUrl as string}
                alt={current.prompt || "生成图片"}
                draggable={false}
                onNatural={(width, height) => setNaturalSize({ id: current.id, width, height })}
                style={imageStyle}
                className="block max-w-none select-none rounded-lg shadow-2xl"
              />
            ) : null}
          </div>
        </div>
        {isSvg && activeDoc && panelOpen ? (
          <SvgLayerPanel
            doc={activeDoc}
            hidden={hidden}
            onToggle={toggleLayer}
            onShowAll={showAllLayers}
            onDownloadLayer={downloadLayer}
          />
        ) : null}
      </div>

      <footer className="shrink-0 border-t border-white/10 px-3 py-2 sm:hidden">
        {info ? <div className="truncate text-center text-xs text-white/65">{info}</div> : null}
        {hasMultiple ? (
          <div className="mt-2 flex items-center justify-center gap-8">
            <button
              type="button"
              aria-label="上一张"
              title="上一张（←）"
              disabled={!prevId}
              onClick={() => {
                if (prevId) onNavigate(prevId);
              }}
              className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-white disabled:opacity-30"
            >
              <ChevronLeft aria-hidden="true" className="h-6 w-6" />
            </button>
            <button
              type="button"
              aria-label="下一张"
              title="下一张（→）"
              disabled={!nextId}
              onClick={() => {
                if (nextId) onNavigate(nextId);
              }}
              className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-white disabled:opacity-30"
            >
              <ChevronRight aria-hidden="true" className="h-6 w-6" />
            </button>
          </div>
        ) : null}
      </footer>
    </div>,
    document.body
  );
}
