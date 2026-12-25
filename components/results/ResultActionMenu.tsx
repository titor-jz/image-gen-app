"use client";

import { useRef, useState } from "react";
import { Crop, Download, Ellipsis, FolderDown, Layers, Maximize2, Palette, Receipt, X, type LucideIcon } from "lucide-react";
import { Modal } from "@/components/overlays/Modal";
import { useSettingsStore } from "@/lib/client/state";
import { bananaEditTargetKey, bananaEditTargetLabel, type BananaEditTarget } from "@/lib/core/banana-edit-target";
import type { ResultEditGate } from "@/lib/core/result-edit";

export type ResultGroupAction = { label: string; run: () => void };

export type ResultActionMenuProps = {
  appMode: boolean;
  gate: ResultEditGate;
  onDownload: () => void;
  onSaveToGallery?: () => void;
  onShowLog?: () => void;
  onUpscale?: (target?: BananaEditTarget) => void | Promise<void>;
  onRepaint?: (target?: BananaEditTarget) => void;
  onRecolor?: (target?: BananaEditTarget) => void;
  onLayer?: (count: 2 | 3 | 4 | 5, target?: BananaEditTarget) => void | Promise<void>;
  onRemove?: () => void | Promise<void>;
  bananaTargets?: BananaEditTarget[];
  /** 层组卡片：隐藏单图编辑入口，主操作改为整组下载或保存。 */
  groupAction?: ResultGroupAction;
  className?: string;
};

type Confirm = "upscale" | "layer" | "remove" | null;
const TRIGGER = "absolute right-2 top-2 z-20 inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/55 text-white shadow-sm ring-1 ring-white/20 backdrop-blur-sm transition-colors hover:bg-black/75 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const ROW = "flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left text-sm text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50";
const QUIET = "rounded-md px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";
const PRIMARY = "rounded-md bg-foreground px-3 py-2 text-sm font-medium text-background transition-opacity disabled:opacity-40";

function TargetPicker({ targets, value, onChange, disabled }: {
  targets: BananaEditTarget[];
  value: string;
  onChange: (key: string) => void;
  disabled: boolean;
}) {
  if (targets.length === 0) return null;
  return (
    <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <span className="shrink-0">使用模型</span>
      <select
        aria-label="用于编辑的香蕉模型"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground disabled:opacity-40"
      >
        {targets.map((target) => {
          const key = bananaEditTargetKey(target);
          return <option key={key} value={key}>{bananaEditTargetLabel(target)}</option>;
        })}
      </select>
    </label>
  );
}

function ActionRow({ icon: Icon, label, hint, onClick, danger = false }: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button type="button" className={ROW + (danger ? " text-destructive hover:bg-destructive/10" : "")} onClick={onClick}>
      <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0">
        <span className="block font-medium">{label}</span>
        {hint ? <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{hint}</span> : null}
      </span>
    </button>
  );
}

export function ResultActionMenu({
  appMode, gate, onDownload, onSaveToGallery, onShowLog, onUpscale, onRepaint, onRecolor, onLayer, onRemove, groupAction, className, bananaTargets,
}: ResultActionMenuProps) {
  const defaultLayerCount = useSettingsStore((s) => s.bananaLayerCount);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [layerCount, setLayerCount] = useState<2 | 3 | 4 | 5>(defaultLayerCount);
  const [targetKey, setTargetKey] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const targets = bananaTargets ?? [];
  const selectedTarget = targets.find((target) => bananaEditTargetKey(target) === targetKey) ?? targets[0];
  const selectedKey = selectedTarget ? bananaEditTargetKey(selectedTarget) : "";
  const targetName = selectedTarget ? bananaEditTargetLabel(selectedTarget) : ""; const layerModel = `所选香蕉模型${selectedTarget ? `（${targetName}）` : ""}`; const upscaleModel = selectedTarget ? `香蕉模型（${targetName}）` : "所选香蕉模型";

  function changeOpen(next: boolean) {
    if (!next && busyRef.current) return;
    setOpen(next);
    if (!next) setConfirm(null);
  }

  async function run(action: () => void | Promise<void>): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
      setConfirm(null);
      setOpen(false);
    } catch {
      /* 调用方负责显示错误；保留面板以便重试。 */
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        aria-label="图片操作"
        aria-haspopup="dialog"
        aria-expanded={open}
        className={TRIGGER + " " + (className ?? "")}
        onClick={(event) => { event.stopPropagation(); setOpen(true); }}
      >
        <Ellipsis aria-hidden="true" className="h-4 w-4" />
      </button>
      <Modal
        open={open}
        onOpenChange={changeOpen}
        title={confirm === "upscale" ? "确认 4K 重绘？" : confirm === "layer" ? "确认对这张图分层？" : confirm === "remove" ? "移除这张图片？" : "图片操作"}
      >
        <div onClick={(event) => event.stopPropagation()}>
        {confirm === "upscale" ? (
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-muted-foreground">
              {`会再次调用${upscaleModel}并产生额外费用，以你的渠道实际计费为准。4K 重绘会重新生成一张图，无法撤销。`}
            </p>
            <TargetPicker targets={targets} value={selectedKey} onChange={setTargetKey} disabled={busy} />
            <div className="flex justify-end gap-2">
              <button type="button" autoFocus disabled={busy} className={QUIET} onClick={() => setConfirm(null)}>取消</button>
              <button type="button" disabled={busy} className={PRIMARY} onClick={() => void run(() => selectedTarget ? onUpscale!(selectedTarget) : onUpscale!())}>确认 4K 重绘</button>
            </div>
          </div>
        ) : confirm === "layer" ? (
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-muted-foreground">
              {`会把这张图交给${layerModel}拆成同画幅的独立图层，原图会保留。会再次调用模型并产生额外费用，以你的渠道实际计费为准。`}
            </p>
            <TargetPicker targets={targets} value={selectedKey} onChange={setTargetKey} disabled={busy} />
            <label className="flex items-center gap-2 text-sm">
              层数
              <select
                aria-label="分层数量"
                value={layerCount}
                disabled={busy}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  if (next === 2 || next === 3 || next === 4 || next === 5) setLayerCount(next);
                }}
                className="h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-40"
              >
                <option value={2}>2 层</option>
                <option value={3}>3 层</option>
                <option value={4}>4 层</option>
                <option value={5}>5 层</option>
              </select>
            </label>
            <p className="text-xs leading-relaxed text-muted-foreground">{`确认后会调用${layerModel}，额外计费`}</p>
            <div className="flex justify-end gap-2">
              <button type="button" autoFocus disabled={busy} className={QUIET} onClick={() => setConfirm(null)}>取消</button>
              <button type="button" disabled={busy} className={PRIMARY} onClick={() => void run(() => selectedTarget ? onLayer!(layerCount, selectedTarget) : onLayer!(layerCount))}>确认分层</button>
            </div>
          </div>
        ) : confirm === "remove" ? (
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-muted-foreground">会从输出图库中移除这张图，历史中仍保留记录。</p>
            <div className="flex justify-end gap-2">
              <button type="button" autoFocus disabled={busy} className={QUIET} onClick={() => setConfirm(null)}>取消</button>
              <button type="button" disabled={busy} className="rounded-md bg-destructive px-3 py-2 text-sm font-medium text-white disabled:opacity-40" onClick={() => void run(onRemove!)}>确认移除</button>
            </div>
          </div>
        ) : (
          <div className="-mx-2 flex flex-col gap-0.5">
            {!groupAction && gate === "ready" && (onRepaint || onRecolor || onLayer || onUpscale) ? <p role="note" className="px-3 pb-2 text-xs leading-relaxed text-muted-foreground">以下图片编辑会调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准；下载和移除图片不收费。</p> : null}
            {!groupAction && gate === "ready" && targets.length > 0 && (onRepaint || onRecolor || onLayer || onUpscale) ? (
              <div className="px-3 pb-2">
                <TargetPicker targets={targets} value={selectedKey} onChange={setTargetKey} disabled={busy} />
              </div>
            ) : null}
            {!groupAction && gate === "ready" && onRepaint ? (
              <ActionRow icon={Crop} label="局部重绘…" hint="涂抹要改的区域 · 调用香蕉模型，额外计费" onClick={() => void run(() => selectedTarget ? onRepaint(selectedTarget) : onRepaint())} />
            ) : null}
            {!groupAction && gate === "ready" && onRecolor ? (
              <ActionRow icon={Palette} label="指定色值换色…" hint="涂抹对象 · 输入 HEX 色值 · 额外计费" onClick={() => void run(() => selectedTarget ? onRecolor(selectedTarget) : onRecolor())} />
            ) : null}
            {!groupAction && gate === "ready" && onLayer ? (
              <ActionRow icon={Layers} label="对这张图分层…" hint="拆成 2–5 张同画幅图层 · 额外计费" onClick={() => { setLayerCount(defaultLayerCount); setConfirm("layer"); }} />
            ) : null}
            {!groupAction && gate === "ready" && onUpscale ? (
              <ActionRow icon={Maximize2} label="4K 重绘" hint="重新生成 · 调用香蕉模型，额外计费" onClick={() => setConfirm("upscale")} />
            ) : null}
            {!groupAction && gate === "needs-banana-target" && (onRepaint || onUpscale || onRecolor || onLayer) ? (
              <p className="px-3 py-2 text-xs leading-relaxed text-muted-foreground">需要配置可用的香蕉模型节点与 Key</p>
            ) : null}
            {groupAction ? (
              <ActionRow icon={appMode ? FolderDown : Download} label={groupAction.label} onClick={() => void run(groupAction.run)} />
            ) : appMode && onSaveToGallery ? (
              <ActionRow icon={FolderDown} label="保存到相册" onClick={() => void run(onSaveToGallery)} />
            ) : !appMode ? (
              <ActionRow icon={Download} label="下载" onClick={() => void run(onDownload)} />
            ) : null}
            {onShowLog ? <ActionRow icon={Receipt} label="查看日志" onClick={() => void run(onShowLog)} /> : null}
            {onRemove ? (
              <div className="my-1 border-t border-border" />
            ) : null}
            {onRemove ? <ActionRow icon={X} label="移除图片" onClick={() => setConfirm("remove")} danger /> : null}
          </div>
        )}
        </div>
      </Modal>
    </>
  );
}
