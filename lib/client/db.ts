import { wrap, type DBSchema, type IDBPDatabase, type IDBPTransaction } from "idb";
import { ApiError } from "@/lib/core/errors";
import type { GenerateMode, GenerateParams, GenerateResult, OutputFormat } from "@/lib/types";

// v5 uses its own database so the v4 database stays intact for rollback.
export const DB_NAME = "image-gen-db-v5";
export const LEGACY_DB_NAME = "image-gen-db";
export const LEGACY_DB_VERSION = 4;
export const MAX_HISTORY_RECORDS = 100;
export const MAX_BANANA_HISTORY_RECORDS = 20;
export const LEASE_MS = 90_000;
export const MAX_LEGACY_INFLIGHT_AGE_MS = 5 * 60_000;

const DB_VERSION = 1;
const HISTORY = "history";
const IMAGES = "images";
const THUMBS = "thumbs";
const IN_FLIGHT = "in_flight";
const META = "meta";
const MIGRATION_META_KEY = "legacyMigration";
const SCHEMA_VERSION_META_KEY = "schemaVersion";

/** Parameters stored with a v5 history record (the zero-based engine adds extra fields). */
export type HistoryParams = GenerateParams & {
  mode?: GenerateMode;
  outputFormat?: OutputFormat;
  compareMode?: boolean;
  refQuality?: string;
  [key: string]: unknown;
};

/** A result without the in-memory/base64 payload; images live in the blobs stores. */
export type ResultMeta = Omit<GenerateResult, "b64_json" | "imageUrl"> & {
  imageId: string;
  thumbId?: string;
  [key: string]: unknown;
};

export interface HistoryRecordV5 {
  id: string;
  params: HistoryParams;
  results: ResultMeta[];
  createdAt: number;
  mode: GenerateMode;
  /** Number of reference images in the input params.images; the bytes themselves are never stored. */
  referenceCount: number;
}

export interface HistoryImageBlob {
  id: string;
  blob: Blob;
  mime: string;
  createdAt: number;
}

export interface InFlightTaskNode {
  id: string;
  name: string;
  baseUrl: string;
  proxyUrl?: string;
}

/** Persisted task snapshot: never include API keys or other credentials. */
export interface InFlightTask {
  id: string;
  batchId: string;
  slot: number;
  prompt: string;
  model: string;
  size: string;
  quality: string;
  compareGroup?: string;
  taskId?: string;
  requestId?: string;
  createdAt?: number;
  node?: InFlightTaskNode | null;
}

export interface InFlightV5 {
  id: string;
  promptHash: string;
  promptPreview: string;
  status: "active" | "abandoned";
  leaseOwner: string | null;
  leaseUntil: number;
  startedAt: number;
  updatedAt: number;
  historyId?: string;
  tasks: InFlightTask[];
}

export interface HistoryPageOptions {
  mode?: GenerateMode;
  offset: number;
  limit: number;
}

export interface ClaimInFlightInput {
  id?: string;
  promptHash: string;
  promptPreview: string;
  owner: string;
  tasks: InFlightTask[];
  historyId?: string;
  now: number;
  leaseMs?: number;
}

export type ClaimInFlightResult =
  | { ok: true; id: string }
  | { ok: false; busy: { startedAt: number; promptPreview: string } };

export interface ClientDb {
  addHistoryBatch(
    record: HistoryRecordV5,
    images: Record<string, { blob: Blob; mime: string; thumb?: Blob }>
  ): Promise<void>;
  listHistoryPage(opts: HistoryPageOptions): Promise<{ items: HistoryRecordV5[]; total: number }>;
  getHistoryRecord(id: string): Promise<HistoryRecordV5 | null>;
  getImageBlob(id: string): Promise<Blob | null>;
  getThumbBlob(id: string): Promise<Blob | null>;
  deleteHistory(id: string): Promise<void>;
  clearHistory(mode?: GenerateMode): Promise<void>;
  claimInFlight(input: ClaimInFlightInput): Promise<ClaimInFlightResult>;
  renewLease(id: string, owner: string, now: number, leaseMs?: number): Promise<boolean>;
  updateInFlight(
    id: string,
    owner: string,
    patchOrFn: Partial<InFlightV5> | ((rec: InFlightV5) => InFlightV5)
  ): Promise<boolean>;
  releaseInFlight(id: string, owner: string, historyId?: string): Promise<void>;
  listActiveInFlight(maxAgeMs?: number, now?: number): Promise<InFlightV5[]>;
  markStaleAbandoned(now: number): Promise<number>;
  close(): void;
  isMemoryFallback(): boolean;
}

export type MakeThumb = (blob: Blob, mime: string) => Blob | undefined | Promise<Blob | undefined>;

export interface ClientDbDeps {
  indexedDB?: IDBFactory;
  memoryFallback?: boolean;
  now?: () => number;
  onFallback?: (reason: string) => void;
  /** Called when another connection blocks this one (or when this tab is terminated). */
  onVersionChange?: (reason?: string) => void;
  onRefreshRequired?: (reason?: string) => void;
  /** Thumbnail generator used by legacy migration (tests inject a tiny deterministic one). */
  makeThumb?: MakeThumb;
  makeThumbnail?: MakeThumb;
}

export interface MigrationResult {
  migrated: number;
  skipped: number;
  remaining: number;
}

export type MigrationProgress = (p: { done: number; total: number }) => void;

export interface MigrateLegacyOptions {
  indexedDB?: IDBFactory;
  now?: number | (() => number);
  onProgress?: MigrationProgress;
  /** Fired after legacy in-flight rows are imported into the v5 store. */
  onInFlightImported?: (count: number) => void;
  makeThumb?: MakeThumb;
  makeThumbnail?: MakeThumb;
  db?: ClientDb;
}

interface ClientDbSchema extends DBSchema {
  history: {
    key: string;
    value: HistoryRecordV5;
    indexes: { createdAt: number; byModeCreated: [GenerateMode, number] };
  };
  images: { key: string; value: HistoryImageBlob };
  thumbs: { key: string; value: HistoryImageBlob };
  in_flight: { key: string; value: InFlightV5; indexes: { promptHash: string } };
  meta: { key: string; value: { key: string; value: unknown } };
}

type WriteStores = readonly [typeof HISTORY, typeof IMAGES, typeof THUMBS];
type WriteTx = IDBPTransaction<ClientDbSchema, WriteStores, "readwrite">;

interface PreparedBatch {
  record: HistoryRecordV5;
  imageBlobs: HistoryImageBlob[];
  thumbBlobs: HistoryImageBlob[];
}

function cloneValue<T>(value: T): T {
  if (typeof structuredClone === "function") return structuredClone(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Blob) return value.slice(0, value.size) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => cloneValue(v)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = cloneValue(v);
  return out as T;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "object" && error && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return String(error);
}

function safeCall(fn: ((reason: string) => void) | undefined, reason: string): void {
  if (!fn) return;
  try {
    fn(reason);
  } catch {
    // A UI callback must never break database open/close.
  }
}

/** Recognise the various quota error shapes (Chrome/Node, Firefox, wrapped causes). */
export function isQuotaError(err: unknown): boolean {
  const stack: unknown[] = [err];
  const seen = new Set<unknown>();
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || (typeof value !== "object" && typeof value !== "function")) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    const rec = value as Record<string, unknown>;
    if (rec.name === "QuotaExceededError") return true;
    const code = rec.code;
    if (code === 22 || code === 1014 || code === "22" || code === "1014") return true;
    if (rec.cause) stack.push(rec.cause);
    if (rec.inner) stack.push(rec.inner);
    if (rec.error) stack.push(rec.error);
    if (Array.isArray(rec.errors)) stack.push(...rec.errors);
  }
  return false;
}

function historyWriteError(error: unknown): ApiError {
  if (error instanceof ApiError && error.code === "HISTORY_WRITE_FAILED") return error;
  const wrapped = new ApiError("HISTORY_WRITE_FAILED", errorText(error));
  // Keep the original error reachable for quota detection by the migration caller.
  try {
    Object.defineProperty(wrapped, "cause", { value: error, configurable: true });
  } catch {
    // Older runtimes may not allow extending the error; the ApiError itself is enough.
  }
  return wrapped;
}

function modeKeyRange(mode: GenerateMode): IDBKeyRange {
  // Arrays compare element by element; a prefix is less than any key with that prefix.
  return IDBKeyRange.bound([mode], [mode, []]);
}

function normalizeMode(mode: unknown): GenerateMode {
  return mode === "banana" ? "banana" : "standard";
}

function sanitizeInFlightTask(task: InFlightTask): InFlightTask {
  const safe: InFlightTask = {
    id: task.id,
    batchId: task.batchId,
    slot: task.slot,
    prompt: task.prompt,
    model: task.model,
    size: task.size,
    quality: task.quality,
  };
  if (task.compareGroup !== undefined) safe.compareGroup = task.compareGroup;
  if (task.taskId !== undefined) safe.taskId = task.taskId;
  if (task.requestId !== undefined) safe.requestId = task.requestId;
  if (task.createdAt !== undefined) safe.createdAt = task.createdAt;
  if (task.node === null) {
    safe.node = null;
  } else if (task.node) {
    const node: InFlightTaskNode = {
      id: task.node.id,
      name: task.node.name,
      baseUrl: task.node.baseUrl,
    };
    if (task.node.proxyUrl !== undefined) node.proxyUrl = task.node.proxyUrl;
    safe.node = node;
  }
  return safe;
}

function sanitizeTasks(tasks: unknown): InFlightTask[] {
  if (!Array.isArray(tasks)) return [];
  return tasks.map((task) => sanitizeInFlightTask(task as InFlightTask));
}

/** Keep only the public in-flight fields so unknown caller data can never persist. */
function updatedInFlight(record: InFlightV5, next: InFlightV5, now: number): InFlightV5 {
  const safe: InFlightV5 = {
    id: record.id,
    promptHash: next.promptHash,
    promptPreview: next.promptPreview,
    status: next.status,
    leaseOwner: record.leaseOwner,
    leaseUntil: next.leaseUntil,
    startedAt: next.startedAt,
    updatedAt: next.updatedAt === record.updatedAt ? now : next.updatedAt,
    tasks: sanitizeTasks(next.tasks),
  };
  if (next.historyId !== undefined) safe.historyId = next.historyId;
  return safe;
}

function hasInlineImageData(value: string): boolean {
  return /^data:image\//i.test(value.trimStart());
}

/** Copy plain JSON-like data, dropping whatever fields still carry inline data:image URLs. */
function stripInlineImageData<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item !== "string" || !hasInlineImageData(item))
      .map((item) => stripInlineImageData(item)) as T;
  }
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto !== Object.prototype && proto !== null) return value;
    const source = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(source)) {
      if (typeof child === "string" && hasInlineImageData(child)) continue;
      copy[key] = stripInlineImageData(child);
    }
    return copy as T;
  }
  return value;
}

function prepareBatch(
  record: HistoryRecordV5,
  images: Record<string, { blob: Blob; mime: string; thumb?: Blob }>
): PreparedBatch {
  const mode = normalizeMode(record.mode);
  const inputParams = (record.params ?? {}) as Record<string, unknown>;
  const inputReferences = Array.isArray(inputParams.images) ? inputParams.images.length : undefined;
  const params = { ...inputParams };
  delete params.images;
  const referenceCount =
    inputReferences ??
    (typeof record.referenceCount === "number" && Number.isFinite(record.referenceCount) && record.referenceCount > 0
      ? Math.floor(record.referenceCount)
      : 0);
  const imageBlobs: HistoryImageBlob[] = [];
  const thumbBlobs: HistoryImageBlob[] = [];
  const normalizedResults: ResultMeta[] = record.results.map((result) => {
    const copy = stripInlineImageData({ ...result }) as Record<string, unknown>;
    // Never persist in-memory payloads: v5 history holds only image ids.
    delete copy.b64_json;
    delete copy.imageUrl;
    const media = images[result.imageId];
    if (media) {
      imageBlobs.push({
        id: result.imageId,
        blob: media.blob,
        mime: media.mime,
        createdAt: record.createdAt,
      });
      if (media.thumb) {
        const thumbId = result.thumbId ?? `${result.imageId}-thumb`;
        copy.thumbId = thumbId;
        thumbBlobs.push({
          id: thumbId,
          blob: media.thumb,
          mime: media.thumb.type || media.mime || result.mime,
          createdAt: record.createdAt,
        });
      }
    }
    return copy as ResultMeta;
  });
  return {
    record: {
      ...record,
      mode,
      params: stripInlineImageData(params) as HistoryParams,
      referenceCount,
      results: normalizedResults,
    },
    imageBlobs,
    thumbBlobs,
  };
}

async function deleteMediaForRecord(tx: WriteTx, record: HistoryRecordV5): Promise<void> {
  const imageStore = tx.objectStore(IMAGES);
  const thumbStore = tx.objectStore(THUMBS);
  for (const result of record.results ?? []) {
    if (result.imageId) await imageStore.delete(result.imageId);
    if (result.thumbId) await thumbStore.delete(result.thumbId);
  }
}

function randomId(): string {
  try {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === "function") return `flight-${c.randomUUID()}`;
  } catch {
    // fall through to the randomness below
  }
  return `flight-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// A cached promise is scoped to its IDBFactory so separate tests never share data.
const clientPromises = new WeakMap<object, Promise<ClientDb>>();
const NO_FACTORY_KEY = {};

export function createClientDb(deps: ClientDbDeps = {}): Promise<ClientDb> {
  const globalFactory = typeof indexedDB !== "undefined" ? indexedDB : undefined;
  const factory = deps.indexedDB ?? globalFactory;
  const key: object = factory ?? NO_FACTORY_KEY;
  const cached = clientPromises.get(key);
  if (cached) return cached;

  let promise!: Promise<ClientDb>;
  const dispose = (): void => {
    if (clientPromises.get(key) === promise) clientPromises.delete(key);
  };
  const nowFn = deps.now ?? (() => Date.now());

  if (deps.memoryFallback === true) {
    promise = Promise.resolve(new MemoryClientDb(deps, nowFn, dispose));
  } else if (!factory) {
    if (deps.memoryFallback === false) return Promise.reject(new Error("IndexedDB is not available"));
    safeCall(deps.onFallback, "IndexedDB 不可用");
    promise = Promise.resolve(new MemoryClientDb(deps, nowFn, dispose));
  } else {
    const openPromise = openIdbClient(factory, deps, nowFn, dispose);
    promise = openPromise.catch((error: unknown) => {
      if (deps.memoryFallback === false) {
        dispose();
        throw error;
      }
      safeCall(deps.onFallback, errorText(error));
      return new MemoryClientDb(deps, nowFn, dispose);
    });
  }
  clientPromises.set(key, promise);
  return promise;
}

async function openIdbClient(
  factory: IDBFactory,
  deps: ClientDbDeps,
  nowFn: () => number,
  dispose: () => void
): Promise<ClientDb> {
  let client: IdbClientDb | null = null;
  const notify = (reason: string): void => {
    safeCall(deps.onVersionChange, reason);
    safeCall(deps.onRefreshRequired, reason);
  };
  // idb.openDB always uses the global indexedDB. Open through the injected
  // factory and then wrap the raw request so tests and isolated profiles stay
  // on their own database.
  const request = factory.open(DB_NAME, DB_VERSION);
  const opened = wrap(request) as Promise<IDBPDatabase | undefined>;
  request.addEventListener("upgradeneeded", () => {
    const db = wrap(request.result) as IDBPDatabase<ClientDbSchema>;
    const history = db.createObjectStore(HISTORY, { keyPath: "id" });
    history.createIndex("createdAt", "createdAt");
    history.createIndex("byModeCreated", ["mode", "createdAt"]);
    db.createObjectStore(IMAGES, { keyPath: "id" });
    db.createObjectStore(THUMBS, { keyPath: "id" });
    const inFlight = db.createObjectStore(IN_FLIGHT, { keyPath: "id" });
    inFlight.createIndex("promptHash", "promptHash");
    db.createObjectStore(META, { keyPath: "key" });
    request.transaction?.objectStore(META).put({ key: SCHEMA_VERSION_META_KEY, value: 5 });
  });
  request.addEventListener("blocked", () => notify("blocked"));
  const rawDb = await opened;
  if (!rawDb) throw new Error("IndexedDB open aborted");
  const db = rawDb as IDBPDatabase<ClientDbSchema>;
  db.addEventListener("versionchange", () => {
    notify("blocking");
    try {
      client?.close();
    } catch {
      // closing a connection that is already gone is harmless
    }
  });
  db.addEventListener("close", () => {
    notify("terminated");
    dispose();
  });
  client = new IdbClientDb(db, deps, nowFn, dispose);
  return client;
}

class IdbClientDb implements ClientDb {
  private readonly db: IDBPDatabase<ClientDbSchema>;
  private readonly nowFn: () => number;
  private readonly dispose: () => void;
  private closed = false;

  constructor(db: IDBPDatabase<ClientDbSchema>, deps: ClientDbDeps, nowFn: () => number, dispose: () => void) {
    this.db = db;
    this.nowFn = nowFn;
    this.dispose = dispose;
    void deps;
  }

  isMemoryFallback(): boolean {
    return false;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // already closed by a versionchange/termination
    }
    this.dispose();
  }

  /** Migration writes must pause on quota rather than evicting migrated history. */
  async addHistoryBatchStrict(
    record: HistoryRecordV5,
    images: Record<string, { blob: Blob; mime: string; thumb?: Blob }>
  ): Promise<void> {
    await this.persistHistory(record, images);
  }

  async addHistoryBatch(
    record: HistoryRecordV5,
    images: Record<string, { blob: Blob; mime: string; thumb?: Blob }>
  ): Promise<void> {
    try {
      await this.persistHistory(record, images);
      return;
    } catch (error) {
      if (!isQuotaError(error)) throw historyWriteError(error);
    }
    // Quota recovery: drop the oldest ~20% in its own transaction, then retry once.
    let removed = 0;
    try {
      removed = await this.dropOldestHistory(0.2);
    } catch (error) {
      throw historyWriteError(error);
    }
    if (removed === 0) throw historyWriteError(new Error("storage quota exceeded with no history to evict"));
    try {
      await this.persistHistory(record, images);
    } catch (error) {
      throw historyWriteError(error);
    }
  }

  private async persistHistory(
    record: HistoryRecordV5,
    images: Record<string, { blob: Blob; mime: string; thumb?: Blob }>
  ): Promise<void> {
    const prepared = prepareBatch(record, images);
    const tx = this.db.transaction([HISTORY, IMAGES, THUMBS] as const, "readwrite");
    const historyStore = tx.objectStore(HISTORY);
    const oldRecord = await historyStore.get(record.id);
    if (oldRecord) await deleteMediaForRecord(tx, oldRecord);
    await historyStore.put(prepared.record);
    for (const image of prepared.imageBlobs) await tx.objectStore(IMAGES).put(image);
    for (const thumb of prepared.thumbBlobs) await tx.objectStore(THUMBS).put(thumb);
    await this.evictOverCap(tx, prepared.record);
    await tx.done;
  }

  /** Evict oldest records of this mode, using only metadata/keys (never image blobs). */
  private async evictOverCap(tx: WriteTx, record: HistoryRecordV5): Promise<void> {
    const historyStore = tx.objectStore(HISTORY);
    const index = historyStore.index("byModeCreated");
    const keys: string[] = [];
    let cursor = await index.openKeyCursor(modeKeyRange(record.mode), "prev");
    while (cursor) {
      keys.push(String(cursor.primaryKey));
      cursor = await cursor.continue();
    }
    const cap = record.mode === "banana" ? MAX_BANANA_HISTORY_RECORDS : MAX_HISTORY_RECORDS;
    let excess = keys.length - cap;
    for (let i = keys.length - 1; i >= 0 && excess > 0; i -= 1) {
      const key = keys[i];
      if (key === record.id) continue;
      const old = await historyStore.get(key);
      if (!old) continue;
      await deleteMediaForRecord(tx, old);
      await historyStore.delete(key);
      excess -= 1;
    }
  }

  /** Delete oldest ~ratio of all history records and their media in a new transaction. */
  private async dropOldestHistory(ratio: number): Promise<number> {
    const tx = this.db.transaction([HISTORY, IMAGES, THUMBS] as const, "readwrite");
    const historyStore = tx.objectStore(HISTORY);
    const total = await historyStore.count();
    if (total === 0) {
      await tx.done;
      return 0;
    }
    const want = Math.max(1, Math.ceil(total * ratio));
    const keys = (await historyStore.index("createdAt").getAllKeys(null, want)) as string[];
    let removed = 0;
    for (const key of keys) {
      const old = await historyStore.get(key);
      if (!old) continue;
      await deleteMediaForRecord(tx, old);
      await historyStore.delete(key);
      removed += 1;
    }
    await tx.done;
    return removed;
  }

  async listHistoryPage(opts: HistoryPageOptions): Promise<{ items: HistoryRecordV5[]; total: number }> {
    const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : 0;
    const offset = Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0;
    const mode = opts.mode;
    const tx = this.db.transaction(HISTORY, "readonly");
    const historyStore = tx.objectStore(HISTORY);
    let total = 0;
    const items: HistoryRecordV5[] = [];
    if (mode) {
      const index = historyStore.index("byModeCreated");
      const range = modeKeyRange(mode);
      total = await index.count(range);
      if (limit > 0) {
        let cursor = await index.openCursor(range, "prev");
        if (cursor && offset > 0) cursor = await cursor.advance(offset);
        while (cursor && items.length < limit) {
          items.push(cursor.value);
          cursor = await cursor.continue();
        }
      }
    } else {
      total = await historyStore.count();
      if (limit > 0) {
        let cursor = await historyStore.index("createdAt").openCursor(null, "prev");
        if (cursor && offset > 0) cursor = await cursor.advance(offset);
        while (cursor && items.length < limit) {
          items.push(cursor.value);
          cursor = await cursor.continue();
        }
      }
    }
    await tx.done;
    return { items, total };
  }

  async getHistoryRecord(id: string): Promise<HistoryRecordV5 | null> {
    const record = await this.db.get(HISTORY, id);
    return record ?? null;
  }

  async getImageBlob(id: string): Promise<Blob | null> {
    const row = await this.db.get(IMAGES, id);
    return row?.blob ?? null;
  }

  async getThumbBlob(id: string): Promise<Blob | null> {
    const row = await this.db.get(THUMBS, id);
    return row?.blob ?? null;
  }

  async deleteHistory(id: string): Promise<void> {
    const tx = this.db.transaction([HISTORY, IMAGES, THUMBS] as const, "readwrite");
    const historyStore = tx.objectStore(HISTORY);
    const record = await historyStore.get(id);
    if (record) {
      await deleteMediaForRecord(tx, record);
      await historyStore.delete(id);
    }
    await tx.done;
  }

  async clearHistory(mode?: GenerateMode): Promise<void> {
    const batchSize = 50;
    for (;;) {
      const tx = this.db.transaction([HISTORY, IMAGES, THUMBS] as const, "readwrite");
      const historyStore = tx.objectStore(HISTORY);
      const keys = (
        mode
          ? await historyStore.index("byModeCreated").getAllKeys(modeKeyRange(mode), batchSize)
          : await historyStore.getAllKeys(null, batchSize)
      ) as string[];
      if (keys.length === 0) {
        await tx.done;
        break;
      }
      for (const key of keys) {
        const record = await historyStore.get(key);
        if (!record) continue;
        await deleteMediaForRecord(tx, record);
        await historyStore.delete(key);
      }
      await tx.done;
      if (keys.length < batchSize) break;
    }
  }

  async claimInFlight(input: ClaimInFlightInput): Promise<ClaimInFlightResult> {
    const tx = this.db.transaction(IN_FLIGHT, "readwrite");
    const store = tx.objectStore(IN_FLIGHT);
    const matches = await store.index("promptHash").getAll(input.promptHash);
    const active = matches
      .filter((rec) => rec.status === "active")
      .sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
    if (active) {
      await tx.done;
      return {
        ok: false,
        busy: { startedAt: active.startedAt, promptPreview: active.promptPreview },
      };
    }
    const id = input.id ?? randomId();
    const existing = await store.get(id);
    if (existing && existing.status === "active") {
      await tx.done;
      return {
        ok: false,
        busy: { startedAt: existing.startedAt, promptPreview: existing.promptPreview },
      };
    }
    const leaseMs = input.leaseMs ?? LEASE_MS;
    const record: InFlightV5 = {
      id,
      promptHash: input.promptHash,
      promptPreview: input.promptPreview.slice(0, 40),
      status: "active",
      leaseOwner: input.owner,
      leaseUntil: input.now + leaseMs,
      startedAt: input.now,
      updatedAt: input.now,
      tasks: sanitizeTasks(input.tasks),
    };
    if (input.historyId !== undefined) record.historyId = input.historyId;
    await store.put(record);
    await tx.done;
    return { ok: true, id };
  }

  async renewLease(id: string, owner: string, now: number, leaseMs = LEASE_MS): Promise<boolean> {
    const tx = this.db.transaction(IN_FLIGHT, "readwrite");
    const store = tx.objectStore(IN_FLIGHT);
    const record = await store.get(id);
    const canTake =
      !!record &&
      record.status === "active" &&
      (record.leaseOwner === owner || record.leaseOwner === null || record.leaseUntil <= now);
    if (record && canTake) {
      await store.put({
        ...record,
        leaseOwner: owner,
        leaseUntil: now + leaseMs,
        updatedAt: now,
        tasks: sanitizeTasks(record.tasks),
      });
    }
    await tx.done;
    return canTake;
  }

  async updateInFlight(
    id: string,
    owner: string,
    patchOrFn: Partial<InFlightV5> | ((rec: InFlightV5) => InFlightV5)
  ): Promise<boolean> {
    const tx = this.db.transaction(IN_FLIGHT, "readwrite");
    const store = tx.objectStore(IN_FLIGHT);
    const record = await store.get(id);
    if (!record || record.leaseOwner !== owner) {
      await tx.done;
      return false;
    }
    const next =
      typeof patchOrFn === "function" ? patchOrFn(cloneValue(record)) : { ...record, ...patchOrFn };
    const safe = updatedInFlight(record, next, this.nowFn());
    await store.put(safe);
    await tx.done;
    return true;
  }

  async releaseInFlight(id: string, owner: string, historyId?: string): Promise<void> {
    // `historyId` is accepted for signature compatibility only. Release deletes the
    // lease record, so there is nothing left to update; link history via updateInFlight.
    void historyId;
    const tx = this.db.transaction(IN_FLIGHT, "readwrite");
    const store = tx.objectStore(IN_FLIGHT);
    const record = await store.get(id);
    if (record && record.leaseOwner === owner) {
      await store.delete(id);
    }
    await tx.done;
  }

  async listActiveInFlight(maxAgeMs?: number, now?: number): Promise<InFlightV5[]> {
    const tx = this.db.transaction(IN_FLIGHT, "readonly");
    const all = await tx.objectStore(IN_FLIGHT).getAll();
    await tx.done;
    const at = now ?? this.nowFn();
    return all
      .filter((rec) => rec.status === "active")
      .filter((rec) => maxAgeMs === undefined || at - rec.startedAt <= maxAgeMs)
      .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async markStaleAbandoned(now: number): Promise<number> {
    const tx = this.db.transaction(IN_FLIGHT, "readwrite");
    const store = tx.objectStore(IN_FLIGHT);
    const all = await store.getAll();
    let count = 0;
    for (const rec of all) {
      if (rec.status === "active" && rec.leaseUntil <= now) {
        await store.put({ ...rec, status: "abandoned", updatedAt: now });
        count += 1;
      }
    }
    await tx.done;
    return count;
  }

  /** @internal used by migration (not part of the public ClientDb interface). */
  async writeMeta(key: string, value: unknown): Promise<void> {
    await this.db.put(META, { key, value });
  }

  /** @internal */
  get rawDb(): IDBPDatabase<ClientDbSchema> {
    return this.db;
  }
}

function historyAsc(a: HistoryRecordV5, b: HistoryRecordV5): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function historyDesc(a: HistoryRecordV5, b: HistoryRecordV5): number {
  return -historyAsc(a, b);
}

/** In-memory fallback with the same contract as the IndexedDB implementation. */
class MemoryClientDb implements ClientDb {
  private readonly histories = new Map<string, HistoryRecordV5>();
  private readonly images = new Map<string, HistoryImageBlob>();
  private readonly thumbs = new Map<string, HistoryImageBlob>();
  private readonly inFlight = new Map<string, InFlightV5>();
  private readonly meta = new Map<string, unknown>();
  private readonly nowFn: () => number;
  private readonly dispose: () => void;
  private closed = false;

  constructor(deps: ClientDbDeps, nowFn: () => number, dispose: () => void) {
    this.nowFn = nowFn;
    this.dispose = dispose;
    void deps;
  }

  isMemoryFallback(): boolean {
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispose();
  }

  private deleteMedia(record: HistoryRecordV5): void {
    for (const result of record.results ?? []) {
      if (result.imageId) this.images.delete(result.imageId);
      if (result.thumbId) this.thumbs.delete(result.thumbId);
    }
  }

  private evict(mode: GenerateMode): void {
    const cap = mode === "banana" ? MAX_BANANA_HISTORY_RECORDS : MAX_HISTORY_RECORDS;
    const same = [...this.histories.values()].filter((r) => r.mode === mode).sort(historyAsc);
    let excess = same.length - cap;
    for (const rec of same) {
      if (excess <= 0) break;
      this.deleteMedia(rec);
      this.histories.delete(rec.id);
      excess -= 1;
    }
  }

  async addHistoryBatch(
    record: HistoryRecordV5,
    images: Record<string, { blob: Blob; mime: string; thumb?: Blob }>
  ): Promise<void> {
    let prepared: PreparedBatch;
    try {
      prepared = prepareBatch(record, images);
    } catch (error) {
      throw historyWriteError(error);
    }
    const old = this.histories.get(record.id);
    if (old) this.deleteMedia(old);
    for (const image of prepared.imageBlobs) this.images.set(image.id, cloneValue(image));
    for (const thumb of prepared.thumbBlobs) this.thumbs.set(thumb.id, cloneValue(thumb));
    this.histories.set(prepared.record.id, cloneValue(prepared.record));
    this.evict(prepared.record.mode);
  }

  async listHistoryPage(opts: HistoryPageOptions): Promise<{ items: HistoryRecordV5[]; total: number }> {
    const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : 0;
    const offset = Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0;
    const all = [...this.histories.values()]
      .filter((r) => !opts.mode || r.mode === opts.mode)
      .sort(historyDesc);
    return {
      total: all.length,
      items: all.slice(offset, offset + limit).map((r) => cloneValue(r)),
    };
  }

  async getHistoryRecord(id: string): Promise<HistoryRecordV5 | null> {
    const record = this.histories.get(id);
    return record ? cloneValue(record) : null;
  }

  async getImageBlob(id: string): Promise<Blob | null> {
    return this.images.get(id)?.blob ?? null;
  }

  async getThumbBlob(id: string): Promise<Blob | null> {
    return this.thumbs.get(id)?.blob ?? null;
  }

  async deleteHistory(id: string): Promise<void> {
    const record = this.histories.get(id);
    if (!record) return;
    this.deleteMedia(record);
    this.histories.delete(id);
  }

  async clearHistory(mode?: GenerateMode): Promise<void> {
    for (const record of [...this.histories.values()]) {
      if (mode && record.mode !== mode) continue;
      this.deleteMedia(record);
      this.histories.delete(record.id);
    }
  }

  async claimInFlight(input: ClaimInFlightInput): Promise<ClaimInFlightResult> {
    const matches = [...this.inFlight.values()].filter((r) => r.promptHash === input.promptHash);
    const active = matches
      .filter((r) => r.status === "active")
      .sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
    if (active) {
      return { ok: false, busy: { startedAt: active.startedAt, promptPreview: active.promptPreview } };
    }
    const id = input.id ?? randomId();
    const existing = this.inFlight.get(id);
    if (existing && existing.status === "active") {
      return {
        ok: false,
        busy: { startedAt: existing.startedAt, promptPreview: existing.promptPreview },
      };
    }
    const record: InFlightV5 = {
      id,
      promptHash: input.promptHash,
      promptPreview: input.promptPreview.slice(0, 40),
      status: "active",
      leaseOwner: input.owner,
      leaseUntil: input.now + (input.leaseMs ?? LEASE_MS),
      startedAt: input.now,
      updatedAt: input.now,
      tasks: sanitizeTasks(cloneValue(input.tasks)),
    };
    if (input.historyId !== undefined) record.historyId = input.historyId;
    this.inFlight.set(id, record);
    return { ok: true, id };
  }

  async renewLease(id: string, owner: string, now: number, leaseMs = LEASE_MS): Promise<boolean> {
    const record = this.inFlight.get(id);
    if (!record || record.status !== "active") return false;
    const canTake = record.leaseOwner === owner || record.leaseOwner === null || record.leaseUntil <= now;
    if (!canTake) return false;
    record.leaseOwner = owner;
    record.leaseUntil = now + leaseMs;
    record.updatedAt = now;
    record.tasks = sanitizeTasks(record.tasks);
    return true;
  }

  async updateInFlight(
    id: string,
    owner: string,
    patchOrFn: Partial<InFlightV5> | ((rec: InFlightV5) => InFlightV5)
  ): Promise<boolean> {
    const record = this.inFlight.get(id);
    if (!record || record.leaseOwner !== owner) return false;
    const next = typeof patchOrFn === "function" ? patchOrFn(cloneValue(record)) : { ...record, ...patchOrFn };
    const safe = updatedInFlight(record, next, this.nowFn());
    this.inFlight.set(id, cloneValue(safe));
    return true;
  }

  async releaseInFlight(id: string, owner: string, historyId?: string): Promise<void> {
    // `historyId` is accepted for signature compatibility only; release deletes the record.
    void historyId;
    const record = this.inFlight.get(id);
    if (!record || record.leaseOwner !== owner) return;
    this.inFlight.delete(id);
  }

  async listActiveInFlight(maxAgeMs?: number, now?: number): Promise<InFlightV5[]> {
    const at = now ?? this.nowFn();
    return [...this.inFlight.values()]
      .filter((rec) => rec.status === "active")
      .filter((rec) => maxAgeMs === undefined || at - rec.startedAt <= maxAgeMs)
      .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((rec) => cloneValue(rec));
  }

  async markStaleAbandoned(now: number): Promise<number> {
    let count = 0;
    for (const rec of this.inFlight.values()) {
      if (rec.status === "active" && rec.leaseUntil <= now) {
        rec.status = "abandoned";
        rec.updatedAt = now;
        count += 1;
      }
    }
    return count;
  }

  async writeMeta(key: string, value: unknown): Promise<void> {
    this.meta.set(key, value);
  }
}

interface LegacyHistoryRecord {
  id: string;
  params: HistoryParams;
  results: Array<Record<string, unknown>>;
  createdAt: number;
  mode?: string;
}

interface LegacyInFlightRecord {
  id: string;
  promptHash?: string;
  promptPreview?: string;
  status?: string;
  startedAt?: number;
  updatedAt?: number;
  tasks?: unknown;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  });
}

/**
 * Open the v4 database without a version number. If it does not exist the implicit
 * v1 upgrade transaction is aborted, which leaves no database behind.
 */
function openLegacyDb(factory: IDBFactory): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    let aborted = false;
    const request = factory.open(LEGACY_DB_NAME);
    request.onupgradeneeded = () => {
      aborted = true;
      try {
        request.transaction?.abort();
      } catch {
        // the error handler below settles with null
      }
    };
    request.onsuccess = () => {
      if (aborted) {
        try {
          request.result.close();
        } catch {
          // already closing
        }
        resolve(null);
      } else {
        resolve(request.result);
      }
    };
    request.onerror = () => {
      if (aborted || request.error?.name === "AbortError" || request.error?.name === "VersionError") {
        resolve(null);
      } else {
        reject(request.error);
      }
    };
  });
}

async function countLegacyHistory(conn: IDBDatabase): Promise<number> {
  if (!conn.objectStoreNames.contains(HISTORY)) return 0;
  const tx = conn.transaction(HISTORY, "readonly");
  const count = await requestResult(tx.objectStore(HISTORY).count());
  // The readonly transaction is complete in the same task as the count request.
  return count;
}

function readFirstLegacyHistory(conn: IDBDatabase): Promise<LegacyHistoryRecord | null> {
  if (!conn.objectStoreNames.contains(HISTORY)) return Promise.resolve(null);
  return new Promise<LegacyHistoryRecord | null>((resolve, reject) => {
    const tx = conn.transaction(HISTORY, "readonly");
    const request = tx.objectStore(HISTORY).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      resolve(cursor ? (cursor.value as LegacyHistoryRecord) : null);
    };
    request.onerror = () => reject(request.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("legacy read aborted"));
  });
}

function deleteLegacyHistory(conn: IDBDatabase, id: string): Promise<void> {
  const tx = conn.transaction(HISTORY, "readwrite");
  const done = waitForTransaction(tx);
  tx.objectStore(HISTORY).delete(id);
  return done;
}

async function readAllLegacyInFlight(conn: IDBDatabase): Promise<LegacyInFlightRecord[]> {
  if (!conn.objectStoreNames.contains(IN_FLIGHT)) return [];
  const tx = conn.transaction(IN_FLIGHT, "readonly");
  const rows = await requestResult(tx.objectStore(IN_FLIGHT).getAll() as IDBRequest<LegacyInFlightRecord[]>);
  return rows;
}

function clearLegacyInFlight(conn: IDBDatabase): Promise<void> {
  if (!conn.objectStoreNames.contains(IN_FLIGHT)) return Promise.resolve();
  const tx = conn.transaction(IN_FLIGHT, "readwrite");
  const done = waitForTransaction(tx);
  tx.objectStore(IN_FLIGHT).clear();
  return done;
}

function decodeLegacyImage(b64Json: unknown, fallbackMime: string): { blob: Blob; mime: string } {
  let raw = typeof b64Json === "string" ? b64Json.trim() : "";
  let mime = fallbackMime || "image/png";
  if (raw.startsWith("data:")) {
    const comma = raw.indexOf(",");
    if (comma >= 0) {
      const header = raw.slice(5, comma);
      const semi = header.indexOf(";");
      if (semi >= 0) mime = header.slice(0, semi) || mime;
      raw = raw.slice(comma + 1);
    }
  }
  raw = raw.replace(/\s+/g, "");
  let binary = "";
  try {
    binary = atob(raw);
  } catch {
    // Malformed legacy data becomes an empty blob rather than aborting the whole migration.
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return { blob: new Blob([bytes], { type: mime }), mime };
}

async function defaultMakeThumb(blob: Blob, mime: string): Promise<Blob | undefined> {
  try {
    if (typeof createImageBitmap !== "function") return undefined;
    const bitmap = await createImageBitmap(blob);
    try {
      const sourceW = bitmap.width;
      const sourceH = bitmap.height;
      if (!sourceW || !sourceH) return undefined;
      const scale = Math.min(1, 320 / Math.max(sourceW, sourceH));
      const width = Math.max(1, Math.round(sourceW * scale));
      const height = Math.max(1, Math.round(sourceH * scale));
      const outputType = mime === "image/jpeg" ? "image/jpeg" : "image/webp";
      if (typeof OffscreenCanvas !== "undefined") {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d");
        if (!context) return undefined;
        context.drawImage(bitmap, 0, 0, width, height);
        return await canvas.convertToBlob({ type: outputType, quality: 0.82 });
      }
      if (typeof document !== "undefined") {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return undefined;
        context.drawImage(bitmap, 0, 0, width, height);
        return await new Promise<Blob | undefined>((resolve) => {
          canvas.toBlob((out) => resolve(out ?? undefined), outputType, 0.82);
        });
      }
      return undefined;
    } finally {
      bitmap.close?.();
    }
  } catch {
    return undefined;
  }
}

async function convertLegacyHistoryRecord(
  legacy: LegacyHistoryRecord,
  makeThumb: MakeThumb
): Promise<{ record: HistoryRecordV5; images: Record<string, { blob: Blob; mime: string; thumb?: Blob }> }> {
  const legacyResults = Array.isArray(legacy.results) ? legacy.results : [];
  const images: Record<string, { blob: Blob; mime: string; thumb?: Blob }> = {};
  const results: ResultMeta[] = [];
  for (let index = 0; index < legacyResults.length; index += 1) {
    const raw = legacyResults[index];
    const meta: Record<string, unknown> = { ...raw };
    const b64 = meta.b64_json;
    delete meta.b64_json;
    delete meta.imageUrl;
    const fallbackMime = typeof meta.mime === "string" ? meta.mime : "image/png";
    const decoded = decodeLegacyImage(b64, fallbackMime);
    const imageId = `${legacy.id}-img-${index + 1}`;
    let thumb: Blob | undefined;
    try {
      const generated = await makeThumb(decoded.blob, decoded.mime);
      if (generated instanceof Blob) thumb = generated;
    } catch {
      // A thumbnail is optional; migration still keeps the full image.
    }
    meta.imageId = imageId;
    if (thumb) meta.thumbId = `${imageId}-thumb`;
    else delete meta.thumbId;
    results.push(meta as ResultMeta);
    images[imageId] = { blob: decoded.blob, mime: decoded.mime, ...(thumb ? { thumb } : {}) };
  }
  const legacyParams = (legacy.params ?? {}) as Record<string, unknown>;
  const legacyReferences = Array.isArray(legacyParams.images) ? legacyParams.images.length : 0;
  const params = { ...legacyParams };
  delete params.images;
  const record: HistoryRecordV5 = {
    id: legacy.id,
    params: stripInlineImageData(params) as HistoryParams,
    results,
    createdAt: legacy.createdAt,
    mode: normalizeMode(legacy.mode),
    referenceCount: legacyReferences,
  };
  return { record, images };
}

function isMigratableLegacyInFlight(row: LegacyInFlightRecord, now: number): boolean {
  if (row.status !== "pending" && row.status !== "polling") return false;
  const startedAt = typeof row.startedAt === "number" ? row.startedAt : 0;
  if (!startedAt) return false;
  return now - startedAt <= MAX_LEGACY_INFLIGHT_AGE_MS;
}

async function countRemainingLegacyInFlight(
  conn: IDBDatabase,
  db: IdbClientDb,
  now: number
): Promise<number> {
  const rows = (await readAllLegacyInFlight(conn)).filter((row) => isMigratableLegacyInFlight(row, now));
  if (rows.length === 0) return 0;
  const tx = db.rawDb.transaction(IN_FLIGHT, "readonly");
  const store = tx.objectStore(IN_FLIGHT);
  let remaining = 0;
  for (const row of rows) {
    if ((await store.get(row.id)) === undefined) remaining += 1;
  }
  await tx.done;
  return remaining;
}

async function migrateLegacyInFlight(
  conn: IDBDatabase,
  db: IdbClientDb,
  now: number
): Promise<number> {
  const rows = await readAllLegacyInFlight(conn);
  const valid = rows.filter((row) => isMigratableLegacyInFlight(row, now));
  let imported = 0;
  if (valid.length > 0) {
    const tx = db.rawDb.transaction(IN_FLIGHT, "readwrite");
    const store = tx.objectStore(IN_FLIGHT);
    for (const row of valid) {
      const existing = await store.get(row.id);
      if (existing) continue;
      const startedAt = typeof row.startedAt === "number" ? row.startedAt : now;
      const migrated: InFlightV5 = {
        id: row.id,
        promptHash: row.promptHash ?? row.id,
        promptPreview: row.promptPreview ?? "",
        status: "active",
        leaseOwner: null,
        leaseUntil: now + LEASE_MS,
        startedAt,
        updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : startedAt,
        tasks: sanitizeTasks(row.tasks),
      };
      await store.put(migrated);
      imported += 1;
    }
    await tx.done;
  }
  await clearLegacyInFlight(conn);
  return imported;
}

let migrationFlight: Promise<MigrationResult> | null = null;

function normalizeMigrateArgs(
  first?: MigrationProgress | MigrateLegacyOptions,
  second?: MigrateLegacyOptions | MakeThumb | IDBFactory
): MigrateLegacyOptions {
  if (typeof first === "function") {
    if (typeof second === "function") return { onProgress: first, makeThumb: second };
    if (second && typeof second === "object" && "open" in second) {
      return { onProgress: first, indexedDB: second as IDBFactory };
    }
    return { ...((second ?? {}) as MigrateLegacyOptions), onProgress: first };
  }
  if (first && typeof first === "object") return { ...first };
  return {};
}

function progressOf(opts: MigrateLegacyOptions): MigrationProgress | undefined {
  return opts.onProgress;
}

async function runMigrationUnlocked(opts: MigrateLegacyOptions): Promise<MigrationResult> {
  const nowFn = typeof opts.now === "number" ? () => opts.now as number : opts.now ?? (() => Date.now());
  const factory = opts.indexedDB ?? (typeof indexedDB !== "undefined" ? indexedDB : undefined);
  if (!factory) return { migrated: 0, skipped: 0, remaining: 0 };
  const db =
    opts.db ??
    (await createClientDb({
      indexedDB: factory,
      now: nowFn,
      makeThumb: opts.makeThumb,
      makeThumbnail: opts.makeThumbnail,
    }));
  if (!(db instanceof IdbClientDb)) return { migrated: 0, skipped: 0, remaining: 0 };

  // A completed marker is not a tombstone: new v4 rows may be seeded later (E2E catches these up).
  // Keep the previous totals so a later run reports a cumulative migration marker.
  const storedMarker = (await db.rawDb.get(META, MIGRATION_META_KEY))?.value as
    | { done?: unknown; migrated?: unknown; skipped?: unknown }
    | null
    | undefined;
  const hadDoneMarker = storedMarker?.done === true;
  const previousMigrated =
    hadDoneMarker && typeof storedMarker?.migrated === "number" ? storedMarker.migrated : 0;
  const previousSkipped =
    hadDoneMarker && typeof storedMarker?.skipped === "number" ? storedMarker.skipped : 0;

  const makeThumb = opts.makeThumb ?? opts.makeThumbnail ?? defaultMakeThumb;
  const progress = progressOf(opts);
  const conn = await openLegacyDb(factory);
  if (!conn) {
    if (!hadDoneMarker) {
      await db.writeMeta(MIGRATION_META_KEY, { done: true, at: nowFn(), migrated: 0, skipped: 0 });
    }
    return { migrated: 0, skipped: 0, remaining: 0 };
  }

  let migrated = 0;
  let skipped = 0;
  try {
    const total = await countLegacyHistory(conn);
    let done = 0;
    progress?.({ done, total });
    for (;;) {
      const legacy = await readFirstLegacyHistory(conn);
      if (!legacy) break;
      const exists = await db.getHistoryRecord(legacy.id);
      if (exists) {
        skipped += 1;
      } else {
        let converted: Awaited<ReturnType<typeof convertLegacyHistoryRecord>>;
        try {
          converted = await convertLegacyHistoryRecord(legacy, makeThumb);
          await db.addHistoryBatchStrict(converted.record, converted.images);
        } catch (error) {
          if (isQuotaError(error)) {
            const remaining = await countLegacyHistory(conn);
            return { migrated, skipped, remaining };
          }
          throw historyWriteError(error);
        }
        migrated += 1;
      }
      await deleteLegacyHistory(conn, legacy.id);
      done += 1;
      progress?.({ done, total });
    }

    try {
      const imported = await migrateLegacyInFlight(conn, db, nowFn());
      if (imported > 0) {
        try {
          opts.onInFlightImported?.(imported);
        } catch {
          // Observers must not turn a completed migration into a retry loop.
        }
      }
    } catch (error) {
      if (isQuotaError(error)) {
        const historyRemaining = await countLegacyHistory(conn);
        const flightRemaining = await countRemainingLegacyInFlight(conn, db, nowFn());
        // A quota failure while finishing in-flight records must still report that
        // migration is incomplete (remaining > 0), even after all history rows moved.
        return { migrated, skipped, remaining: Math.max(1, historyRemaining + flightRemaining) };
      }
      throw error;
    }

    await db.writeMeta(MIGRATION_META_KEY, {
      done: true,
      at: nowFn(),
      migrated: previousMigrated + migrated,
      skipped: previousSkipped + skipped,
    });
    return { migrated, skipped, remaining: 0 };
  } finally {
    try {
      conn.close();
    } catch {
      // already closed
    }
  }
}

async function runMigrationWithLock(opts: MigrateLegacyOptions): Promise<MigrationResult> {
  const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }) : undefined;
  const locks = nav?.locks;
  if (!locks || typeof locks.request !== "function") return runMigrationUnlocked(opts);
  let started = false;
  let result: MigrationResult | undefined;
  try {
    await locks.request("image-gen-migrate", { ifAvailable: true }, async (lock) => {
      if (lock === null) return;
      started = true;
      result = await runMigrationUnlocked(opts);
    });
  } catch (error) {
    if (started) throw error;
    return runMigrationUnlocked(opts);
  }
  return result ?? { migrated: 0, skipped: 0, remaining: 0 };
}

/**
 * Move old v4 history into v5, one record at a time. Re-running is idempotent:
 * ids already present in v5 are only removed from the old database.
 */
export function migrateLegacyData(
  onProgressOrOptions?: MigrationProgress | MigrateLegacyOptions,
  maybeOptions?: MigrateLegacyOptions | MakeThumb | IDBFactory
): Promise<MigrationResult> {
  const opts = normalizeMigrateArgs(onProgressOrOptions, maybeOptions);
  if (migrationFlight) return migrationFlight;
  const flight = runMigrationWithLock(opts).finally(() => {
    if (migrationFlight === flight) migrationFlight = null;
  });
  migrationFlight = flight;
  return flight;
}
