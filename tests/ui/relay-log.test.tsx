// @vitest-environment happy-dom
import * as React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BalanceChip, BALANCE_REFRESH_EVENT, formatBalance } from "@/components/app/BalanceChip";
import { RelayLogDialog } from "@/components/overlays/RelayLogDialog";
import type { ClientResult } from "@/lib/client/state";
import { getErrorMessage } from "@/lib/core/errors";
import {
  DEFAULT_RELAY_CURRENCY,
  type RelayBalanceResult,
  type RelayLogRecord,
  type RelayLogResult,
} from "@/lib/core/relay";

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));

const TARGET = {
  baseUrl: "https://relay.example",
  accessToken: "system-token",
  proxyUrl: "http://127.0.0.1:7897",
};

const TOKEN_GUIDANCE =
  "日志接口要的是中转站「系统访问令牌」（控制台 → 安全与访问 → 访问令牌），不是生图用的 sk- Key；填到「设置 → 这个节点 → 系统访问令牌」后回来点右上角刷新。";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function makeResult(patch: Partial<ClientResult> = {}): ClientResult {
  return {
    id: "result-1",
    imageId: "image-1",
    mime: "image/png",
    prompt: "窗台上的橘猫",
    model: "gpt-image-2",
    size: "1:1",
    createdAt: 1_700_000_000_000,
    blob: new Blob(["x"], { type: "image/png" }),
    ...patch,
  };
}

function makeLog(patch: Partial<RelayLogRecord> = {}): RelayLogRecord {
  return {
    id: 1,
    requestId: "req-1",
    upstreamRequestId: "up-stream-1",
    createdAtSec: 1_700_000_000,
    typeName: "consume",
    modelName: "gpt-image-2",
    tokenName: "我的令牌",
    group: "vip",
    channel: "官方渠道",
    quota: 500_000,
    promptTokens: 100,
    completionTokens: 50,
    imageTokens: 80,
    cacheTokens: 5,
    useTimeSec: 1.5,
    isStream: false,
    content: "窗台上的橘猫",
    other: {},
    ...patch,
  };
}

function makeLogResult(patch: Partial<RelayLogResult> = {}): RelayLogResult {
  return { log: makeLog(), matchedBy: "request-id", currency: DEFAULT_RELAY_CURRENCY, scanned: 3, ...patch };
}

function makeBalanceResult(patch: Partial<RelayBalanceResult> = {}): RelayBalanceResult {
  return {
    balance: { quota: 500_000, usedQuota: 250_000, requestCount: 3, group: "default" },
    currency: DEFAULT_RELAY_CURRENCY,
    ...patch,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function pendingUntilAbort(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

const profileA = { baseUrl: "https://relay-a.example", accessToken: "token-a", proxyUrl: "" };
const profileB = {
  baseUrl: "https://relay-b.example",
  accessToken: "token-b",
  proxyUrl: "http://127.0.0.1:7897",
};

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  toastMock.error.mockClear();
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("RelayLogDialog", () => {
  it("loads the log and renders its fields, token details, other details and content", async () => {
    const log = makeLog({
      quota: 500_000,
      modelName: "gpt-image-2",
      content: "窗台上的橘猫",
      other: {
        model_price: 0.1,
        model_ratio: 0.5,
        group_ratio: 1.25,
        is_stream: 0,
        custom_key: "custom-value",
      },
    });
    const payload = makeLogResult({ log });
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <RelayLogDialog
        result={makeResult({ requestId: "req-1", startedAtSec: 1_700_000_000 })}
        target={TARGET}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText("正在查中转站日志…")).toBeTruthy();
    expect(await screen.findByText("req-1")).toBeTruthy();
    const dialog = screen.getByRole("dialog", { name: "中转站日志详情" });
    expect(dialog).toBeTruthy();
    expect(screen.getByText("日志详情")).toBeTruthy();
    expect(dialog.style.zIndex).toBe("80");
    expect(document.body.style.overflow).toBe("hidden");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/relay-log?requestIds=req-1&since=1700000000");
    expect(init?.method).toBe("GET");
    expect(init?.cache).toBe("no-store");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.headers).toMatchObject({
      "x-base-url": TARGET.baseUrl,
      "x-access-token": TARGET.accessToken,
      "x-proxy-url": TARGET.proxyUrl,
    });

    expect(screen.getByText("up-stream-1")).toBeTruthy();
    expect(screen.getByText("我的令牌")).toBeTruthy();
    expect(screen.getByText("vip")).toBeTruthy();
    expect(screen.getByText("官方渠道")).toBeTruthy();
    expect(screen.getByText("1.50s")).toBeTruthy();
    expect(screen.getByText("gpt-image-2")).toBeTruthy();
    expect(screen.getByText("窗台上的橘猫")).toBeTruthy();
    expect(document.body.textContent).toContain("¥1 · 额度 500,000");
    expect(document.body.textContent).toContain(
      new Date(1_700_000_000 * 1000).toLocaleString("zh-CN", { hour12: false }),
    );

    expect(screen.getByText("Token 明细")).toBeTruthy();
    expect(screen.getByText("输入").parentElement?.textContent).toContain("100");
    expect(screen.getByText("输出").parentElement?.textContent).toContain("50");
    expect(screen.getByText("图像").parentElement?.textContent).toContain("80");
    expect(screen.getByText("缓存").parentElement?.textContent).toContain("5");

    expect(screen.getByText("其它明细")).toBeTruthy();
    expect(screen.getByText("模型价格").parentElement?.textContent).toContain("¥0.1");
    expect(screen.getByText("模型倍率").parentElement?.textContent).toContain("0.5000x");
    expect(screen.getByText("分组倍率").parentElement?.textContent).toContain("1.2500x");
    expect(screen.getByText("流式")).toBeTruthy();
    expect(screen.getByText("custom_key")).toBeTruthy();
    expect(screen.getByText("custom-value")).toBeTruthy();

    expect(screen.getByText("内容")).toBeTruthy();
    expect(screen.queryByText(/没按请求 ID 精确匹配上/)).toBeNull();
    expect(screen.queryByText(/没读到中转站的 \/api\/status/)).toBeNull();
  });

  it("[SRV-38] warns about a latest match and an approximate currency", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        makeLogResult({
          log: makeLog({ requestId: "other-req" }),
          matchedBy: "latest",
          currency: { ...DEFAULT_RELAY_CURRENCY, approximate: true },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<RelayLogDialog result={makeResult({ requestId: "req-1" })} target={TARGET} onClose={() => {}} />);

    expect(await screen.findByText("other-req")).toBeTruthy();
    expect(
      screen.getByText("没按请求 ID 精确匹配上，下面是时间窗内最近一条日志，可能不是这一次的调用。"),
    ).toBeTruthy();
    expect(
      screen.getByText("没读到中转站的 /api/status，金额按默认换算口径估算（显示为 ≈），仅供参考。"),
    ).toBeTruthy();
  });

  it("[SRV-38] explains an empty lookup using the scanned count and keeps the request id copyable", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(makeLogResult({ log: null, scanned: 7 })),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<RelayLogDialog result={makeResult({ requestId: "req-7" })} target={TARGET} onClose={() => {}} />);

    expect(await screen.findByText("这次调用还没出现在日志里（最近 7 条里没找到）。")).toBeTruthy();
    expect(
      screen.getByText("中转站的日志是异步落库的，通常几秒内写入；稍等一会儿点右上角刷新即可。"),
    ).toBeTruthy();
    expect(screen.getByText("req-7")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制请求 ID" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("[SRV-38] renders dashes for missing log fields and hides an empty channel", async () => {
    const bareLog = makeLog({
      requestId: "",
      upstreamRequestId: "",
      tokenName: "",
      group: "",
      channel: "",
      quota: 0,
      promptTokens: 0,
      completionTokens: 0,
      imageTokens: 0,
      cacheTokens: 0,
      useTimeSec: 0,
      modelName: "",
      createdAtSec: 0,
      content: "",
      other: {},
    });
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(makeLogResult({ log: bareLog, scanned: 0 })),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<RelayLogDialog result={makeResult({ requestId: "req-bare" })} target={TARGET} onClose={() => {}} />);

    expect(await screen.findByText("画幅 1:1")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(6);
    expect(screen.queryByText("渠道")).toBeNull();
    expect(screen.getByRole("button", { name: "复制请求 ID" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制上游请求 ID" })).toBeTruthy();
  });

  it("[SRV-22] shows system-token guidance without fetching when the target is missing", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <RelayLogDialog result={makeResult({ requestId: "req-A" })} target={null} onClose={() => {}} />,
    );

    expect(await screen.findByText(TOKEN_GUIDANCE)).toBeTruthy();
    expect(screen.getByText(getErrorMessage("LOG_MISSING_TOKEN"))).toBeTruthy();
    expect(screen.getByText("本次请求 ID（响应头 X-Oneapi-Request-Id）")).toBeTruthy();
    expect(screen.getByText("req-A")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制请求 ID" })).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    rerender(
      <RelayLogDialog
        result={makeResult({ requestId: "req-A" })}
        target={{ baseUrl: "https://relay.example", accessToken: "   " }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText(TOKEN_GUIDANCE)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("[SRV-22] shows the same guidance when the route replies LOG_MISSING_TOKEN", async () => {
    const message = getErrorMessage("LOG_MISSING_TOKEN");
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { code: "LOG_MISSING_TOKEN", message } }, 400),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<RelayLogDialog result={makeResult({ requestId: "req-token" })} target={TARGET} onClose={() => {}} />);

    expect(await screen.findByText(TOKEN_GUIDANCE)).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText("req-token")).toBeTruthy();
  });

  it("[UI-19] aborts the previous request and drops its stale response when the result changes", async () => {
    let firstSignal: AbortSignal | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce((_url, init) => {
        firstSignal = init?.signal ?? undefined;
        return pendingUntilAbort(init?.signal);
      })
      .mockResolvedValueOnce(jsonResponse(makeLogResult({ log: makeLog({ requestId: "req-B" }) })));
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <RelayLogDialog result={makeResult({ id: "a", requestId: "req-A" })} target={TARGET} onClose={() => {}} />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    rerender(
      <RelayLogDialog result={makeResult({ id: "b", requestId: "req-B" })} target={TARGET} onClose={() => {}} />,
    );

    expect(firstSignal?.aborted).toBe(true);
    expect(await screen.findByText("req-B")).toBeTruthy();
    expect(screen.queryByText("req-A")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("[UI-19] refreshes via the reload button, showing loading immediately and replacing the old log", async () => {
    const second = deferred<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(makeLogResult({ log: makeLog({ requestId: "req-first" }) })))
      .mockImplementationOnce(() => second.promise);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(
      <RelayLogDialog
        result={makeResult({ requestId: "req-refresh", startedAtSec: 1_700_000_000 })}
        target={TARGET}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("req-first")).toBeTruthy();

    const refresh = screen.getByRole("button", { name: "重新查询" });
    expect(refresh.getAttribute("title")).toBe("重新查询");
    await user.click(refresh);

    expect(screen.getByText("正在查中转站日志…")).toBeTruthy();
    expect(screen.queryByText("req-first")).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe(
      "/api/relay-log?requestIds=req-refresh&since=1700000000",
    );

    await act(async () => {
      second.resolve(jsonResponse(makeLogResult({ log: makeLog({ requestId: "req-second" }) })));
    });
    expect(await screen.findByText("req-second")).toBeTruthy();
    expect(screen.queryByText("req-first")).toBeNull();
  });

  it("[UI-19] aborts an in-flight request on unmount", async () => {
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      signal = init?.signal ?? undefined;
      return pendingUntilAbort(init?.signal);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(
      <RelayLogDialog result={makeResult({ requestId: "req-unmount" })} target={TARGET} onClose={() => {}} />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(signal?.aborted).toBe(false);

    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("[UI-29] copies request and upstream request ids through field-labelled CopyButtons", async () => {
    // userEvent.setup() installs its own clipboard stub, so install the spy after it.
    const user = userEvent.setup();
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(makeLogResult({ log: makeLog({ requestId: "req-copy", upstreamRequestId: "up-copy" }) })),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<RelayLogDialog result={makeResult({ requestId: "req-copy" })} target={TARGET} onClose={() => {}} />);
    expect(await screen.findByText("req-copy")).toBeTruthy();

    const copyRequest = screen.getByRole("button", { name: "复制请求 ID" });
    expect(copyRequest.getAttribute("aria-label")).toBe("复制请求 ID");
    await user.click(copyRequest);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("req-copy"));

    const copyUpstream = screen.getByRole("button", { name: "复制上游请求 ID" });
    expect(copyUpstream.getAttribute("aria-label")).toBe("复制上游请求 ID");
    await user.click(copyUpstream);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("up-copy"));
  });

  it("uses an accessible modal that closes via Escape and the close button and restores scroll lock", async () => {
    const fetchMock = vi.fn<typeof fetch>((_url, init) => pendingUntilAbort(init?.signal));
    vi.stubGlobal("fetch", fetchMock);
    const onClose = vi.fn();
    const user = userEvent.setup();

    const { unmount } = render(
      <RelayLogDialog result={makeResult({ requestId: "req-modal" })} target={TARGET} onClose={onClose} />,
    );

    const dialog = screen.getByRole("dialog", { name: "中转站日志详情" });
    expect(dialog.style.zIndex).toBe("80");
    expect(document.body.style.overflow).toBe("hidden");

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(2);

    unmount();
    expect(document.body.style.overflow).toBe("");
  });

  it("shows a route error message with the request id copy for non-missing-token failures", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { code: "LOG_FORBIDDEN", message: "令牌没有日志权限" } }, 403),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<RelayLogDialog result={makeResult({ requestId: "req-error" })} target={TARGET} onClose={() => {}} />);

    expect(await screen.findByText("令牌没有日志权限")).toBeTruthy();
    expect(screen.getByText("req-error")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制请求 ID" })).toBeTruthy();
    expect(screen.queryByText(TOKEN_GUIDANCE)).toBeNull();
  });
});

describe("formatBalance", () => {
  it("formats currency, approximate and quota-only amounts", () => {
    expect(formatBalance(500_000, DEFAULT_RELAY_CURRENCY)).toBe("¥1.00");
    expect(formatBalance(5_000, DEFAULT_RELAY_CURRENCY)).toBe("¥0.01");
    expect(formatBalance(4_999, DEFAULT_RELAY_CURRENCY)).toBe("¥0.0100");
    expect(formatBalance(0, DEFAULT_RELAY_CURRENCY)).toBe("¥0.0000");
    expect(formatBalance(500_000, { ...DEFAULT_RELAY_CURRENCY, approximate: true })).toBe("≈¥1.00");
    expect(formatBalance(500_000, { ...DEFAULT_RELAY_CURRENCY, symbol: "$", usdExchangeRate: 7 })).toBe("$7.00");
    expect(formatBalance(500_000, { ...DEFAULT_RELAY_CURRENCY, displayInCurrency: false })).toBe("500000 额度");
  });
});

describe("BalanceChip", () => {
  it("renders nothing and does not fetch without a base URL and access token", () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const { container, rerender } = render(<BalanceChip profile={null} />);
    expect(container.firstChild).toBeNull();

    rerender(<BalanceChip profile={{ baseUrl: "https://relay.example", accessToken: "", proxyUrl: "" }} />);
    expect(container.firstChild).toBeNull();

    rerender(<BalanceChip profile={{ baseUrl: "", accessToken: "token", proxyUrl: "" }} />);
    expect(container.firstChild).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches once on mount, renders the balance and tooltip, and never polls", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(makeBalanceResult()));
    vi.stubGlobal("fetch", fetchMock);
    render(<BalanceChip profile={profileA} />);

    const button = screen.getByRole("button", { name: "中转站余额，点击刷新" });
    expect(button.getAttribute("aria-label")).toBe("中转站余额，点击刷新");
    expect(screen.getByText("加载中…")).toBeTruthy();

    expect(await screen.findByText("¥1.00")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/relay-balance");
    expect(init?.method).toBe("GET");
    expect(init?.cache).toBe("no-store");
    expect(init?.headers).toMatchObject({
      "x-base-url": profileA.baseUrl,
      "x-access-token": profileA.accessToken,
    });

    expect(screen.getByText("余额").className).toBe("hidden sm:inline");
    const title = button.getAttribute("title") ?? "";
    expect(title).toContain("中转站余额（可用）");
    expect(title).toContain("已用 ¥0.50");
    expect(title).toContain("请求 3 次");
    expect(title).toContain("分组 default");
    expect(title).toContain("更新于");
    expect(title).toContain("点击刷新");

    try {
      vi.useFakeTimers();
      await act(async () => {
        vi.advanceTimersByTime(600_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[UI-20] clears the old number immediately on profile change and shows the new profile result", async () => {
    const second = deferred<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(makeBalanceResult()))
      .mockImplementationOnce(() => second.promise);
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<BalanceChip profile={profileA} />);
    expect(await screen.findByText("¥1.00")).toBeTruthy();

    rerender(<BalanceChip profile={profileB} />);
    expect(screen.queryByText("¥1.00")).toBeNull();
    expect(screen.getByText("加载中…")).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve(jsonResponse(makeBalanceResult({ balance: { quota: 1_000_000, usedQuota: 0, requestCount: 1, group: "" } })));
    });
    expect(await screen.findByText("¥2.00")).toBeTruthy();
    const title = screen.getByRole("button", { name: "中转站余额，点击刷新" }).getAttribute("title") ?? "";
    expect(title).toContain("请求 1 次");
    expect(title).not.toContain("分组");
  });

  it("[UI-20] drops a stale response that resolves after the profile changed and aborts its signal", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    let firstSignal: AbortSignal | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce((_url, init) => {
        firstSignal = init?.signal ?? undefined;
        return first.promise;
      })
      .mockImplementationOnce(() => second.promise);
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<BalanceChip profile={profileA} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(firstSignal?.aborted).toBe(false);

    rerender(<BalanceChip profile={profileB} />);
    expect(firstSignal?.aborted).toBe(true);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      first.resolve(jsonResponse(makeBalanceResult()));
    });
    expect(screen.queryByText("¥1.00")).toBeNull();
    expect(screen.getByText("加载中…")).toBeTruthy();

    await act(async () => {
      second.resolve(jsonResponse(makeBalanceResult({
        balance: { quota: 1_000_000, usedQuota: 0, requestCount: 1, group: "other" },
      })));
    });
    expect(await screen.findByText("¥2.00")).toBeTruthy();
    expect(screen.queryByText("¥1.00")).toBeNull();
  });

  it("[UI-20] clears the previous number on failure and only toasts for a click-triggered failure", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(makeBalanceResult()))
      .mockResolvedValueOnce(jsonResponse({ error: { code: "BALANCE_FORBIDDEN", message: "账户信息无权限" } }, 403));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<BalanceChip profile={profileA} />);
    expect(await screen.findByText("¥1.00")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "中转站余额，点击刷新" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("¥1.00")).toBeNull();
    expect(screen.getByText("—")).toBeTruthy();

    const button = screen.getByRole("button", { name: "中转站余额，点击刷新" });
    await waitFor(() => expect(button.getAttribute("title") ?? "").toContain("账户信息无权限"));
    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(toastMock.error).toHaveBeenCalledWith("读取中转站余额失败", { description: "账户信息无权限" });
  });

  it("[UI-20] keeps a mount-time failure silent, then toasts if the user retries and it fails again", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { code: "BALANCE_UPSTREAM_FAILED", message: "余额接口不可用" } }, 502),
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<BalanceChip profile={profileA} />);
    expect(await screen.findByText("—")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "中转站余额，点击刷新" }).getAttribute("title")).toContain(
        "余额接口不可用",
      ),
    );
    expect(toastMock.error).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "中转站余额，点击刷新" }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(toastMock.error).toHaveBeenCalledWith("读取中转站余额失败", { description: "余额接口不可用" });
  });

  it("[UI-20] refreshes silently on the balance event and removes its listener on unmount", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(makeBalanceResult()))
      .mockResolvedValueOnce(jsonResponse(makeBalanceResult({
        balance: { quota: 1_000_000, usedQuota: 0, requestCount: 2, group: "default" },
      })))
      .mockResolvedValueOnce(jsonResponse({ error: { code: "BALANCE_UPSTREAM_FAILED", message: "静默失败" } }, 502));
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(<BalanceChip profile={profileA} />);
    expect(await screen.findByText("¥1.00")).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event(BALANCE_REFRESH_EVENT));
    });
    expect(await screen.findByText("¥2.00")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(toastMock.error).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new Event(BALANCE_REFRESH_EVENT));
    });
    expect(await screen.findByText("—")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(toastMock.error).not.toHaveBeenCalled();

    unmount();
    window.dispatchEvent(new Event(BALANCE_REFRESH_EVENT));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("[UI-20] shows a dash and a missing-quota tooltip when the balance body has no quota", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(makeBalanceResult({ balance: null })));
    vi.stubGlobal("fetch", fetchMock);

    render(<BalanceChip profile={profileA} />);
    expect(await screen.findByText("—")).toBeTruthy();
    const button = screen.getByRole("button", { name: "中转站余额，点击刷新" });
    expect(button.getAttribute("title")).toContain("中转站没返回额度字段：令牌可能只有日志权限");
    expect(button.getAttribute("title")).toContain("点击刷新");
  });

  it("[UI-20] aborts on unmount and does not touch state after resolving late", async () => {
    const pending = deferred<Response>();
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      signal = init?.signal ?? undefined;
      return pending.promise;
    });
    vi.stubGlobal("fetch", fetchMock);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { unmount } = render(<BalanceChip profile={profileA} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    unmount();
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(jsonResponse(makeBalanceResult()));
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
