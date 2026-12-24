import { describe, expect, it } from "vitest";
import {
  buildRecolorPrompt,
  hasRelayLogAccess,
  normalizeHexColor,
  resultEditGate,
} from "@/lib/core/result-edit";

const nodes = [{ id: "n1", hasKey: true }];
const base = { model: "nano-banana-3", mime: "image/png", nodeId: "n1", activeId: "n1", nodes };

describe("result edit helpers", () => {
  it("[EDIT-01] computes gate by format, tier, node and key", () => {
    expect(resultEditGate(base)).toBe("ready");
    expect(resultEditGate({ ...base, nodes: [{ id: "n1", hasKey: false }] })).toBe("needs-gemini-key");
    expect(resultEditGate({ ...base, model: "nano-banana-2" })).toBe("unsupported-model");
    expect(resultEditGate({ ...base, mime: "image/svg+xml" })).toBe("unsupported-format");
    expect(resultEditGate({ ...base, nodeId: "gone" })).toBe("missing-node");
    expect(resultEditGate({ ...base, nodeId: undefined })).toBe("ready");
  });

  it("[EDIT-02] normalizes hex and embeds the exact color in the prompt", () => {
    expect(normalizeHexColor(" #bb800c ")).toBe("#BB800C");
    expect(normalizeHexColor("BB800C")).toBeNull();
    expect(normalizeHexColor("#BB80")).toBeNull();
    expect(buildRecolorPrompt("#bb800c")).toContain("#BB800C");
    expect(buildRecolorPrompt("#BB800C", " 标题 ")).toContain("「标题」");
    expect(() => buildRecolorPrompt("nope")).toThrow();
  });

  it("[EDIT-02b] gates log access by the result node token without active fallback", () => {
    const logNodes = [
      { id: "n1", hasAccessToken: true },
      { id: "n2", hasAccessToken: false },
    ];
    expect(hasRelayLogAccess({ nodeId: "n1", activeId: "n2", nodes: logNodes })).toBe(true);
    expect(hasRelayLogAccess({ nodeId: "n2", activeId: "n1", nodes: logNodes })).toBe(false);
    expect(hasRelayLogAccess({ activeId: "n1", nodes: logNodes })).toBe(true);
    expect(hasRelayLogAccess({ nodeId: "gone", activeId: "n1", nodes: logNodes })).toBe(false);
  });
});
