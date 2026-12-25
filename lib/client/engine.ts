/**
 * Zero-based 生成引擎核心（Task 22）。
 *
 * 纯客户端状态机：不依赖 React，不写 useTaskStore。所有状态变化都替换对象，
 * 未变化的任务对象保持引用稳定（React memo 可选）。
 */
import { buildApiHeaders } from "@/lib/client/headers";
import type {
  ClientDb,
  ClaimInFlightResult,
  HistoryParams,
  HistoryRecordV5,
  InFlightTask,
  InFlightV5,
  ResultMeta,
} from "@/lib/client/db";
import { base64ToBlob, createThumbnail, extOf, imageDims, imageHasAlpha, sha256Hex } from "@/lib/client/images";
import { paintQualityFor } from "@/lib/client/mask";
import { useConfigStore, whenHydrated, type ClientResult, type GenTask, type GenTaskStatus, type ReferenceItem } from "@/lib/client/state";
import { capabilityKey, type ClientStorage } from "@/lib/client/storage";
import { observeSizeOutcome, rememberAsyncCapability, shouldSkipAsync } from "@/lib/client/capabilities";
import type { BananaEditTarget } from "@/lib/core/banana-edit-target";
import {
  ApiError,
  ERROR_MESSAGES,
  getErrorMessage,
  parseErrorResponse,
  type ErrorCode,
} from "@/lib/core/errors";
import {
  bananaModelTier,
  isBananaImageModel,
  sniffImageMime,
  validateGenerateRules,
  type AspectRatio,
  type GenerateMode,
  type OutputFormat,
  type Quality,
} from "@/lib/core/rules";
import type { GenerateResult } from "@/lib/types";

export type EngineDeps = {
  fetch: typeof fetch;
  db: ClientDb;
  storage: ClientStorage;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  locks?: LockManager;
  random: () => number;
  reportError?: (err: unknown, context: string) => void;
  toast?: (opts: { title?: string; description?: string; variant?: "success" | "error" | "info" | "warning" }) => void;
};

export type NodeRef = { id: string; name: string; baseUrl: string; proxyUrl: string };
export type ReferenceInput = { label: number; blob: Blob; mime: string; sha256: string };
export type BananaOptions = { transparent: boolean; svgLayer: boolean; brandColor?: string; brandFont?: string; layerCount?: 2 | 3 | 4 | 5 };
export type GenerateRequest = {
  mode: "standard" | "banana";
  prompt: string;
  model: string;
  modelB?: string;
  node: NodeRef;
  nodeB?: NodeRef;
  size: AspectRatio;
  quality: Quality;
  n: 1 | 2 | 3 | 4;
  compareMode: boolean;
  outputFormat: OutputFormat;
  refQuality: "auto" | "hd" | "original";
  primaryRefLabel: number | null;
  references: ReferenceInput[];
  banana: BananaOptions;
  layerGroup?: boolean;
};

export type NdjsonFrame =
  | { type: "heartbeat" }
  | { type: "result"; images: Array<{ b64_json: string; mime: string }>; request_id?: string }
  | { type: "error"; status: number; error: { code: string; message?: string; details?: string; status: number } };

export type EngineState = {
  tasks: GenTask[];
  results: ClientResult[];
  loading: number;
  error?: string;
  errorCode?: ErrorCode;
};

export type EngineCore = {
  generate(req: GenerateRequest): Promise<void>;
  cancelTask(taskId: string): void;
  resumeTask(taskId: string): Promise<void>;
  dismissTask(taskId: string): void;
  recover(): Promise<number>;
  replaceResults(results: ClientResult[]): void;
  subscribe(listener: () => void): () => void;
  getState(): EngineState;
  dispose(): void;
};

export type ReferenceRepaintInput = {
  reference: Pick<ReferenceItem, "id" | "blob" | "mime" | "width" | "height" | "fileName">;
  model: string;
  mask: Blob;
  instruction: string;
  note?: string;
};

export type ReferenceLayerInput = { reference: ReferenceRepaintInput["reference"]; model: string; count: 2 | 3 | 4 | 5; quality: Quality };

export type Engine = EngineCore & {
  upscale(resultId: string, target?: BananaEditTarget): Promise<void>;
  repaint(resultId: string, maskBlob: Blob, instruction: string, note?: string, target?: BananaEditTarget): Promise<void>;
  repaintReference(input: ReferenceRepaintInput): Promise<void>;
  layerReference(input: ReferenceLayerInput): Promise<void>;
  layerResult(resultId: string, count: 2 | 3 | 4 | 5, target?: BananaEditTarget): Promise<void>;
  removeResult(resultId: string): void;
};

export const UPSCALE_PROMPT =
  "将这张图重绘为 4K 超高清版本：构图、内容、颜色与风格必须与原图完全一致，只提升分辨率与细节清晰度。";

export function buildLayerDecomposePrompt(count: 2 | 3 | 4 | 5): string {
  return `Decompose this photograph into exactly ${count} full-frame layers. Output ${count} images with the same aspect ratio and framing. Each image must contain exactly one independent layer with all other areas fully transparent. Preserve every object’s position, pose, shape, color, text and lighting; reconstruct occluded parts plausibly; do not add, remove or restyle anything.`;
}

export type RequestKeyExtra = {
  kind?: "upscale" | "repaint";
  sourceResultId?: string;
  instruction?: string;
  maskSha256?: string;
};

const LEASE_MS = 90_000;
const RENEW_EVERY_MS = 30_000;
const POLL_TIMEOUT_MS = 20_000;
// 本地调试长任务可用 NEXT_PUBLIC_TOTAL_WAIT_MS 覆盖；未设置时保持原来的 300s 总等待上限。
const TOTAL_WAIT_MS = Number(process.env.NEXT_PUBLIC_TOTAL_WAIT_MS) > 0 ? Number(process.env.NEXT_PUBLIC_TOTAL_WAIT_MS) : 300_000;
// 终态任务行按旧实现保留 1.5s 展示后自动移除（timeout 不是终态，保留给「继续等待」）。
const TERMINAL_FADE_MS = 1500;
const BACKOFF_INITIAL_MS = 1500;
const BACKOFF_MAX_MS = 8000;
// 总等待到点后仍要给「超时任务可恢复」留出查得到的窗口，避免 300s 边界与窗口同时到期。
const RECOVER_MAX_AGE_MS = TOTAL_WAIT_MS + 60_000;
// 恢复单飞按模块共享：同页多 engine / StrictMode 都只能有一轮 recover 在跑。
let recoverRun: Promise<number> | null = null;

function normalizeMime(mime: string): string {
  const base = (mime || "").split(";")[0].trim().toLowerCase();
  return base === "image/jpg" ? "image/jpeg" : base;
}

function abortError(): Error {
  try {
    return new DOMException("Aborted", "AbortError");
  } catch {
    const error = new Error("Aborted");
    error.name = "AbortError";
    return error;
  }
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function nodeKey(node: NodeRef | undefined): { id: string; baseUrl: string; proxyUrl: string } | null {
  return node ? { id: node.id, baseUrl: node.baseUrl, proxyUrl: node.proxyUrl } : null;
}

/** RFC 6234 SHA-256（纯 JS 回退；crypto.subtle 不可用时使用）。 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256FallbackHex(data: Uint8Array): string {
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLength = data.length * 8;
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = hash[0], b = hash[1], c = hash[2], d = hash[3];
    let e = hash[4], f = hash[5], g = hash[6], h = hash[7];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0; hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0; hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0; hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0; hash[7] = (hash[7] + h) >>> 0;
  }
  return Array.from(hash, (word) => word.toString(16).padStart(8, "0")).join("");
}

async function sha256HexText(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const digest = await subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      /* WebCrypto 可能因非安全上下文被禁用，落到纯 JS 实现。 */
    }
  }
  return sha256FallbackHex(bytes);
}

/** 幂等去重 key：只使用调用方已缓存的 sha256，绝不对 Blob 重新哈希/压缩。 */
export async function requestKey(req: GenerateRequest, extra?: RequestKeyExtra): Promise<string> {
  const canonical = {
    kind: extra?.kind ?? "generate",
    mode: req.mode,
    prompt: req.prompt.trim(),
    model: req.model,
    modelB: req.modelB?.trim() ?? "",
    node: nodeKey(req.node),
    nodeB: nodeKey(req.nodeB),
    size: req.size,
    quality: req.quality,
    n: req.n,
    outputFormat: req.outputFormat,
    compareMode: req.compareMode,
    refQuality: req.refQuality,
    banana: {
      transparent: req.banana.transparent,
      svgLayer: req.banana.svgLayer,
      brandColor: req.banana.brandColor ?? "",
      brandFont: req.banana.brandFont ?? "",
      layerCount: req.banana.layerCount ?? 0,
    },
    references: req.references.map((reference) => ({ label: reference.label, sha256: reference.sha256 })),
    primaryRefLabel: req.primaryRefLabel,
    sourceResultId: extra?.sourceResultId,
    instructionTrim: extra?.instruction?.trim(),
    maskSha256: extra?.maskSha256,
  };
  return sha256HexText(JSON.stringify(canonical));
}

/** 按节点 id + baseUrl 精确查配置；找不到/无 key 抛 AUTH_MISSING_KEY，绝不回退激活节点。 */
export function buildNodeHeaders(node: NodeRef): Record<string, string> {
  const profiles = useConfigStore.getState().profiles;
  const profile = profiles.find(
    (item) =>
      item.id === node.id &&
      normalizeBaseUrl(item.baseUrl) === normalizeBaseUrl(node.baseUrl) &&
      item.apiKey.trim() !== ""
  );
  if (!profile) throw new ApiError("AUTH_MISSING_KEY");
  return buildApiHeaders(profile);
}

/** 能力记忆的 baseKey：按任务实际节点匹配 profile 并带上凭据指纹；找不到/失败返回 null。 */
async function nodeCapabilityBaseKey(node: NodeRef): Promise<string | null> {
  const profiles = useConfigStore.getState().profiles;
  const profile = profiles.find(
    (item) =>
      item.id === node.id &&
      normalizeBaseUrl(item.baseUrl) === normalizeBaseUrl(node.baseUrl) &&
      item.apiKey.trim() !== ""
  );
  if (!profile) return null;
  try {
    return await capabilityKey(profile.id, profile.baseUrl, profile.apiKey);
  } catch {
    return null;
  }
}

/** 结果元信息：imageDims 失败不影响成功；mime 用 sniff 后的规范化值。 */
export async function deriveResultsMeta(
  blob: Blob,
  ids: { imageId: string; thumbId?: string },
  base: Omit<GenerateResult, "b64_json" | "imageUrl">
): Promise<ResultMeta> {
  let dims: { width: number; height: number } | null = null;
  try {
    dims = await imageDims(blob);
  } catch {
    /* 无解码环境（Node 测试）或缺能力：跳过尺寸测量。 */
  }
  const mime = normalizeMime(blob.type || String(base.mime || "")) || "image/png";
  return {
    ...base,
    mime,
    ...(dims ? { actualWidth: dims.width, actualHeight: dims.height } : {}),
    imageId: ids.imageId,
    ...(ids.thumbId ? { thumbId: ids.thumbId } : {}),
  };
}

export type ParseNdjsonOptions = {
  onRawJson?: (v: unknown) => boolean;
  signal?: AbortSignal;
  /** 返回 true 表示该帧之后不再读流（收到 result 后立刻结束，不等 EOF）。 */
  stopOn?: (f: NdjsonFrame) => boolean;
};

/** NDJSON 流解析：任意分块、CRLF、无尾换行、EOF flush 半行、坏行抛 BAD_RESPONSE。 */
export async function parseNdjsonStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (f: NdjsonFrame) => void,
  opts?: ParseNdjsonOptions
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const signal = opts?.signal;
  let buffer = "";
  const readWithSignal = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!signal) return reader.read();
    if (signal.aborted) throw abortError();
    let onAbort: (() => void) | null = null;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(abortError());
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  };
  let stopped = false;
  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "流式响应解析失败");
    }
    if (opts?.onRawJson) {
      let handled = false;
      try {
        handled = opts.onRawJson(value);
      } catch {
        handled = false;
      }
      if (handled) return;
    }
    await onFrame(value as NdjsonFrame);
    if (opts?.stopOn?.(value as NdjsonFrame)) stopped = true;
  };
  try {
    while (!stopped) {
      const { done, value } = await readWithSignal();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        await handleLine(line);
        if (stopped) break;
        newline = buffer.indexOf("\n");
      }
    }
    if (stopped) {
      try { await reader.cancel(); } catch { /* ignore */ }
      return;
    }
    buffer += decoder.decode();
    if (buffer.trim()) await handleLine(buffer);
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

type DecodedImage = { blob: Blob; mime: string };

type BatchCtx = {
  batchId: string;
  inflightId: string;
  owner: string;
  req: GenerateRequest | null;
  createdAt: number;
  heartbeat: ReturnType<typeof setInterval> | null;
  pendingWrites: number;
  writeChain: Promise<void>;
  released: boolean;
  successes: ClientResult[];
  orders: Map<string, number>;
  recovered: boolean;
  recoveredParams: HistoryParams | null;
  recoveredReferenceCount: number;
  recoveredMode: GenerateMode;
  derived: DerivedSpec | null;
  historyParams: HistoryParams | null;
  layerStarted: boolean;
};

type DerivedSpec = {
  kind: "upscale" | "repaint";
  source: ClientResult;
  sourceBlob: Blob;
  sourceMime: string;
  prompt: string;
  quality: Quality;
  mask: Blob | null;
  note: string;
};

function isTerminal(status: GenTaskStatus): boolean {
  return status === "success" || status === "failed" || status === "cancelled";
}

function errorMessageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildEngine(deps: EngineDeps): Engine {
  let state: EngineState = { tasks: [], results: [], loading: 0 };
  const listeners = new Set<() => void>();
  const controllers = new Map<string, AbortController>();
  const contexts = new Map<string, BatchCtx>();
  const contextsByBatch = new Map<string, BatchCtx>();
  const polling = new Set<string>();
  let disposed = false;
  let idSeq = 0;

  function safeReport(error: unknown, context: string): void {
    try {
      deps.reportError?.(error, context);
    } catch {
      /* 报告器自身抛错不能破坏主流程。 */
    }
  }

  function notify(): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        /* 一个订阅者抛错不影响其他订阅者。 */
      }
    }
  }

  function countLoading(tasks: GenTask[]): number {
    return tasks.filter((task) => task.status === "submitting" || task.status === "polling").length;
  }

  function setState(patch: Partial<EngineState>): void {
    const tasks = patch.tasks ?? state.tasks;
    state = { ...state, ...patch, tasks, loading: countLoading(tasks) };
    notify();
  }

  function getTask(taskId: string): GenTask | undefined {
    return state.tasks.find((task) => task.id === taskId);
  }

  function updateTask(taskId: string, updater: (task: GenTask) => GenTask): GenTask | undefined {
    if (disposed) return undefined;
    const index = state.tasks.findIndex((task) => task.id === taskId);
    if (index < 0) return undefined;
    const previous = state.tasks[index];
    const next = updater(previous);
    if (next === previous) return previous;
    const tasks = state.tasks.slice();
    tasks[index] = next;
    setState({ tasks });
    if (!isTerminal(previous.status) && isTerminal(next.status)) setTimeout(() => { if (!disposed) dismissTask(taskId); }, TERMINAL_FADE_MS);
    return next;
  }

  function newId(): string {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    } catch {
      /* fall through */
    }
    idSeq += 1;
    return `id-${Math.floor(deps.random() * 1e9).toString(36)}-${idSeq}`;
  }

  function ensureController(taskId: string): AbortController {
    let controller = controllers.get(taskId);
    if (!controller) {
      controller = new AbortController();
      controllers.set(taskId, controller);
    }
    return controller;
  }

  function snapshotNode(node: NodeRef): NonNullable<GenTask["node"]> {
    return { id: node.id, name: node.name, baseUrl: node.baseUrl, proxyUrl: node.proxyUrl };
  }

  function clearError(): void {
    if (state.error !== undefined || state.errorCode !== undefined) {
      setState({ error: undefined, errorCode: undefined });
    }
  }

  function failTask(taskId: string, code: ErrorCode, details?: string): void {
    if (disposed) return;
    const current = getTask(taskId);
    if (!current || isTerminal(current.status)) return;
    if (code === "TASK_TIMEOUT" && current.taskId) {
      // 轮询请求超时（例如中转 504）时上游任务仍然存在，保留 taskId 让「继续等待」可续查。
      return markTimeout(taskId);
    }
    const text = getErrorMessage(code, code === "TASK_TIMEOUT" ? (details ? `${details}；本次请求没有可续查的任务 ID，无法继续等待，请重新生成` : "本次请求没有可续查的任务 ID，无法继续等待，请重新生成") : details);
    updateTask(taskId, (task) => ({ ...task, status: "failed", error: text }));
    setState({ error: text, errorCode: code });
    const ctx = contextsByBatch.get(current.batchId);
    if (ctx) maybeRelease(ctx);
  }

  function queueHistory(ctx: BatchCtx): void {
    ctx.pendingWrites += 1;
    ctx.writeChain = ctx.writeChain.then(async () => {
      try {
        await writeBatchHistory(ctx);
      } catch (error) {
        safeReport(new ApiError("HISTORY_WRITE_FAILED", errorMessageText(error)), "history");
        try {
          deps.toast?.({
            title: getErrorMessage("HISTORY_WRITE_FAILED"),
            description: errorMessageText(error),
            variant: "error",
          });
        } catch {
          /* toast 自身抛错不能破坏主流程。 */
        }
      } finally {
        ctx.pendingWrites -= 1;
        maybeRelease(ctx);
      }
    });
  }

  function maybeRelease(ctx: BatchCtx): void {
    if (disposed || ctx.released) return;
    if (ctx.pendingWrites > 0) return;
    const tasks = state.tasks.filter((task) => task.batchId === ctx.batchId);
    if (tasks.some((task) => !isTerminal(task.status))) return;
    ctx.released = true;
    if (ctx.heartbeat !== null) {
      clearInterval(ctx.heartbeat);
      ctx.heartbeat = null;
    }
    void deps.db.releaseInFlight(ctx.inflightId, ctx.owner, ctx.batchId).catch((error: unknown) => {
      safeReport(error, "release");
    });
  }

  function startHeartbeat(ctx: BatchCtx): void {
    if (ctx.heartbeat !== null || !ctx.owner) return;
    ctx.heartbeat = setInterval(() => {
      void deps.db.renewLease(ctx.inflightId, ctx.owner, deps.now(), LEASE_MS).then(
        (ok) => {
          if (!ok) safeReport(new Error("renewLease returned false"), "lease");
        },
        (error: unknown) => safeReport(error, "lease")
      );
    }, RENEW_EVERY_MS);
  }

  function buildHistoryParams(req: GenerateRequest): HistoryParams {
    const banana = req.banana;
    const params: HistoryParams = {
      prompt: req.prompt.trim(),
      model: req.model,
      ...(req.modelB?.trim() ? { modelB: req.modelB.trim() } : {}),
      size: req.size as HistoryParams["size"],
      quality: req.quality as HistoryParams["quality"],
      n: req.mode === "banana" ? 1 : req.n,
      compareMode: req.compareMode,
      outputFormat: req.outputFormat,
      refQuality: req.refQuality,
      mode: req.mode,
    };
    if (req.mode === "banana") {
      params.banana = {
        transparent: Boolean(banana.transparent),
        svgLayer: Boolean(banana.svgLayer),
        ...(banana.brandColor ? { brandColor: banana.brandColor } : {}),
        ...(banana.brandFont ? { brandFont: banana.brandFont } : {}),
      };
      params.bananaTransparent = Boolean(banana.transparent);
      params.bananaSvgLayer = Boolean(banana.svgLayer);
      if (banana.brandColor) params.bananaBrandColor = banana.brandColor;
      if (banana.brandFont) params.bananaBrandFont = banana.brandFont;
    }
    return params;
  }

  function stripResult(result: ClientResult): ResultMeta {
    const copy: Record<string, unknown> = { ...result };
    delete copy.blob;
    delete copy.thumbBlob;
    return copy as unknown as ResultMeta;
  }

  function sortedSuccesses(ctx: BatchCtx): ClientResult[] {
    return [...ctx.successes].sort(
      (a, b) => (ctx.orders.get(a.id) ?? 0) - (ctx.orders.get(b.id) ?? 0)
    );
  }

  function imagesOf(results: ClientResult[]): Record<string, { blob: Blob; mime: string; thumb?: Blob }> {
    const images: Record<string, { blob: Blob; mime: string; thumb?: Blob }> = {};
    for (const result of results) {
      images[result.imageId] = {
        blob: result.blob,
        mime: result.mime,
        ...(result.thumbBlob ? { thumb: result.thumbBlob } : {}),
      };
    }
    return images;
  }

  async function writeBatchHistory(ctx: BatchCtx): Promise<void> {
    const successes = sortedSuccesses(ctx);
    if (ctx.historyParams) {
      const record: HistoryRecordV5 = {
        id: ctx.batchId,
        createdAt: ctx.createdAt,
        mode: "banana",
        referenceCount: 1,
        params: ctx.historyParams,
        results: successes.map(stripResult),
      };
      await deps.db.addHistoryBatch(record, imagesOf(successes));
      return;
    }
    if (!ctx.req) {
      await writeRecoveredHistory(ctx, successes);
      return;
    }
    const record: HistoryRecordV5 = {
      id: ctx.batchId,
      createdAt: ctx.createdAt,
      mode: ctx.req.mode,
      referenceCount: ctx.req.references.length,
      params: buildHistoryParams(ctx.req),
      results: successes.map(stripResult),
    };
    await deps.db.addHistoryBatch(record, imagesOf(successes));
  }

  async function writeRecoveredHistory(ctx: BatchCtx, successes: ClientResult[]): Promise<void> {
    let existing: HistoryRecordV5 | null = null;
    try {
      existing = await deps.db.getHistoryRecord(ctx.batchId);
    } catch {
      existing = null;
    }
    const merged = new Map<string, ResultMeta>();
    for (const old of existing?.results ?? []) merged.set(old.id, old);
    for (const result of successes) merged.set(result.id, stripResult(result));
    const images = imagesOf(successes);
    if (existing) {
      for (const old of existing.results) {
        if (images[old.imageId]) continue;
        try {
          const blob = await deps.db.getImageBlob(old.imageId);
          if (!blob) continue;
          const thumb = await deps.db.getThumbBlob(old.imageId);
          images[old.imageId] = { blob, mime: old.mime, ...(thumb ? { thumb } : {}) };
        } catch {
          /* 旧图取不回来就跳过；不影响新结果入库。 */
        }
      }
    }
    const record: HistoryRecordV5 = {
      id: ctx.batchId,
      createdAt: existing?.createdAt ?? ctx.createdAt,
      mode: ctx.recoveredMode,
      referenceCount: existing?.referenceCount ?? ctx.recoveredReferenceCount,
      // existing 已有字段优先（可能含 outputFormat/refQuality/mode/n/banana）；只用 recovered 补缺失字段。
      params: { ...(ctx.recoveredParams ?? {}), ...(existing?.params ?? {}) } as HistoryParams,
      results: Array.from(merged.values()),
    };
    await deps.db.addHistoryBatch(record, images);
  }

  function addResultToState(ctx: BatchCtx, result: ClientResult, order: number): void {
    ctx.orders.set(result.id, order);
    ctx.successes.push(result);
    const own = state.results.filter((item) => ctx.orders.has(item.id) && item.id !== result.id);
    own.push(result);
    own.sort((a, b) => (ctx.orders.get(a.id) ?? 0) - (ctx.orders.get(b.id) ?? 0));
    const others = state.results.filter((item) => !ctx.orders.has(item.id));
    const firstOwnIndex = state.results.findIndex((item) => ctx.orders.has(item.id) && item.id !== result.id);
    if (firstOwnIndex < 0) {
      setState({ results: [...own, ...others] });
      return;
    }
    // 已有该批结果：只在原批结果所在位置内重排，不把后到的同批结果整体顶到最前。
    setState({ results: [...others.slice(0, firstOwnIndex), ...own, ...others.slice(firstOwnIndex)] });
  }

  async function buildClientResult(
    ctx: BatchCtx,
    task: GenTask,
    image: DecodedImage,
    requestId: string | undefined
  ): Promise<ClientResult> {
    const imageId = newId();
    let thumbBlob: Blob | undefined;
    let thumbId: string | undefined;
    try {
      thumbBlob = await createThumbnail(image.blob, 320);
      if (thumbBlob) thumbId = `${imageId}-thumb`;
    } catch {
      /* 缩略图失败不阻塞成功结果。 */
    }
    const base = {
      id: imageId,
      mime: image.mime,
      prompt: task.prompt,
      model: task.model,
      ...(task.node?.name ? { nodeName: task.node.name } : {}),
      ...(task.node?.id ? { nodeId: task.node.id } : {}),
      ...(task.node?.baseUrl ? { nodeBaseUrl: task.node.baseUrl } : {}),
      quality: task.quality,
      size: (ctx.req?.size ?? (task.size as AspectRatio)),
      createdAt: deps.now(),
      ...(task.requestId ? { requestId: task.requestId } : {}),
      startedAtSec: Math.floor(task.createdAt / 1000),
      ...(task.compareGroup ? { compareGroup: task.compareGroup } : {}),
    } as Omit<GenerateResult, "b64_json" | "imageUrl">;
    if (requestId) base.requestId = requestId;
    const meta = await deriveResultsMeta(image.blob, { imageId, ...(thumbId ? { thumbId } : {}) }, base);
    if (ctx.req?.mode === "banana" && ctx.req.banana.transparent && !ctx.req.banana.svgLayer) {
      try {
        if (await imageHasAlpha(image.blob, meta.mime)) meta.hasAlpha = true;
      } catch {
        /* alpha 检测失败不阻塞结果。 */
      }
    }
    return { ...meta, blob: image.blob, ...(thumbBlob ? { thumbBlob } : {}) };
  }

  async function finishSuccess(
    taskId: string,
    ctx: BatchCtx,
    images: DecodedImage[],
    requestId?: string
  ): Promise<void> {
    const task = getTask(taskId);
    if (!task || isTerminal(task.status)) return;
    const built: ClientResult[] = [];
    for (const image of images) {
      built.push(await buildClientResult(ctx, task, image, requestId));
    }
    if (built.length > 1) {
      const groupKey = `${taskId}-parts`;
      const groupLabel = ctx.req?.layerGroup
        ? `分层 · ${built.length} 张`
        : built.some((item) => item.mime.includes("svg"))
          ? "SVG 图层 · 矢量 + 预览"
          : "同批输出 · 可能是分层图";
      for (const item of built) {
        item.groupKey = groupKey;
        item.groupLabel = groupLabel;
      }
    }
    const current = getTask(taskId);
    if (!current || current.status === "cancelled" || current.status === "success" || current.status === "failed") return;
    const next: GenTask = {
      ...current,
      status: "success",
      progress: 1,
      elapsedSec: Math.floor((deps.now() - current.createdAt) / 1000),
      result: built[0] as unknown as GenerateResult,
      ...(requestId && !current.requestId ? { requestId } : {}),
    };
    updateTask(taskId, () => next);
    for (let i = 0; i < built.length; i += 1) addResultToState(ctx, built[i], current.slot * 1000 + i);
    queueHistory(ctx);
    maybeRelease(ctx);
    if (ctx.req?.mode === "banana" && ctx.req.banana.layerCount && !ctx.derived && built[0] && !ctx.layerStarted) {
      ctx.layerStarted = true;
      void layerResult(built[0].id, ctx.req.banana.layerCount).catch((error) => {
        safeReport(error, "layer");
        try {
          deps.toast?.({ title: "分层失败，原图已保留", description: errorMessageText(error), variant: "warning" });
        } catch { /* ignore */ }
      });
    }
    if (ctx.req?.mode === "standard" && !ctx.derived && task.node) {
      const node = task.node as NodeRef;
      const request = ctx.req;
      void (async () => {
        const baseKey = await nodeCapabilityBaseKey(node);
        const tier = task.quality === "1k" || task.quality === "2k" || task.quality === "4k" ? task.quality : null;
        if (!baseKey || !tier) return;
        for (const result of built) {
          try {
            await observeSizeOutcome(
              deps.storage,
              baseKey,
              {
                tier,
                format: request.outputFormat,
                size: request.size,
                actualWidth: result.actualWidth ?? 0,
                actualHeight: result.actualHeight ?? 0,
              },
              deps.now()
            );
          } catch (error) {
            safeReport(error, "capability");
          }
        }
      })();
    }
    if (ctx.derived) {
      try {
        deps.toast?.(
          ctx.derived.kind === "repaint"
            ? { title: "局部重绘完成", description: `${ctx.derived.note}已替换` }
            : { title: "4K 重绘完成" }
        );
      } catch {
        /* ignore */
      }
    }
  }

  async function decodeImage(item: { b64_json: string; mime: string }): Promise<DecodedImage> {
    if (!item || typeof item.b64_json !== "string" || item.b64_json.length === 0) {
      throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "响应缺少图片数据");
    }
    let raw: Blob;
    try {
      raw = base64ToBlob(item.b64_json, item.mime || "image/png");
    } catch {
      throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "图片数据无法解码");
    }
    const bytes = new Uint8Array(await raw.arrayBuffer());
    const fallback = normalizeMime(item.mime || raw.type || "image/png") || "image/png";
    const sniffed = sniffImageMime(bytes.subarray(0, 512), fallback);
    const mime = normalizeMime(sniffed ?? fallback) || "image/png";
    return { blob: new Blob([bytes], { type: mime }), mime };
  }

  async function consumeNdjson(taskId: string, ctx: BatchCtx, res: Response): Promise<void> {
    if (!res.body) throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
    const signal = ensureController(taskId).signal;
    let gotResult = false;
    await parseNdjsonStream(
      res.body,
      async (frame) => {
        if (disposed) return;
        const current = getTask(taskId);
        if (!current || isTerminal(current.status)) return;
        if (frame.type === "heartbeat") {
          updateTask(taskId, (task) => ({
            ...task,
            elapsedSec: Math.floor((deps.now() - task.createdAt) / 1000),
            progress: Math.min(0.99, Math.max(task.progress, task.progress + 0.05)),
          }));
          return;
        }
        if (frame.type === "result") {
          if (!Array.isArray(frame.images) || frame.images.length === 0) {
            throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "流式响应缺少结果");
          }
          const decoded: DecodedImage[] = [];
          let failedParts = 0;
          for (const item of frame.images) {
            try {
              decoded.push(await decodeImage(item));
            } catch {
              failedParts += 1;
            }
          }
          if (decoded.length === 0) {
            throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "图片数据无法解码");
          }
          gotResult = true;
          await finishSuccess(taskId, ctx, decoded, frame.request_id);
          if (failedParts > 0) {
            const message = `部分输出解码失败（${failedParts} 个），已保留 ${decoded.length} 个成功结果`;
            setState({ error: message, errorCode: "GEN_UPSTREAM_BAD_RESPONSE" });
            safeReport(new ApiError("GEN_UPSTREAM_BAD_RESPONSE", message), "partial-result");
            try {
              deps.toast?.({ title: "部分结果解码失败", description: message, variant: "error" });
            } catch {
              /* ignore */
            }
          }
          return;
        }
        if (frame.type === "error") {
          const raw = frame.error;
          const candidate = raw && typeof raw.code === "string" ? raw.code : "";
          const code: ErrorCode = Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, candidate)
            ? (candidate as ErrorCode)
            : "GEN_UPSTREAM_FAILED";
          throw new ApiError(code, raw?.details ?? raw?.message);
        }
      },
      { signal, stopOn: (frame) => frame.type === "result" }
    );
    if (!gotResult && !disposed) {
      const current = getTask(taskId);
      if (current && current.status === "submitting") {
        throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "流式响应缺少结果");
      }
    }
  }

  async function readErrorPayload(res: Response): Promise<{ code: ErrorCode; details?: string } | null> {
    try {
      const body: unknown = await res.json();
      const parsed = parseErrorResponse(body);
      return { code: parsed.code, details: parsed.details };
    } catch {
      return null;
    }
  }

  async function persistTaskIds(
    ctx: BatchCtx,
    taskId: string,
    upstreamTaskId: string,
    requestId: string | undefined
  ): Promise<void> {
    const task = getTask(taskId);
    if (!task) return;
    try {
      const ok = await deps.db.updateInFlight(ctx.inflightId, ctx.owner, (record: InFlightV5) => ({
        ...record,
        tasks: record.tasks.map((item) =>
          item.id === taskId
            ? {
                ...item,
                taskId: upstreamTaskId,
                ...(requestId ? { requestId } : {}),
                createdAt: task.createdAt,
              }
            : item
        ),
      }));
      if (!ok) safeReport(new Error("updateInFlight rejected the lease owner"), "inflight-update");
    } catch (error) {
      safeReport(error, "inflight-update");
    }
  }

  async function consumeAsyncResponse(taskId: string, ctx: BatchCtx, res: Response): Promise<void> {
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE");
    }
    const object = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const upstreamTaskId = typeof object.task_id === "string" ? object.task_id.trim() : "";
    if (!upstreamTaskId) throw new ApiError("GEN_UPSTREAM_NO_TASK_ID");
    if (ctx.req?.mode === "standard") {
      const task = getTask(taskId);
      if (task?.node) {
        const baseKey = await nodeCapabilityBaseKey(task.node as NodeRef);
        if (baseKey) {
          try {
            await rememberAsyncCapability(deps.storage, baseKey, true, deps.now());
          } catch (error) {
            safeReport(error, "capability");
          }
        }
      }
    }
    const requestId = typeof object.request_id === "string" && object.request_id ? object.request_id : undefined;
    updateTask(taskId, (task) => ({
      ...task,
      status: "polling",
      taskId: upstreamTaskId,
      ...(requestId ? { requestId } : {}),
    }));
    await persistTaskIds(ctx, taskId, upstreamTaskId, requestId);
    if (disposed) return;
    startPolling(taskId, ctx, deps.now() + TOTAL_WAIT_MS);
  }

  function markTimeout(taskId: string): void {
    if (!disposed) updateTask(taskId, (task) => task.status === "polling" ? { ...task, status: "timeout", elapsedSec: Math.floor((deps.now() - task.createdAt) / 1000) } : task);
  }

  type TimeoutOutcome<T> =
    | { kind: "ok"; value: T }
    | { kind: "timeout" }
    | { kind: "aborted" }
    | { kind: "error"; error: unknown };

  /**
   * 一次逻辑请求的 20s 预算：定时器覆盖 fetch + 读 body（轮询 JSON）或 fetch + 下载（图片）。
   * Promise.race 保证不响应 signal 的流式 Response 也能按时结束；超时会 abort 真实请求。
   */
  async function runWithTimeout<T>(
    taskSignal: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<TimeoutOutcome<T>> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch { /* ignore */ }
    }, POLL_TIMEOUT_MS);
    const onAbort = (): void => { try { controller.abort(); } catch { /* ignore */ } };
    if (taskSignal.aborted) controller.abort();
    else taskSignal.addEventListener("abort", onAbort, { once: true });
    let onTimeoutAbort: (() => void) | null = null;
    const aborted = new Promise<never>((_, reject) => {
      onTimeoutAbort = () => reject(abortError());
      if (controller.signal.aborted) onTimeoutAbort();
      else controller.signal.addEventListener("abort", onTimeoutAbort, { once: true });
    });
    void aborted.catch(() => {});
    try {
      const value = await Promise.race([run(controller.signal), aborted]);
      if (taskSignal.aborted) return { kind: "aborted" };
      if (timedOut) return { kind: "timeout" };
      return { kind: "ok", value };
    } catch (error) {
      if (taskSignal.aborted) return { kind: "aborted" };
      if (timedOut) return { kind: "timeout" };
      return { kind: "error", error };
    } finally {
      clearTimeout(timer);
      taskSignal.removeEventListener("abort", onAbort);
      if (onTimeoutAbort) controller.signal.removeEventListener("abort", onTimeoutAbort);
    }
  }

  async function downloadImage(taskId: string, ctx: BatchCtx, task: GenTask): Promise<void> {
    if (!task.taskId) return;
    const controller = ensureController(taskId);
    let headers: Record<string, string>;
    try {
      headers = buildNodeHeaders(task.node as NodeRef);
    } catch (error) {
      failTask(taskId, error instanceof ApiError ? error.code : "AUTH_MISSING_KEY");
      return;
    }
    const url = `/api/task/${encodeURIComponent(task.taskId)}/content`;
    type DownloadResult =
      | { ok: false; payload: { code: ErrorCode; details?: string } | null }
      | { ok: true; blob: Blob; mime: string };
    const outcome = await runWithTimeout(controller.signal, async (signal): Promise<DownloadResult> => {
      const res = await deps.fetch(url, { method: "GET", headers, signal });
      if (!res.ok) return { ok: false, payload: await readErrorPayload(res) };
      const raw = await res.blob();
      const bytes = new Uint8Array(await raw.arrayBuffer());
      const fallback = normalizeMime(raw.type) || "image/png";
      const mime = normalizeMime(sniffImageMime(bytes.subarray(0, 512), fallback) ?? fallback) || "image/png";
      const blob = raw.type === mime ? raw : new Blob([raw], { type: mime });
      return { ok: true, blob, mime };
    });
    if (outcome.kind === "aborted") return;
    if (outcome.kind === "timeout") {
      failTask(taskId, "TASK_DOWNLOAD_FAILED", "下载超时");
      return;
    }
    if (outcome.kind === "error") {
      failTask(taskId, "TASK_DOWNLOAD_FAILED", errorMessageText(outcome.error));
      return;
    }
    if (!outcome.value.ok) {
      const payload = outcome.value.payload;
      if (payload) failTask(taskId, payload.code, payload.details);
      else failTask(taskId, "TASK_DOWNLOAD_FAILED");
      return;
    }
    await finishSuccess(taskId, ctx, [{ blob: outcome.value.blob, mime: outcome.value.mime }], task.requestId);
  }

  async function pollRound(taskId: string, ctx: BatchCtx, deadline: number, backoff: number): Promise<number | null> {
    const task = getTask(taskId);
    if (!task || task.status !== "polling" || !task.taskId) return null;
    if (deps.now() >= deadline) { markTimeout(taskId); return null; }
    const controller = ensureController(taskId);
    if (controller.signal.aborted) return null;
    const timeLeft = Math.max(0, deadline - deps.now());
    try {
      await deps.sleep(Math.min(backoff, timeLeft), controller.signal);
    } catch {
      if (controller.signal.aborted) return null;
    }
    if (disposed) return null;
    const current = getTask(taskId);
    if (!current || current.status !== "polling" || !current.taskId) return null;
    if (deps.now() >= deadline) { markTimeout(taskId); return null; }
    updateTask(taskId, (item) => ({ ...item, elapsedSec: Math.floor((deps.now() - item.createdAt) / 1000) }));
    let headers: Record<string, string>;
    try {
      headers = buildNodeHeaders(current.node as NodeRef);
    } catch (error) {
      failTask(taskId, error instanceof ApiError ? error.code : "AUTH_MISSING_KEY");
      return null;
    }
    const upstreamTaskId = current.taskId;
    type PollResult =
      | { kind: "error"; payload: { code: ErrorCode; details?: string } | null }
      | { kind: "bad-json" }
      | { kind: "data"; data: unknown };
    const outcome = await runWithTimeout(controller.signal, async (signal): Promise<PollResult> => {
      const res = await deps.fetch(`/api/task/${encodeURIComponent(upstreamTaskId)}`, {
        method: "GET",
        headers,
        signal,
      });
      if (!res.ok) return { kind: "error", payload: await readErrorPayload(res) };
      try {
        return { kind: "data", data: await res.json() };
      } catch (error) {
        if (signal.aborted) throw error;
        return { kind: "bad-json" };
      }
    });
    if (outcome.kind === "aborted") return null;
    if (outcome.kind === "timeout") return Math.min(BACKOFF_MAX_MS, Math.round(backoff * 1.5));
    if (outcome.kind === "error") {
      failTask(taskId, "TASK_POLL_FAILED", errorMessageText(outcome.error));
      return null;
    }
    const poll = outcome.value;
    if (poll.kind === "error") {
      if (poll.payload) failTask(taskId, poll.payload.code, poll.payload.details);
      else failTask(taskId, "TASK_POLL_FAILED");
      return null;
    }
    if (poll.kind === "bad-json") {
      failTask(taskId, "TASK_BAD_RESPONSE");
      return null;
    }
    const data = poll.data;
    const object = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const status = typeof object.status === "string" ? object.status.toUpperCase() : "";
    if (status === "SUCCESS") {
      if (typeof object.request_id === "string" && object.request_id) {
        updateTask(taskId, (item) => ({ ...item, requestId: object.request_id as string }));
      }
      const latest = getTask(taskId);
      if (latest) await downloadImage(taskId, ctx, latest);
      return null;
    }
    if (status === "FAILED") {
      const reason = typeof object.fail_reason === "string" && object.fail_reason ? object.fail_reason : undefined;
      failTask(taskId, "TASK_FAILED", reason);
      return null;
    }
    updateTask(taskId, (item) => ({
      ...item,
      progress: Math.min(0.99, Math.max(item.progress, item.progress + 0.05)),
      elapsedSec: Math.floor((deps.now() - item.createdAt) / 1000),
    }));
    return Math.min(BACKOFF_MAX_MS, Math.round(backoff * 1.5));
  }

  function startPolling(taskId: string, ctx: BatchCtx, deadline: number): void {
    if (polling.has(taskId) || disposed) return;
    polling.add(taskId);
    void (async () => {
      let backoff = BACKOFF_INITIAL_MS;
      try {
        for (;;) {
          if (disposed) return;
          const task = getTask(taskId);
          if (!task || task.status !== "polling") return;
          const next = await pollRound(taskId, ctx, deadline, backoff);
          if (next === null) return;
          backoff = next;
        }
      } catch (error) {
        if (disposed) return;
        const task = getTask(taskId);
        if (task && task.status === "polling") failTask(taskId, "TASK_POLL_FAILED", errorMessageText(error));
        safeReport(error, "poll");
      } finally {
        polling.delete(taskId);
      }
    })();
  }

  async function submitTask(taskId: string, ctx: BatchCtx): Promise<void> {
    if (disposed) return;
    const task = getTask(taskId);
    if (!task || task.status !== "submitting" || !task.node) return;
    const req = ctx.req;
    if (!req && !ctx.derived) return;
    const controller = ensureController(taskId);
    let submitTimedOut = false;
    const submitTimer = setTimeout(() => {
      submitTimedOut = true;
      controller.abort();
    }, Math.max(0, task.createdAt + TOTAL_WAIT_MS - deps.now()));
    try {
      const headers = buildNodeHeaders(task.node as NodeRef);
      const form = new FormData();
      let asyncMode: "auto" | "skip" = "auto";
      if (req?.mode === "standard") {
        const baseKey = await nodeCapabilityBaseKey(task.node as NodeRef);
        if (baseKey && shouldSkipAsync(deps.storage, baseKey, deps.now())) asyncMode = "skip";
      }
      if (ctx.derived) {
        const derived = ctx.derived;
        form.append(
          "meta",
          JSON.stringify({
            mode: "banana",
            prompt: derived.prompt,
            model: task.model,
            size: "auto",
            quality: derived.quality,
            outputFormat: "static",
            refLabels: [1],
            primaryRef: null,
            asyncMode: "auto",
            banana: { transparent: false, svgLayer: false },
          })
        );
        form.append("image", derived.sourceBlob, `image_1.${extOf(derived.sourceMime)}`);
        if (derived.mask) form.append("mask", derived.mask, "mask.png");
      } else if (req) {
        const meta = {
          mode: req.mode,
          prompt: task.prompt,
          model: task.model,
          size: req.size,
          quality: req.quality,
          outputFormat: req.outputFormat,
          refLabels: req.references.map((reference) => reference.label),
          primaryRef: req.references.some((reference) => reference.label === req.primaryRefLabel) ? req.primaryRefLabel : null,
          asyncMode,
          ...(req.mode === "banana"
            ? {
                banana: {
                  transparent: Boolean(req.banana.transparent),
                  svgLayer: Boolean(req.banana.svgLayer),
                  ...(req.banana.brandColor ? { brandColor: req.banana.brandColor } : {}),
                  ...(req.banana.brandFont ? { brandFont: req.banana.brandFont } : {}),
                },
              }
            : {}),
        };
        form.append("meta", JSON.stringify(meta));
        for (const reference of req.references) {
          form.append("image", reference.blob, `image_${reference.label}.${extOf(reference.mime)}`);
        }
      }
      let res: Response;
      try {
        res = await deps.fetch("/api/generate", { method: "POST", headers, body: form, signal: controller.signal });
      } catch (error) {
        if (disposed) return;
        if (submitTimedOut) {
          failTask(taskId, "TASK_TIMEOUT");
          return;
        }
        if (controller.signal.aborted) return;
        const still = getTask(taskId);
        if (!still || still.status !== "submitting") return;
        failTask(taskId, "GEN_UPSTREAM_NETWORK", errorMessageText(error));
        safeReport(error, "generate");
        return;
      }
      if (disposed) return;
      const after = getTask(taskId);
      if (!after || after.status !== "submitting") return;
      if (!res.ok) {
        const payload = await readErrorPayload(res);
        if (payload) failTask(taskId, payload.code, payload.details);
        else failTask(taskId, "GEN_UPSTREAM_FAILED");
        return;
      }
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (ctx.derived || contentType.includes("application/x-ndjson") || req?.mode === "banana") {
        await consumeNdjson(taskId, ctx, res);
        // 只有拿到有效结果才记住“同步回退”；坏流/error 帧/中断不能污染能力记忆。
        if (req?.mode === "standard" && getTask(taskId)?.status === "success") {
          const still = getTask(taskId);
          if (still?.node) {
            const baseKey = await nodeCapabilityBaseKey(still.node as NodeRef);
            if (baseKey) {
              try {
                await rememberAsyncCapability(deps.storage, baseKey, false, deps.now());
              } catch (error) {
                safeReport(error, "capability");
              }
            }
          }
        }
      } else {
        await consumeAsyncResponse(taskId, ctx, res);
      }
    } catch (error) {
      if (disposed) return;
      const current = getTask(taskId);
      if (!current || isTerminal(current.status)) return;
      if (submitTimedOut) {
        failTask(taskId, "TASK_TIMEOUT");
        return;
      }
      const apiError = error instanceof ApiError ? error : new ApiError("GEN_UPSTREAM_NETWORK");
      failTask(taskId, apiError.code, apiError.details);
      safeReport(error, "generate");
    } finally {
      clearTimeout(submitTimer);
    }
  }

  async function generate(req: GenerateRequest): Promise<void> {
    if (disposed) return;
    clearError();
    if (req.mode === "banana") {
      // 香蕉模式强制静图输出；SVG 图层固定 1K（viewBox 基准），透明由服务端按 svgLayer 忽略。
      req = { ...req, n: 1, outputFormat: "static", quality: req.banana.svgLayer ? "1k" : req.quality };
    }
    const prompt = req.prompt.trim();
    try {
      validateGenerateRules(
        {
          mode: req.mode,
          prompt,
          model: req.model,
          quality: req.quality,
          outputFormat: req.outputFormat,
          ...(req.mode === "banana" ? { banana: req.banana } : {}),
        },
        req.references.length,
        false
      );
    } catch (error) {
      const apiError = error instanceof ApiError ? error : new ApiError("UNKNOWN");
      setState({ error: getErrorMessage(apiError.code, apiError.details), errorCode: apiError.code });
      safeReport(error, "generate");
      return;
    }
    const modelBTrimmed = req.modelB?.trim() ?? "";
    const isCompare = req.compareMode &&
      ((modelBTrimmed !== "" && modelBTrimmed !== req.model) ||
        (req.nodeB !== undefined && (req.nodeB.id !== req.node.id || req.nodeB.baseUrl !== req.node.baseUrl)));
    const taskCount = req.mode === "banana" ? 1 : isCompare ? 2 : req.n;
    const batchId = newId();
    const createdAt = deps.now();
    const drafts: GenTask[] = [];
    for (let slot = 0; slot < taskCount; slot += 1) {
      const model = slot === 1 ? modelBTrimmed || req.model : req.model;
      const node = slot === 1 && req.nodeB ? req.nodeB : req.node;
      drafts.push({
        id: newId(),
        batchId,
        slot,
        prompt,
        model,
        size: req.size,
        quality: req.quality,
        status: "submitting",
        progress: 0,
        elapsedSec: 0,
        ...(isCompare ? { compareGroup: "compare" } : {}),
        node: snapshotNode(node),
        createdAt,
      });
    }
    let promptHash: string;
    try {
      promptHash = await requestKey(req);
    } catch (error) {
      const apiError = error instanceof ApiError ? error : new ApiError("UNKNOWN");
      setState({ error: getErrorMessage(apiError.code, apiError.details), errorCode: apiError.code });
      safeReport(error, "generate");
      return;
    }
    const owner = newId();
    let claim: ClaimInFlightResult;
    try {
      claim = await deps.db.claimInFlight({
        promptHash,
        promptPreview: prompt.slice(0, 40),
        owner,
        now: deps.now(),
        leaseMs: LEASE_MS,
        historyId: batchId,
        tasks: drafts.map<InFlightTask>((draft) => ({
          id: draft.id,
          batchId: draft.batchId,
          slot: draft.slot,
          prompt: draft.prompt,
          model: draft.model,
          size: draft.size,
          quality: draft.quality,
          ...(draft.compareGroup ? { compareGroup: draft.compareGroup } : {}),
          createdAt: draft.createdAt,
          node: {
            id: draft.node!.id,
            name: draft.node!.name,
            baseUrl: draft.node!.baseUrl,
            proxyUrl: draft.node!.proxyUrl,
          },
        })),
      });
    } catch (error) {
      const apiError = error instanceof ApiError ? error : new ApiError("UNKNOWN");
      setState({ error: getErrorMessage(apiError.code, apiError.details), errorCode: apiError.code });
      safeReport(error, "generate");
      return;
    }
    if (!claim.ok) {
      const seconds = Math.max(0, Math.floor((deps.now() - claim.busy.startedAt) / 1000));
      const busy = new ApiError("CLIENT_INFLIGHT", `${seconds} 秒前已发起相同任务`);
      setState({ error: getErrorMessage(busy.code, busy.details), errorCode: busy.code });
      try {
        deps.toast?.({
          title: getErrorMessage("CLIENT_INFLIGHT"),
          description: busy.details,
          variant: "warning",
        });
      } catch {
        /* toast 自身抛错不能破坏主流程。 */
      }
      safeReport(busy, "generate");
      return;
    }
    const ctx: BatchCtx = {
      batchId,
      inflightId: claim.id,
      owner,
      req,
      createdAt,
      heartbeat: null,
      pendingWrites: 0,
      writeChain: Promise.resolve(),
      released: false,
      successes: [],
      orders: new Map(),
      recovered: false,
      recoveredParams: null,
      recoveredReferenceCount: 0,
      recoveredMode: req.mode,
      derived: null,
      historyParams: null,
      layerStarted: false,
    };
    contexts.set(claim.id, ctx);
    contextsByBatch.set(batchId, ctx);
    setState({ tasks: [...state.tasks, ...drafts] });
    for (const draft of drafts) ensureController(draft.id);
    startHeartbeat(ctx);
    await Promise.allSettled(drafts.map((draft) => submitTask(draft.id, ctx)));
  }

  async function findSourceResult(resultId: string): Promise<ClientResult | null> {
    const current = state.results.find((item) => item.id === resultId);
    if (current) return current;
    try {
      let offset = 0;
      for (;;) {
        const page = await deps.db.listHistoryPage({ offset, limit: 50 });
        for (const record of page.items) {
          const meta = record.results.find((item) => item.id === resultId);
          if (!meta) continue;
          const blob = await deps.db.getImageBlob(meta.imageId);
          if (!blob) return null;
          let thumbBlob: Blob | undefined;
          try {
            if (meta.thumbId) thumbBlob = (await deps.db.getThumbBlob(meta.thumbId)) ?? undefined;
          } catch {
            /* 缩略图不是必需。 */
          }
          return { ...(meta as ResultMeta), blob, ...(thumbBlob ? { thumbBlob } : {}) } as ClientResult;
        }
        offset += page.items.length;
        if (page.items.length === 0 || offset >= page.total) break;
      }
    } catch {
      return null;
    }
    return null;
  }

  function derivedNode(source: ClientResult): NodeRef {
    const nodeId = typeof source.nodeId === "string" ? source.nodeId : "";
    const profile = nodeId ? useConfigStore.getState().profiles.find((item) => item.id === nodeId) : undefined;
    if (!profile) throw new ApiError("GEN_UPSTREAM_FAILED", "源结果的节点已不存在");
    const recorded = typeof source.nodeBaseUrl === "string" ? source.nodeBaseUrl : "";
    if (recorded && normalizeBaseUrl(recorded) !== normalizeBaseUrl(profile.baseUrl)) {
      throw new ApiError("GEN_UPSTREAM_FAILED", "源结果的节点配置已变更");
    }
    return { id: profile.id, name: profile.name, baseUrl: profile.baseUrl, proxyUrl: profile.proxyUrl ?? "" };
  }

  function resolveEditDestination(
    source: ClientResult,
    target: BananaEditTarget | undefined,
    label: string
  ): { node: NodeRef; model: string } {
    if (target) {
      if (bananaModelTier(target.model) !== "full") {
        throw new ApiError("REQ_BAD_FORMAT", `只有 Nano Banana 3 支持${label}`);
      }
      const profile = useConfigStore.getState().profiles.find((item) => item.id === target.nodeId);
      if (!profile) throw new ApiError("GEN_UPSTREAM_FAILED", "所选香蕉节点已不存在");
      if (!profile.apiKey.trim() || !profile.baseUrl.trim()) throw new ApiError("AUTH_MISSING_KEY");
      return {
        node: { id: profile.id, name: profile.name, baseUrl: profile.baseUrl, proxyUrl: profile.proxyUrl ?? "" },
        model: target.model,
      };
    }
    if (bananaModelTier(source.model) !== "full") {
      throw new ApiError("REQ_BAD_FORMAT", `只有 Nano Banana 3 支持${label}`);
    }
    return { node: derivedNode(source), model: source.model };
  }

  async function runDerived(
    kind: "upscale" | "repaint",
    resultId: string | ClientResult,
    opts: { mask?: Blob; instruction?: string; note?: string; target?: BananaEditTarget }
  ): Promise<void> {
    if (disposed) return;
    clearError();
    try {
      const source = typeof resultId === "string" ? await findSourceResult(resultId) : resultId;
      if (!source) throw new ApiError("GEN_UPSTREAM_FAILED", "找不到源结果");
      const label = kind === "upscale" ? "4K 重绘" : "局部重绘";
      let prompt = UPSCALE_PROMPT;
      if (kind === "repaint") {
        prompt = (opts.instruction ?? "").trim();
        if (!prompt) throw new ApiError("REQ_MISSING_PROMPT");
      }
      if (normalizeMime(source.mime) === "image/svg+xml") {
        throw new ApiError("REQ_BAD_FORMAT", `SVG 不支持${label}`);
      }
      const blob = source.blob ?? (await deps.db.getImageBlob(source.imageId));
      if (!blob) throw new ApiError("GEN_UPSTREAM_FAILED", "找不到源图片");
      const { node, model } = resolveEditDestination(source, opts.target, label);
      const quality: Quality =
        kind === "upscale" ? "4k" : paintQualityFor(source.actualWidth, source.actualHeight);
      const mask = kind === "repaint" ? opts.mask : undefined;
      const instruction = kind === "repaint" ? prompt : undefined;
      const maskSha256 = kind === "repaint" && mask ? await sha256Hex(mask) : undefined;
      const keyRequest: GenerateRequest = {
        mode: "banana",
        prompt,
        model,
        node,
        size: "auto",
        quality,
        n: 1,
        compareMode: false,
        outputFormat: "static",
        refQuality: "auto",
        primaryRefLabel: 1,
        references: [],
        banana: { transparent: false, svgLayer: false },
      };
      const promptHash = await requestKey(keyRequest, {
        kind,
        sourceResultId: source.id,
        ...(instruction !== undefined ? { instruction } : {}),
        ...(maskSha256 !== undefined ? { maskSha256 } : {}),
      });
      const batchId = newId();
      const taskId = newId();
      const owner = newId();
      const createdAt = deps.now();
      const draft: GenTask = {
        id: taskId,
        batchId,
        slot: 0,
        prompt: source.prompt,
        model,
        size: source.size,
        quality,
        status: "submitting",
        progress: 0,
        elapsedSec: 0,
        node: snapshotNode(node),
        createdAt,
      };
      const claim = await deps.db.claimInFlight({
        promptHash,
        promptPreview: `${label}：${source.prompt}`,
        owner,
        now: deps.now(),
        leaseMs: LEASE_MS,
        historyId: batchId,
        tasks: [
          {
            id: taskId,
            batchId,
            slot: 0,
            prompt: source.prompt,
            model,
            size: source.size,
            quality,
            createdAt,
            node: snapshotNode(node),
          },
        ],
      });
      if (!claim.ok) {
        const seconds = Math.max(0, Math.floor((deps.now() - claim.busy.startedAt) / 1000));
        const busy = new ApiError("CLIENT_INFLIGHT", `${seconds} 秒前已发起相同任务`);
        setState({ error: getErrorMessage(busy.code, busy.details), errorCode: busy.code });
        try {
          deps.toast?.({
            title: getErrorMessage("CLIENT_INFLIGHT"),
            description: busy.details,
            variant: "warning",
          });
        } catch {
          /* toast 自身抛错不能破坏主流程。 */
        }
        safeReport(busy, kind);
        return;
      }
      const historyParams: HistoryParams = {
        prompt: source.prompt,
        model,
        size: source.size as HistoryParams["size"],
        quality,
        n: 1,
        mode: "banana",
        outputFormat: "static",
        compareMode: false,
        refQuality: "auto",
      };
      const ctx: BatchCtx = {
        batchId,
        inflightId: claim.id,
        owner,
        req: null,
        createdAt,
        heartbeat: null,
        pendingWrites: 0,
        writeChain: Promise.resolve(),
        released: false,
        successes: [],
        orders: new Map(),
        recovered: false,
        recoveredParams: null,
        recoveredReferenceCount: 0,
        recoveredMode: "banana",
        derived: { kind, source, sourceBlob: blob, sourceMime: source.mime, prompt, quality, mask: mask ?? null, note: opts.note ?? "" },
        historyParams,
        layerStarted: false,
      };
      contexts.set(claim.id, ctx);
      contextsByBatch.set(batchId, ctx);
      setState({ tasks: [...state.tasks, draft] });
      ensureController(taskId);
      startHeartbeat(ctx);
      await submitTask(taskId, ctx);
    } catch (error) {
      const apiError = error instanceof ApiError ? error : new ApiError("UNKNOWN", errorMessageText(error));
      setState({ error: getErrorMessage(apiError.code, apiError.details), errorCode: apiError.code });
      safeReport(error, kind);
      throw apiError;
    }
  }

  function upscale(resultId: string, target?: BananaEditTarget): Promise<void> {
    return runDerived("upscale", resultId, target ? { target } : {});
  }

  function repaint(resultId: string, maskBlob: Blob, instruction: string, note?: string, target?: BananaEditTarget): Promise<void> {
    return runDerived("repaint", resultId, { mask: maskBlob, instruction, ...(note !== undefined ? { note } : {}), ...(target ? { target } : {}) });
  }

  async function runLayer(source: ClientResult, count: 2 | 3 | 4 | 5, target?: BananaEditTarget): Promise<void> {
    if (source.mime === "image/svg+xml") throw new ApiError("REQ_BAD_FORMAT", "SVG 结果不支持再次分层");
    const { node, model } = resolveEditDestination(source, target, "分层");
    buildNodeHeaders(node);
    const quality: Quality = source.quality === "2k" || source.quality === "4k" ? source.quality : "1k";
    const req: GenerateRequest = {
      mode: "banana",
      prompt: buildLayerDecomposePrompt(count),
      model,
      node,
      size: source.size,
      quality,
      n: 1,
      compareMode: false,
      outputFormat: "static",
      refQuality: "auto",
      primaryRefLabel: 1,
      references: [{ label: 1, blob: source.blob, mime: source.mime, sha256: await sha256Hex(source.blob) }],
      banana: { transparent: true, svgLayer: false },
      layerGroup: true,
    };
    const before = new Set(state.results.map((item) => item.id));
    await generate(req);
    const added = state.results.filter((item) => !before.has(item.id));
    if (added.length === 0) {
      deps.toast?.({ title: "分层失败，原图已保留", variant: "warning" });
    } else if (added.length !== count) {
      deps.toast?.({ title: `分层返回了 ${added.length} 张`, description: `请求 ${count} 层，已按实际数量显示，原图已保留。`, variant: "warning" });
    }
  }

  async function layerResult(resultId: string, count: 2 | 3 | 4 | 5, target?: BananaEditTarget): Promise<void> {
    const source = await findSourceResult(resultId);
    if (!source) throw new ApiError("GEN_UPSTREAM_FAILED", "找不到源结果");
    return runLayer(source, count, target);
  }

  function referenceSource(reference: ReferenceRepaintInput["reference"], model: string, profile: { id: string; name: string; baseUrl: string }, prompt: string): ClientResult {
    return {
      id: `ref-source-${reference.id}`, imageId: `ref-source-${reference.id}`, blob: reference.blob, mime: reference.mime, prompt, model, size: "auto", createdAt: deps.now(), nodeId: profile.id, nodeName: profile.name, nodeBaseUrl: profile.baseUrl,
      ...(reference.width > 0 ? { actualWidth: reference.width } : {}), ...(reference.height > 0 ? { actualHeight: reference.height } : {}),
    };
  }

  async function layerReference(input: ReferenceLayerInput): Promise<void> {
    const cfg = useConfigStore.getState();
    const profile = cfg.profiles.find((item) => item.id === cfg.activeId);
    if (!profile) throw new ApiError("GEN_UPSTREAM_FAILED", "找不到当前节点");
    if (!profile.apiKey.trim()) throw new ApiError("AUTH_MISSING_KEY");
    if (bananaModelTier(input.model) !== "full") throw new ApiError("REQ_BAD_FORMAT", "只有 Nano Banana 3 支持分层");
    return runLayer({ ...referenceSource(input.reference, input.model, profile, input.reference.fileName || "参考图分层"), quality: input.quality }, input.count);
  }

  async function repaintReference(input: ReferenceRepaintInput): Promise<void> {
    const cfg = useConfigStore.getState();
    const profile = cfg.profiles.find((item) => item.id === cfg.activeId);
    if (!profile) throw new ApiError("GEN_UPSTREAM_FAILED", "找不到当前节点");
    if (!profile.apiKey.trim()) throw new ApiError("AUTH_MISSING_KEY");
    if (bananaModelTier(input.model) !== "full") throw new ApiError("REQ_BAD_FORMAT", "只有 Nano Banana 3 支持局部重绘");
    return runDerived("repaint", referenceSource(input.reference, input.model, profile, input.reference.fileName || "参考图局部重绘"), { mask: input.mask, instruction: input.instruction, note: input.note });
  }

  function removeResult(resultId: string): void {
    if (!state.results.some((item) => item.id === resultId)) return;
    setState({ results: state.results.filter((item) => item.id !== resultId) });
  }

  function cancelTask(taskId: string): void {
    const task = getTask(taskId);
    if (!task) return;
    if (task.status === "success" || task.status === "failed" || task.status === "cancelled") return;
    updateTask(taskId, (current) => ({
      ...current,
      status: "cancelled",
      error: getErrorMessage("CLIENT_CANCELLED"),
    }));
    try { controllers.get(taskId)?.abort(); } catch { /* ignore */ }
    const ctx = contextsByBatch.get(task.batchId);
    if (ctx) maybeRelease(ctx);
  }

  async function resumeTask(taskId: string): Promise<void> {
    const task = getTask(taskId);
    if (!task || task.status !== "timeout" || !task.taskId) return;
    if (polling.has(taskId)) return;
    const ctx = contextsByBatch.get(task.batchId);
    if (!ctx) return;
    updateTask(taskId, (current) => ({ ...current, status: "polling", error: undefined, progress: 0, elapsedSec: 0 }));
    startPolling(taskId, ctx, deps.now() + TOTAL_WAIT_MS);
  }

  function dismissTask(taskId: string): void {
    const task = getTask(taskId);
    if (!task) return;
    if (!isTerminal(task.status)) {
      try { controllers.get(taskId)?.abort(); } catch { /* ignore */ }
    }
    setState({ tasks: state.tasks.filter((item) => item.id !== taskId) });
    const ctx = contextsByBatch.get(task.batchId);
    if (ctx) maybeRelease(ctx);
  }

  function createRecoveredContext(entry: InFlightV5): BatchCtx {
    const batchId = entry.historyId ?? entry.id;
    const first = entry.tasks[0];
    const mode: GenerateMode = first && isBananaImageModel(first.model) ? "banana" : "standard";
    const params: HistoryParams = {
      prompt: first?.prompt ?? "",
      model: first?.model ?? "",
      size: (first?.size ?? "1:1") as HistoryParams["size"],
      quality: (first?.quality ?? "1k") as HistoryParams["quality"],
      n: entry.tasks.length,
      compareMode: entry.tasks.length > 1,
      mode,
      outputFormat: "static",
      refQuality: "auto",
      ...(mode === "banana" ? { bananaTransparent: false, bananaSvgLayer: false, banana: { transparent: false, svgLayer: false } } : {}),
    };
    const ctx: BatchCtx = {
      batchId,
      inflightId: entry.id,
      owner: entry.leaseOwner ?? "",
      req: null,
      createdAt: entry.startedAt,
      heartbeat: null,
      pendingWrites: 0,
      writeChain: Promise.resolve(),
      released: false,
      successes: [],
      orders: new Map(),
      recovered: true,
      recoveredParams: params,
      recoveredReferenceCount: 0,
      recoveredMode: mode,
      derived: null,
      historyParams: null,
      layerStarted: false,
    };
    contexts.set(entry.id, ctx);
    contextsByBatch.set(batchId, ctx);
    return ctx;
  }

  async function recoverNow(): Promise<number> {
    await whenHydrated();
    const entries = await deps.db.listActiveInFlight(RECOVER_MAX_AGE_MS, deps.now());
    let resumed = 0;
    let interrupted = 0;
    for (const entry of entries) {
      try {
        let ctx = contexts.get(entry.id);
        if (!ctx) ctx = createRecoveredContext(entry);
        const additions: GenTask[] = [];
        const toStart: string[] = [];
        for (const snap of entry.tasks) {
          const existing = getTask(snap.id);
          const createdAt = snap.createdAt ?? entry.startedAt;
          const node = snap.node
            ? { id: snap.node.id, name: snap.node.name, baseUrl: snap.node.baseUrl, ...(snap.node.proxyUrl !== undefined ? { proxyUrl: snap.node.proxyUrl } : {}) }
            : undefined;
          if (snap.taskId) {
            if (!existing) {
              additions.push({
                id: snap.id,
                batchId: ctx.batchId,
                slot: snap.slot,
                prompt: snap.prompt,
                model: snap.model,
                size: snap.size,
                quality: snap.quality,
                status: "polling",
                progress: 0,
                elapsedSec: Math.max(0, Math.floor((deps.now() - createdAt) / 1000)),
                taskId: snap.taskId,
                ...(snap.requestId ? { requestId: snap.requestId } : {}),
                ...(snap.compareGroup ? { compareGroup: snap.compareGroup } : {}),
                ...(node ? { node } : {}),
                createdAt,
              });
              toStart.push(snap.id);
              resumed += 1;
            } else if (existing.status === "timeout") {
              updateTask(snap.id, (task) => ({
                ...task,
                status: "polling",
                taskId: snap.taskId as string,
                ...(snap.requestId ? { requestId: snap.requestId } : {}),
                progress: 0,
                elapsedSec: 0,
                error: undefined,
              }));
              toStart.push(snap.id);
              resumed += 1;
            } else if (existing.status === "polling" && !polling.has(snap.id)) {
              toStart.push(snap.id);
            }
          } else if (!existing) {
            interrupted += 1;
            additions.push({
              id: snap.id,
              batchId: ctx.batchId,
              slot: snap.slot,
              prompt: snap.prompt,
              model: snap.model,
              size: snap.size,
              quality: snap.quality,
              status: "failed",
              progress: 0,
              elapsedSec: Math.max(0, Math.floor((deps.now() - createdAt) / 1000)),
              error: getErrorMessage("CLIENT_INTERRUPTED"),
              ...(snap.compareGroup ? { compareGroup: snap.compareGroup } : {}),
              ...(node ? { node } : {}),
              createdAt,
            });
          }
        }
        if (additions.length > 0) setState({ tasks: [...state.tasks, ...additions] });
        startHeartbeat(ctx);
        for (const taskId of toStart) startPolling(taskId, ctx, deps.now() + TOTAL_WAIT_MS);
        maybeRelease(ctx);
      } catch (error) {
        safeReport(error, "recover");
      }
    }
    if (resumed > 0) {
      try { deps.toast?.({ title: `已恢复 ${resumed} 个生成中的任务` }); } catch { /* ignore */ }
    }
    if (interrupted > 0) {
      try {
        deps.toast?.({ title: "有生成中的任务无法自动找回", description: getErrorMessage("CLIENT_INTERRUPTED"), variant: "warning" });
      } catch { /* ignore */ }
    }
    return resumed;
  }

  function recover(): Promise<number> {
    if (recoverRun) return recoverRun;
    const run = (async (): Promise<number> => {
      const locks = deps.locks ?? (typeof navigator !== "undefined" ? navigator.locks : undefined);
      if (locks && typeof locks.request === "function") {
        let entered = false;
        try {
          const result = await locks.request("image-gen-recover", { ifAvailable: true }, async (lock) => {
            if (!lock) return null;
            entered = true;
            return recoverNow();
          });
          // 锁被其他标签占用（callback 拿到 null）：必须跳过本轮恢复，不能落到 recoverNow 重复扫。
          if (!entered) return 0;
          return (result as number | null) ?? 0;
        } catch (error) {
          safeReport(error, "recover");
          if (entered) return 0;
          // 只有 lock API 在进入 callback 前抛错，才降级为无锁恢复。
        }
      }
      return recoverNow();
    })();
    const wrapped = run.finally(() => {
      if (recoverRun === wrapped) recoverRun = null;
    });
    recoverRun = wrapped;
    return wrapped;
  }

  function replaceResults(results: ClientResult[]): void {
    setState({ results: [...results] });
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getState(): EngineState {
    return state;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const ctx of contexts.values()) {
      if (ctx.heartbeat !== null) {
        clearInterval(ctx.heartbeat);
        ctx.heartbeat = null;
      }
    }
    for (const controller of controllers.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    controllers.clear();
    polling.clear();
    listeners.clear();
  }

  return { generate, cancelTask, resumeTask, dismissTask, recover, replaceResults, subscribe, getState, dispose, upscale, repaint, repaintReference, layerReference, layerResult, removeResult };
}

export function createEngineCore(deps: EngineDeps): EngineCore {
  return buildEngine(deps);
}

export function createEngine(deps: EngineDeps): Engine {
  return buildEngine(deps);
}

export type { ClientResult, GenTask };
