"use client";
import * as React from "react";
import { Brush, Loader2, Square, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/overlays/Modal";
import { MaskCanvasEditor, type MaskEditorMode } from "./MaskCanvasEditor";
import { drawMaskPreview, initialDimensions } from "@/components/overlays/repaint-preview";
import {
  cancelShape, clearMask, createMaskDraft, describeMaskSelection, hasMaskContent,
  isMaskDrawing, renderMaskToPngBlob, undoMask, type MaskDraft,
} from "@/lib/client/mask";
import type { ClientResult } from "@/lib/client/state";
import { useObjectUrl } from "@/lib/client/use-object-url";
import { buildRecolorPrompt, normalizeHexColor } from "@/lib/core/result-edit";
import { getErrorMessage, toApiError } from "@/lib/core/errors";
export { drawMaskPreview };

const DEFAULT_BRUSH_SIZE = 0.04;
const chipClass = "inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40";
const primaryClass = "inline-flex items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background transition-opacity disabled:cursor-not-allowed disabled:opacity-40";
const quietClass = "rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

export type HexRecolorDialogProps = {
  result: ClientResult;
  onClose: () => void;
  onSubmit: (mask: Blob, instruction: string, note: string) => Promise<void>;
};

export function HexRecolorDialog({ result, onClose, onSubmit }: HexRecolorDialogProps) {
  const [draft, setDraft] = React.useState<MaskDraft>(() => {
    const size = initialDimensions(result);
    return createMaskDraft(size.width, size.height);
  });
  const [mode, setMode] = React.useState<MaskEditorMode>("brush");
  const [brushSize, setBrushSize] = React.useState(DEFAULT_BRUSH_SIZE);
  const [hex, setHex] = React.useState("");
  const [objectName, setObjectName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const previewUrl = useObjectUrl(result.blob);
  const normalized = normalizeHexColor(hex);
  const invalid = hex.trim().length > 0 && normalized === null;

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

  async function handleSubmit() {
    if (busyRef.current || !hasMaskContent(draft) || !normalized) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const mask = await renderMaskToPngBlob(draft, 2048);
      const instruction = buildRecolorPrompt(normalized, objectName);
      await onSubmit(mask, instruction, describeMaskSelection(draft));
      onClose();
    } catch (error) {
      const apiError = toApiError(error);
      toast.error(getErrorMessage(apiError.code, apiError.details));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const canSubmit = !busy && hasMaskContent(draft) && Boolean(normalized);
  return (
    <Modal open onOpenChange={(open) => { if (!open) onClose(); }} title="指定色值换色" ariaLabel="指定色值换色"
      description="涂抹或框选要换色的对象，输入十六进制色值；保留原图，新图进入结果区。">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1" role="group" aria-label="绘制工具">
          <button type="button" aria-pressed={mode === "brush"} onClick={() => setMode("brush")} className={chipClass}><Brush className="size-3.5" aria-hidden="true" />画笔</button>
          <button type="button" aria-pressed={mode === "rect"} onClick={() => setMode("rect")} className={chipClass}><Square className="size-3.5" aria-hidden="true" />矩形</button>
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">笔刷
          <input type="range" min={1} max={20} step={1} aria-label="笔刷" value={Math.round(brushSize * 100)} onChange={(event) => setBrushSize(Number(event.target.value) / 100)} className="h-1 w-20 accent-foreground" />
          <span className="w-8 text-right tabular-nums text-foreground">{Math.round(brushSize * 100)}%</span>
        </label>
        <div className="ml-auto flex items-center gap-1">
          <button type="button" onClick={handleUndo} disabled={busy || draft.shapes.length === 0} className={chipClass}><Undo2 className="size-3.5" aria-hidden="true" />撤销</button>
          <button type="button" onClick={handleClear} disabled={busy || draft.shapes.length === 0} className={chipClass}><Trash2 className="size-3.5" aria-hidden="true" />清空</button>
        </div>
      </div>
      <MaskCanvasEditor imageUrl={previewUrl ?? ""} imageAlt={result.prompt || "原图"} mode={mode} brushSize={brushSize}
        draft={draft} disabled={busy} onDraftChange={setDraft} onNaturalSize={handleNaturalSize} />
      <p className="text-xs text-muted-foreground" aria-live="polite">{describeMaskSelection(draft)}</p>
      <div className="space-y-3">
        <div className="flex items-end gap-2">
          <label className="min-w-0 flex-1 text-sm font-medium">十六进制色值
            <input aria-label="十六进制色值" value={hex} onChange={(event) => setHex(event.target.value)} placeholder="#BB800C"
              disabled={busy} spellCheck={false} autoComplete="off" className="mt-1 w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" />
          </label>
          <input
            type="color"
            aria-label="目标色取色器"
            title={normalized ?? "点击选择颜色"}
            data-color={normalized ?? ""}
            value={normalized ?? "#BB800C"}
            onChange={(event) => setHex(event.target.value.toUpperCase())}
            disabled={busy}
            className="h-9 w-9 shrink-0 cursor-pointer rounded-md border border-border bg-background p-1 disabled:cursor-not-allowed disabled:opacity-50"
          />
        </div>
        {invalid ? <p role="alert" className="text-xs text-destructive">请输入 #RRGGBB，例如 #BB800C</p> : null}
        <label className="block text-sm font-medium">对象是什么（可选）
          <input aria-label="对象名称（可选）" value={objectName} onChange={(event) => setObjectName(event.target.value)} placeholder="例如：标题、花盆" disabled={busy} className="mt-1 w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" />
        </label>
      </div>
      {busy ? <p role="status" className="text-xs text-muted-foreground">可以在后台继续：关掉这个窗口不会中断换色，完成后结果会出现在结果区。</p> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted-foreground">会再次调用模型并产生费用</span>
        <button type="button" onClick={onClose} className={quietClass}>取消</button>
        <button type="button" onClick={() => void handleSubmit()} disabled={!canSubmit} aria-busy={busy} className={primaryClass}>
          {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {busy ? "换色中…" : "开始换色"}
        </button>
      </div>
    </Modal>
  );
}
