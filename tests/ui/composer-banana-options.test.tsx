// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ComposerPanel } from "@/components/app/ComposerPanel";
import type { GenerateRequest } from "@/lib/client/engine";
import type { BrowserRuntime } from "@/lib/client/runtime";
import { resetStoresForTests, useConfigStore, useSettingsStore } from "@/lib/client/state";
import { createStorage, type ApiProfile } from "@/lib/client/storage";
import { memoryStorage } from "../helpers/memory-storage";

function profile(id: string, name: string): ApiProfile {
  return { id, name, baseUrl: `https://${id}.example/v1`, apiKey: `key-${id}`, proxyUrl: "" };
}

function makeRuntime(): BrowserRuntime {
  const engine = {
    generate: vi.fn(async () => {}),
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
