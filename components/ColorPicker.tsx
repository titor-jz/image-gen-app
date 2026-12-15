"use client";

/**
 * 品牌色选择器：饱和度/明度面板 + 色相条 + 色号显示。
 * 原生 `<input type="color">` 的取色面板不可控（各浏览器 UI 不一致、移动端体验差），
 * 这里用两个渐变面 + 指针拖拽自己画，颜色始终以 #RRGGBB 字符串对外。
 */

import { useCallback, useEffect, useRef, useState } from "react";

interface Props {
  /** 当前色号（#RRGGBB）；非法或空时用 fallback 显示 */
  value: string;
  onChange: (hex: string) => void;
  onClose?: () => void;
}

const FALLBACK = "#BB800C";

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const to = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`.toUpperCase();
}

function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const c = v * s;
  const hp = (h % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = v - c;
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

export function ColorPicker({ value, onChange, onClose }: Props) {
  const initialRgb = hexToRgb(value) ?? hexToRgb(FALLBACK)!;
  // 只存色相：灰阶（s=0）没有色相信息，靠它记住最后一次有色时的色相
  const [hue, setHue] = useState(() => rgbToHsv(...initialRgb).h);
  const [dragging, setDragging] = useState<"sv" | "hue" | null>(null);
  const svRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);

  // 颜色以外部 value 为准：手填/点色块改色都会立刻反映到面板上
  const rgb = hexToRgb(value);
  const derived = rgb ? rgbToHsv(...rgb) : null;
  const hsv = {
    h: derived && derived.s > 0 ? derived.h : hue,
    s: derived ? derived.s : 1,
    v: derived ? derived.v : 1,
  };

  const updateFromSv = useCallback(
    (clientX: number, clientY: number) => {
      const el = svRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const s = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const v = 1 - Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
      const [r, g, b] = hsvToRgb(hsv.h, s, v);
      onChange(rgbToHex(r, g, b));
    },
    [hsv.h, onChange]
  );

  const updateHue = useCallback(
    (clientX: number) => {
      const el = hueRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0) return;
      const h = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * 360;
      setHue(h);
      const [r, g, b] = hsvToRgb(h, hsv.s, hsv.v);
      onChange(rgbToHex(r, g, b));
    },
    [hsv.s, hsv.v, onChange]
  );

  // 拖出面板继续跟手
  useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => {
      if (dragging === "sv") updateFromSv(e.clientX, e.clientY);
      else updateHue(e.clientX);
    };
    const up = () => setDragging(null);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, [dragging, updateFromSv, updateHue]);

  const hex = value && hexToRgb(value) ? value.toUpperCase() : rgbToHex(...hsvToRgb(hsv.h, hsv.s, hsv.v));

  return (
    <div className="flex items-start gap-2.5 rounded-md border border-border bg-popover p-2 shadow-md">
      <div className="space-y-1.5">
        <div
          ref={svRef}
          role="slider"
          aria-label="饱和度与明度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(hsv.s * 100)}
          aria-valuetext={hex}
          tabIndex={0}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setDragging("sv");
            updateFromSv(e.clientX, e.clientY);
          }}
          className="relative h-[104px] w-[148px] cursor-crosshair touch-none rounded border border-black/20 select-none"
          style={{
            backgroundColor: `hsl(${hsv.h} 100% 50%)`,
            backgroundImage:
              "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)",
          }}
        >
          <span
            className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.45)]"
            style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }}
          />
        </div>

        <div
          ref={hueRef}
          role="slider"
          aria-label="色相"
          aria-valuemin={0}
          aria-valuemax={360}
          aria-valuenow={Math.round(hsv.h)}
          tabIndex={0}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setDragging("hue");
            updateHue(e.clientX);
          }}
          className="relative h-3 w-[148px] cursor-pointer touch-none rounded-full border border-black/20 select-none"
          style={{
            backgroundImage:
              "linear-gradient(to right, #ff0000, #ffff00, #00ff00, #00ffff, #0000ff, #ff00ff, #ff0000)",
          }}
        >
          <span
            className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.45)]"
            style={{ left: `${(hsv.h / 360) * 100}%` }}
          />
        </div>
      </div>

      <div className="flex flex-col items-center gap-1.5">
        <span
          className="h-8 w-8 rounded border border-black/20"
          style={{ backgroundColor: hex }}
          title={hex}
        />
        <code className="font-mono text-[11px] tracking-tight text-foreground">{hex}</code>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="text-[11px] text-muted-foreground transition-colors hover:text-foreground"
          >
            收起
          </button>
        )}
      </div>
    </div>
  );
}
