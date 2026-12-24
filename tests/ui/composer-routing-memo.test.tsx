// @vitest-environment happy-dom
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const generateOptionsRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/components/input/GenerateOptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/input/GenerateOptions")>();
  const ReactModule = await import("react");
  return {
    ...actual,
    GenerateOptions: ReactModule.memo(function CountingGenerateOptions(
      props: Parameters<typeof actual.GenerateOptions>[0],
    ) {
      generateOptionsRenders.count += 1;
      return ReactModule.createElement(actual.GenerateOptions, props);
    }),
  };
});

import { ComposerPanel } from "@/components/app/ComposerPanel";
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

beforeEach(() => {
  resetStoresForTests();
  generateOptionsRenders.count = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("[UI-31] ComposerPanel routing hint stability", () => {
  it("keeps GenerateOptions memoized while typing when the model is auto-routed", () => {
    useConfigStore.setState({
      profiles: [profile("a", "节点 A"), profile("b", "节点 B")],
      activeId: "a",
      catalog: [{ modelId: "gpt-image-2", name: "GPT Image 2", nodes: [{ nodeId: "b", nodeName: "节点 B" }] }],
      catalogLoading: false,
    });
    useSettingsStore.setState({
      prompt: "画",
      model: "gpt-image-2",
      mode: "standard",
      compareMode: false,
      nodeBId: "",
      references: [],
      primaryRefId: null,
    });
    render(<ComposerPanel runtime={makeRuntime()} />);
    expect(document.body.textContent).toContain("没有这个模型，本次将使用");
    const before = generateOptionsRenders.count;
    expect(before).toBeGreaterThan(0);
    const editor = screen.getByRole("combobox", { name: "提示词" });
    fireEvent.change(editor, { target: { value: "画一只猫" } });
    expect(generateOptionsRenders.count).toBe(before);
    fireEvent.change(editor, { target: { value: "画一只橘色的猫" } });
    expect(generateOptionsRenders.count).toBe(before);
  });
});
