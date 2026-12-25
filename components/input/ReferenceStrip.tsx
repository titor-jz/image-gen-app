"use client";

import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { Image as ImageIcon, X } from "lucide-react";
import { SelectChip, type SelectOption } from "@/components/controls/SelectChip";
import type { ReferenceItem } from "@/lib/client/state";
import { ACCEPTED_REFERENCE_TYPES, MAX_REFERENCES, type RefQuality } from "@/lib/client/reference-input";

export type ReferenceStripProps = {
  references: ReferenceItem[];
  primaryId: string | null;
  refQuality: RefQuality;
  onRefQualityChange: (q: RefQuality) => void;
  onAddFiles: (files: File[]) => void | Promise<void>;
  onRemove: (id: string) => void;
  onSetPrimary: (id: string | null) => void;
  onRepaintReference?: () => void;
  onLayerReference?: () => void;
  disabled?: boolean;
  error?: string | null;
};

const QUALITY_OPTIONS: SelectOption<RefQuality>[] = [
  { value: "auto", label: "自动压缩" },
  { value: "hd", label: "高清压缩" },
  { value: "original", label: "原图直传" },
];
const ACCEPT_ATTRIBUTE = ACCEPTED_REFERENCE_TYPES.filter((type) => type !== "image/jpg").join(",");

const THUMB_BASE = "block h-14 w-11 overflow-hidden rounded-[2px] border";
const THUMB_PRIMARY = "border-[color:var(--inst-accent)] ring-2 ring-[color:var(--inst-accent)] ring-offset-1 ring-offset-background";
const THUMB_IDLE = "border-border hover:border-foreground";
const REF_ACTION = "h-8 rounded-md border border-border px-2.5 text-xs text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-40";

export function ReferenceStrip({
  references,
  primaryId,
  refQuality,
  onRefQualityChange,
  onAddFiles,
  onRemove,
  onSetPrimary,
  onRepaintReference, onLayerReference,
  disabled = false,
  error,
}: ReferenceStripProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const canPickPrimary = references.length >= 2;
  const isFull = references.length >= MAX_REFERENCES;
  const hasPrimary = primaryId !== null && references.some((item) => item.id === primaryId);

  function handleFileInput(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (!disabled && files.length > 0) void onAddFiles(files);
  }

  function handleDragOver(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault();
    if (!disabled) setIsDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault();
    setIsDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault();
    setIsDragging(false);
    if (disabled) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) void onAddFiles(files);
  }

  return (
    <div className="mt-3 border-t border-dashed border-border/70 pt-3">
      <div className="flex flex-wrap items-center gap-2.5">
        {references.map((item) => {
          const isPrimary = item.id === primaryId;
          const thumbClass = `${THUMB_BASE} ${isPrimary ? THUMB_PRIMARY : THUMB_IDLE}`;
          const thumbnail = (
            <>
              <img
                src={item.previewUrl}
                alt={item.fileName}
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover"
              />
              {isPrimary && (
                <span className="pointer-events-none absolute top-0 left-0 rounded-br-[2px] bg-[color:var(--inst-accent)] px-1 text-[10px] leading-4 text-white">
                  改
                </span>
              )}
              <span className="pointer-events-none absolute bottom-0 left-0 rounded-tr-[2px] bg-black/60 px-1 text-[10px] leading-4 tabular-nums text-white/90">
                图{item.label}
              </span>
            </>
          );
          return (
            <div key={item.id} className="flex flex-col items-center gap-1">
              <div className="relative">
                {canPickPrimary ? (
                  <button
                    type="button"
                    className={`${thumbClass} relative focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50`}
                    aria-pressed={isPrimary}
                    aria-label={isPrimary ? `取消修改主体 图${item.label}` : `设为修改主体 图${item.label}`}
                    title={isPrimary
                      ? "点一下取消「这次只改这张」"
                      : "点一下设为本轮要修改的那张，其余参考图只作参考"}
                    onClick={() => onSetPrimary(isPrimary ? null : item.id)}
                    disabled={disabled}
                  >
                    {thumbnail}
                  </button>
                ) : (
                  <div className={`${thumbClass} relative`}>{thumbnail}</div>
                )}
                <button
                  type="button"
                  className="absolute -top-2 -right-2 flex h-6 w-6 items-center justify-center rounded-full bg-destructive text-white shadow-md ring-2 ring-background transition-colors hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 sm:-top-1.5 sm:-right-1.5"
                  onClick={() => onRemove(item.id)}
                  aria-label={`删除 ${item.fileName}`}
                  disabled={disabled}
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
              <span className="max-w-14 truncate text-xs text-muted-foreground" title={item.fileName}>
                {item.fileName}
              </span>
            </div>
          );
        })}

        {!isFull && (
          <>
            <button
              type="button"
              onDrop={handleDrop}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              data-dragging={isDragging ? "true" : undefined}
              className={`flex h-14 w-11 shrink-0 items-center justify-center rounded-[2px] border border-dashed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 ${
                isDragging ? "border-primary bg-primary/10" : "border-border hover:border-foreground"
              }`}
              onClick={() => inputRef.current?.click()}
              aria-label="添加参考图"
              disabled={disabled}
            >
              <ImageIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </button>
            <input
              ref={inputRef}
              type="file"
              accept={ACCEPT_ATTRIBUTE}
              multiple
              className="hidden"
              onChange={handleFileInput}
              disabled={disabled}
            />
          </>
        )}

        {onRepaintReference && references.length > 0 ? <button type="button" aria-label="局部重绘参考图" onClick={onRepaintReference} disabled={disabled} className={REF_ACTION}>局部重绘…</button> : null}
        {onLayerReference && references.length > 0 ? <button type="button" aria-label="参考图分层" onClick={onLayerReference} disabled={disabled} className={REF_ACTION}>分层…</button> : null}

        <SelectChip
          label="参考图清晰度"
          value={refQuality}
          onChange={onRefQualityChange}
          options={QUALITY_OPTIONS}
          disabled={disabled}
        />

        {canPickPrimary && (
          <span className="text-xs text-muted-foreground">
            {hasPrimary ? "已指定「改这张」，其余图只作参考" : "点缩略图可指定「这次只改这张」"}
          </span>
        )}

        <span className="inst-label ml-auto">
          {references.length > 0 ? `${references.length} / ${MAX_REFERENCES} 张参考` : "拖入或 ⌘V 粘贴"}
        </span>
      </div>
      {error ? <p role="alert" className="mt-1 text-xs text-destructive">{error}</p> : null}
    </div>
  );
}