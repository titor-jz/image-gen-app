// @vitest-environment happy-dom
import * as React from "react";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ComposerPanel } from "@/components/app/ComposerPanel";
import { EngineProvider, useRuntime } from "@/components/app/EngineProvider";
import { Header } from "@/components/app/Header";
import { StudioPage } from "@/components/app/StudioPage";
import { StudioStatus } from "@/components/app/StudioStatus";
import type { Engine } from "@/lib/client/engine";
import type { HistoryRecordV5, ResultMeta } from "@/lib/client/db";
import { restoreHistoryRecord } from "@/lib/client/history-restore";
import * as runtimeModule from "@/lib/client/runtime";
import type { BrowserRuntime } from "@/lib/client/runtime";
import {
  hydrateStores,
  resetStoresForTests,
  useConfigStore,
  useSettingsStore,
  useTaskStore,
  type ReferenceItem,
} from "@/lib/client/state";
import { createStorage, type ApiProfile } from "@/lib/client/storage";
import { MAX_PROMPT_CHARS, SIZES } from "@/lib/core/rules";
import { memoryStorage } from "../helpers/memory-storage";

const toastMock = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toastMock }));

const probeMock = vi.hoisted(() => ({ probeMaxTier: vi.fn() }));
vi.mock("@/lib/client/capabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/capabilities")>();
  return {
    ...actual,
    probeMaxTier: (...args: Parameters<typeof actual.probeMaxTier>) => probeMock.probeMaxTier(...args),
  };
});

const resultGridRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/components/results/ResultGrid", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/results/ResultGrid")>();
  const ReactModule = await import("react");
  return {
    ...actual,
    ResultGrid: ReactModule.memo(function CountingResultGrid(
      props: Parameters<typeof actual.ResultGrid>[0],
    ) {
      resultGridRenders.count += 1;
      return ReactModule.createElement(actual.ResultGrid, props);
    }),
  };
});

const overlayProps = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock("@/components/app/StudioOverlays", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/app/StudioOverlays")>();
  const ReactModule = await import("react");
  return {
    ...actual,
    StudioOverlays: (props: Parameters<typeof actual.StudioOverlays>[0]) => {
      overlayProps.current = props as unknown as Record<string, unknown>;
      return ReactModule.createElement(actual.StudioOverlays, props);
    },
  };
});

const ROOT = process.cwd();

function source(file: string): string {
  return readFileSync(path.resolve(ROOT, file), "utf8");
}

function filesUnder(dir: string): string[] {
  return readdirSync(path.resolve(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(rel) : [rel];
  });
}

function profile(id: string, overrides: Partial<ApiProfile> = {}): ApiProfile {
  return {
    id,
    name: "节点 " + id,
    baseUrl: "https://" + id + ".example/v1",
    apiKey: "key-" + id,
    proxyUrl: "",
    ...overrides,
  };
}

function makeReference(id: string, label: number): ReferenceItem {
  return {
    id,
    label,
    blob: new Blob(["ref-" + id], { type: "image/png" }),
    mime: "image/png",
    width: 16,
    height: 16,
    sha256: "sha-" + id,
    previewUrl: "data:image/png;base64,AAAA",
    fileName: "ref-" + id + ".png",
  };
}

function meta(id: string, overrides: Partial<ResultMeta> = {}): ResultMeta {
  return {
    id,
    imageId: id,
    mime: "image/png",
    prompt: "旧提示词",
    model: "gpt-image-2",
    size: "16:9",
    createdAt: 1,
    ...overrides,
  };
}

function historyRecord(overrides: Partial<HistoryRecordV5> = {}): HistoryRecordV5 {
  return {
    id: "h1",
    params: { prompt: "旧提示词", model: "gpt-image-2" },
    results: [meta("r1")],
    createdAt: 1,
    mode: "standard",
    referenceCount: 0,
    ...overrides,
  };
}

function makeEngine() {
  return {
    generate: vi.fn(async () => {}),
    cancelTask: vi.fn(),
    resumeTask: vi.fn(async () => {}),
    dismissTask: vi.fn(),
    recover: vi.fn(async () => 0),
    replaceResults: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    getState: vi.fn(() => ({ tasks: [], results: [], loading: 0 })),
    dispose: vi.fn(),
    upscale: vi.fn(async () => {}),
    repaint: vi.fn(async () => {}),
    removeResult: vi.fn(),
  };
}

const IDLE_MIGRATION = { status: "idle" as const, done: 0, total: 0 };

function makeRuntime(overrides: Partial<BrowserRuntime> = {}) {
  const engine = makeEngine();
  const runtime: BrowserRuntime = {
    storage: createStorage(memoryStorage()),
    fetch: vi.fn() as unknown as typeof fetch,
    db: {} as unknown as BrowserRuntime["db"],
    engine: engine as unknown as Engine,
    ready: Promise.resolve(),
    refreshCatalog: vi.fn(async () => {}),
    migration: {
      getState: () => IDLE_MIGRATION,
      subscribe: () => () => {},
      retry: vi.fn(async () => {}),
    },
    dispose: vi.fn(),
    ...overrides,
  };
  return { runtime, engine };
}

let readyProbeRuns = 0;
function ReadyProbe() {
  const { runtime, ready, initError } = useRuntime();
  React.useEffect(() => {
    if (ready) readyProbeRuns += 1;
  }, [ready]);
  return (
    <div>
      <span>{ready ? "ready" : "pending"}</span>
      <span>{runtime ? "has-runtime" : "no-runtime"}</span>
      <span>{initError ?? "no-error"}</span>
    </div>
  );
}

beforeEach(() => {
  resetStoresForTests();
  resultGridRenders.count = 0;
  vi.clearAllMocks();
  toastMock.error.mockReset();
  toastMock.info.mockReset();
  toastMock.success.mockReset();
  toastMock.warning.mockReset();
  overlayProps.current = null;
  probeMock.probeMaxTier.mockReset();
  readyProbeRuns = 0;
  window.localStorage.clear();
  document.documentElement.className = "";
  document.documentElement.style.colorScheme = "";
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  document.body.style.overflow = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetStoresForTests();
});

describe("[UI-09][ENG-26] history restore", () => {
  it("applies full settings, preserves result order, replaces engine results and clears transient state", () => {
    useSettingsStore.setState({
      prompt: "draft",
      references: [makeReference("old-ref", 1)],
      primaryRefId: "old-ref",
      model: "old-model",
      quality: "1k",
      size: "auto",
      n: 1,
      outputFormat: "static",
      compareMode: false,
      refQuality: "auto",
      mode: "standard",
    });
    useTaskStore.setState({
      viewerId: "r2",
      repaintResultId: "r2",
      relayLogResultId: "r2",
      historyOpen: true,
      error: "boom",
      errorCode: "GEN_UPSTREAM_FAILED",
    });

    const record = historyRecord({
      mode: "standard",
      referenceCount: 1,
      params: {
        prompt: "旧提示词",
        model: "gpt-image-2",
        modelB: "b-model",
        size: "16:9",
        quality: "4k",
        n: 3,
        outputFormat: "gif",
        compareMode: true,
        refQuality: "hd",
        images: ["data:image/png;base64,AA"],
        bananaTransparent: true,
        bananaSvgLayer: true,
        bananaBrandColor: "#112233",
        bananaBrandFont: "Inter",
      },
      results: [meta("r2"), meta("r1")],
    });
    const blobs = { r1: new Blob(["1"]), r2: new Blob(["2"]) };
    const replace = vi.fn();
    const out = restoreHistoryRecord(record, blobs, replace);

    expect(out.results.map((r) => r.id)).toEqual(["r2", "r1"]);
    expect(out.results[0].blob).toBe(blobs.r2);
    expect(out.results[1].blob).toBe(blobs.r1);
    expect(out.missingImageIds).toEqual([]);
    expect(out.hadReferenceImages).toBe(true);
    expect(replace).toHaveBeenCalledWith(out.results);

    const s = useSettingsStore.getState();
    expect(s).toMatchObject({
      prompt: "旧提示词",
      mode: "standard",
      model: "gpt-image-2",
      modelB: "b-model",
      size: "16:9",
      quality: "4k",
      n: 3,
      outputFormat: "gif",
      compareMode: true,
      refQuality: "hd",
      references: [],
      primaryRefId: null,
      bananaTransparent: true,
      bananaSvgLayer: true,
      bananaBrandColor: "#112233",
      bananaBrandFont: "Inter",
    });
    const task = useTaskStore.getState();
    expect(task).toMatchObject({
      viewerId: null,
      repaintResultId: null,
      relayLogResultId: null,
      historyOpen: false,
      error: undefined,
      errorCode: undefined,
    });
  });

  it("keeps banana mode single-model and skips missing images", () => {
    const record = historyRecord({
      mode: "banana",
      referenceCount: 1,
      params: {
        prompt: "香蕉",
        model: "gemini-nano-banana-3",
        compareMode: true,
        images: ["data:image/png;base64,AA"],
      },
      results: [meta("a"), meta("b")],
    });
    const replace = vi.fn();
    const out = restoreHistoryRecord(record, { a: new Blob(["a"]) }, replace);
    expect(out.results.map((r) => r.id)).toEqual(["a"]);
    expect(out.missingImageIds).toEqual(["b"]);
    expect(out.hadReferenceImages).toBe(true);
    expect(useSettingsStore.getState().compareMode).toBe(false);
    expect(useSettingsStore.getState().mode).toBe("banana");
  });
});

describe("[UI-32] overlay dynamic imports", () => {
  it("loads heavy overlays with next/dynamic and ssr:false", () => {
    const src = source("components/app/StudioOverlays.tsx");
    expect(src).toContain("next/dynamic");
    expect(src).toContain("ssr: false");
    for (const name of ["HistoryDrawer", "SettingsDialog", "ImageViewer", "RegionRepaintDialog", "RelayLogDialog"]) {
      expect(src).toContain(name);
    }
  });
});

describe("[UI-03] Header", () => {
  it("renders history/theme/settings buttons and writes their state", () => {
    useConfigStore.setState({ profiles: [profile("a", { apiKey: " " })], activeId: "a" });
    render(<Header />);

    expect(screen.queryByText("KEY 就绪")).toBeNull();
    const history = screen.getByRole("button", { name: "历史记录" });
    expect(history.tagName).toBe("BUTTON");
    fireEvent.click(history);
    expect(useTaskStore.getState().historyOpen).toBe(true);

    const settings = screen.getByRole("button", { name: "设置" });
    expect(settings.tagName).toBe("BUTTON");
    fireEvent.click(settings);
    expect(useTaskStore.getState().settingsOpen).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "切换主题" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(window.localStorage.getItem("image-gen-theme")).toBe("dark");

    act(() => {
      useConfigStore.setState({ profiles: [profile("a")] });
    });
    expect(screen.getByText("KEY 就绪")).toBeTruthy();
  });

  it("keeps the 360px tolerant structure with min-w-0 and a hidden sm:inline subtitle", () => {
    render(<Header />);
    const header = screen.getByRole("banner");
    expect(header.textContent).toContain("AI\u00a0IMAGE\u00a0GEN");
    expect(header.textContent).not.toContain("\\u00a0");
    expect(header.className).toContain("min-w-0");
    expect(header.firstElementChild?.className).toContain("min-w-0");
    const subtitle = screen.getByText("智能生图");
    expect(subtitle.className).toContain("hidden");
    expect(subtitle.className).toContain("sm:inline");
    for (const name of ["历史记录", "设置", "切换主题"]) {
      expect(screen.getByRole("button", { name }).className).toContain("shrink-0");
    }
  });
});

describe("[UI-06] settings dialog and shell imports", () => {
  it("opens the real SettingsDialog from the settings button and closes it again", async () => {
    const { runtime } = makeRuntime();
    render(
      <EngineProvider runtime={runtime}>
        <StudioPage />
      </EngineProvider>
    );
    await screen.findByRole("combobox", { name: "提示词" });

    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const dialog = await screen.findByRole("dialog", { name: "设置" }, { timeout: 5000 });
    expect(useTaskStore.getState().settingsOpen).toBe(true);
    expect(dialog).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(useTaskStore.getState().settingsOpen).toBe(false));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull(), { timeout: 5000 });
  });

  it("never imports lib/api-config-context from new app components", () => {
    const files = [...filesUnder("components/app"), ...filesUnder("app")].filter((f) => /\.(tsx|ts)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(source(file), file).not.toContain("api-config-context");
    }
  });
});

describe("[UI-06] ?prompt= prefill", () => {
  it("fills the prompt from the query only when the stored draft is empty", async () => {
    window.history.replaceState(null, "", "/?prompt=abc");
    const { runtime } = makeRuntime();
    const first = render(
      <EngineProvider runtime={runtime}>
        <StudioPage />
      </EngineProvider>
    );
    await waitFor(() => expect(useSettingsStore.getState().prompt).toBe("abc"));
    first.unmount();

    resetStoresForTests();
    useSettingsStore.setState({ prompt: "已有草稿" });
    window.history.replaceState(null, "", "/?prompt=from-url");
    render(
      <EngineProvider runtime={runtime}>
        <StudioPage />
      </EngineProvider>
    );
    await screen.findByRole("combobox", { name: "提示词" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(useSettingsStore.getState().prompt).toBe("已有草稿");
  });
});

describe("[ENG-06] ComposerPanel generate", () => {
  it("does not call the engine and toasts a configuration hint when no node exists", async () => {
    useSettingsStore.setState({ prompt: "画一只猫", model: "gpt-image-2", mode: "standard" });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);

    const generate = screen.getByRole("button", { name: "生成" });
    expect((generate as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(generate);

    expect(engine.generate).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("还没有配置生图节点", {
      description: "请先在「设置」里添加节点和 API Key",
    });
  });

  it("builds the GenerateRequest from the store snapshot", async () => {
    const ref1 = makeReference("ref1", 1);
    const ref2 = makeReference("ref2", 2);
    useConfigStore.setState({
      profiles: [profile("a", { name: "节点 A" }), profile("b", { name: "节点 B" })],
      activeId: "a",
      catalog: [
        {
          modelId: "gpt-image-2",
          name: "GPT Image 2",
          nodes: [
            { nodeId: "a", nodeName: "节点 A" },
            { nodeId: "b", nodeName: "节点 B" },
          ],
        },
        { modelId: "gpt-image-2-mini", name: "GPT Image 2 Mini", nodes: [{ nodeId: "b", nodeName: "节点 B" }] },
      ],
      catalogLoading: false,
    });
    useSettingsStore.setState({
      prompt: "画一只猫",
      model: "gpt-image-2",
      modelB: "gpt-image-2-mini",
      size: "16:9",
      quality: "2k",
      n: 4,
      compareMode: true,
      outputFormat: "static",
      refQuality: "hd",
      nodeBId: "b",
      mode: "standard",
      references: [ref1, ref2],
      primaryRefId: "ref2",
      bananaTransparent: true,
      bananaSvgLayer: true,
      bananaBrandColor: "  #ff0000  ",
      bananaBrandFont: " Inter ",
    });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);

    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() => expect(engine.generate).toHaveBeenCalledTimes(1));

    expect(engine.generate).toHaveBeenCalledWith({
      mode: "standard",
      prompt: "画一只猫",
      model: "gpt-image-2",
      modelB: "gpt-image-2-mini",
      node: { id: "a", name: "节点 A", baseUrl: "https://a.example/v1", proxyUrl: "" },
      nodeB: { id: "b", name: "节点 B", baseUrl: "https://b.example/v1", proxyUrl: "" },
      size: "16:9",
      quality: "2k",
      n: 4,
      compareMode: true,
      outputFormat: "static",
      refQuality: "hd",
      primaryRefLabel: 2,
      references: [
        { label: 1, blob: ref1.blob, mime: "image/png", sha256: "sha-ref1" },
        { label: 2, blob: ref2.blob, mime: "image/png", sha256: "sha-ref2" },
      ],
      banana: { transparent: true, svgLayer: true, brandColor: "#ff0000", brandFont: "Inter" },
    });
  });

  it("[ENG-06] model list only shows the active node and node switch drops the old node model", async () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "GPT 节点" }), profile("b", { name: "Gemini 节点" })],
      activeId: "a",
      catalog: [
        { modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "GPT 节点" }] },
        { modelId: "gemini-nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "b", nodeName: "Gemini 节点" }] },
        { modelId: "gemini-2.5-flash-image", name: "Gemini 2.5 Flash Image", nodes: [{ nodeId: "b", nodeName: "Gemini 节点" }] },
      ],
      catalogLoading: false,
    });
    useSettingsStore.setState({ prompt: "跨节点模型测试", model: "gpt-image-2", mode: "standard", outputFormat: "static", compareMode: false });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    let modelTrigger = screen.getByRole("combobox", { name: "模型" });
    expect(modelTrigger.textContent).toContain("GPT Image 2");
    fireEvent.click(modelTrigger);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["GPT Image 2"]);
    fireEvent.keyDown(modelTrigger, { key: "Escape" });

    act(() => { useConfigStore.setState({ activeId: "b" }); useSettingsStore.setState({ mode: "banana" }); });
    expect(useConfigStore.getState().activeId).toBe("b");
    modelTrigger = screen.getByRole("combobox", { name: "模型" });
    expect(modelTrigger.textContent).toContain("Nano Banana 3");
    expect(modelTrigger.textContent).not.toContain("GPT Image 2");
    fireEvent.click(modelTrigger);
    expect(within(screen.getByRole("listbox", { name: "模型" })).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Nano Banana 3",
      "Gemini 2.5 Flash Image",
    ]);
    fireEvent.keyDown(modelTrigger, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() => expect(engine.generate).toHaveBeenCalledTimes(1));
    const call = (engine.generate as ReturnType<typeof vi.fn>).mock.calls[0][0] as { model: string; mode: string };
    expect(call).toMatchObject({ model: "gemini-nano-banana-3", mode: "banana" });
  });

  it("[ENG-06] resets unsupported GIF to static before generating on a GPT node", async () => {
    const storage = createStorage(memoryStorage());
    storage.writeProfiles([profile("a", { name: "GPT 节点" })]);
    storage.writeActiveId("a");
    await hydrateStores(storage);
    useSettingsStore.getState().setOutputFormat("gif");
    useConfigStore.setState({
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "GPT 节点" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({ prompt: "只支持静图的节点", compareMode: false });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    await waitFor(() => expect(useSettingsStore.getState().outputFormat).toBe("static"));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("GPT Image 2"));
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() => expect(engine.generate).toHaveBeenCalledTimes(1));
    const call = (engine.generate as ReturnType<typeof vi.fn>).mock.calls[0][0] as { model: string; outputFormat: string };
    expect(call).toMatchObject({ model: "gpt-image-2", outputFormat: "static" });
  });

  it("[ENG-06] clears a model from another node and refuses to generate when the active node has no models", async () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "GPT 节点" }), profile("b", { name: "失败的节点" })],
      activeId: "a",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "GPT 节点" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({ prompt: "没有模型的节点", model: "gpt-image-2", mode: "standard", outputFormat: "static", compareMode: false });
    const { runtime, engine } = makeRuntime();
    render(<><ComposerPanel runtime={runtime} /><StudioStatus /></>);
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("GPT Image 2");
    act(() => { useConfigStore.setState({ activeId: "b" }); });
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).not.toContain("GPT Image 2");
    expect(screen.getByLabelText("当前参数").textContent).toContain("模型 未选择");
    expect(screen.getByLabelText("当前参数").textContent).not.toContain("GPT Image 2");
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    expect(engine.generate).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("当前节点没有可用模型", { description: "请检查节点配置或刷新模型列表后重试" });
  });

  it("[ENG-06] refuses a stale model from another node while the catalog is loading", () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "GPT 节点 A" }), profile("b", { name: "GPT 节点 B" })],
      activeId: "b",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "GPT 节点 A" }] }],
      catalogLoading: true,
    });
    useSettingsStore.setState({ prompt: "加载中的跨节点守卫", model: "gpt-image-2", mode: "standard", outputFormat: "static", compareMode: false });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    expect(engine.generate).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("当前节点没有可用模型", { description: "请检查节点配置或刷新模型列表后重试" });
  });

  it("[ENG-06] refuses an unsupported format while the catalog is loading", () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "GPT 节点" })], activeId: "a",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "GPT 节点" }] }], catalogLoading: true,
    });
    useSettingsStore.setState({ prompt: "加载中的格式守卫", model: "gpt-image-2", mode: "standard", outputFormat: "gif", compareMode: false });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    expect(engine.generate).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("当前节点没有可用模型", { description: "请检查节点配置或刷新模型列表后重试" });
  });

  it("[ENG-06] refuses a banana model left selected while the GPT-mode catalog is loading", () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "香蕉节点" })], activeId: "a",
      catalog: [{ modelId: "gemini-nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "a", nodeName: "香蕉节点" }] }], catalogLoading: true,
    });
    useSettingsStore.setState({ prompt: "加载中的家族守卫", model: "gemini-nano-banana-3", mode: "standard", outputFormat: "static", compareMode: false });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    expect(engine.generate).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("当前节点没有可用模型", { description: "请检查节点配置或刷新模型列表后重试" });
  });

  it("accepts reference image drops on the prompt editor and the reference strip without double-adding", async () => {
    const addReferences = vi.fn(async () => ({ errors: [] as string[] }));
    useSettingsStore.setState({
      prompt: "",
      model: "gpt-image-2",
      mode: "standard",
      references: [],
      addReferences,
    });
    useConfigStore.setState({
      profiles: [profile("a", { name: "节点 A" })],
      activeId: "a",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
      catalogLoading: false,
    });
    const { runtime } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    const textarea = screen.getByRole("combobox", { name: "提示词" });
    const promptFile = new File(["prompt-drop"], "prompt-drop.png", { type: "image/png" });
    const promptTransfer = { files: [promptFile], types: ["Files"] };

    expect(fireEvent.dragOver(textarea, { dataTransfer: promptTransfer })).toBe(false);
    expect(fireEvent.drop(textarea, { dataTransfer: promptTransfer })).toBe(false);
    await waitFor(() => expect(addReferences).toHaveBeenCalledWith([promptFile]));

    const stripFile = new File(["strip-drop"], "strip-drop.png", { type: "image/png" });
    const stripTransfer = { files: [stripFile], types: ["Files"] };
    const addButton = screen.getByRole("button", { name: "添加参考图" });
    expect(fireEvent.drop(addButton, { dataTransfer: stripTransfer })).toBe(false);
    await waitFor(() => expect(addReferences).toHaveBeenCalledWith([stripFile]));
    expect(addReferences).toHaveBeenCalledTimes(2);

    // 文本拖拽（选中文字拖入输入框）不能被参考图逻辑劫持。
    expect(
      fireEvent.dragOver(textarea, { dataTransfer: { files: [], types: ["text/plain"] } }),
    ).toBe(true);
  });

  it("uses only the active node and switches to its model instead of keeping the selected model from another node", async () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "节点 A" }), profile("b", { name: "节点 B" })],
      activeId: "a",
      catalog: [
        { modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "节点 A" }, { nodeId: "b", nodeName: "节点 B" }] },
        { modelId: "gemini-nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "b", nodeName: "节点 B" }] },
      ],
      catalogLoading: false,
    });
    useSettingsStore.setState({
      prompt: "画一只猫",
      model: "gemini-nano-banana-3",
      mode: "standard",
      compareMode: false,
      nodeBId: "",
      references: [],
      primaryRefId: null,
    });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("GPT Image 2");

    expect(screen.queryByText(/没有这个模型，本次将使用/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() => expect(engine.generate).toHaveBeenCalledTimes(1));
    const request = (engine.generate as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      model: string;
      node: { id: string; name: string; baseUrl: string; proxyUrl: string };
      nodeB?: unknown;
    };
    expect(request.model).toBe("gpt-image-2");
    expect(request.node).toEqual({ id: "a", name: "节点 A", baseUrl: "https://a.example/v1", proxyUrl: "" });
    expect(request.nodeB).toBeUndefined();
  });

  it("[ENG-06] refuses comparison when B has no usable GPT model", async () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "GPT 节点" }), profile("b", { name: "没有 GPT 的节点" })],
      activeId: "a",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "GPT 节点" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({ prompt: "对比测试", model: "gpt-image-2", modelB: "gpt-image-2", mode: "standard", outputFormat: "static", compareMode: true, nodeBId: "b" });
    const { runtime, engine } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);
    await waitFor(() => expect(useSettingsStore.getState().modelB).toBe(""));
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    expect(engine.generate).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("对比模型不可用", { description: "请为对比线路 B 选择支持当前格式的 GPT 模型" });
  });

  it("[ENG-06] blocks generation when a banana node is selected in GPT mode", async () => {
    useConfigStore.setState({
      profiles: [profile("b", { name: "香蕉节点", kind: "banana" })],
      activeId: "b",
      catalog: [{ modelId: "gemini-nano-banana-3", name: "Nano Banana 3", nodes: [{ nodeId: "b", nodeName: "香蕉节点" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({ prompt: "错配模式", model: "gemini-nano-banana-3", mode: "standard", outputFormat: "static", compareMode: false, nodeBId: "" });
    const { runtime, engine } = makeRuntime();
    render(<><ComposerPanel runtime={runtime} /><StudioStatus /></>);
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).not.toContain("Nano Banana 3");
    expect(screen.getByLabelText("当前参数").textContent).toContain("节点 未选择");
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    expect(engine.generate).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("当前模式没有可用节点", { description: "请选择对应类型的节点，或到设置里添加" });
  });

  it("toasts the optimize endpoint hint instead of invoking an endpoint", async () => {
    useSettingsStore.setState({ prompt: "改得更好", model: "gpt-image-2", mode: "standard" });
    useConfigStore.setState({
      profiles: [],
      activeId: "",
      optimizeConfig: { baseUrl: "", apiKey: "", model: "", proxyUrl: "" },
    });
    const { runtime } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);

    fireEvent.click(screen.getByRole("button", { name: "优化提示词" }));
    expect(toastMock.error).toHaveBeenCalledWith("还没有配置提示词优化接口", {
      description: "请在「设置 → 提示词优化」填写 Base URL 与 API Key，或先配置生图节点",
    });
    expect(runtime.fetch).not.toHaveBeenCalled();
  });

  it("[UI-23] resets the size probe state and toasts when probeMaxTier rejects", async () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "节点 A" })],
      activeId: "a",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({ prompt: "画一只猫", model: "gpt-image-2", mode: "standard" });
    let rejectProbe: ((error: unknown) => void) | undefined;
    probeMock.probeMaxTier.mockImplementation(
      () => new Promise((_resolve, reject) => { rejectProbe = reject; })
    );
    const { runtime } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);

    fireEvent.click(screen.getByRole("button", { name: "探测档位" }));
    fireEvent.click(screen.getByRole("button", { name: "确认？最多 3 次生成" }));
    await waitFor(() => expect(probeMock.probeMaxTier).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "探测中…" })).toBeTruthy();

    rejectProbe?.(new Error("probe blew up"));
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith("探测失败", { description: "probe blew up" })
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "探测档位" })).toBeTruthy());
  });

  it("[UI-23] aborts a running size probe when the active node changes", async () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "节点 A" }), profile("b", { name: "节点 B" })],
      activeId: "a",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({ prompt: "画一只猫", model: "gpt-image-2", mode: "standard" });
    let captured: { signal?: AbortSignal } | undefined;
    let resolveProbe!: (value: { tier: "4k"; status: "supported" } | null) => void;
    probeMock.probeMaxTier.mockImplementation((deps: { signal?: AbortSignal }) => {
      captured = deps;
      return new Promise((resolve) => {
        resolveProbe = resolve;
      });
    });
    const { runtime } = makeRuntime();
    render(<ComposerPanel runtime={runtime} />);

    fireEvent.click(screen.getByRole("button", { name: "探测档位" }));
    fireEvent.click(screen.getByRole("button", { name: "确认？最多 3 次生成" }));
    await waitFor(() => expect(probeMock.probeMaxTier).toHaveBeenCalledTimes(1));
    expect(captured?.signal?.aborted).toBe(false);

    act(() => {
      useConfigStore.setState({ activeId: "b" });
    });
    await waitFor(() => expect(captured?.signal?.aborted).toBe(true));
    resolveProbe({ tier: "4k", status: "supported" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      toastMock.success.mock.calls.some((call) => String(call[0]).includes("该节点最高可用"))
    ).toBe(false);
    expect(screen.getByRole("button", { name: "探测档位" })).toBeTruthy();
  });
});

describe("[UI-31][P-04] prompt typing leaves the result grid alone", () => {
  it("does not re-render ResultGrid while typing into the prompt", async () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "节点 A" })],
      activeId: "a",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({ prompt: "画", model: "gpt-image-2", mode: "standard" });
    useTaskStore.setState({
      results: [{ ...meta("r1"), blob: new Blob(["img"], { type: "image/png" }) }],
    });
    const { runtime } = makeRuntime();
    render(
      <EngineProvider runtime={runtime}>
        <StudioPage />
      </EngineProvider>
    );
    const editor = await screen.findByRole("combobox", { name: "提示词" });
    expect(resultGridRenders.count).toBeGreaterThan(0);
    const before = resultGridRenders.count;
    fireEvent.change(editor, { target: { value: "画一只猫" } });
    fireEvent.change(editor, { target: { value: "画一只橘猫" } });
    expect(resultGridRenders.count).toBe(before);
  });
});

describe("[UI/Status] StudioStatus", () => {
  it("shows mode/model/size/quality/format/count, the active node and prompt count without auto-routing", () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "节点 A" }), profile("b", { name: "节点 B" })],
      activeId: "a",
      catalog: [{ modelId: "gpt-image-2.6-flare", name: "GPT Image 2.6 Flare", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({
      prompt: "五个字符",
      model: "gpt-image-2.6-flare",
      size: "16:9",
      quality: "2k",
      n: 4,
      mode: "standard",
      compareMode: true,
      outputFormat: "gif",
    });
    render(<StudioStatus />);

    const current = screen.getByLabelText("当前参数");
    expect(current.textContent).toContain("GPT 模式");
    expect(current.textContent).not.toContain("🍌");
    expect(current.textContent).toContain("模型 gpt-image-2.6-flare");
    expect(current.textContent).toContain(SIZES.find((s) => s.value === "16:9")!.label);
    expect(current.textContent).toContain("2K");
    expect(current.textContent).toContain("GIF 动图");
    expect(current.textContent).toContain("对比 · 每模型 1 张");
    expect(current.textContent).toContain("节点 节点 A");
    expect(current.textContent).not.toContain("节点 节点 B");
    expect(current.textContent).not.toContain("自动路由");
    expect(current.textContent).toContain("提示词 " + "五个字符".length + " / " + MAX_PROMPT_CHARS);
    expect(screen.queryByTitle(/自动改用/)).toBeNull();
  });

  it("shows banana mode 1K/1 张 and an actionable error block", () => {
    useConfigStore.setState({
      profiles: [profile("a", { name: "节点 A" })],
      activeId: "a",
      catalog: [{ modelId: "gemini-nano-banana-3", name: "Nano Banana", nodes: [{ nodeId: "a", nodeName: "节点 A" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({
      prompt: "香蕉",
      model: "gemini-nano-banana-3",
      size: "1:1",
      quality: "2k",
      mode: "banana",
      compareMode: true,
      bananaSvgLayer: true,
      outputFormat: "static",
    });
    render(<StudioStatus />);

    const current = screen.getByLabelText("当前参数");
    expect(current.textContent).toContain("香蕉模式");
    expect(current.textContent).toContain("🍌 香蕉模式");
    expect(Array.from(current.querySelectorAll('[aria-hidden="true"]')).some((node) => node.textContent === "🍌 ")).toBe(true);
    expect(current.textContent).toContain("1K");
    expect(current.textContent).toContain("1 张");
    expect(current.textContent).toContain("静图");
    expect(current.textContent).not.toContain("自动路由");

    act(() => {
      useTaskStore.setState({
        error: "prompt is too long",
        errorCode: "REQ_PROMPT_TOO_LONG",
      });
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("来源：");
    expect(alert.textContent).toContain("提示：");
    expect(alert.textContent).toContain("prompt is too long");
    expect(alert.textContent).toContain("可以这样改：");
    expect(alert.querySelectorAll("li").length).toBeGreaterThan(0);
    expect(alert.textContent).toContain("只留「主体 + 场景 + 风格」三要素");
  });
});

describe("[UI-03] EngineProvider gating", () => {
  it("shows the loading text until runtime.ready resolves", async () => {
    const pending = new Promise<void>(() => {});
    const { runtime } = makeRuntime({ ready: pending });
    render(
      <EngineProvider runtime={runtime}>
        <StudioPage />
      </EngineProvider>
    );
    expect(screen.getByRole("status").textContent).toContain("正在加载…");
    expect(screen.queryByRole("combobox", { name: "提示词" })).toBeNull();
  });

  it("renders the initError alert when runtime.ready rejects", async () => {
    const { runtime } = makeRuntime({ ready: Promise.reject(new Error("db unavailable")) });
    render(
      <EngineProvider runtime={runtime}>
        <StudioPage />
      </EngineProvider>
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("初始化失败：Error: db unavailable");
  });

  it("settles once in StrictMode with the provided runtime and does not reach for the singleton", async () => {
    const singleton = vi.spyOn(runtimeModule, "getBrowserRuntime");
    const { runtime } = makeRuntime();
    render(
      <React.StrictMode>
        <EngineProvider runtime={runtime}>
          <ReadyProbe />
        </EngineProvider>
      </React.StrictMode>
    );
    await waitFor(() => expect(screen.getByText("ready")).toBeTruthy());
    expect(screen.getByText("has-runtime")).toBeTruthy();
    expect(screen.getByText("no-error")).toBeTruthy();
    await waitFor(() => expect(readyProbeRuns).toBe(1));
    expect(singleton).not.toHaveBeenCalled();
  });
});

describe("[UI-09] History restore flow through StudioPage overlays", () => {
  it("routes onSelectRecord through restoreHistoryRecord and emits exact toasts", async () => {
    const { runtime, engine } = makeRuntime();
    render(
      <EngineProvider runtime={runtime}>
        <StudioPage />
      </EngineProvider>
    );
    await screen.findByRole("combobox", { name: "提示词" });

    expect(overlayProps.current).not.toBeNull();
    const onSelectRecord = overlayProps.current!.onSelectRecord as (
      record: HistoryRecordV5,
      images: Record<string, Blob>
    ) => void;
    expect(typeof onSelectRecord).toBe("function");

    const record = historyRecord({
      referenceCount: 1,
      params: { prompt: "历史的提示词", model: "gpt-image-2", images: ["data:image/png;base64,AA"] },
      results: [meta("keep"), meta("missing")],
    });
    const kept = new Blob(["kept"]);
    act(() => onSelectRecord(record, { keep: kept }));

    expect(engine.replaceResults).toHaveBeenCalledTimes(1);
    expect(engine.replaceResults).toHaveBeenCalledWith([expect.objectContaining({ id: "keep", blob: kept })]);
    expect(toastMock.info).toHaveBeenCalledWith("已恢复提示词和参数", {
      description: "历史记录未保存参考图，请重新上传",
    });
    expect(toastMock.error).toHaveBeenCalledWith("部分历史图片读取失败", {
      description: "1 张图片缺失，已跳过",
    });
    expect(useSettingsStore.getState().prompt).toBe("历史的提示词");
    expect(useTaskStore.getState().historyOpen).toBe(false);
  });
});
