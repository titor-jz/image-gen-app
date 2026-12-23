/** Task 22 engine-core test helpers：内存 fetch、假时钟、FakeLockManager、请求工厂。 */
import { vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { createClientDb, type ClientDb } from "@/lib/client/db";
import type { EngineCore, EngineDeps, GenerateRequest, NodeRef, ReferenceInput } from "@/lib/client/engine";
import { createStorage, type ApiProfile, type ClientStorage } from "@/lib/client/storage";
import { resetStoresForTests, useConfigStore } from "@/lib/client/state";
import { memoryStorage } from "./memory-storage";

export const NOW = 1_760_000_000_000;

export const NODE_A: NodeRef = {
  id: "node-a",
  name: "节点 A",
  baseUrl: "https://a.example/v1",
  proxyUrl: "http://proxy-a.example:7890",
};
export const NODE_B: NodeRef = {
  id: "node-b",
  name: "节点 B",
  baseUrl: "https://b.example/v1",
  proxyUrl: "",
};

export const PROFILE_A: ApiProfile = {
  id: "node-a",
  name: "节点 A",
  baseUrl: "https://a.example/v1",
  apiKey: "sk-a-secret",
  proxyUrl: "http://proxy-a.example:7890",
};
export const PROFILE_B: ApiProfile = {
  id: "node-b",
  name: "节点 B",
  baseUrl: "https://b.example/v1",
  apiKey: "sk-b-secret",
  proxyUrl: "",
};

export function makeRef(label = 1, sha?: string): ReferenceInput {
  return {
    label,
    blob: new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, label])], { type: "image/png" }),
    mime: "image/png",
    sha256: sha ?? String(label).padStart(64, "a"),
  };
}

export function makeRequest(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    mode: "standard",
    prompt: "画一只猫",
    model: "gpt-image-2",
    modelB: undefined,
    node: NODE_A,
    nodeB: undefined,
    size: "1:1",
    quality: "1k",
    n: 1,
    compareMode: false,
    outputFormat: "static",
    refQuality: "auto",
    primaryRefLabel: null,
    references: [],
    banana: { transparent: false, svgLayer: false },
    ...overrides,
  };
}

export const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
export const PNG_BASE64 = bytesToBase64(PNG_SIGNATURE);

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function streamResponse(
  chunks: Array<string | Uint8Array>,
  headers: Record<string, string> = { "content-type": "application/x-ndjson; charset=utf-8" }
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers });
}

/** 数组中的 string 视为原始文本块；其余对象自动 JSON.stringify + 换行。 */
export function ndjsonResponse(frames: unknown[]): Response {
  return streamResponse(frames.map((frame) => (typeof frame === "string" ? frame : JSON.stringify(frame) + "\n")));
}

export function heartbeatFrame(): { type: "heartbeat" } {
  return { type: "heartbeat" };
}
export function resultFrame(requestId?: string, b64 = PNG_BASE64): {
  type: "result";
  images: Array<{ b64_json: string; mime: string }>;
  request_id?: string;
} {
  return {
    type: "result",
    images: [{ b64_json: b64, mime: "image/png" }],
    ...(requestId ? { request_id: requestId } : {}),
  };
}

export type HttpCall = {
  method: string;
  path: string;
  url: string;
  headers: Headers;
  body: BodyInit | null | undefined;
  signal: AbortSignal | null;
};
export type HttpHandler = (call: HttpCall) => Response | Promise<Response>;
export type HttpMock = {
  fetch: typeof fetch;
  calls: HttpCall[];
  on(method: string, path: string, handler: HttpHandler): void;
  count(method?: string, path?: string): number;
};

function abortError(): Error {
  try {
    return new DOMException("The operation was aborted.", "AbortError");
  } catch {
    const error = new Error("The operation was aborted.");
    error.name = "AbortError";
    return error;
  }
}

export function createHttpMock(): HttpMock {
  const routes = new Map<string, HttpHandler>();
  const calls: HttpCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(rawUrl, "http://localhost").pathname;
    const method = (init?.method ?? (typeof input !== "string" && !(input instanceof URL) ? input.method : "GET")).toUpperCase();
    const signal = init?.signal ?? null;
    const call: HttpCall = {
      method,
      path: pathname,
      url: rawUrl,
      headers: new Headers(init?.headers ?? undefined),
      body: init?.body ?? null,
      signal,
    };
    calls.push(call);
    const handler = routes.get(method + " " + pathname);
    if (!handler) {
      return json({ error: { code: "UNKNOWN", message: "no route " + method + " " + pathname, status: 500 } }, 404);
    }
    const pending = Promise.resolve().then(() => handler(call));
    if (!signal) return pending;
    return await new Promise<Response>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const onAbort = (): void => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      pending.then(
        (response) => { signal.removeEventListener("abort", onAbort); resolve(response); },
        (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
      );
    });
  }) as typeof fetch;
  return {
    fetch: fetchImpl,
    calls,
    on(method, path, handler) { routes.set(method.toUpperCase() + " " + path, handler); },
    count(method?: string, path?: string) {
      return calls.filter((call) => (!method || call.method === method.toUpperCase()) && (!path || call.path === path)).length;
    },
  };
}

/** 由测试手动 push 的 NDJSON 流（用于心跳/取消/断流测试）。 */
export function controlledStream() {
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controllerRef = controller; },
    cancel() { wasCancelled = true; },
  });
  return {
    response: new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson; charset=utf-8" } }),
    push(text: string) { controllerRef?.enqueue(encoder.encode(text)); },
    close() { try { controllerRef?.close(); } catch { /* noop */ } },
    error(error: unknown = new Error("stream error")) { try { controllerRef?.error(error); } catch { /* noop */ } },
    wasCancelled() { return wasCancelled; },
  };
}

export class FakeLockManager {
  readonly held = new Set<string>();
  requests = 0;
  async request(
    name: string,
    optionsOrCallback: { ifAvailable?: boolean } | ((lock: unknown) => unknown),
    maybeCallback?: (lock: unknown) => unknown
  ): Promise<unknown> {
    this.requests += 1;
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
    if (!callback) return undefined;
    if (this.held.has(name)) {
      if (options.ifAvailable) return callback(null);
      return new Promise((resolve, reject) => {
        const wait = (): void => {
          if (!this.held.has(name)) {
            this.held.add(name);
            Promise.resolve(callback({ name, mode: "exclusive" })).then(resolve, reject).finally(() => this.held.delete(name));
          } else {
            setTimeout(wait, 10);
          }
        };
        wait();
      });
    }
    this.held.add(name);
    try {
      return await callback({ name, mode: "exclusive" });
    } finally {
      this.held.delete(name);
    }
  }
}

export type EngineHarnessOptions = {
  /** true 时用完整 createEngine（含 upscale/repaint/removeResult）；默认 createEngineCore。 */
  full?: boolean;
  profiles?: ApiProfile[] | null;
  hydrated?: boolean;
  db?: ClientDb;
  locks?: FakeLockManager;
  start?: number;
  useFakeTimers?: boolean;
  random?: () => number;
};
export type EngineHarness = {
  engine: EngineCore;
  deps: EngineDeps;
  db: ClientDb;
  http: HttpMock;
  storage: ClientStorage;
  locks?: FakeLockManager;
  reportError: ReturnType<typeof vi.fn>;
  toast: ReturnType<typeof vi.fn>;
  now(): number;
  advance(ms: number): Promise<void>;
  closed: boolean;
};

export async function engineHarness(options: EngineHarnessOptions = {}): Promise<EngineHarness> {
  const useFake = options.useFakeTimers !== false;
  const db = options.db ?? (await createClientDb({ indexedDB: new IDBFactory() }));
  if (useFake) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(options.start ?? NOW);
  }
  resetStoresForTests();
  const profiles = options.profiles === undefined ? [PROFILE_A, PROFILE_B] : options.profiles ?? [];
  useConfigStore.setState({
    hydrated: options.hydrated ?? true,
    profiles,
    activeId: profiles[1]?.id ?? profiles[0]?.id ?? "",
  });
  const storage = createStorage(memoryStorage());
  try { storage.writeProfiles(profiles); } catch { /* noop */ }
  const http = createHttpMock();
  const reportError = vi.fn();
  const toast = vi.fn();
  let manualNow = options.start ?? NOW;
  const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(abortError()); return; }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  const deps: EngineDeps = {
    fetch: http.fetch,
    db,
    storage,
    now: () => (useFake ? Date.now() : manualNow),
    sleep,
    ...(options.locks ? { locks: options.locks as unknown as LockManager } : {}),
    random: options.random ?? (() => 0.42),
    reportError,
    toast,
  };
  const harness: EngineHarness = {
    engine: undefined as unknown as EngineCore,
    deps,
    db,
    http,
    storage,
    locks: options.locks,
    reportError,
    toast,
    now: deps.now,
    advance: async (ms: number) => {
      if (useFake) await vi.advanceTimersByTimeAsync(ms);
      else manualNow += ms;
    },
    closed: false,
  };
  harness.engine = options.full ? createEngine(deps) : createEngineCore(deps);
  return harness;
}

export function closeHarness(harness: EngineHarness): void {
  if (harness.closed) return;
  harness.closed = true;
  try { harness.engine.dispose(); } catch { /* noop */ }
  try { harness.db.close(); } catch { /* noop */ }
  try { harness.storage.dispose(); } catch { /* noop */ }
}

/** 让挂起的 promise 回调跑完（fake timers 下不推进时间）。 */
export async function flushMicrotasks(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("waitFor timed out");
    await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

// createEngineCore 的 import 必须在类型 import 之外单独引入（运行时值）。
import { createEngine, createEngineCore } from "@/lib/client/engine";
