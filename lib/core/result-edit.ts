import { bananaModelTier } from "./rules";

export type ResultEditGate = "ready" | "needs-gemini-key" | "unsupported-model" | "unsupported-format" | "missing-node";

export type ResultEditGateInput = {
  model: string;
  mime: string;
  nodeId?: string;
  activeId: string;
  nodes: ReadonlyArray<{ id: string; hasKey: boolean }>;
};

export function resultEditGate(input: ResultEditGateInput): ResultEditGate {
  if (input.mime === "image/svg+xml") return "unsupported-format";
  if (bananaModelTier(input.model) !== "full") return "unsupported-model";
  const node = input.nodes.find((item) => item.id === (input.nodeId || input.activeId));
  if (!node) return "missing-node";
  if (!node.hasKey) return "needs-gemini-key";
  return "ready";
}

export function normalizeHexColor(value: string): string | null {
  const trimmed = value.trim();
  return /^#[0-9a-f]{6}$/i.test(trimmed) ? trimmed.toUpperCase() : null;
}

export function buildRecolorPrompt(hex: string, objectName?: string): string {
  const color = normalizeHexColor(hex);
  if (!color) throw new Error("Invalid HEX color");
  const name = objectName?.trim();
  const target = name ? `「${name}」` : "蒙版选中的对象";
  return `将${target}重新上色为 ${color}；严格使用该十六进制色值，保留原有光影、材质、形状与背景，只修改蒙版内区域。`;
}

export type RelayLogAccessInput = {
  nodeId?: string;
  activeId: string;
  nodes: ReadonlyArray<{ id: string; hasAccessToken: boolean }>;
};

export function hasRelayLogAccess(input: RelayLogAccessInput): boolean {
  const targetId = input.nodeId || input.activeId;
  return input.nodes.some((item) => item.id === targetId && item.hasAccessToken);
}
