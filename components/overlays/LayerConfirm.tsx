"use client";

import type { ReactNode } from "react"; import type { Quality } from "@/lib/core/rules";

export type LayerConfirmProps = { description: string; note: string; count: 2 | 3 | 4 | 5; onCountChange: (count: 2 | 3 | 4 | 5) => void;
  onCancel: () => void; onConfirm: () => void; disabled?: boolean; children?: ReactNode; quality?: string; onQualityChange?: (quality: Quality) => void; qualityMax?: Quality;
};
const QUIET = "rounded-md px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";
const PRIMARY = "rounded-md bg-foreground px-3 py-2 text-sm font-medium text-background transition-opacity disabled:opacity-40";

// 仅 3 层 1K 实测约 105 秒（35 秒/层）；2K/4K 未实测，用相对负载系数 1.6/2.5 做粗略估算。
function layerEta(count: 2 | 3 | 4 | 5, quality?: string): string {
  const q = quality === "2k" || quality === "4k" ? quality : "1k"; if (count === 3 && q === "1k") return "预计耗时：约 2 分钟（3 层 1K 实测约 105 秒，以上游实际为准）。";
  const seconds = 35 * count * (q === "4k" ? 2.5 : q === "2k" ? 1.6 : 1), low = Math.ceil(seconds * 0.8 / 60), high = Math.ceil(seconds * 1.25 / 60);
  return `预计耗时：约 ${low}–${high} 分钟（${count} 层 ${q.toUpperCase()}；仅 3 层 1K 实测约 105 秒，其他组合未实测，按层数和档位粗略估算，可能更久，以上游实际为准）。`;
}

export function LayerConfirm({ description, note, count, onCountChange, onCancel, onConfirm, disabled = false, children, quality, onQualityChange, qualityMax = "4k" }: LayerConfirmProps) {
  const eta = layerEta(count, quality);
  return <div className="space-y-4"><p className="text-sm leading-relaxed text-muted-foreground">{description}</p>{children}
    {quality && onQualityChange ? <label className="flex items-center gap-2 text-sm">分层清晰度<select aria-label="分层清晰度" value={quality} disabled={disabled} onChange={(event) => { const next = event.target.value; if (next === "1k" || next === "2k" || next === "4k") onQualityChange(next); }} className="h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-40">
      <option value="4k" disabled={qualityMax !== "4k"}>4K</option><option value="2k" disabled={qualityMax === "1k"}>2K</option><option value="1k">1K</option></select></label> : null}
    <label className="flex items-center gap-2 text-sm">层数<select aria-label="分层数量" value={count} disabled={disabled} onChange={(event) => { const next = Number(event.target.value); if (next === 2 || next === 3 || next === 4 || next === 5) onCountChange(next); }} className="h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-40">
      <option value={2}>2 层</option><option value={3}>3 层</option><option value={4}>4 层</option><option value={5}>5 层</option></select></label>
    <p className="text-xs leading-relaxed text-muted-foreground">{eta}</p><p className="text-xs leading-relaxed text-muted-foreground">{note}</p>
    <div className="flex justify-end gap-2">
      <button type="button" autoFocus disabled={disabled} className={QUIET} onClick={onCancel}>取消</button><button type="button" disabled={disabled} className={PRIMARY} onClick={onConfirm}>确认分层</button>
    </div>
  </div>;
}
