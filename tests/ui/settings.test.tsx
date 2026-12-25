// @vitest-environment happy-dom
import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsDialog } from "@/components/overlays/SettingsDialog";
import { getErrorMessage } from "@/lib/core/errors";
import { EMPTY_OPTIMIZE_CONFIG, StorageWriteError, createStorage, type ApiProfile, type OptimizeConfig } from "@/lib/client/storage";
import { hydrateStores, resetStoresForTests, useConfigStore, useSettingsStore } from "@/lib/client/state";
import { memoryStorage } from "../helpers/memory-storage";

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));

function profile(id: string, overrides: Partial<ApiProfile> = {}): ApiProfile {
  return { id, name: "节点 " + id, baseUrl: "https://" + id + ".example/v1", apiKey: "key-" + id, proxyUrl: "", kind: "gpt", ...overrides };
}

function jsonResponse(payload: unknown, init: { ok?: boolean; status?: number } = {}) {
  const ok = init.ok ?? true;
  return { ok, status: init.status ?? (ok ? 200 : 400), json: vi.fn(async () => payload) } as unknown as Response;
}

type SeedOptions = { profiles?: ApiProfile[]; activeId?: string; optimize?: OptimizeConfig };
async function seed(options: SeedOptions = {}) {
  resetStoresForTests();
  const profiles = options.profiles ?? [profile("p1")];
  const storage = createStorage(memoryStorage());
  if (profiles.length > 0) {
    storage.writeProfiles(profiles);
    const activeId = options.activeId ?? profiles[0].id;
    if (activeId) storage.writeActiveId(activeId);
  }
  if (options.optimize) storage.writeOptimizeConfig(options.optimize);
  await hydrateStores(storage);
  return { storage, profiles };
}

beforeEach(() => {
  resetStoresForTests();
  toastMock.error.mockReset();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ models: [] })));
});
afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
  resetStoresForTests();
});

describe("[UI-03][UI-04] dialog shell and tabs", () => {
  it("exposes three horizontal tabs and switches GPT/banana/optimize with arrow/Home/End keys", async () => {
    await seed();
    render(<SettingsDialog open onOpenChange={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const tablist = within(dialog).getByRole("tablist");
    expect(tablist.className).toContain("flex");
    const gptTab = within(tablist).getByRole("tab", { name: "GPT生图节点" });
    const bananaTab = within(tablist).getByRole("tab", { name: "香蕉生图节点" });
    const optimizeTab = within(tablist).getByRole("tab", { name: "提示词优化" });
    expect(within(tablist).getAllByRole("tab").map((item) => item.textContent)).toEqual(["GPT生图节点", "香蕉生图节点", "提示词优化"]);
    expect(gptTab.getAttribute("aria-selected")).toBe("true");
    expect(bananaTab.getAttribute("aria-selected")).toBe("false");
    expect(optimizeTab.getAttribute("aria-selected")).toBe("false");
    expect(gptTab.tabIndex).toBe(0);
    expect(bananaTab.tabIndex).toBe(-1);
    expect(optimizeTab.tabIndex).toBe(-1);
    const panel = within(dialog).getByRole("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe(gptTab.id);
    expect(gptTab.getAttribute("aria-controls")).toBe(panel.id);
    expect(bananaTab.getAttribute("aria-controls")).toBeNull();
    gptTab.focus();
    fireEvent.keyDown(gptTab, { key: "ArrowRight" });
    expect(bananaTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(bananaTab);
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(bananaTab.id);
    fireEvent.keyDown(bananaTab, { key: "ArrowRight" });
    expect(optimizeTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(optimizeTab);
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(optimizeTab.id);
    expect(optimizeTab.getAttribute("aria-controls")).toBe(screen.getByRole("tabpanel").id);
    fireEvent.keyDown(optimizeTab, { key: "ArrowLeft" });
    expect(bananaTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(bananaTab);
    fireEvent.keyDown(bananaTab, { key: "ArrowLeft" });
    expect(gptTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(gptTab, { key: "ArrowLeft" });
    expect(optimizeTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(optimizeTab, { key: "Home" });
    expect(gptTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(gptTab, { key: "End" });
    expect(optimizeTab.getAttribute("aria-selected")).toBe("true");
  });

  it("splits node lists by type in the horizontal tabs while legacy nodes remain visible in both", async () => {
    const user = userEvent.setup();
    const profiles = [
      profile("gpt-a", { name: "GPT 主节点" }),
      profile("gpt-b", { name: "GPT 备用节点", kind: "gpt" }),
      profile("banana-a", { name: "香蕉主节点", kind: "banana" }),
      profile("legacy", { name: "旧节点", kind: undefined }),
    ];
    await seed({ profiles, activeId: "gpt-a" });
    render(<SettingsDialog open onOpenChange={() => {}} />);
    expect(screen.getByRole("tab", { name: "GPT生图节点" }).getAttribute("aria-selected")).toBe("true");
    let panel = screen.getByRole("tabpanel");
    expect(within(panel).getByRole("button", { name: /GPT 主节点/ })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: /GPT 备用节点/ })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: /旧节点/ })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /香蕉主节点/ })).toBeNull();
    expect(within(panel).getByRole("button", { name: "添加 GPT 节点" })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "添加香蕉节点" })).toBeNull();
    expect((within(panel).getByLabelText("名称") as HTMLInputElement).value).toBe("GPT 主节点");
    await user.click(screen.getByRole("tab", { name: "香蕉生图节点" }));
    panel = screen.getByRole("tabpanel");
    expect(within(panel).getByRole("button", { name: /香蕉主节点/ })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: /旧节点/ })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /GPT 主节点/ })).toBeNull();
    expect(within(panel).queryByRole("button", { name: /GPT 备用节点/ })).toBeNull();
    expect(within(panel).getByRole("button", { name: "添加香蕉节点" })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "添加 GPT 节点" })).toBeNull();
    expect((within(panel).getByLabelText("名称") as HTMLInputElement).value).toBe("香蕉主节点");
    expect(within(panel).queryByLabelText("节点类型")).toBeNull();
    await user.click(screen.getByRole("tab", { name: "GPT生图节点" }));
    panel = screen.getByRole("tabpanel");
    expect(within(panel).queryByRole("button", { name: /香蕉主节点/ })).toBeNull();
    expect((within(panel).getByLabelText("名称") as HTMLInputElement).value).toBe("GPT 主节点");
  });

  it("opens directly on the banana node tab when the active typed node is banana", async () => {
    await seed({ profiles: [profile("gpt-a", { name: "GPT 主节点" }), profile("banana-a", { name: "香蕉主节点", kind: "banana" })], activeId: "banana-a" });
    render(<SettingsDialog open onOpenChange={() => {}} />);
    expect(screen.getByRole("tab", { name: "香蕉生图节点" }).getAttribute("aria-selected")).toBe("true");
    const panel = screen.getByRole("tabpanel");
    expect((within(panel).getByLabelText("名称") as HTMLInputElement).value).toBe("香蕉主节点");
    expect(within(panel).queryByRole("button", { name: /GPT 主节点/ })).toBeNull();
  });

  it("closes through Modal on Escape", async () => {
    const user = userEvent.setup();
    await seed();
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);
    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("[UI-26] uses a scrollable inner container without a fixed pixel width", async () => {
    await seed();
    render(<SettingsDialog open onOpenChange={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    const content = dialog.querySelector("[data-slot=modal-content]") as HTMLElement;
    expect(content).not.toBeNull();
    expect(content.className).toContain("max-h-[90vh]");
    expect(content.className).toContain("overflow-y-auto");
    expect(dialog.className).not.toMatch(/(?:^|\s)w-\[\d+px\]/);
    expect(dialog.className).toContain("32rem");
  });
});

describe("node form labels and drafts", () => {
  it("uses the exact brief labels, placeholders and descriptions", async () => {
    const user = userEvent.setup();
    await seed();
    render(<SettingsDialog open onOpenChange={() => {}} />);
    expect(screen.queryByLabelText("节点类型")).toBeNull();
    expect(screen.getByLabelText("名称").getAttribute("placeholder")).toBe("如：快快API / 官方 / 备用线路");
    expect(screen.getByLabelText("Base URL").getAttribute("placeholder")).toBe("https://api.openai.com/v1");
    expect(screen.getByLabelText("API Key").getAttribute("placeholder")).toBe("sk-...");
    expect(screen.getByLabelText("代理 URL（可选）").getAttribute("placeholder")).toBe("如：http://127.0.0.1:7897");
    expect(screen.getByLabelText("系统访问令牌（可选）").getAttribute("placeholder")).toBe("在中转站「安全与访问 → 访问令牌」创建，不是 sk- 开头的生图 Key");
    expect(screen.getByLabelText("自定义模型（可选）").getAttribute("placeholder")).toBe("如 gpt-image-2.5-flare, gemini-3-pro-image-preview");
    expect(document.body.textContent).toContain("Cloudflare Workers 忽略代理");
    expect(document.body.textContent).toContain("把服务商真正支持的生图模型 id 填在这里（逗号分隔），保存后即可在工具栏选中。");
    await user.click(screen.getByRole("tab", { name: "提示词优化" }));
    expect(screen.getByLabelText("Base URL").getAttribute("placeholder")).toBe("https://…/v1（对话模型所在的接口）");
    expect(screen.getByLabelText("API Key").getAttribute("placeholder")).toBe("sk-…");
    expect(screen.getByLabelText("模型（可选）").getAttribute("placeholder")).toBe("如 deepseek-v4-flash-0731；留空由服务端自动挑");
    expect(screen.getByLabelText("代理 URL（可选）").getAttribute("placeholder")).toBe("如：http://127.0.0.1:7897");
    expect(document.body.textContent).toContain("留空则使用当前生图节点；此配置只用于「优化提示词」，不影响生图。");
  });

  it("[UI-29] masks secrets, toggles visibility and copies distinct fields with distinct labels", async () => {
    const user = userEvent.setup();
    await seed({ profiles: [profile("p1", { apiKey: "sk-secret-123", accessToken: "tok-secret-456" })] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<SettingsDialog open onOpenChange={() => {}} />);
    const apiKey = screen.getByLabelText("API Key") as HTMLInputElement;
    const token = screen.getByLabelText("系统访问令牌（可选）") as HTMLInputElement;
    expect(apiKey.type).toBe("password");
    expect(token.type).toBe("password");
    expect(apiKey.getAttribute("autocomplete")).toBe("off");
    expect(document.body.textContent).not.toContain("sk-secret-123");
    await user.click(screen.getByRole("button", { name: "显示 API Key" }));
    expect(apiKey.type).toBe("text");
    expect(screen.getByRole("button", { name: "隐藏 API Key" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "显示 API Key" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "隐藏 API Key" }));
    expect(apiKey.type).toBe("password");
    await user.click(screen.getByRole("button", { name: "复制 API Key" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("sk-secret-123"));
    await user.click(screen.getByRole("button", { name: "复制 系统访问令牌（可选）" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("tok-secret-456"));
    expect(screen.getByRole("button", { name: "复制 API Key" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制 系统访问令牌（可选）" })).toBeTruthy();
  });

  it("disables the copy buttons for empty secrets", async () => {
    const user = userEvent.setup();
    await seed({ profiles: [] });
    render(<SettingsDialog open onOpenChange={() => {}} />);
    expect(screen.getByText("尚未配置 GPT生图节点，点「添加 GPT 节点」添加。")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "添加 GPT 节点" }));
    expect(screen.getByRole("button", { name: "复制 API Key" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "复制 系统访问令牌（可选）" }).hasAttribute("disabled")).toBe(true);
  });
});

describe("[UI-21] test connection", () => {
  it("tests the draft credentials with only API headers and shows success in a live region", async () => {
    const user = userEvent.setup();
    await seed({ profiles: [profile("p1", { apiKey: "saved-key", baseUrl: "https://saved.example/v1", accessToken: "tok-secret" })] });
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, message: "API Key 验证通过" }));
    vi.stubGlobal("fetch", fetchMock);
    render(<SettingsDialog open onOpenChange={() => {}} />);
    const baseUrl = screen.getByLabelText("Base URL");
    await user.clear(baseUrl);
    await user.type(baseUrl, "https://draft.example/v1");
    await user.type(screen.getByLabelText("API Key"), "-new");
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    const success = await screen.findByText("API Key 验证通过");
    expect(success.closest("[aria-live]")).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/test-key");
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "x-api-key": "saved-key-new", "x-base-url": "https://draft.example/v1" });
    expect(JSON.stringify(init.headers)).not.toContain("tok-secret");
    expect(useConfigStore.getState().profiles[0].apiKey).toBe("saved-key");
    expect(useConfigStore.getState().activeId).toBe("p1");
  });

  it("[UI-21] clears the success state and aborts an in-flight test when a credential changes", async () => {
    const user = userEvent.setup();
    await seed();
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      if (init?.signal) { signals.push(init.signal); init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))); }
    })));
    render(<SettingsDialog open onOpenChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    expect(screen.getByRole("button", { name: "验证中..." }).hasAttribute("disabled")).toBe(true);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    await user.type(screen.getByLabelText("API Key"), "x");
    expect(signals[0].aborted).toBe(true);
    expect(screen.queryByText("API Key 验证通过")).toBeNull();
    expect(screen.getByRole("button", { name: "测试连接" }).hasAttribute("disabled")).toBe(false);
  });

  it("[UI-21] clears the previous success after base URL or proxy URL edits", async () => {
    const user = userEvent.setup();
    await seed();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, message: "API Key 验证通过" }));
    vi.stubGlobal("fetch", fetchMock);
    render(<SettingsDialog open onOpenChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    await screen.findByText("API Key 验证通过");
    await user.type(screen.getByLabelText("Base URL"), "x");
    expect(screen.queryByText("API Key 验证通过")).toBeNull();
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    await screen.findByText("API Key 验证通过");
    await user.type(screen.getByLabelText("代理 URL（可选）"), "http://127.0.0.1:7897");
    expect(screen.queryByText("API Key 验证通过")).toBeNull();
  });

  it("shows the mapped error message for a non-2xx envelope", async () => {
    const user = userEvent.setup();
    await seed();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ error: { code: "AUTH_INVALID_KEY", message: "Invalid key", details: "upstream 401", status: 401 } }, { ok: false, status: 401 })));
    render(<SettingsDialog open onOpenChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    const message = await screen.findByText(getErrorMessage("AUTH_INVALID_KEY", "upstream 401"));
    expect(message.closest("[aria-live]")).not.toBeNull();
  });

  it("shows a message on network failure and times out a hanging request after 20 seconds", async () => {
    vi.useFakeTimers();
    await seed();
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    render(<SettingsDialog open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText(getErrorMessage("GEN_UPSTREAM_NETWORK"))).toBeTruthy();
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      if (init?.signal) { signals.push(init.signal); init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))); }
    }));
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(19_999); });
    expect(screen.getByRole("button", { name: "验证中..." })).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(signals[0]?.aborted).toBe(true);
    expect(screen.getByText(/超时/)).toBeTruthy();
  });
});

describe("[UI-33] saving and deleting node profiles", () => {
  it("saves an existing edit in place, closes on success and keeps save disabled until dirty", async () => {
    const user = userEvent.setup();
    await seed();
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);
    const name = screen.getByLabelText("名称") as HTMLInputElement;
    expect(name.value).toBe("节点 p1");
    expect(screen.getByRole("button", { name: "保存" }).hasAttribute("disabled")).toBe(true);
    await user.clear(name);
    await user.type(name, "改名节点");
    expect(screen.getByRole("button", { name: "保存" }).hasAttribute("disabled")).toBe(false);
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(useConfigStore.getState().profiles[0]).toMatchObject({ id: "p1", name: "改名节点" });
  });

  it("keeps the active node unchanged when editing another existing node", async () => {
    const user = userEvent.setup();
    await seed({ profiles: [profile("p1"), profile("p2")], activeId: "p2" });
    render(<SettingsDialog open onOpenChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: /节点 p1/ }));
    const name = screen.getByLabelText("名称") as HTMLInputElement;
    await user.clear(name);
    await user.type(name, "改名节点");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(useConfigStore.getState().activeId).toBe("p2");
    expect(useConfigStore.getState().profiles.find((p) => p.id === "p1")?.name).toBe("改名节点");
  });

  it("activates a newly saved node when another node is already active", async () => {
    const user = userEvent.setup();
    const { storage } = await seed({ profiles: [profile("p1"), profile("p2")], activeId: "p1" });
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);
    await user.click(screen.getByRole("button", { name: "添加 GPT 节点" }));
    await user.type(screen.getByLabelText("名称"), "新激活节点");
    await user.type(screen.getByLabelText("Base URL"), "https://new.example/v1");
    await user.type(screen.getByLabelText("API Key"), "sk-new");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const state = useConfigStore.getState();
    const created = state.profiles.find((p) => p.name === "新激活节点");
    expect(created).toBeTruthy();
    expect(state.activeId).toBe(created?.id);
    expect(state.activeId).not.toBe("p1");
    expect(storage.readActiveId()).toBe(created?.id);
  });

  it("submits a new node with Enter and generates a fresh id with parsed custom models", async () => {
    const user = userEvent.setup();
    await seed({ profiles: [] });
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);
    expect(screen.getByText("尚未配置 GPT生图节点，点「添加 GPT 节点」添加。")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "添加 GPT 节点" }));
    await user.type(screen.getByLabelText("名称"), "新节点");
    await user.type(screen.getByLabelText("Base URL"), "https://api.example.com/v1");
    await user.type(screen.getByLabelText("自定义模型（可选）"), "a, b，c\nd");
    await user.click(screen.getByLabelText("API Key"));
    await user.type(screen.getByLabelText("API Key"), "sk-test{Enter}");
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const state = useConfigStore.getState();
    expect(state.profiles).toHaveLength(1);
    const saved = state.profiles[0];
    expect(saved.id).toBeTruthy();
    expect(saved.name).toBe("新节点");
    expect(saved.baseUrl).toBe("https://api.example.com/v1");
    expect(saved.apiKey).toBe("sk-test");
    expect(saved.customModels).toEqual(["a", "b", "c", "d"]);
    expect(state.activeId).toBe(saved.id);
  });

  it("keeps the draft open and toasts when a write fails through Enter submit", async () => {
    const user = userEvent.setup();
    const { storage } = await seed({ profiles: [] });
    vi.spyOn(storage, "writeProfiles").mockImplementationOnce(() => { throw new StorageWriteError("image-gen-api-profiles"); });
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);
    await user.click(screen.getByRole("button", { name: "添加 GPT 节点" }));
    await user.type(screen.getByLabelText("Base URL"), "https://api.example.com/v1");
    await user.type(screen.getByLabelText("API Key"), "sk-test{Enter}");
    expect(await screen.findByText(/保存设置失败/)).toBeTruthy();
    expect(toastMock.error.mock.calls[0]?.[0]).toBe("保存设置失败");
    expect(typeof toastMock.error.mock.calls[0]?.[1]?.description).toBe("string");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe("https://api.example.com/v1");
    expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(useConfigStore.getState().profiles).toEqual([]);
    expect(useConfigStore.getState().activeId).toBe("");
  });

  it("[UI-33] requires a second delete click and resets after 3 seconds", async () => {
    vi.useFakeTimers();
    await seed({ profiles: [profile("p1"), profile("p2")], activeId: "p1" });
    render(<SettingsDialog open onOpenChange={() => {}} />);
    const del = screen.getByRole("button", { name: "删除 GPT 节点" });
    expect(del.textContent).toContain("删除 GPT 节点");
    fireEvent.click(del);
    expect(del.textContent).toContain("确认删除 GPT 节点？");
    expect(screen.getByRole("button", { name: "删除 GPT 节点" })).toBe(del);
    expect(useConfigStore.getState().profiles).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(del.textContent).toContain("删除 GPT 节点");
    expect(del.textContent).not.toContain("确认删除 GPT 节点？");
    fireEvent.click(del);
    fireEvent.click(del);
    expect(useConfigStore.getState().profiles.map((p) => p.id)).toEqual(["p2"]);
    expect(useConfigStore.getState().activeId).toBe("p2");
  });

  it("adds typed nodes from two explicit entry points and syncs the mode of the new banana node", async () => {
    const user = userEvent.setup();
    const { storage } = await seed({ profiles: [] });
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);
    expect(screen.queryByRole("button", { name: "新建节点" })).toBeNull();
    expect(screen.getByText("尚未配置 GPT生图节点，点「添加 GPT 节点」添加。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "添加香蕉节点" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "香蕉生图节点" }));
    expect(screen.getByText("尚未配置香蕉生图节点，点「添加香蕉节点」添加。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "添加 GPT 节点" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "添加香蕉节点" }));
    expect(screen.getByText("新建香蕉节点（未保存）")).toBeTruthy();
    expect(screen.queryByLabelText("节点类型")).toBeNull();
    await user.type(screen.getByLabelText("名称"), "香蕉一号");
    await user.type(screen.getByLabelText("Base URL"), "https://banana.example/v1");
    await user.type(screen.getByLabelText("API Key"), "sk-banana");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const created = useConfigStore.getState().profiles.find((item) => item.name === "香蕉一号");
    expect(created?.kind).toBe("banana");
    expect(storage.readProfiles().find((item) => item.id === created?.id)?.kind).toBe("banana");
    expect(useConfigStore.getState().activeId).toBe(created?.id);
    expect(useSettingsStore.getState().mode).toBe("banana");
    expect(screen.getByRole("button", { name: "删除香蕉节点" })).toBeTruthy();
  });

  it("requires and shows the type selector only for a legacy untyped node", async () => {
    const user = userEvent.setup();
    const { storage, profiles } = await seed({ profiles: [profile("legacy", { kind: undefined })] });
    render(<SettingsDialog open onOpenChange={() => {}} />);
    expect(screen.getByText(/未分类节点/)).toBeTruthy();
    const kindSelect = screen.getByLabelText("节点类型") as HTMLSelectElement;
    expect(kindSelect.value).toBe("");
    const name = screen.getByLabelText("名称");
    await user.type(name, "补类型");
    expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(kindSelect, { target: { value: "banana" } });
    expect(screen.getByLabelText("节点类型")).toBeTruthy();
    expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "保存" }));
    const saved = useConfigStore.getState().profiles[0];
    expect(saved.kind).toBe("banana");
    expect(storage.readProfiles()[0].kind).toBe("banana");
    expect(profiles[0].kind).toBeUndefined();
    expect(useSettingsStore.getState().mode).toBe("banana");
    expect(screen.getByRole("tab", { name: "香蕉生图节点" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByLabelText("节点类型")).toBeNull();
  });

  it("keeps the draft after external deletion, shows the ghost notice and saves it as a new node", async () => {
    const user = userEvent.setup();
    await seed({ profiles: [profile("p1"), profile("p2")], activeId: "p1" });
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);
    const name = screen.getByLabelText("名称") as HTMLInputElement;
    await user.clear(name);
    await user.type(name, "草稿节点");
    act(() => { useConfigStore.setState({ profiles: [profile("p2")], activeId: "p2" }); });
    expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe("草稿节点");
    expect(screen.getByText("该节点已被删除（可能在其他窗口操作），保存将创建为新节点")).toBeTruthy();
    expect(screen.getByRole("button", { name: "删除 GPT 节点" }).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const state = useConfigStore.getState();
    expect(state.profiles).toHaveLength(2);
    const created = state.profiles.find((p) => p.name === "草稿节点");
    expect(created).toBeTruthy();
    expect(created?.id).not.toBe("p1");
    expect(state.activeId).toBe(created?.id);
  });
});

describe("[UI-12] chat model suggestions", () => {
  const optimize: OptimizeConfig = { baseUrl: "https://opt.example/v1", apiKey: "opt-key", model: "", proxyUrl: "" };

  it("[UI-12] debounces endpoint changes, ignores model input and fills the datalist with fetched ids", async () => {
    vi.useFakeTimers();
    await seed({ optimize });
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ models: [{ id: "deepseek-chat", name: "deepseek-chat" }] }));
    vi.stubGlobal("fetch", fetchMock);
    render(<SettingsDialog open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("tab", { name: "提示词优化" }));
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/models?type=chat");
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ "x-api-key": "opt-key", "x-base-url": "https://opt.example/v1" });
    expect(screen.getByText("已从该接口取到 1 个对话模型")).toBeTruthy();
    const model = screen.getByLabelText("模型（可选）") as HTMLInputElement;
    const datalist = document.getElementById(model.getAttribute("list") ?? "") as HTMLDataListElement;
    expect(datalist).toBeTruthy();
    expect(datalist.querySelector("option[value=deepseek-chat]")).toBeTruthy();
    fetchMock.mockClear();
    fireEvent.change(model, { target: { value: "manual" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(fetchMock).not.toHaveBeenCalled();
    const baseUrl = screen.getByLabelText("Base URL");
    fireEvent.change(baseUrl, { target: { value: "https://one.example/v1" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    fireEvent.change(baseUrl, { target: { value: "https://two.example/v1" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    fireEvent.change(baseUrl, { target: { value: "https://three.example/v1" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(299); });
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].headers["x-base-url"]).toBe("https://three.example/v1");
  });

  it("[UI-12] aborts the previous request on endpoint change and aborts/clears timers on unmount", async () => {
    vi.useFakeTimers();
    await seed({ optimize });
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise<Response>(() => { if (init?.signal) signals.push(init.signal); })));
    const { unmount } = render(<SettingsDialog open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("tab", { name: "提示词优化" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://next.example/v1" } });
    expect(signals[0].aborted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(signals).toHaveLength(2);
    unmount();
    expect(signals[1].aborted).toBe(true);
  });

  it("cancels a pending debounce on close and treats a failed lookup as non-blocking", async () => {
    const user = userEvent.setup();
    await seed({ optimize });
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ models: [], source: "fallback" }, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = render(<SettingsDialog open onOpenChange={() => {}} />);
    await user.click(screen.getByRole("tab", { name: "提示词优化" }));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(fetchMock).not.toHaveBeenCalled();
    render(<SettingsDialog open onOpenChange={() => {}} />);
    await user.click(screen.getByRole("tab", { name: "提示词优化" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await user.type(screen.getByLabelText("模型（可选）"), "hand-model");
    expect((screen.getByLabelText("模型（可选）") as HTMLInputElement).value).toBe("hand-model");
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(screen.queryByText(/已从该接口取到/)).toBeNull();
  });

  it("aborts a hanging /api/models request at 10 seconds and drops its late response", async () => {
    vi.useFakeTimers();
    await seed({ optimize });
    const signals: AbortSignal[] = [];
    let resolveFetch: ((value: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((resolve) => { resolveFetch = resolve; });
    }));
    render(<SettingsDialog open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("tab", { name: "提示词优化" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_999); });
    expect(signals[0].aborted).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(signals[0].aborted).toBe(true);
    await act(async () => {
      resolveFetch?.(jsonResponse({ models: [{ id: "late-model" }] }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText(/已从该接口取到/)).toBeNull();
    const model = screen.getByLabelText("模型（可选）") as HTMLInputElement;
    const datalist = document.getElementById(model.getAttribute("list") ?? "") as HTMLDataListElement;
    expect(datalist.querySelector("option[value=late-model]")).toBeNull();
  });

  it("[UI-12] drops a late response from a superseded endpoint request", async () => {
    vi.useFakeTimers();
    await seed({ optimize });
    const signals: AbortSignal[] = [];
    const resolvers: Array<(value: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((resolve) => resolvers.push(resolve));
    }));
    render(<SettingsDialog open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("tab", { name: "提示词优化" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(signals).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://fresh.example/v1" } });
    expect(signals[0].aborted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(signals).toHaveLength(2);
    await act(async () => {
      resolvers[0](jsonResponse({ models: [{ id: "stale-model" }] }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText(/已从该接口取到/)).toBeNull();
    let model = screen.getByLabelText("模型（可选）") as HTMLInputElement;
    let datalist = document.getElementById(model.getAttribute("list") ?? "") as HTMLDataListElement;
    expect(datalist.querySelector("option[value=stale-model]")).toBeNull();
    await act(async () => {
      resolvers[1](jsonResponse({ models: [{ id: "fresh-model" }] }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("已从该接口取到 1 个对话模型")).toBeTruthy();
    model = screen.getByLabelText("模型（可选）") as HTMLInputElement;
    datalist = document.getElementById(model.getAttribute("list") ?? "") as HTMLDataListElement;
    expect(datalist.querySelector("option[value=fresh-model]")).toBeTruthy();
    expect(datalist.querySelector("option[value=stale-model]")).toBeNull();
  });
});

describe("[UI-33] optimize settings", () => {
  const savedOptimize: OptimizeConfig = { baseUrl: "https://opt.example/v1", apiKey: "opt-key", model: "old-model", proxyUrl: "" };

  it("saves trimmed optimize fields, keeps the dialog open and hides 已保存 after 2 seconds", async () => {
    vi.useFakeTimers();
    await seed({ optimize: savedOptimize });
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole("tab", { name: "提示词优化" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    const model = screen.getByLabelText("模型（可选）");
    fireEvent.change(model, { target: { value: " new-model " } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(useConfigStore.getState().optimizeConfig).toEqual({ ...savedOptimize, model: "new-model" });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByText("已保存")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(screen.getByText("已保存")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.queryByText("已保存")).toBeNull();
  });

  it("saves EMPTY_OPTIMIZE_CONFIG when all four trimmed fields are empty", async () => {
    const user = userEvent.setup();
    await seed({ optimize: savedOptimize });
    render(<SettingsDialog open onOpenChange={() => {}} />);
    await user.click(screen.getByRole("tab", { name: "提示词优化" }));
    for (const label of ["Base URL", "API Key", "模型（可选）", "代理 URL（可选）"]) {
      await user.clear(screen.getByLabelText(label));
      await user.type(screen.getByLabelText(label), "   ");
    }
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(useConfigStore.getState().optimizeConfig).toEqual(EMPTY_OPTIMIZE_CONFIG);
    expect(screen.getByText("已保存")).toBeTruthy();
  });
});
