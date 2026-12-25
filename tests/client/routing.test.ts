import { describe, expect, it } from "vitest";
import type { ApiProfile } from "@/lib/client/storage";
import type { ModelCatalogEntry } from "@/lib/client/catalog";
import { catalogForActiveMode, catalogForNode, profileMatchesMode, reconcileSelectedModel, resolveActiveProfileForMode, resolveNodeB } from "@/lib/client/routing";

function profile(id: string, patch: Partial<ApiProfile> = {}): ApiProfile {
  return { id, name: `节点 ${id}`, baseUrl: "https://relay.example/v1", apiKey: "sk-test", proxyUrl: "", ...patch };
}

function entry(modelId: string, nodeIds: string[]): ModelCatalogEntry {
  return { modelId, name: modelId, nodes: nodeIds.map((nodeId) => ({ nodeId, nodeName: `节点 ${nodeId}` })) };
}

describe("catalogForNode", () => {
  it("keeps only models reported by the active node and never falls back across nodes", () => {
    const catalog = [entry("gpt-image-2", ["a"]), entry("nano-banana-3", ["b"]), entry("shared", ["a", "b"]), entry("ghost", [])];
    expect(catalogForNode(catalog, "a").map((item) => item.modelId)).toEqual(["gpt-image-2", "shared"]);
    expect(catalogForNode(catalog, "b").map((item) => item.modelId)).toEqual(["nano-banana-3", "shared"]);
    expect(catalogForNode(catalog, "missing")).toEqual([]);
    expect(catalogForNode(catalog, "")).toEqual([]);
    const fallback = [entry("gpt-image-2", [])];
    expect(catalogForNode(fallback, "a")).toEqual(fallback);
    expect(catalogForNode(fallback, "")).toEqual([]);
    expect(catalogForNode([...fallback, ...catalog], "a").map((item) => item.modelId)).toEqual(["gpt-image-2", "shared"]);
  });
});

describe("typed node/mode matching", () => {
  it("rejects typed nodes in the other mode while legacy untyped nodes remain compatible", () => {
    const gpt = profile("g", { kind: "gpt" }), banana = profile("b", { kind: "banana" }), legacy = profile("legacy");
    expect(profileMatchesMode(gpt, "standard")).toBe(true);
    expect(profileMatchesMode(gpt, "banana")).toBe(false);
    expect(profileMatchesMode(banana, "banana")).toBe(true);
    expect(profileMatchesMode(banana, "standard")).toBe(false);
    expect(profileMatchesMode(legacy, "standard")).toBe(true);
    expect(profileMatchesMode(legacy, "banana")).toBe(true);
    const profiles = [gpt, banana, legacy];
    expect(resolveActiveProfileForMode(profiles, "g", "standard")?.id).toBe("g");
    expect(resolveActiveProfileForMode(profiles, "b", "standard")).toBeNull();
    expect(resolveActiveProfileForMode(profiles, "legacy", "banana")?.id).toBe("legacy");
    const catalog = [entry("gpt-image-2", ["g", "legacy"]), entry("nano-banana-3", ["b", "legacy"])];
    expect(catalogForActiveMode(catalog, profiles, "b", "standard")).toEqual([]);
    expect(catalogForActiveMode(catalog, profiles, "g", "standard").map((item) => item.modelId)).toEqual(["gpt-image-2"]);
    expect(catalogForActiveMode(catalog, profiles, "legacy", "banana").map((item) => item.modelId)).toEqual(["gpt-image-2", "nano-banana-3"]);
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

  it("keeps the selection while loading but clears it when the loaded catalog is empty", () => {
    expect(reconcileSelectedModel(catalog, "missing", true, "standard")).toBe("missing");
    expect(reconcileSelectedModel([], "selected", true, "standard")).toBe("selected");
    expect(reconcileSelectedModel([], "selected", false, "standard")).toBe("");
    expect(reconcileSelectedModel([], "selected", false, "banana")).toBe("");
  });

  it("keeps an available GPT selection and drops banana models in GPT mode", () => {
    expect(reconcileSelectedModel(catalog, "gpt-image-2", false, "standard", "static")).toBe("gpt-image-2");
    expect(reconcileSelectedModel(catalog, "nano-banana-2", false, "standard", "static")).toBe("gpt-image-2");
    expect(reconcileSelectedModel(catalog, "gone", false, "standard", "static")).toBe("gpt-image-2");
    expect(reconcileSelectedModel([entry("nano-banana-2", ["a"])], "nano-banana-2", false, "standard", "static")).toBe("");
  });

  it("does not keep a GPT model that cannot produce the selected format", () => {
    expect(reconcileSelectedModel([entry("gpt-image-2", ["a"])], "gpt-image-2", false, "standard", "gif")).toBe("");
    const animatable = [...catalog, entry("gpt-image-2.6-flare", ["a"])];
    expect(reconcileSelectedModel(animatable, "gpt-image-2", false, "standard", "gif")).toBe("gpt-image-2.6-flare");
  });

  it("banana keeps banana models and prefers the first full-tier banana model", () => {
    expect(reconcileSelectedModel(catalog, "gone", false, "banana")).toBe("nano-banana-3");
    expect(reconcileSelectedModel(catalog, "nano-banana-2", false, "banana")).toBe("nano-banana-2");
    const basicOnly = [entry("gpt-image-2", ["a"]), entry("nano-banana-2", ["a"])];
    expect(reconcileSelectedModel(basicOnly, "gone", false, "banana")).toBe("nano-banana-2");
    expect(reconcileSelectedModel([entry("gpt-image-2", ["a"])], "gpt-image-2", false, "banana")).toBe("");
  });
});
