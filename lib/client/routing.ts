import type { ApiProfile } from "@/lib/client/storage";
import type { ModelCatalogEntry } from "@/lib/client/catalog";
import { bananaModelTier } from "@/lib/core/rules";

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
