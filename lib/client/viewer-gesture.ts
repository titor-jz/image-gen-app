export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 4;
export const ZOOM_STEP = 0.25;
export const SWIPE_X = 60;
export const DISMISS_Y = 90;

export type SingleFingerDirection = "close" | "next" | "prev";

export function clampZoom(zoom: number): number {
  if (Number.isNaN(zoom)) return 1;
  const rounded = Math.round(zoom / ZOOM_STEP) * ZOOM_STEP;
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, rounded));
  return Math.round(clamped * 100) / 100;
}

export function nextZoomForPinch(startZoom: number, startDist: number, dist: number): number {
  if (startDist <= 0 || !Number.isFinite(startDist)) return clampZoom(startZoom);
  return clampZoom(startZoom * (dist / startDist));
}

export function singleFingerAction(dx: number, dy: number, zoom: number): SingleFingerDirection | null {
  if (zoom > 1) return null;
  if (dy > 0 && Math.abs(dy) >= Math.abs(dx)) return dy > DISMISS_Y ? "close" : null;
  if (dx < -SWIPE_X) return "next";
  if (dx > SWIPE_X) return "prev";
  return null;
}
