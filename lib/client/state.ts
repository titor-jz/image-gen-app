import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import type { HistoryRecordV5, ResultMeta } from "@/lib/client/db";
import type { ReferenceQuality } from "@/lib/client/images";
import { MAX_REFERENCES, prepareReferences } from "@/lib/client/reference-input";
import {
  DEFAULT_SETTINGS,
  EMPTY_OPTIMIZE_CONFIG,
  type ApiProfile,
  type AppSettings,
  type ClientStorage,
  type OptimizeConfig,
} from "@/lib/client/storage";
import type { BananaEditTarget } from "@/lib/core/banana-edit-target";
import type { ErrorCode } from "@/lib/core/errors";
import type { AspectRatio, GenerateMode, OutputFormat, Quality } from "@/lib/core/rules";
import { modeForNodeKind } from "@/lib/core/rules";
import { profileMatchesMode } from "@/lib/client/routing";
import type { GenerateResult } from "@/lib/types";

export type ReferenceItem = {
  id: string;
  label: number;
  blob: Blob;
  mime: string;
  width: number;
  height: number;
  sha256: string;
  previewUrl: string;
  fileName: string;
};
export type ClientResult = ResultMeta & { blob: Blob; thumbBlob?: Blob };
export type ModelCatalogEntry = { modelId: string; name: string; nodes: Array<{ nodeId: string; nodeName: string }> };
export type NodeStatusEntry = { nodeId: string; nodeName: string; status: "ok" | "error"; error?: string };
export type GenTaskStatus = "submitting" | "polling" | "success" | "failed" | "timeout" | "cancelled";
export type GenTask = {
  id: string;
  batchId: string;
  slot: number;
  prompt: string;
  model: string;
  size: string;
  quality: string;
  status: GenTaskStatus;
  progress: number;
  elapsedSec: number;
  result?: GenerateResult;
  error?: string;
  taskId?: string;
  requestId?: string;
  compareGroup?: string;
  node?: { id: string; name: string; baseUrl: string; proxyUrl?: string; apiKey?: string };
  createdAt: number;
};
export type SettingsSummary = Pick<SettingsState, "model" | "size" | "quality" | "n" | "refQuality" | "outputFormat" | "compareMode" | "modelB" | "nodeBId" | "mode">;
export type TaskSummary = { total: number; active: number; succeeded: number; failed: number; timeout: number; cancelled: number; terminal: number };

export type ConfigState = {
  hydrated: boolean;
  profiles: ApiProfile[];
  activeId: string;
  optimizeConfig: OptimizeConfig;
  catalog: ModelCatalogEntry[];
  nodeStatus: NodeStatusEntry[];
  catalogLoading: boolean;
  catalogError: boolean;
  hydrate: () => Promise<void>;
  saveProfile: (profile: ApiProfile) => void;
  deleteProfile: (id: string) => void;
  setActiveId: (id: string) => void;
  saveOptimizeConfig: (config: OptimizeConfig) => void;
  setCatalog: (catalog: ModelCatalogEntry[], nodeStatus: NodeStatusEntry[]) => void;
  setCatalogLoading: (loading: boolean, error?: unknown) => void;
};

export type SettingsState = {
  prompt: string;
  references: ReferenceItem[];
  primaryRefId: string | null;
  model: string;
  size: AspectRatio;
  quality: Quality;
  n: 1 | 2 | 3 | 4;
  refQuality: ReferenceQuality; refQualityManual: boolean;
  outputFormat: OutputFormat;
  compareMode: boolean;
  modelB: string;
  nodeBId: string;
  mode: GenerateMode;
  bananaTransparent: boolean;
  bananaSvgLayer: boolean;
  bananaLayers: boolean;
  bananaLayerCount: 2 | 3 | 4 | 5;
  bananaBrandColor: string;
  bananaBrandFont: string;
  setPrompt: (value: string) => void;
  setModel: (value: string) => void;
  setSize: (value: AspectRatio) => void;
  setQuality: (value: Quality) => void;
  setN: (value: number) => void;
  setRefQuality: (value: ReferenceQuality) => void;
  setOutputFormat: (value: OutputFormat) => void;
  setCompareMode: (value: boolean) => void;
  setModelB: (value: string) => void;
  setNodeBId: (value: string) => void;
  setMode: (mode: GenerateMode, throwOnError?: boolean) => void;
  setBananaTransparent: (value: boolean) => void;
  setBananaSvgLayer: (value: boolean) => void;
  setBananaLayers: (value: boolean) => void;
  setBananaLayerCount: (value: 2 | 3 | 4 | 5) => void;
  setBananaBrandColor: (value: string) => void;
  setBananaBrandFont: (value: string) => void;
  addReferences: (files: File[]) => Promise<{ errors: string[] }>;
  removeReference: (id: string) => void;
  setPrimaryRef: (id: string | null) => void;
  applyHistorySettings: (record: HistoryRecordV5) => void;
  resetForMode: (mode: GenerateMode) => void;
};

export type TaskState = {
  tasks: GenTask[];
  results: ClientResult[];
  resultsRevision: number;
  loadingCount: number;
  error: string | undefined;
  errorCode: ErrorCode | undefined;
  viewerId: string | null;
  repaintResultId: string | null;
  repaintTarget: BananaEditTarget | null;
  repaintReferenceId: string | null;
  recolorResultId: string | null;
  recolorTarget: BananaEditTarget | null;
  relayLogResultId: string | null;
  historyOpen: boolean;
  settingsOpen: boolean;
  setTasks: (tasks: GenTask[]) => void;
  updateTask: (id: string, patchOrFn: Partial<GenTask> | ((task: GenTask) => Partial<GenTask>)) => void;
  addTask: (task: GenTask) => void;
  removeTask: (id: string) => void;
  clearTasks: () => void;
  setResults: (results: ClientResult[]) => void;
  addResult: (result: ClientResult) => void;
  replaceResult: (result: ClientResult) => void;
  removeResult: (id: string) => void;
  setLoading: (n: number) => void;
  incLoading: (by?: number) => void;
  decLoading: (by?: number) => void;
  setError: (message?: string, code?: ErrorCode) => void;
  clearError: () => void;
  openViewer: (id: string) => void;
  closeViewer: () => void;
  openRepaint: (id: string, target?: BananaEditTarget) => void;
  closeRepaint: () => void;
  openReferenceRepaint: (id: string) => void;
  closeReferenceRepaint: () => void;
  openRecolor: (id: string, target?: BananaEditTarget) => void;
  closeRecolor: () => void;
  openRelayLog: (id: string) => void;
  closeRelayLog: () => void;
  setHistoryOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
};

const ASPECT_RATIOS: readonly string[] = ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "3:1"];
const QUALITY_VALUES: readonly string[] = ["1k", "2k", "4k"];
const OUTPUT_FORMAT_VALUES: readonly string[] = ["static", "gif", "svg"];
const REF_QUALITY_VALUES: readonly string[] = ["auto", "hd", "original"];
const MODE_VALUES: readonly string[] = ["standard", "banana"];
const isAspectRatio = (value: unknown): value is AspectRatio => typeof value === "string" && ASPECT_RATIOS.includes(value);
const isQuality = (value: unknown): value is Quality => typeof value === "string" && QUALITY_VALUES.includes(value);
const isOutputFormat = (value: unknown): value is OutputFormat => typeof value === "string" && OUTPUT_FORMAT_VALUES.includes(value);
const isRefQuality = (value: unknown): value is ReferenceQuality => typeof value === "string" && REF_QUALITY_VALUES.includes(value);
const isMode = (value: unknown): value is GenerateMode => typeof value === "string" && MODE_VALUES.includes(value);

let storageRef: ClientStorage | null = null;
let errorReporter: ((error: unknown) => void) | null = null;
let unsubscribeStorage: (() => void) | null = null;
let hydrationPromise: Promise<void> | null = null;
let hydrationWaiters: Array<() => void> = [];
let handlingStorage = false;

function reportError(error: unknown): void {
  if (!errorReporter) return;
  try { errorReporter(error); } catch { /* reporter failures never break state handling */ }
}

function normalizeActive(activeId: string, profiles: ApiProfile[]): string {
  if (activeId === "") return "";
  return profiles.some((profile) => profile.id === activeId) ? activeId : (profiles[0]?.id ?? "");
}

type Snapshot = { profiles: ApiProfile[]; activeId: string; optimizeConfig: OptimizeConfig; settings: AppSettings };

function readSnapshot(migrate: boolean): Snapshot {
  const storage = storageRef;
  let profiles: ApiProfile[] = [];
  let activeId = "";
  let optimizeConfig: OptimizeConfig = { ...EMPTY_OPTIMIZE_CONFIG };
  let settings: AppSettings = { ...DEFAULT_SETTINGS };
  if (!storage) return { profiles, activeId, optimizeConfig, settings };
  try { profiles = storage.readProfiles(); } catch (error) { reportError(error); }
  try { activeId = normalizeActive(storage.readActiveId(), profiles); } catch (error) { reportError(error); }
  try { optimizeConfig = storage.readOptimizeConfig(); } catch (error) { reportError(error); }
  try { settings = storage.readSettings(); } catch (error) { reportError(error); }
  if (migrate) {
    try {
      const result = storage.readLegacyAndMigrate(profiles);
      if (result.createdDefaultProfile || result.migratedOptimize) {
        try { profiles = storage.readProfiles(); } catch (error) { reportError(error); }
        try { activeId = normalizeActive(storage.readActiveId(), profiles); } catch (error) { reportError(error); }
        try { optimizeConfig = storage.readOptimizeConfig(); } catch (error) { reportError(error); }
      }
    } catch (error) { reportError(error); }
  }
  return { profiles, activeId, optimizeConfig, settings };
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function applyPersisted(settings: AppSettings): void {
  const current = useSettingsStore.getState();
  const patch: Partial<SettingsState> = {};
  if (current.model !== settings.defaultModel) patch.model = settings.defaultModel;
  if (current.size !== settings.defaultSize) patch.size = settings.defaultSize;
  if (current.quality !== settings.defaultQuality) patch.quality = settings.defaultQuality;
  if (current.n !== settings.defaultN) patch.n = settings.defaultN;
  const refQuality = settings.mode === "banana" && !settings.refQualityManual && settings.refQuality === "auto" ? "original" : settings.refQuality; if (current.refQuality !== refQuality) patch.refQuality = refQuality;
  if (current.refQualityManual !== Boolean(settings.refQualityManual)) patch.refQualityManual = Boolean(settings.refQualityManual);
  if (current.outputFormat !== settings.defaultOutputFormat) patch.outputFormat = settings.defaultOutputFormat;
  if (current.mode !== settings.mode) patch.mode = settings.mode;
  if (settings.mode === "banana" && current.compareMode) patch.compareMode = false;
  if (Object.keys(patch).length > 0) useSettingsStore.setState(patch);
}

function applySnapshot(snapshot: Snapshot): void {
  const current = useConfigStore.getState();
  const patch: Partial<ConfigState> = {};
  if (!sameJson(current.profiles, snapshot.profiles)) patch.profiles = snapshot.profiles;
  if (current.activeId !== snapshot.activeId) patch.activeId = snapshot.activeId;
  if (!sameJson(current.optimizeConfig, snapshot.optimizeConfig)) patch.optimizeConfig = snapshot.optimizeConfig;
  if (Object.keys(patch).length > 0) useConfigStore.setState(patch);
  applyPersisted(snapshot.settings);
}

function syncFromStorage(): void {
  if (!storageRef) return;
  applySnapshot(readSnapshot(false));
}

function handleStorageEvent(): void {
  if (handlingStorage) return;
  handlingStorage = true;
  try { if (storageRef) applySnapshot(readSnapshot(false)); } catch (error) { reportError(error); } finally { handlingStorage = false; }
}

function rollbackConfig(storage: ClientStorage, before: { profiles: ApiProfile[]; activeId: string }): void {
  try { storage.writeProfiles(before.profiles); } catch { /* best effort */ }
  try { if (storage.readActiveId() !== before.activeId) storage.writeActiveId(before.activeId); } catch { /* best effort */ }
  try { syncFromStorage(); } catch { /* best effort */ }
}

function persistSetting(patch: Partial<AppSettings>, throwOnError = false): boolean {
  const storage = storageRef; if (!storage) return false;
  try { storage.writeSettings({ ...storage.readSettings(), ...patch }); return true; }
  catch (error) { if (throwOnError) throw error; reportError(error); return false; }
}

function revokePreview(previewUrl: string): void {
  if (!previewUrl) return;
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try { URL.revokeObjectURL(previewUrl); } catch { /* ignore unavailable URL implementations */ }
  }
}

function relabelReferences(references: ReferenceItem[]): ReferenceItem[] {
  return references.map((reference, index) => ({ ...reference, label: index + 1 }));
}

function newReferenceId(): string {
  const uuid = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  return "ref-" + uuid;
}

function syncModeForProfile(profile: ApiProfile | null | undefined, throwOnError = false): void { if (profile?.kind) useSettingsStore.getState().setMode(modeForNodeKind(profile.kind), throwOnError); }

export const useConfigStore = create<ConfigState>()(subscribeWithSelector((set, get) => ({
  hydrated: false,
  profiles: [],
  activeId: "",
  optimizeConfig: { ...EMPTY_OPTIMIZE_CONFIG },
  catalog: [],
  nodeStatus: [],
  catalogLoading: false,
  catalogError: false,
  hydrate: () => {
    try {
      if (storageRef) applySnapshot(readSnapshot(false));
      set({ hydrated: true });
    } catch (error) {
      reportError(error);
      set({ hydrated: true });
    }
    return Promise.resolve();
  },
  saveProfile: (profile) => {
    const storage = storageRef;
    if (!storage) return;
    const before = { profiles: get().profiles, activeId: get().activeId };
    const exists = before.profiles.some((item) => item.id === profile.id);
    const next = exists ? before.profiles.map((item) => (item.id === profile.id ? profile : item)) : [...before.profiles, profile];
    try {
      storage.writeProfiles(next);
      if (!before.activeId && next.length > 0) storage.writeActiveId(profile.id);
      syncFromStorage();
      if (get().activeId === profile.id) syncModeForProfile(profile);
    } catch (error) {
      reportError(error);
      rollbackConfig(storage, before);
      throw error;
    }
  },
  deleteProfile: (id) => {
    const storage = storageRef;
    if (!storage) return;
    const before = { profiles: get().profiles, activeId: get().activeId };
    const remaining = before.profiles.filter((profile) => profile.id !== id);
    if (remaining.length === before.profiles.length) return;
    const nextActive = before.activeId === id || !remaining.some((profile) => profile.id === before.activeId)
      ? (remaining[0]?.id ?? "")
      : before.activeId;
    try {
      storage.writeProfiles(remaining);
      if (nextActive !== before.activeId) storage.writeActiveId(nextActive);
      syncFromStorage();
      syncModeForProfile(get().profiles.find((profile) => profile.id === get().activeId));
    } catch (error) {
      reportError(error);
      rollbackConfig(storage, before);
      throw error;
    }
  },
  setActiveId: (id) => {
    const storage = storageRef;
    if (!storage) return;
    const current = get();
    if (id !== "" && !current.profiles.some((profile) => profile.id === id)) return;
    if (id === current.activeId) return;
    try {
      storage.writeActiveId(id);
      syncFromStorage();
      set({ activeId: id });
    } catch (error) {
      reportError(error);
      throw error;
    }
    try {
      syncModeForProfile(current.profiles.find((profile) => profile.id === id), true);
    } catch (error) {
      try { storage.writeActiveId(current.activeId); syncFromStorage(); } catch (rollbackError) { reportError(rollbackError); }
      set({ activeId: current.activeId });
      reportError(error);
      throw error;
    }
  },
  saveOptimizeConfig: (config) => {
    const storage = storageRef;
    if (!storage) return;
    try {
      storage.writeOptimizeConfig({ ...config });
      syncFromStorage();
    } catch (error) {
      reportError(error);
      throw error;
    }
  },
  setCatalog: (catalog, nodeStatus) => { set({ catalog, nodeStatus }); },
  setCatalogLoading(loading, error) {
    const patch: Partial<ConfigState> = { catalogLoading: loading };
    if (arguments.length > 1) patch.catalogError = Boolean(error);
    set(patch);
  },
})));

export const useSettingsStore = create<SettingsState>()(subscribeWithSelector((set, get) => ({
  prompt: "",
  references: [],
  primaryRefId: null,
  model: "gpt-image-2",
  size: "auto",
  quality: "1k",
  n: 1,
  refQuality: "auto",
  refQualityManual: false,
  outputFormat: "static",
  compareMode: false,
  modelB: "gpt-image-2",
  nodeBId: "",
  mode: "standard",
  bananaTransparent: false,
  bananaSvgLayer: false,
  bananaLayers: false,
  bananaLayerCount: 5,
  bananaBrandColor: "",
  bananaBrandFont: "",
  setPrompt: (value) => set({ prompt: value }),
  setModel: (value) => {
    if (get().model === value) return;
    if (persistSetting({ defaultModel: value })) set({ model: value });
  },
  setSize: (value) => {
    if (!isAspectRatio(value) || get().size === value) return;
    if (persistSetting({ defaultSize: value })) set({ size: value });
  },
  setQuality: (value) => {
    if (!isQuality(value) || get().quality === value) return;
    if (persistSetting({ defaultQuality: value })) set({ quality: value });
  },
  setN: (value) => {
    if (value !== 1 && value !== 2 && value !== 3 && value !== 4) return;
    if (get().n === value) return;
    if (persistSetting({ defaultN: value })) set({ n: value });
  },
  setRefQuality: (value) => {
    if (!isRefQuality(value) || get().refQuality === value) return;
    if (persistSetting({ refQuality: value, refQualityManual: true })) set({ refQuality: value, refQualityManual: true });
  },
  setOutputFormat: (value) => {
    if (!isOutputFormat(value) || get().outputFormat === value) return;
    if (persistSetting({ defaultOutputFormat: value })) set({ outputFormat: value });
  },
  setCompareMode: (value) => set({ compareMode: value }),
  setModelB: (value) => set({ modelB: value }),
  setNodeBId: (value) => set({ nodeBId: value }),
  setMode: (mode, throwOnError = false) => {
    const current = get();
    if (!isMode(mode)) return;
    if (current.mode === mode) {
      if (mode === "banana" && current.compareMode) set({ compareMode: false });
      return;
    }
    const nextRefQuality = !current.refQualityManual && ((mode === "banana" && current.refQuality === "auto") || (mode === "standard" && current.refQuality === "original")) ? (mode === "banana" ? "original" : "auto") : current.refQuality; const qualityChanged = nextRefQuality !== current.refQuality;
    if (!persistSetting({ mode, ...(qualityChanged ? { refQuality: nextRefQuality } : {}) }, throwOnError)) return;
    set({ ...(mode === "banana" ? { compareMode: false } : {}), mode, ...(qualityChanged ? { refQuality: nextRefQuality } : {}) });
    const cfg = useConfigStore.getState();
    if (!cfg.profiles.some((profile) => profile.id === cfg.activeId && profileMatchesMode(profile, mode))) cfg.setActiveId(cfg.profiles.find((profile) => profileMatchesMode(profile, mode))?.id ?? "");
  },
  setBananaTransparent: (value) => set({ bananaTransparent: value }),
  setBananaSvgLayer: (value) => set({ bananaSvgLayer: value }),
  setBananaLayers: (value) => set({ bananaLayers: value }),
  setBananaLayerCount: (value) => {
    if (value === 2 || value === 3 || value === 4 || value === 5) set({ bananaLayerCount: value });
  },
  setBananaBrandColor: (value) => set({ bananaBrandColor: value }),
  setBananaBrandFont: (value) => set({ bananaBrandFont: value }),
  addReferences: async (files) => {
    const { references: prepared, errors } = await prepareReferences(files, get().references.length, get().refQuality);
    const state = get();
    const capacity = Math.max(0, MAX_REFERENCES - state.references.length);
    const accepted = prepared.slice(0, capacity);
    const nextErrors = [...errors];
    if (accepted.length < prepared.length && !nextErrors.includes(`最多上传 ${MAX_REFERENCES} 张`)) {
      nextErrors.push(`最多上传 ${MAX_REFERENCES} 张`);
    }
    if (accepted.length === 0) return { errors: nextErrors };
    const added: ReferenceItem[] = accepted.map((item) => ({
      id: newReferenceId(),
      label: 0,
      blob: item.blob,
      mime: item.mime,
      width: item.width,
      height: item.height,
      sha256: item.sha256,
      previewUrl: typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(item.blob)
        : "",
      fileName: item.fileName,
    }));
    set({ references: relabelReferences([...state.references, ...added]) });
    return { errors: nextErrors };
  },
  removeReference: (id) => {
    const state = get();
    const removed = state.references.find((reference) => reference.id === id);
    if (!removed) return;
    revokePreview(removed.previewUrl);
    const references = relabelReferences(state.references.filter((reference) => reference.id !== id));
    const primaryRefId = state.primaryRefId === id || (state.primaryRefId !== null && !references.some((reference) => reference.id === state.primaryRefId))
      ? null
      : state.primaryRefId;
    set({ references, primaryRefId });
  },
  setPrimaryRef: (id) => {
    if (id === null) { set({ primaryRefId: null }); return; }
    const state = get();
    if (state.references.length < 2 || !state.references.some((reference) => reference.id === id)) return;
    set({ primaryRefId: id });
  },
  applyHistorySettings: (record) => {
    const current = get();
    const params = record.params;
    const mode = isMode(record.mode) ? record.mode : isMode(params.mode) ? params.mode : current.mode;
    const next: Partial<SettingsState> = {
      prompt: typeof params.prompt === "string" ? params.prompt : "",
      mode,
      compareMode: mode === "banana" ? false : params.compareMode === true,
      references: [],
      primaryRefId: null,
    };
    if (typeof params.model === "string") next.model = params.model;
    if (typeof params.modelB === "string") next.modelB = params.modelB;
    if (isAspectRatio(params.size)) next.size = params.size;
    if (isQuality(params.quality)) next.quality = params.quality;
    if (typeof params.n === "number" && Number.isInteger(params.n) && params.n >= 1 && params.n <= 4) next.n = params.n as 1 | 2 | 3 | 4;
    if (isRefQuality(params.refQuality)) { next.refQuality = params.refQuality; next.refQualityManual = true; }
    if (isOutputFormat(params.outputFormat)) next.outputFormat = params.outputFormat;
    for (const reference of current.references) revokePreview(reference.previewUrl);
    set(next);
    const storage = storageRef;
    if (!storage) return;
    const state = get();
    try {
      storage.writeSettings({
        ...storage.readSettings(),
        defaultModel: state.model,
        defaultSize: state.size,
        defaultQuality: state.quality,
        defaultN: state.n,
        refQuality: state.refQuality, refQualityManual: state.refQualityManual,
        defaultOutputFormat: state.outputFormat,
        mode: state.mode,
      });
    } catch (error) { reportError(error); }
  },
  resetForMode: (mode) => { get().setMode(mode); },
})));

export const useTaskStore = create<TaskState>()(subscribeWithSelector((set, get) => ({
  tasks: [],
  results: [],
  resultsRevision: 0,
  loadingCount: 0,
  error: undefined,
  errorCode: undefined,
  viewerId: null,
  repaintResultId: null,
  repaintTarget: null,
  repaintReferenceId: null,
  recolorResultId: null,
  recolorTarget: null,
  relayLogResultId: null,
  historyOpen: false,
  settingsOpen: false,
  setTasks: (tasks) => set({ tasks }),
  updateTask: (id, patchOrFn) => {
    const tasks = get().tasks;
    const index = tasks.findIndex((task) => task.id === id);
    if (index === -1) return;
    const task = tasks[index];
    const patch = typeof patchOrFn === "function" ? patchOrFn(task) : patchOrFn;
    const nextTasks = tasks.slice();
    nextTasks[index] = { ...task, ...patch, id: task.id };
    set({ tasks: nextTasks });
  },
  addTask: (task) => set({ tasks: [...get().tasks, task] }),
  removeTask: (id) => {
    const tasks = get().tasks;
    const next = tasks.filter((task) => task.id !== id);
    if (next.length !== tasks.length) set({ tasks: next });
  },
  clearTasks: () => set({ tasks: [] }),
  setResults: (results) => set({ results, resultsRevision: get().resultsRevision + 1 }),
  addResult: (result) => set({ results: [result, ...get().results], resultsRevision: get().resultsRevision + 1 }),
  replaceResult: (result) => {
    const results = get().results;
    const index = results.findIndex((item) => item.id === result.id);
    if (index === -1) return;
    const next = results.slice();
    next[index] = result;
    set({ results: next, resultsRevision: get().resultsRevision + 1 });
  },
  removeResult: (id) => {
    const results = get().results;
    const next = results.filter((item) => item.id !== id);
    if (next.length !== results.length) set({ results: next, resultsRevision: get().resultsRevision + 1 });
  },
  setLoading: (n) => set({ loadingCount: Math.max(0, n) }),
  incLoading: (by = 1) => set({ loadingCount: Math.max(0, get().loadingCount + by) }),
  decLoading: (by = 1) => set({ loadingCount: Math.max(0, get().loadingCount - by) }),
  setError: (message, code) => set({ error: message, errorCode: code }),
  clearError: () => set({ error: undefined, errorCode: undefined }),
  openViewer: (id) => set({ viewerId: id }),
  closeViewer: () => set({ viewerId: null }),
  openRepaint: (id, target) => set({ repaintResultId: id, repaintTarget: target ?? null }),
  closeRepaint: () => set({ repaintResultId: null, repaintTarget: null }),
  openReferenceRepaint: (id) => set({ repaintReferenceId: id }),
  closeReferenceRepaint: () => set({ repaintReferenceId: null }),
  openRecolor: (id, target) => set({ recolorResultId: id, recolorTarget: target ?? null }),
  closeRecolor: () => set({ recolorResultId: null, recolorTarget: null }),
  openRelayLog: (id) => set({ relayLogResultId: id }),
  closeRelayLog: () => set({ relayLogResultId: null }),
  setHistoryOpen: (open) => set({ historyOpen: open }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),
})));

export const selectPrompt = (state: SettingsState): string => state.prompt;
export const selectResults = (state: TaskState): ClientResult[] => state.results;

export function selectResultById(id: string): (state: TaskState) => ClientResult | undefined {
  return (state) => state.results.find((result) => result.id === id);
}

let batchTasksCache = new WeakMap<GenTask[], Map<string, GenTask[]>>();
let taskSummaryCache = new WeakMap<GenTask[], TaskSummary>();
let lastSettingsSummary: SettingsSummary | null = null;
let lastSettingsValues: readonly unknown[] | null = null;

export function selectTasksByBatch(batchId: string): (state: TaskState) => GenTask[] {
  return (state) => {
    let byBatch = batchTasksCache.get(state.tasks);
    if (!byBatch) {
      byBatch = new Map();
      batchTasksCache.set(state.tasks, byBatch);
    }
    const cached = byBatch.get(batchId);
    if (cached) return cached;
    const matches = state.tasks.filter((task) => task.batchId === batchId);
    byBatch.set(batchId, matches);
    return matches;
  };
}

export function selectTaskSummary(state: TaskState): TaskSummary {
  const cached = taskSummaryCache.get(state.tasks);
  if (cached) return cached;
  let active = 0, succeeded = 0, failed = 0, timeout = 0, cancelled = 0;
  for (const task of state.tasks) {
    if (task.status === "submitting" || task.status === "polling") active += 1;
    else if (task.status === "success") succeeded += 1;
    else if (task.status === "failed") failed += 1;
    else if (task.status === "timeout") timeout += 1;
    else if (task.status === "cancelled") cancelled += 1;
  }
  const total = state.tasks.length;
  const summary: TaskSummary = { total, active, succeeded, failed, timeout, cancelled, terminal: total - active };
  taskSummaryCache.set(state.tasks, summary);
  return summary;
}

export function selectSettingsSummary(state: SettingsState): SettingsSummary {
  const values: readonly unknown[] = [state.model, state.size, state.quality, state.n, state.refQuality, state.outputFormat, state.compareMode, state.modelB, state.nodeBId, state.mode];
  const previousSummary = lastSettingsSummary;
  const previousValues = lastSettingsValues;
  if (previousSummary && previousValues && values.every((value, index) => value === previousValues[index])) return previousSummary;
  const summary: SettingsSummary = Object.freeze({
    model: state.model,
    size: state.size,
    quality: state.quality,
    n: state.n,
    refQuality: state.refQuality,
    outputFormat: state.outputFormat,
    compareMode: state.compareMode,
    modelB: state.modelB,
    nodeBId: state.nodeBId,
    mode: state.mode,
  });
  lastSettingsSummary = summary;
  lastSettingsValues = values;
  return summary;
}

export function hydrateStores(storage: ClientStorage, opts?: { onError?: (err: unknown) => void }): Promise<void> {
  if (storageRef === storage && hydrationPromise) {
    if (opts) errorReporter = opts.onError ?? null;
    try { applySnapshot(readSnapshot(false)); } catch (error) { reportError(error); }
    useConfigStore.setState({ hydrated: true });
    return hydrationPromise;
  }
  if (unsubscribeStorage) { try { unsubscribeStorage(); } catch { /* ignore */ } }
  unsubscribeStorage = null;
  storageRef = storage;
  errorReporter = opts?.onError ?? null;
  try { applySnapshot(readSnapshot(true)); } catch (error) { reportError(error); }
  useConfigStore.setState({ hydrated: true });
  try { unsubscribeStorage = storage.subscribe(handleStorageEvent); } catch (error) { reportError(error); }
  hydrationPromise = Promise.resolve();
  const waiters = hydrationWaiters;
  hydrationWaiters = [];
  for (const resolve of waiters) resolve();
  return hydrationPromise;
}

export function whenHydrated(): Promise<void> {
  if (useConfigStore.getState().hydrated) return Promise.resolve();
  return new Promise<void>((resolve) => { hydrationWaiters.push(resolve); });
}

export function resetStoresForTests(): void {
  if (unsubscribeStorage) { try { unsubscribeStorage(); } catch { /* ignore */ } }
  unsubscribeStorage = null;
  storageRef = null;
  errorReporter = null;
  hydrationPromise = null;
  hydrationWaiters = [];
  handlingStorage = false;
  for (const reference of useSettingsStore.getState().references) revokePreview(reference.previewUrl);
  useConfigStore.setState({
    hydrated: false,
    profiles: [],
    activeId: "",
    optimizeConfig: { ...EMPTY_OPTIMIZE_CONFIG },
    catalog: [],
    nodeStatus: [],
    catalogLoading: false,
    catalogError: false,
  });
  useSettingsStore.setState({
    prompt: "",
    references: [],
    primaryRefId: null,
    model: "gpt-image-2",
    size: "auto",
    quality: "1k",
    n: 1,
    refQuality: "auto",
    refQualityManual: false,
    outputFormat: "static",
    compareMode: false,
    modelB: "gpt-image-2",
    nodeBId: "",
    mode: "standard",
    bananaTransparent: false,
    bananaSvgLayer: false,
    bananaLayers: false,
    bananaLayerCount: 5,
    bananaBrandColor: "",
    bananaBrandFont: "",
  });
  useTaskStore.setState({
    tasks: [],
    results: [],
    resultsRevision: 0,
    loadingCount: 0,
    error: undefined,
    errorCode: undefined,
    viewerId: null,
    repaintResultId: null,
    repaintTarget: null,
    repaintReferenceId: null,
    recolorResultId: null,
    recolorTarget: null,
    relayLogResultId: null,
    historyOpen: false,
    settingsOpen: false,
  });
  batchTasksCache = new WeakMap();
  taskSummaryCache = new WeakMap();
  lastSettingsSummary = null;
  lastSettingsValues = null;
}