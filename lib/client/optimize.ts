import { getErrorMessage, parseErrorResponse } from "@/lib/core/errors";
import { planOptimize } from "@/lib/core/optimize";
import type { ApiProfile, OptimizeConfig } from "@/lib/client/storage";
import { buildApiHeaders } from "@/lib/client/headers";

export type OptimizeEndpoint = {
  apiKey: string;
  baseUrl: string;
  proxyUrl: string;
  nodeId: string;
  nodeName: string;
  optimizeModel: string;
};

export type OptimizeToast = {
  id?: string;
  kind: "success" | "error" | "info";
  message: string;
  description?: string;
  duration?: number;
  action?: { label: string; onClick: () => void };
};

export type OptimizeInput = {
  prompt: string;
  size?: string;
  hasReference?: boolean;
  endpoint: OptimizeEndpoint | null;
  model?: string;
  getCurrentPrompt: () => string;
  applyPrompt: (prompt: string) => void;
};

export type OptimizeController = {
  optimize(input: OptimizeInput): Promise<void>;
  dispose(): void;
};

const TOAST_ID = "prompt-optimize";
const OPTIMIZE_TIMEOUT_MS = 55_000;
const NO_MODEL_GUIDANCE =
  "已保留原文。请在设置里配置「提示词优化接口」（Base URL / Key / 模型）";

function trimmed(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Resolves which endpoint should optimize a prompt. A complete dedicated
 * optimize config wins; otherwise the active generation node is used. The
 * returned endpoint contains only request fields, never a relay access token.
 */
export function resolveOptimizeEndpoint(
  config: OptimizeConfig,
  profiles: ApiProfile[],
  activeId: string
): OptimizeEndpoint | null {
  const configBaseUrl = trimmed(config.baseUrl);
  const configApiKey = trimmed(config.apiKey);
  if (configBaseUrl && configApiKey) {
    return {
      apiKey: configApiKey,
      baseUrl: configBaseUrl,
      proxyUrl: trimmed(config.proxyUrl),
      nodeId: "custom",
      nodeName: "自定义优化接口",
      optimizeModel: trimmed(config.model),
    };
  }

  const wanted = trimmed(activeId);
  let selected = wanted
    ? profiles.find((profile) => profile.id === wanted)
    : undefined;
  if (!selected && wanted) {
    selected = profiles.find((profile) => profile.id.trim() === wanted);
  }
  selected ??= profiles[0];
  if (!selected) return null;

  const nodeId = selected.id.trim() || selected.id;
  return {
    apiKey: trimmed(selected.apiKey),
    baseUrl: trimmed(selected.baseUrl),
    proxyUrl: trimmed(selected.proxyUrl),
    nodeId,
    nodeName: trimmed(selected.name) || nodeId,
    optimizeModel: trimmed(selected.optimizeModel),
  };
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

function readOptimizedPrompt(data: unknown): string {
  if (typeof data !== "object" || data === null) return "";
  const prompt = (data as { prompt?: unknown }).prompt;
  return typeof prompt === "string" ? prompt.trim() : "";
}

export function createOptimizeController(deps: {
  fetch: typeof fetch;
  onToast: (toast: OptimizeToast) => void;
}): OptimizeController {
  let disposed = false;
  let inFlight = false;
  let lastResult: string | null = null;
  let base = "";
  let activeController: AbortController | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  const successToasts = new Set<OptimizeToast>();

  async function optimize(input: OptimizeInput): Promise<void> {
    if (disposed || inFlight) return;
    if (!input.prompt.trim()) return;

    const endpoint = input.endpoint;
    if (!endpoint) {
      deps.onToast({
        id: TOAST_ID,
        kind: "error",
        message: getErrorMessage("OPT_NO_CHAT_MODEL"),
        description: NO_MODEL_GUIDANCE,
        duration: 10000,
      });
      return;
    }

    const plan = planOptimize({
      prompt: input.prompt,
      lastResult: lastResult ?? undefined,
      base,
    });
    if (!plan.base) return;

    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => {
      controller.abort();
    }, OPTIMIZE_TIMEOUT_MS);
    activeTimer = timer;
    inFlight = true;

    try {
      const model = trimmed(endpoint.optimizeModel) || trimmed(input.model);
      const body: Record<string, unknown> = { prompt: plan.base };
      if (model) body.model = model;
      if (input.size !== undefined) body.size = input.size;
      if (input.hasReference !== undefined) body.hasReference = input.hasReference;
      if (plan.avoid !== undefined) body.avoid = plan.avoid;

      const response = await abortable(
        deps.fetch("/api/optimize", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...buildApiHeaders(endpoint),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        }),
        controller.signal
      );
      if (disposed) return;

      let raw: unknown = null;
      try {
        raw = await abortable(response.json(), controller.signal);
      } catch (error) {
        if (controller.signal.aborted) throw error;
        raw = null;
      }
      if (disposed) return;
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      if (!response.ok) {
        const failure = parseErrorResponse(raw);
        const description =
          failure.code === "OPT_NO_CHAT_MODEL"
            ? NO_MODEL_GUIDANCE
            : [failure.details, "已保留原文"].filter(Boolean).join(" · ");
        deps.onToast({
          id: TOAST_ID,
          kind: "error",
          message: failure.message,
          description,
          duration: 10000,
        });
        return;
      }

      const optimized = readOptimizedPrompt(raw);
      if (!optimized) {
        deps.onToast({
          id: TOAST_ID,
          kind: "error",
          message: getErrorMessage("OPT_BAD_RESPONSE"),
          duration: 10000,
        });
        return;
      }

      if (input.getCurrentPrompt().trim() !== plan.requestText) {
        deps.onToast({
          id: TOAST_ID,
          kind: "info",
          message: "提示词已改动，本次优化未应用",
        });
        return;
      }

      if (optimized === plan.base) {
        deps.onToast({
          id: TOAST_ID,
          kind: "info",
          message: "AI 认为这句已经足够好，未做改动",
        });
        return;
      }

      base = plan.base;
      lastResult = optimized;
      input.applyPrompt(optimized);

      const successToast: OptimizeToast = {
        id: TOAST_ID,
        kind: "success",
        message: "已用 AI 优化提示词",
        duration: 6000,
        action: {
          label: "撤销",
          onClick: () => {
            if (disposed) return;
            if (lastResult === null) return;
            if (input.getCurrentPrompt() !== lastResult) return;
            const original = base;
            lastResult = null;
            base = "";
            input.applyPrompt(original);
          },
        },
      };
      successToasts.add(successToast);
      deps.onToast(successToast);
    } catch {
      if (disposed) return;
      deps.onToast({
        id: TOAST_ID,
        kind: "error",
        message: getErrorMessage("OPT_UPSTREAM_FAILED"),
        description: "已保留原文",
        duration: 10000,
      });
    } finally {
      clearTimeout(timer);
      if (activeTimer === timer) activeTimer = null;
      if (activeController === controller) activeController = null;
      inFlight = false;
    }
  }

  function dispose(): void {
    disposed = true;
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    const controller = activeController;
    activeController = null;
    controller?.abort();
    for (const toast of successToasts) {
      delete toast.action;
    }
    successToasts.clear();
    lastResult = null;
    base = "";
    inFlight = false;
  }

  return { optimize, dispose };
}
