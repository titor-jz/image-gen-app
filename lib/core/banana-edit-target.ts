import { bananaModelTier } from "./rules";

/** A user-visible Nano Banana node/model pair that edits an unrelated source image. */
export type BananaEditTarget = { nodeId: string; nodeName: string; model: string; modelName: string };
export type BananaEditCatalogEntry = { modelId: string; name: string; nodes: ReadonlyArray<{ nodeId: string; nodeName: string }> };
export type BananaEditProfile = { id: string; name: string; baseUrl: string; apiKey: string };

export function bananaEditTargetKey(target: Pick<BananaEditTarget, "nodeId" | "model">): string {
  return `${target.nodeId}::${target.model}`;
}

export function bananaEditTargetLabel(target: BananaEditTarget): string {
  return `${target.nodeName} · ${target.model}`;
}

/** Full-tier banana models on nodes that can actually be called, active node first. */
export function availableBananaEditTargets(catalog: ReadonlyArray<BananaEditCatalogEntry>, profiles: ReadonlyArray<BananaEditProfile>, activeId?: string): BananaEditTarget[] {
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  const seen = new Set<string>();
  const targets: BananaEditTarget[] = [];
  for (const entry of catalog) {
    const model = entry.modelId.trim();
    if (!model || bananaModelTier(model) !== "full") continue;
    for (const node of entry.nodes) {
      const profile = byId.get(node.nodeId);
      if (!profile?.apiKey.trim() || !profile.baseUrl.trim()) continue;
      const target: BananaEditTarget = { nodeId: profile.id, nodeName: profile.name.trim() || node.nodeName.trim() || profile.id, model, modelName: entry.name.trim() || model };
      const key = bananaEditTargetKey(target);
      if (!seen.has(key)) { seen.add(key); targets.push(target); }
    }
  }
  return activeId ? targets.sort((a, b) => Number(b.nodeId === activeId) - Number(a.nodeId === activeId)) : targets;
}
