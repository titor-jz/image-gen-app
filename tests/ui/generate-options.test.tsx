// @vitest-environment happy-dom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerateOptions, type GenerateOptionsProps } from "@/components/input/GenerateOptions";
import type { ModelInfo } from "@/lib/client/catalog";

function model(id: string, name = id): ModelInfo {
  return { id, name, supportedSizes: ["1:1"] };
}

const MODELS: ModelInfo[] = [
  model("gpt-image-2", "GPT-Image 2"),
  model("gpt-image-2.6-flare", "GPT-Image 2.6 Flare"),
  model("gpt-image-2.6-sunburst", "GPT-Image 2.6 Sunburst"),
  model("gpt-image-2.7", "GPT-Image 2.7"),
  model("nano-banana-3", "Nano Banana 3"),
  model("gemini-2.5-flash-image", "Gemini 2.5 Flash Image"),
];
const B_MODELS: ModelInfo[] = [model("gpt-image-2.7", "GPT-Image 2.7"), model("gpt-image-2.6-flare", "GPT-Image 2.6 Flare")];
const PROFILES: NonNullable<GenerateOptionsProps["profiles"]> = [
  { id: "active", name: "节点 A", baseUrl: "https://a.example", apiKey: "k", proxyUrl: "" },
  { id: "other", name: "节点 B", baseUrl: "https://b.example", apiKey: "k", proxyUrl: "" },
];
const NODE_B = PROFILES[1];

function baseProps(overrides: Partial<GenerateOptionsProps> = {}): GenerateOptionsProps {
  return {
    mode: "standard", onModeChange: vi.fn(),
    n: 1, onNChange: vi.fn(),
    size: "1:1", onSizeChange: vi.fn(),
    quality: "1k", onQualityChange: vi.fn(),
    outputFormat: "static", onOutputFormatChange: vi.fn(),
    model: "gpt-image-2", onModelChange: vi.fn(),
    models: MODELS, modelsLoading: false, modelsError: null, onReloadModels: vi.fn(),
    modelsB: null, isCrossNode: false,
    compareMode: false, onCompareModeChange: vi.fn(),
    modelB: "", onModelBChange: vi.fn(),
    nodeBId: "", onNodeBIdChange: vi.fn(),
    profiles: [PROFILES[0]], activeId: "active", nodeBProfile: null,
    sizeCapability: {}, capSummary: "",
    probeState: "idle", onProbeSize: vi.fn(),
    promptEmpty: false, onGenerate: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("GenerateOptions memoization and keyboard access", () => {
  it("[UI-31] memoized GenerateOptions does not re-render when sibling prompt changes", () => {
    // React 19 still calls a parent Profiler's onRender when the memoized child bails out,
    // so count an actual render-only read instead: sizeCapability[quality] is only read during render.
    let reads = 0;
    const sizeCapability = { get "1k"() { reads += 1; return undefined; } };
    const props = baseProps({ sizeCapability });
    function Harness() {
      const [prompt, setPrompt] = useState("");
      return (
        <>
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <GenerateOptions {...props} />
        </>
      );
    }
    render(<Harness />);
    const before = reads;
    expect(before).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "新的提示词" } });
    expect(reads).toBe(before);
  });

  it("[UI-04] 画幅 SelectChip 可键盘完成选择", () => {
    const props = baseProps();
    render(<GenerateOptions {...props} />);
    const trigger = screen.getByRole("combobox", { name: "画幅" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(props.onSizeChange).toHaveBeenCalledWith("16:9");
  });
});

describe("GenerateOptions mode and counts", () => {
  it("choosing 香蕉 calls onCompareModeChange(false) and resets non-static format", () => {
    const props = baseProps({ outputFormat: "gif", model: "gpt-image-2.6-flare" });
    render(<GenerateOptions {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "香蕉" }));
    expect(props.onModeChange).toHaveBeenCalledWith("banana");
    expect(props.onCompareModeChange).toHaveBeenCalledWith(false);
    expect(props.onOutputFormatChange).toHaveBeenCalledWith("static");
  });

  it("marks only the banana mode button with an aria-hidden decorative banana", () => {
    const view = render(<GenerateOptions {...baseProps()} />);
    const banana = screen.getByRole("button", { name: "香蕉" });
    expect(banana.querySelector('[aria-hidden="true"]')?.textContent).toBe("🍌 ");
    expect(banana.textContent).toBe("🍌 香蕉");
    expect(screen.getByRole("button", { name: "GPT" }).textContent).toBe("GPT");
    view.rerender(<GenerateOptions {...baseProps({ mode: "banana" })} />);
    expect(screen.getByRole("button", { name: "香蕉" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the banana hint and the dev probe link", () => {
    render(<GenerateOptions {...baseProps({ mode: "banana" })} />);
    expect(screen.getByText("仅 Gemini 图像模型")).toBeTruthy();
    const link = screen.getByRole("link", { name: "能力探测 →" });
    expect(link.getAttribute("href")).toBe("/banana-probe");
  });

  it("count buttons are disabled in compare mode with the exact title", () => {
    const compare = baseProps({ compareMode: true });
    render(<GenerateOptions {...compare} />);
    for (const n of ["1", "2", "3", "4"]) {
      const btn = screen.getByRole("button", { name: n }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      expect(btn.title).toBe("对比模式下每个模型固定 1 张");
    }
  });

  it("hides 张数 in banana mode and always summarizes one output even with a stale n", () => {
    render(<GenerateOptions {...baseProps({ mode: "banana", n: 4 })} />);
    expect(screen.queryByText("张数")).toBeNull();
    for (const n of ["1", "2", "3", "4"]) expect(screen.queryByRole("button", { name: n })).toBeNull();
    expect(screen.getByText("1 张")).toBeTruthy();
    expect(screen.queryByText("4 张")).toBeNull();
  });

  it("count buttons call onNChange and expose their own title when enabled", () => {
    const props = baseProps({ n: 2 });
    render(<GenerateOptions {...props} />);
    const btn3 = screen.getByRole("button", { name: "3" });
    expect(btn3.title).toBe("3 张");
    fireEvent.click(btn3);
    expect(props.onNChange).toHaveBeenCalledWith(3);
    expect(screen.getByRole("button", { name: "2" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("GenerateOptions size quality capability", () => {
  it("disables 画幅 for gif and shows the exact title and size preview", () => {
    render(<GenerateOptions {...baseProps({ outputFormat: "gif", model: "gpt-image-2.6-flare" })} />);
    const chip = screen.getByRole("combobox", { name: "画幅" }) as HTMLButtonElement;
    expect(chip.disabled).toBe(true);
    expect(chip.title).toBe("动图尺寸由模型自定");
    expect(screen.getByText("1024×1024").getAttribute("title")).toBe("当前画幅与质量档下实际请求的像素尺寸");
  });

  it("shows degraded and unsupported copy with exact titles for measured and inferred", () => {
    const degraded = { tier: "1k" as const, status: "degraded" as const, inferred: false, testedAt: 1 };
    const view = render(<GenerateOptions {...baseProps({ sizeCapability: { "1k": degraded } })} />);
    expect(screen.getByText("该节点此档出图偏小").getAttribute("title")).toBe("实测出图明显小于该档应有尺寸");
    view.rerender(<GenerateOptions {...baseProps({ sizeCapability: { "1k": { ...degraded, inferred: true } } })} />);
    expect(screen.getByText("该节点此档可能出图偏小").getAttribute("title")).toBe("由相邻档位推断，该档未实测");
    view.rerender(<GenerateOptions {...baseProps({ sizeCapability: { "1k": { tier: "1k", status: "unsupported", inferred: false, testedAt: 1 } } })} />);
    expect(screen.getByText("该节点此档失败过").getAttribute("title")).toBe("上一轮该档被上游拒绝");
    view.rerender(<GenerateOptions {...baseProps({ sizeCapability: { "1k": { tier: "1k", status: "unsupported", inferred: true, testedAt: 1 } } })} />);
    expect(screen.getByText("该节点可能不支持此档").getAttribute("title")).toBe("由更低档失败推断，未实测");
  });

  it("renders capSummary with its exact title and the probe button in three states", () => {
    const view = render(<GenerateOptions {...baseProps({ capSummary: "实测可用至 2K" })} />);
    expect(screen.getByText("实测可用至 2K").getAttribute("title")).toBe("由真实生成的出图尺寸得出；带「推断」的是从相邻档位推出来的，未实测");
    const probe = screen.getByRole("button", { name: "探测档位" });
    expect(probe.getAttribute("title")).toBe("真实生成最多 3 次：从 4K 往下试，遇到能用的档位就停");
    expect(view.container).toBeTruthy();
  });

  it("probe button states: confirm and running disabled", () => {
    const onProbeSize = vi.fn();
    const view = render(<GenerateOptions {...baseProps({ probeState: "confirm", onProbeSize })} />);
    expect(screen.getByRole("button", { name: "确认？最多 3 次生成" })).toBeTruthy();
    view.rerender(<GenerateOptions {...baseProps({ probeState: "running", onProbeSize })} />);
    const running = screen.getByRole("button", { name: "探测中…" }) as HTMLButtonElement;
    expect(running.disabled).toBe(true);
    view.rerender(<GenerateOptions {...baseProps({ probeState: "idle", onProbeSize })} />);
    fireEvent.click(screen.getByRole("button", { name: "探测档位" }));
    expect(onProbeSize).toHaveBeenCalledTimes(1);
  });
});

describe("GenerateOptions format and model", () => {
  it("hides the format row in banana mode and shows gif/svg hints with exact titles", () => {
    const view = render(<GenerateOptions {...baseProps({ outputFormat: "gif", model: "gpt-image-2.6-flare" })} />);
    expect(screen.getByText("已自动加动图与循环动作指令 · 写实人像不支持").getAttribute("title")).toBe("服务端会自动在提示词前后加动图与循环动作指令，历史里仍保留你的原文。注意：写实人像题材上游不支持生成动图（会得到静图），建议卡通/插画/动物等题材");
    view.rerender(<GenerateOptions {...baseProps({ outputFormat: "svg", model: "gpt-image-2.6-flare" })} />);
    expect(screen.getByText("已透传 SVG 输出 · 画幅即画布比例 · 仅纯文字").getAttribute("title")).toBe("已透传 SVG 输出参数，画幅即画布比例（viewBox）。适合图标/Logo/扁平插画。注意：官方模型仅支持纯文字生成 SVG（图生图端点不支持 SVG、不接受参考图），写实照片类内容也不适合矢量风格");
    view.rerender(<GenerateOptions {...baseProps({ mode: "banana" })} />);
    expect(screen.queryByRole("combobox", { name: "格式" })).toBeNull();
  });

  it("offers only GPT models in GPT mode and only formats at least one GPT model supports", () => {
    render(<GenerateOptions {...baseProps({ models: [model("gpt-image-2", "GPT Image 2"), model("nano-banana-3", "Nano Banana 3")] })} />);
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    expect(within(screen.getByRole("listbox", { name: "模型" })).getAllByRole("option").map((item) => item.textContent)).toEqual(["GPT Image 2"]);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "模型" }), { key: "Escape" });
    fireEvent.click(screen.getByRole("combobox", { name: "格式" }));
    expect(within(screen.getByRole("listbox", { name: "格式" })).getAllByRole("option").map((item) => item.textContent)).toEqual(["静图"]);
  });

  it("adds GIF and SVG formats only when GPT models support them", () => {
    render(<GenerateOptions {...baseProps({ models: [model("gpt-image-2"), model("gpt-image-2.6-flare")] })} />);
    fireEvent.click(screen.getByRole("combobox", { name: "格式" }));
    expect(within(screen.getByRole("listbox", { name: "格式" })).getAllByRole("option").map((item) => item.textContent)).toEqual(["静图", "GIF 动图", "SVG 矢量图"]);
  });

  it("resets an unsupported GIF/SVG selection to static", () => {
    const gif = baseProps({ models: [model("gpt-image-2")], outputFormat: "gif", model: "gpt-image-2" });
    const view = render(<GenerateOptions {...gif} />);
    expect(gif.onOutputFormatChange).toHaveBeenCalledWith("static");
    view.unmount();
    const svg = baseProps({ models: [model("gpt-image-2")], outputFormat: "svg", model: "gpt-image-2" });
    render(<GenerateOptions {...svg} />);
    expect(svg.onOutputFormatChange).toHaveBeenCalledWith("static");
  });

  it("shows the loading placeholder and never switches model while loading", () => {
    const props = baseProps({ models: [], modelsLoading: true });
    render(<GenerateOptions {...props} />);
    expect(screen.getByText("模型加载中…")).toBeTruthy();
    expect(props.onModelChange).not.toHaveBeenCalled();
  });

  it("shows 无 Gemini 图像模型 when banana has no selectable models", () => {
    render(<GenerateOptions {...baseProps({ mode: "banana", modelsLoading: false, models: [model("gpt-image-2")] })} />);
    expect(screen.getByText("无 Gemini 图像模型")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("无 Gemini 图像模型");
  });

  it("falls back to the first animatable model when format switches to gif, exactly once", () => {
    const props = baseProps({ outputFormat: "gif", model: "gpt-image-2" });
    const view = render(<GenerateOptions {...props} />);
    expect(props.onModelChange).toHaveBeenCalledWith("gpt-image-2.6-flare");
    view.rerender(<GenerateOptions {...props} />);
    expect(props.onModelChange).toHaveBeenCalledTimes(1);
  });

  it("does not auto-change a valid model or an empty banana list", () => {
    const standard = baseProps();
    const view = render(<GenerateOptions {...standard} />);
    expect(standard.onModelChange).not.toHaveBeenCalled();
    view.unmount();
    const banana = baseProps({ mode: "banana", models: [model("gpt-image-2")] });
    render(<GenerateOptions {...banana} />);
    expect(banana.onModelChange).not.toHaveBeenCalled();
  });

  it("falls back to a full tier banana model", () => {
    const props = baseProps({ mode: "banana", model: "gpt-image-2", models: [MODELS[5], MODELS[4]] });
    render(<GenerateOptions {...props} />);
    expect(props.onModelChange).toHaveBeenCalledWith("nano-banana-3");
  });

  it("renders the bananaOptions slot", () => {
    const props = baseProps({ bananaOptions: <div>香蕉选项槽</div>, mode: "banana" });
    render(<GenerateOptions {...props} />);
    expect(screen.getByText("香蕉选项槽")).toBeTruthy();
  });

  it("renders the models error retry button with its exact text and title", () => {
    const props = baseProps({ modelsError: "Network down", modelsLoading: false });
    render(<GenerateOptions {...props} />);
    const retry = screen.getByRole("button", { name: "模型列表获取失败：Network down（点按重试）" });
    expect(retry.getAttribute("title")).toBe("Network down");
    fireEvent.click(retry);
    expect(props.onReloadModels).toHaveBeenCalledTimes(1);
  });
});

describe("GenerateOptions compare and summary", () => {
  it("disables compare in banana mode with the exact title, enables it otherwise", () => {
    const banana = baseProps({ mode: "banana" });
    const view = render(<GenerateOptions {...banana} />);
    const toggle = screen.getByRole("button", { name: "关闭" }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe("香蕉模式只对 Gemini 模型，不做跨模型对比");
    view.unmount();
    const props = baseProps();
    render(<GenerateOptions {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(props.onCompareModeChange).toHaveBeenCalledWith(true);
  });

  it("shows B model and B route controls in compare mode and calls their callbacks", () => {
    const props = baseProps({
      compareMode: true, modelsB: B_MODELS, isCrossNode: true, nodeBProfile: NODE_B,
      profiles: PROFILES, activeId: "active", nodeBId: "", modelB: "",
    });
    render(<GenerateOptions {...props} />);
    expect(screen.getByText("已开启")).toBeTruthy();
    expect(screen.getByTitle("对比线路 B：https://b.example").textContent).toContain("节点 B");
    const bModel = screen.getByRole("combobox", { name: "B 模型" });
    expect(bModel.textContent).toContain("GPT-Image 2.7");
    fireEvent.click(bModel);
    fireEvent.click(screen.getByRole("option", { name: "GPT-Image 2.6 Flare" }));
    expect(props.onModelBChange).toHaveBeenCalledWith("gpt-image-2.6-flare");
    const bRoute = screen.getByRole("combobox", { name: "B 线路" });
    fireEvent.click(bRoute);
    fireEvent.click(screen.getByRole("option", { name: "同当前节点" }));
    expect(props.onNodeBIdChange).toHaveBeenCalledWith("");
  });

  it("only lists GPT models for B and writes the derived B model back", async () => {
    const props = baseProps({
      compareMode: true, modelsB: [model("b-model", "B 模型"), model("gpt-image-2.6-flare", "GPT-Image 2.6 Flare")], isCrossNode: true,
      nodeBProfile: NODE_B, profiles: PROFILES, activeId: "active", modelB: "",
    });
    render(<GenerateOptions {...props} />);
    await waitFor(() => expect(props.onModelBChange).toHaveBeenCalledWith("gpt-image-2.6-flare"));
    fireEvent.click(screen.getByRole("combobox", { name: "B 模型" }));
    expect(within(screen.getByRole("listbox", { name: "B 模型" })).getAllByRole("option").map((item) => item.textContent)).toEqual(["GPT-Image 2.6 Flare"]);
  });

  it("only offers mode-compatible nodes for comparison B", () => {
    const typed = [
      { ...PROFILES[0], kind: "gpt" as const },
      { ...PROFILES[1], id: "gpt-b", name: "GPT B 线路", kind: "gpt" as const },
      { ...PROFILES[1], id: "banana-b", name: "香蕉 B 线路", kind: "banana" as const },
    ];
    const props = baseProps({ mode: "standard", models: MODELS, compareMode: true, modelsB: MODELS, isCrossNode: true, nodeBProfile: typed[1], profiles: typed, activeId: "active", nodeBId: "", modelB: "gpt-image-2" });
    render(<GenerateOptions {...props} />);
    fireEvent.click(screen.getByRole("combobox", { name: "B 线路" }));
    expect(within(screen.getByRole("listbox", { name: "B 线路" })).getAllByRole("option").map((item) => item.textContent)).toEqual(["同当前节点", "GPT B 线路"]);
  });

  it("clears an incompatible comparison B node and keeps a compatible one", async () => {
    const typed = [
      { ...PROFILES[0], id: "active", name: "GPT 节点 A", kind: "gpt" as const },
      { ...PROFILES[1], id: "gpt-b", name: "GPT B 线路", kind: "gpt" as const },
      { ...PROFILES[1], id: "banana-b", name: "香蕉 B 线路", kind: "banana" as const },
    ];
    const base = baseProps({ mode: "standard", models: MODELS, compareMode: true, modelsB: MODELS, isCrossNode: true, nodeBProfile: typed[1], profiles: typed, activeId: "active", modelB: "gpt-image-2" });
    function Harness() {
      const [nodeBId, setNodeBId] = useState("banana-b");
      return <GenerateOptions {...base} nodeBId={nodeBId} onNodeBIdChange={setNodeBId} />;
    }
    render(<Harness />);
    const bRoute = screen.getByRole("combobox", { name: "B 线路" });
    await waitFor(() => expect(bRoute.textContent).toContain("同当前节点"));
    expect(bRoute.textContent).not.toContain("请选择");
    fireEvent.click(bRoute);
    fireEvent.click(screen.getByRole("option", { name: "GPT B 线路" }));
    expect(bRoute.textContent).toContain("GPT B 线路");
  });

  it("shows the summary column and the generate button state", () => {
    const props = baseProps({ n: 3, size: "auto", quality: "1k" });
    const view = render(<GenerateOptions {...props} />);
    expect(screen.getByText("3 张")).toBeTruthy();
    expect(screen.getByText("1K · 自动")).toBeTruthy();
    view.rerender(<GenerateOptions {...baseProps({ compareMode: true })} />);
    expect(screen.getByText("2 张（对比）")).toBeTruthy();
    view.rerender(<GenerateOptions {...baseProps({ promptEmpty: true })} />);
    expect((screen.getByRole("button", { name: "生成" }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(<GenerateOptions {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "生成" }));
    expect(props.onGenerate).toHaveBeenCalledTimes(1);
  });

  it("hides the embedded summary and generate button when the console renders them in its action column", () => {
    render(<GenerateOptions {...baseProps({ n: 3, hideAction: true })} />);
    expect(screen.queryByText("3 张")).toBeNull();
    expect(screen.queryByRole("button", { name: "生成" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "画幅" })).toBeTruthy();
  });

  it("locks banana quality to 1K when bananaSvgLayer is true and updates the summary", () => {
    const view = render(<GenerateOptions {...baseProps({ mode: "banana", model: "nano-banana-3", quality: "4k", size: "16:9" })} />);
    const size = screen.getByRole("combobox", { name: "画幅" }) as HTMLButtonElement;
    const quality = screen.getByRole("combobox", { name: "质量" }) as HTMLButtonElement;
    expect(size.title).toBe("");
    expect(quality.title).toBe("");
    expect(quality.disabled).toBe(false);
    expect(screen.getByText("4K · 16:9")).toBeTruthy();

    view.rerender(<GenerateOptions {...baseProps({ mode: "banana", model: "nano-banana-3", quality: "4k", size: "16:9", bananaSvgLayer: true })} />);
    const locked = screen.getByRole("combobox", { name: "质量" }) as HTMLButtonElement;
    expect(locked.disabled).toBe(true);
    expect(locked.title).toBe("SVG 图层固定按 1K 画布基准生成");
    expect(screen.getByText("1K · 16:9")).toBeTruthy();

    view.rerender(<GenerateOptions {...baseProps({ quality: "4k", size: "16:9", bananaSvgLayer: true })} />);
    expect((screen.getByRole("combobox", { name: "质量" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText("4K · 16:9")).toBeTruthy();
  });
});
