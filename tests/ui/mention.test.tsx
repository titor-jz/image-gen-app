// @vitest-environment happy-dom
import * as React from "react";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackStackProvider, useBackStack } from "@/components/app/BackStackProvider";
import { PromptEditor } from "@/components/input/PromptEditor";

const native = vi.hoisted(() => ({ value: false }));
type BackHandler = () => void | Promise<void>;

const capacitorMock = vi.hoisted(() => {
  const backHandlers = new Set<BackHandler>();
  const handles: Array<{ remove: ReturnType<typeof vi.fn> }> = [];
  const addListener = vi.fn(async (_eventName: string, handler: BackHandler) => {
    backHandlers.add(handler);
    const handle = {
      remove: vi.fn(async () => {
        backHandlers.delete(handler);
      }),
    };
    handles.push(handle);
    return handle;
  });
  const exitApp = vi.fn(async () => {});
  const triggerBack = () => {
    for (const handler of [...backHandlers]) void handler();
  };
  const reset = () => {
    backHandlers.clear();
    handles.length = 0;
    addListener.mockClear();
    exitApp.mockClear();
  };
  return { backHandlers, handles, addListener, exitApp, triggerBack, reset };
});

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => native.value },
}));

vi.mock("@capacitor/app", () => ({
  App: { addListener: capacitorMock.addListener, exitApp: capacitorMock.exitApp },
}));

const references = [
  { label: 1, fileName: "cat.png", previewUrl: "blob:cat" },
  { label: 2, fileName: "dog.png", previewUrl: "blob:dog" },
  { label: 3, fileName: "bird.png", previewUrl: "blob:bird" },
];

const noop = () => {};

function changeAt(ta: HTMLTextAreaElement, value: string, cursor: number = value.length) {
  fireEvent.change(ta, { target: { value, selectionStart: cursor } });
}

async function flushFrame() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function getListbox() {
  return screen.getByRole("listbox", { name: "选择参考图片" });
}

function StatefulEditor({ onChange }: { onChange?: (value: string) => void } = {}) {
  const [value, setValue] = React.useState("");
  return (
    <PromptEditor
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
      onSubmit={noop}
      references={references}
    />
  );
}

function SizeProbe() {
  const { size } = useBackStack();
  return <span data-testid="stack-size">{size}</span>;
}

type AnyCalls = ReadonlyArray<readonly unknown[]>;

function netListenerCalls(addCalls: AnyCalls, removeCalls: AnyCalls, type: string): number {
  return (
    addCalls.filter((call) => call[0] === type).length -
    removeCalls.filter((call) => call[0] === type).length
  );
}

afterEach(async () => {
  cleanup();
  native.value = false;
  capacitorMock.reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await act(async () => {
    await Promise.resolve();
  });
});

describe("PromptEditor mentions", () => {
  it("[UI-05] opens a portalled listbox with thumbnails, labels and file names and filters candidates", () => {
    const view = render(
      <PromptEditor value="" onChange={vi.fn()} onSubmit={noop} references={references} />,
    );
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    changeAt(ta, "@", 1);

    const listbox = getListbox();
    expect(view.container.contains(listbox)).toBe(false);
    expect(document.body.contains(listbox)).toBe(true);
    expect(within(listbox).getByText("选择参考图片（3 张）")).toBeTruthy();

    let options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[1].getAttribute("aria-selected")).toBe("false");
    expect(within(options[0]).getByText("图1")).toBeTruthy();
    expect(within(options[0]).getByText("cat.png")).toBeTruthy();
    const thumbnail = within(options[0]).getByRole("img");
    expect(thumbnail.getAttribute("src")).toBe("blob:cat");
    expect(thumbnail.getAttribute("alt")).toBe("cat.png");

    changeAt(ta, "@图2", 3);
    options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain("图2");
    expect(options[0].textContent).toContain("dog.png");
    expect(within(getListbox()).getByText("选择参考图片（1 张）")).toBeTruthy();

    changeAt(ta, "@2", 2);
    options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain("dog.png");

    changeAt(ta, "@CAT", 4);
    options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain("cat.png");

    changeAt(ta, "@zzz", 4);
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(within(getListbox()).getByText("选择参考图片（0 张）")).toBeTruthy();

    changeAt(ta, "@", 1);
    expect(screen.getAllByRole("option")).toHaveLength(3);

    changeAt(ta, "@图 ", 3);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("[UI-05] ArrowUp/ArrowDown wrap, Enter and Tab select, and Escape closes the listbox", () => {
    const onChange = vi.fn();
    render(<PromptEditor value="" onChange={onChange} onSubmit={noop} references={references} />);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    changeAt(ta, "选@图", 3);
    expect(getListbox()).toBeTruthy();

    const options = () => screen.getAllByRole("option");
    expect(options()[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(ta, { key: "ArrowDown" });
    expect(options()[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(ta, { key: "ArrowUp" });
    expect(options()[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(ta, { key: "ArrowUp" });
    expect(options()[2].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(ta, { key: "ArrowDown" });
    expect(options()[0].getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(ta, { key: "Tab" });
    expect(onChange).toHaveBeenLastCalledWith("选@图1 ");
    expect(screen.queryByRole("listbox")).toBeNull();

    changeAt(ta, "选@图", 3);
    expect(getListbox()).toBeTruthy();
    const callsBeforeEscape = onChange.mock.calls.length;
    fireEvent.keyDown(ta, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(callsBeforeEscape);

    changeAt(ta, "选@图", 3);
    fireEvent.keyDown(ta, { key: "ArrowDown" });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("选@图2 ");
  });

  it("[UI-05] IME composition blocks mention selection and keyboard navigation supports listbox", () => {
    const onChange = vi.fn();
    render(<PromptEditor value="" onChange={onChange} onSubmit={noop} references={references} />);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    changeAt(ta, "换@图", 3);
    expect(getListbox()).toBeTruthy();

    fireEvent.compositionStart(ta);
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalledWith(expect.stringContaining("@图1"));
    fireEvent.keyDown(ta, { key: "Tab" });
    expect(onChange).not.toHaveBeenCalledWith(expect.stringContaining("@图1"));
    fireEvent.compositionEnd(ta);
    fireEvent.keyDown(ta, { key: "Enter", isComposing: true });
    expect(onChange).not.toHaveBeenCalledWith(expect.stringContaining("@图1"));
    fireEvent.keyDown(ta, { key: "ArrowDown" });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("换@图2 ");
  });

  it("[UI-05] closes for whitespace or an overlong query and keeps an empty list for no matches", () => {
    const onChange = vi.fn();
    render(<PromptEditor value="" onChange={onChange} onSubmit={noop} references={references} />);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;

    for (const value of ["@a b", "@a\nb", "@a\tb"]) {
      changeAt(ta, value);
      expect(screen.queryByRole("listbox")).toBeNull();
    }

    changeAt(ta, "@" + "a".repeat(41));
    expect(screen.queryByRole("listbox")).toBeNull();

    changeAt(ta, "@" + "a".repeat(40));
    expect(getListbox()).toBeTruthy();
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(within(getListbox()).getByText("选择参考图片（0 张）")).toBeTruthy();

    changeAt(ta, "@zzz", 4);
    expect(getListbox()).toBeTruthy();
    expect(screen.queryAllByRole("option")).toHaveLength(0);

    changeAt(ta, "@图", 2);
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });

  it("[UI-05][UI-06] clicking an option replaces only the last @ through the cursor and restores focus after the tag", async () => {
    const changes: string[] = [];
    render(<StatefulEditor onChange={(next) => changes.push(next)} />);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;

    changeAt(ta, "前@图后文", 3);
    const option = screen.getAllByRole("option")[1];
    fireEvent.mouseDown(option);
    expect(getListbox()).toBeTruthy();
    fireEvent.click(option);

    expect(ta.value).toBe("前@图2 后文");
    expect(changes.at(-1)).toBe("前@图2 后文");
    expect(screen.queryByRole("listbox")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(ta);
    expect(ta.selectionStart).toBe(5);
    expect(ta.selectionEnd).toBe(5);

    changeAt(ta, "@旧 @图后", 5);
    fireEvent.click(screen.getAllByRole("option")[0]);
    expect(ta.value).toBe("@旧 @图1 后");
  });

  it("[UI-30] closes on window scroll or resize, cleans up its listeners and does not duplicate them when reopened", () => {
    const winAdd = vi.spyOn(window, "addEventListener");
    const winRemove = vi.spyOn(window, "removeEventListener");
    const docAdd = vi.spyOn(document, "addEventListener");
    const docRemove = vi.spyOn(document, "removeEventListener");
    const view = render(
      <PromptEditor value="" onChange={vi.fn()} onSubmit={noop} references={references} />,
    );
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    const netWin = (type: string) => netListenerCalls(winAdd.mock.calls, winRemove.mock.calls, type);
    const netDoc = (type: string) => netListenerCalls(docAdd.mock.calls, docRemove.mock.calls, type);
    const scroll0 = netWin("scroll");
    const resize0 = netWin("resize");
    const down0 = netDoc("mousedown");
    expect(resize0).toBe(1);

    changeAt(ta, "@", 1);
    expect(netWin("scroll")).toBe(scroll0 + 1);
    expect(netWin("resize")).toBe(resize0 + 1);
    expect(netDoc("mousedown")).toBe(down0 + 1);

    fireEvent(window, new Event("scroll"));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(netWin("scroll")).toBe(scroll0);
    expect(netWin("resize")).toBe(resize0);
    expect(netDoc("mousedown")).toBe(down0);

    changeAt(ta, "@", 1);
    expect(netWin("scroll")).toBe(scroll0 + 1);
    expect(netWin("resize")).toBe(resize0 + 1);
    expect(netDoc("mousedown")).toBe(down0 + 1);
    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(netWin("scroll")).toBe(scroll0);
    expect(netWin("resize")).toBe(resize0);
    expect(netDoc("mousedown")).toBe(down0);

    changeAt(ta, "@", 1);
    view.unmount();
    expect(netWin("scroll")).toBe(scroll0);
    expect(netWin("resize")).toBe(resize0 - 1);
    expect(netDoc("mousedown")).toBe(down0);
  });

  it("[UI-30] closes on an outside mousedown but not on a mousedown inside the listbox", () => {
    render(<PromptEditor value="" onChange={vi.fn()} onSubmit={noop} references={references} />);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    changeAt(ta, "@", 1);
    const option = screen.getAllByRole("option")[0];
    fireEvent.mouseDown(within(option).getByText("cat.png"));
    expect(getListbox()).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("[UI-06] Android back closes only the mention popup and pops its back layer", async () => {
    native.value = true;
    render(
      <BackStackProvider>
        <StatefulEditor />
        <SizeProbe />
      </BackStackProvider>,
    );
    await waitFor(() => expect(capacitorMock.backHandlers.size).toBe(1));
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    changeAt(ta, "@图", 2);
    expect(getListbox()).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("stack-size").textContent).toBe("1"));

    await act(async () => {
      capacitorMock.triggerBack();
      await Promise.resolve();
    });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("combobox", { name: "提示词" })).toBe(ta);
    expect(ta.value).toBe("@图");
    await waitFor(() => expect(screen.getByTestId("stack-size").textContent).toBe("0"));
    expect(capacitorMock.exitApp).not.toHaveBeenCalled();

    await act(async () => {
      capacitorMock.triggerBack();
      await Promise.resolve();
    });
    expect(capacitorMock.exitApp).toHaveBeenCalledTimes(1);
  });
  it("[UI-05] exposes combobox-to-listbox ARIA relations and a stable active option id", () => {
    render(<PromptEditor value="" onChange={vi.fn()} onSubmit={noop} references={references} />);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;

    expect(ta.getAttribute("aria-haspopup")).toBe("listbox");
    expect(ta.getAttribute("aria-expanded")).toBe("false");
    expect(ta.hasAttribute("aria-controls")).toBe(false);
    expect(ta.hasAttribute("aria-activedescendant")).toBe(false);

    changeAt(ta, "@", 1);
    const listbox = getListbox();
    expect(listbox.id).toBeTruthy();
    expect(ta.getAttribute("aria-controls")).toBe(listbox.id);
    expect(ta.getAttribute("aria-expanded")).toBe("true");
    let options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(new Set(options.map((option) => option.id)).size).toBe(3);
    expect(options.every((option) => option.id.length > 0)).toBe(true);
    expect(ta.getAttribute("aria-activedescendant")).toBe(options[0].id);

    const dogId = options.find((option) => option.textContent?.includes("dog.png"))!.id;
    fireEvent.keyDown(ta, { key: "ArrowDown" });
    expect(ta.getAttribute("aria-activedescendant")).toBe(dogId);

    changeAt(ta, "@图2", 3);
    options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0].id).toBe(dogId);
    expect(ta.getAttribute("aria-activedescendant")).toBe(dogId);

    changeAt(ta, "@zzz", 4);
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(getListbox().id).toBe(listbox.id);
    expect(ta.getAttribute("aria-controls")).toBe(listbox.id);
    expect(ta.getAttribute("aria-expanded")).toBe("true");
    expect(ta.hasAttribute("aria-activedescendant")).toBe(false);

    fireEvent.keyDown(ta, { key: "Escape" });
    expect(ta.getAttribute("aria-expanded")).toBe("false");
    expect(ta.hasAttribute("aria-controls")).toBe(false);
    expect(ta.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("[UI-05] treats selectionStart 0 as the start of the value and closes on 0-candidate Tab", () => {
    const onChange = vi.fn();
    render(<PromptEditor value="" onChange={onChange} onSubmit={noop} references={references} />);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;

    changeAt(ta, "@图", 0);
    expect(screen.queryByRole("listbox")).toBeNull();
    changeAt(ta, "x@图", 0);
    expect(screen.queryByRole("listbox")).toBeNull();

    changeAt(ta, "@zzz", 4);
    expect(getListbox()).toBeTruthy();
    expect(ta.hasAttribute("aria-activedescendant")).toBe(false);
    const callsBeforeTab = onChange.mock.calls.length;
    const tab = createEvent.keyDown(ta, { key: "Tab" });
    fireEvent(ta, tab);
    expect(tab.defaultPrevented).toBe(false);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(ta.getAttribute("aria-expanded")).toBe("false");
    expect(onChange).toHaveBeenCalledTimes(callsBeforeTab);

    changeAt(ta, "@图", 2);
    expect(getListbox()).toBeTruthy();
  });

  it("[UI-05] Ctrl/Cmd+Enter submits instead of selecting the highlighted mention", () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    render(
      <PromptEditor value="" onChange={onChange} onSubmit={onSubmit} references={references} />,
    );
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    changeAt(ta, "@图", 2);
    expect(getListbox()).toBeTruthy();
    const callsBeforeSubmit = onChange.mock.calls.length;

    const ctrl = createEvent.keyDown(ta, { key: "Enter", ctrlKey: true });
    fireEvent(ta, ctrl);
    expect(ctrl.defaultPrevented).toBe(true);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(callsBeforeSubmit);

    const meta = createEvent.keyDown(ta, { key: "Enter", metaKey: true });
    fireEvent(ta, meta);
    expect(meta.defaultPrevented).toBe(true);
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(callsBeforeSubmit);

    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("@图1 ");
  });

  it("[UI-05] repositions the mention listbox after auto-grow measures in the next animation frame", async () => {
    render(<StatefulEditor />);
    const ta = screen.getByRole("combobox", { name: "提示词" }) as HTMLTextAreaElement;
    let scrollHeight = 100;
    Object.defineProperty(ta, "scrollHeight", { configurable: true, get: () => scrollHeight });
    ta.getBoundingClientRect = () =>
      ({
        x: 10,
        y: 20,
        left: 10,
        top: 20,
        width: 300,
        height: parseFloat(ta.style.height) || 100,
        right: 310,
        bottom: 20 + (parseFloat(ta.style.height) || 100),
        toJSON: () => ({}),
      }) as DOMRect;
    await flushFrame();
    expect(ta.style.height).toBe("100px");

    scrollHeight = 180;
    changeAt(ta, "@", 1);
    const listbox = getListbox();
    expect(ta.style.height).toBe("100px");
    expect(listbox.style.top).toBe("126px");
    await flushFrame();
    expect(ta.style.height).toBe("180px");
    expect(getListbox().style.top).toBe("206px");
    expect(getListbox()).toBe(listbox);
  });
});
