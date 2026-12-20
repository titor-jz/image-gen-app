import type { ApiProfile } from "@/lib/client/storage";
import type { ModelCatalogEntry } from "@/lib/client/catalog";
import { bananaModelTier } from "@/lib/core/rules";

export type ResolvedRoute = {
  node: ApiProfile;
  nodeName: string;
  routedFromNodeName?: string;
};

function nodeNameOf(profile: ApiProfile): string {
  return profile.name.trim() || "未命名节点";
}

function isConfigured(profile: ApiProfile): boolean {
  return Boolean(profile.apiKey?.trim() && profile.baseUrl?.trim());
}

/**
 * Model-first routing: keep the active node when it offers the model,
 * otherwise move to the first configured catalog node that does. A model that
 * is absent from the catalog (custom or not loaded) stays on the active node.
 */
export function resolveActiveRoute(
  profiles: ApiProfile[],
  catalog: ModelCatalogEntry[],
  activeId: string | null,
  modelId: string,
): ResolvedRoute | null {
  if (profiles.length === 0) return null;
  const active = profiles.find((profile) => profile.id === activeId) ?? null;
  const entries = catalog.filter((entry) => entry.modelId === modelId);
  if (active && entries.some((entry) => entry.nodes.some((node) => node.nodeId === active.id))) {
    return { node: active, nodeName: nodeNameOf(active) };
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    for (const node of entry.nodes) {
      if (seen.has(node.nodeId)) continue;
      seen.add(node.nodeId);
      if (node.nodeId === active?.id) continue;
      const candidate = profiles.find((profile) => profile.id === node.nodeId);
      if (!candidate || !isConfigured(candidate)) continue;
      const route: ResolvedRoute = { node: candidate, nodeName: nodeNameOf(candidate) };
      if (active) route.routedFromNodeName = nodeNameOf(active);
      return route;
    }
  }
  return active ? { node: active, nodeName: nodeNameOf(active) } : null;
}

/** Resolve the optional node-B override used by compare mode. */
export function resolveNodeB(
  profiles: ApiProfile[],
  nodeBId: string,
  activeId: string | null,
): ApiProfile | null {
  const active = profiles.find((profile) => profile.id === activeId) ?? null;
  const requested = nodeBId.trim();
  if (requested === "" || requested === "active") return active;
  return profiles.find((profile) => profile.id === requested) ?? active;
}

/**
 * Keep a still-available model selection; otherwise fall back to the first
 * catalog model. In banana mode prefer the first full-tier banana model.
 */
export function reconcileSelectedModel(
  catalog: ModelCatalogEntry[],
  selected: string,
  loading: boolean,
  mode: "standard" | "banana",
): string {
  if (loading || catalog.length === 0) return selected;
  if (catalog.some((entry) => entry.modelId === selected)) return selected;
  if (mode === "banana") {
    const full = catalog.find((entry) => bananaModelTier(entry.modelId) === "full");
    if (full) return full.modelId;
  }
  return catalog[0]?.modelId || selected;
}
