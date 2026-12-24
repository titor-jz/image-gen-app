// @vitest-environment happy-dom
import * as React from "react";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackStackProvider, useBackLayer, useBackStack } from "@/components/app/BackStackProvider";
import { SelectChip, type SelectOption } from "@/components/controls/SelectChip";
import { Modal } from "@/components/overlays/Modal";

const native = vi.hoisted(() => ({ value: true }));
type BackHandler = () => void | Promise<void>;

const appMock = vi.hoisted(() => {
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
    for (const handler of [...backHandlers]) handler();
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
  App: { addListener: appMock.addListener, exitApp: appMock.exitApp },
}));

function Layer({
  id,
  active = true,
  onClose,
}: {
  id: string;
  active?: boolean;
  onClose: () => void;
}) {
  useBackLayer(id, active, onClose);
  return null;
}

function Wrapper({ children }: { children: React.ReactNode }) {
  return <BackStackProvider>{children}</BackStackProvider>;
}

function SizeProbe({ testId }: { testId: string }) {
  const { size } = useBackStack();
  return <span data-testid={testId}>{size}</span>;
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitForListener() {
  await waitFor(() => expect(appMock.backHandlers.size).toBe(1));
}

async function pressBack() {
  await act(async () => {
    appMock.triggerBack();
    await Promise.resolve();
  });
}

beforeEach(() => {
  native.value = true;
  appMock.reset();
});

afterEach(async () => {
  cleanup();
  document.body.style.overflow = "";
  await act(async () => {
    await Promise.resolve();
  });
});

describe("BackStackProvider", () => {
  it("is a safe no-op without a provider and never registers a native listener", () => {
    const { result } = renderHook(() => useBackStack());
    expect(result.current.size).toBe(0);

    act(() => {
      result.current.push("ghost", () => {});
      result.current.pop("ghost");
    });
    expect(result.current.size).toBe(0);

    function OutsideLayer() {
      useBackLayer("outside", true, () => {});
      return <span>outside provider is fine</span>;
    }
    expect(() => render(<OutsideLayer />)).not.toThrow();
    expect(screen.getByText("outside provider is fine")).toBeTruthy();
    expect(appMock.addListener).not.toHaveBeenCalled();
  });

  it("exposes a size and stable push/pop actions", async () => {
    const { result } = renderHook(() => useBackStack(), { wrapper: Wrapper });
    await waitForListener();
    const firstPush = result.current.push;
    const firstPop = result.current.pop;
    expect(result.current.size).toBe(0);

    act(() => result.current.push("a", () => {}));
    expect(result.current.size).toBe(1);
    expect(result.current.push).toBe(firstPush);
    expect(result.current.pop).toBe(firstPop);

    act(() => result.current.push("b", () => {}));
    expect(result.current.size).toBe(2);

    act(() => result.current.pop("a"));
    expect(result.current.size).toBe(1);
    expect(result.current.push).toBe(firstPush);
    expect(result.current.pop).toBe(firstPop);

    act(() => result.current.pop("missing"));
    expect(result.current.size).toBe(1);

    act(() => result.current.pop("b"));
    expect(result.current.size).toBe(0);
  });

  it("[UI-06] registers one backButton listener on native, closes the top layer first and exits only when empty", async () => {
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    const tree = (withB: boolean) => (
      <BackStackProvider>
        <Layer id="a" onClose={onCloseA} />
        {withB ? <Layer id="b" onClose={onCloseB} /> : null}
      </BackStackProvider>
    );
    const { rerender, unmount } = render(tree(true));
    await waitForListener();
    expect(appMock.addListener).toHaveBeenCalledTimes(1);
    expect(appMock.addListener.mock.calls[0]?.[0]).toBe("backButton");

    await pressBack();
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(onCloseA).not.toHaveBeenCalled();
    expect(appMock.exitApp).not.toHaveBeenCalled();

    rerender(tree(false));
    await pressBack();
    expect(onCloseA).toHaveBeenCalledTimes(1);
    expect(appMock.exitApp).not.toHaveBeenCalled();

    rerender(<BackStackProvider>{null}</BackStackProvider>);
    await pressBack();
    expect(appMock.exitApp).toHaveBeenCalledTimes(1);

    unmount();
    await waitFor(() => expect(appMock.handles[0]?.remove).toHaveBeenCalledTimes(1));
    expect(appMock.backHandlers.size).toBe(0);
  });

  it("calls the latest onClose callback for an active layer without changing its position", async () => {
    const onCloseA = vi.fn();
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(
      <BackStackProvider>
        <Layer id="a" onClose={onCloseA} />
        <Layer id="b" onClose={first} />
      </BackStackProvider>,
    );
    await waitForListener();

    rerender(
      <BackStackProvider>
        <Layer id="a" onClose={onCloseA} />
        <Layer id="b" onClose={second} />
      </BackStackProvider>,
    );
    await pressBack();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(onCloseA).not.toHaveBeenCalled();
  });

  it("updates the callback in place when an existing id is pushed again", async () => {
    const a1 = vi.fn();
    const a2 = vi.fn();
    const b = vi.fn();
    const { result } = renderHook(() => useBackStack(), { wrapper: Wrapper });
    await waitForListener();

    act(() => {
      result.current.push("a", a1);
      result.current.push("b", b);
    });
    expect(result.current.size).toBe(2);

    act(() => result.current.push("a", a2));
    expect(result.current.size).toBe(2);

    await pressBack();
    expect(b).toHaveBeenCalledTimes(1);
    expect(a2).not.toHaveBeenCalled();

    act(() => result.current.pop("b"));
    await pressBack();
    expect(a2).toHaveBeenCalledTimes(1);
    expect(a1).not.toHaveBeenCalled();
  });

  it("removes inactive layers and appends an inactive layer re-added with the same id on top", async () => {
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    const { rerender } = render(
      <BackStackProvider>
        <Layer id="a" onClose={onCloseA} />
        <Layer id="b" onClose={onCloseB} />
      </BackStackProvider>,
    );
    await waitForListener();

    await pressBack();
    expect(onCloseB).toHaveBeenCalledTimes(1);

    rerender(
      <BackStackProvider>
        <Layer id="a" onClose={onCloseA} />
        <Layer id="b" active={false} onClose={onCloseB} />
      </BackStackProvider>,
    );
    await pressBack();
    expect(onCloseA).toHaveBeenCalledTimes(1);

    rerender(
      <BackStackProvider>
        <Layer id="a" onClose={onCloseA} />
        <Layer id="b" onClose={onCloseB} />
      </BackStackProvider>,
    );
    await pressBack();
    expect(onCloseB).toHaveBeenCalledTimes(2);
    expect(onCloseA).toHaveBeenCalledTimes(1);
  });

  it("keeps each provider's stack independent", async () => {
    const onClose = vi.fn();
    render(
      <>
        <BackStackProvider>
          <Layer id="a" onClose={onClose} />
          <SizeProbe testId="first-size" />
        </BackStackProvider>
        <BackStackProvider>
          <SizeProbe testId="second-size" />
        </BackStackProvider>
      </>,
    );
    await waitFor(() => expect(appMock.backHandlers.size).toBe(2));
    expect(screen.getByTestId("first-size").textContent).toBe("1");
    expect(screen.getByTestId("second-size").textContent).toBe("0");
  });

  it("does not register a listener on the web platform", async () => {
    native.value = false;
    const onClose = vi.fn();
    render(
      <BackStackProvider>
        <Layer id="a" onClose={onClose} />
      </BackStackProvider>,
    );
    await settle();
    await settle();
    expect(appMock.addListener).not.toHaveBeenCalled();
    expect(appMock.exitApp).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ends a StrictMode double mount with exactly one active listener", async () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <React.StrictMode>
        <BackStackProvider>
          <Layer id="a" onClose={onClose} />
        </BackStackProvider>
      </React.StrictMode>,
    );
    await waitForListener();
    await settle();
    expect(appMock.addListener).toHaveBeenCalledTimes(1);

    await pressBack();
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    await waitFor(() => expect(appMock.backHandlers.size).toBe(0));
    expect(appMock.handles[0]?.remove).toHaveBeenCalledTimes(1);
  });

  it("leaves no active listener when unmounted before the native imports settle", async () => {
    const { unmount } = render(
      <BackStackProvider>
        <Layer id="a" onClose={() => {}} />
      </BackStackProvider>,
    );
    unmount();
    await settle();
    expect(appMock.backHandlers.size).toBe(0);
    for (const handle of appMock.handles) {
      expect(handle.remove).toHaveBeenCalledTimes(1);
    }
  });
});

describe("Android back integration with Modal and SelectChip", () => {
  it("closes an open Modal on back without exiting, then exits on the next back", async () => {
    function Host() {
      const [open, setOpen] = React.useState(true);
      return (
        <Modal open={open} onOpenChange={setOpen} title="设置">
          <button type="button">内容</button>
        </Modal>
      );
    }

    render(
      <BackStackProvider>
        <Host />
      </BackStackProvider>,
    );
    expect(await screen.findByRole("dialog")).toBeTruthy();
    await waitForListener();

    await pressBack();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(appMock.exitApp).not.toHaveBeenCalled();

    await pressBack();
    expect(appMock.exitApp).toHaveBeenCalledTimes(1);
  });

  it("closes an open SelectChip listbox before the enclosing Modal on back", async () => {
    type Format = "static" | "gif";
    const options: SelectOption<Format>[] = [
      { value: "static", label: "静图" },
      { value: "gif", label: "GIF 动图" },
    ];
    const user = userEvent.setup();

    function Host() {
      const [open, setOpen] = React.useState(true);
      return (
        <Modal open={open} onOpenChange={setOpen} title="设置">
          <SelectChip label="格式" value="static" options={options} onChange={() => {}} />
        </Modal>
      );
    }

    render(
      <BackStackProvider>
        <Host />
      </BackStackProvider>,
    );
    await waitForListener();

    await user.click(screen.getByRole("combobox", { name: "格式" }));
    expect(screen.getByRole("listbox")).toBeTruthy();

    await pressBack();
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(appMock.exitApp).not.toHaveBeenCalled();

    await pressBack();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(appMock.exitApp).not.toHaveBeenCalled();

    await pressBack();
    expect(appMock.exitApp).toHaveBeenCalledTimes(1);
  });
});

