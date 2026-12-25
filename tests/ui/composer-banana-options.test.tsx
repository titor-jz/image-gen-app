// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { ComposerPanel } from "@/components/app/ComposerPanel";
import type { GenerateRequest } from "@/lib/client/engine";
import type { BrowserRuntime } from "@/lib/client/runtime";
import { resetStoresForTests, useConfigStore, useSettingsStore, useTaskStore, type ReferenceItem } from "@/lib/client/state";
import { createStorage, type ApiProfile } from "@/lib/client/storage";
import { memoryStorage } from "../helpers/memory-storage";

function profile(id: string, name: string): ApiProfile {
  return { id, name, baseUrl: `https://${id}.example/v1`, apiKey: `key-${id}`, proxyUrl: "" };
}

function makeRuntime(): BrowserRuntime {
  const engine = {
    generate: vi.fn(async () => {}),
    layerReference: vi.fn(async () => {}),
    cancelTask: vi.fn(),
    resumeTask: vi.fn(async () => {}),
    dismissTask: vi.fn(),
  };
  return {
    storage: createStorage(memoryStorage()),
    fetch: vi.fn(),
    db: null,
    engine,
    ready: Promise.resolve(),
    refreshCatalog: vi.fn(async () => {}),
    migration: {
      getState: () => ({ status: "idle" as const, done: 0, total: 0 }),
      subscribe: () => () => {},
      retry: vi.fn(async () => {}),
    },
    dispose: vi.fn(),
  } as unknown as BrowserRuntime;
}

beforeEach(() => { resetStoresForTests(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("ComposerPanel banana layer options", () => {
  it("omits layerCount when layering is off, then sends the chosen 3-layer count and clears transparent", () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A")],
      activeId: "a",
      catalog: [{ modelId: "nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({
      prompt: "画一只猫",
      mode: "banana",
      model: "nano-banana-3",
      compareMode: false,
      nodeBId: "",
      references: [],
      primaryRefId: null,
      bananaTransparent: true,
      bananaSvgLayer: false,
      bananaLayers: false,
      bananaLayerCount: 5,
    });
    const runtime = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    const generate = (runtime.engine as unknown as { generate: ReturnType<typeof vi.fn> }).generate;
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    const offRequest = generate.mock.calls[0][0] as GenerateRequest;
    expect(offRequest.banana.layerCount).toBeUndefined();
    expect(offRequest.banana.transparent).toBe(true);
    generate.mockClear();
    fireEvent.click(screen.getByRole("switch", { name: "生成时分层 关" }));
    expect(useSettingsStore.getState().bananaTransparent).toBe(false);
    expect(useSettingsStore.getState().bananaLayers).toBe(true);
    fireEvent.change(screen.getByLabelText("分层数量"), { target: { value: "3" } });
    expect(useSettingsStore.getState().bananaLayerCount).toBe(3);
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    expect(generate).toHaveBeenCalledTimes(1);
    const onRequest = generate.mock.calls[0][0] as GenerateRequest;
    expect(onRequest.banana.layerCount).toBe(3);
    expect(onRequest.banana.transparent).toBe(false);
    expect(onRequest.banana.svgLayer).toBe(false);
  });
});

describe("ComposerPanel uploaded-reference layering", () => {
  it("[EDIT-19] layers a chosen uploaded reference via the active full-tier banana model and closes immediately", async () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A")], activeId: "a", catalogLoading: false,
      catalog: [{ modelId: "nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
    });
    const reference: ReferenceItem = {
      id: "ref-layer", label: 1, blob: new Blob(["x"], { type: "image/png" }), mime: "image/png", width: 2480, height: 3508,
      sha256: "a".repeat(64), previewUrl: "blob:ref-layer", fileName: "参考图.png",
    };
    useSettingsStore.setState({
      mode: "banana", model: "nano-banana-3", compareMode: false, nodeBId: "", refQuality: "original",
      references: [reference], primaryRefId: null, bananaLayerCount: 5, prompt: "",
    });
    const runtime = makeRuntime();
    const layerReference = vi.fn(() => new Promise<void>(() => {}));
    (runtime.engine as unknown as { layerReference: typeof layerReference }).layerReference = layerReference;
    const user = userEvent.setup();
    render(<ComposerPanel runtime={runtime} />);
    const generateButton = screen.getByRole("button", { name: "生成" });
    const column = generateButton.closest('[data-slot="generate-column"]') as HTMLElement;
    expect(column).toBeTruthy();
    const repaintButton = within(column).getByRole("button", { name: "局部重绘参考图" });
    const layerButton = within(column).getByRole("button", { name: "参考图分层" });
    expect(repaintButton.compareDocumentPosition(generateButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(layerButton.compareDocumentPosition(generateButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(repaintButton.className).toContain("border-[color:var(--inst-accent)]");
    expect(layerButton.className).toContain("bg-[color:var(--inst-accent)]");
    expect(repaintButton.querySelector('[aria-hidden="true"]')?.textContent).toBe("🍌 ");
    await user.click(layerButton);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/会把这张参考图交给香蕉模型（节点 A · nano-banana-3）拆成同画幅的独立图层，原图仍留在参考图条。会再次调用模型并产生额外费用，以你的渠道实际计费为准。 参考图实际尺寸 2480×3508，推荐 4K 档。/)).toBeTruthy();
    expect(within(dialog).getByText(/参考图实际尺寸 2480×3508，推荐 4K 档。/)).toBeTruthy();
    const qualitySelect = within(dialog).getByLabelText("分层清晰度") as HTMLSelectElement;
    expect(qualitySelect.value).toBe("4k");
    await user.selectOptions(qualitySelect, "2k");
    await user.selectOptions(within(dialog).getByLabelText("分层数量"), "3");
    await user.click(within(dialog).getByRole("button", { name: "确认分层" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(layerReference).toHaveBeenCalledWith({ reference, model: "nano-banana-3", count: 3, quality: "2k" });
    expect(layerReference).toHaveBeenCalledTimes(1);
    expect(screen.getByText("1 / 8 张参考")).toBeTruthy();
  });

  it("[EDIT-19] surfaces a layer error toast while keeping the uploaded reference", async () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A")], activeId: "a", catalogLoading: false,
      catalog: [{ modelId: "nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
    });
    const reference: ReferenceItem = {
      id: "ref-fail", label: 1, blob: new Blob(["x"], { type: "image/png" }), mime: "image/png", width: 600, height: 400,
      sha256: "a".repeat(64), previewUrl: "blob:ref-fail", fileName: "参考图.png",
    };
    useSettingsStore.setState({ mode: "banana", model: "nano-banana-3", references: [reference], primaryRefId: null, prompt: "" });
    const runtime = makeRuntime();
    const layerReference = vi.fn(async () => { throw new Error("boom"); });
    (runtime.engine as unknown as { layerReference: typeof layerReference }).layerReference = layerReference;
    const errorToast = vi.spyOn(toast, "error");
    const user = userEvent.setup();
    render(<ComposerPanel runtime={runtime} />);
    await user.click(screen.getByRole("button", { name: "参考图分层" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认分层" }));
    await waitFor(() => expect(errorToast).toHaveBeenCalledWith("分层失败，参考图已保留", { description: "boom" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("1 / 8 张参考")).toBeTruthy();
  });

  it("[EDIT-20] opens repaint directly for the only reference without a selection dialog", async () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A")], activeId: "a", catalogLoading: false,
      catalog: [{ modelId: "nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
    });
    const reference: ReferenceItem = {
      id: "ref-direct", label: 1, blob: new Blob(["x"], { type: "image/png" }), mime: "image/png", width: 600, height: 400,
      sha256: "a".repeat(64), previewUrl: "blob:ref-direct", fileName: "参考图.png",
    };
    useSettingsStore.setState({ mode: "banana", model: "nano-banana-3", references: [reference], primaryRefId: null, prompt: "" });
    const user = userEvent.setup();
    render(<ComposerPanel runtime={makeRuntime()} />);
    await user.click(screen.getByRole("button", { name: "局部重绘参考图" }));
    expect(useTaskStore.getState().repaintReferenceId).toBe("ref-direct");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("[EDIT-21] keeps both reference edits visible and disabled with an upload hint when no reference exists", () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A")], activeId: "a", catalogLoading: false,
      catalog: [{ modelId: "nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
    });
    useSettingsStore.setState({ mode: "banana", model: "nano-banana-3", references: [], primaryRefId: null, prompt: "" });
    render(<ComposerPanel runtime={makeRuntime()} />);
    const repaint = screen.getByRole("button", { name: "局部重绘参考图" }) as HTMLButtonElement;
    const layer = screen.getByRole("button", { name: "参考图分层" }) as HTMLButtonElement;
    expect(repaint.disabled).toBe(true);
    expect(layer.disabled).toBe(true);
    expect(repaint.getAttribute("aria-describedby")).toBe("reference-edit-limit");
    expect(screen.getByText("重绘 / 分层一次只支持 1 张参考图，请先上传 1 张参考图。")).toBeTruthy();
    expect(screen.getByText(/香蕉模式默认「原图直传」/)).toBeTruthy();
  });

  it("[EDIT-20] disables both reference edits with a hint while more than one reference exists", async () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A")], activeId: "a", catalogLoading: false,
      catalog: [{ modelId: "nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
    });
    const refs: ReferenceItem[] = [
      { id: "ref-one", label: 1, blob: new Blob(["x"], { type: "image/png" }), mime: "image/png", width: 600, height: 400, sha256: "a".repeat(64), previewUrl: "blob:ref-one", fileName: "参考图.png" },
      { id: "ref-two", label: 2, blob: new Blob(["y"], { type: "image/png" }), mime: "image/png", width: 600, height: 400, sha256: "b".repeat(64), previewUrl: "blob:ref-two", fileName: "另一张.png" },
    ];
    useSettingsStore.setState({ mode: "banana", model: "nano-banana-3", references: refs, primaryRefId: null, prompt: "" });
    render(<ComposerPanel runtime={makeRuntime()} />);
    const repaint = screen.getByRole("button", { name: "局部重绘参考图" }) as HTMLButtonElement;
    const layer = screen.getByRole("button", { name: "参考图分层" }) as HTMLButtonElement;
    expect(repaint.disabled).toBe(true);
    expect(layer.disabled).toBe(true);
    expect(repaint.getAttribute("aria-describedby")).toBe("reference-edit-limit");
    expect(screen.getByText("重绘 / 分层一次只支持 1 张参考图（当前 2 张），请先删除多余参考图。")).toBeTruthy();
    useSettingsStore.setState({ references: [refs[0]] });
    await waitFor(() => expect((screen.getByRole("button", { name: "参考图分层" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText("重绘 / 分层一次只支持 1 张参考图（当前 2 张），请先删除多余参考图。")).toBeNull();
  });

  it("[EDIT-19] hides the reference-layer entry for basic-tier banana models", () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A")], activeId: "a", catalogLoading: false,
      catalog: [
        { modelId: "nano-banana-2", name: "Nano Banana 2", nodes: [{ nodeId: "a", nodeName: "节点 A" }] },
        { modelId: "nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "节点 A" }] },
      ],
    });
    const reference: ReferenceItem = {
      id: "ref-basic", label: 1, blob: new Blob(["x"], { type: "image/png" }), mime: "image/png", width: 600, height: 400,
      sha256: "a".repeat(64), previewUrl: "blob:ref-basic", fileName: "参考图.png",
    };
    useSettingsStore.setState({ mode: "banana", model: "nano-banana-2", references: [reference], primaryRefId: null, prompt: "" });
    render(<ComposerPanel runtime={makeRuntime()} />);
    expect(screen.queryByRole("button", { name: "参考图分层" })).toBeNull();
    expect(screen.queryByRole("button", { name: "局部重绘参考图" })).toBeNull();
  });
});

describe("ComposerPanel banana summary", () => {
  it("shows 1 张 in banana mode even when the stored n is stale", () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A")],
      activeId: "a",
      catalog: [{ modelId: "nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({
      prompt: "画一只猫",
      mode: "banana",
      model: "nano-banana-3",
      n: 4,
      compareMode: false,
      nodeBId: "",
      references: [],
      primaryRefId: null,
    });
    render(<ComposerPanel runtime={makeRuntime()} />);
    expect(screen.queryByText("张数")).toBeNull();
    expect(screen.queryByText("4 张")).toBeNull();
    expect(screen.getByText("1 张")).toBeTruthy();
  });
});
