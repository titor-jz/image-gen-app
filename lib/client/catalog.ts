import { z } from "zod";

import { parseErrorResponse } from "@/lib/core/errors";
import type { AspectRatio } from "@/lib/core/rules";
import { SIZES } from "@/lib/core/rules";
import type { ApiProfile } from "@/lib/client/storage";
import { buildApiHeaders } from "@/lib/client/headers";

export type ModelInfo = {
  id: string;
  name: string;
  supportedSizes: AspectRatio[];
};

export type ModelCatalogEntry = {
  modelId: string;
  name: string;
  nodes: Array<{ nodeId: string; nodeName: string }>;
};

export type NodeStatusEntry = {
  nodeId: string;
  nodeName: string;
  status: "ok" | "error";
  error?: string;
};

export type CatalogState = {
  catalog: ModelCatalogEntry[];
  nodeStatus: NodeStatusEntry[];
  loading: boolean;
  hasError: boolean;
};

export type CatalogController = {
  refresh(profiles: ApiProfile[], activeId?: string): Promise<void>;
  dispose(): void;
};

export const FALLBACK_IMAGE_MODEL = "gpt-image-2";
const FALLBACK_MODEL_NAME = "GPT-Image2";
const PER_NODE_TIMEOUT_MS = 8000;

const CUSTOM_MODEL_SIZES: AspectRatio[] = SIZES.map((size) => size.value);

/**
 * Adds user-defined model IDs without disturbing upstream models or order.
 * Existing entries, that happen to share an ID, win over a custom model.
 */
export function mergeCustomModels(
  models: ModelInfo[],
  custom?: string[]
): ModelInfo[] {
  const merged: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push({
      id,
      name: model.name.trim() || id,
      supportedSizes: [...model.supportedSizes],
    });
  }
  for (const rawCustomId of custom ?? []) {
    const id = rawCustomId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push({ id, name: id, supportedSizes: [...CUSTOM_MODEL_SIZES] });
  }
  return merged;
}

const aspectRatioSchema = z.enum([
  "auto",
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
  "3:1",
]);

const modelSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().optional(),
  supportedSizes: z.array(aspectRatioSchema),
});

const modelsResponseSchema = z.object({
  models: z.array(modelSchema),
  source: z.literal("upstream"),
});

/** Fetches and validates the image model list for one generation profile. */
export async function fetchImageModels(
  profile: ApiProfile,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<ModelInfo[]> {
  const response = await fetchImpl("/api/models?type=image", {
    method: "GET",
    headers: buildApiHeaders(profile),
    signal,
  });

  let raw: unknown = null;
  try {
    raw = await response.json();
  } catch {
    raw = null;
  }

  if (!response.ok) {
    throw new Error(parseErrorResponse(raw).message);
  }

  const parsed = modelsResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("模型列表响应格式无效");
  }

  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  for (const model of parsed.data.models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    models.push({
      id: model.id,
      name: model.name?.trim() || model.id,
      supportedSizes: model.supportedSizes,
    });
  }
  return models;
}

/** The fields whose change invalidates a node's cached model list. */
export function profileSignature(profile: ApiProfile): string {
  return JSON.stringify([
    profile.id,
    profile.name,
    profile.baseUrl,
    profile.proxyUrl,
    profile.apiKey,
    profile.customModels ?? [],
  ]);
}

type NodeLoad =
  | { profile: ApiProfile; ok: true; models: ModelInfo[] }
  | { profile: ApiProfile; ok: false; error: string };

function fallbackCatalog(): ModelCatalogEntry[] {
  return [{ modelId: FALLBACK_IMAGE_MODEL, name: FALLBACK_MODEL_NAME, nodes: [] }];
}

function nodeNameOf(profile: ApiProfile): string {
  return profile.name.trim() || profile.id;
}

/** Rejects when the given signal aborts, even if the wrapped promise ignores it. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

export function createCatalogController(deps: {
  fetch: typeof fetch;
  timeoutMs?: number;
  onState: (state: CatalogState) => void;
}): CatalogController {
  const timeoutMs = deps.timeoutMs ?? PER_NODE_TIMEOUT_MS;
  const cache = new Map<string, { signature: string; models: ModelInfo[] }>();
  const activeControllers = new Set<AbortController>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  let generation = 0;
  let lastState: CatalogState = {
    catalog: fallbackCatalog(),
    nodeStatus: [],
    loading: false,
    hasError: false,
  };

  function emit(state: CatalogState): void {
    if (disposed) return;
    lastState = state;
    deps.onState(state);
  }

  async function loadNode(profile: ApiProfile): Promise<NodeLoad> {
    const signature = profileSignature(profile);
    const cached = cache.get(profile.id);
    if (cached && cached.signature === signature) {
      return { profile, ok: true, models: cached.models };
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    activeTimers.add(timer);
    try {
      const fetched = await abortable(
        fetchImageModels(profile, deps.fetch, controller.signal),
        controller.signal
      );
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const models = mergeCustomModels(fetched, profile.customModels);
      cache.set(profile.id, { signature, models });
      return { profile, ok: true, models };
    } catch (error) {
      if (timedOut) {
        return { profile, ok: false, error: `请求超时（${timeoutMs}ms）` };
      }
      const message =
        error instanceof Error && error.message.trim()
          ? error.message
          : "获取模型列表失败";
      return { profile, ok: false, error: message };
    } finally {
      clearTimeout(timer);
      activeTimers.delete(timer);
      activeControllers.delete(controller);
    }
  }

  async function refresh(
    profiles: ApiProfile[],
    activeId?: string
  ): Promise<void> {
    void activeId;
    if (disposed) return;

    generation += 1;
    const round = generation;
    const previousControllers = Array.from(activeControllers);
    activeControllers.clear();
    for (const controller of previousControllers) controller.abort();
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();

    emit({ ...lastState, loading: true, hasError: false });

    const usable = profiles.filter((profile) => profile.apiKey.trim() !== "");
    if (usable.length === 0) {
      emit({
        catalog: fallbackCatalog(),
        nodeStatus: [],
        loading: false,
        hasError: false,
      });
      return;
    }

    const loads = await Promise.all(usable.map(loadNode));
    if (disposed || generation !== round) return;

    const nodeStatus: NodeStatusEntry[] = [];
    let hasError = false;
    let succeeded = false;
    const byModel = new Map<string, ModelCatalogEntry>();

    for (const load of loads) {
      const { profile } = load;
      const nodeName = nodeNameOf(profile);
      if (!load.ok) {
        hasError = true;
        nodeStatus.push({
          nodeId: profile.id,
          nodeName,
          status: "error",
          error: load.error,
        });
        continue;
      }
      succeeded = true;
      nodeStatus.push({ nodeId: profile.id, nodeName, status: "ok" });
      for (const model of load.models) {
        let entry = byModel.get(model.id);
        if (!entry) {
          entry = {
            modelId: model.id,
            name: model.name.trim() || model.id,
            nodes: [],
          };
          byModel.set(model.id, entry);
        }
        if (!entry.nodes.some((node) => node.nodeId === profile.id)) {
          entry.nodes.push({ nodeId: profile.id, nodeName });
        }
      }
    }

    emit({
      catalog: succeeded ? Array.from(byModel.values()) : fallbackCatalog(),
      nodeStatus,
      loading: false,
      hasError,
    });
  }

  function dispose(): void {
    disposed = true;
    generation += 1;
    for (const controller of activeControllers) controller.abort();
    activeControllers.clear();
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    cache.clear();
  }

  return { refresh, dispose };
}
