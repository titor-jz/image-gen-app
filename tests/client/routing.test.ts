import { describe, expect, it } from "vitest";
import type { ApiProfile } from "@/lib/client/storage";
import type { ModelCatalogEntry } from "@/lib/client/catalog";
import { reconcileSelectedModel, resolveActiveRoute, resolveNodeB } from "@/lib/client/routing";

function profile(id: string, patch: Partial<ApiProfile> = {}): ApiProfile {
  return { id, name: `节点 ${id}`, baseUrl: "https://relay.example/v1", apiKey: "sk-test", proxyUrl: "", ...patch };
}

function entry(modelId: string, nodeIds: string[]): ModelCatalogEntry {
  return { modelId, name: modelId, nodes: nodeIds.map((nodeId) => ({ nodeId, nodeName: `节点 ${nodeId}` })) };
}

describe("resolveActiveRoute", () => {
  it("returns the active node without a route suffix when it offers the model", () => {
    const profiles = [profile("a"), profile("b")];
    const catalog = [entry("m1", ["a", "b"])];
    const route = resolveActiveRoute(profiles, catalog, "a", "m1");
    expect(route?.node).toEqual(profiles[0]);
    expect(route?.nodeName).toBe("节点 a");
    expect(route?.routedFromNodeName).toBeUndefined();
    expect(route && "routedFromNodeName" in route).toBe(false);
  });

  it("reroutes to the first configured catalog node that has the model and names the source", () => {
    const profiles = [profile("a"), profile("b"), profile("c")];
    const catalog = [entry("m1", ["b", "c"])];
    const route = resolveActiveRoute(profiles, catalog, "a", "m1");
    expect(route?.node.id).toBe("b");
    expect(route?.nodeName).toBe("节点 b");
    expect(route?.routedFromNodeName).toBe("节点 a");
  });

  it("skips catalog nodes whose profile is missing or unconfigured", () => {
    const profiles = [profile("a"), profile("empty", { apiKey: "" }), profile("nobase", { baseUrl: "" }), profile("ok")];
    const catalog = [entry("m1", ["ghost", "empty", "nobase", "ok"])];
    expect(resolveActiveRoute(profiles, catalog, "a", "m1")?.node.id).toBe("ok");
  });

  it("keeps the active node when the model is not listed in the catalog (custom model)", () => {
    const profiles = [profile("a"), profile("b")];
    const catalog = [entry("m1", ["b"])];
    const route = resolveActiveRoute(profiles, catalog, "a", "my-custom-model");
    expect(route?.node.id).toBe("a");
    expect(route?.routedFromNodeName).toBeUndefined();
    const empty = resolveActiveRoute(profiles, [], "a", "m1");
    expect(empty?.node.id).toBe("a");
    expect(empty?.routedFromNodeName).toBeUndefined();
  });

  it("returns null when there are no profiles", () => {
    expect(resolveActiveRoute([], [entry("m1", ["a"])], "a", "m1")).toBeNull();
    expect(resolveActiveRoute([], [], null, "m1")).toBeNull();
  });

  it("uses the 未命名节点 fallback for blank names", () => {
    const profiles = [profile("a", { name: "  " }), profile("b", { name: "备用" })];
    expect(resolveActiveRoute(profiles, [], "a", "m")?.nodeName).toBe("未命名节点");
    const route = resolveActiveRoute(profiles, [entry("m", ["b"])], "a", "m");
    expect(route?.routedFromNodeName).toBe("未命名节点");
  });
});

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
