"use client";

import * as React from "react";
import { Download } from "lucide-react";
import { MAX_SVG_LAYERS, type SvgDocument, type SvgLayer } from "@/lib/client/svg";

export type SvgLayerPanelProps = {
  doc: SvgDocument;
  hidden: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onShowAll: () => void;
  onDownloadLayer: (layer: SvgLayer) => void;
};

export function SvgLayerPanel({
  doc,
  hidden,
  onToggle,
  onShowAll,
  onDownloadLayer,
}: SvgLayerPanelProps): React.ReactElement {
  const allVisible = hidden.size === 0;
  const tooMany = doc.layers.length > MAX_SVG_LAYERS;

  return (
    <aside
      id="svg-layer-panel"
      aria-label="SVG 图层"
      className="flex max-h-64 w-full shrink-0 flex-col border-t border-white/10 bg-black/70 sm:max-h-none sm:w-72 sm:border-l sm:border-t-0"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-white/70">图层</h3>
        <button
          type="button"
          onClick={onShowAll}
          disabled={allVisible}
          className="rounded-md px-2 py-1 text-xs text-white/80 transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
        >
          全部显示
        </button>
      </div>
      {tooMany ? (
        <p role="alert" className="px-3 pb-2 text-xs text-red-300">
          SVG 图层超过 {MAX_SVG_LAYERS} 层，无法全部列出
        </p>
      ) : null}
      <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {doc.layers.map((layer) => {
          const visible = !hidden.has(layer.id);
          return (
            <li key={layer.id} className="flex items-center gap-1 rounded-md px-1 hover:bg-white/5">
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1.5 text-xs text-white/85">
                <input
                  type="checkbox"
                  checked={visible}
                  onChange={() => onToggle(layer.id)}
                  aria-label={"显示图层 " + layer.label}
                  className="h-4 w-4 shrink-0 accent-blue-500"
                />
                <span className="truncate">{layer.label}</span>
              </label>
              <button
                type="button"
                onClick={() => onDownloadLayer(layer)}
                aria-label={"下载图层 " + layer.label}
                title="下载该层"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-white/60 hover:bg-white/10 hover:text-white"
              >
                <Download aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
