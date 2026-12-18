"use client";

import { useEffect } from "react";

/**
 * Reference-counted document body scroll lock shared by all modal surfaces.
 * The first lock remembers the previous inline overflow value; only the last
 * release restores it. A release handle is idempotent.
 */
let lockCount = 0;
let originalOverflow = "";

export function lockBodyScroll(): () => void {
  if (typeof document === "undefined") return () => {};

  if (lockCount === 0) {
    originalOverflow = document.body.style.overflow;
  }
  lockCount += 1;
  document.body.style.overflow = "hidden";

  let released = false;
  return () => {
    if (released) return;
    released = true;
    lockCount = Math.max(0, lockCount - 1);
    if (lockCount === 0) {
      document.body.style.overflow = originalOverflow;
      originalOverflow = "";
    }
  };
}

export function useBodyScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return lockBodyScroll();
  }, [active]);
}
