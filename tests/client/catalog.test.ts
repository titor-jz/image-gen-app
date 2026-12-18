import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FALLBACK_IMAGE_MODEL,
  createCatalogController,
  fetchImageModels,
  mergeCustomModels,
  profileSignature,
} from "@/lib/client/catalog";
import type {
  CatalogController,
  ModelCatalogEntry,
  ModelInfo,
  NodeStatusEntry,
} from "@/lib/client/catalog";
import type { ApiProfile } from "@/lib/client/storage";

type CatalogState = {
  catalog: ModelCatalogEntry[];
  nodeStatus: NodeStatusEntry[];
  loading: boolean;
  hasError: boolean;
};

const controllers: CatalogController[] = [];

afterEach(() => {
  for (const ctl of controllers) ctl.dispose();
  controllers.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeController(deps: Parameters<typeof createCatalogController>[0]): CatalogController {
  const ctl = createCatalogController(deps);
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

const model = (id: string, patch: Partial<ModelInfo> = {}): ModelInfo => ({
  id,
  name: id,
  supportedSizes: ["1:1"],
  ...patch,
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function upstream(models: unknown): Response {
  return jsonResponse({ models, source: "upstream" });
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

const FALLBACK_CATALOG: ModelCatalogEntry[] = [
  { modelId: "gpt-image-2", name: "GPT-Image2", nodes: [] },
];

describe("model catalog helpers", () => {
  it("[ENG-19] mergeCustomModels dedupes preserving order and adds custom models with six fixed sizes", () => {
    const source: ModelInfo[] = [
      { id: "m1", name: "", supportedSizes: ["1:1"] },
      { id: "m1", name: "duplicate", supportedSizes: ["16:9"] },
      { id: "m2", name: "Model Two", supportedSizes: ["4:3"] },
    ];

    const merged = mergeCustomModels(source, [" ", "m2", " custom-a ", "custom-a", "custom-b"]);

    expect(merged.map((m) => m.id)).toEqual(["m1", "m2", "custom-a", "custom-b"]);
    expect(merged[0].name).toBe("m1");
    expect(merged[1]).toEqual({ id: "m2", name: "Model Two", supportedSizes: ["4:3"] });
    const custom = merged.find((m) => m.id === "custom-a");
    expect(custom?.name).toBe("custom-a");
    expect(custom?.supportedSizes).toEqual(["auto", "1:1", "16:9", "9:16", "4:3", "3:4"]);
    expect(merged.find((m) => m.id === "custom-b")?.supportedSizes).toEqual([
      "auto",
      "1:1",
      "16:9",
      "9:16",
      "4:3",
      "3:4",
    ]);

    // Must not mutate the caller's models or silently drop unknown size metadata it already had.
    expect(source).toHaveLength(3);
    expect(source[0].supportedSizes).toEqual(["1:1"]);
    expect(mergeCustomModels([{ id: "solo", name: "Solo", supportedSizes: ["3:1"] }])).toEqual([
      { id: "solo", name: "Solo", supportedSizes: ["3:1"] },
    ]);
  });

  it("fetchImageModels requests the image catalog with headers and signal and normalizes response names", async () => {
    const signal = new AbortController().signal;
    const fetchMock = vi.fn<typeof fetch>(async () =>
      upstream([
        { id: " img-1 ", name: "Image One", supportedSizes: ["1:1", "3:4"] },
        { id: "img-1", name: "duplicate", supportedSizes: ["4:3"] },
        { id: "img-2", name: "", supportedSizes: ["auto"] },
      ])
    );
    const p = profile("p1", {
      apiKey: " sk-1 ",
      baseUrl: " https://x.example/v1 ",
      proxyUrl: " http://127.0.0.1:7890 ",
      accessToken: "relay-secret",
    });

    const models = await fetchImageModels(p, fetchMock, signal);

    expect(models).toEqual([
      { id: "img-1", name: "Image One", supportedSizes: ["1:1", "3:4"] },
      { id: "img-2", name: "img-2", supportedSizes: ["auto"] },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/models?type=image");
    expect(init?.method).toBe("GET");
    expect(init?.headers).toEqual({
      "x-api-key": "sk-1",
      "x-base-url": "https://x.example/v1",
      "x-proxy-url": "http://127.0.0.1:7890",
    });
    expect(init?.signal).toBe(signal);
    expect(JSON.stringify(init?.headers)).not.toContain("relay-secret");
  });

  it("[ENG-19] fetchImageModels rejects non-2xx, invalid JSON and malformed upstream payloads", async () => {
    const errorResponse = jsonResponse(
      {
        error: {
          code: "AUTH_INVALID_KEY",
          message: "Key 无效",
          details: "Invalid key",
          status: 401,
        },
      },
      401
    );
    await expect(
      fetchImageModels(profile("p1"), vi.fn<typeof fetch>(async () => errorResponse))
    ).rejects.toThrow("Key 无效");

    await expect(
      fetchImageModels(
        profile("p1"),
        vi.fn<typeof fetch>(async () => new Response("not-json", { status: 200 }))
      )
    ).rejects.toThrow();

    const malformed = [
      jsonResponse({ models: [], source: "fallback" }),
      jsonResponse({ models: "nope", source: "upstream" }),
      jsonResponse({
        models: [{ id: "m1", name: "M1", supportedSizes: ["99:1"] }],
        source: "upstream",
      }),
      jsonResponse({
        models: [{ id: "  ", name: "M1", supportedSizes: ["1:1"] }],
        source: "upstream",
      }),
    ];
    for (const response of malformed) {
      await expect(
        fetchImageModels(profile("p1"), vi.fn<typeof fetch>(async () => response))
      ).rejects.toThrow();
    }
  });
});

describe("model catalog controller", () => {
  it("[ENG-18] refreshes usable profiles in parallel, preserves node order, and aggregates catalog nodes", async () => {
    const states: CatalogState[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      const key = headers["x-api-key"];
      if (key === "sk-n1") {
        return upstream([model("m1", { name: "One" }), model("m2", { name: "Two" })]);
      }
      if (key === "sk-n2") {
        return upstream([model("m2", { name: "Other" }), model("m3", { name: "Three" })]);
      }
      throw new Error("unexpected profile " + key);
    });
    const ctl = makeController({
      fetch: fetchMock,
      onState: (state) => states.push(state),
    });

    await ctl.refresh(
      [profile("n1"), profile("n2"), profile("nokey", { apiKey: "   " })],
      "n1"
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(states[0].loading).toBe(true);
    const last = states.at(-1);
    expect(last?.loading).toBe(false);
    expect(last?.hasError).toBe(false);
    expect(last?.nodeStatus).toEqual([
      { nodeId: "n1", nodeName: "节点 n1", status: "ok" },
      { nodeId: "n2", nodeName: "节点 n2", status: "ok" },
    ]);
    expect(last?.catalog).toEqual([
      {
        modelId: "m1",
        name: "One",
        nodes: [{ nodeId: "n1", nodeName: "节点 n1" }],
      },
      {
        modelId: "m2",
        name: "Two",
        nodes: [
          { nodeId: "n1", nodeName: "节点 n1" },
          { nodeId: "n2", nodeName: "节点 n2" },
        ],
      },
      {
        modelId: "m3",
        name: "Three",
        nodes: [{ nodeId: "n2", nodeName: "节点 n2" }],
      },
    ]);
  });

  it("[ENG-18] caches per node by complete profile signature and refetches only the changed node", async () => {
    const states: CatalogState[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      const key = headers["x-api-key"];
      return upstream([model(key === "sk-n1" ? "m1" : "m2")]);
    });
    const ctl = makeController({
      fetch: fetchMock,
      onState: (state) => states.push(state),
    });
    const p1 = profile("n1", { name: "N1" });
    const p2 = profile("n2", { name: "N2" });

    await ctl.refresh([p1, p2], "n1");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Changing the active profile only changes selection, not cache validity.
    await ctl.refresh([p1, p2], "n2");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const renamed = { ...p1, name: "N1 renamed" };
    await ctl.refresh([renamed, p2], "n2");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(states.at(-1)?.nodeStatus[0].nodeName).toBe("N1 renamed");

    const customized = { ...renamed, customModels: ["custom-x"] };
    await ctl.refresh([customized, p2], "n2");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(states.at(-1)?.catalog.find((e) => e.modelId === "custom-x")?.nodes).toEqual([
      { nodeId: "n1", nodeName: "N1 renamed" },
    ]);

    expect(profileSignature(customized)).not.toBe(profileSignature(renamed));
    expect(profileSignature(renamed)).not.toBe(profileSignature(p1));
    expect(profileSignature({ ...renamed, apiKey: "sk-other" })).not.toBe(
      profileSignature(renamed)
    );
  });

  it("[ENG-19] failed node responses become node errors and an all-failed image catalog uses the fallback", async () => {
    const states: CatalogState[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      if (headers["x-api-key"] === "sk-bad") {
        return jsonResponse(
          {
            error: {
              code: "AUTH_INVALID_KEY",
              message: "Key 无效",
              details: "bad key",
              status: 401,
            },
          },
          401
        );
      }
      return new Response("not-json", { status: 200 });
    });
    const ctl = makeController({
      fetch: fetchMock,
      onState: (state) => states.push(state),
    });

    await ctl.refresh([profile("bad"), profile("junk")], "bad");

    const last = states.at(-1);
    expect(last?.loading).toBe(false);
    expect(last?.hasError).toBe(true);
    expect(last?.nodeStatus.map((s) => s.status)).toEqual(["error", "error"]);
    expect(last?.nodeStatus[0].error).toBe("Key 无效");
    expect(last?.nodeStatus[1].error).toBeTruthy();
    expect(FALLBACK_IMAGE_MODEL).toBe("gpt-image-2");
    expect(last?.catalog).toEqual(FALLBACK_CATALOG);
  });

  it("[ENG-19] partial failure keeps the real aggregated catalog and still sets hasError", async () => {
    const states: CatalogState[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      if (headers["x-api-key"] === "sk-good") {
        return upstream([model("img-good", { name: "Good Image" })]);
      }
      return jsonResponse(
        { error: { code: "UNKNOWN", message: "坏了", status: 500 } },
        500
      );
    });
    const ctl = makeController({
      fetch: fetchMock,
      onState: (state) => states.push(state),
    });

    await ctl.refresh([profile("bad"), profile("good")], "bad");

    const last = states.at(-1);
    expect(last?.loading).toBe(false);
    expect(last?.hasError).toBe(true);
    expect(last?.nodeStatus.map((s) => s.status)).toEqual(["error", "ok"]);
    expect(last?.catalog).toEqual([
      {
        modelId: "img-good",
        name: "Good Image",
        nodes: [{ nodeId: "good", nodeName: "节点 good" }],
      },
    ]);
  });

  it("[ENG-19] empty/error response does not leave loading stuck and stale refresh cannot overwrite newer generation", async () => {
    const states: CatalogState[] = [];
    const pending = deferred<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => pending.promise)
      .mockImplementationOnce(async () => upstream([]));
    const ctl = makeController({
      fetch: fetchMock,
      onState: (state) => states.push(state),
    });

    const p1 = ctl.refresh([profile("n1")], "n1");
    const p2 = ctl.refresh([profile("n2")], "n2");

    const firstSignal = fetchMock.mock.calls[0][1]?.signal;
    expect(firstSignal?.aborted).toBe(true);

    await Promise.allSettled([p1, p2]);
    expect(states.at(-1)?.loading).toBe(false);
    expect(states.at(-1)?.nodeStatus.map((s) => s.nodeId)).toEqual(["n2"]);
    expect(states.at(-1)?.catalog).toEqual([]);
    expect(states.at(-1)?.hasError).toBe(false);

    // A stale ignored fetch resolving late must not overwrite the newer generation.
    const stateCount = states.length;
    pending.resolve(upstream([model("stale-model")]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(states.length).toBe(stateCount);
    expect(states.at(-1)?.catalog).toEqual([]);

    // Error responses also settle the loading flag.
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ error: { code: "UNKNOWN", message: "boom", status: 500 } }, 500)
    );
    await ctl.refresh([profile("n3")], "n3");
    expect(states.at(-1)?.loading).toBe(false);
    expect(states.at(-1)?.hasError).toBe(true);
    expect(states.at(-1)?.nodeStatus.map((s) => s.nodeId)).toEqual(["n3"]);
  });

  it("[ENG-19] each node request times out after 8 seconds using fake timers without leaving loading stuck", async () => {
    vi.useFakeTimers();
    const states: CatalogState[] = [];
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      if (init?.signal) signals.push(init.signal);
      return pendingUntilAbort(init?.signal);
    });
    const ctl = makeController({
      fetch: fetchMock,
      onState: (state) => states.push(state),
    });

    const pending = ctl.refresh([profile("n1"), profile("n2")], "n1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals).toHaveLength(2);
    expect(signals[0]).not.toBe(signals[1]);
    expect(states.at(-1)?.loading).toBe(true);

    await vi.advanceTimersByTimeAsync(7_999);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    expect(states.at(-1)?.loading).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    await pending;

    expect(signals.every((signal) => signal.aborted)).toBe(true);
    const last = states.at(-1);
    expect(last?.loading).toBe(false);
    expect(last?.hasError).toBe(true);
    expect(last?.nodeStatus.map((s) => s.status)).toEqual(["error", "error"]);
    expect(last?.nodeStatus[0].error).toContain("超时");
    expect(last?.catalog).toEqual(FALLBACK_CATALOG);
  });

  it("[ENG-19] no usable profiles skip fetching and settle on the fallback catalog without error", async () => {
    const states: CatalogState[] = [];
    const fetchMock = vi.fn<typeof fetch>();
    const ctl = makeController({
      fetch: fetchMock,
      onState: (state) => states.push(state),
    });

    await ctl.refresh([profile("nokey", { apiKey: "   " })], "nokey");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(states.at(-1)).toEqual({
      catalog: FALLBACK_CATALOG,
      nodeStatus: [],
      loading: false,
      hasError: false,
    });

    await ctl.refresh([], undefined);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(states.at(-1)).toEqual({
      catalog: FALLBACK_CATALOG,
      nodeStatus: [],
      loading: false,
      hasError: false,
    });
  });

  it("[ENG-18] dispose aborts every in-flight request and suppresses all later state", async () => {
    const states: CatalogState[] = [];
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      if (init?.signal) signals.push(init.signal);
      return pendingUntilAbort(init?.signal);
    });
    const ctl = makeController({
      fetch: fetchMock,
      onState: (state) => states.push(state),
    });

    const pending = ctl.refresh([profile("n1"), profile("n2")], "n1");
    expect(signals).toHaveLength(2);
    const stateCount = states.length;

    ctl.dispose();
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    await pending;
    expect(states.length).toBe(stateCount);

    await ctl.refresh([profile("n3")], "n3");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(states.length).toBe(stateCount);
  });
});
