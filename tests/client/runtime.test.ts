// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BALANCE_REFRESH_EVENT } from "@/components/app/BalanceChip";
import type { ClientDb } from "@/lib/client/db";
import type { Engine, EngineState } from "@/lib/client/engine";
import {
  createBrowserRuntime,
  getBrowserRuntime,
  resetBrowserRuntimeForTests,
  type BrowserRuntime,
} from "@/lib/client/runtime";
import { resetStoresForTests, useConfigStore, useTaskStore, type ClientResult } from "@/lib/client/state";
import { createStorage } from "@/lib/client/storage";
import { memoryStorage } from "@/tests/helpers/memory-storage";

const migrateLegacyDataMock = vi.hoisted(() => vi.fn());
const createClientDbMock = vi.hoisted(() => vi.fn());
const createEngineMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/client/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/db")>();
  return { ...actual, migrateLegacyData: migrateLegacyDataMock, createClientDb: createClientDbMock };
});

vi.mock("@/lib/client/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/engine")>();
  return { ...actual, createEngine: createEngineMock };
});

type Mock = ReturnType<typeof vi.fn>;

type Toast = { success: Mock; error: Mock; warning: Mock; info: Mock };

let toast: Toast;
let runtimes: BrowserRuntime[];
let balanceListeners: Array<() => void>;

function makeToast(): Toast {
  return { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
}

function makeDb() {
  return { close: vi.fn() };
}

function makeEngine(initial: Partial<EngineState> = {}) {
  let state: EngineState = { tasks: [], results: [], loading: 0, ...initial };
  const listeners = new Set<() => void>();
  const emit = (patch: Partial<EngineState> = {}) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const subscribeMock = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  const recoverMock = vi.fn(async () => 0);
  const disposeMock = vi.fn();
  const replaceMock = vi.fn((results: ClientResult[]) => emit({ results }));
  const engine = {
    getState: vi.fn(() => state),
    subscribe: subscribeMock,
    recover: recoverMock,
    replaceResults: replaceMock,
    generate: vi.fn(async () => {}),
    cancelTask: vi.fn(),
    resumeTask: vi.fn(async () => {}),
    dismissTask: vi.fn(),
    upscale: vi.fn(async () => {}),
    repaint: vi.fn(async () => {}),
    removeResult: vi.fn(),
    dispose: disposeMock,
  } as unknown as Engine;
  return { engine, emit, listeners, subscribeMock, recoverMock, disposeMock, replaceMock, getState: () => state };
}

function result(id: string): ClientResult {
  return {
    id,
    imageId: "image-" + id,
    mime: "image/png",
    prompt: "p",
    model: "gpt-image-2",
    size: "1:1",
    createdAt: 1,
    blob: new Blob(["img"]),
  } as unknown as ClientResult;
}

function fetchStub() {
  return vi.fn(async (...args: unknown[]) => {
    void args;
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
}

type Deps = Parameters<typeof createBrowserRuntime>[0];

function createRuntime(overrides: Partial<NonNullable<Deps>> = {}): { runtime: BrowserRuntime; engine: ReturnType<typeof makeEngine>; db: ReturnType<typeof makeDb>; fetchMock: Mock } {
  const engine = makeEngine();
  const db = makeDb();
  const fetchMock = fetchStub();
  const runtime = createBrowserRuntime({
    storage: createStorage(memoryStorage()),
    database: db as unknown as ClientDb,
    engine: engine.engine,
    fetch: fetchMock as unknown as typeof fetch,
      toast: toast as unknown as NonNullable<Deps>["toast"],
    ...overrides,
  });
  runtimes.push(runtime);
  return { runtime, engine, db, fetchMock };
}

function listenBalance(): Mock {
  const listener = vi.fn();
  window.addEventListener(BALANCE_REFRESH_EVENT, listener);
  balanceListeners.push(() => window.removeEventListener(BALANCE_REFRESH_EVENT, listener));
  return listener;
}

beforeEach(() => {
  resetBrowserRuntimeForTests();
  resetStoresForTests();
  vi.clearAllMocks();
  toast = makeToast();
  runtimes = [];
  balanceListeners = [];
  migrateLegacyDataMock.mockReset();
  migrateLegacyDataMock.mockResolvedValue({ migrated: 0, skipped: 0, remaining: 0 });
  createClientDbMock.mockReset();
  createClientDbMock.mockResolvedValue(makeDb());
  createEngineMock.mockReset();
});

afterEach(() => {
  for (const runtime of runtimes) runtime.dispose();
  runtimes = [];
  resetBrowserRuntimeForTests();
  for (const remove of balanceListeners) remove();
  balanceListeners = [];
  resetStoresForTests();
});

describe("browser runtime", () => {
  it("[RUNTIME-01] hydrates stores, bridges engine state and awaits recovery before ready", async () => {
    const engine = makeEngine({
      tasks: [],
      results: [result("r1")],
      loading: 2,
      error: "上一批失败",
      errorCode: "TASK_FAILED",
    });
    engine.recoverMock.mockResolvedValue(3);
    const db = makeDb();
    const fetchMock = fetchStub();
    const runtime = createBrowserRuntime({
      storage: createStorage(memoryStorage()),
      database: db as unknown as ClientDb,
      engine: engine.engine,
      fetch: fetchMock as unknown as typeof fetch,
      toast: toast as unknown as NonNullable<Deps>["toast"],
      onError: vi.fn(),
    });
    runtimes.push(runtime);

    await runtime.ready;

    expect(useConfigStore.getState().hydrated).toBe(true);
    expect(runtime.db).toBe(db);
    expect(runtime.engine).not.toBeNull();
    expect(runtime.engine).not.toBe(engine.engine);
    expect(useTaskStore.getState()).toMatchObject({
      tasks: engine.getState().tasks,
      results: engine.getState().results,
      loadingCount: 2,
      error: "上一批失败",
      errorCode: "TASK_FAILED",
      resultsRevision: 1,
    });
    expect(engine.subscribeMock).toHaveBeenCalledTimes(1);
    expect(engine.recoverMock).toHaveBeenCalledTimes(1);
    expect(engine.subscribeMock.mock.invocationCallOrder[0]).toBeLessThan(
      engine.recoverMock.mock.invocationCallOrder[0]
    );
    expect(toast.success).toHaveBeenCalledWith("已恢复 3 个生成中的任务");
    expect(createEngineMock).not.toHaveBeenCalled();
    expect(createClientDbMock).not.toHaveBeenCalled();
  });

  it("[RUNTIME-02] bumps resultsRevision only for a new results reference and refreshes balance only on growth", async () => {
    const { runtime, engine } = createRuntime();
    await runtime.ready;
    const listener = listenBalance();
    const baseline = useTaskStore.getState().resultsRevision;

    engine.emit({ loading: 1 });
    expect(useTaskStore.getState().resultsRevision).toBe(baseline);
    expect(listener).not.toHaveBeenCalled();

    const first = [result("r1")];
    engine.emit({ results: first });
    expect(useTaskStore.getState().resultsRevision).toBe(baseline + 1);
    expect(listener).toHaveBeenCalledTimes(1);

    engine.emit({ loading: 0 });
    engine.emit({ results: first });
    expect(useTaskStore.getState().resultsRevision).toBe(baseline + 1);
    expect(listener).toHaveBeenCalledTimes(1);

    engine.emit({ results: [result("r1b")] });
    expect(useTaskStore.getState().resultsRevision).toBe(baseline + 2);
    expect(listener).toHaveBeenCalledTimes(1);

    engine.emit({ results: [result("r1b"), result("r2")] });
    expect(useTaskStore.getState().resultsRevision).toBe(baseline + 3);
    expect(listener).toHaveBeenCalledTimes(2);

    runtime.engine!.replaceResults([result("r2")]);
    expect(useTaskStore.getState().resultsRevision).toBe(baseline + 4);
    runtime.engine!.replaceResults([result("r1"), result("r2")]);
    expect(useTaskStore.getState().resultsRevision).toBe(baseline + 5);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(engine.replaceMock).toHaveBeenCalledTimes(2);
    expect(useTaskStore.getState().results.map((item) => item.id)).toEqual(["r1", "r2"]);
  });

  it("[RUNTIME-03] migration reports progress, pauses with a toast, and retry is single-flight to done", async () => {
    let resolveFirst!: (value: unknown) => void;
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    let resolveSecond!: (value: { migrated: number; skipped: number; remaining: number }) => void;
    const second = new Promise<{ migrated: number; skipped: number; remaining: number }>((resolve) => {
      resolveSecond = resolve;
    });
    migrateLegacyDataMock.mockReturnValueOnce(firstPromise).mockReturnValueOnce(second);

    const { runtime } = createRuntime();
    await runtime.ready;
    expect(runtime.migration.getState()).toMatchObject({ status: "running", done: 0, total: 0 });

    const states: string[] = [];
    runtime.migration.subscribe((state) => states.push(state.status));
    const onProgress = migrateLegacyDataMock.mock.calls[0][0] as (p: { done: number; total: number }) => void;
    onProgress({ done: 1, total: 3 });
    expect(runtime.migration.getState()).toEqual({ status: "running", done: 1, total: 3 });

    void runtime.migration.retry();
    expect(migrateLegacyDataMock).toHaveBeenCalledTimes(1);

    resolveFirst({ migrated: 1, skipped: 0, remaining: 2 });
    await vi.waitFor(() => expect(runtime.migration.getState().status).toBe("paused"));
    expect(runtime.migration.getState()).toEqual({ status: "paused", done: 1, total: 3 });
    expect(toast.error).toHaveBeenCalledWith("存储空间不足，旧历史迁移暂停（1/3）");

    const retryA = runtime.migration.retry();
    const retryB = runtime.migration.retry();
    expect(migrateLegacyDataMock).toHaveBeenCalledTimes(2);
    expect(retryA).toBe(retryB);

    resolveSecond({ migrated: 2, skipped: 0, remaining: 0 });
    await retryA;
    await vi.waitFor(() => expect(runtime.migration.getState().status).toBe("done"));
    expect(runtime.migration.getState()).toEqual({ status: "done", done: 1, total: 3 });
    expect(states).toContain("paused");
    expect(states[states.length - 1]).toBe("done");

    await runtime.migration.retry();
    expect(migrateLegacyDataMock).toHaveBeenCalledTimes(2);
  });

  it("[RUNTIME-04] reports migration failures, pauses, and retry can still finish", async () => {
    const failure = new Error("quota exceeded");
    migrateLegacyDataMock
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ migrated: 0, skipped: 0, remaining: 0 });
    const onError = vi.fn();
    const { runtime } = createRuntime({ onError });

    await runtime.ready;
    await vi.waitFor(() => expect(runtime.migration.getState().status).toBe("paused"));
    expect(onError).toHaveBeenCalledWith(failure, "migration");
    expect(toast.error).toHaveBeenCalledWith("存储空间不足，旧历史迁移暂停（0/0）");

    await runtime.migration.retry();
    await vi.waitFor(() => expect(runtime.migration.getState().status).toBe("done"));
    expect(migrateLegacyDataMock).toHaveBeenCalledTimes(2);
  });

  it("[RUNTIME-05] getBrowserRuntime shares one runtime and reset disposes it before a fresh instance", async () => {
    const engine = makeEngine();
    const db = makeDb();
    createEngineMock.mockReturnValue(engine.engine);
    createClientDbMock.mockResolvedValue(db);

    const first = getBrowserRuntime();
    const again = getBrowserRuntime();
    expect(first).toBe(again);
    await first.ready;
    expect(createEngineMock).toHaveBeenCalledTimes(1);
    expect(createClientDbMock).toHaveBeenCalledTimes(1);
    expect(engine.subscribeMock).toHaveBeenCalledTimes(1);
    expect(engine.recoverMock).toHaveBeenCalledTimes(1);
    expect(first.engine).not.toBeNull();
    expect(first.db).toBe(db);

    resetBrowserRuntimeForTests();
    expect(engine.disposeMock).toHaveBeenCalledTimes(1);

    const second = getBrowserRuntime();
    expect(second).not.toBe(first);
    await second.ready;
    expect(createEngineMock).toHaveBeenCalledTimes(2);
    expect(createClientDbMock).toHaveBeenCalledTimes(2);
    expect(engine.recoverMock).toHaveBeenCalledTimes(2);
  });

  it("[RUNTIME-06] dispose unsubscribes, disposes the engine, closes only an owned db and is idempotent", async () => {
    const storage = createStorage(memoryStorage());
    const storageDispose = vi.spyOn(storage, "dispose");
    const engine = makeEngine();
    const db = makeDb();
    const fetchMock = fetchStub();
    const runtime = createBrowserRuntime({
      storage,
      database: db as unknown as ClientDb,
      engine: engine.engine,
      fetch: fetchMock as unknown as typeof fetch,
      toast: toast as unknown as NonNullable<Deps>["toast"],
    });
    runtimes.push(runtime);
    await runtime.ready;
    expect(engine.listeners.size).toBe(1);

    runtime.dispose();
    runtime.dispose();
    expect(engine.listeners.size).toBe(0);
    expect(engine.disposeMock).toHaveBeenCalledTimes(1);
    expect(db.close).not.toHaveBeenCalled();
    expect(storageDispose).toHaveBeenCalledTimes(1);

    const before = useTaskStore.getState().loadingCount;
    engine.emit({ loading: 99 });
    expect(useTaskStore.getState().loadingCount).toBe(before);

    const ownedDb = makeDb();
    createClientDbMock.mockResolvedValue(ownedDb);
    const ownedEngine = makeEngine();
    const owned = createBrowserRuntime({
      storage: createStorage(memoryStorage()),
      engine: ownedEngine.engine,
      fetch: fetchMock as unknown as typeof fetch,
      toast: toast as unknown as NonNullable<Deps>["toast"],
    });
    runtimes.push(owned);
    await owned.ready;
    owned.dispose();
    expect(ownedDb.close).toHaveBeenCalledTimes(1);
  });

  it("[RUNTIME-07] warns through the injected toast when the database falls back to memory", async () => {
    createClientDbMock.mockImplementation(async (args: { onFallback?: (reason: string) => void }) => {
      args.onFallback?.("IDB blocked");
      return makeDb();
    });
    const { runtime } = createRuntime({ database: undefined });
    await runtime.ready;
    expect(toast.warning).toHaveBeenCalledWith("IndexedDB 不可用，历史与恢复只在本次会话有效", {
      description: "IDB blocked",
    });
    expect(runtime.db).not.toBeNull();
  });

  it("[RUNTIME-08] wires config changes to catalog refresh and runtime.refreshCatalog", async () => {
    const storage = createStorage(memoryStorage());
    storage.writeProfiles([
      { id: "p1", name: "P1", baseUrl: "https://relay.example/v1", apiKey: "sk-1", proxyUrl: "" },
    ]);
    storage.writeActiveId("p1");
    const engine = makeEngine();
    const fetchMock = fetchStub();
    const runtime = createBrowserRuntime({
      storage,
      database: makeDb() as unknown as ClientDb,
      engine: engine.engine,
      fetch: fetchMock as unknown as typeof fetch,
      toast: toast as unknown as NonNullable<Deps>["toast"],
    });
    runtimes.push(runtime);
    await runtime.ready;
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/models");

    const before = fetchMock.mock.calls.length;
    useConfigStore.setState({ activeId: "p2" });
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));

    const afterConfig = fetchMock.mock.calls.length;
    await runtime.refreshCatalog();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(afterConfig);
  });

  it("[RUNTIME-09] reports initialization errors and rejects ready", async () => {
    const failure = new Error("recover failed");
    const engine = makeEngine();
    engine.recoverMock.mockRejectedValueOnce(failure);
    const onError = vi.fn();
    const { runtime } = createRuntime({ engine: engine.engine, onError });

    await expect(runtime.ready).rejects.toBe(failure);
    expect(onError).toHaveBeenCalledWith(failure, "init");
  });

  it("[RUNTIME-10] forwards engine toasts and avoids duplicating the built-in recovery toast", async () => {
    const builtIn = makeEngine();
    builtIn.recoverMock.mockResolvedValue(2);
    createEngineMock.mockReturnValue(builtIn.engine);
    const runtime = createBrowserRuntime({
      storage: createStorage(memoryStorage()),
      database: makeDb() as unknown as ClientDb,
      fetch: fetchStub() as unknown as typeof fetch,
      toast: toast as unknown as NonNullable<Deps>["toast"],
    });
    runtimes.push(runtime);
    await runtime.ready;

    expect(createEngineMock).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();

    const engineDeps = createEngineMock.mock.calls[0][0] as {
      toast: (opts: {
        title?: string;
        description?: string;
        variant?: "success" | "error" | "info" | "warning";
      }) => void;
    };
    engineDeps.toast({ title: "历史写入失败", description: "quota", variant: "error" });
    engineDeps.toast({ title: "局部重绘完成" });
    engineDeps.toast({ title: "相同任务进行中", description: "12 秒前", variant: "warning" });
    engineDeps.toast({ title: "补充信息", variant: "info" });
    expect(toast.error).toHaveBeenCalledWith("历史写入失败", { description: "quota" });
    expect(toast.success).toHaveBeenCalledWith("局部重绘完成");
    expect(toast.warning).toHaveBeenCalledWith("相同任务进行中", { description: "12 秒前" });
    expect(toast.info).toHaveBeenCalledWith("补充信息");
  });

  it("[RUNTIME-11] recovers tasks imported by a delayed migration after initial recovery settles", async () => {
    let notifyImported: ((count: number) => void) | undefined;
    let finishMigration!: (value: { migrated: number; skipped: number; remaining: number }) => void;
    const migration = new Promise<{ migrated: number; skipped: number; remaining: number }>((resolve) => {
      finishMigration = resolve;
    });
    migrateLegacyDataMock.mockImplementationOnce(
      (
        _progress: (p: { done: number; total: number }) => void,
        options?: { onInFlightImported?: (count: number) => void }
      ) => {
        notifyImported = options?.onInFlightImported;
        return migration;
      }
    );
    let finishInitial!: (value: number) => void;
    const initial = new Promise<number>((resolve) => {
      finishInitial = resolve;
    });
    const engine = makeEngine();
    engine.recoverMock.mockReturnValueOnce(initial).mockResolvedValueOnce(0);
    const runtime = createBrowserRuntime({
      storage: createStorage(memoryStorage()),
      database: makeDb() as unknown as ClientDb,
      engine: engine.engine,
      fetch: fetchStub() as unknown as typeof fetch,
      toast: toast as unknown as NonNullable<Deps>["toast"],
    });
    runtimes.push(runtime);

    await vi.waitFor(() => expect(engine.recoverMock).toHaveBeenCalledTimes(1));
    expect(notifyImported).toBeTypeOf("function");
    notifyImported?.(1);
    finishMigration({ migrated: 0, skipped: 0, remaining: 0 });
    await vi.waitFor(() => expect(runtime.migration.getState().status).toBe("done"));
    expect(engine.recoverMock).toHaveBeenCalledTimes(1);

    finishInitial(0);
    await runtime.ready;
    await vi.waitFor(() => expect(engine.recoverMock).toHaveBeenCalledTimes(2));
  });
});
