// @vitest-environment happy-dom
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { memo, useState } from "react";
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PromptEditor } from "@/components/input/PromptEditor";
import { MAX_PROMPT_CHARS } from "@/lib/core/rules";
import { perfLatencyBudget, reportPerf } from "../helpers/perf-report";

const noop = () => {};

const collectGarbage = (() => {
  try {
    setFlagsFromString("--expose_gc");
    return runInNewContext("gc") as () => void;
  } catch {
    return () => {};
  }
})();

async function flushFrame() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function renderEditor(overrides: Partial<React.ComponentProps<typeof PromptEditor>> = {}) {
  const onChange = vi.fn();
  const onSubmit = vi.fn();
  const result = render(
    <PromptEditor value="" onChange={onChange} onSubmit={onSubmit} references={[]} {...overrides} />,
  );
  return { ...result, onChange, onSubmit };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PromptEditor", () => {
  it("[P-04] typing updates the prompt within the input budget without image IO or hashing", () => {
    let siblingRenders = 0;
    const Sibling = memo(function Sibling() {
      siblingRenders += 1;
      return <div>stable sibling</div>;
    });
    function Harness() {
      const [value, setValue] = useState("");
      return (
        <>
          <PromptEditor value={value} onChange={setValue} onSubmit={noop} references={[]} />
          <Sibling />
        </>
      );
    }

    // Take ownership of animation frames so the auto-grow measurement is inside
    // the timing window: change + React commit + layout read in the next frame.
    const pendingFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      pendingFrames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      pendingFrames.delete(id);
    });
    const flushAnimationFrames = () => {
      const due = [...pendingFrames.values()];
      pendingFrames.clear();
      for (const callback of due) callback(performance.now());
    };

    render(<Harness />);
    const ta = screen.getByPlaceholderText("在此处拖入图片，并写入提示词") as HTMLTextAreaElement;
    const readAsDataURL = vi.spyOn(FileReader.prototype, "readAsDataURL");
    const createObjectURL = vi.spyOn(URL, "createObjectURL");
    const digest = vi.spyOn(crypto.subtle, "digest");

    // Absorb first-render/JIT cost so p95 reflects steady-state typing, then reset.
    for (let i = 0; i < 20; i += 1) {
      fireEvent.change(ta, { target: { value: ta.value + "温" } });
      flushAnimationFrames();
    }
    fireEvent.change(ta, { target: { value: "" } });
    flushAnimationFrames();
    collectGarbage();
    // Warm the paths invalidated by the full GC before sampling.
    for (let i = 0; i < 5; i += 1) {
      fireEvent.change(ta, { target: { value: ta.value + "温" } });
      flushAnimationFrames();
    }

    const sampleCount = 30;
    const repeat = 3;
    const baselineLength = ta.value.length;
    const durations: number[] = [];
    for (let i = 0; i < sampleCount; i += 1) {
      // Repeat each measured update 3 times and keep the minimum so a single
      // host scheduling / GC pause does not masquerade as a latency regression.
      let best = Number.POSITIVE_INFINITY;
      for (let r = 0; r < repeat; r += 1) {
        const startedAt = performance.now();
        fireEvent.change(ta, { target: { value: ta.value + "画" } });
        flushAnimationFrames();
        best = Math.min(best, performance.now() - startedAt);
      }
      durations.push(best);
    }
    const rawDurations = durations;
    const sortedDurations = [...durations].sort((a, b) => a - b);
    // Nearest-rank p95 (ceil(0.95 * n) - 1), not the maximum of a 20-sample set.
    const p95 = sortedDurations[Math.ceil(sortedDurations.length * 0.95) - 1];
    if (process.env.PROMPT_EDITOR_TIMING) {
      console.info(`[P-04] prompt typing samples(ms)=${sortedDurations.map((d) => d.toFixed(2)).join(",")} p95=${p95.toFixed(2)}ms (includes rAF auto-grow)`);
    }
    reportPerf("P-04", {
      p95Ms: Number(p95.toFixed(3)),
      resultGridRenders: 0,
      samplesMs: rawDurations.map((d) => Number(d.toFixed(3))),
    });
    expect(p95).toBeLessThanOrEqual(perfLatencyBudget(4));
    expect(siblingRenders).toBe(1);
    expect(ta.value.length).toBe(baselineLength + sampleCount * repeat);
    expect(readAsDataURL).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(digest).not.toHaveBeenCalled();
  });

  it("[UI-02] typing re-renders only the editor and not a memoized sibling", () => {
    let siblingRenders = 0;
    const Sibling = memo(function Sibling() {
      siblingRenders += 1;
      return <div>stable sibling</div>;
    });
    function Harness() {
      const [value, setValue] = useState("");
      return (
        <>
          <PromptEditor value={value} onChange={setValue} onSubmit={noop} references={[]} />
          <Sibling />
        </>
      );
    }

    render(<Harness />);
    expect(siblingRenders).toBe(1);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "第一句" } });
    fireEvent.change(ta, { target: { value: "第一句，第二句" } });
    expect(ta.value).toBe("第一句，第二句");
    expect(siblingRenders).toBe(1);
    expect(screen.getByText("stable sibling")).toBeTruthy();
  });

  it("[UI-18] clears the focus-restore timer when unmounted before the next frame", () => {
    const onChange = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const focus = vi.spyOn(HTMLTextAreaElement.prototype, "focus");
    const { unmount } = render(
      <PromptEditor
        value=""
        onChange={onChange}
        onSubmit={noop}
        references={[{ label: 1, fileName: "cat.png", previewUrl: "blob:cat" }]}
      />,
    );
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "换@图", selectionStart: 3 } });
    vi.useFakeTimers();
    const baseTimers = vi.getTimerCount();
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("换@图1 ");
    expect(vi.getTimerCount()).toBe(baseTimers + 1);
    const focusCallsBeforeUnmount = focus.mock.calls.length;
    unmount();
    expect(vi.getTimerCount()).toBe(baseTimers);
    act(() => {
      vi.runAllTimers();
    });
    expect(focus.mock.calls.length).toBe(focusCallsBeforeUnmount);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("[UI-04] char count is exact, amber only above 90%, and the textarea keeps the documented attributes", () => {
    const first = renderEditor({ value: "画".repeat(1800) });
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    expect(ta.getAttribute("maxlength")).toBe(String(MAX_PROMPT_CHARS));
    expect(ta.getAttribute("placeholder")).toBe("在此处拖入图片，并写入提示词");
    expect(ta.getAttribute("rows")).toBe("4");
    let counter = first.container.querySelector("[data-char-count]") as HTMLElement;
    expect(counter).toBeTruthy();
    expect(counter.textContent).toBe(`1800 / ${MAX_PROMPT_CHARS}`);
    expect(counter.className).not.toContain("text-amber-600");

    first.rerender(
      <PromptEditor value={"画".repeat(1801)} onChange={first.onChange} onSubmit={first.onSubmit} references={[]} />,
    );
    counter = first.container.querySelector("[data-char-count]") as HTMLElement;
    expect(counter.textContent).toBe(`1801 / ${MAX_PROMPT_CHARS}`);
    expect(counter.className).toContain("text-amber-600");

    first.rerender(<PromptEditor value="" onChange={first.onChange} onSubmit={first.onSubmit} references={[]} />);
    counter = first.container.querySelector("[data-char-count]") as HTMLElement;
    expect(counter.textContent).toBe(`0 / ${MAX_PROMPT_CHARS}`);
  });

  it("[UI-04] clear button appears only with a value and calls onChange with an empty string", () => {
    const view = renderEditor({ value: "" });
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
    view.rerender(<PromptEditor value="abc" onChange={view.onChange} onSubmit={view.onSubmit} references={[]} />);
    const clear = screen.getByRole("button", { name: "清空" });
    fireEvent.click(clear);
    expect(view.onChange).toHaveBeenCalledTimes(1);
    expect(view.onChange).toHaveBeenCalledWith("");
    view.rerender(<PromptEditor value="" onChange={view.onChange} onSubmit={view.onSubmit} references={[]} />);
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
  });

  it("[UI-04] optimize button is opt-in, shows loading state and runs its callback once", () => {
    const view = renderEditor({ value: "abc" });
    expect(screen.queryByRole("button", { name: "优化提示词" })).toBeNull();

    const onOptimize = vi.fn();
    view.rerender(<PromptEditor value="   " onChange={view.onChange} onSubmit={view.onSubmit} references={[]} onOptimize={onOptimize} />);
    let button = screen.getByRole("button", { name: "优化提示词" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).toBe("用节点上游的对话模型改写提示词（消耗少量额度）");

    view.rerender(<PromptEditor value="abc" onChange={view.onChange} onSubmit={view.onSubmit} references={[]} onOptimize={onOptimize} />);
    button = screen.getByRole("button", { name: "优化提示词" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(onOptimize).toHaveBeenCalledTimes(1);

    view.rerender(
      <PromptEditor value="abc" onChange={view.onChange} onSubmit={view.onSubmit} references={[]} onOptimize={onOptimize} optimizeLoading />,
    );
    button = screen.getByRole("button", { name: "优化中…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).toBe("用节点上游的对话模型改写提示词（消耗少量额度）");
    expect(screen.queryByRole("button", { name: "优化提示词" })).toBeNull();
  });

  it("[UI-04] Ctrl/Cmd+Enter submits while plain Enter and IME composition do not", () => {
    const view = renderEditor({ value: "abc" });
    const ta = screen.getByRole("combobox", { name: "提示词" });

    const plain = createEvent.keyDown(ta, { key: "Enter" });
    fireEvent(ta, plain);
    expect(plain.defaultPrevented).toBe(false);
    expect(view.onSubmit).not.toHaveBeenCalled();

    const ctrl = createEvent.keyDown(ta, { key: "Enter", ctrlKey: true });
    fireEvent(ta, ctrl);
    expect(ctrl.defaultPrevented).toBe(true);
    expect(view.onSubmit).toHaveBeenCalledTimes(1);

    const meta = createEvent.keyDown(ta, { key: "Enter", metaKey: true });
    fireEvent(ta, meta);
    expect(meta.defaultPrevented).toBe(true);
    expect(view.onSubmit).toHaveBeenCalledTimes(2);

    fireEvent.compositionStart(ta);
    fireEvent.keyDown(ta, { key: "Enter", ctrlKey: true });
    expect(view.onSubmit).toHaveBeenCalledTimes(2);
    fireEvent.compositionEnd(ta);
    const nativeComposing = createEvent.keyDown(ta, { key: "Enter", ctrlKey: true, isComposing: true });
    fireEvent(ta, nativeComposing);
    expect(view.onSubmit).toHaveBeenCalledTimes(2);
    expect(nativeComposing.defaultPrevented).toBe(false);
    fireEvent.keyDown(ta, { key: "Enter", ctrlKey: true });
    expect(view.onSubmit).toHaveBeenCalledTimes(3);
  });

  it("[UI-04] image paste hands the first image to onPasteImage and leaves text paste alone", () => {
    const onPasteImage = vi.fn();
    renderEditor({ value: "abc", onPasteImage });
    const ta = screen.getByRole("combobox", { name: "提示词" });
    const textFile = new File(["text"], "notes.txt", { type: "text/plain" });
    const first = new File(["1"], "first.png", { type: "image/png" });
    const second = new File(["2"], "second.jpg", { type: "image/jpeg" });

    const filesEvent = createEvent.paste(ta, { clipboardData: { files: [textFile, first, second] } });
    fireEvent(ta, filesEvent);
    expect(filesEvent.defaultPrevented).toBe(true);
    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onPasteImage).toHaveBeenCalledWith(first);

    onPasteImage.mockClear();
    const itemsEvent = createEvent.paste(ta, {
      clipboardData: {
        files: [],
        items: [
          { type: "text/plain", getAsFile: () => null },
          { type: "image/png", getAsFile: () => second },
          { type: "image/png", getAsFile: () => first },
        ],
      },
    });
    fireEvent(ta, itemsEvent);
    expect(itemsEvent.defaultPrevented).toBe(true);
    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onPasteImage).toHaveBeenCalledWith(second);

    onPasteImage.mockClear();
    const textEvent = createEvent.paste(ta, {
      clipboardData: { files: [], items: [{ type: "text/plain", getAsFile: () => null }], getData: () => "hello" },
    });
    fireEvent(ta, textEvent);
    expect(textEvent.defaultPrevented).toBe(false);
    expect(onPasteImage).not.toHaveBeenCalled();
  });

  it("[UI-04] textarea auto-grows to the content and caps at 240px with scrolling", async () => {
    const view = renderEditor({ value: "a" });
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    let scrollHeight = 500;
    Object.defineProperty(ta, "scrollHeight", { configurable: true, get: () => scrollHeight });

    view.rerender(<PromptEditor value="ab" onChange={view.onChange} onSubmit={view.onSubmit} references={[]} />);
    await flushFrame();
    expect(ta.style.height).toBe("240px");
    expect(ta.style.overflowY).toBe("auto");

    scrollHeight = 120;
    view.rerender(<PromptEditor value="abc" onChange={view.onChange} onSubmit={view.onSubmit} references={[]} />);
    await flushFrame();
    expect(ta.style.height).toBe("120px");
    expect(ta.style.overflowY).toBe("hidden");
  });

  it("[UI-04] auto-grow observes the textarea and parent, recalculates on window resize, and disconnects on unmount", () => {
    const instances: Array<{ observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
    class MockResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
      constructor() {
        instances.push(this);
      }
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    const view = renderEditor({ value: "a" });
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    expect(instances.length).toBe(1);
    const observer = instances[0];
    expect(observer.observe.mock.calls.some((call: unknown[]) => call[0] === ta)).toBe(true);
    expect(observer.observe.mock.calls.some((call: unknown[]) => call[0] === ta.parentElement)).toBe(true);

    let scrollHeight = 300;
    Object.defineProperty(ta, "scrollHeight", { configurable: true, get: () => scrollHeight });
    fireEvent(window, new Event("resize"));
    expect(ta.style.height).toBe("240px");
    expect(ta.style.overflowY).toBe("auto");

    view.unmount();
    expect(observer.disconnect).toHaveBeenCalled();
    scrollHeight = 100;
    fireEvent(window, new Event("resize"));
    expect(ta.style.height).toBe("240px");
  });
});
