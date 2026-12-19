"use client";

import { useCallback, useEffect, type RefObject } from "react";

const DEFAULT_MAX_HEIGHT = 240;

/**
 * 让 textarea 随内容增高，到 maxHeight 后改为内部滚动。
 * 只调整样式，不修改受控 value。
 */
export function useAutoGrowTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  maxHeight: number = DEFAULT_MAX_HEIGHT,
): void {
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;

    el.style.height = "auto";
    const contentHeight = el.scrollHeight;
    el.style.height = `${Math.min(contentHeight, maxHeight)}px`;
    el.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
  }, [ref, maxHeight]);

  // Every value change needs a measurement, but the observers stay mounted.
  useEffect(() => {
    // Defer the layout read to the next frame so a keystroke only schedules it.
    if (typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(measure);
      return () => cancelAnimationFrame(frame);
    }
    measure();
    return undefined;
  }, [measure, value]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const handleResize = () => measure();
    window.addEventListener("resize", handleResize);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(handleResize);
      observer.observe(el);
      if (el.parentElement) observer.observe(el.parentElement);
    }

    return () => {
      window.removeEventListener("resize", handleResize);
      observer?.disconnect();
    };
  }, [measure, ref]);
}
