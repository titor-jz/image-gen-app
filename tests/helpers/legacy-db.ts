/** Low-level fixture helpers for the v4 (pre-redesign) IndexedDB shape. */

export const LEGACY_DB_NAME = "image-gen-db";
export const LEGACY_DB_VERSION = 4;

export interface LegacyHistorySeed {
  id: string;
  params: Record<string, unknown>;
  results: Array<Record<string, unknown>>;
  createdAt: number;
  mode?: "standard" | "banana";
}

export interface LegacyInFlightSeed {
  id: string;
  promptHash: string;
  promptPreview: string;
  status: string;
  taskId?: string;
  startedAt: number;
  updatedAt: number;
  tasks?: Array<Record<string, unknown>>;
}

export interface LegacyPromptCacheSeed {
  hash: string;
  results: unknown[];
  createdAt: number;
  expiresAt: number;
}

export interface LegacySeed {
  history?: LegacyHistorySeed[];
  inFlight?: LegacyInFlightSeed[];
  promptCache?: LegacyPromptCacheSeed[];
}

export interface LegacyState {
  version: number;
  history: LegacyHistorySeed[];
  inFlight: LegacyInFlightSeed[];
  promptCache: LegacyPromptCacheSeed[];
}

function requestAsPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("legacy transaction aborted"));
  });
}

function createLegacyStores(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains("history")) {
    const history = db.createObjectStore("history", { keyPath: "id" });
    history.createIndex("createdAt", "createdAt");
    history.createIndex("byModeCreated", ["mode", "createdAt"]);
  }
  if (!db.objectStoreNames.contains("prompt_cache")) {
    db.createObjectStore("prompt_cache", { keyPath: "hash" });
  }
  if (!db.objectStoreNames.contains("in_flight")) {
    const inFlight = db.createObjectStore("in_flight", { keyPath: "id" });
    inFlight.createIndex("promptHash", "promptHash");
    inFlight.createIndex("status", "status");
  }
}

/** Create (or reopen) the v4 database, then write the supplied fixtures. */
export async function createLegacyDb(factory: IDBFactory, seed: LegacySeed = {}): Promise<void> {
  const request = factory.open(LEGACY_DB_NAME, LEGACY_DB_VERSION);
  request.onupgradeneeded = () => createLegacyStores(request.result);
  const db = await requestAsPromise(request);
  try {
    const tx = db.transaction(["history", "in_flight", "prompt_cache"], "readwrite");
    const history = tx.objectStore("history");
    for (const record of seed.history ?? []) history.put(record);
    const inFlight = tx.objectStore("in_flight");
    for (const record of seed.inFlight ?? []) inFlight.put(record);
    const promptCache = tx.objectStore("prompt_cache");
    for (const record of seed.promptCache ?? []) promptCache.put(record);
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

/** Seed more records into an existing v4 database (creates it when absent). */
export async function seedLegacyDb(factory: IDBFactory, seed: LegacySeed): Promise<void> {
  await createLegacyDb(factory, seed);
}

export async function readLegacyState(factory: IDBFactory): Promise<LegacyState> {
  const request = factory.open(LEGACY_DB_NAME);
  let upgraded = false;
  request.onupgradeneeded = () => {
    upgraded = true;
    request.transaction?.abort();
  };
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    if (upgraded) return null;
    throw error;
  });
  if (!db) {
    return { version: 0, history: [], inFlight: [], promptCache: [] };
  }
  try {
    const tx = db.transaction(["history", "in_flight", "prompt_cache"], "readonly");
    const history = await requestAsPromise(tx.objectStore("history").getAll() as IDBRequest<LegacyHistorySeed[]>);
    const inFlight = await requestAsPromise(tx.objectStore("in_flight").getAll() as IDBRequest<LegacyInFlightSeed[]>);
    const promptCache = await requestAsPromise(
      tx.objectStore("prompt_cache").getAll() as IDBRequest<LegacyPromptCacheSeed[]>
    );
    return { version: db.version, history, inFlight, promptCache };
  } finally {
    db.close();
  }
}

export async function hasLegacyDb(factory: IDBFactory): Promise<boolean> {
  const databases = await factory.databases();
  return databases.some((info) => info.name === LEGACY_DB_NAME);
}

export function deleteDatabase(factory: IDBFactory, name: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error(`deleteDatabase blocked: ${name}`));
  });
}

export function deleteLegacyDb(factory: IDBFactory): Promise<void> {
  return deleteDatabase(factory, LEGACY_DB_NAME);
}
