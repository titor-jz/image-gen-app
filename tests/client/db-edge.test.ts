import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBVersionChangeEvent } from "fake-indexeddb";
import { ApiError } from "@/lib/core/errors";
import {
  DB_NAME,
  LEASE_MS,
  LEGACY_DB_NAME,
  MAX_BANANA_HISTORY_RECORDS,
  MAX_HISTORY_RECORDS,
  MAX_LEGACY_INFLIGHT_AGE_MS,
  createClientDb,
  isQuotaError,
  migrateLegacyData,
  type ClaimInFlightInput,
  type ClientDb,
  type ClientDbDeps,
  type HistoryRecordV5,
  type InFlightTask,
  type InFlightV5,
  type MakeThumb,
} from "@/lib/client/db";
import {
  LEGACY_DB_VERSION,
  createLegacyDb,
  hasLegacyDb,
  readLegacyState,
  seedLegacyDb,
  type LegacyHistorySeed,
  type LegacyInFlightSeed,
} from "../helpers/legacy-db";

type ImageBatch = Record<string, { blob: Blob; mime: string; thumb?: Blob }>;

let factory: IDBFactory;
const clients: ClientDb[] = [];

beforeEach(() => {
  factory = new IDBFactory();
  clients.length = 0;
});

afterEach(() => {
  for (const client of clients) {
    try {
      client.close();
    } catch {
      // the test may already have closed it
    }
  }
  clients.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function track(client: ClientDb): ClientDb {
  clients.push(client);
  return client;
}

async function open(extra: ClientDbDeps = {}): Promise<ClientDb> {
  return track(await createClientDb({ indexedDB: factory, ...extra }));
}

function record(
  id: string,
  mode: "standard" | "banana" = "standard",
  createdAt = 1
): HistoryRecordV5 {
  const imageId = "img-" + id;
  return {
    id,
    mode,
    createdAt,
    referenceCount: 0,
    params: { prompt: "prompt " + id, model: "gpt-image-2" },
    results: [
      {
        id: "result-" + id,
        imageId,
        thumbId: imageId + "-thumb",
        mime: "image/png",
        prompt: "prompt " + id,
        model: "gpt-image-2",
        size: "1:1",
        createdAt,
      },
    ],
  };
}

function oneImage(id: string): ImageBatch {
  const imageId = "img-" + id;
  return {
    [imageId]: {
      blob: new Blob(["full:" + id], { type: "image/png" }),
      mime: "image/png",
      thumb: new Blob(["thumb:" + id], { type: "image/png" }),
    },
  };
}

function makeTasks(overrides: Partial<InFlightTask> = {}): InFlightTask[] {
  return [
    {
      id: "task-1",
      batchId: "batch-1",
      slot: 0,
      prompt: "猫",
      model: "gpt-image-2",
      size: "1:1",
      quality: "1k",
      ...overrides,
    },
  ];
}

function claimInput(
  promptHash: string,
  owner: string,
  now: number,
  extra: Partial<ClaimInFlightInput> = {}
): ClaimInFlightInput {
  return {
    promptHash,
    promptPreview: "提示词 " + promptHash,
    owner,
    tasks: makeTasks(),
    now,
    ...extra,
  };
}


async function rawAll(store: string): Promise<unknown[]> {
  const request = factory.open(DB_NAME);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(store, "readonly");
      const get = tx.objectStore(store).getAll();
      get.onsuccess = () => resolve(get.result as unknown[]);
      get.onerror = () => reject(get.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function metaMarker(): Promise<unknown> {
  const rows = (await rawAll("meta")) as Array<{ key: string; value: unknown }>;
  return rows.find((row) => row.key === "legacyMigration")?.value;
}

function spyStoreReads() {
  return [
    vi.spyOn(IDBObjectStore.prototype, "get"),
    vi.spyOn(IDBObjectStore.prototype, "getAll"),
    vi.spyOn(IDBObjectStore.prototype, "getAllKeys"),
    vi.spyOn(IDBObjectStore.prototype, "count"),
    vi.spyOn(IDBObjectStore.prototype, "openCursor"),
    vi.spyOn(IDBObjectStore.prototype, "openKeyCursor"),
  ];
}

function spyStorePut(makeError: (store: IDBObjectStore, value: unknown) => unknown) {
  const original = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: unknown[]
  ) {
    const error = makeError(this, args[0]);
    if (error) throw error;
    return (original as unknown as (this: IDBObjectStore, ...a: unknown[]) => IDBRequest).apply(
      this,
      args
    );
  });
}

describe("v5 storage contract", () => {
  it("exports the expected constants and legacy schema version", () => {
    expect(DB_NAME).toBe("image-gen-db-v5");
    expect(LEGACY_DB_NAME).toBe("image-gen-db");
    expect(LEGACY_DB_VERSION).toBe(4);
    expect(MAX_HISTORY_RECORDS).toBe(100);
    expect(MAX_BANANA_HISTORY_RECORDS).toBe(20);
    expect(LEASE_MS).toBe(90_000);
    expect(MAX_LEGACY_INFLIGHT_AGE_MS).toBe(5 * 60_000);
  });

  it("writes the schema version to meta during the v5 upgrade", async () => {
    await open();
    const rows = (await rawAll("meta")) as Array<{ key: string; value: unknown }>;
    expect(rows).toContainEqual({ key: "schemaVersion", value: 5 });
  });
});

describe("history and blob storage", () => {
  it("[DATA-25] addHistoryBatch round-trips metadata and deleteHistory cascades in one transaction", async () => {
    const db = await open();
    const seed = record("atomic");
    (seed.results[0] as Record<string, unknown>)["b64_json"] = "data:image/png;base64,AAAA";
    (seed.results[0] as Record<string, unknown>)["imageUrl"] = "data:image/png;base64,BBBB";
    const imageId = "img-atomic";
    const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction");

    await db.addHistoryBatch(seed, oneImage("atomic"));
    expect(txSpy).toHaveBeenCalledTimes(1);

    const stored = await db.getHistoryRecord("atomic");
    expect(stored?.id).toBe("atomic");
    expect(stored?.mode).toBe("standard");
    expect(stored?.results[0].imageId).toBe(imageId);
    expect(Object.prototype.hasOwnProperty.call(stored!.results[0], "b64_json")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(stored!.results[0], "imageUrl")).toBe(false);
    expect(await (await db.getImageBlob(imageId))?.text()).toBe("full:atomic");
    expect(await (await db.getThumbBlob(imageId + "-thumb"))?.text()).toBe("thumb:atomic");
    expect(await db.getImageBlob("missing")).toBeNull();
    expect(await db.getThumbBlob("missing")).toBeNull();
    expect(await db.getHistoryRecord("missing")).toBeNull();

    txSpy.mockClear();
    await db.deleteHistory("atomic");
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(await db.getHistoryRecord("atomic")).toBeNull();
    expect(await db.getImageBlob(imageId)).toBeNull();
    expect(await db.getThumbBlob(imageId + "-thumb")).toBeNull();
    expect(await db.listHistoryPage({ offset: 0, limit: 10 })).toEqual({ items: [], total: 0 });
  });

  it("[DATA-23] listHistoryPage reads metadata only, is newest-first, filters by mode and paginates", async () => {
    const db = await open();
    const modes: Array<"standard" | "banana"> = ["standard", "banana", "standard", "banana", "standard"];
    for (let i = 0; i < modes.length; i++) {
      const id = "h" + (i + 1);
      await db.addHistoryBatch(record(id, modes[i], (i + 1) * 100), oneImage(id));
    }

    const reads = spyStoreReads();
    const objectStoreCalls = vi.spyOn(IDBTransaction.prototype, "objectStore");
    reads.forEach((spy) => spy.mockClear());
    objectStoreCalls.mockClear();

    const all = await db.listHistoryPage({ offset: 0, limit: 100 });
    expect(all.total).toBe(5);
    expect(all.items.map((item) => item.id)).toEqual(["h5", "h4", "h3", "h2", "h1"]);
    expect(Object.prototype.hasOwnProperty.call(all.items[0].results[0], "b64_json")).toBe(false);
    expect("blob" in (all.items[0].results[0] as object)).toBe(false);

    expect((await db.listHistoryPage({ offset: 0, limit: 2 })).items.map((item) => item.id)).toEqual([
      "h5",
      "h4",
    ]);
    expect((await db.listHistoryPage({ offset: 2, limit: 2 })).items.map((item) => item.id)).toEqual([
      "h3",
      "h2",
    ]);
    expect((await db.listHistoryPage({ offset: 4, limit: 2 })).items.map((item) => item.id)).toEqual(["h1"]);
    expect(await db.listHistoryPage({ offset: 10, limit: 2 })).toEqual({ items: [], total: 5 });

    const standard = await db.listHistoryPage({ mode: "standard", offset: 0, limit: 2 });
    expect(standard.total).toBe(3);
    expect(standard.items.map((item) => item.id)).toEqual(["h5", "h3"]);
    const banana = await db.listHistoryPage({ mode: "banana", offset: 0, limit: 10 });
    expect(banana.total).toBe(2);
    expect(banana.items.map((item) => item.id)).toEqual(["h4", "h2"]);
    expect(banana.items.every((item) => item.mode === "banana")).toBe(true);

    for (const spy of reads) {
      for (const context of spy.mock.contexts) {
        expect((context as IDBObjectStore).name).not.toBe("images");
      }
    }
    for (const call of objectStoreCalls.mock.calls) {
      expect(call[0]).toBe("history");
    }
  });

  it("[DATA-23] strips inline reference images and stores only referenceCount", async () => {
    const db = await open();
    const seed = record("refs");
    seed.params = {
      ...seed.params,
      images: ["data:image/png;base64,AAAA", "data:image/jpeg;base64,BBBB"],
      preview: "data:image/png;base64,CCCC",
      gallery: ["keep", "data:image/webp;base64,DDDD"],
      nested: { inline: "data:image/png;base64,EEEE", label: "keep" },
    };
    await db.addHistoryBatch(seed, oneImage("refs"));

    const stored = await db.getHistoryRecord("refs");
    expect(stored?.referenceCount).toBe(2);
    expect(stored?.params.images).toBeUndefined();
    expect(stored?.params.preview).toBeUndefined();
    expect(stored?.params.gallery).toEqual(["keep"]);
    expect(stored?.params.nested).toEqual({ label: "keep" });
    expect(stored?.params.prompt).toBe("prompt refs");
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain("data:image");
    expect(serialized).not.toContain("AAAA");
    expect(serialized).not.toContain("base64");

    // An already-stripped record (for example from the history UI) keeps its count.
    const metadataOnly = record("refs-meta");
    metadataOnly.referenceCount = 3;
    await db.addHistoryBatch(metadataOnly, oneImage("refs-meta"));
    expect((await db.getHistoryRecord("refs-meta"))?.referenceCount).toBe(3);
    expect((await db.getHistoryRecord("refs-meta"))?.params.images).toBeUndefined();
    expect((await db.getHistoryRecord("refs"))?.referenceCount).toBe(2);
  });

  it("[DATA-23] caps evict the oldest records per mode and delete their blobs without reading them", async () => {
    const db = await open();
    await db.addHistoryBatch(record("banana-0", "banana", 1), oneImage("banana-0"));
    for (let i = 0; i < MAX_HISTORY_RECORDS; i++) {
      const id = "std-" + i;
      await db.addHistoryBatch(record(id, "standard", 10 + i), oneImage(id));
    }
    expect((await db.listHistoryPage({ mode: "standard", offset: 0, limit: 1 })).total).toBe(100);

    const indexCursorSpy = vi.spyOn(IDBIndex.prototype, "openKeyCursor");
    const reads = spyStoreReads();
    for (const spy of reads) spy.mockClear();
    indexCursorSpy.mockClear();

    await db.addHistoryBatch(record("std-100", "standard", 1000), oneImage("std-100"));
    const standard = await db.listHistoryPage({ mode: "standard", offset: 0, limit: 200 });
    expect(standard.total).toBe(100);
    expect(standard.items).toHaveLength(100);
    expect(standard.items[0].id).toBe("std-100");
    expect(standard.items.at(-1)?.id).toBe("std-1");
    expect(standard.items.map((item) => item.id)).not.toContain("std-0");

    expect(indexCursorSpy.mock.contexts.some((ctx) => (ctx as IDBIndex).name === "byModeCreated")).toBe(true);
    for (const spy of reads) {
      for (const context of spy.mock.contexts) {
        expect((context as IDBObjectStore).name).not.toBe("images");
      }
    }

    expect(await db.getHistoryRecord("std-0")).toBeNull();
    expect(await db.getImageBlob("img-std-0")).toBeNull();
    expect(await db.getThumbBlob("img-std-0-thumb")).toBeNull();
    expect(await db.getImageBlob("img-std-1")).not.toBeNull();
    expect(await db.getHistoryRecord("banana-0")).not.toBeNull();

    for (let i = 1; i <= MAX_BANANA_HISTORY_RECORDS; i++) {
      const id = "banana-" + i;
      await db.addHistoryBatch(record(id, "banana", 2000 + i), oneImage(id));
    }
    const banana = await db.listHistoryPage({ mode: "banana", offset: 0, limit: 100 });
    expect(banana.total).toBe(20);
    expect(banana.items.map((item) => item.id)).not.toContain("banana-0");
    expect(banana.items[0].id).toBe("banana-20");
    expect(await db.getHistoryRecord("banana-0")).toBeNull();
    expect(await db.getImageBlob("img-banana-0")).toBeNull();
    expect(await db.getThumbBlob("img-banana-0-thumb")).toBeNull();
    expect((await db.listHistoryPage({ mode: "standard", offset: 0, limit: 1 })).total).toBe(100);
    expect(await db.getImageBlob("img-std-1")).not.toBeNull();
  }, 30_000);

  it("[DATA-25] addHistoryBatch overwrites the same id atomically and removes the old blobs", async () => {
    const db = await open();
    const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction");
    await db.addHistoryBatch(record("same", "standard", 1), oneImage("same"));
    expect(txSpy).toHaveBeenCalledTimes(1);

    const replacement = record("same", "banana", 2);
    replacement.results[0].imageId = "img-same-new";
    replacement.results[0].thumbId = "img-same-new-thumb";
    const replacementImages: ImageBatch = {
      "img-same-new": {
        blob: new Blob(["replacement"]),
        mime: "image/jpeg",
        thumb: new Blob(["replacement-thumb"]),
      },
    };
    txSpy.mockClear();
    await db.addHistoryBatch(replacement, replacementImages);
    expect(txSpy).toHaveBeenCalledTimes(1);

    const stored = await db.getHistoryRecord("same");
    expect(stored?.mode).toBe("banana");
    expect(stored?.results[0].imageId).toBe("img-same-new");
    expect(await db.getImageBlob("img-same")).toBeNull();
    expect(await db.getThumbBlob("img-same-thumb")).toBeNull();
    expect(await (await db.getImageBlob("img-same-new"))?.text()).toBe("replacement");
    expect(await (await db.getThumbBlob("img-same-new-thumb"))?.text()).toBe("replacement-thumb");
    expect((await db.listHistoryPage({ offset: 0, limit: 10 })).total).toBe(1);

    txSpy.mockClear();
    await db.addHistoryBatch(replacement, replacementImages);
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect((await db.listHistoryPage({ offset: 0, limit: 10 })).total).toBe(1);
  });

  it("[DATA-23] clearHistory(mode) only clears that mode and keeps in-flight records", async () => {
    const db = await open();
    const cleared: Array<[string, "standard" | "banana", number]> = [
      ["std-a", "standard", 1],
      ["banana-a", "banana", 2],
      ["std-b", "standard", 3],
      ["banana-b", "banana", 4],
    ];
    for (const [id, mode, createdAt] of cleared) {
      await db.addHistoryBatch(record(id, mode, createdAt), oneImage(id));
    }
    await db.claimInFlight(claimInput("hash-clear-mode", "owner-clear", 1, { historyId: "std-a" }));

    await db.clearHistory("banana");
    const remaining = await db.listHistoryPage({ offset: 0, limit: 10 });
    expect(remaining.total).toBe(2);
    expect(remaining.items.map((item) => item.id)).toEqual(["std-b", "std-a"]);
    expect((await db.listHistoryPage({ mode: "banana", offset: 0, limit: 10 })).total).toBe(0);
    expect(await db.getHistoryRecord("banana-a")).toBeNull();
    expect(await db.getImageBlob("img-banana-a")).toBeNull();
    expect(await db.getThumbBlob("img-banana-a-thumb")).toBeNull();
    expect(await db.getImageBlob("img-std-a")).not.toBeNull();
    expect(await db.getImageBlob("img-std-b")).not.toBeNull();
    expect(await db.listActiveInFlight()).toHaveLength(1);

    await db.clearHistory();
    expect((await db.listHistoryPage({ offset: 0, limit: 10 })).total).toBe(0);
    expect(await db.getImageBlob("img-std-a")).toBeNull();
    expect(await db.getThumbBlob("img-std-a-thumb")).toBeNull();
    expect(await db.getImageBlob("img-std-b")).toBeNull();
    expect(await db.getThumbBlob("img-std-b-thumb")).toBeNull();
    expect(await db.listActiveInFlight()).toHaveLength(1);
  });

  it("[DATA-23] clearHistory batches cursor deletes across multiple transactions", async () => {
    const db = await open();
    for (let i = 0; i < 55; i++) {
      const id = "clear-" + i;
      await db.addHistoryBatch(record(id, "standard", i), oneImage(id));
    }
    await db.claimInFlight(claimInput("hash-clear-batch", "owner-clear", 1, { historyId: "clear-0" }));
    const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction");
    await db.clearHistory();
    expect(txSpy.mock.calls.length).toBeGreaterThan(1);
    expect((await db.listHistoryPage({ offset: 0, limit: 1 })).total).toBe(0);
    expect(await db.getImageBlob("img-clear-0")).toBeNull();
    expect(await db.getThumbBlob("img-clear-54-thumb")).toBeNull();
    expect(await db.listActiveInFlight()).toHaveLength(1);
  }, 30_000);
});

describe("in-flight lease and snapshots", () => {
  it("[DATA-01][DATA-02] claim is atomic per promptHash and later claims see the busy owner", async () => {
    const db = await open();
    const first = await db.claimInFlight(
      claimInput("hash-race", "owner-1", 1000, { id: "flight-race", promptPreview: "猫 ".repeat(40) })
    );
    expect(first).toEqual({ ok: true, id: "flight-race" });
    const taken = await db.listActiveInFlight();
    expect(taken).toHaveLength(1);
    expect(taken[0].promptPreview).toHaveLength(40);
    expect(taken[0].leaseOwner).toBe("owner-1");
    expect(taken[0].leaseUntil).toBe(1000 + LEASE_MS);

    const busy = await db.claimInFlight(
      claimInput("hash-race", "owner-2", 1001, { id: "flight-other", promptPreview: "另一个" })
    );
    expect(busy).toEqual({
      ok: false,
      busy: { startedAt: 1000, promptPreview: taken[0].promptPreview },
    });
    expect((await db.listActiveInFlight()).map((item) => item.id)).toEqual(["flight-race"]);

    const otherHash = await db.claimInFlight(claimInput("hash-other", "owner-2", 1001, { id: "flight-other" }));
    expect(otherHash).toEqual({ ok: true, id: "flight-other" });
    expect((await db.listActiveInFlight()).map((item) => item.id).sort()).toEqual(["flight-other", "flight-race"]);
  });

  it("[DATA-01][DATA-02] owner-conditioned renew, update and release; expired leases are not auto-deleted", async () => {
    const db = await open();
    const claimed = await db.claimInFlight(
      claimInput("hash-lease", "old-owner", 1000, { id: "flight-lease", leaseMs: 1000 })
    );
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    const id = claimed.id;

    expect(await db.renewLease(id, "intruder", 1500)).toBe(false);
    expect(await db.updateInFlight(id, "intruder", { promptPreview: "hijack" })).toBe(false);
    await db.releaseInFlight(id, "intruder");
    expect((await db.listActiveInFlight()).map((item) => item.id)).toEqual([id]);
    expect((await db.listActiveInFlight())[0].leaseOwner).toBe("old-owner");

    // At the expiry boundary the record still exists and the promptHash is still busy.
    const afterExpiry = await db.claimInFlight(claimInput("hash-lease", "late-owner", 2500, { id: "late-flight" }));
    expect(afterExpiry.ok).toBe(false);
    expect((await db.listActiveInFlight()).map((item) => item.id)).toEqual([id]);

    expect(await db.renewLease(id, "new-owner", 2500, 5000)).toBe(true);
    const taken = (await db.listActiveInFlight())[0];
    expect(taken.leaseOwner).toBe("new-owner");
    expect(taken.leaseUntil).toBe(7500);
    expect(await db.renewLease(id, "old-owner", 2600)).toBe(false);
    expect(await db.updateInFlight(id, "old-owner", { promptPreview: "old" })).toBe(false);

    const updated = await db.updateInFlight(id, "new-owner", (rec) => ({
      ...rec,
      tasks: [...rec.tasks, makeTasks({ id: "task-2", slot: 1 })[0]],
    }));
    expect(updated).toBe(true);
    expect((await db.listActiveInFlight())[0].tasks.map((task) => task.id)).toEqual(["task-1", "task-2"]);
    expect(await db.updateInFlight(id, "new-owner", { promptPreview: "changed preview" })).toBe(true);
    expect((await db.listActiveInFlight())[0].promptPreview).toBe("changed preview");

    await db.releaseInFlight(id, "old-owner");
    expect((await db.listActiveInFlight()).map((item) => item.id)).toEqual([id]);
    await db.releaseInFlight(id, "new-owner", "history-linked");
    expect(await db.listActiveInFlight()).toEqual([]);
  });

  it("[DATA-01] concurrent claims for the same promptHash allow exactly one winner", async () => {
    const db = await open();
    const outcomes = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        db.claimInFlight(claimInput("hash-concurrent", "owner-" + i, 1000, { id: "concurrent-" + i }))
      )
    );
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    const active = (await db.listActiveInFlight()).filter((item) => item.promptHash === "hash-concurrent");
    expect(active).toHaveLength(1);
  });

  it("[DATA-01] markStaleAbandoned only marks expired active leases and keeps the records", async () => {
    const db = await open();
    const stale = await db.claimInFlight(claimInput("hash-stale", "stale-owner", 1000, { id: "flight-stale", leaseMs: 1000 }));
    const live = await db.claimInFlight(claimInput("hash-live", "live-owner", 1000, { id: "flight-live", leaseMs: 60_000 }));
    expect(stale.ok && live.ok).toBe(true);

    expect(await db.markStaleAbandoned(2000)).toBe(1);
    expect(await db.markStaleAbandoned(2000)).toBe(0);
    expect((await db.listActiveInFlight(undefined, 2000)).map((item) => item.id)).toEqual(["flight-live"]);
    const raw = (await rawAll("in_flight")) as InFlightV5[];
    expect(raw).toHaveLength(2);
    expect(raw.find((item) => item.id === "flight-stale")?.status).toBe("abandoned");
    expect(raw.find((item) => item.id === "flight-live")?.status).toBe("active");
    expect(await db.renewLease("flight-stale", "stale-owner", 2001)).toBe(false);

    const next = await db.claimInFlight(claimInput("hash-stale", "next-owner", 2001, { id: "flight-next" }));
    expect(next).toEqual({ ok: true, id: "flight-next" });
    expect((await rawAll("in_flight")) as InFlightV5[]).toHaveLength(3);
  });

  it("[ENG-27] persisted in-flight snapshots never contain apiKey, accessToken or sk- secrets", async () => {
    const db = await open();
    const unsafeTask = {
      ...makeTasks({ taskId: "upstream-task", requestId: "req-1", createdAt: 42 })[0],
      apiKey: "sk-top-level-secret",
      accessToken: "top-level-access-token",
      node: {
        id: "node-1",
        name: "节点一",
        baseUrl: "https://api.example.test/v1",
        proxyUrl: "http://127.0.0.1:7897",
        apiKey: "sk-node-secret",
        accessToken: "node-access-token",
      },
    } as unknown as InFlightTask;
    const first = await db.claimInFlight(claimInput("hash-secret", "owner-secret", 1000, { tasks: [unsafeTask] }));
    expect(first.ok).toBe(true);

    const all = (await rawAll("in_flight")) as InFlightV5[];
    const snapshot = JSON.stringify(all);
    expect(snapshot).not.toContain("apiKey");
    expect(snapshot).not.toContain("accessToken");
    expect(snapshot).not.toContain("sk-top-level-secret");
    expect(snapshot).not.toContain("sk-node-secret");
    expect(snapshot).not.toContain("top-level-secret");
    expect(snapshot).not.toContain("node-access-token");
    const storedTask = all[0].tasks[0];
    expect(storedTask.node).toEqual({
      id: "node-1",
      name: "节点一",
      baseUrl: "https://api.example.test/v1",
      proxyUrl: "http://127.0.0.1:7897",
    });
    expect(storedTask.taskId).toBe("upstream-task");
    expect(storedTask.requestId).toBe("req-1");
    expect(storedTask.createdAt).toBe(42);

    if (!first.ok) return;
    const updated = await db.updateInFlight(first.id, "owner-secret", (rec) => ({
      ...rec,
      tasks: [{ ...rec.tasks[0], node: { ...(rec.tasks[0].node ?? { id: "", name: "", baseUrl: "" }), apiKey: "sk-again" } } as InFlightTask],
    }));
    expect(updated).toBe(true);
    const after = JSON.stringify(await rawAll("in_flight"));
    expect(after).not.toContain("sk-again");
    expect(after).not.toContain("apiKey");
  });
});
describe("quota and error boundaries", () => {
  it("[DATA-17] isQuotaError recognizes Chrome, code-number, Firefox and nested quota shapes", () => {
    expect(isQuotaError(new DOMException("full", "QuotaExceededError"))).toBe(true);
    expect(isQuotaError({ name: "QuotaExceededError" })).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError({ code: 1014 })).toBe(true);
    expect(isQuotaError({ name: "Error", cause: { code: 1014 } })).toBe(true);
    expect(isQuotaError({ cause: { inner: { name: "QuotaExceededError" } } })).toBe(true);
    expect(isQuotaError({ inner: { inner: { code: 22 } } })).toBe(true);
    expect(isQuotaError(new Error("disk full"))).toBe(false);
    expect(isQuotaError({ code: 0, name: "AbortError" })).toBe(false);
    expect(isQuotaError(null)).toBe(false);
    expect(isQuotaError("QuotaExceededError")).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic.cause = cyclic;
    expect(isQuotaError(cyclic)).toBe(false);
  });

  it("[DATA-17] a transient quota error evicts the oldest 20% and succeeds on a retry in a new transaction", async () => {
    const db = await open();
    for (let i = 1; i <= 5; i++) {
      const id = "q-" + i;
      await db.addHistoryBatch(record(id, "standard", i), oneImage(id));
    }
    const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction");
    let attempts = 0;
    spyStorePut((store, value) => {
      if (store.transaction.db.name !== DB_NAME || store.name !== "history") return null;
      if ((value as Record<string, unknown>).id !== "q-new") return null;
      attempts += 1;
      return attempts === 1 ? new DOMException("quota", "QuotaExceededError") : null;
    });

    await db.addHistoryBatch(record("q-new", "standard", 99), oneImage("q-new"));
    expect(attempts).toBe(2);
    expect(txSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    const page = await db.listHistoryPage({ offset: 0, limit: 20 });
    expect(page.total).toBe(5);
    expect(page.items.map((item) => item.id)).toEqual(["q-new", "q-5", "q-4", "q-3", "q-2"]);
    expect(await db.getHistoryRecord("q-1")).toBeNull();
    expect(await db.getImageBlob("img-q-1")).toBeNull();
    expect(await db.getThumbBlob("img-q-1-thumb")).toBeNull();
    expect(await db.getImageBlob("img-q-2")).not.toBeNull();
    expect(await db.getHistoryRecord("q-new")).not.toBeNull();
    expect((await rawAll("images")).length).toBe(5);
    expect((await rawAll("thumbs")).length).toBe(5);
  });

  it("[DATA-17] a persistent quota error still only retries once, evicts 20%, then throws HISTORY_WRITE_FAILED", async () => {
    const db = await open();
    for (let i = 1; i <= 5; i++) {
      const id = "p-" + i;
      await db.addHistoryBatch(record(id, "standard", i), oneImage(id));
    }
    let attempts = 0;
    spyStorePut((store, value) => {
      if (store.transaction.db.name !== DB_NAME || store.name !== "history") return null;
      if ((value as Record<string, unknown>).id !== "p-new") return null;
      attempts += 1;
      return new DOMException("still full", "QuotaExceededError");
    });

    let caught: unknown;
    try {
      await db.addHistoryBatch(record("p-new", "standard", 99), oneImage("p-new"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("HISTORY_WRITE_FAILED");
    expect(attempts).toBe(2);
    const page = await db.listHistoryPage({ offset: 0, limit: 20 });
    expect(page.total).toBe(4);
    expect(page.items.map((item) => item.id)).toEqual(["p-5", "p-4", "p-3", "p-2"]);
    expect(await db.getHistoryRecord("p-new")).toBeNull();
    expect(await db.getImageBlob("img-p-1")).toBeNull();
    expect(await db.getImageBlob("img-p-2")).not.toBeNull();
  });

  it("[DATA-17] quota with no history to evict and non-quota write errors become HISTORY_WRITE_FAILED", async () => {
    const db = await open();
    let attempts = 0;
    spyStorePut((store, value) => {
      if (store.transaction.db.name !== DB_NAME || store.name !== "history") return null;
      if ((value as Record<string, unknown>).id !== "empty-new") return null;
      attempts += 1;
      return new DOMException("quota", "QuotaExceededError");
    });
    await expect(db.addHistoryBatch(record("empty-new"), oneImage("empty-new"))).rejects.toMatchObject({
      code: "HISTORY_WRITE_FAILED",
    });
    expect(attempts).toBe(1);
    expect((await db.listHistoryPage({ offset: 0, limit: 5 })).total).toBe(0);

    vi.restoreAllMocks();
    await db.addHistoryBatch(record("kept"), oneImage("kept"));
    let nonQuotaAttempts = 0;
    spyStorePut((store, value) => {
      if (store.transaction.db.name !== DB_NAME || store.name !== "history") return null;
      if ((value as Record<string, unknown>).id !== "bad-new") return null;
      nonQuotaAttempts += 1;
      return new DOMException("inactive transaction", "TransactionInactiveError");
    });
    let caught: unknown;
    try {
      await db.addHistoryBatch(record("bad-new", "standard", 50), oneImage("bad-new"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("HISTORY_WRITE_FAILED");
    expect(nonQuotaAttempts).toBe(1);
    const page = await db.listHistoryPage({ offset: 0, limit: 10 });
    expect(page.total).toBe(1);
    expect(page.items[0].id).toBe("kept");
    expect(await db.getImageBlob("img-kept")).not.toBeNull();
  });
});

describe("connection lifecycle and memory fallback", () => {
  it("[DATA-08] concurrent createClientDb calls share one open promise and close allows a new connection", async () => {
    const openSpy = vi.spyOn(factory, "open");
    const [a, b] = await Promise.all([
      createClientDb({ indexedDB: factory }),
      createClientDb({ indexedDB: factory }),
    ]);
    track(a);
    track(b);
    expect(a).toBe(b);
    expect(openSpy).toHaveBeenCalledTimes(1);
    a.close();
    const c = await createClientDb({ indexedDB: factory });
    track(c);
    expect(c).not.toBe(a);
    expect(openSpy).toHaveBeenCalledTimes(2);
  });

  it("[DATA-08] versionchange closes the connection, resets the singleton and calls refresh callbacks", async () => {
    const onVersionChange = vi.fn();
    const onRefreshRequired = vi.fn();
    const db = await open({ onVersionChange, onRefreshRequired });
    expect(db.isMemoryFallback()).toBe(false);

    const request = factory.open(DB_NAME, 2);
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onupgradeneeded = () => {};
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("upgrade was blocked"));
    });
    upgraded.close();
    expect(onVersionChange).toHaveBeenCalledWith("blocking");
    expect(onRefreshRequired).toHaveBeenCalledWith("blocking");

    await expect(createClientDb({ indexedDB: factory, memoryFallback: false })).rejects.toBeTruthy();
  });

  it("[DATA-08] a blocked open request calls the refresh callbacks without failing the open", async () => {
    const onVersionChange = vi.fn();
    const onRefreshRequired = vi.fn();
    const wrapped = wrapFactoryWithBlockedEvent(factory);
    const db = await createClientDb({
      indexedDB: wrapped,
      memoryFallback: false,
      onVersionChange,
      onRefreshRequired,
    });
    track(db);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onVersionChange).toHaveBeenCalledWith("blocked");
    expect(onRefreshRequired).toHaveBeenCalledWith("blocked");
  });

  it("[DATA-08] unavailable IndexedDB falls back to memory, reports it, and remains fully usable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const onFallback = vi.fn();
    const db = await createClientDb({ onFallback });
    track(db);
    expect(db.isMemoryFallback()).toBe(true);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(typeof onFallback.mock.calls[0][0]).toBe("string");

    await db.addHistoryBatch(record("mem-1"), oneImage("mem-1"));
    expect((await db.listHistoryPage({ offset: 0, limit: 5 })).total).toBe(1);
    expect(await (await db.getImageBlob("img-mem-1"))?.text()).toBe("full:mem-1");
    expect(await (await db.getThumbBlob("img-mem-1-thumb"))?.text()).toBe("thumb:mem-1");
    const claimed = await db.claimInFlight(claimInput("hash-mem", "mem-owner", 1000));
    expect(claimed.ok).toBe(true);
    expect((await db.listActiveInFlight()).length).toBe(1);
    await db.deleteHistory("mem-1");
    expect(await db.getImageBlob("img-mem-1")).toBeNull();
  });

  it("[DATA-08] a factory whose open throws falls back to memory unless memoryFallback is false", async () => {
    const broken = {
      open() {
        throw new Error("IDB exploded");
      },
    } as unknown as IDBFactory;
    const onFallback = vi.fn();
    const db = await createClientDb({ indexedDB: broken, onFallback });
    track(db);
    expect(db.isMemoryFallback()).toBe(true);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0][0]).toContain("IDB exploded");
    db.close();
    await expect(createClientDb({ indexedDB: broken, memoryFallback: false })).rejects.toThrow("IDB exploded");
  });
});

function wrapFactoryWithBlockedEvent(factoryInstance: IDBFactory): IDBFactory {
  return new Proxy(factoryInstance, {
    get(target, property) {
      if (property === "open") {
        return (...args: unknown[]) => {
          const request = (target.open as unknown as (...a: unknown[]) => IDBOpenDBRequest).apply(target, args);
          queueMicrotask(() => request.dispatchEvent(new IDBVersionChangeEvent("blocked", { newVersion: 2, oldVersion: 1 })));
          return request;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as IDBFactory;
}

describe("legacy v4 migration", () => {
  const NOW = 1_800_000_000_000;

  it("returns zeros and writes a completion marker when no v4 database exists", async () => {
    const progress = vi.fn();
    const result = await migrateLegacyData({ indexedDB: factory, now: NOW, onProgress: progress });
    expect(result).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    expect(progress).not.toHaveBeenCalled();
    expect(await hasLegacyDb(factory)).toBe(false);
    expect(await metaMarker()).toMatchObject({ done: true, migrated: 0, skipped: 0 });
    expect(await migrateLegacyData({ indexedDB: factory, now: NOW })).toEqual({
      migrated: 0,
      skipped: 0,
      remaining: 0,
    });
  });

  it("migrates both modes via the cursor, stores Blob + thumb, deletes old rows and never touches prompt_cache", async () => {
    const standard = legacyHistoryRecord("legacy-standard", 111, "standard-pixel");
    const banana = legacyHistoryRecord("legacy-banana", 222, "banana-pixel", {
      mode: "banana",
      mime: "image/jpeg",
      dataUrl: true,
    });
    await createLegacyDb(factory, {
      history: [standard, banana],
      promptCache: [{ hash: "cached-hash", results: [{ b64_json: "cache-secret" }], createdAt: 1, expiresAt: NOW + 999 }],
    });
    const makeThumb: MakeThumb = vi.fn(async (blob: Blob, mime: string) => {
      const text = await blob.text();
      return new Blob(["thumb|" + mime + "|" + text], { type: "image/png" });
    });
    const progress = vi.fn();
    const reads = spyStoreReads();
    const objectStoreCalls = vi.spyOn(IDBTransaction.prototype, "objectStore");

    const result = await migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb, onProgress: progress });
    expect(result).toEqual({ migrated: 2, skipped: 0, remaining: 0 });
    expect(progress.mock.calls.map((call) => call[0])).toEqual([
      { done: 0, total: 2 },
      { done: 1, total: 2 },
      { done: 2, total: 2 },
    ]);
    for (const spy of reads) {
      for (const ctx of spy.mock.contexts) expect((ctx as IDBObjectStore).name).not.toBe("prompt_cache");
    }
    expect(objectStoreCalls.mock.calls.map((call) => call[0])).not.toContain("prompt_cache");
    expect(makeThumb).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();

    const db = await open();
    const page = await db.listHistoryPage({ offset: 0, limit: 10 });
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.id)).toEqual(["legacy-banana", "legacy-standard"]);
    const storedStandard = page.items.find((item) => item.id === "legacy-standard")!;
    const storedBanana = page.items.find((item) => item.id === "legacy-banana")!;
    expect(storedStandard.mode).toBe("standard");
    expect(storedBanana.mode).toBe("banana");
    expect(storedStandard.createdAt).toBe(111);
    expect(storedStandard.params).toMatchObject({ prompt: "prompt-legacy-standard", model: "gpt-image-2" });
    expect(Object.prototype.hasOwnProperty.call(storedStandard.results[0], "b64_json")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(storedStandard.results[0], "imageUrl")).toBe(false);
    expect(storedStandard.results[0].imageId).toBe("legacy-standard-img-1");
    expect(storedStandard.results[0].thumbId).toBe("legacy-standard-img-1-thumb");
    expect(storedBanana.results[0].imageId).toBe("legacy-banana-img-1");
    expect(await (await db.getImageBlob("legacy-standard-img-1"))?.text()).toBe("standard-pixel");
    expect(await (await db.getThumbBlob("legacy-standard-img-1-thumb"))?.text()).toBe(
      "thumb|image/png|standard-pixel"
    );
    expect(await (await db.getImageBlob("legacy-banana-img-1"))?.text()).toBe("banana-pixel");
    expect(await (await db.getThumbBlob("legacy-banana-img-1-thumb"))?.text()).toBe(
      "thumb|image/jpeg|banana-pixel"
    );
    expect((await rawAll("images")).length).toBe(2);
    expect((await rawAll("thumbs")).length).toBe(2);
    expect(await metaMarker()).toMatchObject({ done: true, at: NOW, migrated: 2, skipped: 0 });

    const legacyState = await readLegacyState(factory);
    expect(legacyState.history).toEqual([]);
    expect(legacyState.promptCache.length).toBe(1);
    expect(legacyState.version).toBe(LEGACY_DB_VERSION);

    const again = await migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb });
    expect(again).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    expect(makeThumb).toHaveBeenCalledTimes(2);
    expect(await metaMarker()).toMatchObject({ migrated: 2, skipped: 0 });
  });

  it("moves only recent pending/polling in_flight rows, strips secrets and leaves a null-owner record for recovery takeover", async () => {
    const fresh = legacyFlight("fresh-pending", "pending", NOW - 60_000);
    const polling = legacyFlight("fresh-polling", "polling", NOW - 1000);
    const boundary = legacyFlight("boundary", "polling", NOW - MAX_LEGACY_INFLIGHT_AGE_MS);
    await createLegacyDb(factory, {
      inFlight: [
        fresh,
        polling,
        boundary,
        legacyFlight("too-old", "pending", NOW - MAX_LEGACY_INFLIGHT_AGE_MS - 1),
        legacyFlight("was-success", "success", NOW - 1000),
        legacyFlight("was-failed", "failed", NOW - 1000),
        legacyFlight("was-cancelled", "cancelled", NOW - 1000),
        legacyFlight("was-abandoned", "abandoned", NOW - 1000),
      ],
    });

    const result = await migrateLegacyData({ indexedDB: factory, now: NOW });
    expect(result).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    const legacyState = await readLegacyState(factory);
    expect(legacyState.inFlight).toEqual([]);

    const db = await open();
    const active = await db.listActiveInFlight(MAX_LEGACY_INFLIGHT_AGE_MS, NOW);
    expect(active.map((item) => item.id).sort()).toEqual(["boundary", "fresh-pending", "fresh-polling"]);
    const stored = active.find((item) => item.id === "fresh-pending")!;
    expect(stored).toMatchObject({
      id: "fresh-pending",
      status: "active",
      leaseOwner: null,
      leaseUntil: NOW + LEASE_MS,
      startedAt: NOW - 60_000,
      updatedAt: NOW - 60_000 + 7,
    });
    expect(stored.tasks[0]).toMatchObject({
      taskId: "old-task-fresh-pending",
      requestId: "old-request-fresh-pending",
      createdAt: NOW - 60_000,
    });
    expect(stored.tasks[0].node).toEqual({
      id: "old-node",
      name: "Old Node",
      baseUrl: "https://legacy.example/v1",
      proxyUrl: "http://localhost:7897",
    });
    const serialized = JSON.stringify(active);
    expect(serialized).not.toContain("apiKey");
    expect(serialized).not.toContain("accessToken");
    expect(serialized).not.toContain("sk-legacy-secret");

    expect(await db.renewLease("fresh-pending", "recovery-a", NOW + 1)).toBe(true);
    expect(await db.renewLease("fresh-pending", "recovery-b", NOW + 2)).toBe(false);
    const afterTakeover = await db.getHistoryRecord("not-there");
    expect(afterTakeover).toBeNull();
    const revived = await db.listActiveInFlight();
    expect(revived.find((item) => item.id === "fresh-pending")?.leaseOwner).toBe("recovery-a");
  });

  it("is resumable and idempotent: an existing v5 id is skipped and only its old row is removed", async () => {
    const db = await open();
    await db.addHistoryBatch(record("already", "banana", 999), oneImage("already"));
    await createLegacyDb(factory, {
      history: [
        legacyHistoryRecord("already", 500, "stale-copy"),
        legacyHistoryRecord("new-one", 600, "new-copy"),
      ],
    });
    const makeThumb: MakeThumb = vi.fn(async (blob: Blob) => new Blob(["t:" + (await blob.text())]));
    const lockRequest = vi.fn(async (name: string, options: unknown, callback: (lock: unknown) => Promise<void>) => {
      void name;
      void options;
      return callback({ name: "image-gen-migrate" });
    });
    vi.stubGlobal("navigator", { locks: { request: lockRequest } });

    const firstPromise = migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb });
    const secondPromise = migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb });
    expect(secondPromise).toBe(firstPromise);
    expect(await firstPromise).toEqual({ migrated: 1, skipped: 1, remaining: 0 });
    expect(lockRequest).toHaveBeenCalledTimes(1);
    expect(lockRequest).toHaveBeenCalledWith("image-gen-migrate", { ifAvailable: true }, expect.any(Function));
    expect(makeThumb).toHaveBeenCalledTimes(1);

    expect(await (await db.getImageBlob("img-already"))?.text()).toBe("full:already");
    expect(await db.getImageBlob("already-img-1")).toBeNull();
    expect(await db.getHistoryRecord("already")).toMatchObject({ id: "already", createdAt: 999, mode: "banana" });
    expect(await db.getHistoryRecord("new-one")).toMatchObject({ id: "new-one", createdAt: 600 });
    expect((await readLegacyState(factory)).history).toEqual([]);
    expect(await metaMarker()).toMatchObject({ done: true, migrated: 1, skipped: 1 });

    const again = await migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb });
    expect(again).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    expect(makeThumb).toHaveBeenCalledTimes(1);
    expect(await metaMarker()).toMatchObject({ migrated: 1, skipped: 1 });
  });

  it("pauses on quota, leaves the unconverted old rows and returns remaining, then resumes without a marker", async () => {
    await createLegacyDb(factory, {
      history: [
        legacyHistoryRecord("mig-a", 100, "a-pixel"),
        legacyHistoryRecord("mig-b", 200, "b-pixel"),
        legacyHistoryRecord("mig-c", 300, "c-pixel"),
      ],
    });
    const makeThumb: MakeThumb = vi.fn(async (blob: Blob) => new Blob(["t:" + (await blob.text())]));
    let failures = 0;
    spyStorePut((store, value) => {
      if (store.transaction.db.name !== DB_NAME || store.name !== "history") return null;
      if ((value as Record<string, unknown>).id !== "mig-b") return null;
      failures += 1;
      return new DOMException("quota during migration", "QuotaExceededError");
    });

    const paused = await migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb });
    expect(paused).toEqual({ migrated: 1, skipped: 0, remaining: 2 });
    expect(failures).toBe(1);
    expect(await metaMarker()).toBeUndefined();
    const remaining = await readLegacyState(factory);
    expect(remaining.history.map((item) => item.id).sort()).toEqual(["mig-b", "mig-c"]);
    const partial = await open();
    expect(await partial.getHistoryRecord("mig-a")).not.toBeNull();
    expect(await partial.getHistoryRecord("mig-b")).toBeNull();
    expect(await partial.getHistoryRecord("mig-c")).toBeNull();

    vi.restoreAllMocks();
    const resumed = await migrateLegacyData({ indexedDB: factory, now: NOW + 1000, makeThumb });
    expect(resumed).toEqual({ migrated: 2, skipped: 0, remaining: 0 });
    expect((await readLegacyState(factory)).history).toEqual([]);
    expect(await metaMarker()).toMatchObject({ done: true, migrated: 2, skipped: 0 });
    expect((await partial.listHistoryPage({ offset: 0, limit: 10 })).total).toBe(3);
  });

  it("migrates rows seeded after a completed run without repeating earlier rows", async () => {
    await createLegacyDb(factory, { history: [legacyHistoryRecord("catch-one", 10, "one")] });
    const makeThumb: MakeThumb = vi.fn(async (blob: Blob) => new Blob(["t:" + (await blob.text())]));
    expect(await migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb })).toEqual({
      migrated: 1,
      skipped: 0,
      remaining: 0,
    });
    await seedLegacyDb(factory, { history: [legacyHistoryRecord("catch-two", 20, "two")] });
    const progress = vi.fn();
    expect(
      await migrateLegacyData({ indexedDB: factory, now: NOW + 500, makeThumb, onProgress: progress })
    ).toEqual({ migrated: 1, skipped: 0, remaining: 0 });
    expect(progress.mock.calls.map((call) => call[0])).toEqual([
      { done: 0, total: 1 },
      { done: 1, total: 1 },
    ]);
    expect(makeThumb).toHaveBeenCalledTimes(2);
    expect(await metaMarker()).toMatchObject({ done: true, migrated: 2, skipped: 0 });
    const page = await (await open()).listHistoryPage({ offset: 0, limit: 10 });
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.id)).toEqual(["catch-two", "catch-one"]);
  });

  it("migrates legacy referenceCount without copying legacy data URLs into v5", async () => {
    await createLegacyDb(factory, {
      history: [
        legacyHistoryRecord("legacy-refs", 44, "with-refs", {
          references: ["data:image/png;base64,AAAA", "data:image/jpeg;base64,BBBB"],
        }),
      ],
    });
    const makeThumb: MakeThumb = vi.fn(async () => new Blob(["tiny-thumb"]));
    expect(await migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb })).toEqual({
      migrated: 1,
      skipped: 0,
      remaining: 0,
    });
    const stored = await (await open()).getHistoryRecord("legacy-refs");
    expect(stored?.referenceCount).toBe(2);
    expect(stored?.params.images).toBeUndefined();
    expect(stored?.params.prompt).toBe("prompt-legacy-refs");
    expect(JSON.stringify(stored)).not.toContain("data:image");
    expect(JSON.stringify(stored)).not.toContain("AAAA");
  });

  it("reports a non-zero remaining count when quota fails during legacy in-flight migration", async () => {
    await createLegacyDb(factory, {
      history: [legacyHistoryRecord("flight-quota-history", 1, "history")],
      inFlight: [legacyFlight("flight-quota", "pending", NOW - 1000)],
    });
    let failed = false;
    const puts = spyStorePut((store) => {
      if (store.name === "in_flight" && !failed) {
        failed = true;
        return new DOMException("full", "QuotaExceededError");
      }
      return null;
    });

    const first = await migrateLegacyData({ indexedDB: factory, now: NOW });
    expect(first).toMatchObject({ migrated: 1, skipped: 0 });
    expect(first.remaining).toBeGreaterThan(0);
    expect(await metaMarker()).toBeUndefined();
    const legacyAfterPause = await readLegacyState(factory);
    expect(legacyAfterPause.history).toEqual([]);
    expect(legacyAfterPause.inFlight.map((row) => row.id)).toEqual(["flight-quota"]);
    expect(await (await open()).listActiveInFlight(MAX_LEGACY_INFLIGHT_AGE_MS, NOW)).toHaveLength(0);

    puts.mockRestore();
    const resumed = await migrateLegacyData({ indexedDB: factory, now: NOW + 5000 });
    expect(resumed).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    expect((await readLegacyState(factory)).inFlight).toEqual([]);
    const active = await (await open()).listActiveInFlight(MAX_LEGACY_INFLIGHT_AGE_MS, NOW + 5000);
    expect(active.map((record) => record.id)).toEqual(["flight-quota"]);
    // A quota-paused run does not write a marker; the completing run counts only what it migrated.
    expect(await metaMarker()).toMatchObject({ done: true, migrated: 0, skipped: 0 });
  });

  it("does not carry migration factory or thumbnailer dependencies into later calls", async () => {
    const otherFactory = new IDBFactory();
    const makeThumbA: MakeThumb = vi.fn(async () => new Blob(["thumb-from-a"]));
    await createLegacyDb(factory, { history: [legacyHistoryRecord("leak-a", 1, "a")] });
    await migrateLegacyData({ indexedDB: factory, now: NOW, makeThumb: makeThumbA });
    expect(makeThumbA).toHaveBeenCalledTimes(1);

    await seedLegacyDb(factory, { history: [legacyHistoryRecord("leak-a-2", 2, "a2")] });
    vi.stubGlobal("indexedDB", undefined);
    expect(await migrateLegacyData({ now: NOW })).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    vi.unstubAllGlobals();
    expect((await readLegacyState(factory)).history.map((row) => row.id)).toContain("leak-a-2");

    await createLegacyDb(otherFactory, { history: [legacyHistoryRecord("leak-b", 3, "b")] });
    expect(await migrateLegacyData({ indexedDB: otherFactory, now: NOW })).toEqual({
      migrated: 1,
      skipped: 0,
      remaining: 0,
    });
    expect(makeThumbA).toHaveBeenCalledTimes(1);
    const otherDb = await track(await createClientDb({ indexedDB: otherFactory }));
    expect((await otherDb.getHistoryRecord("leak-b"))?.results[0].thumbId).toBeUndefined();
  });
});

function legacyHistoryRecord(
  id: string,
  createdAt: number,
  content: string,
  options: {
    mode?: "standard" | "banana";
    dataUrl?: boolean;
    mime?: string;
    references?: string[];
  } = {}
): LegacyHistorySeed {
  const mime = options.mime ?? "image/png";
  const encoded = Buffer.from(content, "utf8").toString("base64");
  const seed: LegacyHistorySeed = {
    id,
    params: { prompt: "prompt-" + id, model: "gpt-image-2", size: "1:1", quality: "1k" },
    results: [
      {
        id: "legacy-result-" + id,
        b64_json: options.dataUrl ? "data:" + mime + ";base64," + encoded : encoded,
        imageUrl: "https://legacy.invalid/" + id + ".png",
        mime,
        prompt: "prompt-" + id,
        model: "gpt-image-2",
        size: "1:1",
        createdAt,
      },
    ],
    createdAt,
  };
  if (options.mode) seed.mode = options.mode;
  if (options.references) seed.params.images = options.references;
  return seed;
}

function legacyFlight(id: string, status: string, startedAt: number): LegacyInFlightSeed {
  const task = {
    id: "old-" + id,
    batchId: "old-batch-" + id,
    slot: 0,
    prompt: "old prompt " + id,
    model: "gpt-image-2",
    size: "1024x1024",
    quality: "high",
    compareGroup: "old-group",
    taskId: "old-task-" + id,
    requestId: "old-request-" + id,
    createdAt: startedAt,
    node: {
      id: "old-node",
      name: "Old Node",
      baseUrl: "https://legacy.example/v1",
      apiKey: "sk-legacy-secret",
      proxyUrl: "http://localhost:7897",
    },
    apiKey: "top-level-apiKey-should-not-survive",
    accessToken: "top-level-token-should-not-survive",
  };
  return {
    id,
    promptHash: "old-hash-" + id,
    promptPreview: "old preview " + id,
    status,
    taskId: "old-task-" + id,
    startedAt,
    updatedAt: startedAt + 7,
    tasks: [task],
  };
}

async function openMemoryDb(extra: ClientDbDeps = {}): Promise<ClientDb> {
  return track(await createClientDb({ indexedDB: factory, memoryFallback: true, ...extra }));
}

describe("db-edge: memory fallback parity", () => {
  it("memory selection, missing factory rejection and callback failures are contained", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await expect(createClientDb({ memoryFallback: false })).rejects.toThrow();
    const onFallback = vi.fn();
    const a = track(await createClientDb({ onFallback }));
    expect(a.isMemoryFallback()).toBe(true);
    expect(onFallback).toHaveBeenCalledWith("IndexedDB 不可用");
    a.close();
    a.close();
    const b = track(await createClientDb({ memoryFallback: true }));
    expect(b).not.toBe(a);
    b.close();
    const thrown = track(await createClientDb({ onFallback: () => { throw new Error("callback boom"); } }));
    expect(thrown.isMemoryFallback()).toBe(true);
    thrown.close();
  });

  it("listHistoryPage normalizes limit/offset for both backends and paginates by mode", async () => {
    const dbs = [await open(), await openMemoryDb()];
    for (const db of dbs) {
      await db.addHistoryBatch(record("s1", "standard", 10), oneImage("s1"));
      await db.addHistoryBatch(record("b1", "banana", 15), oneImage("b1"));
      await db.addHistoryBatch(record("s2", "standard", 20), oneImage("s2"));
      await db.addHistoryBatch(record("b2", "banana", 25), oneImage("b2"));
      await db.addHistoryBatch(record("s3", "standard", 30), oneImage("s3"));
      expect((await db.listHistoryPage({ offset: 0, limit: 10 })).items.map((r) => r.id)).toEqual(["s3", "b2", "s2", "b1", "s1"]);
      expect((await db.listHistoryPage({ offset: 0, limit: Number.POSITIVE_INFINITY })).items).toEqual([]);
      expect((await db.listHistoryPage({ offset: 0, limit: Number.NaN })).items).toEqual([]);
      expect((await db.listHistoryPage({ offset: 0, limit: -3 })).items).toEqual([]);
      expect((await db.listHistoryPage({ offset: 0, limit: 2.9 })).items.map((r) => r.id)).toEqual(["s3", "b2"]);
      expect((await db.listHistoryPage({ offset: Number.NaN, limit: 10 })).items.map((r) => r.id)).toEqual(["s3", "b2", "s2", "b1", "s1"]);
      expect((await db.listHistoryPage({ offset: -5, limit: 2 })).items.map((r) => r.id)).toEqual(["s3", "b2"]);
      expect((await db.listHistoryPage({ offset: 1.9, limit: 1.9 })).items.map((r) => r.id)).toEqual(["b2"]);
      expect((await db.listHistoryPage({ offset: Number.POSITIVE_INFINITY, limit: 2 })).items.map((r) => r.id)).toEqual(["s3", "b2"]);
      expect((await db.listHistoryPage({ mode: "standard", offset: 1, limit: 1 })).items.map((r) => r.id)).toEqual(["s2"]);
      expect((await db.listHistoryPage({ mode: "banana", offset: 1, limit: 10 })).items.map((r) => r.id)).toEqual(["b1"]);
      expect((await db.listHistoryPage({ mode: "standard", offset: 0, limit: Number.NaN })).items).toEqual([]);
      expect((await db.listHistoryPage({ mode: "banana", offset: 0, limit: 10 })).total).toBe(2);
      expect((await db.listHistoryPage({ offset: 99, limit: 10 })).items).toEqual([]);
    }
  });

  it("memory history CRUD clones values, overwrites same ids and clears by mode", async () => {
    const db = await openMemoryDb();
    await db.addHistoryBatch(record("mem-a", "standard", 5), oneImage("mem-a"));
    await db.addHistoryBatch(record("mem-b", "standard", 5), oneImage("mem-b"));
    expect((await db.listHistoryPage({ offset: 0, limit: 10 })).items.map((r) => r.id)).toEqual(["mem-b", "mem-a"]);
    const got = await db.getHistoryRecord("mem-a");
    expect(got?.id).toBe("mem-a");
    if (got) got.params.prompt = "mutated";
    expect((await db.getHistoryRecord("mem-a"))?.params.prompt).toBe("prompt mem-a");
    expect(await db.getHistoryRecord("nope")).toBeNull();
    expect(await (await db.getImageBlob("img-mem-a"))?.text()).toBe("full:mem-a");
    expect(await db.getImageBlob("nope")).toBeNull();
    expect(await (await db.getThumbBlob("img-mem-a-thumb"))?.text()).toBe("thumb:mem-a");
    expect(await db.getThumbBlob("nope")).toBeNull();
    await db.deleteHistory("nope");
    await db.addHistoryBatch(record("mem-over", "banana", 9), oneImage("mem-over"));
    const overwrite = record("mem-over", "standard", 11);
    overwrite.results[0].imageId = "img-mem-over-2";
    overwrite.results[0].thumbId = "img-mem-over-2-thumb";
    await db.addHistoryBatch(overwrite, oneImage("mem-over-2"));
    expect(await db.getImageBlob("img-mem-over")).toBeNull();
    expect(await (await db.getImageBlob("img-mem-over-2"))?.text()).toBe("full:mem-over-2");
    expect((await db.getHistoryRecord("mem-over"))?.mode).toBe("standard");
    await db.addHistoryBatch(record("mem-clear", "banana", 12), oneImage("mem-clear"));
    await db.clearHistory("banana");
    expect(await db.getHistoryRecord("mem-clear")).toBeNull();
    expect(await db.getHistoryRecord("mem-a")).not.toBeNull();
    await db.clearHistory("banana");
    await db.deleteHistory("mem-a");
    expect(await db.getHistoryRecord("mem-a")).toBeNull();
    expect(await db.getImageBlob("img-mem-a")).toBeNull();
    await db.clearHistory();
    expect((await db.listHistoryPage({ offset: 0, limit: 10 })).total).toBe(0);
    await db.clearHistory();
    const partial = record("mem-partial");
    (partial as unknown as { results: unknown }).results = [{}, { imageId: "", thumbId: "" }];
    await db.addHistoryBatch(partial, {});
    await db.deleteHistory("mem-partial");
    expect(await db.getHistoryRecord("mem-partial")).toBeNull();
    const internal = db as unknown as { histories: Map<string, HistoryRecordV5> };
    internal.histories.set("weird", { ...record("weird"), results: undefined as never });
    await db.deleteHistory("weird");
    expect(await db.getHistoryRecord("weird")).toBeNull();
  });

  it("memory evicts oldest banana records and clones without structuredClone", async () => {
    vi.stubGlobal("structuredClone", undefined);
    const db = await openMemoryDb();
    const seed = record("cloned-mode");
    seed.params = { prompt: "cloned", count: 3, flag: true, list: [1, { nested: "x" }, [2]], nothing: null } as unknown as typeof seed.params;
    await db.addHistoryBatch(seed, oneImage("cloned-mode"));
    expect((await db.getHistoryRecord("cloned-mode"))?.params).toEqual(seed.params);
    await db.addHistoryBatch(record("standard-stays", "standard", 3), oneImage("standard-stays"));
    for (let i = 0; i < 21; i += 1) {
      const id = "edge-banana-" + String(i).padStart(2, "0");
      await db.addHistoryBatch(record(id, "banana", 42), oneImage(id));
    }
    expect(await db.getHistoryRecord("edge-banana-00")).toBeNull();
    expect(await db.getHistoryRecord("edge-banana-01")).not.toBeNull();
    expect(await db.getHistoryRecord("edge-banana-20")).not.toBeNull();
    expect((await db.listHistoryPage({ mode: "banana", offset: 0, limit: 100 })).total).toBe(MAX_BANANA_HISTORY_RECORDS);
    expect(await db.getHistoryRecord("standard-stays")).not.toBeNull();
  });

  it("memory in-flight claim/lease/update/release/recovery branches", async () => {
    let now = 1000;
    const db = await openMemoryDb({ now: () => now });
    const longPreview = "提示词 ".repeat(30);
    const claimed = await db.claimInFlight(claimInput("mem-hash-1", "owner-a", 1000, {
      id: "mem-flight-1", leaseMs: 5000, promptPreview: longPreview, historyId: "mem-history",
      tasks: [{ ...makeTasks()[0], node: null }, makeTasks({ id: "task-2", slot: 1 })[0]],
    }));
    expect(claimed).toEqual({ ok: true, id: "mem-flight-1" });
    const active = await db.listActiveInFlight();
    expect(active).toHaveLength(1);
    expect(active[0].promptPreview).toBe(longPreview.slice(0, 40));
    expect(active[0]).toMatchObject({ leaseOwner: "owner-a", leaseUntil: 6000, startedAt: 1000, updatedAt: 1000, historyId: "mem-history" });
    expect(active[0].tasks[0].node).toBeNull();
    expect(await db.claimInFlight(claimInput("mem-hash-1", "owner-b", 1100, { id: "mem-flight-other" }))).toEqual({ ok: false, busy: { startedAt: 1000, promptPreview: longPreview.slice(0, 40) } });
    expect(await db.claimInFlight(claimInput("mem-hash-other", "owner-b", 1100, { id: "mem-flight-1" }))).toEqual({ ok: false, busy: { startedAt: 1000, promptPreview: longPreview.slice(0, 40) } });
    expect(await db.claimInFlight(claimInput("mem-hash-2", "owner-b", 1200, { id: "mem-flight-2", tasks: undefined as unknown as InFlightTask[] }))).toEqual({ ok: true, id: "mem-flight-2" });
    expect((await db.listActiveInFlight()).find((r) => r.id === "mem-flight-2")?.tasks).toEqual([]);
    expect(await db.renewLease("missing-flight", "owner-a", 1300)).toBe(false);
    expect(await db.renewLease("mem-flight-1", "intruder", 1300)).toBe(false);
    expect(await db.renewLease("mem-flight-1", "owner-a", 1300)).toBe(true);
    expect((await db.listActiveInFlight()).find((r) => r.id === "mem-flight-1")?.leaseUntil).toBe(1300 + LEASE_MS);
    expect(await db.renewLease("mem-flight-1", "intruder", 1300 + LEASE_MS)).toBe(true);
    const inner = db as unknown as { inFlight: Map<string, InFlightV5> };
    inner.inFlight.get("mem-flight-2")!.leaseOwner = null;
    expect(await db.renewLease("mem-flight-2", "owner-c", 1300 + LEASE_MS)).toBe(true);
    expect(await db.markStaleAbandoned(1300 + LEASE_MS * 2)).toBe(2);
    expect(await db.listActiveInFlight()).toEqual([]);
    expect(await db.markStaleAbandoned(1300 + LEASE_MS * 2)).toBe(0);
    expect(await db.renewLease("mem-flight-1", "owner-z", 300000)).toBe(false);
    expect(await db.claimInFlight(claimInput("mem-hash-3", "owner-d", 300000, { id: "mem-flight-1" }))).toEqual({ ok: true, id: "mem-flight-1" });
    expect((await db.listActiveInFlight()).find((r) => r.id === "mem-flight-1")?.historyId).toBeUndefined();
    const auto = await db.claimInFlight(claimInput("mem-hash-4", "owner-d", 300000));
    expect(auto.ok).toBe(true);
    now = 2222;
    expect(await db.updateInFlight("ghost-flight", "owner-d", {})).toBe(false);
    expect(await db.updateInFlight("mem-flight-1", "wrong-owner", {})).toBe(false);
    expect(await db.updateInFlight("mem-flight-1", "owner-d", { promptPreview: "updated preview" })).toBe(true);
    let rec = (await db.listActiveInFlight()).find((r) => r.id === "mem-flight-1")!;
    expect(rec.promptPreview).toBe("updated preview");
    expect(rec.updatedAt).toBe(2222);
    expect(await db.updateInFlight("mem-flight-1", "owner-d", { updatedAt: 999 })).toBe(true);
    rec = (await db.listActiveInFlight()).find((r) => r.id === "mem-flight-1")!;
    expect(rec.updatedAt).toBe(999);
    expect(await db.updateInFlight("mem-flight-1", "owner-d", { historyId: "late-history" })).toBe(true);
    rec = (await db.listActiveInFlight()).find((r) => r.id === "mem-flight-1")!;
    expect(rec.historyId).toBe("late-history");
    expect(await db.updateInFlight("mem-flight-1", "owner-d", (r) => ({ ...r, tasks: makeTasks({ id: "task-fn" }) }))).toBe(true);
    rec = (await db.listActiveInFlight()).find((r) => r.id === "mem-flight-1")!;
    expect(rec.tasks[0].id).toBe("task-fn");
    await db.releaseInFlight("ghost-flight", "owner-d");
    await db.releaseInFlight("mem-flight-1", "wrong-owner");
    expect((await db.listActiveInFlight()).some((r) => r.id === "mem-flight-1")).toBe(true);
    await db.releaseInFlight("mem-flight-1", "owner-d", "ignored-history");
    expect((await db.listActiveInFlight()).some((r) => r.id === "mem-flight-1")).toBe(false);
  });

  it("memory claim sorting, listActiveInFlight ordering/filter and stale marking", async () => {
    const db = await openMemoryDb({ now: () => 1500 });
    for (const id of ["z", "a", "m"]) await db.claimInFlight(claimInput("share-" + id, "o", 1000, { id }));
    for (const id of ["z", "a", "m"]) await db.updateInFlight(id, "o", { promptHash: "shared" });
    expect(await db.claimInFlight(claimInput("shared", "o2", 1100))).toEqual({ ok: false, busy: { startedAt: 1000, promptPreview: "提示词 share-a" } });
    await db.claimInFlight(claimInput("latehash", "o", 2000, { id: "latest" }));
    await db.updateInFlight("latest", "o", { promptHash: "shared" });
    expect(await db.claimInFlight(claimInput("shared", "o2", 2100))).toEqual({ ok: false, busy: { startedAt: 2000, promptPreview: "提示词 latehash" } });

    const db2 = track(await createClientDb({ indexedDB: new IDBFactory(), memoryFallback: true, now: () => 1500 }));
    const seeds: Array<[string, number]> = [["z", 1000], ["a", 1000], ["m", 1000], ["early", 500], ["late", 2000]];
    for (const [id, t] of seeds) await db2.claimInFlight(claimInput("sort-" + id, "o", t, { id }));
    expect((await db2.listActiveInFlight()).map((r) => r.id)).toEqual(["early", "a", "m", "z", "late"]);
    expect((await db2.listActiveInFlight(1000, 2000)).map((r) => r.id)).toEqual(["a", "m", "z", "late"]);
    expect((await db2.listActiveInFlight(1000)).map((r) => r.id)).toEqual(["early", "a", "m", "z", "late"]);
    expect(await db2.markStaleAbandoned(91000)).toBe(4);
    expect((await db2.listActiveInFlight()).map((r) => r.id)).toEqual(["late"]);
    expect(await db2.markStaleAbandoned(91000)).toBe(0);
  });

  it("isQuotaError walks nested errors and errorText handles odd throws", async () => {
    expect(isQuotaError({ error: { code: "22" } })).toBe(true);
    expect(isQuotaError({ errors: [{ name: "Error" }, { code: 1014 }] })).toBe(true);
    expect(isQuotaError({ cause: { error: { errors: [{ code: "1014" }] } } })).toBe(true);
    expect(isQuotaError({ errors: [] })).toBe(false);
    expect(isQuotaError({ error: null })).toBe(false);
    expect(isQuotaError(undefined)).toBe(false);
    expect(isQuotaError({ code: 23 })).toBe(false);
    const db = await openMemoryDb();
    const bad = record("bad-shape");
    (bad as unknown as { results: unknown }).results = { map() { throw new Error(""); } };
    await expect(db.addHistoryBatch(bad, {})).rejects.toMatchObject({ code: "HISTORY_WRITE_FAILED", message: expect.stringContaining("Error") });
    const bad2 = record("bad-shape-2");
    (bad2 as unknown as { results: unknown }).results = { map() { throw "plain text"; } };
    await expect(db.addHistoryBatch(bad2, {})).rejects.toMatchObject({ code: "HISTORY_WRITE_FAILED", message: expect.stringContaining("plain text") });
    const bad3 = record("bad-shape-3");
    (bad3 as unknown as { results: unknown }).results = { map() { throw null; } };
    await expect(db.addHistoryBatch(bad3, {})).rejects.toMatchObject({ code: "HISTORY_WRITE_FAILED", message: expect.stringContaining("null") });
  });
});

describe("db-edge: rounding out branches", () => {
  it("idb claim sort ties, same-id busy, listActive sorting/filtering and missing delete", async () => {
    const db = await open();
    for (const id of ["z", "a", "m"]) await db.claimInFlight(claimInput("idb-share-" + id, "o", 1000, { id }));
    for (const id of ["z", "a", "m"]) await db.updateInFlight(id, "o", { promptHash: "idb-shared" });
    expect(await db.claimInFlight(claimInput("idb-shared", "o2", 1100))).toEqual({ ok: false, busy: { startedAt: 1000, promptPreview: "提示词 idb-share-a" } });
    expect(await db.claimInFlight(claimInput("idb-different", "o2", 1100, { id: "a" }))).toEqual({ ok: false, busy: { startedAt: 1000, promptPreview: "提示词 idb-share-a" } });
    await db.claimInFlight(claimInput("idb-latehash", "o", 2000, { id: "latest" }));
    await db.updateInFlight("latest", "o", { promptHash: "idb-shared" });
    expect(await db.claimInFlight(claimInput("idb-shared", "o2", 2100))).toEqual({ ok: false, busy: { startedAt: 2000, promptPreview: "提示词 idb-latehash" } });
    expect((await db.listActiveInFlight()).map((r) => r.id)).toEqual(["a", "m", "z", "latest"]);
    expect((await db.listActiveInFlight(500, 2000)).map((r) => r.id)).toEqual(["latest"]);
    expect(await db.markStaleAbandoned(91000)).toBe(3);
    expect((await db.listActiveInFlight()).map((r) => r.id)).toEqual(["latest"]);
    await db.deleteHistory("never-existed");
  });

  it("idb prepareBatch handles null params, thumb fallbacks and odd prototypes", async () => {
    const db = await open();
    const odd = record("odd-params");
    odd.params = null as never;
    odd.results = [{ ...odd.results[0], thumbId: undefined }];
    const oddImage = oneImage("odd-params");
    oddImage["img-odd-params"].mime = "";
    oddImage["img-odd-params"].thumb = new Blob([], { type: "" });
    await db.addHistoryBatch(odd, oddImage);
    const oddSaved = await db.getHistoryRecord("odd-params");
    expect(oddSaved?.referenceCount).toBe(0);
    expect(oddSaved?.results[0].thumbId).toBe("img-odd-params-thumb");
    expect(await db.getThumbBlob("img-odd-params-thumb")).not.toBeNull();

    const proto = record("protos");
    proto.params = { ...proto.params, map: new Map([["a", 1]]), bare: Object.create(null) } as never;
    await db.addHistoryBatch(proto, oneImage("protos"));
    const saved = await db.getHistoryRecord("protos");
    expect(saved?.params.map instanceof Map).toBe(true);
  });

  it("idb deleteMedia tolerates raw records without results or media ids", async () => {
    const db = await open();
    const raw = db as unknown as { rawDb: { put(store: string, value: unknown): Promise<unknown> } };
    await raw.rawDb.put("history", { ...record("raw-noresults"), results: undefined });
    await db.deleteHistory("raw-noresults");
    expect(await db.getHistoryRecord("raw-noresults")).toBeNull();
    await raw.rawDb.put("history", { ...record("raw-emptymedia"), results: [{ imageId: "", thumbId: "" }] });
    await db.deleteHistory("raw-emptymedia");
    expect(await db.getHistoryRecord("raw-emptymedia")).toBeNull();
  });

  it("idb randomId fallback works without crypto.randomUUID", async () => {
    vi.stubGlobal("crypto", {});
    const db = await open();
    const r = await db.claimInFlight(claimInput("noid", "o", 1000, { id: undefined }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.id).toMatch(/^flight-/);
  });

  it("legacy migration on a v4 database without object stores writes the marker", async () => {
    await open();
    await new Promise<void>((resolve, reject) => {
      const r = factory.open(LEGACY_DB_NAME, LEGACY_DB_VERSION);
      r.onupgradeneeded = () => {};
      r.onsuccess = () => { r.result.close(); resolve(); };
      r.onerror = () => reject(r.error);
    });
    const result = await migrateLegacyData({ indexedDB: factory, now: 123 });
    expect(result).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    expect(await hasLegacyDb(factory)).toBe(true);
    expect(await metaMarker()).toMatchObject({ done: true, migrated: 0, skipped: 0 });
    expect((await metaMarker() as { at: number }).at).toBe(123);
  });

  it("legacy conversion tolerates malformed results and legacy in-flight rows", async () => {
    const now = 1_000_000;
    const db = await open();
    await db.claimInFlight(claimInput("already-hash", "orig-owner", 1000, { id: "existing-flight" }));
    const history = {
      id: "odd-legacy", createdAt: 55, params: null, mode: "weird",
      results: [
        { mime: "" },
        { b64_json: "data:image/png;base64", mime: "image/png" },
        { b64_json: "data:image/png,AAAA", mime: "image/png" },
        { b64_json: "data:;base64,AAAA", mime: "image/png" },
        { b64_json: "data:image/jpeg;base64, /9j/\nAA==", mime: 9 },
        { b64_json: "%%%", mime: "image/jpeg" },
      ],
    } as unknown as LegacyHistorySeed;
    const inFlight = [
      { id: "old-bad-start", promptHash: "bh", promptPreview: "bp", status: "pending", startedAt: "bad", updatedAt: 1 },
      { id: "old-minimal", status: "pending", startedAt: now - 1000 },
      { id: "existing-flight", promptHash: "legacy-hash", promptPreview: "legacy preview", status: "pending", startedAt: now - 2000, updatedAt: "not-number" },
    ] as unknown as LegacyInFlightSeed[];
    await seedLegacyDb(factory, { history: [history], inFlight });
    const result = await migrateLegacyData({ indexedDB: factory, now });
    expect(result).toEqual({ migrated: 1, skipped: 0, remaining: 0 });
    const saved = await db.getHistoryRecord("odd-legacy");
    expect(saved?.mode).toBe("standard");
    expect(saved?.referenceCount).toBe(0);
    expect(saved?.results).toHaveLength(6);
    expect(saved?.results[2].thumbId).toBeUndefined();
    expect((await db.getImageBlob("odd-legacy-img-4"))?.type).toBe("image/png");
    expect((await db.getImageBlob("odd-legacy-img-5"))?.type).toBe("image/jpeg");
    const flights = await db.listActiveInFlight(undefined, now + 1);
    expect(flights.find((f) => f.id === "existing-flight")?.promptHash).toBe("already-hash");
    const minimal = flights.find((f) => f.id === "old-minimal");
    expect(minimal).toMatchObject({ promptHash: "old-minimal", promptPreview: "", leaseOwner: null });
    expect(minimal?.updatedAt).toBe(now - 1000);
  });

  it("migrateLegacyData overload forms and memory db guard are accepted", async () => {
    const f1 = new IDBFactory();
    expect(await migrateLegacyData(() => {}, f1)).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    expect(await migrateLegacyData(() => {}, (async () => undefined) as unknown as MakeThumb)).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    const f3 = new IDBFactory();
    const progress = vi.fn();
    expect(await migrateLegacyData(progress, { indexedDB: f3, now: 777 })).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    expect(progress).not.toHaveBeenCalled();
    const f4 = new IDBFactory();
    expect(await migrateLegacyData({ indexedDB: f4, now: () => 888 })).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    const f5 = new IDBFactory();
    const mem = track(await createClientDb({ indexedDB: f5, memoryFallback: true }));
    expect(await migrateLegacyData({ indexedDB: f5, now: () => 999, db: mem })).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
  });

  it("historyWriteError preserves same-code ApiError and stringifies odd message objects", async () => {
    const db = await openMemoryDb();
    const own = new ApiError("HISTORY_WRITE_FAILED");
    const b1 = record("rethrow");
    (b1 as unknown as { results: unknown }).results = { map() { throw own; } };
    await expect(db.addHistoryBatch(b1, {})).rejects.toBe(own);
    const b2 = record("object-msg");
    (b2 as unknown as { results: unknown }).results = { map() { throw { message: 42 }; } };
    await expect(db.addHistoryBatch(b2, {})).rejects.toMatchObject({ code: "HISTORY_WRITE_FAILED", message: expect.stringContaining("[object Object]") });
  });
});
