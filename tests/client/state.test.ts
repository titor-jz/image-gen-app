// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, EMPTY_OPTIMIZE_CONFIG, createStorage, type ApiProfile, type AppSettings } from "@/lib/client/storage";
import { prepareReference, type PreparedReference } from "@/lib/client/images";
import type { HistoryRecordV5, ResultMeta } from "@/lib/client/db";
import type { AspectRatio, OutputFormat, Quality } from "@/lib/core/rules";
import {
  hydrateStores, resetStoresForTests, whenHydrated,
  useConfigStore, useSettingsStore, useTaskStore,
  selectPrompt, selectResults, selectSettingsSummary, selectResultById, selectTasksByBatch, selectTaskSummary,
  type ClientResult, type GenTask,
} from "@/lib/client/state";
import { memoryStorage } from "../helpers/memory-storage";

vi.mock("@/lib/client/images", () => ({ prepareReference: vi.fn() }));

const prepareMock = vi.mocked(prepareReference);

function makeProfile(id: string, overrides: Partial<ApiProfile> = {}): ApiProfile {
  return { id, name: "Profile " + id, baseUrl: "https://" + id + ".example/v1", apiKey: "key-" + id, proxyUrl: "", ...overrides };
}
function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}
function makeMeta(id: string): ResultMeta {
  return { id, imageId: "image-" + id, mime: "image/png", prompt: "p", model: "gpt-image-2", size: "auto", createdAt: 1 };
}
function makeResult(id: string): ClientResult {
  return { ...makeMeta(id), blob: new Blob(["img"], { type: "image/png" }) };
}
function makeTask(id: string, overrides: Partial<GenTask> = {}): GenTask {
  return { id, batchId: "batch-1", slot: 1, prompt: "p", model: "gpt-image-2", size: "auto", quality: "1k", status: "polling", progress: 0, elapsedSec: 0, createdAt: 1, ...overrides };
}
function prepared(sha = "sha"): PreparedReference {
  return { blob: new Blob(["prepared"]), mime: "image/png", width: 64, height: 64, sha256: sha };
}
function makeFile(name = "ref.png"): File {
  return new File(["raw"], name, { type: "image/png" });
}

async function hydrated(initial: Record<string, string> = {}) {
  const backend = memoryStorage(initial);
  const storage = createStorage(backend);
  const onError = vi.fn();
  await hydrateStores(storage, { onError });
  return { backend, storage, onError };
}

beforeEach(() => { resetStoresForTests(); prepareMock.mockReset(); });
afterEach(() => { resetStoresForTests(); vi.restoreAllMocks(); });

describe("initial state and hydration", () => {
  it("starts from SSR-safe defaults", () => {
    expect(useConfigStore.getState()).toMatchObject({ hydrated: false, profiles: [], activeId: "", catalog: [], nodeStatus: [], catalogLoading: false, catalogError: false });
    expect(useConfigStore.getState().optimizeConfig).toEqual(EMPTY_OPTIMIZE_CONFIG);
    expect(useSettingsStore.getState()).toMatchObject({ prompt: "", references: [], primaryRefId: null, model: "gpt-image-2", size: "auto", quality: "1k", n: 1, refQuality: "auto", outputFormat: "static", compareMode: false, modelB: "gpt-image-2", nodeBId: "", mode: "standard", bananaTransparent: false, bananaSvgLayer: false, bananaBrandColor: "", bananaBrandFont: "" });
    expect(useTaskStore.getState()).toMatchObject({ tasks: [], results: [], resultsRevision: 0, loadingCount: 0, viewerId: null, repaintResultId: null, relayLogResultId: null, historyOpen: false, settingsOpen: false });
    expect(useTaskStore.getState().error).toBeUndefined();
  });

  it("hydrates config, persisted settings and normalize active id", async () => {
    const backend = memoryStorage();
    const storage = createStorage(backend);
    const p1 = makeProfile("p1"), p2 = makeProfile("p2");
    storage.writeProfiles([p1, p2]); storage.writeActiveId("p2");
    storage.writeOptimizeConfig({ baseUrl: "https://opt.example", apiKey: "ok", model: "om", proxyUrl: "" });
    storage.writeSettings(makeSettings({ defaultModel: "m2", defaultSize: "16:9", defaultQuality: "2k", defaultN: 3, refQuality: "hd", defaultOutputFormat: "gif", mode: "standard" }));
    await hydrateStores(storage);
    expect(useConfigStore.getState().hydrated).toBe(true);
    expect(useConfigStore.getState().profiles).toEqual([p1, p2]);
    expect(useConfigStore.getState().activeId).toBe("p2");
    expect(useConfigStore.getState().optimizeConfig).toEqual({ baseUrl: "https://opt.example", apiKey: "ok", model: "om", proxyUrl: "" });
    expect(useSettingsStore.getState()).toMatchObject({ model: "m2", size: "16:9", quality: "2k", n: 3, refQuality: "hd", outputFormat: "gif", mode: "standard", prompt: "" });
  });

  it("falls back to the first profile for an invalid active id", async () => {
    const backend = memoryStorage(); const storage = createStorage(backend);
    storage.writeProfiles([makeProfile("p1"), makeProfile("p2")]); storage.writeActiveId("missing");
    await hydrateStores(storage);
    expect(useConfigStore.getState().activeId).toBe("p1");
  });

  it("hydrates legacy storage via readLegacyAndMigrate", async () => {
    const backend = memoryStorage({ "image-gen-api-key": "legacy-key", "image-gen-base-url": "https://legacy.example/v1" });
    const storage = createStorage(backend);
    await hydrateStores(storage);
    const state = useConfigStore.getState();
    expect(state.profiles).toHaveLength(1);
    expect(state.profiles[0]).toMatchObject({ apiKey: "legacy-key", baseUrl: "https://legacy.example/v1" });
    expect(state.activeId).toBe(state.profiles[0].id);
  });

  it("hydrates migrated optimize config from the legacy optimize node", async () => {
    const backend = memoryStorage();
    const seed = createStorage(backend);
    seed.writeProfiles([makeProfile("p1", { optimizeModel: "opt-model" })]);
    backend.setItem("image-gen-optimize-node", "p1");
    await hydrateStores(createStorage(backend));
    expect(useConfigStore.getState().optimizeConfig).toMatchObject({ model: "opt-model", baseUrl: "https://p1.example/v1", apiKey: "key-p1" });
  });

  it("marks hydrated and reports when a section read throws", async () => {
    const backend = memoryStorage(); const storage = createStorage(backend);
    storage.writeSettings(makeSettings({ defaultModel: "still-loaded" }));
    const err = new Error("profiles boom");
    vi.spyOn(storage, "readProfiles").mockImplementation(() => { throw err; });
    const onError = vi.fn();
    await expect(hydrateStores(storage, { onError })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(err);
    expect(useConfigStore.getState().hydrated).toBe(true);
    expect(useConfigStore.getState().profiles).toEqual([]);
    expect(useSettingsStore.getState().model).toBe("still-loaded");
  });

  it("still hydrates and reports when readLegacyAndMigrate throws", async () => {
    const backend = memoryStorage(); const storage = createStorage(backend);
    storage.writeProfiles([makeProfile("p1")]); storage.writeActiveId("p1");
    const err = new Error("migration boom");
    vi.spyOn(storage, "readLegacyAndMigrate").mockImplementation(() => { throw err; });
    const onError = vi.fn();
    await hydrateStores(storage, { onError });
    expect(onError).toHaveBeenCalledWith(err);
    expect(useConfigStore.getState().hydrated).toBe(true);
    expect(useConfigStore.getState().profiles).toHaveLength(1);
  });

  it("whenHydrated stays pending until hydrateStores resolves", async () => {
    let resolved = false;
    void whenHydrated().then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);
    const storage = createStorage(memoryStorage());
    await hydrateStores(storage);
    await Promise.resolve();
    expect(resolved).toBe(true);
    await expect(whenHydrated()).resolves.toBeUndefined();
  });

  it("hydrate action before hydrateStores marks hydrated without throwing", async () => {
    await expect(useConfigStore.getState().hydrate()).resolves.toBeUndefined();
    expect(useConfigStore.getState().hydrated).toBe(true);
  });

  it("re-reads latest persisted values on repeat calls without duplicating subscription", async () => {
    const backend = memoryStorage(); const storage = createStorage(backend);
    const subscribeSpy = vi.spyOn(storage, "subscribe");
    await hydrateStores(storage);
    backend.setItem("image-gen-settings", JSON.stringify(makeSettings({ defaultModel: "changed-later" })));
    const first = hydrateStores(storage);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    await first;
    expect(useSettingsStore.getState().model).toBe("changed-later");
    const again = hydrateStores(storage);
    expect(again).toBe(first);
    await again;
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
  });
});

describe("config actions", () => {
  it("saveProfile upserts in place, sets the first active id and syncs from storage", async () => {
    const { storage } = await hydrated();
    const p1 = makeProfile("p1"), p2 = makeProfile("p2");
    useConfigStore.getState().saveProfile(p1);
    expect(storage.readProfiles()).toEqual([p1]);
    expect(storage.readActiveId()).toBe("p1");
    expect(useConfigStore.getState().profiles).toEqual([p1]);
    expect(useConfigStore.getState().activeId).toBe("p1");
    useConfigStore.getState().saveProfile(p2);
    useConfigStore.getState().saveProfile({ ...p1, name: "renamed" });
    expect(useConfigStore.getState().profiles.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(useConfigStore.getState().profiles[0].name).toBe("renamed");
    expect(useConfigStore.getState().activeId).toBe("p1");
  });

  it("saveProfile reports and rethrows on write failure without a half update", async () => {
    const { backend, storage, onError } = await hydrated();
    vi.spyOn(backend, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(() => useConfigStore.getState().saveProfile(makeProfile("p1"))).toThrow();
    expect(onError).toHaveBeenCalled();
    expect(useConfigStore.getState().profiles).toEqual([]);
    expect(useConfigStore.getState().activeId).toBe("");
    expect(storage.readProfiles()).toEqual([]);
  });

  it("deleteProfile moves activeId to the remaining first profile or empty string", async () => {
    const { storage, backend } = await hydrated();
    storage.writeProfiles([makeProfile("p1"), makeProfile("p2")]); storage.writeActiveId("p2");
    await hydrateStores(storage);
    useConfigStore.getState().deleteProfile("p2");
    expect(useConfigStore.getState().profiles.map((p) => p.id)).toEqual(["p1"]);
    expect(useConfigStore.getState().activeId).toBe("p1");
    expect(storage.readActiveId()).toBe("p1");
    useConfigStore.getState().deleteProfile("p1");
    expect(useConfigStore.getState().profiles).toEqual([]);
    expect(useConfigStore.getState().activeId).toBe("");
    expect(storage.readActiveId()).toBe("");
    expect(backend.getItem("image-gen-api-profiles")).toBe("[]");
  });

  it("setActiveId ignores unknown ids and accepts empty string", async () => {
    const { storage } = await hydrated();
    storage.writeProfiles([makeProfile("p1")]); storage.writeActiveId("p1");
    await hydrateStores(storage);
    const writeSpy = vi.spyOn(storage, "writeActiveId");
    useConfigStore.getState().setActiveId("missing");
    expect(writeSpy).not.toHaveBeenCalled();
    expect(useConfigStore.getState().activeId).toBe("p1");
    useConfigStore.getState().setActiveId("");
    expect(writeSpy).toHaveBeenCalledWith("");
    expect(useConfigStore.getState().activeId).toBe("");
    expect(storage.readActiveId()).toBe("");
  });

  it("setActiveId reports and rethrows on failure without updating the store", async () => {
    const { storage, onError } = await hydrated();
    storage.writeProfiles([makeProfile("p1"), makeProfile("p2")]); storage.writeActiveId("p1");
    await hydrateStores(storage);
    const err = new Error("active fail");
    vi.spyOn(storage, "writeActiveId").mockImplementation(() => { throw err; });
    expect(() => useConfigStore.getState().setActiveId("p2")).toThrow(err);
    expect(onError).toHaveBeenCalledWith(err);
    expect(useConfigStore.getState().activeId).toBe("p1");
  });

  it("[NODE-KIND] syncs mode with typed node selection, save/delete and setMode first-compatible auto-selection", async () => {
    const { storage } = await hydrated();
    const gpt = makeProfile("g", { kind: "gpt" }), banana = makeProfile("b", { kind: "banana" }), legacy = makeProfile("legacy");
    storage.writeProfiles([gpt, banana, legacy]); storage.writeActiveId("g"); storage.writeSettings(makeSettings({ mode: "standard" }));
    await hydrateStores(storage);
    expect(useConfigStore.getState().activeId).toBe("g");
    expect(useSettingsStore.getState().mode).toBe("standard");
    useConfigStore.getState().setActiveId("b");
    expect(useSettingsStore.getState().mode).toBe("banana");
    useConfigStore.getState().setActiveId("legacy");
    expect(useSettingsStore.getState().mode).toBe("banana");
    useConfigStore.getState().setActiveId("g");
    expect(useSettingsStore.getState().mode).toBe("standard");
    useSettingsStore.getState().setMode("banana");
    expect(useConfigStore.getState().activeId).toBe("b");
    expect(useSettingsStore.getState().mode).toBe("banana");
    useConfigStore.getState().setActiveId("b");
    expect(useConfigStore.getState().activeId).toBe("b");
    expect(useSettingsStore.getState().mode).toBe("banana");
    useConfigStore.getState().saveProfile({ ...banana, kind: "gpt" });
    expect(useSettingsStore.getState().mode).toBe("standard");
    expect(useConfigStore.getState().profiles.find((item) => item.id === "b")?.kind).toBe("gpt");
    useConfigStore.getState().saveProfile({ ...banana, kind: "banana" });
    expect(useSettingsStore.getState().mode).toBe("banana");
    useConfigStore.getState().deleteProfile("b");
    expect(useConfigStore.getState().activeId).toBe("g");
    expect(useSettingsStore.getState().mode).toBe("standard");
  });

  it("[NODE-KIND] rolls back a typed node switch when persisting the synced mode fails", async () => {
    const { storage, onError } = await hydrated();
    const gpt = makeProfile("g", { kind: "gpt" }), banana = makeProfile("b", { kind: "banana" });
    storage.writeProfiles([gpt, banana]); storage.writeActiveId("g"); storage.writeSettings(makeSettings({ mode: "standard" }));
    await hydrateStores(storage);
    const err = new Error("mode write fail");
    vi.spyOn(storage, "writeSettings").mockImplementation(() => { throw err; });
    expect(() => useConfigStore.getState().setActiveId("b")).toThrow(err);
    expect(useConfigStore.getState().activeId).toBe("g");
    expect(useSettingsStore.getState().mode).toBe("standard");
    expect(storage.readActiveId()).toBe("g");
    expect(storage.readSettings().mode).toBe("standard");
    expect(onError).toHaveBeenCalledWith(err);
  });

  it("saveOptimizeConfig writes a copy and throws on failure", async () => {
    const { storage } = await hydrated();
    const config = { baseUrl: "https://o.example", apiKey: "k", model: "m", proxyUrl: "" };
    useConfigStore.getState().saveOptimizeConfig(config);
    expect(storage.readOptimizeConfig()).toEqual(config);
    expect(useConfigStore.getState().optimizeConfig).toEqual(config);
    expect(useConfigStore.getState().optimizeConfig).not.toBe(config);
    const err = new Error("write boom");
    vi.spyOn(storage, "writeOptimizeConfig").mockImplementation(() => { throw err; });
    expect(() => useConfigStore.getState().saveOptimizeConfig({ ...config, model: "x" })).toThrow(err);
    expect(useConfigStore.getState().optimizeConfig).toEqual(config);
  });

  it("setCatalog replaces both arrays and setCatalogLoading reports the error only when provided", () => {
    const catalog = [{ modelId: "m", name: "M", nodes: [{ nodeId: "n", nodeName: "N" }] }];
    const nodes = [{ nodeId: "n", nodeName: "N", status: "ok" as const }];
    useConfigStore.getState().setCatalog(catalog, nodes);
    expect(useConfigStore.getState().catalog).toBe(catalog);
    expect(useConfigStore.getState().nodeStatus).toBe(nodes);
    useConfigStore.getState().setCatalogLoading(true, new Error("x"));
    expect(useConfigStore.getState().catalogLoading).toBe(true);
    expect(useConfigStore.getState().catalogError).toBe(true);
    useConfigStore.getState().setCatalogLoading(false);
    expect(useConfigStore.getState().catalogError).toBe(true);
    useConfigStore.getState().setCatalogLoading(false, undefined);
    expect(useConfigStore.getState().catalogError).toBe(false);
  });
});

describe("settings actions", () => {
  it("persistent setters merge only their mapped field and update the store", async () => {
    const { storage } = await hydrated();
    storage.writeSettings(makeSettings({ apiKey: "keep", proxyUrl: "keep-proxy" }));
    useSettingsStore.getState().setModel("m-new");
    expect(useSettingsStore.getState().model).toBe("m-new");
    expect(storage.readSettings()).toMatchObject({ apiKey: "keep", proxyUrl: "keep-proxy", defaultModel: "m-new" });
    useSettingsStore.getState().setSize("16:9");
    useSettingsStore.getState().setQuality("2k");
    useSettingsStore.getState().setN(3);
    useSettingsStore.getState().setRefQuality("hd");
    useSettingsStore.getState().setOutputFormat("gif");
    expect(storage.readSettings()).toMatchObject({ defaultSize: "16:9", defaultQuality: "2k", defaultN: 3, refQuality: "hd", defaultOutputFormat: "gif" });
    expect(useSettingsStore.getState()).toMatchObject({ size: "16:9", quality: "2k", n: 3, refQuality: "hd", outputFormat: "gif" });
  });

  it("persistent setters skip storage when the value is unchanged", async () => {
    const { storage } = await hydrated();
    const writeSpy = vi.spyOn(storage, "writeSettings");
    useSettingsStore.getState().setModel("gpt-image-2");
    useSettingsStore.getState().setSize("auto");
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it("a write failure is reported, does not throw and leaves the store field unchanged", async () => {
    const { storage, onError } = await hydrated();
    const err = new Error("storage denied");
    vi.spyOn(storage, "writeSettings").mockImplementation(() => { throw err; });
    expect(() => useSettingsStore.getState().setModel("m-fail")).not.toThrow();
    expect(onError).toHaveBeenCalledWith(err);
    expect(useSettingsStore.getState().model).toBe("gpt-image-2");
  });

  it("runtime setters never write storage and setPrompt does not notify result subscribers", async () => {
    const { storage } = await hydrated();
    const writeSpy = vi.spyOn(storage, "writeSettings");
    const resultsListener = vi.fn();
    const unsub = useTaskStore.subscribe(selectResults, resultsListener);
    useSettingsStore.getState().setPrompt("hello");
    useSettingsStore.getState().setCompareMode(true);
    useSettingsStore.getState().setModelB("model-b");
    useSettingsStore.getState().setNodeBId("node-b");
    useSettingsStore.getState().setBananaTransparent(true);
    useSettingsStore.getState().setBananaSvgLayer(true);
    useSettingsStore.getState().setBananaBrandColor("#ff0000");
    useSettingsStore.getState().setBananaBrandFont("FangSong");
    expect(useSettingsStore.getState()).toMatchObject({ prompt: "hello", compareMode: true, modelB: "model-b", nodeBId: "node-b", bananaTransparent: true, bananaSvgLayer: true, bananaBrandColor: "#ff0000", bananaBrandFont: "FangSong" });
    expect(writeSpy).not.toHaveBeenCalled();
    expect(resultsListener).not.toHaveBeenCalled();
    unsub();
  });

  it("setMode banana closes compareMode and defaults refQuality to original", async () => {
    const { storage } = await hydrated();
    useSettingsStore.getState().setCompareMode(true);
    useSettingsStore.getState().setMode("banana");
    expect(useSettingsStore.getState()).toMatchObject({ mode: "banana", compareMode: false, prompt: "", model: "gpt-image-2", size: "auto", outputFormat: "static", refQuality: "original" });
    expect(storage.readSettings()).toMatchObject({ mode: "banana", refQuality: "original" });
    useSettingsStore.getState().setMode("standard");
    expect(useSettingsStore.getState().refQuality).toBe("auto");
  });

  it("keeps an explicit banana refQuality choice across hydration", async () => {
    const { storage } = await hydrated();
    useSettingsStore.getState().setMode("banana");
    expect(useSettingsStore.getState().refQuality).toBe("original");
    useSettingsStore.getState().setRefQuality("auto");
    expect(useSettingsStore.getState()).toMatchObject({ refQuality: "auto", refQualityManual: true });
    expect(storage.readSettings()).toMatchObject({ mode: "banana", refQuality: "auto", refQualityManual: true });
    resetStoresForTests();
    await hydrateStores(storage);
    expect(useSettingsStore.getState()).toMatchObject({ mode: "banana", refQuality: "auto", refQualityManual: true });
  });

  it("migrates legacy banana auto refQuality to original during hydration", async () => {
    const backend = memoryStorage();
    const storage = createStorage(backend);
    storage.writeSettings({ ...makeSettings({ mode: "banana", refQuality: "auto" }), refQualityManual: undefined });
    await hydrateStores(storage);
    expect(useSettingsStore.getState()).toMatchObject({ mode: "banana", refQuality: "original", refQualityManual: false });
  });

  it("setN accepts only 1 through 4", async () => {
    const { storage } = await hydrated();
    const writeSpy = vi.spyOn(storage, "writeSettings");
    useSettingsStore.getState().setN(5);
    useSettingsStore.getState().setN(0);
    expect(useSettingsStore.getState().n).toBe(1);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it("resetForMode banana persists mode and closes compareMode", async () => {
    const { storage } = await hydrated();
    useSettingsStore.getState().setCompareMode(true);
    useSettingsStore.getState().resetForMode("banana");
    expect(useSettingsStore.getState()).toMatchObject({ mode: "banana", compareMode: false });
    expect(storage.readSettings().mode).toBe("banana");
  });

  it("local writes do not clobber runtime fields or loop", async () => {
    const { storage } = await hydrated();
    useSettingsStore.getState().setPrompt("keep me");
    useSettingsStore.getState().setCompareMode(true);
    useSettingsStore.getState().setModelB("custom-b");
    const writeSpy = vi.spyOn(storage, "writeSettings");
    useSettingsStore.getState().setModel("persisted-model");
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState()).toMatchObject({ model: "persisted-model", prompt: "keep me", compareMode: true, modelB: "custom-b" });
  });
});

describe("references", () => {
  it("addReferences prepares files, appends with sequential labels and creates preview URLs", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:a").mockReturnValueOnce("blob:b").mockReturnValueOnce("blob:c");
    await hydrated();
    prepareMock.mockResolvedValueOnce(prepared("a")).mockResolvedValueOnce(prepared("b")).mockResolvedValueOnce(prepared("c"));
    const files = [makeFile("a.png"), makeFile("b.png"), makeFile("c.png")];
    await useSettingsStore.getState().addReferences(files);
    const refs = useSettingsStore.getState().references;
    expect(refs.map((r) => [r.label, r.fileName, r.previewUrl, r.sha256])).toEqual([[1, "a.png", "blob:a", "a"], [2, "b.png", "blob:b", "b"], [3, "c.png", "blob:c", "c"]]);
    expect(refs.map((r) => r.id)).toEqual([expect.stringMatching(/^ref-/), expect.stringMatching(/^ref-/), expect.stringMatching(/^ref-/)]);
    expect(new Set(refs.map((r) => r.id)).size).toBe(3);
    expect(prepareMock).toHaveBeenNthCalledWith(1, files[0], "auto");
  });

  it("addReferences skips failed files without throwing or leaving preview URLs", async () => {
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ok");
    await hydrated();
    prepareMock.mockRejectedValueOnce(new Error("bad file")).mockResolvedValueOnce(prepared("ok"));
    await expect(useSettingsStore.getState().addReferences([makeFile("bad.png"), makeFile("ok.png")])).resolves.toEqual({
      errors: ["无法读取这张图片，请换一张 JPG / PNG / WEBP"],
    });
    const refs = useSettingsStore.getState().references;
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ label: 1, fileName: "ok.png", previewUrl: "blob:ok" });
    expect(createUrl).toHaveBeenCalledTimes(1);
  });

  it("addReferences respects MAX_REFERENCE_IMAGES", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:any");
    await hydrated();
    prepareMock.mockResolvedValue(prepared());
    await useSettingsStore.getState().addReferences(Array.from({ length: 10 }, (_, i) => makeFile("f" + i + ".png")));
    expect(useSettingsStore.getState().references).toHaveLength(8);
    expect(prepareMock).toHaveBeenCalledTimes(8);
  });

  it("removeReference revokes its preview URL, relabels and clears a removed primary", async () => {
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:1").mockReturnValueOnce("blob:2").mockReturnValueOnce("blob:3");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await hydrated();
    prepareMock.mockResolvedValue(prepared());
    await useSettingsStore.getState().addReferences([makeFile("1.png"), makeFile("2.png"), makeFile("3.png")]);
    const ids = useSettingsStore.getState().references.map((r) => r.id);
    useSettingsStore.getState().setPrimaryRef(ids[0]);
    useSettingsStore.getState().removeReference(ids[1]);
    let state = useSettingsStore.getState();
    expect(state.references.map((r) => r.label)).toEqual([1, 2]);
    expect(state.primaryRefId).toBe(ids[0]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:2");
    useSettingsStore.getState().removeReference(ids[0]);
    state = useSettingsStore.getState();
    expect(state.references.map((r) => r.label)).toEqual([1]);
    expect(state.primaryRefId).toBeNull();
    expect(revokeSpy).toHaveBeenCalledWith("blob:1");
    const before = state.references;
    useSettingsStore.getState().removeReference("missing");
    expect(useSettingsStore.getState().references).toBe(before);
    expect(createUrl).toHaveBeenCalledTimes(3);
  });

  it("setPrimaryRef requires two references and an existing id", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:any");
    await hydrated();
    prepareMock.mockResolvedValue(prepared());
    await useSettingsStore.getState().addReferences([makeFile("one.png")]);
    const first = useSettingsStore.getState().references[0];
    useSettingsStore.getState().setPrimaryRef(first.id);
    expect(useSettingsStore.getState().primaryRefId).toBeNull();
    await useSettingsStore.getState().addReferences([makeFile("two.png")]);
    useSettingsStore.getState().setPrimaryRef("missing");
    expect(useSettingsStore.getState().primaryRefId).toBeNull();
    useSettingsStore.getState().setPrimaryRef(first.id);
    expect(useSettingsStore.getState().primaryRefId).toBe(first.id);
    useSettingsStore.getState().setPrimaryRef(null);
    expect(useSettingsStore.getState().primaryRefId).toBeNull();
  });
});

function makeHistory(): HistoryRecordV5 {
  return { id: "h1", createdAt: 1, mode: "standard", results: [], referenceCount: 0, params: { prompt: "hist prompt", model: "m-hist", size: "16:9", quality: "2k", n: 4, modelB: "m-b", outputFormat: "gif", refQuality: "hd", compareMode: true, mode: "standard" } };
}

describe("applyHistorySettings", () => {
  it("restores params, clears and revokes references and persists defaults once without prompt", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ref");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const { storage } = await hydrated();
    prepareMock.mockResolvedValue(prepared());
    await useSettingsStore.getState().addReferences([makeFile("a.png"), makeFile("b.png")]);
    const writeSpy = vi.spyOn(storage, "writeSettings");
    useSettingsStore.getState().applyHistorySettings(makeHistory());
    const state = useSettingsStore.getState();
    expect(state).toMatchObject({ prompt: "hist prompt", model: "m-hist", modelB: "m-b", size: "16:9", quality: "2k", n: 4, refQuality: "hd", outputFormat: "gif", compareMode: true, mode: "standard", references: [], primaryRefId: null });
    expect(revokeSpy).toHaveBeenCalledTimes(2);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const written = writeSpy.mock.calls[0][0] as AppSettings & { prompt?: string; compareMode?: boolean };
    expect(written).toMatchObject({ defaultModel: "m-hist", defaultSize: "16:9", defaultQuality: "2k", defaultN: 4, refQuality: "hd", defaultOutputFormat: "gif", mode: "standard" });
    expect(written.prompt).toBeUndefined();
    expect(written.compareMode).toBeUndefined();
  });

  it("forces compareMode false for banana mode", async () => {
    await hydrated();
    useSettingsStore.getState().setCompareMode(true);
    useSettingsStore.getState().applyHistorySettings({ ...makeHistory(), mode: "banana" });
    expect(useSettingsStore.getState().mode).toBe("banana");
    expect(useSettingsStore.getState().compareMode).toBe(false);
  });

  it("ignores missing and invalid parameter fields", async () => {
    await hydrated();
    useSettingsStore.getState().setModel("keep-model");
    useSettingsStore.getState().setSize("4:3");
    const record = makeHistory();
    record.params = { ...record.params, prompt: "valid", size: "bogus" as AspectRatio, quality: "bogus" as Quality, outputFormat: "bogus" as OutputFormat, refQuality: "bogus", n: 9, modelB: undefined } as unknown as HistoryRecordV5["params"];
    useSettingsStore.getState().applyHistorySettings(record);
    const state = useSettingsStore.getState();
    expect(state.prompt).toBe("valid");
    expect(state.size).toBe("4:3");
    expect(state.quality).toBe("1k");
    expect(state.outputFormat).toBe("static");
    expect(state.n).toBe(1);
    expect(state.modelB).toBe("gpt-image-2");
  });

  it("keeps restored state and reports if the persistence write fails", async () => {
    const { storage, onError } = await hydrated();
    const err = new Error("write denied");
    vi.spyOn(storage, "writeSettings").mockImplementation(() => { throw err; });
    expect(() => useSettingsStore.getState().applyHistorySettings(makeHistory())).not.toThrow();
    expect(onError).toHaveBeenCalledWith(err);
    expect(useSettingsStore.getState()).toMatchObject({ prompt: "hist prompt", model: "m-hist", size: "16:9", n: 4 });
  });
});

describe("storage events", () => {
  it("[DATA-12] refreshes stores on a storage event, then clears them without touching runtime fields", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:persist");
    const backend = memoryStorage(); const storage = createStorage(backend);
    storage.writeProfiles([makeProfile("p1")]); storage.writeActiveId("p1");
    storage.writeSettings(makeSettings({ defaultModel: "m1" }));
    const onError = vi.fn();
    await hydrateStores(storage, { onError });
    useSettingsStore.getState().setPrompt("keep prompt");
    useSettingsStore.getState().setCompareMode(true);
    useSettingsStore.getState().setModelB("keep-b");
    prepareMock.mockResolvedValue(prepared());
    await useSettingsStore.getState().addReferences([makeFile("keep.png")]);
    const refs = useSettingsStore.getState().references;
    backend.setItem("image-gen-api-profiles", JSON.stringify([makeProfile("p1"), makeProfile("p2")]));
    backend.setItem("image-gen-api-active", "p2");
    backend.setItem("image-gen-optimize-config", JSON.stringify({ baseUrl: "https://o.example", apiKey: "ok", model: "om", proxyUrl: "" }));
    backend.setItem("image-gen-settings", JSON.stringify(makeSettings({ defaultModel: "m2", defaultSize: "16:9", defaultQuality: "2k", defaultN: 4, refQuality: "hd", defaultOutputFormat: "gif", mode: "banana" })));
    window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    expect(useConfigStore.getState().profiles).toHaveLength(2);
    expect(useConfigStore.getState().activeId).toBe("p2");
    expect(useConfigStore.getState().optimizeConfig.model).toBe("om");
    expect(useSettingsStore.getState()).toMatchObject({ model: "m2", size: "16:9", quality: "2k", n: 4, refQuality: "hd", outputFormat: "gif", mode: "banana", compareMode: false, prompt: "keep prompt", modelB: "keep-b", references: refs });
    const writeSpy = vi.spyOn(storage, "writeSettings");
    backend.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    expect(useConfigStore.getState().profiles).toEqual([]);
    expect(useConfigStore.getState().activeId).toBe("");
    expect(useConfigStore.getState().optimizeConfig).toEqual(EMPTY_OPTIMIZE_CONFIG);
    expect(useSettingsStore.getState()).toMatchObject({ model: "gpt-image-2", size: "auto", quality: "1k", n: 1, refQuality: "auto", outputFormat: "static", mode: "standard", prompt: "keep prompt", references: refs });
    expect(writeSpy).not.toHaveBeenCalled();
    expect(useConfigStore.getState().hydrated).toBe(true);
  });

  it("reports errors thrown while handling a storage event without throwing", async () => {
    const { storage, onError } = await hydrated();
    const err = new Error("event read boom");
    vi.spyOn(storage, "readSettings").mockImplementation(() => { throw err; });
    expect(() => window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }))).not.toThrow();
    expect(onError).toHaveBeenCalledWith(err);
  });
});

describe("task store", () => {
  it("sets, adds, updates, removes and clears tasks immutably", () => {
    const t1 = makeTask("t1"), t2 = makeTask("t2");
    useTaskStore.getState().setTasks([t1, t2]);
    expect(useTaskStore.getState().tasks).toEqual([t1, t2]);
    useTaskStore.getState().updateTask("t1", { progress: 50 });
    expect(useTaskStore.getState().tasks[0]).toMatchObject({ id: "t1", progress: 50 });
    expect(useTaskStore.getState().tasks[1]).toBe(t2);
    useTaskStore.getState().updateTask("t1", (task) => ({ progress: task.progress + 1, id: "changed" }));
    expect(useTaskStore.getState().tasks[0]).toMatchObject({ id: "t1", progress: 51 });
    const before = useTaskStore.getState().tasks;
    useTaskStore.getState().updateTask("missing", { progress: 1 });
    expect(useTaskStore.getState().tasks).toBe(before);
    useTaskStore.getState().addTask(makeTask("t3"));
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
    useTaskStore.getState().removeTask("t2");
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(["t1", "t3"]);
    useTaskStore.getState().clearTasks();
    expect(useTaskStore.getState().tasks).toEqual([]);
  });

  it("result actions replace immutably, prepend on add and bump revision appropriately", () => {
    const r1 = makeResult("r1"), r2 = makeResult("r2"), r3 = makeResult("r3");
    useTaskStore.getState().setResults([r1, r2]);
    expect(useTaskStore.getState().results).toEqual([r1, r2]);
    expect(useTaskStore.getState().resultsRevision).toBe(1);
    useTaskStore.getState().addResult(r3);
    expect(useTaskStore.getState().results).toEqual([r3, r1, r2]);
    expect(useTaskStore.getState().results[1]).toBe(r1);
    expect(useTaskStore.getState().resultsRevision).toBe(2);
    const replacement = { ...r1, favorite: true };
    useTaskStore.getState().replaceResult(replacement);
    expect(useTaskStore.getState().results[1]).toBe(replacement);
    expect(useTaskStore.getState().results[0]).toBe(r3);
    expect(useTaskStore.getState().resultsRevision).toBe(3);
    const revision = useTaskStore.getState().resultsRevision;
    useTaskStore.getState().replaceResult(makeResult("missing"));
    expect(useTaskStore.getState().resultsRevision).toBe(revision);
    useTaskStore.getState().removeResult("r1");
    expect(useTaskStore.getState().results.map((r) => r.id)).toEqual(["r3", "r2"]);
    expect(useTaskStore.getState().resultsRevision).toBe(4);
    useTaskStore.getState().removeResult("missing");
    expect(useTaskStore.getState().resultsRevision).toBe(4);
  });

  it("clamps loading and sets or clears errors", () => {
    useTaskStore.getState().setLoading(-5);
    expect(useTaskStore.getState().loadingCount).toBe(0);
    useTaskStore.getState().incLoading();
    expect(useTaskStore.getState().loadingCount).toBe(1);
    useTaskStore.getState().incLoading(3);
    expect(useTaskStore.getState().loadingCount).toBe(4);
    useTaskStore.getState().decLoading(10);
    expect(useTaskStore.getState().loadingCount).toBe(0);
    useTaskStore.getState().setError("boom", "AUTH_MISSING_KEY");
    expect(useTaskStore.getState().error).toBe("boom");
    expect(useTaskStore.getState().errorCode).toBe("AUTH_MISSING_KEY");
    useTaskStore.getState().clearError();
    expect(useTaskStore.getState().error).toBeUndefined();
    expect(useTaskStore.getState().errorCode).toBeUndefined();
    useTaskStore.getState().setError("again", "AUTH_MISSING_KEY");
    useTaskStore.getState().setError(undefined);
    expect(useTaskStore.getState().error).toBeUndefined();
    expect(useTaskStore.getState().errorCode).toBeUndefined();
  });

  it("opens and closes viewer, repaint, relay log, history and settings UI", () => {
    useTaskStore.getState().openViewer("r1");
    expect(useTaskStore.getState().viewerId).toBe("r1");
    useTaskStore.getState().closeViewer();
    expect(useTaskStore.getState().viewerId).toBeNull();
    const target = { nodeId: "node-a", nodeName: "香蕉节点", model: "nano-banana-3", modelName: "Nano Banana 3" };
    useTaskStore.getState().openRepaint("r2", target);
    expect(useTaskStore.getState().repaintResultId).toBe("r2");
    expect(useTaskStore.getState().repaintTarget).toEqual(target);
    useTaskStore.getState().closeRepaint();
    expect(useTaskStore.getState().repaintResultId).toBeNull();
    expect(useTaskStore.getState().repaintTarget).toBeNull();
    useTaskStore.getState().openRecolor("r4", target);
    expect(useTaskStore.getState().recolorResultId).toBe("r4");
    expect(useTaskStore.getState().recolorTarget).toEqual(target);
    useTaskStore.getState().closeRecolor();
    expect(useTaskStore.getState().recolorResultId).toBeNull();
    expect(useTaskStore.getState().recolorTarget).toBeNull();
    useTaskStore.getState().openRelayLog("r3");
    expect(useTaskStore.getState().relayLogResultId).toBe("r3");
    useTaskStore.getState().closeRelayLog();
    expect(useTaskStore.getState().relayLogResultId).toBeNull();
    useTaskStore.getState().setHistoryOpen(true);
    expect(useTaskStore.getState().historyOpen).toBe(true);
    useTaskStore.getState().setSettingsOpen(true);
    expect(useTaskStore.getState().settingsOpen).toBe(true);
  });
});

describe("selectors and reset", () => {
  it("[ENG-24] selectors keep identity when unrelated state changes", () => {
    const r1 = makeResult("r1"); const t1 = makeTask("t1"); const t2 = makeTask("t2", { status: "success" });
    useTaskStore.getState().setResults([r1]);
    useTaskStore.getState().setTasks([t1, t2]);
    const listener = vi.fn();
    const unsub = useTaskStore.subscribe(selectResults, listener);
    const results = selectResults(useTaskStore.getState());
    useSettingsStore.getState().setPrompt("type type");
    expect(listener).not.toHaveBeenCalled();
    expect(selectResults(useTaskStore.getState())).toBe(results);
    expect(selectPrompt(useSettingsStore.getState())).toBe("type type");
    expect(selectResultById("r1")(useTaskStore.getState())).toBe(r1);
    expect(selectResultById("missing")(useTaskStore.getState())).toBeUndefined();
    unsub();
  });

  it("selectTasksByBatch and selectTaskSummary cache by the tasks array reference", () => {
    const tasks = [makeTask("t1", { batchId: "a", status: "submitting" }), makeTask("t2", { batchId: "a", status: "polling" }), makeTask("t3", { batchId: "b", status: "success" }), makeTask("t4", { batchId: "b", status: "failed" }), makeTask("t5", { batchId: "b", status: "timeout" }), makeTask("t6", { batchId: "b", status: "cancelled" })];
    useTaskStore.getState().setTasks(tasks);
    const state = useTaskStore.getState();
    const a = selectTasksByBatch("a")(state);
    expect(a.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(selectTasksByBatch("a")(useTaskStore.getState())).toBe(a);
    expect(selectTasksByBatch("missing")(state)).toEqual([]);
    const summary = selectTaskSummary(state);
    expect(summary).toEqual({ total: 6, active: 2, succeeded: 1, failed: 1, timeout: 1, cancelled: 1, terminal: 4 });
    expect(selectTaskSummary(useTaskStore.getState())).toBe(summary);
    useTaskStore.getState().addTask(makeTask("t7", { batchId: "a" }));
    expect(selectTaskSummary(useTaskStore.getState())).not.toBe(summary);
    expect(selectTasksByBatch("a")(useTaskStore.getState())).not.toBe(a);
  });

  it("selectSettingsSummary caches tuple identity, ignores prompt and freezes", async () => {
    await hydrated();
    const first = selectSettingsSummary(useSettingsStore.getState());
    expect(Object.isFrozen(first)).toBe(true);
    expect(selectSettingsSummary(useSettingsStore.getState())).toBe(first);
    useSettingsStore.getState().setPrompt("change prompt only");
    expect(selectSettingsSummary(useSettingsStore.getState())).toBe(first);
    useSettingsStore.getState().setModel("another-model");
    const second = selectSettingsSummary(useSettingsStore.getState());
    expect(second).not.toBe(first);
    expect(second).toMatchObject({ model: "another-model", size: "auto", n: 1, compareMode: false, mode: "standard" });
    expect(Object.isFrozen(second)).toBe(true);
  });

  it("resetStoresForTests resets state and selectors, revokes previews and permits a fresh subscription", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:reset");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await hydrated();
    prepareMock.mockResolvedValue(prepared());
    await useSettingsStore.getState().addReferences([makeFile("x.png")]);
    useSettingsStore.getState().setPrompt("old prompt");
    useTaskStore.getState().setTasks([makeTask("t1")]);
    selectTaskSummary(useTaskStore.getState());
    selectSettingsSummary(useSettingsStore.getState());
    resetStoresForTests();
    expect(revokeSpy).toHaveBeenCalledWith("blob:reset");
    expect(useConfigStore.getState().hydrated).toBe(false);
    expect(useConfigStore.getState().profiles).toEqual([]);
    expect(useSettingsStore.getState().prompt).toBe("");
    expect(useSettingsStore.getState().references).toEqual([]);
    expect(useTaskStore.getState().tasks).toEqual([]);
    let resolved = false;
    void whenHydrated().then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);
    const backend = memoryStorage(); const storage = createStorage(backend);
    await hydrateStores(storage);
    await Promise.resolve();
    expect(resolved).toBe(true);
    storage.writeSettings(makeSettings({ defaultModel: "fresh-model" }));
    expect(useSettingsStore.getState().model).toBe("fresh-model");
  });
});
