"use client";
import * as React from "react";
import { Modal } from "@/components/overlays/Modal";
import type { ReferenceItem } from "@/lib/client/state";
import { useSettingsStore } from "@/lib/client/state";
import { ACCEPTED_REFERENCE_TYPES } from "@/lib/client/reference-input";

export type ReferenceRepaintPickerProps = {
  open: boolean;
  references: ReferenceItem[];
  onClose: () => void;
  onPick: (id: string) => void;
  onAddFiles: (files: File[]) => void | Promise<void>;
};

export function ReferenceRepaintPicker({ open, references, onClose, onPick, onAddFiles }: ReferenceRepaintPickerProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = React.useState(false);

  async function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (files.length === 0 || uploading) return;
    const before = new Set(useSettingsStore.getState().references.map((item) => item.id));
    setUploading(true);
    try {
      await onAddFiles(files);
      const added = useSettingsStore.getState().references.find((item) => !before.has(item.id));
      if (added) onPick(added.id);
    } finally {
      setUploading(false);
    }
  }

  return (
    <Modal open={open} onOpenChange={(next) => { if (!next) onClose(); }} title="选择参考图做局部重绘"
      description="点一张已上传的参考图，或当场上传新图。会进入同一套蒙版编辑器。">
      {references.length > 0 ? (
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
          {references.map((item) => (
            <button key={item.id} type="button" aria-label={`对参考图 ${item.label} 局部重绘`}
              onClick={() => onPick(item.id)}
              className="group flex flex-col items-center gap-1 rounded-lg border border-border p-1.5 transition-colors hover:border-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={item.previewUrl} alt={`参考图 ${item.label}`} className="h-20 w-full rounded object-cover" />
              <span className="max-w-full truncate text-xs text-muted-foreground">图{item.label} · {item.fileName}</span>
            </button>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">还没有参考图，先上传一张。</p>
      )}
      <div className="mt-4 flex justify-end">
        <button type="button" disabled={uploading} onClick={() => inputRef.current?.click()}
          className="inline-flex h-8 items-center rounded-md border border-border px-3 text-sm text-foreground transition-colors hover:bg-muted disabled:opacity-40">
          {uploading ? "正在添加…" : "上传新参考图"}
        </button>
        <input ref={inputRef} type="file" accept={ACCEPTED_REFERENCE_TYPES.filter((type) => type !== "image/jpg").join(",")} className="hidden"
          onChange={(event) => void handleFile(event)} />
      </div>
    </Modal>
  );
}
