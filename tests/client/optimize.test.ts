import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApiHeaders, buildRelayHeaders } from "@/lib/client/headers";
import { createOptimizeController, resolveOptimizeEndpoint } from "@/lib/client/optimize";
import type { OptimizeEndpoint, OptimizeToast } from "@/lib/client/optimize";
import { EMPTY_OPTIMIZE_CONFIG } from "@/lib/client/storage";
import type { ApiProfile, OptimizeConfig } from "@/lib/client/storage";
import { getErrorMessage } from "@/lib/core/errors";

const NO_MODEL_GUIDANCE =
  "已保留原文。请在设置里配置「提示词优化接口」（Base URL / Key / 模型）";

const controllers: Array<{ dispose(): void }> = [];

afterEach(() => {
  for (const ctl of controllers) ctl.dispose();
  controllers.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeController(
  deps: Parameters<typeof createOptimizeController>[0]
): ReturnType<typeof createOptimizeController> {
  const ctl = createOptimizeController(deps);
  controllers.push(ctl);
  return ctl;
}

const profile = (id: string, patch: Partial<ApiProfile> = {}): ApiProfile => ({
  id,
  name: "节点 " + id,
  baseUrl: "https://" + id + ".example/v1",
  apiKey: "sk-" + id,
  proxyUrl: "",
  ...patch,
});

const optimizeConfig = (patch: Partial<OptimizeConfig> = {}): OptimizeConfig => ({
  ...EMPTY_OPTIMIZE_CONFIG,
  ...patch,
});

const endpoint = (patch: Partial<OptimizeEndpoint> = {}): OptimizeEndpoint => ({
  apiKey: "sk-opt",
  baseUrl: "https://opt.example/v1",
  proxyUrl: "",
  nodeId: "n1",
  nodeName: "节点 n1",
  optimizeModel: "chat-model",
  ...patch,
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function pendingUntilAbort(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_, reject) => {
    if (!signal) {
      reject(new Error("missing AbortSignal"));
      return;
    }
    signal.addEventListener(
      "abort",
      () => reject(new DOMException("Aborted", "AbortError")),
      { once: true }
    );
  });
}

describe("client request headers", () => {
  it("buildApiHeaders omits empty proxy and accessToken while buildRelayHeaders sends relay fields only", () => {
    const apiHeaders = buildApiHeaders({
      apiKey: "sk-1",
      baseUrl: "https://api.example/v1",
      proxyUrl: "",
    });
    expect(apiHeaders).toEqual({
      "x-api-key": "sk-1",
      "x-base-url": "https://api.example/v1",
    });
    expect("x-proxy-url" in apiHeaders).toBe(false);

    const profileWithToken = {
      apiKey: "sk-1",
      baseUrl: "https://api.example/v1",
      proxyUrl: "  http://127.0.0.1:7890  ",
      accessToken: "relay-secret",
    };
    const withToken = buildApiHeaders(profileWithToken);
    expect(withToken).toEqual({
      "x-api-key": "sk-1",
      "x-base-url": "https://api.example/v1",
      "x-proxy-url": "http://127.0.0.1:7890",
    });
    expect(withToken).not.toHaveProperty("x-access-token");
    expect(JSON.stringify(withToken)).not.toContain("relay-secret");
    expect(buildApiHeaders({ apiKey: "", baseUrl: "", proxyUrl: "   " })).toEqual({});

    const relay = buildRelayHeaders({
      baseUrl: "https://relay.example",
      accessToken: "relay-secret",
      proxyUrl: "",
    });
    expect(relay).toEqual({
      "x-base-url": "https://relay.example",
      "x-access-token": "relay-secret",
    });
    expect(relay).not.toHaveProperty("x-api-key");
    expect(
      buildRelayHeaders({
        baseUrl: "https://relay.example",
        accessToken: "relay-secret",
        proxyUrl: " http://127.0.0.1:7890 ",
      })
    ).toEqual({
      "x-base-url": "https://relay.example",
      "x-access-token": "relay-secret",
      "x-proxy-url": "http://127.0.0.1:7890",
    });
  });
});

describe("resolveOptimizeEndpoint", () => {
  it("prefers a complete independent config, trims its fields, and does not leak access tokens", () => {
    const configWithToken = {
      ...optimizeConfig({
        baseUrl: "  https://opt.example/v1  ",
        apiKey: "  sk-opt  ",
        model: "  chat-model  ",
        proxyUrl: "  http://127.0.0.1:7890  ",
      }),
      accessToken: "config-secret",
    };
    const profiles = [
      profile("p1", {
        name: "Primary",
        accessToken: "profile-secret",
        optimizeModel: "profile-model",
      }),
    ];

    const resolved = resolveOptimizeEndpoint(configWithToken, profiles, "p1");

    expect(resolved).toEqual({
      apiKey: "sk-opt",
      baseUrl: "https://opt.example/v1",
      proxyUrl: "http://127.0.0.1:7890",
      nodeId: "custom",
      nodeName: "自定义优化接口",
      optimizeModel: "chat-model",
    });
    expect(Object.keys(resolved ?? {}).sort()).toEqual([
      "apiKey",
      "baseUrl",
      "nodeId",
      "nodeName",
      "optimizeModel",
      "proxyUrl",
    ]);
    expect(JSON.stringify(resolved)).not.toContain("secret");
    // Independent config does not require any profile to exist.
    expect(resolveOptimizeEndpoint(configWithToken, [], "missing")).toEqual(resolved);
  });

  it("falls back to the active profile then the first, trimming fields and defaulting optimizeModel", () => {
    const first = profile("p1", {
      name: " First ",
      apiKey: " sk-first ",
      baseUrl: " https://first.example/v1 ",
      proxyUrl: "   ",
      optimizeModel: " first-model ",
    });
    const active = profile("p2", {
      name: " 优化节点 ",
      apiKey: " sk-two ",
      baseUrl: " https://two.example/v1 ",
      proxyUrl: " http://127.0.0.1:7890 ",
      optimizeModel: "  two-model  ",
      accessToken: "relay-secret",
    });
    const incomplete = optimizeConfig({
      baseUrl: "https://opt.example",
      apiKey: "   ",
      model: "ignored",
      proxyUrl: "",
    });

    expect(resolveOptimizeEndpoint(incomplete, [first, active], "p2")).toEqual({
      apiKey: "sk-two",
      baseUrl: "https://two.example/v1",
      proxyUrl: "http://127.0.0.1:7890",
      nodeId: "p2",
      nodeName: "优化节点",
      optimizeModel: "two-model",
    });
    expect(resolveOptimizeEndpoint(incomplete, [first, active], "unknown")?.nodeId).toBe("p1");

    const noModel = profile("p3", { name: "", optimizeModel: undefined });
    expect(resolveOptimizeEndpoint(incomplete, [noModel], "p3")).toMatchObject({
      nodeId: "p3",
      nodeName: "p3",
      optimizeModel: "",
    });

    const onlyKey = optimizeConfig({ apiKey: "sk-config" });
    expect(resolveOptimizeEndpoint(onlyKey, [first, active], "unknown")?.nodeId).toBe("p1");
    expect(resolveOptimizeEndpoint(onlyKey, [], "unknown")).toBeNull();
    expect(resolveOptimizeEndpoint(EMPTY_OPTIMIZE_CONFIG, [], "unknown")).toBeNull();
  });
});

describe("prompt optimize controller", () => {
  it("[ENG-20] applies the optimized prompt, sends the expected request, and shows a success toast whose undo works", async () => {
    const toasts: OptimizeToast[] = [];
    let prompt = "原文";
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ prompt: "  优化后的提示词  ", model: "chat-model" })
    );
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });
    const endpointWithToken = {
      ...endpoint({ proxyUrl: " http://127.0.0.1:7890 " }),
      accessToken: "relay-secret",
    };

    await ctl.optimize({
      prompt,
      size: "16:9",
      hasReference: true,
      endpoint: endpointWithToken,
      model: "input-model",
      getCurrentPrompt: () => prompt,
      applyPrompt: (p) => {
        prompt = p;
      },
    });

    expect(prompt).toBe("优化后的提示词");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/optimize");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      "Content-Type": "application/json",
      "x-api-key": "sk-opt",
      "x-base-url": "https://opt.example/v1",
      "x-proxy-url": "http://127.0.0.1:7890",
    });
    expect(JSON.stringify(init?.headers)).not.toContain("relay-secret");
    expect(JSON.parse(String(init?.body))).toEqual({
      prompt: "原文",
      model: "chat-model",
      size: "16:9",
      hasReference: true,
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      id: "prompt-optimize",
      kind: "success",
      message: "已用 AI 优化提示词",
      duration: 6000,
      action: { label: "撤销" },
    });
    expect(toasts[0].description).toBeUndefined();

    toasts[0].action?.onClick();
    expect(prompt).toBe("原文");
  });

  it("[ENG-20] reoptimize sends the original base and previous result as avoid, and undo restores the original", async () => {
    const toasts: OptimizeToast[] = [];
    let prompt = "一只猫";
    const queue = [
      jsonResponse({ prompt: "优化后的猫", model: "m" }),
      jsonResponse({ prompt: "另一版猫", model: "m" }),
    ];
    const fetchMock = vi.fn<typeof fetch>(async () => queue.shift() ?? jsonResponse({}));
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });
    const inputBase = {
      endpoint: endpoint({ optimizeModel: "" }),
      model: "input-model",
      getCurrentPrompt: () => prompt,
      applyPrompt: (p: string) => {
        prompt = p;
      },
    };

    await ctl.optimize({ ...inputBase, prompt });
    expect(prompt).toBe("优化后的猫");

    await ctl.optimize({ ...inputBase, prompt });
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as Record<
      string,
      unknown
    >;
    expect(secondBody.prompt).toBe("一只猫");
    expect(secondBody.avoid).toBe("优化后的猫");
    expect(secondBody.model).toBe("input-model");
    expect(prompt).toBe("另一版猫");

    toasts.at(-1)?.action?.onClick();
    expect(prompt).toBe("一只猫");
  });

  it("[ENG-20] model selection prefers endpoint.optimizeModel, falls back to input.model, and omits model when both are empty", async () => {
    let prompt = "原提示词";
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ prompt: "新提示词", model: "chat-model" })
    );
    const ctl = makeController({ fetch: fetchMock, onToast: () => undefined });

    await ctl.optimize({
      prompt,
      endpoint: endpoint({ optimizeModel: "" }),
      model: "fallback-model",
      getCurrentPrompt: () => prompt,
      applyPrompt: (p) => {
        prompt = p;
      },
    });
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<
      string,
      unknown
    >;
    expect(firstBody.model).toBe("fallback-model");

    let promptWithoutModel = "原提示词";
    const fetchMock2 = vi.fn<typeof fetch>(async () =>
      jsonResponse({ prompt: "新提示词", model: "chat-model" })
    );
    const ctl2 = makeController({ fetch: fetchMock2, onToast: () => undefined });
    await ctl2.optimize({
      prompt: promptWithoutModel,
      endpoint: endpoint({ optimizeModel: "" }),
      getCurrentPrompt: () => promptWithoutModel,
      applyPrompt: (p) => {
        promptWithoutModel = p;
      },
    });
    const secondBody = JSON.parse(String(fetchMock2.mock.calls[0][1]?.body)) as Record<
      string,
      unknown
    >;
    expect("model" in secondBody).toBe(false);
    expect("avoid" in secondBody).toBe(false);
    expect("size" in secondBody).toBe(false);
    expect("hasReference" in secondBody).toBe(false);
  });

  it("[ENG-20] undo never overwrites manual edits and dispose aborts pending request", async () => {
    const toasts: OptimizeToast[] = [];
    let prompt = "原文";
    let release!: (v: Response) => void;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    const fetchMock = vi.fn<typeof fetch>(() => pending);
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });

    const call = ctl.optimize({
      prompt: "原文",
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p) => {
        prompt = p;
      },
    });
    release(jsonResponse({ prompt: "优化后", model: "m" }));
    await call;
    expect(prompt).toBe("优化后");

    prompt = "用户又改了";
    toasts.find((t) => t.action)?.action?.onClick();
    expect(prompt).toBe("用户又改了");

    const secondPending = deferred<Response>();
    let secondSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url, init) => {
      secondSignal = init?.signal ?? undefined;
      return secondPending.promise;
    });
    const second = ctl.optimize({
      prompt,
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p) => {
        prompt = p;
      },
    });
    expect(secondSignal).toBeDefined();

    ctl.dispose();
    expect(secondSignal?.aborted).toBe(true);
    await second;
    expect(prompt).toBe("用户又改了");
    expect(toasts).toHaveLength(1);
    expect(toasts[0].action).toBeUndefined();
  });

  it("[ENG-20] a response after the prompt changed is not applied and shows a conflict info toast", async () => {
    const toasts: OptimizeToast[] = [];
    const pending = deferred<Response>();
    let prompt = "原文";
    let applyCalls = 0;
    const fetchMock = vi.fn<typeof fetch>(() => pending.promise);
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });

    const call = ctl.optimize({
      prompt,
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p) => {
        prompt = p;
        applyCalls += 1;
      },
    });
    prompt = "用户手改";
    pending.resolve(jsonResponse({ prompt: "优化后", model: "m" }));
    await call;

    expect(applyCalls).toBe(0);
    expect(prompt).toBe("用户手改");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      id: "prompt-optimize",
      kind: "info",
      message: "提示词已改动，本次优化未应用",
    });
  });

  it("[ENG-20] an identical optimization result is not applied and shows an info toast", async () => {
    const toasts: OptimizeToast[] = [];
    let prompt = " 原文 ";
    let applyCalls = 0;
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ prompt: "原文", model: "m" })
    );
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });

    await ctl.optimize({
      prompt,
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p) => {
        prompt = p;
        applyCalls += 1;
      },
    });

    expect(applyCalls).toBe(0);
    expect(prompt).toBe(" 原文 ");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      id: "prompt-optimize",
      kind: "info",
      message: "AI 认为这句已经足够好，未做改动",
    });
  });

  it("[ENG-20] a missing optimize endpoint shows setup guidance without fetching or throwing", async () => {
    const toasts: OptimizeToast[] = [];
    const fetchMock = vi.fn<typeof fetch>();
    let prompt = "原文";
    let applyCalls = 0;
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });

    await expect(
      ctl.optimize({
        prompt,
        endpoint: null,
        getCurrentPrompt: () => prompt,
        applyPrompt: (p) => {
          prompt = p;
          applyCalls += 1;
        },
      })
    ).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(applyCalls).toBe(0);
    expect(prompt).toBe("原文");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      id: "prompt-optimize",
      kind: "error",
      message: getErrorMessage("OPT_NO_CHAT_MODEL"),
      description: NO_MODEL_GUIDANCE,
      duration: 10000,
    });
  });

  it("[ENG-20] non-2xx errors fail open and use the error contract description", async () => {
    const toasts: OptimizeToast[] = [];
    let prompt = "原文";
    let applyCalls = 0;
    const noModelMessage = getErrorMessage("OPT_NO_CHAT_MODEL", "没有对话模型");
    const upstreamMessage = getErrorMessage("OPT_UPSTREAM_FAILED", "上游返回 500");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "OPT_NO_CHAT_MODEL",
              message: noModelMessage,
              details: "没有对话模型",
              status: 502,
            },
          },
          502
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "OPT_UPSTREAM_FAILED",
              message: upstreamMessage,
              details: "上游返回 500",
              status: 502,
            },
          },
          502
        )
      );
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });
    const input = {
      prompt,
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p: string) => {
        prompt = p;
        applyCalls += 1;
      },
    };

    await ctl.optimize(input);
    expect(toasts.at(-1)).toMatchObject({
      id: "prompt-optimize",
      kind: "error",
      message: noModelMessage,
      description: NO_MODEL_GUIDANCE,
      duration: 10000,
    });

    await ctl.optimize(input);
    expect(toasts.at(-1)).toMatchObject({
      id: "prompt-optimize",
      kind: "error",
      message: upstreamMessage,
      description: "上游返回 500 · 已保留原文",
      duration: 10000,
    });

    expect(applyCalls).toBe(0);
    expect(prompt).toBe("原文");
  });

  it("[ENG-20] network errors and malformed 2xx responses fail open with error contract messages", async () => {
    const toasts: OptimizeToast[] = [];
    let prompt = "原文";
    let applyCalls = 0;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response("not-json", { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ prompt: "   " }));
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });
    const input = {
      prompt,
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p: string) => {
        prompt = p;
        applyCalls += 1;
      },
    };

    await ctl.optimize(input);
    expect(toasts.at(-1)).toMatchObject({
      id: "prompt-optimize",
      kind: "error",
      message: getErrorMessage("OPT_UPSTREAM_FAILED"),
      description: "已保留原文",
      duration: 10000,
    });

    await ctl.optimize(input);
    expect(toasts.at(-1)).toMatchObject({
      id: "prompt-optimize",
      kind: "error",
      message: getErrorMessage("OPT_BAD_RESPONSE"),
      duration: 10000,
    });

    await ctl.optimize(input);
    expect(toasts.at(-1)).toMatchObject({
      id: "prompt-optimize",
      kind: "error",
      message: getErrorMessage("OPT_BAD_RESPONSE"),
      duration: 10000,
    });

    expect(applyCalls).toBe(0);
    expect(prompt).toBe("原文");
  });

  it("[ENG-20] aborts the optimize request after 55 seconds using fake timers and fails open", async () => {
    vi.useFakeTimers();
    const toasts: OptimizeToast[] = [];
    let prompt = "原文";
    let applyCalls = 0;
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      signal = init?.signal ?? undefined;
      return pendingUntilAbort(init?.signal);
    });
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });
    const running = ctl.optimize({
      prompt,
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p) => {
        prompt = p;
        applyCalls += 1;
      },
    });
    expect(signal).toBeDefined();

    await vi.advanceTimersByTimeAsync(54_999);
    expect(signal?.aborted).toBe(false);
    expect(toasts).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await running;

    expect(signal?.aborted).toBe(true);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      id: "prompt-optimize",
      kind: "error",
      message: getErrorMessage("OPT_UPSTREAM_FAILED"),
      description: "已保留原文",
      duration: 10000,
    });
    expect(applyCalls).toBe(0);
    expect(prompt).toBe("原文");
  });

  it("[ENG-20] dispose aborts a pending request without toast, apply, or a later fetch", async () => {
    const toasts: OptimizeToast[] = [];
    const pending = deferred<Response>();
    let prompt = "原文";
    let applyCalls = 0;
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      signal = init?.signal ?? undefined;
      return pending.promise;
    });
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });
    const input = {
      prompt,
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p: string) => {
        prompt = p;
        applyCalls += 1;
      },
    };

    const running = ctl.optimize(input);
    expect(signal).toBeDefined();
    ctl.dispose();
    expect(signal?.aborted).toBe(true);
    await running;

    expect(toasts).toHaveLength(0);
    expect(applyCalls).toBe(0);
    expect(prompt).toBe("原文");

    await ctl.optimize(input);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveLength(0);
  });

  it("[ENG-20] double-click while in flight is ignored and a later call is allowed after settling", async () => {
    const toasts: OptimizeToast[] = [];
    let prompt = "原文";
    let applyCalls = 0;
    const pending = deferred<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => pending.promise)
      .mockImplementationOnce(async () =>
        jsonResponse({ prompt: "再次优化后的提示词", model: "m" })
      );
    const ctl = makeController({ fetch: fetchMock, onToast: (t) => toasts.push(t) });
    const input = {
      prompt,
      endpoint: endpoint(),
      getCurrentPrompt: () => prompt,
      applyPrompt: (p: string) => {
        prompt = p;
        applyCalls += 1;
      },
    };

    const first = ctl.optimize(input);
    const second = ctl.optimize(input);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    pending.resolve(jsonResponse({ prompt: "优化后的提示词", model: "m" }));
    await Promise.all([first, second]);

    expect(applyCalls).toBe(1);
    expect(prompt).toBe("优化后的提示词");
    expect(toasts).toHaveLength(1);

    await ctl.optimize({ ...input, prompt });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(applyCalls).toBe(2);
  });
});
