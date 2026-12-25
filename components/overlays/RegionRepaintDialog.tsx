"use client";
import * as React from "react";
import { Brush, Loader2, Square, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/overlays/Modal";
import {
  cancelShape, clearMask, createMaskDraft, describeMaskSelection,
  hasMaskContent, isMaskDrawing, renderMaskToPngBlob, undoMask,
  type MaskDraft,
} from "@/lib/client/mask";
import type { ClientResult, ReferenceItem } from "@/lib/client/state";
import { useObjectUrl } from "@/lib/client/use-object-url";
import { getErrorMessage, toApiError } from "@/lib/core/errors";
import { drawMaskPreview, initialDimensions } from "@/components/overlays/repaint-preview";
import { MaskCanvasEditor, type MaskEditorMode } from "./MaskCanvasEditor";
export { drawMaskPreview };
export type RegionRepaintDialogProps = {
  result?: ClientResult;
  reference?: ReferenceItem;
  editTarget?: string;
  onClose: () => void;
  onSubmit: (mask: Blob, instruction: string, note: string) => Promise<void>;
};

const DEFAULT_BRUSH_SIZE = 0.04;
const chipClass = "inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40";
const primaryClass = "inline-flex items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background transition-opacity disabled:cursor-not-allowed disabled:opacity-40";
const quietClass = "rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

export function RegionRepaintDialog({ result, reference, editTarget, onClose, onSubmit }: RegionRepaintDialogProps) {
  const sourceSize = result
    ? initialDimensions(result)
    : { width: Math.max(1, reference?.width || 1024), height: Math.max(1, reference?.height || 1024) };
  const [draft, setDraft] = React.useState<MaskDraft>(() => createMaskDraft(sourceSize.width, sourceSize.height));
  const [mode, setMode] = React.useState<MaskEditorMode>("brush");
  const [brushSize, setBrushSize] = React.useState(DEFAULT_BRUSH_SIZE);
  const [instruction, setInstruction] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const previewUrl = useObjectUrl(result?.blob ?? reference?.blob ?? null);

  const handleNaturalSize = React.useCallback((width: number, height: number) => {
    setDraft((current) =>
      current.shapes.length === 0 ? createMaskDraft(width, height) : { ...current, width, height },
    );
  }, []);

  const handleUndo = () => {
    if (busyRef.current) return;
    setDraft((current) => (isMaskDrawing(current) ? cancelShape(current) : undoMask(current)));
  };

  const handleClear = () => {
    if (busyRef.current) return;
    setDraft((current) => clearMask(current));
  };

  const handleSubmit = async () => {
    if (busyRef.current) return;
    const current = draft;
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
      onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}
      title="局部重绘"
      ariaLabel="局部重绘"
      description="涂抹或框选要改的区域，其余部分由模型按原生蒙版保持原样（白=可改，黑=保留）。"
      placement="center"
      contentClassName="flex max-h-[90vh] max-w-full flex-col gap-3 overflow-x-hidden overflow-y-auto"
    >
      {editTarget ? <p className="text-xs text-muted-foreground"><span aria-hidden="true">🍌 </span>将使用模型：<span className="text-foreground">{editTarget}</span>（香蕉模型）</p> : null}

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1" role="group" aria-label="绘制工具">
          <button type="button" aria-pressed={mode === "brush"} onClick={() => setMode("brush")} className={chipClass}>
            <Brush className="size-3.5" aria-hidden="true" />画笔
          </button>
          <button type="button" aria-pressed={mode === "rect"} onClick={() => setMode("rect")} className={chipClass}>
            <Square className="size-3.5" aria-hidden="true" />矩形
          </button>
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          笔刷
          <input type="range" min={1} max={20} step={1} aria-label="笔刷" value={Math.round(brushSize * 100)}
            onChange={(event) => setBrushSize(Number(event.target.value) / 100)} className="h-1 w-20 accent-foreground" />
          <span className="w-8 text-right tabular-nums text-foreground">{Math.round(brushSize * 100)}%</span>
        </label>
        <div className="ml-auto flex items-center gap-1">
          <button type="button" onClick={handleUndo} disabled={busy || draft.shapes.length === 0} className={chipClass}>
            <Undo2 className="size-3.5" aria-hidden="true" />撤销
          </button>
          <button type="button" onClick={handleClear} disabled={busy || draft.shapes.length === 0} className={chipClass}>
            <Trash2 className="size-3.5" aria-hidden="true" />清空
          </button>
        </div>
      </div>

      <MaskCanvasEditor imageUrl={previewUrl ?? ""} imageAlt={result?.prompt || reference?.fileName || "参考图"} mode={mode}
        brushSize={brushSize} draft={draft} disabled={busy} onDraftChange={setDraft} onNaturalSize={handleNaturalSize} />

      <p className="text-xs text-muted-foreground" aria-live="polite">
        {describeMaskSelection(draft)}
      </p>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="repaint-instruction" className="text-sm font-medium">这块要改成什么</label>
        <textarea id="repaint-instruction" rows={2} value={instruction} onChange={(event) => setInstruction(event.target.value)}
          placeholder="例如：把涂抹的杯身换成玻璃材质，保持桌面光影不变" disabled={busy}
          className="w-full resize-none rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" />
      </div>

      {busy ? (
        <p role="status" className="text-xs text-muted-foreground">可以在后台继续：关掉这个窗口不会中断重绘，完成后结果会出现在结果区。</p>
      ) : null}

      <p className="text-xs leading-relaxed text-muted-foreground">本次调用会产生额外费用，以你的渠道实际计费为准</p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={onClose} className={quietClass}>取消</button>
        <button type="button" onClick={() => void handleSubmit()} disabled={!canStart} aria-busy={busy} className={primaryClass}>
          {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {busy ? "重绘中…" : "开始重绘"}
        </button>
      </div>
    </Modal>
  );
}