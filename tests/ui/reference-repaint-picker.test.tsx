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
    const previous = useSettingsStore.getState().refQuality;
    useSettingsStore.setState({ refQuality: "original" });
    const onLayer = vi.fn();
    const onClose = vi.fn();
    render(<ReferenceRepaintPicker open references={refs} onClose={onClose} onPick={vi.fn()} onAddFiles={vi.fn()} onLayer={onLayer} singleReference={refs[0]} layerTargetLabel="节点 A · nano-banana-3" />);
    expect(screen.getByText("确认对参考图分层？")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "对参考图 1 分层" })).toBeNull();
    expect(screen.getByLabelText("分层数量")).toBeTruthy();
    expect((screen.getByLabelText("分层清晰度") as HTMLSelectElement).value).toBe("1k");
    expect((screen.getByRole("option", { name: "4K" }) as HTMLOptionElement).disabled).toBe(true);
    expect((screen.getByRole("option", { name: "2K" }) as HTMLOptionElement).disabled).toBe(true);
    expect(screen.getByText(/参考图实际尺寸 10×10，推荐 1K 档。分层清晰度最高可选推荐档，不能选更高档，可手动降档。/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onLayer).not.toHaveBeenCalled();
    useSettingsStore.setState({ refQuality: previous });
  });

  it("[EDIT-22] recommends 4K from large reference dimensions and allows downgrading to 2K", async () => {
    const previous = useSettingsStore.getState().refQuality;
    const tall = { ...refs[0], width: 2480, height: 3508 };
    const onLayer = vi.fn();
    useSettingsStore.setState({ refQuality: "original" });
    try {
      render(<ReferenceRepaintPicker open references={[tall]} onClose={vi.fn()} onPick={vi.fn()} onAddFiles={vi.fn()} onLayer={onLayer} singleReference={tall} layerTargetLabel="节点 A · nano-banana-3" />);
      expect(screen.getByText(/参考图实际尺寸 2480×3508，推荐 4K 档。/)).toBeTruthy();
      const quality = screen.getByLabelText("分层清晰度") as HTMLSelectElement;
      expect(quality.value).toBe("4k");
      expect((screen.getByRole("option", { name: "4K" }) as HTMLOptionElement).disabled).toBe(false);
      expect((screen.getByRole("option", { name: "2K" }) as HTMLOptionElement).disabled).toBe(false);
      await userEvent.selectOptions(quality, "2k");
      await userEvent.click(screen.getByRole("button", { name: "确认分层" }));
      expect(onLayer).toHaveBeenCalledWith("a", 5, "2k");
    } finally {
      useSettingsStore.setState({ refQuality: previous });
    }
  });

  it("[EDIT-22] warns when the reference was compressed and recommends from its actual size", () => {
    const previous = useSettingsStore.getState().refQuality;
    const compressed = { ...refs[0], width: 724, height: 1024 };
    useSettingsStore.setState({ refQuality: "auto" });
    try {
      render(<ReferenceRepaintPicker open references={[compressed]} onClose={vi.fn()} onPick={vi.fn()} onAddFiles={vi.fn()} onLayer={vi.fn()} singleReference={compressed} layerTargetLabel="节点 A · nano-banana-3" />);
      expect(screen.getByText(/当前参考图 724×1024，推荐 1K 档。分层清晰度最高可选推荐档，不能选更高档，可手动降档。参考图清晰度不是「原图直传」，可能已被压缩。要按原图质量分层，请改选「原图直传」并重新上传。/)).toBeTruthy();
      expect((screen.getByLabelText("分层清晰度") as HTMLSelectElement).value).toBe("1k");
      expect((screen.getByRole("option", { name: "4K" }) as HTMLOptionElement).disabled).toBe(true);
      expect((screen.getByRole("option", { name: "2K" }) as HTMLOptionElement).disabled).toBe(true);
    } finally {
      useSettingsStore.setState({ refQuality: previous });
    }
  });

  it("[EDIT-24] caps a 2K reference at 2K and keeps 1K selectable", () => {
    const previous = useSettingsStore.getState().refQuality;
    const medium = { ...refs[0], width: 1448, height: 2048 };
    useSettingsStore.setState({ refQuality: "original" });
    try {
      render(<ReferenceRepaintPicker open references={[medium]} onClose={vi.fn()} onPick={vi.fn()} onAddFiles={vi.fn()} onLayer={vi.fn()} singleReference={medium} layerTargetLabel="节点 A · nano-banana-3" />);
      expect((screen.getByLabelText("分层清晰度") as HTMLSelectElement).value).toBe("2k");
      expect((screen.getByRole("option", { name: "4K" }) as HTMLOptionElement).disabled).toBe(true);
      expect((screen.getByRole("option", { name: "2K" }) as HTMLOptionElement).disabled).toBe(false);
      expect((screen.getByRole("option", { name: "1K" }) as HTMLOptionElement).disabled).toBe(false);
    } finally {
      useSettingsStore.setState({ refQuality: previous });
    }
  });

  it("[EDIT-23] updates the layering time estimate with count and chosen quality, and uses the one measured combination", async () => {
    const previousRef = useSettingsStore.getState().refQuality; const previousCount = useSettingsStore.getState().bananaLayerCount;
    const tall = { ...refs[0], width: 2480, height: 3508 };
    useSettingsStore.setState({ refQuality: "original", bananaLayerCount: 5 });
    try {
      render(<ReferenceRepaintPicker open references={[tall]} onClose={vi.fn()} onPick={vi.fn()} onAddFiles={vi.fn()} onLayer={vi.fn()} singleReference={tall} layerTargetLabel="节点 A · nano-banana-3" />);
      expect(screen.getByText(/预计耗时：约 6–10 分钟（5 层 4K；仅 3 层 1K 实测约 105 秒，其他组合未实测/)).toBeTruthy();
      await userEvent.selectOptions(screen.getByLabelText("分层清晰度"), "2k");
      expect(screen.getByText(/预计耗时：约 4–6 分钟（5 层 2K；/)).toBeTruthy();
      await userEvent.selectOptions(screen.getByLabelText("分层数量"), "3");
      expect(screen.getByText(/预计耗时：约 3–4 分钟（3 层 2K；/)).toBeTruthy();
      await userEvent.selectOptions(screen.getByLabelText("分层清晰度"), "1k");
      expect(screen.getByText("预计耗时：约 2 分钟（3 层 1K 实测约 105 秒，以上游实际为准）。")).toBeTruthy();
      await userEvent.selectOptions(screen.getByLabelText("分层数量"), "4");
      expect(screen.getByText(/预计耗时：约 2–3 分钟（4 层 1K；/)).toBeTruthy();
    } finally {
      useSettingsStore.setState({ refQuality: previousRef, bananaLayerCount: previousCount });
    }
  });

  it("[EDIT-19] picks a reference for layering, cancels safely, then confirms the chosen count and target", async () => {
    const previous = useSettingsStore.getState().bananaLayerCount; const previousRef = useSettingsStore.getState().refQuality;
    useSettingsStore.setState({ bananaLayerCount: 4, refQuality: "original" });
    const onLayer = vi.fn();
    const onClose = vi.fn();
    try {
      render(<ReferenceRepaintPicker open references={refs} onClose={onClose} onPick={vi.fn()} onAddFiles={vi.fn()} onLayer={onLayer} layerTargetLabel="节点 A · nano-banana-3" />);
      expect(screen.getByText("选择参考图做分层")).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "对参考图 1 分层" }));
      expect(screen.getByText("确认对参考图分层？")).toBeTruthy();
      expect(screen.getByText(/会把这张参考图交给香蕉模型（节点 A · nano-banana-3）拆成同画幅的独立图层，原图仍留在参考图条。会再次调用模型并产生额外费用，以你的渠道实际计费为准。 参考图实际尺寸 10×10，推荐 1K 档。/)).toBeTruthy();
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
      expect(onLayer).toHaveBeenCalledWith("a", 3, "1k");
    } finally {
      useSettingsStore.setState({ bananaLayerCount: previous, refQuality: previousRef });
    }
  });
});
