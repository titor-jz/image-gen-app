// @vitest-environment happy-dom
import * as React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeSwitcher } from "@/components/app/NodeSwitcher";
import { StorageWriteError, createStorage, type ApiProfile } from "@/lib/client/storage";
import { hydrateStores, resetStoresForTests, useConfigStore, useSettingsStore } from "@/lib/client/state";
import { memoryStorage } from "../helpers/memory-storage";

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));

function profile(id: string, overrides: Partial<ApiProfile> = {}): ApiProfile {
  return { id, name: "节点 " + id, baseUrl: "https://" + id + ".example/v1", apiKey: "key-" + id, proxyUrl: "", ...overrides };
}

async function seed(profiles: ApiProfile[], activeId = profiles[0]?.id ?? "") {
  resetStoresForTests();
  const storage = createStorage(memoryStorage());
  if (profiles.length > 0) {
    storage.writeProfiles(profiles);
    if (activeId) storage.writeActiveId(activeId);
  }
  await hydrateStores(storage);
  return storage;
}

beforeEach(() => { resetStoresForTests(); toastMock.error.mockReset(); });
afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetStoresForTests();
});

describe("[UI-03][UI-22] NodeSwitcher", () => {
  it("shows the active node name and lists every option with listbox semantics", async () => {
    await seed([profile("p1"), profile("p2")]);
    const user = userEvent.setup();
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    expect(trigger.textContent).toContain("节点 p1");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await user.click(trigger);
    const listbox = screen.getByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options.map((option) => option.textContent?.trim())).toEqual(["节点 p1", "节点 p2"]);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[1].getAttribute("aria-selected")).toBe("false");
  });

  it("switches active node with the keyboard and reflects the store value", async () => {
    await seed([profile("p1"), profile("p2"), profile("p3")]);
    const user = userEvent.setup();
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    await user.click(trigger);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(useConfigStore.getState().activeId).toBe("p2");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.textContent).toContain("节点 p2");
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    await user.keyboard("{End}{Enter}");
    expect(useConfigStore.getState().activeId).toBe("p3");
    expect(trigger.textContent).toContain("节点 p3");
    await user.click(trigger);
    await user.keyboard("{Home}{Enter}");
    expect(useConfigStore.getState().activeId).toBe("p1");
  });

  it("[UI-22] opens with ArrowDown, selects with Space, and Escape closes while focus returns to the trigger", async () => {
    await seed([profile("p1"), profile("p2")]);
    const user = userEvent.setup();
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("listbox")).toBeTruthy();
    await user.keyboard("{ArrowDown}");
    await user.keyboard(" ");
    expect(useConfigStore.getState().activeId).toBe("p2");
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(useConfigStore.getState().activeId).toBe("p2");
  });

  it("closes on an outside pointerdown", async () => {
    await seed([profile("p1"), profile("p2")]);
    const user = userEvent.setup();
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    await user.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("shows the empty-state text on a disabled trigger when there are no nodes", async () => {
    await seed([]);
    const user = userEvent.setup();
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    expect(trigger.hasAttribute("disabled")).toBe(true);
    expect(trigger.textContent).toContain("尚未配置节点，请在设置中添加");
    await user.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("falls back to 未命名节点 for an empty name", async () => {
    await seed([profile("p1", { name: "   " }), profile("p2", { name: "节点二" })]);
    const user = userEvent.setup();
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    expect(trigger.textContent).toContain("未命名节点");
    await user.click(trigger);
    expect(screen.getByRole("option", { name: /未命名节点/ })).toBeTruthy();
  });

  it("updates immediately when activeId changes and after the active node is deleted", async () => {
    await seed([profile("p1"), profile("p2")]);
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    expect(trigger.textContent).toContain("节点 p1");
    act(() => { useConfigStore.setState({ activeId: "p2" }); });
    expect(trigger.textContent).toContain("节点 p2");
    act(() => { useConfigStore.getState().deleteProfile("p2"); });
    expect(useConfigStore.getState().activeId).toBe("p1");
    expect(trigger.textContent).toContain("节点 p1");
    act(() => { useConfigStore.getState().deleteProfile("p1"); });
    expect(trigger.textContent).toContain("尚未配置节点，请在设置中添加");
    expect(trigger.hasAttribute("disabled")).toBe(true);
  });

  it("[UI-22] clears the displayed active name when profiles are emptied directly", async () => {
    await seed([profile("p1"), profile("p2")]);
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    expect(trigger.textContent).toContain("节点 p1");
    act(() => { useConfigStore.setState({ profiles: [], activeId: "" }); });
    expect(trigger.textContent).toContain("尚未配置节点，请在设置中添加");
    expect(trigger.hasAttribute("disabled")).toBe(true);
    expect(trigger.textContent).not.toContain("节点 p1");
  });

  it("filters options by node kind and auto-selects the first compatible node when mode changes", async () => {
    await seed([profile("g", { name: "GPT 节点", kind: "gpt" }), profile("b", { name: "香蕉节点", kind: "banana" }), profile("legacy", { name: "旧节点" })], "g");
    const user = userEvent.setup();
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    await user.click(trigger);
    expect(within(screen.getByRole("listbox")).getAllByRole("option").map((item) => item.textContent?.trim())).toEqual(["GPT 节点", "旧节点"]);
    await user.keyboard("{Escape}");
    act(() => { useSettingsStore.getState().setMode("banana"); });
    expect(useConfigStore.getState().activeId).toBe("b");
    expect(useSettingsStore.getState().mode).toBe("banana");
    expect(trigger.textContent).toContain("香蕉节点");
    await user.click(trigger);
    expect(within(screen.getByRole("listbox")).getAllByRole("option").map((item) => item.textContent?.trim())).toEqual(["香蕉节点", "旧节点"]);
  });

  it("still shows the mode-specific placeholder for an incompatible active node left by external state", async () => {
    await seed([profile("g", { name: "GPT 节点", kind: "gpt" }), profile("b", { name: "香蕉节点", kind: "banana" })], "g");
    render(<NodeSwitcher />);
    act(() => { useSettingsStore.setState({ mode: "banana" }); });
    expect(useConfigStore.getState().activeId).toBe("g");
    expect(screen.getByRole("combobox", { name: "切换节点" }).textContent).toContain("选择香蕉节点");
  });

  it("auto-selects a legacy node when it is the first compatible node", async () => {
    await seed([profile("g", { name: "GPT 节点", kind: "gpt" }), profile("legacy", { name: "旧节点" })], "g");
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    act(() => { useSettingsStore.getState().setMode("banana"); });
    expect(useConfigStore.getState().activeId).toBe("legacy");
    expect(trigger.textContent).toContain("旧节点");
  });

  it("disables with a mode-specific message when no compatible typed node exists", async () => {
    await seed([profile("g", { name: "GPT 节点", kind: "gpt" })], "g");
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    act(() => { useSettingsStore.getState().setMode("banana"); });
    expect(useConfigStore.getState().activeId).toBe("");
    expect(trigger.hasAttribute("disabled")).toBe(true);
    expect(trigger.textContent).toContain("没有香蕉节点，请去设置添加");
  });

  it("toasts when setActiveId fails and leaves the active node unchanged", async () => {
    const storage = await seed([profile("p1"), profile("p2")]);
    vi.spyOn(storage, "writeActiveId").mockImplementationOnce(() => { throw new StorageWriteError("image-gen-active-id"); });
    const user = userEvent.setup();
    render(<NodeSwitcher />);
    const trigger = screen.getByRole("combobox", { name: "切换节点" });
    await user.click(trigger);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(toastMock.error).toHaveBeenCalled();
    expect(useConfigStore.getState().activeId).toBe("p1");
    expect(trigger.textContent).toContain("节点 p1");
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
