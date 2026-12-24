// @vitest-environment happy-dom
import * as React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelectChip, type SelectOption } from "@/components/controls/SelectChip";
import { Modal } from "@/components/overlays/Modal";
import { Z_LAYERS } from "@/lib/client/z";

type Format = "static" | "gif" | "svg" | "webp";

const OPTIONS: SelectOption<Format>[] = [
  { value: "static", label: "静图" },
  { value: "gif", label: "GIF 动图" },
  { value: "svg", label: "SVG 矢量图" },
];

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  vi.restoreAllMocks();
});

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function activeOption(trigger: HTMLElement): HTMLElement {
  const id = trigger.getAttribute("aria-activedescendant");
  expect(id).toBeTruthy();
  const option = document.getElementById(id as string);
  expect(option).not.toBeNull();
  return option as HTMLElement;
}

describe("SelectChip semantics", () => {
  it("names a combobox trigger with its visible label and opens a portalled listbox", async () => {
    const user = userEvent.setup();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} />);

    const trigger = screen.getByRole("combobox", { name: "格式" });
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("静图");
    const controls = trigger.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    expect(trigger.getAttribute("aria-labelledby")).toBeTruthy();
    const label = document.getElementById(trigger.getAttribute("aria-labelledby") as string);
    expect(label?.textContent).toBe("格式");
    expect(label?.className ?? "").not.toMatch(/sr-only/);
    const chevron = trigger.querySelector("svg");
    expect(chevron?.getAttribute("aria-hidden")).toBe("true");

    await user.click(trigger);
    const listbox = screen.getByRole("listbox");
    expect(listbox.id).toBe(controls);
    expect(listbox.parentElement).toBe(document.body);
    expect(listbox.style.zIndex).toBe(String(Z_LAYERS.popover));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(trigger);

    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[1].getAttribute("aria-selected")).toBe("false");
    expect(options[0].getAttribute("aria-disabled")).toBe("false");
    expect(trigger.getAttribute("aria-activedescendant")).toBe(options[0].id);
  });

  it("shows the selected option label, the placeholder fallback and option titles", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} placeholder="请选择格式" />,
    );
    const trigger = screen.getByRole("combobox", { name: "格式" });
    expect(trigger.textContent).toContain("静图");

    rerender(<SelectChip label="格式" value="webp" options={OPTIONS} onChange={() => {}} placeholder="请选择格式" />);
    expect(trigger.textContent).toContain("请选择格式");

    rerender(<SelectChip label="格式" value="svg" options={OPTIONS} onChange={() => {}} />);
    expect(trigger.textContent).toContain("SVG 矢量图");

    const optionList: SelectOption<Format>[] = [
      { value: "static", label: "静图", title: "输出静态图片" },
      { value: "gif", label: "GIF 动图" },
    ];
    rerender(<SelectChip label="格式" value="static" options={optionList} onChange={() => {}} />);
    await user.click(trigger);
    const option = screen.getByRole("option", { name: "静图" });
    expect(option.getAttribute("title")).toBe("输出静态图片");
  });
});

describe("[UI-04] SelectChip keyboard", () => {
  it("[UI-04] selects with ArrowDown then Enter (value stays static, onChange gets gif)", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });

    await user.click(trigger);
    await user.keyboard("{ArrowDown}{Enter}");

    expect(onChange).toHaveBeenCalledWith("gif");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("highlights with ArrowUp/ArrowDown wrapping and Home/End", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    await user.click(trigger);

    expect(activeOption(trigger).textContent).toContain("静图");
    await user.keyboard("{ArrowUp}");
    expect(activeOption(trigger).textContent).toContain("SVG 矢量图");
    await user.keyboard("{ArrowDown}");
    expect(activeOption(trigger).textContent).toContain("静图");
    await user.keyboard("{End}");
    expect(activeOption(trigger).textContent).toContain("SVG 矢量图");
    await user.keyboard("{Home}");
    expect(activeOption(trigger).textContent).toContain("静图");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("Escape closes without selecting and does not leak the key event to a parent listener", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const outer = vi.fn();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    window.addEventListener("keydown", outer);
    try {
      await user.click(trigger);
      await user.keyboard("{ArrowDown}");
      outer.mockClear();
      await user.keyboard("{Escape}");
    } finally {
      window.removeEventListener("keydown", outer);
    }

    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.hasAttribute("aria-activedescendant")).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(outer).not.toHaveBeenCalled();
  });

  it("uses Escape to close only the list while an enclosing Modal stays open", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <Modal open onOpenChange={onOpenChange} title="设置">
        <SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} />
      </Modal>,
    );
    const trigger = screen.getByRole("combobox", { name: "格式" });
    await user.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();

    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closes on Tab and lets focus move to the next control", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} />
        <button type="button">下一个</button>
      </div>,
    );
    const trigger = screen.getByRole("combobox", { name: "格式" });
    await user.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();
    await user.keyboard("{Tab}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "下一个" }));
  });

  it("supports printable typeahead over option labels", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    await user.click(trigger);

    await user.keyboard("g");
    expect(activeOption(trigger).textContent).toContain("GIF 动图");
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledWith("gif");
  });

  it("commits the latest options and onChange after the parent rerenders while open", async () => {
    const user = userEvent.setup();
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(
      <SelectChip label="格式" value="static" options={OPTIONS} onChange={first} />,
    );
    const trigger = screen.getByRole("combobox", { name: "格式" });
    await user.click(trigger);

    const extended: SelectOption<Format>[] = [...OPTIONS, { value: "webp", label: "WebP 动图" }];
    rerender(<SelectChip label="格式" value="static" options={extended} onChange={second} />);
    await user.keyboard("{End}{Enter}");
    expect(second).toHaveBeenCalledWith("webp");
    expect(first).not.toHaveBeenCalled();
  });
});

describe("SelectChip pointer behavior and disabled states", () => {
  it("commits a clicked option and keeps focus on the trigger", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: /SVG 矢量图/ }));
    expect(onChange).toHaveBeenCalledWith("svg");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on a pointerdown outside while keeping an inside pointerdown open", async () => {
    const user = userEvent.setup();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    await user.click(trigger);
    const listbox = screen.getByRole("listbox");
    fireEvent.pointerDown(listbox);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not open when the chip is disabled", async () => {
    const user = userEvent.setup();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} disabled />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    expect(trigger.hasAttribute("disabled")).toBe(true);
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    await user.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{ArrowDown}");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("skips disabled options with the keyboard and refuses to select them with a click", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const options: SelectOption<Format>[] = [
      { value: "static", label: "静图" },
      { value: "gif", label: "GIF 动图", disabled: true },
      { value: "svg", label: "SVG 矢量图" },
    ];
    render(<SelectChip label="格式" value="static" options={options} onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    await user.click(trigger);

    const disabled = screen.getByRole("option", { name: /GIF 动图/ });
    expect(disabled.getAttribute("aria-disabled")).toBe("true");
    expect(disabled.getAttribute("aria-selected")).toBe("false");
    fireEvent.click(disabled);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox")).toBeTruthy();

    await user.keyboard("{ArrowDown}");
    expect(activeOption(trigger).textContent).toContain("SVG 矢量图");
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledWith("svg");
  });
});

describe("SelectChip viewport placement", () => {
  it("flips upward when the space below the trigger cannot fit the list", async () => {
    const user = userEvent.setup();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    const rect = makeRect(100, window.innerHeight - 60, 120, 32);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect);
    await user.click(trigger);

    const listbox = screen.getByRole("listbox");
    const top = Number.parseFloat(listbox.style.top);
    expect(top).toBeLessThan(rect.top);
    expect(top + Number.parseFloat(listbox.style.maxHeight)).toBeLessThanOrEqual(rect.top);
    expect(listbox.style.maxHeight).not.toBe("");
  });

  it("clamps the list horizontally inside the viewport", async () => {
    const user = userEvent.setup();
    render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    const rect = makeRect(window.innerWidth - 20, 100, 120, 32);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect);
    await user.click(trigger);

    const listbox = screen.getByRole("listbox");
    const left = Number.parseFloat(listbox.style.left);
    const width = Number.parseFloat(listbox.style.width);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + width).toBeLessThanOrEqual(window.innerWidth);
    expect(width).toBeGreaterThanOrEqual(rect.width);
  });

  it("repositions on scroll/resize through rAF and cleans up listeners on unmount", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<SelectChip label="格式" value="static" options={OPTIONS} onChange={() => {}} />);
    const trigger = screen.getByRole("combobox", { name: "格式" });
    const rectSpy = vi
      .spyOn(trigger, "getBoundingClientRect")
      .mockReturnValue(makeRect(50, 100, 120, 32));
    await user.click(trigger);
    const initialTop = Number.parseFloat(screen.getByRole("listbox").style.top);
    expect(initialTop).toBe(138);

    rectSpy.mockReturnValue(makeRect(50, 200, 120, 32));
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    fireEvent.scroll(window);
    await waitFor(() => {
      expect(Number.parseFloat(screen.getByRole("listbox").style.top)).toBe(238);
    });
    expect(rafSpy).toHaveBeenCalled();

    rectSpy.mockReturnValue(makeRect(50, 300, 120, 32));
    fireEvent.resize(window);
    await waitFor(() => {
      expect(Number.parseFloat(screen.getByRole("listbox").style.top)).toBe(338);
    });

    const removeSpy = vi.spyOn(window, "removeEventListener");
    unmount();
    expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function), true);
    expect(removeSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(() => fireEvent.scroll(window)).not.toThrow();
    expect(() => fireEvent.resize(window)).not.toThrow();
  });
});
