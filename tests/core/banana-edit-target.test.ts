import { describe, expect, it } from "vitest";
import { availableBananaEditTargets, bananaEditTargetKey, bananaEditTargetLabel } from "@/lib/core/banana-edit-target";

const profiles = [
  { id: "gpt", name: "ChatGPT 节点", baseUrl: "https://gpt.example/v1", apiKey: "g-key" },
  { id: "banana", name: "香蕉节点", baseUrl: "https://banana.example/v1", apiKey: "b-key" },
  { id: "nokey", name: "无 Key 节点", baseUrl: "https://nokey.example/v1", apiKey: "  " },
  { id: "nobase", name: "无地址节点", baseUrl: "", apiKey: "n-key" },
];
const catalog = [
  { modelId: "gpt-image-2.6", name: "ChatGPT Image 2.6", nodes: [{ nodeId: "gpt", nodeName: "ChatGPT 节点" }] },
  { modelId: "nano-banana-2", name: "Nano Banana 2", nodes: [{ nodeId: "banana", nodeName: "香蕉节点" }] },
  { modelId: "gemini-nano-banana-3", name: "Nano Banana 3", nodes: [
    { nodeId: "nokey", nodeName: "无 Key 节点" },
    { nodeId: "nobase", nodeName: "无地址节点" },
    { nodeId: "banana", nodeName: "香蕉节点" },
    { nodeId: "banana", nodeName: "香蕉节点" },
  ] },
];

describe("banana edit targets", () => {
  it("[TARGET-01] lists only usable full-tier targets, deduped, with the active node first", () => {
    const targets = availableBananaEditTargets(catalog, profiles, "banana");
    expect(targets).toEqual([{ nodeId: "banana", nodeName: "香蕉节点", model: "gemini-nano-banana-3", modelName: "Nano Banana 3" }]);
    expect(availableBananaEditTargets(catalog, profiles)).toEqual(targets);
    expect(availableBananaEditTargets(catalog, profiles, "gpt")).toHaveLength(1);
  });

  it("[TARGET-02] has a stable key and a node/model label", () => {
    const target = availableBananaEditTargets(catalog, profiles)[0];
    expect(bananaEditTargetKey(target)).toBe("banana::gemini-nano-banana-3");
    expect(bananaEditTargetLabel(target)).toBe("香蕉节点 · gemini-nano-banana-3");
  });
});
