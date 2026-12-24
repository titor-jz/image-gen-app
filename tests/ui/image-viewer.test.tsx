// @vitest-environment happy-dom
import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageViewer, type ImageViewerProps } from "@/components/overlays/ImageViewer";
import { SvgLayerPanel } from "@/components/overlays/SvgLayerPanel";
import * as svgModule from "@/lib/client/svg";
import type { ClientResult } from "@/lib/client/state";
import { perfLatencyBudget, percentile95, reportPerf } from "../helpers/perf-report";

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), downloadBlob: vi.fn() }));

vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@/lib/client/images", () => ({
  extOf: (mime: string) => (mime.includes("svg") ? "svg" : "png"),
  downloadBlob: mocks.downloadBlob,
}));

let urlSeq = 0;
const createObjectURL = vi.fn((blob: Blob) => {
  void blob;
  return "blob:mock-" + ++urlSeq;
});
const revokeObjectURL = vi.fn();
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;

class MockResizeObserver {
  static all: MockResizeObserver[] = [];
  callback: ResizeObserverCallback;
  targets: Element[] = [];
  disconnected = false;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.all.push(this);
  }
  observe(target: Element) {
    this.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    this.disconnected = true;
  }
  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

beforeEach(() => {
  urlSeq = 0;
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  mocks.toastError.mockClear();
  mocks.downloadBlob.mockClear();
  MockResizeObserver.all = [];
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  document.body.style.overflow = "";
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(() => {
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});

function makeResult(id: string, overrides: Partial<ClientResult> = {}): ClientResult {
  const mime = overrides.mime ?? "image/png";
  const blob = overrides.blob ?? new Blob(["bytes-" + id], { type: mime });
  return {
    id,
    imageId: "image-" + id,
    blob,
    mime,
    prompt: "prompt " + id,
    model: "model-a",
    nodeName: "node-a",
    actualWidth: 1024,
    actualHeight: 768,
    size: "1:1" as ClientResult["size"],
    createdAt: 1,
    ...overrides,
  };
}

function propsFor(
  results: ClientResult[],
  currentId: string | null = results[0]?.id ?? null,
  overrides: Partial<ImageViewerProps> = {}
): ImageViewerProps {
  return {
    results,
    currentId,
    appMode: false,
    onClose: vi.fn(),
    onNavigate: vi.fn(),
    onShowLog: vi.fn(),
    onDownload: vi.fn(),
    onSaveToGallery: vi.fn(),
    ...overrides,
  };
}

function getStage(): HTMLElement {
  const stage = document.querySelector<HTMLElement>("[data-viewer-stage]");
  if (!stage) throw new Error("viewer stage missing");
  return stage;
}

type Pt = { x: number; y: number; id: number };
function touchList(points: Pt[]) {
  return points.map((point) => ({
    identifier: point.id,
    clientX: point.x,
    clientY: point.y,
    pageX: point.x,
    pageY: point.y,
    screenX: point.x,
    screenY: point.y,
    radiusX: 1,
    radiusY: 1,
    rotationAngle: 0,
    force: 1,
  }));
}
function fireTouch(type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", touches: Pt[], changed: Pt[] = touches) {
  const stage = getStage();
  const event: Record<string, unknown> = {
    touches: touchList(touches),
    targetTouches: touchList(touches),
    changedTouches: touchList(changed),
  };
  if (type === "touchStart") fireEvent.touchStart(stage, event);
  if (type === "touchMove") fireEvent.touchMove(stage, event);
  if (type === "touchEnd") fireEvent.touchEnd(stage, event);
  if (type === "touchCancel") fireEvent.touchCancel(stage, event);
}

describe("ImageViewer core", () => {
  it("[UI-25][UI-32] portals an accessible dialog with lazy image, counter, info, and working buttons", async () => {
    const a = makeResult("a");
    const b = makeResult("b");
    const props = propsFor([a, b]);
    render(<ImageViewer {...props} />);

    const dialog = screen.getByRole("dialog", { name: "图片预览" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect((dialog as HTMLElement).style.zIndex).toBe("70");
    expect(document.body.contains(dialog)).toBe(true);

    await waitFor(() => expect(screen.getByRole("img", { name: a.prompt })).toBeTruthy());
    const img = screen.getByRole("img", { name: a.prompt });
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(img.getAttribute("src")).toBe("blob:mock-1");
    expect(img.getAttribute("src")).not.toContain("data:");

    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.getAllByText(/node-a · model-a · 1024×768/).length).toBeGreaterThan(0);

    const close = screen.getByRole("button", { name: "关闭" });
    expect(close.getAttribute("title")).toBe("Esc");
    const prev = screen.getAllByRole("button", { name: "上一张" }) as HTMLButtonElement[];
    const next = screen.getAllByRole("button", { name: "下一张" }) as HTMLButtonElement[];
    expect(prev.length).toBeGreaterThan(0);
    expect(next.length).toBeGreaterThan(0);
    expect(prev.every((button) => button.disabled)).toBe(true);
    expect(next.every((button) => button.disabled)).toBe(false);

    fireEvent.click(next[0]);
    expect(props.onNavigate).toHaveBeenCalledWith("b");
    fireEvent.click(close);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByText("125%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    expect(screen.getByText("100%")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查看日志" }));
    expect(props.onShowLog).toHaveBeenCalledWith("a");
    fireEvent.click(screen.getByRole("button", { name: "下载" }));
    expect(props.onDownload).toHaveBeenCalledWith(a);
    expect(screen.queryByRole("button", { name: "SVG 图层" })).toBeNull();
  });

  it("does not render prev/next for a single result, and switches the save callback in app mode", async () => {
    const a = makeResult("solo");
    const props = propsFor([a]);
    const { rerender } = render(<ImageViewer {...props} />);
    await waitFor(() => expect(screen.getByRole("img", { name: a.prompt })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "上一张" })).toBeNull();
    expect(screen.queryByRole("button", { name: "下一张" })).toBeNull();

    rerender(<ImageViewer {...props} appMode />);
    const save = screen.getByRole("button", { name: "保存到相册" });
    fireEvent.click(save);
    expect(props.onSaveToGallery).toHaveBeenCalledWith(a);
    expect(props.onDownload).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "下载" })).toBeNull();
  });

  it("[EDIT-04] hides its log button when onShowLog is unavailable", async () => {
    const a = makeResult("no-log");
    render(<ImageViewer {...propsFor([a], undefined, { onShowLog: undefined })} />);
    await waitFor(() => expect(screen.getByRole("img", { name: a.prompt })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "查看日志" })).toBeNull();
  });

  it("omits missing channel fields from the info line", async () => {
    const a = makeResult("missing-info", { nodeName: undefined, model: "only-model", actualWidth: undefined, actualHeight: undefined });
    render(<ImageViewer {...propsFor([a])} />);
    await waitFor(() => expect(screen.getAllByText("only-model").length).toBeGreaterThan(0));
    expect(document.body.textContent).not.toContain("undefined");
  });

  it("closes only when the blank stage itself is clicked, not when the image is clicked", async () => {
    const a = makeResult("blank");
    const props = propsFor([a]);
    render(<ImageViewer {...props} />);
    await waitFor(() => expect(screen.getByRole("img", { name: a.prompt })).toBeTruthy());
    fireEvent.click(screen.getByRole("img", { name: a.prompt }));
    expect(props.onClose).not.toHaveBeenCalled();
    const blank = document.querySelector<HTMLElement>("[data-viewer-blank]");
    expect(blank).toBeTruthy();
    fireEvent.click(blank as HTMLElement);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("[UI-03] keeps top-bar controls discoverable by role and name at 360px width", async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 360 });
    try {
      const a = makeResult("narrow-a");
      const b = makeResult("narrow-b");
      render(<ImageViewer {...propsFor([a, b])} />);
      await waitFor(() => expect(screen.getByRole("img", { name: a.prompt })).toBeTruthy());
      for (const name of ["关闭", "上一张", "下一张", "放大", "缩小", "查看日志", "下载"]) {
        expect(screen.getAllByRole("button", { name }).length).toBeGreaterThan(0);
      }
      const dialog = screen.getByRole("dialog", { name: "图片预览" });
      expect(dialog.querySelector("header")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalWidth });
    }
  });
});

describe("ImageViewer focus, scroll lock and keyboard", () => {
  it("[UI-08] locks body scroll, traps Tab, and restores focus and overflow on unmount", async () => {
    document.body.style.overflow = "scroll";
    const opener = document.createElement("button");
    opener.textContent = "opener";
    document.body.appendChild(opener);
    opener.focus();
    const props = propsFor([makeResult("focus-a"), makeResult("focus-b")]);
    const { unmount } = render(<ImageViewer {...props} />);

    expect(document.body.style.overflow).toBe("hidden");
    const close = screen.getByRole("button", { name: "关闭" });
    expect(document.activeElement).toBe(close);

    const dialog = screen.getByRole("dialog", { name: "图片预览" });
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])"));
    expect(focusables.length).toBeGreaterThan(2);
    fireEvent.keyDown(focusables[focusables.length - 1], { key: "Tab" });
    expect(document.activeElement).toBe(focusables[0]);
    fireEvent.keyDown(focusables[0], { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    unmount();
    expect(document.body.style.overflow).toBe("scroll");
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("[UI-08] blocks every shortcut while a nested dialog is open", async () => {
    const props = propsFor([makeResult("nested-a"), makeResult("nested-b")]);
    const { rerender } = render(<ImageViewer {...props} nestedDialogOpen />);
    const press = (key: string) => fireEvent.keyDown(window, { key });
    press("Escape");
    press("ArrowLeft");
    press("ArrowRight");
    press("+");
    press("0");
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onNavigate).not.toHaveBeenCalled();
    expect(screen.getByText("100%")).toBeTruthy();

    rerender(<ImageViewer {...props} nestedDialogOpen={false} />);
    press("Escape");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("[UI-08] handles Esc, arrows with no wrap, +/-/=/_/0 zoom, and preventDefault", async () => {
    const a = makeResult("key-a");
    const b = makeResult("key-b");
    const c = makeResult("key-c");
    const props = propsFor([a, b, c]);
    const { rerender } = render(<ImageViewer {...props} />);
    const press = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(event);
      });
      return event;
    };

    let event = press("ArrowLeft");
    expect(event.defaultPrevented).toBe(true);
    expect(props.onNavigate).not.toHaveBeenCalled();

    event = press("ArrowRight");
    expect(event.defaultPrevented).toBe(true);
    expect(props.onNavigate).toHaveBeenCalledWith("key-b");

    press("+");
    expect(screen.getByText("125%")).toBeTruthy();
    press("=");
    expect(screen.getByText("150%")).toBeTruthy();
    press("-");
    expect(screen.getByText("125%")).toBeTruthy();
    press("_");
    expect(screen.getByText("100%")).toBeTruthy();
    press("+");
    press("0");
    expect(screen.getByText("100%")).toBeTruthy();

    rerender(<ImageViewer {...props} currentId="key-c" />);
    expect(screen.getByText("3 / 3")).toBeTruthy();
    vi.mocked(props.onNavigate).mockClear();
    event = press("ArrowRight");
    expect(event.defaultPrevented).toBe(true);
    expect(props.onNavigate).not.toHaveBeenCalled();
    press("ArrowLeft");
    expect(props.onNavigate).toHaveBeenCalledWith("key-b");

    event = press("Escape");
    expect(event.defaultPrevented).toBe(true);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps shortcuts disabled while typing in an input", () => {
    const props = propsFor([makeResult("input-a"), makeResult("input-b")]);
    render(<ImageViewer {...props} />);
    const dialog = screen.getByRole("dialog", { name: "图片预览" });
    const input = document.createElement("input");
    dialog.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(props.onClose).not.toHaveBeenCalled();
    input.remove();
  });

  it("resets zoom on navigation and does not resurrect the old zoom when returning", () => {
    const a = makeResult("zoom-a");
    const b = makeResult("zoom-b");
    const props = propsFor([a, b]);
    const { rerender } = render(<ImageViewer {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByText("125%")).toBeTruthy();
    rerender(<ImageViewer {...props} currentId="zoom-b" />);
    expect(screen.getByText("100%")).toBeTruthy();
    rerender(<ImageViewer {...props} currentId="zoom-a" />);
    expect(screen.getByText("100%")).toBeTruthy();
  });
});

describe("ImageViewer gestures (UI-28)", () => {
  it("maps single-finger left/right/down swipes and respects boundaries and zoom > 1", () => {
    const a = makeResult("swipe-a");
    const b = makeResult("swipe-b");
    const c = makeResult("swipe-c");
    const props = propsFor([a, b, c], "swipe-b");
    render(<ImageViewer {...props} />);

    fireTouch("touchStart", [{ x: 200, y: 200, id: 1 }]);
    fireTouch("touchMove", [{ x: 120, y: 200, id: 1 }]);
    fireTouch("touchEnd", [], [{ x: 120, y: 200, id: 1 }]);
    expect(props.onNavigate).toHaveBeenCalledWith("swipe-c");

    fireTouch("touchStart", [{ x: 100, y: 200, id: 1 }]);
    fireTouch("touchMove", [{ x: 180, y: 200, id: 1 }]);
    fireTouch("touchEnd", [], [{ x: 180, y: 200, id: 1 }]);
    expect(props.onNavigate).toHaveBeenCalledWith("swipe-a");

    fireTouch("touchStart", [{ x: 100, y: 100, id: 1 }]);
    fireTouch("touchMove", [{ x: 100, y: 250, id: 1 }]);
    fireTouch("touchEnd", [], [{ x: 100, y: 250, id: 1 }]);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    vi.mocked(props.onNavigate).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByText("125%")).toBeTruthy();
    fireTouch("touchStart", [{ x: 200, y: 200, id: 1 }]);
    fireTouch("touchMove", [{ x: 100, y: 200, id: 1 }]);
    fireTouch("touchEnd", [], [{ x: 100, y: 200, id: 1 }]);
    expect(props.onNavigate).not.toHaveBeenCalled();
  });

  it("does not navigate past the first image on a right swipe", () => {
    const props = propsFor([makeResult("edge-a"), makeResult("edge-b")], "edge-a");
    render(<ImageViewer {...props} />);
    fireTouch("touchStart", [{ x: 100, y: 200, id: 1 }]);
    fireTouch("touchMove", [{ x: 200, y: 200, id: 1 }]);
    fireTouch("touchEnd", [], [{ x: 200, y: 200, id: 1 }]);
    expect(props.onNavigate).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("[UI-28] pinch zooms, ignores the remaining finger after a lift, and works again after all fingers are gone", () => {
    const a = makeResult("pinch-a");
    const b = makeResult("pinch-b");
    const props = propsFor([a, b], "pinch-a");
    render(<ImageViewer {...props} />);

    fireTouch("touchStart", [{ x: 0, y: 0, id: 1 }, { x: 200, y: 0, id: 2 }]);
    fireTouch("touchMove", [{ x: 0, y: 0, id: 1 }, { x: 400, y: 0, id: 2 }]);
    expect(screen.getByText("200%")).toBeTruthy();
    fireTouch("touchEnd", [{ x: 0, y: 0, id: 1 }], [{ x: 400, y: 0, id: 2 }]);
    fireTouch("touchMove", [{ x: 0, y: 300, id: 1 }]);
    fireTouch("touchEnd", [], [{ x: 0, y: 300, id: 1 }]);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onNavigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "复位到 100%" }));
    fireTouch("touchStart", [{ x: 0, y: 0, id: 1 }, { x: 200, y: 0, id: 2 }]);
    fireTouch("touchMove", [{ x: 0, y: 0, id: 1 }, { x: 100, y: 0, id: 2 }]);
    expect(screen.getByText("50%")).toBeTruthy();
    fireTouch("touchEnd", [{ x: 0, y: 0, id: 1 }], [{ x: 100, y: 0, id: 2 }]);
    fireTouch("touchMove", [{ x: 0, y: 300, id: 1 }]);
    fireTouch("touchEnd", [], [{ x: 0, y: 300, id: 1 }]);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onNavigate).not.toHaveBeenCalled();

    fireTouch("touchStart", [{ x: 200, y: 200, id: 1 }]);
    fireTouch("touchMove", [{ x: 120, y: 200, id: 1 }]);
    fireTouch("touchEnd", [], [{ x: 120, y: 200, id: 1 }]);
    expect(props.onNavigate).toHaveBeenCalledWith("pinch-b");
  });

  it("clears a gesture without any action on touchcancel", () => {
    const props = propsFor([makeResult("cancel-a"), makeResult("cancel-b")]);
    render(<ImageViewer {...props} />);
    fireTouch("touchStart", [{ x: 100, y: 200, id: 1 }]);
    fireTouch("touchMove", [{ x: 200, y: 200, id: 1 }]);
    fireTouch("touchCancel", [], [{ x: 200, y: 200, id: 1 }]);
    expect(props.onNavigate).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

describe("SvgLayerPanel and SVG behavior", () => {
  const NS = 'xmlns="http://www.w3.org/2000/svg"';
  function makeSvg(inner: string) {
    return "<svg " + NS + ' viewBox="0 0 100 100">' + inner + "</svg>";
  }
  const SIMPLE_SVG = makeSvg(
    '<defs><linearGradient id="paint"><stop offset="0"/></linearGradient></defs>' +
      '<g id="layer-a"><rect width="20" height="20" fill="url(#paint)"/></g>' +
      '<g id="layer-b"><circle cx="50" cy="50" r="20"/></g>'
  );

  it("SvgLayerPanel toggles, downloads layers, enables 全部显示 only when hidden is non-empty, and shows all over-limit layers", () => {
    const doc = svgModule.parseSvg(SIMPLE_SVG);
    const onToggle = vi.fn();
    const onShowAll = vi.fn();
    const onDownloadLayer = vi.fn();
    const hidden = new Set(["layer-b"]);
    const { rerender } = render(
      <SvgLayerPanel doc={doc} hidden={hidden} onToggle={onToggle} onShowAll={onShowAll} onDownloadLayer={onDownloadLayer} />
    );
    const checkboxA = screen.getByRole("checkbox", { name: "显示图层 layer-a" }) as HTMLInputElement;
    const checkboxB = screen.getByRole("checkbox", { name: "显示图层 layer-b" }) as HTMLInputElement;
    expect(checkboxA.checked).toBe(true);
    expect(checkboxB.checked).toBe(false);
    fireEvent.click(checkboxB);
    expect(onToggle).toHaveBeenCalledWith("layer-b");
    const allButton = screen.getByRole("button", { name: "全部显示" }) as HTMLButtonElement;
    expect(allButton.disabled).toBe(false);
    fireEvent.click(allButton);
    expect(onShowAll).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "下载图层 layer-a" }));
    expect(onDownloadLayer).toHaveBeenCalledWith(doc.layers[0]);
    expect(screen.getByRole("button", { name: "下载图层 layer-a" }).getAttribute("title")).toBe("下载该层");

    rerender(
      <SvgLayerPanel doc={doc} hidden={new Set()} onToggle={onToggle} onShowAll={onShowAll} onDownloadLayer={onDownloadLayer} />
    );
    expect((screen.getByRole("button", { name: "全部显示" }) as HTMLButtonElement).disabled).toBe(true);

    const over = {
      ...doc,
      layers: Array.from({ length: 41 }, (_, index) => ({ id: "too-many-" + index, label: "too-many-" + index, index })),
    };
    rerender(
      <SvgLayerPanel doc={over} hidden={new Set()} onToggle={onToggle} onShowAll={onShowAll} onDownloadLayer={onDownloadLayer} />
    );
    expect(screen.getAllByRole("checkbox")).toHaveLength(41);
    expect(screen.getByRole("alert").textContent).toContain("40");
  });

  it("[P-08][UI-15][UI-16] toggles SVG layers without re-parsing or reading the blob again; replaces and revokes one URL", async () => {
    const blob = new Blob([SIMPLE_SVG], { type: "image/svg+xml" });
    const textSpy = vi.spyOn(blob, "text");
    const parseSpy = vi.spyOn(svgModule, "parseSvgCached");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const r = makeResult("svg-lifecycle", { mime: "image/svg+xml", blob, prompt: "vector art" });
    const props = propsFor([r]);
    const { unmount } = render(<ImageViewer {...props} />);

    await waitFor(() => expect(screen.getByRole("button", { name: "SVG 图层" })).toBeTruthy());
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("img", { name: "vector art" }).getAttribute("src")).toBe("blob:mock-1"));
    const dialog = screen.getByRole("dialog", { name: "图片预览" });

    fireEvent.click(screen.getByRole("button", { name: "SVG 图层" }));
    const checkboxA = screen.getByRole("checkbox", { name: "显示图层 layer-a" }) as HTMLInputElement;
    expect(checkboxA.checked).toBe(true);
    const toggleSamples: number[] = [];
    let objectUrlCreates = 0;
    const timedToggle = (element: HTMLElement) => {
      const before = createObjectURL.mock.calls.length;
      const startedAt = performance.now();
      fireEvent.click(element);
      toggleSamples.push(performance.now() - startedAt);
      objectUrlCreates = Math.max(objectUrlCreates, createObjectURL.mock.calls.length - before);
    };
    timedToggle(checkboxA);
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(2));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");
    expect(checkboxA.checked).toBe(false);
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBe(dialog);
    expect(screen.getByRole("img", { name: "vector art" }).getAttribute("src")).toBe("blob:mock-2");
    const firstHiddenBlob = createObjectURL.mock.calls[1][0] as Blob;
    expect(firstHiddenBlob.type).toBe("image/svg+xml");
    const firstHiddenText = await firstHiddenBlob.text();
    expect(firstHiddenText).not.toContain("layer-a");
    expect(firstHiddenText).toContain("layer-b");

    const checkboxB = screen.getByRole("checkbox", { name: "显示图层 layer-b" });
    timedToggle(checkboxB);
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(3));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-2");
    expect((screen.getByRole("checkbox", { name: "显示图层 layer-b" }) as HTMLInputElement).checked).toBe(false);

    const showAll = screen.getByRole("button", { name: "全部显示" }) as HTMLButtonElement;
    expect(showAll.disabled).toBe(false);
    timedToggle(showAll);
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(4));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-3");
    expect((screen.getByRole("checkbox", { name: "显示图层 layer-a" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "显示图层 layer-b" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("button", { name: "全部显示" }) as HTMLButtonElement).disabled).toBe(true);
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    reportPerf("P-08", {
      p95Ms: Number(percentile95(toggleSamples).toFixed(3)),
      parseCount: parseSpy.mock.calls.length,
      networkRequests: fetchSpy.mock.calls.length,
      objectUrlCreates,
      toggleSamplesMs: toggleSamples.map((n) => Number(n.toFixed(3))),
    });
    expect(percentile95(toggleSamples)).toBeLessThanOrEqual(perfLatencyBudget(50));
    expect(objectUrlCreates).toBeLessThanOrEqual(1);

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-4");
  });

  it("[UI-15] downloads one layer as <resultId>-<label>.svg with other layers removed", async () => {
    const blob = new Blob([SIMPLE_SVG], { type: "image/svg+xml" });
    const r = makeResult("svg-download", { mime: "image/svg+xml", blob, prompt: "download art" });
    render(<ImageViewer {...propsFor([r])} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "SVG 图层" })).toBeTruthy());
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "SVG 图层" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "显示图层 layer-a" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "下载图层 layer-a" }));
    expect(mocks.downloadBlob).toHaveBeenCalledTimes(1);
    const [outBlob, filename] = mocks.downloadBlob.mock.calls[0] as [Blob, string];
    expect(filename).toBe("svg-download-layer-a.svg");
    expect(outBlob.type).toBe("image/svg+xml");
    const text = await outBlob.text();
    expect(text).toContain("layer-a");
    expect(text).not.toContain("layer-b");
  });

  it("[UI-15] handles a rejected blob.text() without crashing and shows an inline alert", async () => {
    const blob = new Blob(["anything"], { type: "image/svg+xml" });
    vi.spyOn(blob, "text").mockRejectedValue(new Error("boom"));
    const r = makeResult("svg-reject", { mime: "image/svg+xml", blob });
    render(<ImageViewer {...propsFor([r])} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/SVG/);
    expect(mocks.toastError).toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBeTruthy();
  });

  it("[UI-15] rejects an SVG with more than 40 layers with an inline alert instead of truncating", async () => {
    const many = Array.from({ length: 41 }, (_, index) => '<g id="too-many-' + index + '"><rect width="1" height="1"/></g>').join("");
    const r = makeResult("svg-too-many", { mime: "image/svg+xml", blob: new Blob([makeSvg(many)], { type: "image/svg+xml" }) });
    render(<ImageViewer {...propsFor([r])} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("40");
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it("[UI-15] shows an inline error for invalid SVG", async () => {
    const r = makeResult("svg-invalid", { mime: "image/svg+xml", blob: new Blob(["not an svg"], { type: "image/svg+xml" }) });
    render(<ImageViewer {...propsFor([r])} />);
    await waitFor(() => expect(screen.queryByText(/SVG/)).toBeTruthy());
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it("[UI-15] discards a late SVG text result after switching images and does not create an extra URL", async () => {
    let resolveText: (text: string) => void = () => {};
    const slowBlob = new Blob(["late"], { type: "image/svg+xml" });
    vi.spyOn(slowBlob, "text").mockImplementation(
      () => new Promise<string>((resolve) => { resolveText = resolve; })
    );
    const svg = makeResult("svg-late", { mime: "image/svg+xml", blob: slowBlob });
    const png = makeResult("png-after-late");
    const props = propsFor([svg, png], "svg-late");
    const { rerender } = render(<ImageViewer {...props} />);
    rerender(<ImageViewer {...props} currentId="png-after-late" />);
    await waitFor(() => expect(screen.getByRole("img", { name: png.prompt }).getAttribute("src")).toBe("blob:mock-1"));
    const callsBefore = createObjectURL.mock.calls.length;
    await act(async () => {
      resolveText(SIMPLE_SVG);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(createObjectURL.mock.calls.length).toBe(callsBefore);
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});