"use client";

import { toast as sonnerToast } from "sonner";
import { BALANCE_REFRESH_EVENT } from "@/components/app/BalanceChip";
import { createCatalogController, type CatalogController } from "@/lib/client/catalog";
import { createClientDb, migrateLegacyData, type ClientDb } from "@/lib/client/db";
import { createEngine, type Engine, type EngineDeps } from "@/lib/client/engine";
import { hydrateStores, useConfigStore, useTaskStore } from "@/lib/client/state";
import { createStorage, type ClientStorage } from "@/lib/client/storage";

export type MigrationState = {
  status: "idle" | "running" | "paused" | "done";
  done: number;
  total: number;
};

export type BrowserRuntime = {
  storage: ClientStorage;
  fetch: typeof fetch;
  db: ClientDb | null;
  engine: Engine | null;
  ready: Promise<void>;
  refreshCatalog(): Promise<void>;
  migration: {
    getState(): MigrationState;
    subscribe(fn: (s: MigrationState) => void): () => void;
    retry(): Promise<void>;
  };
  dispose(): void;
};

export type BrowserRuntimeDeps = {
  storage?: ClientStorage;
  indexedDB?: IDBFactory;
  fetch?: typeof fetch;
  now?: () => number;
  locks?: LockManager;
  random?: () => number;
  database?: ClientDb;
  engine?: Engine;
  toast?: Pick<typeof import("sonner").toast, "success" | "error" | "warning" | "info">;
  onError?: (err: unknown, context: string) => void;
};

const IDLE_MIGRATION: MigrationState = { status: "idle", done: 0, total: 0 };

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function dispatchBalanceRefresh(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(BALANCE_REFRESH_EVENT));
}

type RuntimeToast = Pick<typeof import("sonner").toast, "success" | "error" | "warning" | "info">;

function adaptEngineToast(toastApi: RuntimeToast): NonNullable<EngineDeps["toast"]> {
  return (opts) => {
    const message = opts.title ?? "";
    const description = opts.description;
    const emit = (fn: RuntimeToast["success"]): void => {
      if (description !== undefined) fn(message, { description });
      else fn(message);
    };
    if (opts.variant === "error") emit(toastApi.error);
    else if (opts.variant === "warning") emit(toastApi.warning);
    else if (opts.variant === "info") emit(toastApi.info);
    else emit(toastApi.success);
  };
}

export function createBrowserRuntime(deps: BrowserRuntimeDeps = {}): BrowserRuntime {
  const toastApi: RuntimeToast = deps.toast ?? sonnerToast;
  const ownsEngine = !deps.engine;
  const storage =
    deps.storage ??
    createStorage(typeof window === "undefined" ? (undefined as unknown as Storage) : window.localStorage);
  const fetchImpl: typeof fetch =
    deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const locks = deps.locks ?? (typeof navigator !== "undefined" ? navigator.locks : undefined);

  const reportError = (err: unknown, context: string): void => {
    try {
      deps.onError?.(err, context);
    } catch {
      /* 报告器自身抛错不能破坏运行时。 */
    }
  };

  let disposed = false;
  let db: ClientDb | null = null;
  let engineImpl: Engine | null = null;
  let initialRecovery: Promise<number> | null = null;
  let migrationImportedInFlight = false;
  let catalogController: CatalogController | null = null;
  let unsubscribeEngine: (() => void) | null = null;
  let unsubscribeConfig: (() => void) | null = null;
  let balanceSuppressed = false;

  let migrationState: MigrationState = { ...IDLE_MIGRATION };
  let migrationFlight: Promise<void> | null = null;
  const migrationListeners = new Set<(state: MigrationState) => void>();

  function setMigrationState(next: MigrationState): void {
    if (disposed) return;
    migrationState = next;
    for (const listener of Array.from(migrationListeners)) {
      try {
        listener(next);
      } catch {
        /* 一个订阅者抛错不影响迁移。 */
      }
    }
  }

  function migrationPausedToast(): void {
    toastApi.error(
      `存储空间不足，旧历史迁移暂停（${migrationState.done}/${migrationState.total}）`
    );
  }

  function recoverAfterMigration(): void {
    const initial = initialRecovery;
    void (async () => {
      if (initial) {
        try {
          await initial;
        } catch {
          return;
        }
      }
      if (disposed || !engineImpl) return;
      try {
        await engineImpl.recover();
      } catch (error) {
        reportError(error, "recover");
      }
    })();
  }

  function startMigration(): Promise<void> {
    if (migrationFlight) return migrationFlight;
    setMigrationState({ status: "running", done: migrationState.done, total: migrationState.total });
    const run = (async () => {
      try {
        const result = await migrateLegacyData(
          (progress) => {
            setMigrationState({ status: "running", done: progress.done, total: progress.total });
          },
          {
            onInFlightImported: () => {
              migrationImportedInFlight = true;
            },
          }
        );
        if (result.remaining > 0) {
          setMigrationState({
            status: "paused",
            done: migrationState.done,
            total: migrationState.total,
          });
          migrationPausedToast();
        } else {
          setMigrationState({ status: "done", done: migrationState.done, total: migrationState.total });
          if (migrationImportedInFlight) {
            migrationImportedInFlight = false;
            recoverAfterMigration();
          }
        }
      } catch (error) {
        reportError(error, "migration");
        setMigrationState({ status: "paused", done: migrationState.done, total: migrationState.total });
        migrationPausedToast();
      } finally {
        migrationFlight = null;
      }
    })();
    migrationFlight = run;
    return run;
  }

  function retryMigration(): Promise<void> {
    if (migrationFlight) return migrationFlight;
    if (migrationState.status !== "paused") return Promise.resolve();
    return startMigration();
  }

  function syncEngineToTaskStore(): void {
    if (disposed || !engineImpl) return;
    const next = engineImpl.getState();
    const previous = useTaskStore.getState();
    const resultsChanged = next.results !== previous.results;
    useTaskStore.setState({
      tasks: next.tasks,
      results: next.results,
      loadingCount: next.loading,
      error: next.error,
      errorCode: next.errorCode,
      ...(resultsChanged ? { resultsRevision: previous.resultsRevision + 1 } : {}),
    });
    if (
      resultsChanged &&
      next.results.length > previous.results.length &&
      !balanceSuppressed
    ) {
      dispatchBalanceRefresh();
    }
  }

  async function refreshCatalog(): Promise<void> {
    if (disposed || !catalogController) return;
    const config = useConfigStore.getState();
    try {
      await catalogController.refresh(config.profiles, config.activeId);
    } catch (error) {
      reportError(error, "catalog");
    }
  }

  async function initialize(): Promise<void> {
    try {
      await hydrateStores(storage, { onError: (error) => reportError(error, "hydrate") });

      db =
        deps.database ??
        (await createClientDb({
          indexedDB:
            deps.indexedDB ?? (typeof indexedDB === "undefined" ? undefined : indexedDB),
          now,
          onFallback: (reason) => {
            toastApi.warning("IndexedDB 不可用，历史与恢复只在本次会话有效", {
              description: reason,
            });
          },
        }));
      runtime.db = db;

      const sourceEngine =
        deps.engine ??
        createEngine({
          fetch: fetchImpl,
          db,
          storage,
          now,
          sleep: defaultSleep,
          locks,
          random,
          reportError: (error, context) => reportError(error, context),
          toast: adaptEngineToast(toastApi),
        });
      engineImpl = sourceEngine;
      unsubscribeEngine = sourceEngine.subscribe(syncEngineToTaskStore);
      syncEngineToTaskStore();

      runtime.engine = {
        ...sourceEngine,
        replaceResults(results) {
          balanceSuppressed = true;
          try {
            sourceEngine.replaceResults(results);
          } finally {
            balanceSuppressed = false;
          }
        },
      };

      catalogController = createCatalogController({
        fetch: fetchImpl,
        onState: (state) => {
          if (disposed) return;
          const config = useConfigStore.getState();
          config.setCatalog(state.catalog, state.nodeStatus);
          config.setCatalogLoading(state.loading, state.hasError);
        },
      });
      unsubscribeConfig = useConfigStore.subscribe(
        (state) => ({
          hydrated: state.hydrated,
          profiles: state.profiles,
          activeId: state.activeId,
        }),
        () => {
          void refreshCatalog();
        },
        {
          equalityFn: (a, b) =>
            a.hydrated === b.hydrated &&
            a.profiles === b.profiles &&
            a.activeId === b.activeId,
        }
      );
      void refreshCatalog();

      initialRecovery = sourceEngine.recover();
      void startMigration();
      const recovered = await initialRecovery;
      if (recovered > 0 && !ownsEngine) {
        toastApi.success(`已恢复 ${recovered} 个生成中的任务`);
      }
    } catch (error) {
      reportError(error, "init");
      throw error;
    }
  }

  const runtime: BrowserRuntime = {
    storage,
    fetch: fetchImpl,
    db: null,
    engine: null,
    ready: Promise.resolve(),
    refreshCatalog,
    migration: {
      getState: () => migrationState,
      subscribe(fn) {
        migrationListeners.add(fn);
        return () => {
          migrationListeners.delete(fn);
        };
      },
      retry: retryMigration,
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        unsubscribeEngine?.();
      } catch {
        /* ignore */
      }
      unsubscribeEngine = null;
      try {
        unsubscribeConfig?.();
      } catch {
        /* ignore */
      }
      unsubscribeConfig = null;
      try {
        catalogController?.dispose();
      } catch {
        /* ignore */
      }
      catalogController = null;
      try {
        engineImpl?.dispose();
      } catch {
        /* ignore */
      }
      engineImpl = null;
      try {
        if (runtime.db && runtime.db !== deps.database) runtime.db.close();
      } catch {
        /* ignore */
      }
      try {
        storage.dispose?.();
      } catch {
        /* ignore */
      }
      migrationListeners.clear();
    },
  };

  runtime.ready = initialize();
  void runtime.ready.catch(() => {
    /* 错误由 EngineProvider 通过 ready 的拒绝呈现；此处只防止未处理拒绝。 */
  });
  return runtime;
}

let singleton: BrowserRuntime | null = null;

export function getBrowserRuntime(): BrowserRuntime {
  if (!singleton) singleton = createBrowserRuntime();
  return singleton;
}

export function resetBrowserRuntimeForTests(): void {
  const current = singleton;
  singleton = null;
  try {
    current?.dispose();
  } catch {
    /* ignore */
  }
}
