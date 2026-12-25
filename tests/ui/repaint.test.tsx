// @vitest-environment happy-dom
import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RegionRepaintDialog, drawMaskPreview } from "@/components/overlays/RegionRepaintDialog";
import type { MaskDraft } from "@/lib/client/mask";
import type { ClientResult } from "@/lib/client/state";
import { getErrorMessage, toApiError } from "@/lib/core/errors";
import { perfLatencyBudget, percentile95, reportPerf } from "../helpers/perf-report";

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));

const maskRender = vi.hoisted(() => ({
  fn: vi.fn<(draft: MaskDraft, maxEdge?: number) => Promise<Blob>>(),
}));
vi.mock("@/lib/client/mask", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/mask")>();
  return { ...actual, renderMaskToPngBlob: maskRender.fn };
});

type Op = { name: string; args: unknown[] };
type FakeCtx = {
  ops: Op[];
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  globalAlpha: number;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  drawImage(image: CanvasImageSource, ...args: number[]): void;
};

function createFakeCtx(): FakeCtx {
  const ops: Op[] = [];
  const record = (name: string) => (...args: unknown[]) => {
    ops.push({ name, args });
  };
  return {
    ops,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    clearRect: record("clearRect"),
    fillRect: record("fillRect"),
    strokeRect: record("strokeRect"),
    beginPath: record("beginPath"),
    moveTo: record("moveTo"),
    lineTo: record("lineTo"),
    stroke: record("stroke"),
    drawImage: record("drawImage"),
  };
}

class MockResizeObserver {
  readonly observe = vi.fn();
  readonly unobserve = vi.fn();
  readonly disconnect = vi.fn();
  constructor(private readonly callback: ResizeObserverCallback) {
    observers.push(this);
  }
  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

let ctx: FakeCtx;
let observers: MockResizeObserver[];
let frames: Array<{ id: number; cb: FrameRequestCallback }>;
let nextFrameId: number;
let cancelledFrames: number[];
let box: { left: number; top: number; width: number; height: number };

function makeRect(): DOMRect {
  return {
    ...box,
    x: box.left,
    y: box.top,
    right: box.left + box.width,
    bottom: box.top + box.height,
    toJSON: () => ({}),
  } as DOMRect;
}

function flushFrames() {
  const pending = frames;
  frames = [];
  act(() => {
    for (const frame of pending) frame.cb(16);
  });
}

function makeResult(overrides: Partial<ClientResult> = {}): ClientResult {
  return {
    id: "result-1",
    imageId: "image-1",
    blob: new Blob(["source"], { type: "image/png" }),
    mime: "image/png",
    prompt: "原图",
    model: "gpt-image-2",
    size: "1:1",
    createdAt: 1,
    ...overrides,
  };
}

type DialogOverrides = {
  result?: ClientResult;
  editTarget?: string;
  onClose?: () => void;
  onSubmit?: (mask: Blob, instruction: string, note: string) => Promise<void>;
};

function mockSubmit(
  implement?: (mask: Blob, instruction: string, note: string) => Promise<void>,
) {
  return vi.fn(async (mask: Blob, instruction: string, note: string) => {
    void mask;
    void instruction;
    void note;
    if (implement) await implement(mask, instruction, note);
  });
}

function renderDialog(overrides: DialogOverrides = {}) {
  const onClose = overrides.onClose ?? vi.fn();
  const onSubmit = overrides.onSubmit ?? vi.fn(async () => {});
  const result = overrides.result ?? makeResult();
  const utils = render(
    <RegionRepaintDialog result={result} editTarget={overrides.editTarget} onClose={onClose} onSubmit={onSubmit} />,
  );
  return { ...utils, onClose, onSubmit, result };
}

function getCanvas(): HTMLCanvasElement {
  const canvas = document.querySelector("canvas");
  if (!canvas) throw new Error("canvas not found");
  return canvas;
}

function setInstruction(value: string) {
  fireEvent.change(screen.getByLabelText("这块要改成什么"), { target: { value } });
}

function drawStroke(from = { x: 100, y: 100 }, to = { x: 200, y: 150 }) {
  const canvas = getCanvas();
  fireEvent.pointerDown(canvas, { clientX: from.x, clientY: from.y, pointerId: 1 });
  fireEvent.pointerMove(canvas, { clientX: to.x, clientY: to.y, pointerId: 1 });
  fireEvent.pointerUp(canvas, { clientX: to.x, clientY: to.y, pointerId: 1 });
}

function startButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "开始重绘" }) as HTMLButtonElement;
}

function setNaturalSize(img: HTMLImageElement, width: number, height: number) {
  Object.defineProperty(img, "naturalWidth", { value: width, configurable: true });
  Object.defineProperty(img, "naturalHeight", { value: height, configurable: true });
  fireEvent.load(img);
}

beforeEach(() => {
  toastMock.error.mockReset();
  maskRender.fn.mockReset();
  maskRender.fn.mockResolvedValue(new Blob(["png"], { type: "image/png" }));
  ctx = createFakeCtx();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (() => ctx) as unknown as HTMLCanvasElement["getContext"],
  );
  box = { left: 0, top: 0, width: 400, height: 300 };
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockImplementation(() => makeRect());
  observers = [];
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  frames = [];
  nextFrameId = 1;
  cancelledFrames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextFrameId;
    nextFrameId += 1;
    frames.push({ id, cb });
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    cancelledFrames.push(id);
    frames = frames.filter((frame) => frame.id !== id);
  });
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("drawMaskPreview", () => {
  it("clears the canvas and paints rounded brush strokes plus translucent rectangles", () => {
    const draft: MaskDraft = {
      width: 200,
      height: 100,
      redo: [],
      shapes: [
        { kind: "brush", size: 0.1, points: [{ x: 0.25, y: 0.5 }, { x: 0.75, y: 0.5 }] },
        { kind: "rect", x0: 0.2, y0: 0.1, x1: 0.4, y1: 0.3 },
      ],
    };
    drawMaskPreview(ctx as unknown as Parameters<typeof drawMaskPreview>[0], draft, 200, 100);

    expect(ctx.ops.map((op) => op.name)).toEqual([
      "clearRect",
      "beginPath",
      "moveTo",
      "lineTo",
      "stroke",
      "fillRect",
      "strokeRect",
    ]);
    expect(ctx.ops[0].args).toEqual([0, 0, 200, 100]);
    expect(ctx.ops[2].args).toEqual([50, 50]);
    expect(ctx.ops[3].args).toEqual([150, 50]);
    expect(ctx.ops[5].args).toEqual([40, 10, 40, 20]);
    expect(ctx.lineCap).toBe("round");
    expect(ctx.lineJoin).toBe("round");
    expect(ctx.fillStyle).toBe("rgba(255,59,48,0.38)");
    expect(ctx.strokeStyle).toBe("rgba(255,59,48,0.9)");
  });

  it("draws a smart raster region scaled to the preview and restores global alpha for later shapes", () => {
    const bitmap = { width: 3, height: 2 } as ImageBitmap;
    const draft: MaskDraft = { width: 200, height: 100, redo: [], shapes: [
      { kind: "raster", width: 3, height: 2, bitmap, point: { x: 0.5, y: 0.5 } },
      { kind: "rect", x0: 0.2, y0: 0.1, x1: 0.4, y1: 0.3 },
    ] };
    drawMaskPreview(ctx as unknown as Parameters<typeof drawMaskPreview>[0], draft, 200, 100);
    const drawn = ctx.ops.find((op) => op.name === "drawImage");
    expect(drawn?.args).toEqual([bitmap, 0, 0, 200, 100]);
    expect(ctx.globalAlpha).toBe(1);
    expect(ctx.ops.find((op) => op.name === "fillRect")?.args).toEqual([40, 10, 40, 20]);
  });

  it("draws a dot for a single-point stroke and clamps preview coordinates", () => {
    const draft: MaskDraft = {
      width: 100,
      height: 100,
      redo: [],
      shapes: [{ kind: "brush", size: 0.04, points: [{ x: 0.5, y: 0.5 }] }],
    };
    drawMaskPreview(ctx as unknown as Parameters<typeof drawMaskPreview>[0], draft, 100, 100);
    expect(ctx.ops.filter((op) => op.name === "lineTo")).toHaveLength(1);
    expect(ctx.ops.find((op) => op.name === "lineTo")?.args[0]).toBeCloseTo(50.01);
    expect(ctx.lineWidth).toBeGreaterThanOrEqual(1);
  });
});

describe("[UI-11] modal shell", () => {
  it("[UI-11] renders a labelled dialog with the exact helper copy, a close button and a disabled start button", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "局部重绘" });
    expect(dialog.getAttribute("aria-label")).toBe("局部重绘");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain(
      "涂抹或框选要改的区域，其余部分由模型按原生蒙版保持原样（白=可改，黑=保留）。",
    );
    expect(dialog.textContent).toContain("局部重绘");
    expect(screen.getByRole("button", { name: "关闭" })).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    expect(document.body.style.overflow).toBe("hidden");
  });

  it("shows the chosen banana model and that this call incurs extra fees", () => {
    renderDialog({ editTarget: "测试节点 · nano-banana-3" });
    expect(screen.getByRole("dialog").textContent).toContain("将使用模型：测试节点 · nano-banana-3（香蕉模型）");
    expect(screen.getByRole("dialog").textContent).toContain("🍌 将使用模型：测试节点 · nano-banana-3（香蕉模型）");
    expect(screen.getByText("本次调用会产生额外费用，以你的渠道实际计费为准")).toBeTruthy();
  });

  it("closes via Escape and the close button, and restores body scroll on unmount", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    const { unmount } = renderDialog({ onClose });
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    unmount();
    expect(document.body.style.overflow).toBe("");
  });

  it("moves focus into the dialog and restores it to the opener after Escape", async () => {
    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            打开重绘
          </button>
          {open ? (
            <RegionRepaintDialog
              result={makeResult()}
              onClose={() => setOpen(false)}
              onSubmit={async () => {}}
            />
          ) : null}
        </>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "打开重绘" });
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "局部重绘" });
    flushFrames();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    flushFrames();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("[UI-06] supplies narrow-screen scroll classes and keeps the close button accessible", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "局部重绘" });
    expect(dialog.className).toContain("overflow-y-auto");
    expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog.className).toContain("w-[min(calc(100vw-2rem),32rem)]");
    const content = dialog.querySelector('[data-slot="modal-content"]') as HTMLElement;
    expect(content.className).toContain("max-h-[90vh]");
    expect(content.className).toContain("overflow-y-auto");
    expect(content.className).toContain("max-w-full");
    expect(screen.getByRole("button", { name: "关闭" })).toBeTruthy();
  });
});

describe("[UI-11] editing controls", () => {
  it("toggles brush/rect aria-pressed without clearing the draft and exposes no redo UI", () => {
    renderDialog();
    const brush = screen.getByRole("button", { name: "画笔" });
    const rect = screen.getByRole("button", { name: "矩形" });
    expect(brush.getAttribute("aria-pressed")).toBe("true");
    expect(rect.getAttribute("aria-pressed")).toBe("false");
    drawStroke();
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    fireEvent.click(rect);
    expect(brush.getAttribute("aria-pressed")).toBe("false");
    expect(rect.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /重做/ })).toBeNull();
  });

  it("exposes the 1–20 brush range, starts at 4% and updates the percentage text", () => {
    renderDialog();
    const slider = screen.getByRole("slider", { name: "笔刷" }) as HTMLInputElement;
    expect(slider.min).toBe("1");
    expect(slider.max).toBe("20");
    expect(slider.step).toBe("1");
    expect(slider.value).toBe("4");
    expect(screen.getByText("4%")).toBeTruthy();
    fireEvent.change(slider, { target: { value: "20" } });
    expect(slider.value).toBe("20");
    expect(screen.getByText("20%")).toBeTruthy();
  });

  it("disables undo and clear on an empty draft, and undo removes the newest shape", () => {
    renderDialog();
    const undo = screen.getByRole("button", { name: "撤销" }) as HTMLButtonElement;
    const clear = screen.getByRole("button", { name: "清空" }) as HTMLButtonElement;
    expect(undo.disabled).toBe(true);
    expect(clear.disabled).toBe(true);
    drawStroke();
    expect(undo.disabled).toBe(false);
    expect(clear.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "矩形" }));
    const canvas = getCanvas();
    fireEvent.pointerDown(canvas, { clientX: 40, clientY: 30, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 200, clientY: 90, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 200, clientY: 90, pointerId: 1 });
    expect(screen.getByText("40.0% × 20.0% 选区")).toBeTruthy();
    fireEvent.click(undo);
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    fireEvent.click(undo);
    expect(screen.getByText("未选择区域")).toBeTruthy();
    expect(undo.disabled).toBe(true);
    expect(clear.disabled).toBe(true);
    drawStroke();
    fireEvent.click(clear);
    expect(screen.getByText("未选择区域")).toBeTruthy();
  });

  it("treats undo during an active pointer gesture as cancelShape and drops a half stroke", () => {
    renderDialog();
    const canvas = getCanvas();
    drawStroke();
    fireEvent.pointerDown(canvas, { clientX: 200, clientY: 200, pointerId: 2 });
    expect(screen.getByText("2 笔涂抹")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    fireEvent.pointerUp(canvas, { clientX: 220, clientY: 220, pointerId: 2 });
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
  });

  it("[UI-11] discards an in-progress stroke on pointercancel and leaves nothing submittable", () => {
    renderDialog();
    setInstruction("改成玻璃");
    const canvas = getCanvas();
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 200, clientY: 150, pointerId: 1 });
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    fireEvent.pointerCancel(canvas, { pointerId: 1 });
    expect(screen.getByText("未选择区域")).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    fireEvent.pointerUp(canvas, { clientX: 200, clientY: 150, pointerId: 1 });
    expect(screen.getByText("未选择区域")).toBeTruthy();
  });

  it("discards the pending shape on lostpointercapture as well", () => {
    renderDialog();
    const canvas = getCanvas();
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 150, clientY: 130, pointerId: 1 });
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    fireEvent(canvas, new Event("lostpointercapture", { bubbles: true }));
    expect(screen.getByText("未选择区域")).toBeTruthy();
  });

  it("drops sub-0.01 rectangle drags and accepts a real rectangle selection", () => {
    renderDialog();
    setInstruction("改成玻璃");
    fireEvent.click(screen.getByRole("button", { name: "矩形" }));
    const canvas = getCanvas();
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 102, clientY: 102, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 102, clientY: 102, pointerId: 1 });
    expect(screen.getByText("未选择区域")).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    fireEvent.pointerDown(canvas, { clientX: 40, clientY: 30, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 200, clientY: 90, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 200, clientY: 90, pointerId: 1 });
    expect(screen.getByText("40.0% × 20.0% 选区")).toBeTruthy();
    expect(startButton().disabled).toBe(false);
  });
});

describe("[UI-11] submission", () => {
  it("enables start only with a shape and non-blank instruction, then submits Blob + trimmed text + selection note", async () => {
    const onClose = vi.fn();
    const onSubmit = mockSubmit();
    renderDialog({ onClose, onSubmit });
    expect(startButton().disabled).toBe(true);
    setInstruction("  改成玻璃材质  ");
    expect(startButton().disabled).toBe(true);
    drawStroke();
    expect(startButton().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(startButton());
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const [blob, instruction, note] = onSubmit.mock.calls[0];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("image/png");
    expect(instruction).toBe("改成玻璃材质");
    expect(note).toBe("1 笔涂抹");
    expect(maskRender.fn).toHaveBeenCalledTimes(1);
    expect(maskRender.fn.mock.calls[0][1]).toBe(2048);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("clamps pointer coordinates into 0..1 before rendering the mask", async () => {
    const onSubmit = mockSubmit();
    renderDialog({ onSubmit, result: makeResult({ actualWidth: 4096, actualHeight: 4096 }) });
    setInstruction("改成玻璃");
    const canvas = getCanvas();
    fireEvent.pointerDown(canvas, { clientX: -50, clientY: -50, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 900, clientY: 700, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 900, clientY: 700, pointerId: 1 });
    await act(async () => {
      fireEvent.click(startButton());
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const draft = maskRender.fn.mock.calls[0][0];
    const stroke = draft.shapes[0];
    expect(stroke.kind).toBe("brush");
    if (stroke.kind === "brush") {
      expect(stroke.points[0]).toEqual({ x: 0, y: 0 });
      expect(stroke.points[stroke.points.length - 1]).toEqual({ x: 1, y: 1 });
    }
  });

  it("uses describeMaskSelection as the note for rectangle submissions", async () => {
    const onSubmit = mockSubmit();
    renderDialog({ onSubmit });
    setInstruction("换掉这里");
    fireEvent.click(screen.getByRole("button", { name: "矩形" }));
    const canvas = getCanvas();
    fireEvent.pointerDown(canvas, { clientX: 40, clientY: 30, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 200, clientY: 90, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 200, clientY: 90, pointerId: 1 });
    await act(async () => {
      fireEvent.click(startButton());
    });
    expect(onSubmit.mock.calls[0][2]).toBe("40.0% × 20.0% 选区");
  });

  it("toasts and never calls onSubmit when mask rendering fails with MASK_EMPTY", async () => {
    const failure = Object.assign(new Error("mask empty"), { code: "MASK_EMPTY" });
    maskRender.fn.mockRejectedValueOnce(failure);
    const onSubmit = mockSubmit();
    renderDialog({ onSubmit });
    setInstruction("改成玻璃");
    drawStroke();
    await act(async () => {
      fireEvent.click(startButton());
    });
    expect(maskRender.fn).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    const apiError = toApiError(failure);
    expect(toastMock.error).toHaveBeenCalledWith(getErrorMessage(apiError.code, apiError.details));
    await waitFor(() => expect(startButton().disabled).toBe(false));
  });

  it("[UI-11] catches an onSubmit rejection: toasts, stays open and preserves the draft for retry", async () => {
    const onClose = vi.fn();
    const onSubmit = mockSubmit(async () => {
      throw new Error("boom");
    });
    renderDialog({ onClose, onSubmit });
    setInstruction("改成玻璃");
    drawStroke();
    await act(async () => {
      fireEvent.click(startButton());
    });
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    const apiError = toApiError(new Error("boom"));
    expect(toastMock.error).toHaveBeenCalledWith(getErrorMessage(apiError.code, apiError.details));
    expect(onClose).not.toHaveBeenCalled();
    expect(startButton().disabled).toBe(false);
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    expect((screen.getByLabelText("这块要改成什么") as HTMLTextAreaElement).value).toBe("改成玻璃");
  });

  it("[UI-11] marks the dialog busy while pending, disables editing, and lets cancel and close still work", async () => {
    let resolveSubmit: () => void = () => {};
    const onSubmit = mockSubmit(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderDialog({ onClose, onSubmit });
    setInstruction("改成玻璃");
    drawStroke();
    fireEvent.click(startButton());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const busyButton = screen.getByRole("button", { name: "重绘中…" }) as HTMLButtonElement;
    expect(busyButton.disabled).toBe(true);
    expect(busyButton.getAttribute("aria-busy")).toBe("true");
    expect(
      screen.getByText(
        "可以在后台继续：关掉这个窗口不会中断重绘，完成后结果会出现在结果区。",
      ),
    ).toBeTruthy();
    expect((screen.getByLabelText("这块要改成什么") as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "撤销" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "清空" }) as HTMLButtonElement).disabled).toBe(true);
    const cancel = screen.getByRole("button", { name: "取消" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    const close = screen.getByRole("button", { name: "关闭" }) as HTMLButtonElement;
    expect(close.disabled).toBe(false);
    fireEvent.pointerDown(getCanvas(), { clientX: 50, clientY: 50, pointerId: 3 });
    fireEvent.pointerMove(getCanvas(), { clientX: 80, clientY: 80, pointerId: 3 });
    fireEvent.pointerUp(getCanvas(), { clientX: 80, clientY: 80, pointerId: 3 });
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    await user.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSubmit();
    });
  });

  it("[P-07] does not render a mask during editing and renders exactly once for a double click", async () => {
    let resolveSubmit: () => void = () => {};
    let submitStartedAt = 0;
    let submitMs = Number.NaN;
    const onSubmit = mockSubmit(
      async () => {
        submitMs = performance.now() - submitStartedAt;
        await new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        });
      },
    );
    renderDialog({ onSubmit });
    setInstruction("改成玻璃");
    drawStroke();
    const canvas = getCanvas();
    fireEvent.pointerDown(canvas, { clientX: 120, clientY: 120, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 160, clientY: 140, pointerId: 1 });
    expect(maskRender.fn).not.toHaveBeenCalled();
    fireEvent.pointerUp(canvas, { clientX: 160, clientY: 140, pointerId: 1 });
    expect(maskRender.fn).not.toHaveBeenCalled();
    const moveSamples: number[] = [];
    fireEvent.pointerDown(canvas, { clientX: 20, clientY: 20, pointerId: 2 });
    for (let i = 0; i < 30; i += 1) {
      const startedAt = performance.now();
      fireEvent.pointerMove(canvas, { clientX: 30 + i * 2, clientY: 30 + (i % 5), pointerId: 2 });
      moveSamples.push(performance.now() - startedAt);
    }
    fireEvent.pointerUp(canvas, { clientX: 90, clientY: 50, pointerId: 2 });
    const pointermoveP95Ms = percentile95(moveSamples);
    await act(async () => {
      const button = startButton();
      submitStartedAt = performance.now();
      button.click();
      button.click();
      await Promise.resolve();
    });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    reportPerf("P-07", {
      pointermoveP95Ms: Number(pointermoveP95Ms.toFixed(3)),
      submitMs: Number(submitMs.toFixed(3)),
      moveSamplesMs: moveSamples.map((n) => Number(n.toFixed(3))),
    });
    expect(pointermoveP95Ms).toBeLessThanOrEqual(perfLatencyBudget(2));
    expect(submitMs).toBeLessThanOrEqual(perfLatencyBudget(400));
    expect(maskRender.fn).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSubmit();
    });
  });

  it("[UI-02] coalesces pointermove redraws into one animation frame without resizing the canvas", () => {
    renderDialog();
    flushFrames();
    ctx.ops.length = 0;
    const canvas = getCanvas();
    const initial = { width: canvas.width, height: canvas.height };
    expect(initial.width).toBeGreaterThan(0);
    expect(initial.height).toBeGreaterThan(0);
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
    for (let i = 1; i <= 4; i += 1) {
      fireEvent.pointerMove(canvas, { clientX: 10 + i * 20, clientY: 20 + i * 10, pointerId: 1 });
    }
    expect(ctx.ops.filter((op) => op.name === "clearRect")).toHaveLength(0);
    expect(canvas.width).toBe(initial.width);
    expect(canvas.height).toBe(initial.height);
    flushFrames();
    expect(ctx.ops.filter((op) => op.name === "clearRect")).toHaveLength(1);
    expect(canvas.width).toBe(initial.width);
    expect(canvas.height).toBe(initial.height);
  });

  it("[UI-02] adopts ResizeObserver box changes, but not pointer moves", () => {
    renderDialog();
    const canvas = getCanvas();
    expect(canvas.width).toBe(400);
    expect(canvas.height).toBe(300);
    box = { left: 0, top: 0, width: 500, height: 250 };
    act(() => {
      observers[0].trigger();
    });
    expect(canvas.width).toBe(500);
    expect(canvas.height).toBe(250);
    const afterResize = { width: canvas.width, height: canvas.height };
    fireEvent.pointerDown(canvas, { clientX: 20, clientY: 20, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 120, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 120, clientY: 80, pointerId: 1 });
    expect({ width: canvas.width, height: canvas.height }).toEqual(afterResize);
  });

  it("uses actualWidth/actualHeight for the draft and rebuilds an empty draft from natural image size on load", async () => {
    const onSubmit = mockSubmit();
    renderDialog({
      onSubmit,
      result: makeResult({ actualWidth: 800, actualHeight: 600, size: "16:9" }),
    });
    const img = screen.getByAltText("原图") as HTMLImageElement;
    setNaturalSize(img, 640, 480);
    setInstruction("改成玻璃");
    drawStroke();
    await act(async () => {
      fireEvent.click(startButton());
    });
    const draft = maskRender.fn.mock.calls[0][0];
    expect(draft.width).toBe(640);
    expect(draft.height).toBe(480);
  });

  it("falls back to the result size ratio when actual pixel dimensions are missing", async () => {
    const onSubmit = mockSubmit();
    renderDialog({ onSubmit, result: makeResult({ size: "16:9" }) });
    setInstruction("改成玻璃");
    drawStroke();
    await act(async () => {
      fireEvent.click(startButton());
    });
    const draft = maskRender.fn.mock.calls[0][0];
    expect(draft.width / draft.height).toBeCloseTo(16 / 9, 5);
  });

  it("keeps existing shapes when the loaded image reports new dimensions", async () => {
    const onSubmit = mockSubmit();
    renderDialog({ onSubmit, result: makeResult({ actualWidth: 500, actualHeight: 500 }) });
    setInstruction("改成玻璃");
    drawStroke();
    const img = screen.getByAltText("原图") as HTMLImageElement;
    setNaturalSize(img, 640, 480);
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    expect(startButton().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(startButton());
    });
    const draft = maskRender.fn.mock.calls[0][0];
    expect(draft.width).toBe(640);
    expect(draft.height).toBe(480);
    expect(draft.shapes).toHaveLength(1);
  });

  it("cleans up the ResizeObserver and pending animation frame on unmount", () => {
    const { unmount } = renderDialog();
    expect(observers).toHaveLength(1);
    expect(observers[0].observe).toHaveBeenCalledTimes(1);
    flushFrames();
    const queuedBefore = new Set(frames.map((frame) => frame.id));
    fireEvent.pointerDown(getCanvas(), { clientX: 20, clientY: 20, pointerId: 1 });
    const queued = frames.filter((frame) => !queuedBefore.has(frame.id)).map((frame) => frame.id);
    expect(queued).toHaveLength(1);
    unmount();
    expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
    expect(cancelledFrames).toEqual(expect.arrayContaining(queued));
    expect(frames.some((frame) => queued.includes(frame.id))).toBe(false);
  });
});
describe("MaskCanvasEditor viewport", () => {
  it("[EDIT-04a] zooms with buttons, clamps at bounds, and preserves the mask draft", () => {
    renderDialog();
    flushFrames();
    drawStroke();
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    const scale = screen.getByLabelText("缩放比例");
    expect(scale.textContent).toBe("100%");
    const zoomIn = screen.getByRole("button", { name: "放大蒙版视图" }) as HTMLButtonElement;
    fireEvent.click(zoomIn);
    expect(scale.textContent).toBe("125%");
    for (let i = 0; i < 20; i += 1) fireEvent.click(zoomIn);
    expect(scale.textContent).toBe("400%");
    expect(zoomIn.disabled).toBe(true);
    expect(screen.getByText("1 笔涂抹")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "适应窗口" }));
    expect(scale.textContent).toBe("100%");
  });

  it("[EDIT-04b] keeps the viewport fixed and changes only the image stage size", () => {
    renderDialog();
    const viewport = document.querySelector("[data-mask-viewport]") as HTMLElement;
    const stage = document.querySelector("[data-mask-stage]") as HTMLElement;
    const img = screen.getByAltText("原图") as HTMLImageElement;
    setNaturalSize(img, 1200, 800);
    expect(viewport.style.height).toBe("55vh");
    expect(stage.style.width).toContain("82.5vh");
    expect(stage.style.width).toContain("* 1");
    fireEvent.click(screen.getByRole("button", { name: "放大蒙版视图" }));
    expect(stage.style.width).toContain("82.5vh");
    expect(stage.style.width).toContain("* 1.25");
    expect(viewport.style.height).toBe("55vh");
    expect(stage.style.getPropertyValue("zoom")).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "缩小蒙版视图" }));
    fireEvent.click(screen.getByRole("button", { name: "缩小蒙版视图" }));
    expect(stage.style.width).toContain("* 0.75");
    expect(viewport.style.height).toBe("55vh");
  });

  it("[EDIT-05] pointer-to-source mapping stays normalized after zooming to 200%", async () => {
    const onSubmit = mockSubmit();
    renderDialog({ onSubmit });
    flushFrames();
    const zoomIn = screen.getByRole("button", { name: "放大蒙版视图" });
    for (let i = 0; i < 4; i += 1) fireEvent.click(zoomIn);
    expect(screen.getByLabelText("缩放比例").textContent).toBe("200%");
    box = { left: 0, top: 0, width: 800, height: 600 };
    drawStroke({ x: 400, y: 300 }, { x: 440, y: 320 });
    flushFrames();
    setInstruction("改成玻璃");
    await act(async () => { fireEvent.click(startButton()); });
    const draft = maskRender.fn.mock.calls[0][0];
    expect(draft.width).toBe(1024);
    const shape = draft.shapes[0];
    if (shape.kind !== "brush") throw new Error("expected brush shape");
    expect(shape.points[0].x).toBeCloseTo(0.5, 5);
    expect(shape.points[0].y).toBeCloseTo(0.5, 5);
    expect(shape.points[shape.points.length - 1].x).toBeCloseTo(0.55, 5);
  });

  it("[EDIT-06] hand mode pans the viewport without drawing, then drawing works again", () => {
    renderDialog();
    flushFrames();
    const toggle = screen.getByRole("button", { name: "切换移动视图" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const viewport = document.querySelector("[data-mask-viewport]") as HTMLElement;
    fireEvent.pointerDown(getCanvas(), { clientX: 200, clientY: 200, pointerId: 1 });
    fireEvent.pointerMove(getCanvas(), { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(getCanvas(), { clientX: 100, clientY: 100, pointerId: 1 });
    expect(viewport.scrollLeft).toBe(100);
    expect(startButton().disabled).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    setInstruction("改成玻璃");
    drawStroke();
    flushFrames();
    expect(startButton().disabled).toBe(false);
  });
});
