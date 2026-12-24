// @vitest-environment happy-dom
import * as React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  MaskCanvasEditor: ({ onDraftChange }: { onDraftChange: (next: MaskDraft) => void }) => (
    <button type="button" onClick={() => onDraftChange({ width: 100, height: 100, redo: [], shapes: [{ kind: "rect", x0: 0.1, y0: 0.1, x1: 0.5, y1: 0.5 }] })}>
      模拟选一个对象
    </button>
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
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("HexRecolorDialog", () => {
  it("[EDIT-09] validates HEX, submits exact normalized color with mask, and closes", async () => {
    const onSubmit = vi.fn(async (_mask: Blob, _instruction: string, _note: string) => {});
    const onClose = vi.fn();
    render(<HexRecolorDialog result={makeResult()} onClose={onClose} onSubmit={onSubmit} />);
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
