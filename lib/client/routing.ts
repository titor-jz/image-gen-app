import type { ApiProfile } from "@/lib/client/storage";
import type { ModelCatalogEntry } from "@/lib/client/catalog";
import { bananaModelTier, isBananaImageModel, isGptImageModel, nodeKindForMode, supportsOutputFormat, type GenerateMode, type OutputFormat } from "@/lib/core/rules";

/**
 * Models reported by this node only; never fall back to another node's catalog.
 * A catalog with no node associations is the deliberate all-failed fallback and
 * stays available as a generic default, as it was before node-scoped filtering.
 */
export function catalogForNode(catalog: ModelCatalogEntry[], nodeId: string | null | undefined): ModelCatalogEntry[] {
  const id = nodeId?.trim();
  if (!id) return [];
  const scoped = catalog.filter((entry) => entry.nodes.some((node) => node.nodeId === id));
  if (scoped.length > 0) return scoped;
  return catalog.length > 0 && catalog.every((entry) => entry.nodes.length === 0) ? catalog : [];
}

/** A typed node is usable only in its own mode; untyped legacy nodes stay compatible with both. */
export function profileMatchesMode(profile: ApiProfile, mode: GenerateMode): boolean {
  return !profile.kind || profile.kind === nodeKindForMode(mode);
}
export function resolveActiveProfileForMode(profiles: ApiProfile[], activeId: string | null, mode: GenerateMode): ApiProfile | null {
  const profile = profiles.find((item) => item.id === activeId) ?? null;
  return profile && profileMatchesMode(profile, mode) ? profile : null;
}
export function catalogForActiveMode(catalog: ModelCatalogEntry[], profiles: ApiProfile[], activeId: string | null, mode: GenerateMode): ModelCatalogEntry[] {
  return resolveActiveProfileForMode(profiles, activeId, mode) ? catalogForNode(catalog, activeId) : [];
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
export function reconcileSelectedModel(catalog: ModelCatalogEntry[], selected: string, loading: boolean, mode: GenerateMode, outputFormat: OutputFormat = "static"): string {
  if (loading) return selected;
  const candidates = catalog.filter((entry) => (mode === "banana" ? isBananaImageModel(entry.modelId) : isGptImageModel(entry.modelId)) && supportsOutputFormat(entry.modelId, outputFormat));
  if (candidates.length === 0) return "";
  if (candidates.some((entry) => entry.modelId === selected)) return selected;
  if (mode === "banana") {
    const full = candidates.find((entry) => bananaModelTier(entry.modelId) === "full");
    if (full) return full.modelId;
  }
  return candidates[0].modelId;
}
