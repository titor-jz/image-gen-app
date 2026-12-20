"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { getBrowserRuntime, type BrowserRuntime, type MigrationState } from "@/lib/client/runtime";
import { isCapacitor } from "@/lib/capacitor-env";

type RuntimeContextValue = {
  runtime: BrowserRuntime | null;
  ready: boolean;
  initError: string | null;
};

const EMPTY_RUNTIME_VALUE: RuntimeContextValue = { runtime: null, ready: false, initError: null };
const RuntimeContext = createContext<RuntimeContextValue>(EMPTY_RUNTIME_VALUE);

const IDLE_MIGRATION: MigrationState = { status: "idle", done: 0, total: 0 };
const noopSubscribe = () => () => {};
const getIdleMigration = (): MigrationState => IDLE_MIGRATION;

export function EngineProvider({
  children,
  runtime,
}: {
  children: ReactNode;
  runtime?: BrowserRuntime;
}): ReactElement {
  const [value, setValue] = useState<RuntimeContextValue>(() => ({
    runtime: runtime ?? null,
    ready: false,
    initError: null,
  }));

  useEffect(() => {
    const active = runtime ?? getBrowserRuntime();
    let cancelled = false;
    setValue((previous) =>
      previous.runtime === active ? previous : { runtime: active, ready: false, initError: null }
    );
    active.ready.then(
      () => {
        if (!cancelled) setValue({ runtime: active, ready: true, initError: null });
      },
      (error: unknown) => {
        if (!cancelled) {
          setValue({ runtime: active, ready: false, initError: String(error) });
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [runtime]);

  const contextValue = useMemo(() => value, [value]);

  return <RuntimeContext.Provider value={contextValue}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): RuntimeContextValue {
  return useContext(RuntimeContext);
}

export function useMigrationState(): MigrationState {
  const { runtime } = useRuntime();
  return useSyncExternalStore(
    runtime ? runtime.migration.subscribe : noopSubscribe,
    runtime ? runtime.migration.getState : getIdleMigration,
    runtime ? runtime.migration.getState : getIdleMigration
  );
}

const getServerCapacitor = (): boolean => false;

export function useIsCapacitor(): boolean {
  return useSyncExternalStore(noopSubscribe, isCapacitor, getServerCapacitor);
}
