"use client";

import * as React from "react";
import { ColorField } from "@/components/controls/ColorField";
import { BANANA_FEATURES, BRAND_FONT_PRESETS, type BananaTier } from "@/lib/core/rules";
import { cn } from "@/lib/utils";

const HEX_PATTERN = /^#[0-9a-f]{6}$/i;
const BASIC_CHIP_TITLE = "仅 Nano Banana 3 支持";
const FULL_TIER_COPY = "Nano Banana 3 · 新能力层（透明 / 4K 重绘 / SVG 图层 / 局部重绘）";
const BASIC_TIER_COPY = "基础生图层 · 透明、4K 重绘、SVG 图层、局部重绘仅 Nano Banana 3 支持";

export type BananaOptionsProps = {
  tier: BananaTier;
  transparent: boolean;
  onTransparentChange: (v: boolean) => void;
  svgLayer: boolean;
  onSvgLayerChange: (v: boolean) => void;
  layers?: boolean;
  onLayersChange?: (v: boolean) => void;
  layerCount?: 2 | 3 | 4 | 5;
  onLayerCountChange?: (v: 2 | 3 | 4 | 5) => void;
  brandColor: string;
  onBrandColorChange: (v: string) => void;
  brandFont: string;
  onBrandFontChange: (v: string) => void;
  modelsLoading: boolean;
  hasBananaModels: boolean;
};

function BananaOptionsImpl({
  tier, transparent, onTransparentChange, svgLayer, onSvgLayerChange,
  layers = false, onLayersChange, layerCount = 5, onLayerCountChange,
  brandColor, onBrandColorChange, brandFont, onBrandFontChange,
  modelsLoading, hasBananaModels,
}: BananaOptionsProps): React.ReactElement {
  if (!hasBananaModels && !modelsLoading) {
    return (
      <p className="text-xs text-destructive">
        当前节点的模型列表里没有 Gemini 图像模型：先去{" "}
        <a className="underline" href="/banana-probe">能力探测</a>{" "}
        看节点有没有开这些模型，或在设置里补模型 id。
      </p>
    );
  }

  const full = tier === "full";
  const invalidBrandColor = brandColor.trim() !== "" && !HEX_PATTERN.test(brandColor.trim());

  function toggleTransparent() {
    const next = !transparent;
    onTransparentChange(next);
    if (next) { onSvgLayerChange(false); onLayersChange?.(false); }
  }

  function toggleSvgLayer() {
    const next = !svgLayer;
    onSvgLayerChange(next);
    if (next) { onTransparentChange(false); onLayersChange?.(false); }
  }

  function toggleLayers() {
    const next = !layers;
    onLayersChange?.(next);
    if (next) { onTransparentChange(false); onSvgLayerChange(false); }
  }

  function changeLayerCount(raw: string) {
    const next = Number(raw);
    if (next === 2 || next === 3 || next === 4 || next === 5) onLayerCountChange?.(next);
  }

  return (
    <div className="space-y-1.5" data-slot="banana-options">
      <p className="text-[11px] text-muted-foreground"><span aria-hidden="true">🍌 </span>{full ? FULL_TIER_COPY : BASIC_TIER_COPY}</p>
      <div className="flex flex-wrap gap-1.5">
        {BANANA_FEATURES.map((feature) => (
          <span
            key={feature.id}
            title={full ? feature.hint : BASIC_CHIP_TITLE}
            className={cn(
              "rounded-full border px-2 py-[1px] text-[11px]",
              full
                ? "border-[color:var(--inst-accent)] text-[color:var(--inst-accent)]"
                : "border-border/70 text-muted-foreground/60",
            )}
          >
            {feature.label}
          </span>
        ))}
      </div>
      {full ? (
        <>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              role="switch"
              aria-checked={transparent}
              title="透明背景：下发 imageConfig.background=TRANSPARENT，输出带 alpha 的 PNG。实测 4K 透明约 50s，比不透明慢"
              onClick={toggleTransparent}
              className={cn(
                "rounded-full border px-2.5 py-[1px] text-[11px] transition-colors",
                transparent
                  ? "border-[color:var(--inst-accent)] text-[color:var(--inst-accent)]"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              透明背景 {transparent ? "开" : "关"}
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={svgLayer}
              title="SVG 图层：下发原生 imageConfig.task=SVG_LAYERING，一次返回可编辑 SVG + PNG 预览（实测 50~66s、SVG 6~12MB）。与透明背景互斥"
              onClick={toggleSvgLayer}
              className={cn(
                "rounded-full border px-2.5 py-[1px] text-[11px] transition-colors",
                svgLayer
                  ? "border-[color:var(--inst-accent)] text-[color:var(--inst-accent)]"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              SVG 图层 {svgLayer ? "开" : "关"}
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={layers}
              title="生成时分层：生成成功后把原图交给 Nano Banana 3，拆成 2–5 张同画幅图层。会再调用一次模型并额外计费"
              onClick={toggleLayers}
              className={cn(
                "rounded-full border px-2.5 py-[1px] text-[11px] transition-colors",
                layers
                  ? "border-[color:var(--inst-accent)] text-[color:var(--inst-accent)]"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              生成时分层 {layers ? "开" : "关"}
            </button>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              层数
              <select aria-label="分层数量" value={layerCount} disabled={!layers} onChange={(event) => changeLayerCount(event.target.value)}
                className="h-6 rounded border border-border bg-background px-1 text-[11px] text-foreground disabled:opacity-40">
                <option value={2}>2 层</option>
                <option value={3}>3 层</option>
                <option value={4}>4 层</option>
                <option value={5}>5 层</option>
              </select>
            </label>
          </div>
          {layers ? <p className="text-[10px] text-muted-foreground">生成后会再调用一次 Nano Banana 3，额外计费</p> : null}
          <div className="space-y-1.5" data-slot="banana-brand">
            <ColorField label="主色" value={brandColor} onChange={onBrandColorChange} allowEmpty />
            {invalidBrandColor ? (
              <span className="text-[10px] text-destructive">色值需 #RRGGBB，否则不会下发</span>
            ) : null}
            <label className="flex flex-col gap-1 text-xs font-medium leading-none text-foreground">
              <span>字体</span>
              <input
                type="text"
                value={brandFont}
                onChange={(event) => onBrandFontChange(event.target.value)}
                placeholder="Noto Sans SC"
                list="banana-brand-fonts"
                title="品牌字体名：模型重排图中文字时会按这个名字指定字体"
                autoComplete="off"
                spellCheck={false}
                className="h-8 min-w-0 rounded-md border border-input bg-transparent px-2.5 py-1 text-sm font-normal text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
            <datalist id="banana-brand-fonts">
              {BRAND_FONT_PRESETS.map((font) => (
                <option key={font} value={font} />
              ))}
            </datalist>
          </div>
        </>
      ) : null}
    </div>
  );
}

export const BananaOptions = React.memo(BananaOptionsImpl);
