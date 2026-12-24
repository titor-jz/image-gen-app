import { describe, expect, it } from "vitest";
import type { ApiProfile } from "@/lib/client/storage";
import type { ModelCatalogEntry } from "@/lib/client/catalog";
import { reconcileSelectedModel, resolveNodeB } from "@/lib/client/routing";

function profile(id: string, patch: Partial<ApiProfile> = {}): ApiProfile {
  return { id, name: `节点 ${id}`, baseUrl: "https://relay.example/v1", apiKey: "sk-test", proxyUrl: "", ...patch };
}

function entry(modelId: string, nodeIds: string[]): ModelCatalogEntry {
  return { modelId, name: modelId, nodes: nodeIds.map((nodeId) => ({ nodeId, nodeName: `节点 ${nodeId}` })) };
}

describe("resolveNodeB", () => {
  it("maps empty and active to the active profile, by id to that profile, and unknown ids fall back", () => {
    const profiles = [profile("a"), profile("b")];
    expect(resolveNodeB(profiles, "", "a")?.id).toBe("a");
    expect(resolveNodeB(profiles, "active", "a")?.id).toBe("a");
    expect(resolveNodeB(profiles, "b", "a")?.id).toBe("b");
    expect(resolveNodeB(profiles, "missing", "a")?.id).toBe("a");
    expect(resolveNodeB(profiles, "b", "missing")?.id).toBe("b");
  });

  it("returns null when neither an id nor an active profile resolves", () => {
    expect(resolveNodeB([], "", null)).toBeNull();
    expect(resolveNodeB([], "active", "a")).toBeNull();
    expect(resolveNodeB([profile("a")], "unknown", null)).toBeNull();
  });
});

describe("reconcileSelectedModel", () => {
  const catalog = [entry("gpt-image-2", ["a"]), entry("nano-banana-2", ["a"]), entry("nano-banana-3", ["b"])];

  it("keeps the selection while loading or when the catalog is empty", () => {
    expect(reconcileSelectedModel(catalog, "missing", true, "standard")).toBe("missing");
    expect(reconcileSelectedModel([], "selected", false, "standard")).toBe("selected");
    expect(reconcileSelectedModel([], "selected", false, "banana")).toBe("selected");
  });

  it("keeps an available selection and falls back to the first catalog entry in standard mode", () => {
    expect(reconcileSelectedModel(catalog, "nano-banana-2", false, "standard")).toBe("nano-banana-2");
    expect(reconcileSelectedModel(catalog, "gone", false, "standard")).toBe("gpt-image-2");
  });

  it("banana falls back preferring the first full-tier banana model", () => {
    expect(reconcileSelectedModel(catalog, "gone", false, "banana")).toBe("nano-banana-3");
    expect(reconcileSelectedModel(catalog, "nano-banana-2", false, "banana")).toBe("nano-banana-2");
    const basicOnly = [entry("gpt-image-2", ["a"]), entry("nano-banana-2", ["a"])];
    expect(reconcileSelectedModel(basicOnly, "gone", false, "banana")).toBe("gpt-image-2");
  });
});
