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

  it("notifies onInFlightImported after importing legacy in-flight rows", async () => {
    await createLegacyDb(factory, {
      inFlight: [legacyFlight("fresh-one", "pending", NOW - 1000)],
    });
    const counts: number[] = [];
    const result = await migrateLegacyData({
      indexedDB: factory,
      now: NOW,
      onInFlightImported: (count) => {
        counts.push(count);
      },
    });
    expect(result).toEqual({ migrated: 0, skipped: 0, remaining: 0 });
    expect(counts).toEqual([1]);

    const again: number[] = [];
    await migrateLegacyData({
      indexedDB: factory,
      now: NOW,
      onInFlightImported: (count) => {
        again.push(count);
      },
    });
    expect(again).toEqual([]);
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
