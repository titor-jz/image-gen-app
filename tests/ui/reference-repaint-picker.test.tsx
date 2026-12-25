// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReferenceRepaintPicker } from "@/components/overlays/ReferenceRepaintPicker";
import { useSettingsStore, type ReferenceItem } from "@/lib/client/state";

afterEach(() => { cleanup(); document.body.style.overflow = ""; });

const refs: ReferenceItem[] = [{ id: "a", label: 1, blob: new File(["x"], "a.png", { type: "image/png" }), mime: "image/png", width: 10, height: 10, sha256: "h", previewUrl: "blob:a", fileName: "a.png" }];

describe("ReferenceRepaintPicker", () => {
  it("[EDIT-09] picks a reference with a keyboard button and lets the user upload", async () => {
    const onPick = vi.fn();
    render(<ReferenceRepaintPicker open references={refs} onClose={vi.fn()} onPick={onPick} onAddFiles={vi.fn()} />);
    const pick = screen.getByRole("button", { name: "对参考图 1 局部重绘" });
    await userEvent.click(pick);
    expect(onPick).toHaveBeenCalledWith("a");
    expect(screen.getByRole("button", { name: "上传新参考图" })).toBeTruthy();
  });

  it("[EDIT-09] shows an empty hint when there are no references", () => {
    render(<ReferenceRepaintPicker open references={[]} onClose={vi.fn()} onPick={vi.fn()} onAddFiles={vi.fn()} />);
    expect(screen.getByText("还没有参考图，先上传一张。")).toBeTruthy();
  });

  it("[EDIT-20] goes straight to confirmation when given the only reference", async () => {
    const onLayer = vi.fn();
    const onClose = vi.fn();
    render(<ReferenceRepaintPicker open references={refs} onClose={onClose} onPick={vi.fn()} onAddFiles={vi.fn()} onLayer={onLayer} singleReference={refs[0]} layerTargetLabel="节点 A · nano-banana-3" />);
    expect(screen.getByText("确认对参考图分层？")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "对参考图 1 分层" })).toBeNull();
    expect(screen.getByLabelText("分层数量")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onLayer).not.toHaveBeenCalled();
  });

  it("[EDIT-19] picks a reference for layering, cancels safely, then confirms the chosen count and target", async () => {
    const previous = useSettingsStore.getState().bananaLayerCount;
    useSettingsStore.setState({ bananaLayerCount: 4 });
    const onLayer = vi.fn();
    const onClose = vi.fn();
    try {
      render(<ReferenceRepaintPicker open references={refs} onClose={onClose} onPick={vi.fn()} onAddFiles={vi.fn()} onLayer={onLayer} layerTargetLabel="节点 A · nano-banana-3" />);
      expect(screen.getByText("选择参考图做分层")).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "对参考图 1 分层" }));
      expect(screen.getByText("确认对参考图分层？")).toBeTruthy();
      expect(screen.getByText("会把这张参考图交给香蕉模型（节点 A · nano-banana-3）拆成同画幅的独立图层，原图仍留在参考图条。会再次调用模型并产生额外费用，以你的渠道实际计费为准。")).toBeTruthy();
      expect(screen.getByText("确认后会调用香蕉模型（节点 A · nano-banana-3），额外计费")).toBeTruthy();
      const select = screen.getByLabelText("分层数量") as HTMLSelectElement;
      expect(select.value).toBe("4");
      await userEvent.selectOptions(select, "3");
      expect(onLayer).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(onLayer).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText("选择参考图做分层")).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "对参考图 1 分层" }));
      await userEvent.click(screen.getByRole("button", { name: "确认分层" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onLayer).toHaveBeenCalledWith("a", 3);
    } finally {
      useSettingsStore.setState({ bananaLayerCount: previous });
    }
  });
});
