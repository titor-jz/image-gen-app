"use client";
import * as React from "react";
import { LayerConfirm } from "@/components/overlays/LayerConfirm";
import { paintQualityFor } from "@/lib/client/mask";
import { Modal } from "@/components/overlays/Modal";
import { ACCEPTED_REFERENCE_TYPES } from "@/lib/client/reference-input";
import { useSettingsStore, type ReferenceItem } from "@/lib/client/state";
import type { Quality } from "@/lib/core/rules";

export type ReferenceRepaintPickerProps = {
  open: boolean; references: ReferenceItem[]; onClose: () => void; onPick: (id: string) => void;
  onAddFiles: (files: File[]) => void | Promise<void>;
  onLayer?: (id: string, count: 2 | 3 | 4 | 5, quality: Quality) => void; layerTargetLabel?: string; singleReference?: ReferenceItem | null;
};

export function ReferenceRepaintPicker({ open, references, onClose, onPick, onAddFiles, onLayer, layerTargetLabel, singleReference }: ReferenceRepaintPickerProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = React.useState(false); const [picked, setPicked] = React.useState<ReferenceItem | null>(null); const [qualityChoice, setQualityChoice] = React.useState<Quality | null>(null);
  const layerCount = useSettingsStore((s) => s.bananaLayerCount); const setLayerCount = useSettingsStore((s) => s.setBananaLayerCount); const refQuality = useSettingsStore((s) => s.refQuality);
  const layerMode = Boolean(onLayer); const target = layerTargetLabel ? `香蕉模型（${layerTargetLabel}）` : "所选香蕉模型";
  const selected = picked ?? singleReference ?? null;
  const recommendedQuality = paintQualityFor(selected?.width, selected?.height); const layerQuality = qualityChoice && (recommendedQuality === "4k" || (recommendedQuality === "2k" && qualityChoice !== "4k")) ? qualityChoice : recommendedQuality;
  const qualityNote = selected ? `${refQuality === "original" ? "参考图实际尺寸" : "当前参考图"} ${selected.width}×${selected.height}，推荐 ${recommendedQuality.toUpperCase()} 档。分层清晰度最高可选推荐档，不能选更高档，可手动降档。${refQuality === "original" ? "" : "参考图清晰度不是「原图直传」，可能已被压缩。要按原图质量分层，请改选「原图直传」并重新上传。"}${Math.max(selected.width, selected.height) > 4096 ? " 原图超过 4K 档，分层最高按 4K 输出，无法一比一保留全部像素。" : ""}` : undefined;
  function close() { setPicked(null); setQualityChoice(null); onClose(); } function pick(item: ReferenceItem) { if (onLayer) setPicked(item); else onPick(item.id); }
  function cancelConfirm() { if (singleReference) close(); else { setPicked(null); setQualityChoice(null); } }
  function confirmLayer() { if (!selected || !onLayer) return; const id = selected.id; setPicked(null); setQualityChoice(null); onClose(); onLayer(id, layerCount, layerQuality); }

  async function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = "";
    if (files.length === 0 || uploading) return;
    const before = new Set(useSettingsStore.getState().references.map((item) => item.id)); setUploading(true);
    try {
      await onAddFiles(files);
      const added = useSettingsStore.getState().references.find((item) => !before.has(item.id)); if (added) pick(added);
    } finally { setUploading(false); }
  }

  return <Modal open={open} onOpenChange={(next) => { if (!next) close(); }}
    title={selected ? "确认对参考图分层？" : layerMode ? "选择参考图做分层" : "选择参考图做局部重绘"}
    description={selected ? "上传原图会保留在参考图条，分层结果会进入输出图库。" : layerMode ? "点一张已上传的参考图，再确认层数即可分层；上传原图会保留在参考图条。" : "点一张已上传的参考图，或当场上传新图。会进入同一套蒙版编辑器。"}>
    {selected && onLayer ? (
      <LayerConfirm description={`会把这张参考图交给${target}拆成同画幅的独立图层，原图仍留在参考图条。会再次调用模型并产生额外费用，以你的渠道实际计费为准。${qualityNote ? ` ${qualityNote}` : ""}`} note={`确认后会调用${target}，额外计费`} count={layerCount} onCountChange={setLayerCount} quality={layerQuality} onQualityChange={setQualityChoice} qualityMax={recommendedQuality} onCancel={cancelConfirm} onConfirm={confirmLayer} />
    ) : <>
      {references.length > 0 ? <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
        {references.map((item) => <button key={item.id} type="button" aria-label={layerMode ? `对参考图 ${item.label} 分层` : `对参考图 ${item.label} 局部重绘`} onClick={() => pick(item)} className="group flex flex-col items-center gap-1 rounded-lg border border-border p-1.5 transition-colors hover:border-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={item.previewUrl} alt={`参考图 ${item.label}`} className="h-20 w-full rounded object-cover" />
          <span className="max-w-full truncate text-xs text-muted-foreground">图{item.label} · {item.fileName}</span>
        </button>)}
      </div> : <p className="text-sm text-muted-foreground">还没有参考图，先上传一张。</p>}
      <div className="mt-4 flex justify-end">
        <button type="button" disabled={uploading} onClick={() => inputRef.current?.click()} className="inline-flex h-8 items-center rounded-md border border-border px-3 text-sm text-foreground transition-colors hover:bg-muted disabled:opacity-40">{uploading ? "正在添加…" : "上传新参考图"}</button>
        <input ref={inputRef} type="file" accept={ACCEPTED_REFERENCE_TYPES.filter((type) => type !== "image/jpg").join(",")} className="hidden" onChange={(event) => void handleFile(event)} />
      </div>
    </>}
  </Modal>;
}
