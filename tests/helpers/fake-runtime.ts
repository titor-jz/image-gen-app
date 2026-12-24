import { vi } from "vitest";
import type { ClientDb } from "@/lib/client/db";
import type { Engine, EngineState } from "@/lib/client/engine";
import type { BrowserRuntime, MigrationState } from "@/lib/client/runtime";
import { createStorage, type ClientStorage } from "@/lib/client/storage";
import { memoryStorage } from "./memory-storage";

type Mock = ReturnType<typeof vi.fn>;

export type FakeEngineStub = {
  subscribe: Mock;
  getState: Mock;
  recover: Mock;
  replaceResults: Mock;
  generate: Mock;
  cancelTask: Mock;
  resumeTask: Mock;
  dismissTask: Mock;
  upscale: Mock;
  repaint: Mock;
  removeResult: Mock;
  dispose: Mock;
};

export type FakeDbStub = Record<keyof ClientDb, Mock>;

export type FakeMigrationStub = {
  getState: Mock;
  subscribe: Mock;
  retry: Mock;
  set(next: MigrationState): void;
};

export type FakeRuntime = BrowserRuntime & {
  engineStub: FakeEngineStub;
  dbStub: FakeDbStub;
  fetchMock: Mock;
  migrationStub: FakeMigrationStub;
  refreshCatalog: Mock;
  dispose: Mock;
  engineState: EngineState;
  setEngineState(patch: Partial<EngineState>): void;
};

function makeEngineStub(): { engineStub: FakeEngineStub; engineState: EngineState; setEngineState: (patch: Partial<EngineState>) => void } {
  const engineState: EngineState = { tasks: [], results: [], loading: 0 };
  const engineStub: FakeEngineStub = {
    subscribe: vi.fn(() => () => {}),
    getState: vi.fn(() => engineState),
    recover: vi.fn(async () => 0),
    replaceResults: vi.fn(),
    generate: vi.fn(async () => {}),
    cancelTask: vi.fn(),
    resumeTask: vi.fn(async () => {}),
    dismissTask: vi.fn(),
    upscale: vi.fn(async () => {}),
    repaint: vi.fn(async () => {}),
    removeResult: vi.fn(),
    dispose: vi.fn(),
  };
  return {
    engineStub,
    get engineState() {
      return engineState;
    },
    setEngineState(patch: Partial<EngineState>) {
      Object.assign(engineState, patch);
    },
  };
}

function makeDbStub(): FakeDbStub {
  return {
    addHistoryBatch: vi.fn(async () => {}),
    listHistoryPage: vi.fn(async () => ({ items: [], total: 0 })),
    getHistoryRecord: vi.fn(async () => null),
    getImageBlob: vi.fn(async () => null),
    getThumbBlob: vi.fn(async () => null),
    deleteHistory: vi.fn(async () => {}),
    clearHistory: vi.fn(async () => {}),
    claimInFlight: vi.fn(async () => ({ claimed: false })),
    renewLease: vi.fn(async () => false),
    updateInFlight: vi.fn(async () => false),
    releaseInFlight: vi.fn(async () => {}),
    listActiveInFlight: vi.fn(async () => []),
    markStaleAbandoned: vi.fn(async () => 0),
    close: vi.fn(),
    isMemoryFallback: vi.fn(() => false),
  } as unknown as FakeDbStub;
}

function makeMigrationStub(): FakeMigrationStub {
  let state: MigrationState = { status: "idle", done: 0, total: 0 };
  const listeners = new Set<(next: MigrationState) => void>();
  const getState = vi.fn(() => state);
  const subscribe = vi.fn((fn: (next: MigrationState) => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  });
  const retry = vi.fn(async () => {});
  return {
    getState,
    subscribe,
    retry,
    set(next: MigrationState) {
      state = next;
      for (const listener of Array.from(listeners)) listener(state);
    },
  };
}

/**
 * UI-test double for BrowserRuntime. Only for UI tests: it never touches IndexedDB or the network.
 */
export function createFakeRuntime(overrides: Partial<BrowserRuntime> = {}): FakeRuntime {
  const engine = makeEngineStub();
  const dbStub = makeDbStub();
  const migrationStub = makeMigrationStub();
  const fetchMock = vi.fn();
  const storage: ClientStorage = overrides.storage ?? createStorage(memoryStorage());

  return {
    storage,
    fetch: fetchMock as unknown as typeof fetch,
    db: dbStub as unknown as ClientDb,
    engine: engine.engineStub as unknown as Engine,
    ready: Promise.resolve(),
    refreshCatalog: vi.fn(async () => {}),
    migration: migrationStub,
    dispose: vi.fn(),
    ...overrides,
    fetchMock,
    engineStub: engine.engineStub,
    dbStub,
    migrationStub,
    engineState: engine.engineState,
    setEngineState: engine.setEngineState,
  } as unknown as FakeRuntime;
}