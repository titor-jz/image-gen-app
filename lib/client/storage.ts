import { z } from "zod";
import type { AspectRatio, GenerateMode, NodeKind, OutputFormat, Quality } from "@/lib/core/rules";

export type ApiProfile = { id: string; name: string; baseUrl: string; apiKey: string; proxyUrl: string; accessToken?: string; customModels?: string[]; optimizeModel?: string; kind?: NodeKind };
export type OptimizeConfig = { baseUrl: string; apiKey: string; model: string; proxyUrl: string };
export type AppSettings = { apiKey?: string; defaultModel: string; defaultSize: AspectRatio; defaultQuality: Quality; proxyUrl?: string; defaultN: 1 | 2 | 3 | 4; refQuality: "auto" | "hd" | "original"; refQualityManual?: boolean; defaultOutputFormat: OutputFormat; mode: GenerateMode };
export type NodeCapability = { async: boolean; testedAt: number };
export type NodeSizeCapability = { tier: "1k" | "2k" | "4k"; status: "supported" | "degraded" | "unsupported"; inferred?: boolean; testedAt: number };
export type Theme = "light" | "dark";

export const STORAGE_KEYS = {
  profiles: "image-gen-api-profiles", activeId: "image-gen-api-active", optimizeConfig: "image-gen-optimize-config",
  settings: "image-gen-settings", nodeCapabilities: "image-gen-node-capabilities",
  nodeSizeCapabilities: "image-gen-node-size-capabilities", theme: "image-gen-theme",
  legacyApiKey: "image-gen-api-key", legacyBaseUrl: "image-gen-base-url",
  legacyProxyUrl: "image-gen-proxy-url", legacyOptimizeNode: "image-gen-optimize-node",
} as const;

const { settings: SETTING_KEY, profiles: PROFILES_KEY, optimizeConfig: OPTIMIZE_KEY, nodeCapabilities: CAPABILITIES_KEY, nodeSizeCapabilities: SIZE_CAPABILITIES_KEY, theme: THEME_KEY, activeId: ACTIVE_KEY } = STORAGE_KEYS;
const LEGACY_KEYS = [STORAGE_KEYS.legacyApiKey, STORAGE_KEYS.legacyBaseUrl, STORAGE_KEYS.legacyProxyUrl];
const ALL_KEYS: ReadonlySet<string> = new Set<string>(Object.values(STORAGE_KEYS));

const apiProfileSchema = z.object({
  id: z.string(), name: z.string().default(""), baseUrl: z.string().default(""), apiKey: z.string().default(""), proxyUrl: z.string().default(""),
  accessToken: z.string().optional(), customModels: z.array(z.string()).optional(), optimizeModel: z.string().optional(),
  kind: z.enum(["gpt", "banana"]).optional(),
});
const profilesSchema = z.array(apiProfileSchema);
const optimizeConfigSchema = z.object({
  baseUrl: z.string().default(""), apiKey: z.string().default(""), model: z.string().default(""), proxyUrl: z.string().default(""),
});
const settingsSchema = z.object({
  apiKey: z.string().optional(), defaultModel: z.string().default("gpt-image-2"),
  defaultSize: z.enum(["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "3:1"]).default("auto"),
  defaultQuality: z.enum(["1k", "2k", "4k"]).default("1k"), proxyUrl: z.string().optional(),
  defaultN: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).default(1),
  refQuality: z.enum(["auto", "hd", "original"]).default("auto"), refQualityManual: z.boolean().default(false), defaultOutputFormat: z.enum(["static", "gif", "svg"]).default("static"),
  mode: z.enum(["standard", "banana"]).default("standard"),
});
const nodeCapabilitySchema = z.object({ async: z.boolean(), testedAt: z.number() });
const nodeCapabilitiesSchema = z.record(z.string(), nodeCapabilitySchema);
const nodeSizeCapabilitySchema = z.object({ tier: z.enum(["1k", "2k", "4k"]), status: z.enum(["supported", "degraded", "unsupported"]), inferred: z.boolean().optional(), testedAt: z.number() });
const nodeSizeCapabilitiesSchema = z.record(z.string(), nodeSizeCapabilitySchema);

export const EMPTY_OPTIMIZE_CONFIG: Readonly<OptimizeConfig> = Object.freeze({ baseUrl: "", apiKey: "", model: "", proxyUrl: "" });
export const DEFAULT_SETTINGS: Readonly<AppSettings> = Object.freeze(settingsSchema.parse({}));

export type StorageErrorEvent = { key: string; kind: "read" | "write"; error?: unknown };
export type StorageErrorReporter = (event: StorageErrorEvent) => void;
let globalReporter: StorageErrorReporter | null = null;

export function setStorageErrorReporter(reporter: StorageErrorReporter | null): void { globalReporter = reporter; }

export function reportStorageError(event: StorageErrorEvent): void {
  try { globalReporter?.(event); } catch { /* A broken toast handler must not turn a storage failure into a crash. */ }
}

export class StorageWriteError extends Error {
  readonly key: string;
  cause?: unknown;
  constructor(key: string, cause?: unknown) {
    super(`Failed to write storage key "${key}"`);
    this.name = "StorageWriteError";
    this.key = key;
    this.cause = cause;
  }
}

export function validateProfiles(input: unknown): ApiProfile[] {
  const parsed = profilesSchema.safeParse(input);
  return parsed.success ? parsed.data : [];
}
export function validateSettings(input: unknown): AppSettings {
  const parsed = settingsSchema.safeParse(input);
  return parsed.success ? parsed.data : { ...DEFAULT_SETTINGS };
}

export type ClientStorage = {
  readProfiles(): ApiProfile[]; writeProfiles(profiles: ApiProfile[]): void; readActiveId(): string; writeActiveId(id: string): void;
  readOptimizeConfig(): OptimizeConfig; writeOptimizeConfig(config: OptimizeConfig): void; readSettings(): AppSettings; writeSettings(settings: AppSettings): void;
  readTheme(): Theme; writeTheme(theme: Theme): void; readNodeCapabilities(): Record<string, NodeCapability>; writeNodeCapabilities(map: Record<string, NodeCapability>): void;
  readNodeSizeCapabilities(): Record<string, NodeSizeCapability>; writeNodeSizeCapabilities(map: Record<string, NodeSizeCapability>): void;
  readLegacyAndMigrate(profiles: ApiProfile[]): { createdDefaultProfile: boolean; migratedOptimize: boolean }; subscribe(handler: () => void): () => void; remove(key: string): void; dispose(): void;
};
export type CreateStorageOptions = { onError?: StorageErrorReporter };

function sameProfile(a: ApiProfile, b: ApiProfile): boolean { return JSON.stringify(a) === JSON.stringify(b); }

function profilesFromRaw(raw: string | null): ApiProfile[] {
  if (!raw) return [];
  try { const parsed = profilesSchema.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : []; } catch { return []; }
}

function mergeProfiles(base: ApiProfile[], latest: ApiProfile[], incoming: ApiProfile[]): ApiProfile[] {
  const baseById = new Map(base.map((p) => [p.id, p])), latestById = new Map(latest.map((p) => [p.id, p])), incomingById = new Map(incoming.map((p) => [p.id, p]));
  const out: ApiProfile[] = [];
  for (const p of latest) {
    const inc = incomingById.get(p.id), before = baseById.get(p.id);
    if (!inc) { if (!before || !sameProfile(before, p)) out.push(p); continue; }
    if (before && sameProfile(p, before)) out.push(inc);
    else if (before && sameProfile(inc, before)) out.push(p);
    else out.push(inc);
  }
  for (const p of incoming) {
    if (latestById.has(p.id)) continue;
    const before = baseById.get(p.id);
    // Unchanged since our base and gone remotely: this is a remote deletion, not a local add. Local edits/adds survive.
    if (!before || !sameProfile(p, before)) out.push(p);
  }
  return out;
}

export function createStorage(backend: Storage, options?: CreateStorageOptions): ClientStorage {
  const report: StorageErrorReporter = options?.onError ?? reportStorageError;
  const listeners = new Set<() => void>();
  let profilesBaseline: string | null | undefined;
  let profilesObserved: string | null | undefined;
  // profilesBaseline is the snapshot the local view is based on (merge ancestor).
  // profilesObserved is the newest backend snapshot (read/write/storage event) and
  // is refreshed by events without discarding the ancestor needed for merging.

  const notify = (): void => {
    for (const handler of Array.from(listeners)) {
      try { handler(); } catch { /* One failing subscriber must not stop the remaining notifications. */ }
    }
  };

  const readRaw = (key: string): string | null => {
    try { return backend.getItem(key); } catch (error) { report({ key, kind: "read", error }); return null; }
  };

  function parseStored<T>(key: string, schema: z.ZodType<T>): { raw: string | null; value: T | null } {
    const raw = readRaw(key);
    if (raw === null || raw === "") return { raw: null, value: null };
    let error: unknown;
    try {
      const parsed = schema.safeParse(JSON.parse(raw));
      if (parsed.success) return { raw, value: parsed.data };
      error = parsed.error;
    } catch (cause) { error = cause; }
    try { backend.removeItem(key); } catch { /* The read still falls back to its default even if cleanup fails. */ }
    report({ key, kind: "read", error });
    return { raw: null, value: null };
  }

  function writeRaw(key: string, value: string): void {
    try { backend.setItem(key, value); } catch (error) { report({ key, kind: "write", error }); throw new StorageWriteError(key, error); }
    notify();
  }

  function writeParsed<T>(key: string, schema: z.ZodType<T>, value: T): void {
    let checked: T;
    try { checked = schema.parse(value); } catch (error) { report({ key, kind: "write", error }); throw new StorageWriteError(key, error); }
    writeRaw(key, JSON.stringify(checked));
  }

  function readProfiles(): ApiProfile[] {
    const result = parseStored(PROFILES_KEY, profilesSchema);
    profilesBaseline = result.raw;
    profilesObserved = result.raw;
    return result.value ?? [];
  }

  function writeProfiles(input: ApiProfile[]): void {
    let incoming: ApiProfile[];
    try { incoming = profilesSchema.parse(input); } catch (error) { report({ key: PROFILES_KEY, kind: "write", error }); throw new StorageWriteError(PROFILES_KEY, error); }
    const latestRaw = readRaw(PROFILES_KEY);
    profilesObserved = latestRaw;
    if (profilesBaseline !== undefined && profilesObserved !== profilesBaseline) {
      incoming = mergeProfiles(profilesFromRaw(profilesBaseline), profilesFromRaw(profilesObserved), incoming);
    }
    const serialized = JSON.stringify(incoming);
    try { backend.setItem(PROFILES_KEY, serialized); } catch (error) { report({ key: PROFILES_KEY, kind: "write", error }); throw new StorageWriteError(PROFILES_KEY, error); }
    profilesBaseline = serialized;
    profilesObserved = serialized;
    notify();
  }

  function writeSettings(input: AppSettings): void {
    let checked: AppSettings;
    try { checked = settingsSchema.parse(input); } catch (error) { report({ key: SETTING_KEY, kind: "write", error }); throw new StorageWriteError(SETTING_KEY, error); }
    let latest: AppSettings | null = null;
    try {
      const raw = backend.getItem(SETTING_KEY);
      if (raw) { const parsed = settingsSchema.safeParse(JSON.parse(raw)); if (parsed.success) latest = parsed.data; }
    } catch { /* The validated incoming value below replaces an unreadable old value. */ }
    writeRaw(SETTING_KEY, JSON.stringify(latest ? { ...latest, ...checked } : checked));
  }

  function readTheme(): Theme {
    const raw = readRaw(THEME_KEY);
    if (raw === null || raw === "") return "light";
    if (raw === "light" || raw === "dark") return raw;
    try { backend.removeItem(THEME_KEY); } catch { /* Ignore cleanup failures; an invalid theme still falls back to light. */ }
    report({ key: THEME_KEY, kind: "read", error: new Error(`Invalid theme value: ${raw}`) });
    return "light";
  }

  function writeTheme(theme: Theme): void {
    if (theme !== "light" && theme !== "dark") { const error = new Error("Theme must be light or dark"); report({ key: THEME_KEY, kind: "write", error }); throw new StorageWriteError(THEME_KEY, error); }
    writeRaw(THEME_KEY, theme);
  }

  function readLegacyAndMigrate(profiles: ApiProfile[]): { createdDefaultProfile: boolean; migratedOptimize: boolean } {
    let createdDefaultProfile = false, migratedOptimize = false;
    let nextProfiles = profiles;
    if (profiles.length === 0) {
      const baseUrl = readRaw(STORAGE_KEYS.legacyBaseUrl) ?? "", apiKey = readRaw(STORAGE_KEYS.legacyApiKey) ?? "", proxyUrl = readRaw(STORAGE_KEYS.legacyProxyUrl) ?? "";
      if (baseUrl.trim() || apiKey.trim() || proxyUrl.trim()) {
        const id = `profile-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const candidate = apiProfileSchema.safeParse({ id, name: "默认节点", baseUrl, apiKey, proxyUrl });
        if (candidate.success) {
          nextProfiles = [...profiles, candidate.data];
          writeProfiles(nextProfiles);
          writeRaw(ACTIVE_KEY, id);
          for (const key of LEGACY_KEYS) remove(key);
          createdDefaultProfile = true;
        }
      }
    }
    const legacyNode = readRaw(STORAGE_KEYS.legacyOptimizeNode);
    if (legacyNode) {
      let configExists = false;
      try { const raw = backend.getItem(OPTIMIZE_KEY); if (raw) configExists = optimizeConfigSchema.safeParse(JSON.parse(raw)).success; } catch { configExists = false; }
      const node = nextProfiles.find((p) => p.id === legacyNode);
      if (!configExists && node && node.baseUrl.trim() && node.apiKey.trim() && (node.optimizeModel ?? "").trim()) {
        writeParsed(OPTIMIZE_KEY, optimizeConfigSchema, { baseUrl: node.baseUrl, apiKey: node.apiKey, proxyUrl: node.proxyUrl, model: node.optimizeModel ?? "" });
        remove(STORAGE_KEYS.legacyOptimizeNode);
        migratedOptimize = true;
      }
    }
    return { createdDefaultProfile, migratedOptimize };
  }

  function remove(key: string): void {
    try { backend.removeItem(key); } catch (error) { report({ key, kind: "write", error }); throw new StorageWriteError(key, error); }
    notify();
  }

  let disposed = false;
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && !ALL_KEYS.has(event.key)) return;
    if (event.key === null || event.key === PROFILES_KEY) profilesObserved = readRaw(PROFILES_KEY);
    notify();
  };
  const storageTarget = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
  storageTarget?.addEventListener("storage", onStorage);

  function subscribe(handler: () => void): () => void {
    if (disposed) return () => {};
    listeners.add(handler);
    return () => { listeners.delete(handler); };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    listeners.clear();
    storageTarget?.removeEventListener("storage", onStorage);
  }

  return {
    readProfiles, writeProfiles, readTheme, writeTheme, writeSettings, readLegacyAndMigrate, subscribe, remove, dispose,
    readActiveId: () => readRaw(ACTIVE_KEY) ?? "", writeActiveId: (id) => writeRaw(ACTIVE_KEY, id),
    readOptimizeConfig: () => parseStored(OPTIMIZE_KEY, optimizeConfigSchema).value ?? { ...EMPTY_OPTIMIZE_CONFIG },
    writeOptimizeConfig: (config) => writeParsed(OPTIMIZE_KEY, optimizeConfigSchema, config),
    readSettings: () => parseStored(SETTING_KEY, settingsSchema).value ?? { ...DEFAULT_SETTINGS },
    readNodeCapabilities: () => parseStored(CAPABILITIES_KEY, nodeCapabilitiesSchema).value ?? {},
    writeNodeCapabilities: (map) => writeParsed(CAPABILITIES_KEY, nodeCapabilitiesSchema, map),
    readNodeSizeCapabilities: () => parseStored(SIZE_CAPABILITIES_KEY, nodeSizeCapabilitiesSchema).value ?? {},
    writeNodeSizeCapabilities: (map) => writeParsed(SIZE_CAPABILITIES_KEY, nodeSizeCapabilitiesSchema, map),
  };
}

export const CAPABILITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export function isCapabilityFresh(entry: { testedAt: number }, now: number): boolean { return now - entry.testedAt <= CAPABILITY_TTL_MS; }

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number { return (value >>> bits) | (value << (32 - bits)); }

function sha256Fallback(message: Uint8Array): string {
  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const bitLength = message.length * 8;
  const padded = new Uint8Array(((message.length + 9 + 63) >> 6) << 6);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLength >>> 0, false);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = hash[0], b = hash[1], c = hash[2], d = hash[3], e = hash[4], f = hash[5], g = hash[6], h = hash[7];
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25), choose = (e & f) ^ (~e & g);
      const t1 = (h + s1 + choose + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22), majority = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + majority) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0; hash[1] = (hash[1] + b) >>> 0; hash[2] = (hash[2] + c) >>> 0; hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0; hash[5] = (hash[5] + f) >>> 0; hash[6] = (hash[6] + g) >>> 0; hash[7] = (hash[7] + h) >>> 0;
  }
  let hex = "";
  for (let i = 0; i < hash.length; i += 1) hex += hash[i].toString(16).padStart(8, "0");
  return hex;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, "0");
  return hex;
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  if (typeof crypto !== "undefined" && crypto.subtle) {
    try { return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))); } catch { /* fall through to JS digest */ }
  }
  return sha256Fallback(bytes);
}

export async function capabilityKey(profileId: string, baseUrl: string, apiKey: string): Promise<string> {
  return `${profileId}:${(await sha256Hex(`${baseUrl}\n${apiKey}`)).slice(0, 16)}`;
}
