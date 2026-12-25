import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  EMPTY_OPTIMIZE_CONFIG,
  STORAGE_KEYS,
  StorageWriteError,
  capabilityKey,
  createStorage,
  sha256Hex,
  isCapabilityFresh,
  setStorageErrorReporter,
  validateProfiles,
  validateSettings,
} from "@/lib/client/storage";
import type { ApiProfile, AppSettings } from "@/lib/client/storage";
import { memoryStorage } from "../helpers/memory-storage";

const TTL_MS = 7 * 24 * 60 * 60 * 1000;

const profile = (id: string, patch: Partial<ApiProfile> = {}): ApiProfile => ({
  id,
  name: `节点 ${id}`,
  baseUrl: "https://a.example/v1",
  apiKey: "sk-a",
  proxyUrl: "",
  ...patch,
});

const settings = (patch: Partial<AppSettings> = {}): AppSettings => ({ ...DEFAULT_SETTINGS, ...patch });

function fireStorageEvent(target: EventTarget, key: string | null): void {
  const event = new Event("storage");
  Object.defineProperty(event, "key", { value: key });
  target.dispatchEvent(event);
}

afterEach(() => {
  setStorageErrorReporter(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("client storage", () => {
  it("[DATA-09] corrupt or null localStorage values fall back to defaults and are removed", () => {
    const mem = memoryStorage({
      "image-gen-node-capabilities": "null",
      "image-gen-settings": "{bad",
      "image-gen-api-profiles": "{}",
    });
    const s = createStorage(mem);
    expect(s.readNodeCapabilities()).toEqual({});
    expect(s.readSettings()).toMatchObject({ defaultSize: "auto", defaultQuality: "1k" });
    expect(mem.getItem("image-gen-node-capabilities")).toBeNull();
    expect(s.readProfiles()).toEqual([]);
    expect(mem.getItem("image-gen-settings")).toBeNull();
    expect(mem.getItem("image-gen-api-profiles")).toBeNull();
  });

  it("[NODE-KIND] persists typed profiles and accepts legacy untyped data", () => {
    const mem = memoryStorage();
    const s = createStorage(mem);
    const typed = [profile("g", { kind: "gpt" }), profile("b", { kind: "banana" })];
    s.writeProfiles(typed);
    expect(s.readProfiles()).toEqual(typed);
    mem.setItem(STORAGE_KEYS.profiles, JSON.stringify([profile("legacy")]));
    expect(s.readProfiles()).toEqual([profile("legacy")]);
    mem.setItem(STORAGE_KEYS.profiles, JSON.stringify([{ ...profile("bad"), kind: "other" }]));
    expect(s.readProfiles()).toEqual([]);
  });

  it("[DATA-10] capability keys include profile, baseUrl and key fingerprint without storing the key", async () => {
    const a = await capabilityKey("p1", "https://a/v1", "sk-secret");
    const b = await capabilityKey("p1", "https://a/v1", "sk-other");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^p1:[0-9a-f]{16}$/);
    expect(a).not.toContain("sk-secret");
    expect(await capabilityKey("p1", "https://a/v1", "sk-secret")).toBe(a);
    expect(await capabilityKey("p2", "https://a/v1", "sk-secret")).not.toBe(a);
    expect(await capabilityKey("p1", "https://b/v1", "sk-secret")).not.toBe(a);
  });

  it("[DATA-12] saving a profile notifies subscribers; unsubscribe stops callbacks", () => {
    const s = createStorage(memoryStorage());
    const handler = vi.fn();
    const unsubscribe = s.subscribe(handler);
    s.writeProfiles([profile("p1")]);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(s.readProfiles().map((p) => p.id)).toEqual(["p1"]);
    unsubscribe();
    s.writeProfiles([profile("p2")]);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("[DATA-12] external storage events notify and re-read latest values; key=null counts as clear", () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const mem = memoryStorage({ [STORAGE_KEYS.profiles]: JSON.stringify([profile("a")]) });
    const s = createStorage(mem);
    const seen: string[][] = [];
    const handler = vi.fn(() => {
      seen.push(s.readProfiles().map((p) => p.id));
    });
    s.subscribe(handler);

    mem.setItem(STORAGE_KEYS.profiles, JSON.stringify([profile("b")]));
    fireStorageEvent(target, STORAGE_KEYS.profiles);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([["b"]]);

    fireStorageEvent(target, "unrelated-key");
    expect(handler).toHaveBeenCalledTimes(1);

    mem.clear();
    fireStorageEvent(target, null);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([["b"], []]);
  });

  it("[DATA-12] saving profiles merges the latest backend value on conflict", () => {
    const mem = memoryStorage();
    const s1 = createStorage(mem);
    const s2 = createStorage(mem);
    const a = profile("a");
    const b = profile("b");
    s1.writeProfiles([a, b]);
    s1.readProfiles();
    s2.readProfiles();
    s2.writeProfiles([a, b, profile("c")]);
    s1.writeProfiles([a, b, profile("d")]);
    expect(s1.readProfiles().map((p) => p.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("[DATA-12] three-way merge drops remote deletions but keeps local edits and additions", () => {
    const mem = memoryStorage();
    const s1 = createStorage(mem);
    const s2 = createStorage(mem);
    const a = profile("a");
    const b = profile("b");
    const d = profile("d");
    s1.writeProfiles([a, b, d]);
    s1.readProfiles();
    s2.readProfiles();
    s2.writeProfiles([a]);
    const editedD = profile("d", { name: "本地修改" });
    const c = profile("c");
    s1.writeProfiles([a, b, editedD, c]);
    expect(s1.readProfiles()).toEqual([a, editedD, c]);
  });

  it("[DATA-12] after a storage event the next merge still picks up remote additions without a subscriber re-read", () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const mem = memoryStorage();
    const s1 = createStorage(mem);
    const s2 = createStorage(mem);
    const a = profile("a");
    const b = profile("b");
    s1.writeProfiles([a, b]);
    s1.readProfiles();
    s2.readProfiles();
    s2.writeProfiles([a, b, profile("c")]);
    const handler = vi.fn();
    s1.subscribe(handler);

    fireStorageEvent(target, STORAGE_KEYS.profiles);
    expect(handler).toHaveBeenCalledTimes(1);

    s1.writeProfiles([a, b, profile("d")]);
    expect(s1.readProfiles().map((p) => p.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("[DATA-12] a key=null storage clear refreshes the baseline and does not resurrect cleared profiles", () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const mem = memoryStorage();
    const s = createStorage(mem);
    const a = profile("a");
    const b = profile("b");
    s.writeProfiles([a, b]);
    s.readProfiles();
    const handler = vi.fn();
    s.subscribe(handler);

    mem.clear();
    fireStorageEvent(target, null);
    expect(handler).toHaveBeenCalledTimes(1);

    s.writeProfiles([a, b]);
    expect(s.readProfiles()).toEqual([]);

    const fresh = profile("fresh");
    s.writeProfiles([fresh]);
    expect(s.readProfiles()).toEqual([fresh]);
  });

  it("[DATA-12] dispose removes the window storage listener and unsubscribes idempotently", () => {
    const target = new EventTarget();
    const add = vi.spyOn(target, "addEventListener");
    const remove = vi.spyOn(target, "removeEventListener");
    vi.stubGlobal("window", target);
    const mem = memoryStorage();
    const s = createStorage(mem);
    expect(add).toHaveBeenCalledWith("storage", expect.any(Function));
    const storageListener = add.mock.calls.find((call) => call[0] === "storage")?.[1];
    const handler = vi.fn();
    s.subscribe(handler);

    s.dispose();
    s.dispose();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("storage", storageListener);
    fireStorageEvent(target, STORAGE_KEYS.profiles);
    s.writeProfiles([profile("after-dispose")]);
    expect(handler).not.toHaveBeenCalled();
  });

  it("[DATA-13] backend.setItem throwing QuotaExceededError raises StorageWriteError and reports once", () => {
    const reported: unknown[] = [];
    setStorageErrorReporter((event) => reported.push(event));
    const mem = memoryStorage();
    const s = createStorage(mem);
    mem.setItem = () => {
      throw new DOMException("quota exceeded", "QuotaExceededError");
    };
    let caught: unknown;
    try {
      s.writeSettings(settings());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StorageWriteError);
    expect((caught as StorageWriteError).key).toBe(STORAGE_KEYS.settings);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ key: STORAGE_KEYS.settings, kind: "write" });
  });

  it("[DATA-22] legacy flat keys migrate to the default profile and active id, then are removed", () => {
    const mem = memoryStorage({
      [STORAGE_KEYS.legacyApiKey]: "sk-old",
      [STORAGE_KEYS.legacyBaseUrl]: "https://old.example/v1",
      [STORAGE_KEYS.legacyProxyUrl]: "http://127.0.0.1:7897",
    });
    const s = createStorage(mem);
    expect(s.readLegacyAndMigrate([])).toEqual({ createdDefaultProfile: true, migratedOptimize: false });
    const profiles = s.readProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      name: "默认节点",
      apiKey: "sk-old",
      baseUrl: "https://old.example/v1",
      proxyUrl: "http://127.0.0.1:7897",
    });
    expect(s.readActiveId()).toBe(profiles[0].id);
    expect(mem.getItem(STORAGE_KEYS.legacyApiKey)).toBeNull();
    expect(mem.getItem(STORAGE_KEYS.legacyBaseUrl)).toBeNull();
    expect(mem.getItem(STORAGE_KEYS.legacyProxyUrl)).toBeNull();
  });

  it("[DATA-22] legacy optimize-node migrates a config only for an existing profile with non-empty fields", () => {
    const node = profile("n1", { optimizeModel: "opt-chat" });
    const mem = memoryStorage({
      [STORAGE_KEYS.profiles]: JSON.stringify([node]),
      [STORAGE_KEYS.legacyOptimizeNode]: "n1",
    });
    const s = createStorage(mem);
    const result = s.readLegacyAndMigrate(s.readProfiles());
    expect(result.migratedOptimize).toBe(true);
    expect(s.readOptimizeConfig()).toEqual({
      baseUrl: node.baseUrl,
      apiKey: node.apiKey,
      proxyUrl: node.proxyUrl,
      model: "opt-chat",
    });
    expect(mem.getItem(STORAGE_KEYS.legacyOptimizeNode)).toBeNull();
  });

  it("[DATA-22] missing profile or empty optimize fields leave legacy optimize-node untouched", () => {
    const missing = memoryStorage({ [STORAGE_KEYS.legacyOptimizeNode]: "ghost" });
    expect(createStorage(missing).readLegacyAndMigrate([]).migratedOptimize).toBe(false);
    expect(missing.getItem(STORAGE_KEYS.legacyOptimizeNode)).toBe("ghost");

    const emptyNode = profile("n1");
    const mem = memoryStorage({
      [STORAGE_KEYS.profiles]: JSON.stringify([emptyNode]),
      [STORAGE_KEYS.legacyOptimizeNode]: "n1",
    });
    const s = createStorage(mem);
    expect(s.readLegacyAndMigrate(s.readProfiles()).migratedOptimize).toBe(false);
    expect(mem.getItem(STORAGE_KEYS.legacyOptimizeNode)).toBe("n1");
    expect(s.readOptimizeConfig()).toEqual(EMPTY_OPTIMIZE_CONFIG);
  });

  it("[DATA-22] EMPTY_OPTIMIZE_CONFIG is frozen and readOptimizeConfig returns fresh copies", () => {
    const s = createStorage(memoryStorage());
    const first = s.readOptimizeConfig();
    expect(first).toEqual(EMPTY_OPTIMIZE_CONFIG);
    expect(first).not.toBe(EMPTY_OPTIMIZE_CONFIG);
    expect(Object.isFrozen(EMPTY_OPTIMIZE_CONFIG)).toBe(true);
    first.baseUrl = "https://changed";
    expect(s.readOptimizeConfig()).toEqual(EMPTY_OPTIMIZE_CONFIG);
  });

  it("[DATA-24] never reads or writes prompt_cache keys", () => {
    const mem = memoryStorage({ prompt_cache: "keep-me", [STORAGE_KEYS.settings]: JSON.stringify(settings()) });
    const accesses: string[] = [];
    const rawGet = mem.getItem.bind(mem);
    const rawSet = mem.setItem.bind(mem);
    const rawRemove = mem.removeItem.bind(mem);
    mem.getItem = (key) => {
      accesses.push(`get:${key}`);
      return rawGet(key);
    };
    mem.setItem = (key, value) => {
      accesses.push(`set:${key}`);
      rawSet(key, value);
    };
    mem.removeItem = (key) => {
      accesses.push(`remove:${key}`);
      rawRemove(key);
    };
    const s = createStorage(mem);
    s.readSettings();
    s.readProfiles();
    s.readActiveId();
    s.readOptimizeConfig();
    s.readTheme();
    s.readNodeCapabilities();
    s.readNodeSizeCapabilities();
    s.writeSettings(settings());
    s.writeProfiles([profile("p1")]);
    s.writeActiveId("p1");
    s.writeOptimizeConfig({ ...EMPTY_OPTIMIZE_CONFIG });
    s.writeTheme("dark");
    s.writeNodeCapabilities({});
    s.writeNodeSizeCapabilities({});
    s.remove(STORAGE_KEYS.theme);
    expect(accesses.filter((entry) => entry.includes("prompt_cache"))).toEqual([]);
    expect(rawGet("prompt_cache")).toBe("keep-me");
    expect(Object.values(STORAGE_KEYS).every((key) => !key.includes("prompt_cache"))).toBe(true);
  });

  it("isCapabilityFresh uses an inclusive 7-day TTL boundary", () => {
    const now = 1_700_000_000_000;
    expect(isCapabilityFresh({ testedAt: now }, now)).toBe(true);
    expect(isCapabilityFresh({ testedAt: now - TTL_MS }, now)).toBe(true);
    expect(isCapabilityFresh({ testedAt: now - TTL_MS - 1 }, now)).toBe(false);
  });

  it("validates settings enums, strips unknown fields and keeps arbitrary profile ids", () => {
    const valid = validateSettings({
      defaultSize: "16:9",
      defaultQuality: "2k",
      defaultN: 3,
      refQuality: "hd",
      defaultOutputFormat: "gif",
      mode: "banana",
      unknown: true,
    });
    expect(valid).toMatchObject({
      defaultSize: "16:9",
      defaultQuality: "2k",
      defaultN: 3,
      refQuality: "hd",
      defaultOutputFormat: "gif",
      mode: "banana",
    });
    expect(valid).not.toHaveProperty("unknown");
    expect(validateSettings({ defaultQuality: "8k" })).toEqual(DEFAULT_SETTINGS);
    expect(validateSettings({ defaultN: 5 }).defaultN).toBe(1);

    const [p] = validateProfiles([{ id: "weird/id:with space 中文", name: "N", apiKey: "k", extra: "drop" }]);
    expect(p.id).toBe("weird/id:with space 中文");
    expect(p).toMatchObject({ baseUrl: "", proxyUrl: "" });
    expect(p).not.toHaveProperty("extra");
    expect(validateProfiles({})).toEqual([]);
  });

  it("sha256Hex matches known SHA-256 vectors through WebCrypto and the JS fallback", async () => {
    const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(await sha256Hex("abc")).toBe(expected);
    vi.stubGlobal("crypto", {});
    expect(await sha256Hex("abc")).toBe(expected);
  });
});
