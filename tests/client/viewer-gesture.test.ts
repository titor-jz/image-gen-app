// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  DISMISS_Y,
  SWIPE_X,
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STEP,
  clampZoom,
  nextZoomForPinch,
  singleFingerAction,
} from "@/lib/client/viewer-gesture";

describe("viewer-gesture constants", () => {
  it("uses the documented gesture and zoom thresholds", () => {
    expect(ZOOM_MIN).toBe(0.25);
    expect(ZOOM_MAX).toBe(4);
    expect(ZOOM_STEP).toBe(0.25);
    expect(SWIPE_X).toBe(60);
    expect(DISMISS_Y).toBe(90);
  });
});

describe("clampZoom", () => {
  it("rounds to the nearest quarter and clamps to [0.25, 4]", () => {
    expect(clampZoom(0.1)).toBe(0.25);
    expect(clampZoom(-5)).toBe(0.25);
    expect(clampZoom(0.38)).toBe(0.5);
    expect(clampZoom(1.1)).toBe(1);
    expect(clampZoom(1.13)).toBe(1.25);
    expect(clampZoom(1.37)).toBe(1.25);
    expect(clampZoom(1.38)).toBe(1.5);
    expect(clampZoom(4.1)).toBe(4);
    expect(clampZoom(99)).toBe(4);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(4);
  });

  it("treats NaN as the initial 1x zoom", () => {
    expect(clampZoom(Number.NaN)).toBe(1);
  });
});

describe("nextZoomForPinch", () => {
  it("scales from the pinch start zoom and distance", () => {
    expect(nextZoomForPinch(1, 100, 200)).toBe(2);
    expect(nextZoomForPinch(1, 100, 150)).toBe(1.5);
    expect(nextZoomForPinch(2, 100, 50)).toBe(1);
    expect(nextZoomForPinch(1, 100, 1000)).toBe(4);
    expect(nextZoomForPinch(1, 100, 1)).toBe(0.25);
  });

  it("returns clampZoom(startZoom) for a non-positive start distance", () => {
    expect(nextZoomForPinch(1.5, 0, 200)).toBe(1.5);
    expect(nextZoomForPinch(2.4, -10, 999)).toBe(2.5);
  });
});

describe("singleFingerAction", () => {
  it("maps past-threshold swipes at 1x and below", () => {
    expect(singleFingerAction(-61, 0, 1)).toBe("next");
    expect(singleFingerAction(61, 0, 1)).toBe("prev");
    expect(singleFingerAction(0, 91, 1)).toBe("close");
    expect(singleFingerAction(0, 91, 0.5)).toBe("close");
  });

  it("is strict about the thresholds", () => {
    expect(singleFingerAction(-60, 0, 1)).toBeNull();
    expect(singleFingerAction(60, 0, 1)).toBeNull();
    expect(singleFingerAction(0, 90, 1)).toBeNull();
    expect(singleFingerAction(0, -100, 1)).toBeNull();
    expect(singleFingerAction(-10, 10, 1)).toBeNull();
  });

  it("lets a mostly-vertical downward drag win over horizontal motion", () => {
    expect(singleFingerAction(50, 100, 1)).toBe("close");
    expect(singleFingerAction(-100, 100, 1)).toBe("close");
    expect(singleFingerAction(70, 80, 1)).toBeNull();
    expect(singleFingerAction(-100, 10, 1)).toBe("next");
    expect(singleFingerAction(100, 10, 1)).toBe("prev");
  });

  it("disables every single-finger gesture once zoomed above 1x", () => {
    expect(singleFingerAction(-200, 0, 1.01)).toBeNull();
    expect(singleFingerAction(200, 0, 2)).toBeNull();
    expect(singleFingerAction(0, 200, 4)).toBeNull();
  });
});
