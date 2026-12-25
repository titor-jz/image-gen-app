import { describe, expect, it } from "vitest";
import {
  buildRecolorPrompt,
  hasRelayLogAccess,
  normalizeHexColor,
  resultEditGate,
} from "@/lib/core/result-edit";

describe("result edit helpers", () => {
  it("[EDIT-01] gates by source format and an explicit banana target, not the source model", () => {
    expect(resultEditGate({ mime: "image/png", hasBananaTarget: true })).toBe("ready");
    expect(resultEditGate({ mime: "image/jpeg", hasBananaTarget: true })).toBe("ready");
    expect(resultEditGate({ mime: "image/png", hasBananaTarget: false })).toBe("needs-banana-target");
    expect(resultEditGate({ mime: "image/svg+xml", hasBananaTarget: true })).toBe("unsupported-format");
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
