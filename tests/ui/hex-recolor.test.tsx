// @vitest-environment happy-dom
import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HexRecolorDialog } from "@/components/overlays/HexRecolorDialog";
import type { MaskDraft } from "@/lib/client/mask";
import type { ClientResult } from "@/lib/client/state";

const maskRender = vi.hoisted(() => ({ fn: vi.fn() }));
const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));
vi.mock("@/lib/client/mask", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/mask")>();
  return { ...actual, renderMaskToPngBlob: maskRender.fn };
});
vi.mock("@/components/overlays/MaskCanvasEditor", () => ({
  MaskCanvasEditor: ({ onDraftChange, onSmartPoint }: { onDraftChange: (next: MaskDraft) => void; onSmartPoint?: (point: { x: number; y: number }) => void }) => (
    <div>
      <button type="button" onClick={() => onDraftChange({ width: 100, height: 100, redo: [], shapes: [{ kind: "rect", x0: 0.1, y0: 0.1, x1: 0.5, y1: 0.5 }] })}>
        模拟选一个对象
      </button>
      {onSmartPoint ? <button type="button" onClick={() => onSmartPoint({ x: 0.5, y: 0.5 })}>模拟智能点选</button> : null}
    </div>
  ),
}));

function makeResult(): ClientResult {
  return { id: "r1", imageId: "i1", blob: new Blob(["src"], { type: "image/png" }), mime: "image/png",
    prompt: "原图", model: "nano-banana-3", size: "1:1", createdAt: 1 };
}

beforeEach(() => {
  maskRender.fn.mockReset();
  maskRender.fn.mockResolvedValue(new Blob(["mask"], { type: "image/png" }));
  toastMock.error.mockReset();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

class FakeSmartWorker {
  static instances: FakeSmartWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  messages: Array<Record<string, unknown>> = [];
  terminated = false;
  constructor(readonly url: string | URL, readonly options?: WorkerOptions) { FakeSmartWorker.instances.push(this); }
  postMessage(message: Record<string, unknown>): void { this.messages.push(message); }
  terminate(): void { this.terminated = true; }
  emit(data: Record<string, unknown>): void { this.onmessage?.({ data } as MessageEvent); }
}

function fakeBitmapEnv() {
  class FakeImageData {
    constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
  }
  const createImageBitmap = vi.fn(async (image: FakeImageData) => ({ width: image.width, height: image.height } as ImageBitmap));
  vi.stubGlobal("ImageData", FakeImageData as unknown as typeof ImageData);
  vi.stubGlobal("createImageBitmap", createImageBitmap);
  vi.stubGlobal("Worker", FakeSmartWorker as unknown as typeof Worker);
  FakeSmartWorker.instances = [];
  return createImageBitmap;
}

describe("HexRecolorDialog", () => {
  it("[EDIT-09] validates HEX, submits exact normalized color with mask, and closes", async () => {
    const onSubmit = vi.fn(async (_mask: Blob, _instruction: string, _note: string) => {});
    const onClose = vi.fn();
    render(<HexRecolorDialog result={makeResult()} editTarget="测试节点 · nano-banana-3" onClose={onClose} onSubmit={onSubmit} />);
    expect(screen.getByRole("dialog").textContent).toContain("将使用模型：测试节点 · nano-banana-3（香蕉模型）");
    expect(screen.getByRole("dialog").textContent).toContain("🍌 将使用模型：测试节点 · nano-banana-3（香蕉模型）");
    expect(screen.getByText("本次调用会产生额外费用，以你的渠道实际计费为准")).toBeTruthy();
    expect(screen.queryByText("会再次调用模型并产生费用")).toBeNull();
    const hex = screen.getByLabelText("十六进制色值");
    fireEvent.change(hex, { target: { value: "BB800C" } });
    expect(screen.getByText(/请输入 #RRGGBB/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "开始换色" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(hex, { target: { value: " #bb800c " } });
    const picker = screen.getByLabelText("目标色取色器") as HTMLInputElement;
    expect(picker.value.toLowerCase()).toBe("#bb800c");
    expect(picker.getAttribute("title")).toBe("#BB800C");
    await userEvent.click(screen.getByRole("button", { name: "模拟选一个对象" }));
    fireEvent.change(screen.getByLabelText("对象名称（可选）"), { target: { value: "标题" } });
    await userEvent.click(screen.getByRole("button", { name: "开始换色" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const [, instruction] = onSubmit.mock.calls[0];
    expect(String(instruction)).toContain("「标题」");
    expect(String(instruction)).toContain("#BB800C");
    expect(maskRender.fn).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("[EDIT-10] keeps the dialog open when submission fails", async () => {
    const onSubmit = vi.fn(async (_mask: Blob, _instruction: string, _note: string) => { throw new Error("boom"); });
    const onClose = vi.fn();
    render(<HexRecolorDialog result={makeResult()} onClose={onClose} onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText("十六进制色值"), { target: { value: "#123456" } });
    await userEvent.click(screen.getByRole("button", { name: "模拟选一个对象" }));
    await userEvent.click(screen.getByRole("button", { name: "开始换色" }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("[SMART-01] downloads nothing until smart selection is clicked, then loads, picks a point, and inserts an auto mask", async () => {
    const bitmap = fakeBitmapEnv();
    render(<HexRecolorDialog result={makeResult()} onClose={vi.fn()} onSubmit={vi.fn(async () => {})} />);
    expect(FakeSmartWorker.instances).toHaveLength(0);
    const smartButton = screen.getByRole("button", { name: "智能点选" });
    expect(smartButton.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(smartButton);
    expect(FakeSmartWorker.instances).toHaveLength(1);
    const worker = FakeSmartWorker.instances[0];
    expect(worker.url).toBe("/smart-select/worker.js");
    expect(worker.options).toEqual({ type: "module" });
    expect(worker.messages).toEqual([{ type: "load" }]);
    expect(screen.getByText(/正在下载本地选区模型/)).toBeTruthy();
    act(() => worker.emit({ type: "progress", progress: 42 }));
    expect(screen.getByText(/42%/)).toBeTruthy();
    act(() => worker.emit({ type: "ready" }));
    expect(screen.getByText(/点击图中的物体/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "模拟智能点选" }));
    const selection = worker.messages.find((message) => message.type === "select")!;
    expect(selection).toMatchObject({ type: "select", imageKey: "r1", point: { x: 0.5, y: 0.5 } });
    expect(selection.image).toBeInstanceOf(Blob);
    expect(typeof selection.requestId).toBe("number");
    expect(screen.getByRole("button", { name: "开始换色" }).hasAttribute("disabled")).toBe(true);
    act(() => worker.emit({ type: "result", requestId: selection.requestId, width: 2, height: 1, data: new Uint8Array([255, 0]).buffer, point: selection.point }));
    await waitFor(() => expect(screen.getByText("1 个智能选区")).toBeTruthy());
    expect(bitmap).toHaveBeenCalledTimes(1);
    expect(bitmap.mock.calls[0][0]).toMatchObject({ width: 2, height: 1 });
    expect([bitmap.mock.calls[0][0].data[3], bitmap.mock.calls[0][0].data[7]]).toEqual([255, 0]);
  });

  it("[SMART-02] cancels a loading worker and falls back to brush on load error", async () => {
    fakeBitmapEnv();
    render(<HexRecolorDialog result={makeResult()} onClose={vi.fn()} onSubmit={vi.fn(async () => {})} />);
    await userEvent.click(screen.getByRole("button", { name: "智能点选" }));
    await userEvent.click(screen.getByRole("button", { name: "取消加载" }));
    expect(FakeSmartWorker.instances[0].terminated).toBe(true);
    expect(screen.getByRole("button", { name: "画笔" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "智能点选" }));
    const second = FakeSmartWorker.instances[1];
    act(() => second.emit({ type: "error", message: "model load failed" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("model load failed"));
    expect(screen.getByRole("button", { name: "画笔" }).getAttribute("aria-pressed")).toBe("true");
    expect(second.terminated).toBe(true);
  });

  it("[SMART-03] a failed point selection keeps the model ready for another try and falls back to brush", async () => {
    fakeBitmapEnv();
    render(<HexRecolorDialog result={makeResult()} onClose={vi.fn()} onSubmit={vi.fn(async () => {})} />);
    await userEvent.click(screen.getByRole("button", { name: "智能点选" }));
    const worker = FakeSmartWorker.instances[0];
    act(() => worker.emit({ type: "ready" }));
    await userEvent.click(screen.getByRole("button", { name: "模拟智能点选" }));
    const requestId = worker.messages.find((message) => message.type === "select")!.requestId;
    act(() => worker.emit({ type: "error", requestId, message: "没有识别到明显的物体" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("没有识别到明显的物体"));
    expect(worker.terminated).toBe(false);
    expect(screen.getByRole("button", { name: "画笔" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "智能点选" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(FakeSmartWorker.instances).toHaveLength(1);
  });

  it("[EDIT-09b] color picker has a native swatch and fills the hex field", () => {
    render(<HexRecolorDialog result={makeResult()} onClose={vi.fn()} onSubmit={vi.fn(async () => {})} />);
    const picker = screen.getByLabelText("目标色取色器") as HTMLInputElement;
    const hex = screen.getByLabelText("十六进制色值") as HTMLInputElement;
    expect(picker.getAttribute("type")).toBe("color");
    fireEvent.change(picker, { target: { value: "#00ff00" } });
    expect(picker.value.toLowerCase()).toBe("#00ff00");
    expect(picker.getAttribute("title")).toBe("#00FF00");
    expect(hex.value).toBe("#00FF00");
  });
});
