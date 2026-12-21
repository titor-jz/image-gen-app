// @vitest-environment happy-dom
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopyButton } from "@/components/controls/CopyButton";
import { Modal } from "@/components/overlays/Modal";
import { Z_LAYERS } from "@/lib/client/z";

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
});

function collectSources(entry: string): string[] {
  if (!existsSync(entry)) return [];
  const stat = statSync(entry);
  if (stat.isFile()) return [entry.split(path.sep).join("/")];
  return readdirSync(entry, { withFileTypes: true }).flatMap((item) => {
    const full = path.join(entry, item.name);
    return item.isDirectory() ? collectSources(full) : [full.split(path.sep).join("/")];
  });
}

function backdrop(): HTMLElement {
  const element = document.querySelector('[data-slot="modal-backdrop"]');
  expect(element).not.toBeNull();
  return element as HTMLElement;
}

describe("[UI-25] unified z layers", () => {
  it("scans only the new component scope for z-[number] literals and routes Modal/SelectChip through Z_LAYERS", () => {
    expect(Z_LAYERS).toEqual({ popover: 65, modal: 60, viewer: 70, nestedDialog: 80 });
    const roots = [
      "components/overlays",
      "components/controls",
      "components/ui/scroll-lock.tsx",
      "components/app",
      "lib/client/z.ts",
    ];
    const files = roots.flatMap(collectSources);
    expect(files).toContain("components/overlays/Modal.tsx");
    expect(files).toContain("components/controls/SelectChip.tsx");
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/z-\[\d+\]/);
    }
    expect(readFileSync("components/overlays/Modal.tsx", "utf8")).toMatch(/\bZ_LAYERS\b/);
    expect(readFileSync("components/controls/SelectChip.tsx", "utf8")).toMatch(/\bZ_LAYERS\b/);
  });

  it("applies the modal layer to both the backdrop and the dialog popup", () => {
    render(
      <Modal open onOpenChange={() => {}} title="层级">
        内容
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "层级" });
    expect(backdrop().style.zIndex).toBe(String(Z_LAYERS.modal));
    expect(dialog.style.zIndex).toBe(String(Z_LAYERS.modal));
  });

  it("uses the same custom zIndex for nested dialogs", () => {
    render(
      <Modal open onOpenChange={() => {}} title="日志详情" zIndex={Z_LAYERS.nestedDialog}>
        内容
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "日志详情" });
    expect(dialog.style.zIndex).toBe(String(Z_LAYERS.nestedDialog));
    expect(backdrop().style.zIndex).toBe(String(Z_LAYERS.nestedDialog));
  });
});

describe("Modal semantics", () => {
  it("renders a labelled modal dialog with description and a close button named 关闭", () => {
    render(
      <Modal open onOpenChange={() => {}} title="设置" description="调整生图接口">
        <p>内容</p>
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "设置" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.textContent).toContain("设置");
    const describedBy = dialog.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)?.textContent).toBe("调整生图接口");
    const close = screen.getByRole("button", { name: "关闭" });
    expect(close.getAttribute("aria-label")).toBe("关闭");
    expect(dialog.contains(close)).toBe(true);
  });

  it("allows ariaLabel to override the visible title as the accessible name", () => {
    render(
      <Modal open onOpenChange={() => {}} title="对话列表" ariaLabel="历史记录">
        内容
      </Modal>,
    );
    expect(screen.getByRole("dialog", { name: "历史记录" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "对话列表" })).toBeNull();
    expect(document.body.textContent).toContain("对话列表");
  });

  it("omits the close button when hideClose is set and exposes the required scroll container class", () => {
    render(
      <Modal open onOpenChange={() => {}} title="无关闭按钮" hideClose>
        内容
      </Modal>,
    );
    expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();
    const dialog = screen.getByRole("dialog", { name: "无关闭按钮" });
    expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog.className).toContain("overflow-y-auto");
  });
});

describe("Modal dismissal and focus", () => {
  it("calls onOpenChange(false) for Escape and backdrop clicks", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <Modal open onOpenChange={onOpenChange} title="设置">
        内容
      </Modal>,
    );

    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);

    onOpenChange.mockClear();
    await user.click(backdrop());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("calls onOpenChange(false) from the close button", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <Modal open onOpenChange={onOpenChange} title="设置">
        内容
      </Modal>,
    );
    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("traps focus in the dialog and restores focus to the button that opened it", async () => {
    const user = userEvent.setup();

    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            打开设置
          </button>
          <Modal open={open} onOpenChange={setOpen} title="设置">
            <button type="button">内部按钮</button>
          </Modal>
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "打开设置" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    for (let i = 0; i < 5; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe("[UI-07] body scroll lock", () => {
  it("[UI-07] nested modals keep body locked until the last one closes", () => {
    const { rerender } = render(
      <Modal open onOpenChange={() => {}} title="A">
        <Modal open onOpenChange={() => {}} title="B">
          x
        </Modal>
      </Modal>,
    );
    expect(document.body.style.overflow).toBe("hidden");
    rerender(
      <Modal open onOpenChange={() => {}} title="A">
        a
      </Modal>,
    );
    expect(document.body.style.overflow).toBe("hidden");
    rerender(
      <Modal open={false} onOpenChange={() => {}} title="A">
        a
      </Modal>,
    );
    expect(document.body.style.overflow).toBe("");
  });

  it("restores the overflow value that was present before the lock", () => {
    document.body.style.overflow = "scroll";
    const { rerender } = render(
      <Modal open onOpenChange={() => {}} title="A">
        a
      </Modal>,
    );
    expect(document.body.style.overflow).toBe("hidden");
    rerender(
      <Modal open={false} onOpenChange={() => {}} title="A">
        a
      </Modal>,
    );
    expect(document.body.style.overflow).toBe("scroll");
  });

  it("[UI-07] keeps a module-level reference count that releases only once", async () => {
    const { lockBodyScroll } = await import("@/components/ui/scroll-lock");
    document.body.style.overflow = "clip";
    const releaseFirst = lockBodyScroll();
    expect(document.body.style.overflow).toBe("hidden");
    const releaseSecond = lockBodyScroll();
    releaseFirst();
    expect(document.body.style.overflow).toBe("hidden");
    releaseFirst();
    expect(document.body.style.overflow).toBe("hidden");
    releaseSecond();
    expect(document.body.style.overflow).toBe("clip");
    releaseSecond();
    expect(document.body.style.overflow).toBe("clip");
  });

  it("is StrictMode-safe when a modal mounts and unmounts", () => {
    const { unmount } = render(
      <React.StrictMode>
        <Modal open onOpenChange={() => {}} title="A">
          a
        </Modal>
      </React.StrictMode>,
    );
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(document.body.style.overflow).toBe("");
  });
});

describe("[UI-18] CopyButton", () => {
  function useClipboard(writeText: (text: string) => Promise<void>) {
    const spy = vi.fn(writeText);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: spy },
    });
    return spy;
  }

  it("copies text and shows data-copied feedback while keeping the original aria-label, resetting after 1500ms", async () => {
    vi.useFakeTimers();
    const writeText = useClipboard(async () => {});
    render(<CopyButton text="sk-secret" label="复制 API Key" />);
    const button = screen.getByRole("button", { name: "复制 API Key" });
    expect(button.getAttribute("data-copied")).not.toBe("true");

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("sk-secret");
    expect(button.getAttribute("data-copied")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("复制 API Key");
    expect(button.getAttribute("title")).toBe("已复制");
    expect(screen.getByRole("status").textContent).toContain("已复制");

    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(button.getAttribute("data-copied")).toBe("true");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.getAttribute("data-copied")).not.toBe("true");
    expect(button.getAttribute("aria-label")).toBe("复制 API Key");
  });

  it("uses exactly one 1500ms timer per click, clears it on a repeated click, and clears it on unmount", async () => {
    vi.useFakeTimers();
    useClipboard(async () => {});
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const { unmount } = render(<CopyButton text="x" label="复制内容" />);
    const button = screen.getByRole("button", { name: "复制内容" });

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 1500)).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 1500)).toHaveLength(2);
    expect(clearTimeoutSpy).toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(button.getAttribute("data-copied")).toBe("true");

    unmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a pending timer on unmount without reporting a setState-after-unmount error", async () => {
    vi.useFakeTimers();
    useClipboard(async () => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { unmount } = render(<CopyButton text="x" label="复制内容" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "复制内容" }));
      await Promise.resolve();
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("reports a failed copy through its title and status instead of throwing", async () => {
    vi.useFakeTimers();
    useClipboard(async () => {
      throw new Error("permission denied");
    });
    render(<CopyButton text="x" label="复制 API Key" />);
    const button = screen.getByRole("button", { name: "复制 API Key" });
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(button.getAttribute("data-copied")).not.toBe("true");
    expect(button.getAttribute("title")).toMatch(/失败/);
    expect(screen.getByRole("status").textContent).toMatch(/失败/);
    expect(button.getAttribute("aria-label")).toBe("复制 API Key");
  });

  it("fails silently when navigator.clipboard is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    render(<CopyButton text="x" label="复制 API Key" />);
    const button = screen.getByRole("button", { name: "复制 API Key" });
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(button.getAttribute("data-copied")).not.toBe("true");
    expect(button.getAttribute("title")).toMatch(/失败/);
  });
});
