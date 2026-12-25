// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BananaOptions, type BananaOptionsProps } from "@/components/input/BananaOptions";
import { BANANA_FEATURES, BRAND_FONT_PRESETS } from "@/lib/core/rules";

function baseProps(overrides: Partial<BananaOptionsProps> = {}): BananaOptionsProps {
  return {
    tier: "full",
    transparent: false, onTransparentChange: vi.fn(),
    svgLayer: false, onSvgLayerChange: vi.fn(),
    brandColor: "", onBrandColorChange: vi.fn(),
    brandFont: "", onBrandFontChange: vi.fn(),
    modelsLoading: false, hasBananaModels: true,
    ...overrides,
  };
}

afterEach(cleanup);

const FULL_TIER = "Nano Banana 3 · 新能力层（透明 / 4K 重绘 / SVG 图层 / 局部重绘）";
const BASIC_TIER = "基础生图层 · 透明、4K 重绘、SVG 图层、局部重绘仅 Nano Banana 3 支持";
const HINTS = [
  "输出带 alpha 通道的 PNG",
  "原图当参考重出 4K 高清版（非无损放大）",
  "输出可编辑的矢量图层",
  "涂抹/框选区域，只重画该区域（上游原生蒙版）",
];
const LABELS = ["透明 PNG", "4K 重绘", "SVG 图层", "局部重绘"];

describe("BananaOptions model availability", () => {
  it("shows the old warning and probe link when there are no banana models", () => {
    render(<BananaOptions {...baseProps({ hasBananaModels: false, modelsLoading: false })} />);
    const warningText = "当前节点的模型列表里没有 Gemini 图像模型：先去 能力探测 看节点有没有开这些模型，或在设置里补模型 id。";
    const warning = screen.getByText((content, element) => element?.tagName === "P" && content.startsWith("当前节点的模型列表") && element.textContent === warningText);
    expect(warning.tagName).toBe("P");
    expect(warning.textContent).toBe(warningText);
    expect(warning.className).toContain("text-xs");
    expect(warning.className).toContain("text-destructive");
    const link = within(warning).getByRole("link", { name: "能力探测" });
    expect(link.getAttribute("href")).toBe("/banana-probe");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText(FULL_TIER)).toBeNull();
  });

  it("does not render the warning while models are loading and does not crash", () => {
    render(<BananaOptions {...baseProps({ hasBananaModels: false, modelsLoading: true })} />);
    expect(screen.queryByText(/没有 Gemini 图像模型/)).toBeNull();
    expect(screen.getByText(FULL_TIER)).toBeTruthy();
  });
});

describe("BananaOptions tier capabilities", () => {
  it("renders the full tier copy and each feature hint as its title", () => {
    const view = render(<BananaOptions {...baseProps({ tier: "full" })} />);
    expect(view.container.querySelector('[data-slot="banana-options"]')?.className).toBe("space-y-1.5");
    expect(screen.getByText(FULL_TIER)).toBeTruthy();
    expect(screen.getByText(FULL_TIER).textContent).toBe("🍌 " + FULL_TIER);
    expect(screen.getByText(FULL_TIER).querySelector('[aria-hidden="true"]')?.textContent).toBe("🍌 ");
    expect(screen.queryByText(BASIC_TIER)).toBeNull();
    LABELS.forEach((label, index) => expect(screen.getByText(label).getAttribute("title")).toBe(HINTS[index]));
    expect(BANANA_FEATURES.map((feature) => feature.label)).toEqual(LABELS);
    expect(BANANA_FEATURES.map((feature) => feature.hint)).toEqual(HINTS);
  });

  it("shows only the basic copy and basic chip titles, without full-only controls", () => {
    render(<BananaOptions {...baseProps({ tier: "basic" })} />);
    expect(screen.getByText(BASIC_TIER)).toBeTruthy();
    expect(screen.getByText(BASIC_TIER).textContent).toBe("🍌 " + BASIC_TIER);
    expect(screen.queryByText(FULL_TIER)).toBeNull();
    for (const label of LABELS) {
      expect(screen.getByText(label).getAttribute("title")).toBe("仅 Nano Banana 3 支持");
    }
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "主色" })).toBeNull();
    expect(screen.queryByLabelText("字体")).toBeNull();
    expect(document.getElementById("banana-brand-fonts")).toBeNull();
  });
});

describe("BananaOptions full-tier switches", () => {
  it("renders switch copy, aria-checked and exact titles", () => {
    const view = render(<BananaOptions {...baseProps()} />);
    const transparent = screen.getByRole("switch", { name: "透明背景 关" });
    const svg = screen.getByRole("switch", { name: "SVG 图层 关" });
    expect(transparent.getAttribute("aria-checked")).toBe("false");
    expect(svg.getAttribute("aria-checked")).toBe("false");
    expect(transparent.getAttribute("title")).toBe("透明背景：下发 imageConfig.background=TRANSPARENT，输出带 alpha 的 PNG。实测 4K 透明约 50s，比不透明慢");
    expect(svg.getAttribute("title")).toBe("SVG 图层：下发原生 imageConfig.task=SVG_LAYERING，一次返回可编辑 SVG + PNG 预览（实测 50~66s、SVG 6~12MB）。与透明背景互斥");
    view.rerender(<BananaOptions {...baseProps({ transparent: true, svgLayer: true })} />);
    expect(screen.getByRole("switch", { name: "透明背景 开" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("switch", { name: "SVG 图层 开" }).getAttribute("aria-checked")).toBe("true");
  });

  it("turning transparent on clears SVG; turning transparent off does not", () => {
    const onTransparentChange = vi.fn();
    const onSvgLayerChange = vi.fn();
    const view = render(<BananaOptions {...baseProps({ onTransparentChange, onSvgLayerChange })} />);
    fireEvent.click(screen.getByRole("switch", { name: /透明背景/ }));
    expect(onTransparentChange).toHaveBeenCalledWith(true);
    expect(onSvgLayerChange).toHaveBeenCalledWith(false);
    onTransparentChange.mockClear(); onSvgLayerChange.mockClear();
    view.rerender(<BananaOptions {...baseProps({ transparent: true, onTransparentChange, onSvgLayerChange })} />);
    fireEvent.click(screen.getByRole("switch", { name: /透明背景/ }));
    expect(onTransparentChange).toHaveBeenCalledWith(false);
    expect(onSvgLayerChange).not.toHaveBeenCalled();
  });

  it("turning SVG layer on clears transparent; turning it off does not", () => {
    const onTransparentChange = vi.fn();
    const onSvgLayerChange = vi.fn();
    const view = render(<BananaOptions {...baseProps({ onTransparentChange, onSvgLayerChange })} />);
    fireEvent.click(screen.getByRole("switch", { name: /SVG 图层/ }));
    expect(onSvgLayerChange).toHaveBeenCalledWith(true);
    expect(onTransparentChange).toHaveBeenCalledWith(false);
    onTransparentChange.mockClear(); onSvgLayerChange.mockClear();
    view.rerender(<BananaOptions {...baseProps({ svgLayer: true, onTransparentChange, onSvgLayerChange })} />);
    fireEvent.click(screen.getByRole("switch", { name: /SVG 图层/ }));
    expect(onSvgLayerChange).toHaveBeenCalledWith(false);
    expect(onTransparentChange).not.toHaveBeenCalled();
  });

  it("native switch buttons respond to Enter and Space", async () => {
    const user = userEvent.setup();
    const onTransparentChange = vi.fn();
    render(<BananaOptions {...baseProps({ onTransparentChange })} />);
    const transparent = screen.getByRole("switch", { name: /透明背景/ });
    transparent.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(onTransparentChange).toHaveBeenCalledTimes(2);
    expect(onTransparentChange).toHaveBeenNthCalledWith(1, true);
  });
});

describe("BananaOptions generation-time layers", () => {
  it("shows the layer switch and 2–5 count selector only on the full tier, defaulting to 5 and disabled until enabled", () => {
    const view = render(<BananaOptions {...baseProps()} />);
    const toggle = screen.getByRole("switch", { name: "生成时分层 关" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.getAttribute("title")).toContain("额外计费");
    const select = screen.getByLabelText("分层数量") as HTMLSelectElement;
    expect(select.value).toBe("5");
    expect(select.disabled).toBe(true);
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["2 层", "3 层", "4 层", "5 层"]);
    expect(screen.queryByText("生成后会再调用一次 Nano Banana 3，额外计费")).toBeNull();
    view.rerender(<BananaOptions {...baseProps({ layers: true, layerCount: 3 })} />);
    expect(screen.getByRole("switch", { name: "生成时分层 开" }).getAttribute("aria-checked")).toBe("true");
    const enabled = screen.getByLabelText("分层数量") as HTMLSelectElement;
    expect(enabled.disabled).toBe(false);
    expect(enabled.value).toBe("3");
    expect(screen.getByText("生成后会再调用一次 Nano Banana 3，额外计费")).toBeTruthy();
    view.unmount();
    render(<BananaOptions {...baseProps({ tier: "basic", layers: true })} />);
    expect(screen.queryByRole("switch", { name: /生成时分层/ })).toBeNull();
    expect(screen.queryByLabelText("分层数量")).toBeNull();
  });

  it("opening layers clears transparent and SVG; turning either of those on clears layers; count changes are numeric", () => {
    const onLayersChange = vi.fn();
    const onTransparentChange = vi.fn();
    const onSvgLayerChange = vi.fn();
    const onLayerCountChange = vi.fn();
    const view = render(<BananaOptions {...baseProps({ onLayersChange, onTransparentChange, onSvgLayerChange, onLayerCountChange })} />);
    fireEvent.click(screen.getByRole("switch", { name: /生成时分层/ }));
    expect(onLayersChange).toHaveBeenCalledWith(true);
    expect(onTransparentChange).toHaveBeenCalledWith(false);
    expect(onSvgLayerChange).toHaveBeenCalledWith(false);
    view.rerender(<BananaOptions {...baseProps({ layers: true, onLayersChange, onTransparentChange, onSvgLayerChange, onLayerCountChange })} />);
    fireEvent.change(screen.getByLabelText("分层数量"), { target: { value: "3" } });
    expect(onLayerCountChange).toHaveBeenCalledWith(3);
    onLayersChange.mockClear(); onTransparentChange.mockClear(); onSvgLayerChange.mockClear();
    fireEvent.click(screen.getByRole("switch", { name: /透明背景/ }));
    expect(onTransparentChange).toHaveBeenCalledWith(true);
    expect(onLayersChange).toHaveBeenCalledWith(false);
    onLayersChange.mockClear(); onTransparentChange.mockClear(); onSvgLayerChange.mockClear();
    fireEvent.click(screen.getByRole("switch", { name: /SVG 图层/ }));
    expect(onSvgLayerChange).toHaveBeenCalledWith(true);
    expect(onLayersChange).toHaveBeenCalledWith(false);
  });
});

describe("BananaOptions brand controls", () => {
  it("uses ColorField for 主色, wires its change and shows the invalid persisted hex warning", () => {
    const onBrandColorChange = vi.fn();
    const view = render(<BananaOptions {...baseProps({ brandColor: "#112233", onBrandColorChange })} />);
    const color = screen.getByRole("textbox", { name: "主色" });
    expect(screen.getByLabelText("主色 取色器")).toBeTruthy();
    expect(screen.queryByText("色值需 #RRGGBB，否则不会下发")).toBeNull();
    fireEvent.change(color, { target: { value: "#abcdef" } });
    expect(onBrandColorChange).toHaveBeenCalledWith("#ABCDEF");
    view.rerender(<BananaOptions {...baseProps({ brandColor: "not-a-color", onBrandColorChange })} />);
    expect(screen.getByText("色值需 #RRGGBB，否则不会下发")).toBeTruthy();
  });

  it("treats 主色 as optional, blank by default, and exposes a clear button when filled", () => {
    const onBrandColorChange = vi.fn();
    const view = render(<BananaOptions {...baseProps({ brandColor: "", onBrandColorChange })} />);
    const color = screen.getByRole("textbox", { name: "主色" }) as HTMLInputElement;
    expect(color.value).toBe("");
    expect(color.getAttribute("placeholder")).toBe("留空则不指定");
    expect(screen.queryByRole("button", { name: "清除主色" })).toBeNull();
    view.rerender(<BananaOptions {...baseProps({ brandColor: "#112233", onBrandColorChange })} />);
    fireEvent.click(screen.getByRole("button", { name: "清除主色" }));
    expect(onBrandColorChange).toHaveBeenCalledWith("");
  });

  it("renders the font label, input and all twelve datalist presets", () => {
    const onBrandFontChange = vi.fn();
    render(<BananaOptions {...baseProps({ brandFont: "Inter", onBrandFontChange })} />);
    const font = screen.getByLabelText("字体") as HTMLInputElement;
    expect(font.value).toBe("Inter");
    expect(font.getAttribute("list")).toBe("banana-brand-fonts");
    expect(font.getAttribute("placeholder")).toBe("Noto Sans SC");
    expect(font.getAttribute("title")).toBe("品牌字体名：模型重排图中文字时会按这个名字指定字体");
    const datalist = document.getElementById("banana-brand-fonts");
    expect(datalist?.tagName).toBe("DATALIST");
    const values = Array.from(datalist?.querySelectorAll("option") ?? []).map((option) => option.getAttribute("value"));
    expect(values).toEqual(BRAND_FONT_PRESETS);
    expect(values).toHaveLength(12);
    fireEvent.change(font, { target: { value: "Playfair Display" } });
    expect(onBrandFontChange).toHaveBeenCalledWith("Playfair Display");
  });
});
