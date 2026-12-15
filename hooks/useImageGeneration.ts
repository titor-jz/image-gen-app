"use client";

/**
 * useImageGeneration - 核心生成流程 Hook（任务级状态模型）
 *
 * 每张图 = 一个独立 GenTask，独立 AbortController/进度/取消。
 *  - handleGenerate: 批次级 claimInFlight → 创建 N 个 submitting 任务
 *    → await Promise.allSettled(runTask×N) → 汇总 results、历史入库
 *  - runTask: 上游提交/指数退避轮询，单任务自决终态（**不做结果缓存**，见 runTask 顶部）
 *  - cancelTask(id): abort 单个任务，不影响其他
 *  - results 跨批次累积；loading 由 tasks 派生
 *
 * 跨批次并发：handleGenerate 是 async，UI 不 await，故多次点击重叠并发。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { buildApiHeaders } from "@/lib/api-headers";
import { getNodeCapability, setNodeCapability } from "@/lib/node-capability";
import { useApiConfig } from "@/lib/api-config-context";
import { saveSettings } from "@/lib/user-settings";
import { buildCacheKey } from "@/lib/cache-key";

import { imageDimsFromB64 } from "@/lib/image-dims";
import { bananaModelTier } from "@/lib/banana/models";
import { imageHasAlphaFromB64 } from "@/lib/image-alpha";
import { pixelSizeFor } from "@/lib/size-map";
import { recordSizeOutcome, type SizeTier } from "@/lib/node-size-capability";
import {
  addHistory,
  claimInFlight,
  releaseInFlight,
  updateInFlightStatus,
  updateInFlightTasks,
  type InFlightEntry,
  type InFlightTaskSnapshot,
} from "@/lib/db";
import {
  getErrorMessage,
  parseErrorResponse,
  type ErrorCode,
} from "@/lib/error-messages";
import type {
  AspectRatio,
  GenerateResult,
  GenTask,
  HistoryRecord,
  ModelId,
  OutputFormat,
} from "@/lib/types";
import type { Quality, ReferenceImage } from "@/components/UnifiedInputCard";


const POLL_BASE_MS = 1000;
const POLL_MAX_MS = 10 * 1000;
/** 单轮轮询窗口。4K/高质量图常需 3 分钟以上，超时后可点「继续等待」再续一轮 */
const POLL_TIMEOUT_MS = 5 * 60 * 1000;
/** 轮询连续失败容忍次数（网络抖动/serverless 冷启动 5xx 不应判死任务） */
const MAX_POLL_FAILURES = 3;
/** 终态任务在进度列表中保留展示的时长，过后淡出移除 */
const TERMINAL_FADE_MS = 1500;

export interface UseImageGenerationOptions {
  prompt: string;
  referenceImages: ReferenceImage[];
  model: ModelId;
  size: AspectRatio;
  quality: Quality;
  /** 单次点击并发生成的图片数量（1~4），由 UI 数量选择器驱动 */
  n: 1 | 2 | 3 | 4;
  /** 对比模式开关:开启时用 model + modelB 各出1张 */
  compareMode?: boolean;
  /** 对比模式下的第二个模型(compareMode=true 时生效) */
  modelB?: ModelId;
  /** 当前激活节点的 id 与名称（用于判定对比是否跨节点、结果标注） */
  activeNodeId?: string;
  activeNodeName?: string;
  /**
   * 对比模式的 B 侧节点。缺省或与激活节点相同时，行为退化为同节点双模型对比。
   * 不同时，任务 B 用该节点的 Key/URL 提交与轮询（模型 B 应存在于该节点）。
   */
  nodeB?: {
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    proxyUrl: string;
  } | null;
  /** 参考图清晰度模式（生成时持久化到用户设置） */
  refQuality?: "auto" | "hd" | "original";
  /** 输出格式（static=静图 / gif=动图）；gif 时服务端会在提示词前注入动图指令 */
  outputFormat?: OutputFormat;
  /**
   * 香蕉模式：改用 Gemini 原生 generateContent 通道（/api/banana/generate）。
   * 分辨率走 quality（1k/2k/4k → 1K/2K/4K），画幅直接用 size。
   */
  bananaMode?: boolean;
  /** 香蕉模式透明背景：下发 imageConfig.background="TRANSPARENT"（仅 Nano Banana 3 有效） */
  bananaTransparent?: boolean;
  /** 香蕉模式 SVG 图层：原生 SVG_LAYERING，返回 svg + png 两个 part（仅 Nano Banana 3 有效） */
  bananaSvgLayer?: boolean;
  /** 品牌规范主色（#RRGGBB）：拼进提示词前缀，让模型严格按色值上色 */
  bananaBrandColor?: string;
  /** 品牌规范字体名：拼进提示词前缀，重排文字样式时指定字体 */
  bananaBrandFont?: string;
  /**
   * 用户在参考图卡上点选的「本次要修改的主体」编号（1 起）。
   * 有值时上传**全部**参考图（否则没被 @ 到的那几张模型根本看不到），
   * 并把编号与主体告知服务端；缺省时服务端会尝试从提示词里的「图N」推断。
   */
  primaryRefNumber?: number | null;
  /** 模型优先路由：目录解析出的节点（选中模型在激活节点缺失时由页面传入）。
   *  提供时 nodeA 整体替换为该节点（含 Key），能力记忆/缓存/结果标注随之跟随 */
  overrideNode?: {
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    proxyUrl: string;
  };

  /** 生成失败时的渠道提示：返回该模型的其他可用渠道描述（拼接进失败信息） */
  getChannelHint?: (modelId: string, excludeNodeId?: string) => string | null;
}

export interface UseImageGenerationResult {
  /** 图库数据源，跨批次累积（仅历史回填整体替换） */
  results: GenerateResult[];
  /** 是否有任务进行中（由 tasks 派生，非独立 state） */
  loading: boolean;
  /** 错误文案（前置校验 + 任务失败都写这里，保证移动端也能看到） */
  error: string | null;
  /** 与 error 同步的错误码，用于区分"本地配置 / 网络 / 上游服务" */
  errorCode: ErrorCode | null;
  /** 全部会话任务（进行中 + 终态淡出期内） */
  tasks: GenTask[];
  handleGenerate: () => Promise<void>;
  /** 取消单个任务（abort 其 AbortController） */
  cancelTask: (id: string) => void;
  /** 超时任务续一轮轮询（保留的 taskId 仍可能返回结果） */
  resumeTask: (id: string) => void;
  /**
   * 跨会话恢复：把上一会话未完成批次（页面被杀）凭持久化快照复活，
   * 只续轮询、绝不重新提交（防重复扣费）。返回实际恢复的任务数。
   */
  recoverInFlight: (entries: InFlightEntry[]) => number;
  /** 从任务列表移除一条（仅用于超时/终态残留） */
  dismissTask: (id: string) => void;
  /** 4K 重绘：把某张香蕉结果当参考图重出 4K 高清版（原生 UPSCALE 不可用，见实现处说明） */
  upscaleResult: (result: GenerateResult) => Promise<void>;
  /** 局部重绘：上游原生蒙版（白色可改、黑色保留） */
  repaintRegion: (
    result: GenerateResult,
    maskB64: string,
    instruction: string,
    note: string
  ) => Promise<void>;
  setResults: React.Dispatch<React.SetStateAction<GenerateResult[]>>;
}

function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * 解析提示词中的参考图引用
 * 优先级：
 *  1. "图1/图2" 序号引用（序号唯一，不会被文件名重名/互为前缀干扰）
 *  2. "@名称" 显式引用（兼容 2026-11-10 之前插入文件名的老提示词）
 *  3. 都没有 → 全部参考图
 *
 * 返回的 `images` **必须按原编号升序**：上传给上游的顺序就是界面上的「图1、图2」顺序。
 * 曾经的 bug：按提示词里出现的先后顺序上传（"@图2 … @图1" → 图2 排第一张），
 * 上游拿到的「第 1 张图」其实是用户眼里的图2，模型按位置理解就会改错那张。
 * `numbers` 与 `images` 一一对应，是这些图在界面上的原始编号（1 起），
 * 供上传文件名和上方图例使用。
 */
function resolveReferencedImages(
  prompt: string,
  referenceImages: ReferenceImage[]
): { images: ReferenceImage[]; numbers: number[] } {
  // 1. 序号引用优先。@ 现在插入的就是「图N」，且老提示词里的「图N」也走这条；
  //    放在名字匹配之前，否则混用时 @图N 会被「@文件名」分支整段忽略
  const imgPattern = /图(\d+)/g;
  const matches = [...prompt.matchAll(imgPattern)];
  if (matches.length > 0) {
    const order = [...matches]
      .map((m) => parseInt(m[1], 10) - 1)
      .filter((i) => i >= 0 && i < referenceImages.length);
    const sorted = [...new Set(order)].sort((a, b) => a - b);
    if (sorted.length > 0) {
      return {
        images: sorted.map((i) => referenceImages[i]),
        numbers: sorted.map((i) => i + 1),
      };
    }
  }

  // 2. 老提示词的 @文件名：要求 @ 后面是**完整名字且有边界**，
  //    否则「@产品图.png」会把「产品图2.png」也算命中
  const mentionImgs = referenceImages.filter((img) =>
    new RegExp(`@${escapeRegExp(img.name)}(?![\\w.\\u4e00-\\u9fa5])`).test(prompt)
  );
  if (mentionImgs.length > 0) {
    // 保持界面顺序（不是提示词书写顺序），编号取原始下标
    const picked = referenceImages
      .map((img, i) => ({ img, i }))
      .filter(({ img }) => mentionImgs.includes(img));
    return { images: picked.map((p) => p.img), numbers: picked.map((p) => p.i + 1) };
  }

  // 3. 全部参考图
  return {
    images: [...referenceImages],
    numbers: referenceImages.map((_, i) => i + 1),
  };
}

/** 正则转义：文件名会直接拼进 RegExp */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 指数退避 sleep，支持 AbortController 立即中断
 */
function backoffSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * API 错误异常 - 携带 error code 用于 i18n 消费
 */
class ApiError extends Error {
  code: ErrorCode;
  details?: string;
  constructor(code: ErrorCode, details?: string) {
    super(getErrorMessage(code, details));
    this.name = "ApiError";
    this.code = code;
    this.details = details;
  }
}

/**
 * 解析 fetch 错误响应 → ApiError
 */
async function toApiError(
  response: Response,
  defaultCode: ErrorCode
): Promise<ApiError> {
  try {
    const json = await response.json();
    const { code, details } = parseErrorResponse(json);
    return new ApiError(code, details);
  } catch {
    return new ApiError(defaultCode, `HTTP ${response.status}`);
  }
}

interface BananaStreamPayload {
  images: Array<{ b64_json: string; mime: string }>;
  request_id?: string;
}

/**
 * 读 /api/banana/generate 的 ndjson 流：心跳行忽略，result/error 才是终态。
 * 香蕉相关动作（生成 / 4K 重绘 / 局部重绘）共用同一份解析，避免三处各写一遍。
 */
async function readBananaStream(response: Response): Promise<BananaStreamPayload> {
  const reader = response.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let payload: BananaStreamPayload | null = null;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as {
        type: string;
        images?: BananaStreamPayload["images"];
        request_id?: string;
        error?: unknown;
      };
      if (msg.type === "heartbeat") continue;
      if (msg.type === "result") {
        payload = { images: msg.images ?? [], request_id: msg.request_id };
        continue;
      }
      if (msg.type === "error") {
        let body: unknown = msg.error;
        if (typeof body === "string") {
          try {
            body = JSON.parse(body);
          } catch {
            // 非 JSON：parseErrorResponse 会把原串当 message
          }
        }
        const parsed = parseErrorResponse({ error: body });
        const raw = parsed.details ?? parsed.message;
        throw new ApiError(
          parsed.code,
          raw && raw.length > 240 ? `${raw.slice(0, 240)}…` : raw
        );
      }
    }
  }

  if (!payload || payload.images.length === 0) {
    throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "流式响应缺少结果");
  }
  return payload;
}

export function useImageGeneration(
  options: UseImageGenerationOptions
): UseImageGenerationResult {
  const {
    prompt, referenceImages, model, size, quality, n, compareMode, modelB,
    activeNodeId, activeNodeName, nodeB, refQuality, outputFormat,
    bananaMode, bananaTransparent, bananaSvgLayer, bananaBrandColor, bananaBrandFont,
    primaryRefNumber, overrideNode, getChannelHint,
  } = options;

  // API 鉴权配置（响应式）：修改后下次 handleGenerate 自动使用最新值
  const { apiKey: apiKeyFromCtx, baseUrl, proxyUrl, profiles } = useApiConfig();
  const apiKeyRef = useRef(apiKeyFromCtx);
  useEffect(() => {
    apiKeyRef.current = apiKeyFromCtx;
  }, [apiKeyFromCtx]);

  /**
   * 结果卡动作（4K 重绘 / 局部重绘）必须用**这张图生成时所用的节点**：
   * 模型优先路由会把请求派到别的节点，用激活节点会打到没有该模型的线路，
   * 甚至用另一个账号计费（AGENTS.md 明确禁止）。
   */
  const resolveSourceNode = useCallback(
    (source: GenerateResult) => {
      const profile = profiles.find((p) => p.id === source.nodeId);
      if (profile) {
        return {
          id: profile.id,
          name: profile.name,
          baseUrl: profile.baseUrl,
          apiKey: profile.apiKey,
          proxyUrl: profile.proxyUrl ?? "",
        };
      }
      return {
        id: activeNodeId || "active",
        name: activeNodeName || "当前节点",
        baseUrl,
        apiKey: apiKeyRef.current,
        proxyUrl,
      };
    },
    [profiles, activeNodeId, activeNodeName, baseUrl, proxyUrl]
  );

  const [tasks, setTasks] = useState<GenTask[]>([]);
  /** 本批次是否已就「上游没按请求尺寸出图」告警过（避免 N 张图刷 N 条） */
  const sizeWarnedRef = useRef(false);
  const [results, setResults] = useState<GenerateResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** 错误来源用的错误码（与 error 同步设置；null = 无错误） */
  const [errorCode, setErrorCode] = useState<ErrorCode | null>(null);

  // 每个任务一个 AbortController，支持单张级取消
  const abortMapRef = useRef<Map<string, AbortController>>(new Map());
  /** 结果卡动作的防连点（同一张图同时只允许一个 4K/重绘请求） */
  const actionBusyRef = useRef<Set<string>>(new Set());

  // 跟踪最新 results，供卸载时释放。
  // 卸载 effect 依赖数组为 []，若直接闭包捕获 results 会拿到首次渲染的空数组，
  // 导致卸载时什么都没释放；用 ref 同步最新值可规避该陈旧闭包问题。
  // 注意：ref.current 不能在 render 阶段赋值（react-hooks/refs），故用 effect 同步。
  const resultsRef = useRef<GenerateResult[]>([]);
  useEffect(() => {
    resultsRef.current = results;
  });

  // 最新任务列表（resumeTask/dismissTask 由事件触发，需读取当前值）
  const tasksRef = useRef<GenTask[]>([]);
  useEffect(() => {
    tasksRef.current = tasks;
  });

  // loading 派生：只要有非终态任务即为 true
  const loading = useMemo(
    () =>
      tasks.some((t) => t.status === "submitting" || t.status === "polling"),
    [tasks]
  );

  /** 更新指定任务（按 id 合并 patch） */
  const updateTask = useCallback((id: string, patch: Partial<GenTask>) => {
    setTasks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, ...patch } : t))
    );
  }, []);

  /** 标记终态并安排淡出移除（仅 UI 层，results 不受影响） */
  const markTerminal = useCallback((id: string, patch: Partial<GenTask>) => {
    setTasks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, ...patch } : t))
    );
    setTimeout(() => {
      setTasks((prev) => prev.filter((t) => t.id !== id));
    }, TERMINAL_FADE_MS);
  }, []);

  /** 取消单个任务：abort 其 controller，runTask 会 catch 并标记 cancelled */
  const cancelTask = useCallback((id: string) => {
    abortMapRef.current.get(id)?.abort();
  }, []);

  /** 从任务列表移除一条（超时残留的清理，不做任何网络操作） */
  const dismissTask = useCallback((id: string) => {
    abortMapRef.current.get(id)?.abort();
    abortMapRef.current.delete(id);
    setTasks((prev) => prev.filter((t) => t.id !== id));
  }, []);

  /**
   * 按任务快照执行一轮完整轮询直到终态（resumeTask 与跨会话恢复共用）。
   * 节点配置取自任务快照（跨节点对比时各任务节点不同）。
   */
  const pollToCompletion = useCallback((task: GenTask) => {
    const id = task.id;
    const taskNode = task.node;
    const controller = new AbortController();
    abortMapRef.current.set(id, controller);

    void (async () => {
      try {
        const headers = buildApiHeaders({
          apiKey: taskNode?.apiKey ?? apiKeyRef.current,
          baseUrl: taskNode?.baseUrl ?? baseUrl,
          proxyUrl: taskNode?.proxyUrl ?? proxyUrl,
        });
        const pollResult = await pollTaskResult(
          task.taskId as string,
          headers,
          controller.signal,
          (p, elapsed) => updateTask(id, { progress: p, elapsedSec: elapsed }),
          task.requestId
        );
        const result: GenerateResult = {
          id: `gen-${Date.now()}-${task.slot}`,
          b64_json: pollResult.b64,
          imageUrl: pollResult.imageUrl,
          mime: pollResult.mime,
          prompt: task.prompt,
          model: task.model,
          nodeName: taskNode?.name,
          nodeId: taskNode?.id,
          size: task.size as AspectRatio,
          compareGroup: task.compareGroup,
          createdAt: Date.now(),
          requestId: pollResult.requestId,
          // 恢复任务拿不到原始提交时间：用任务创建时间近似，日志时间窗够用
          startedAtSec: Math.floor(task.createdAt / 1000),
        };
        markTerminal(id, { status: "success", result, progress: 1 });
        // 新图放最前：图库按「最新在前」排，用户点完生成第一眼就能看到结果
        setResults((prev) => [result, ...prev]);
        // 恢复出来的任务只补历史（没有结果缓存这回事，见 runTask 顶部说明）
        addHistory({
          id: genId("hist"),
          params: {
            prompt: task.prompt,
            model: task.model,
            size: task.size as AspectRatio,
            quality: task.quality as Quality,
            n: 1,
          },
          results: [{ ...result, imageUrl: undefined }],
          createdAt: Date.now(),
        }).catch(() => {});
      } catch (err) {
        const isAbort =
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError");
        if (isAbort) {
          markTerminal(id, { status: "cancelled" });
        } else if (err instanceof ApiError && err.code === "TASK_TIMEOUT") {
          // 又超时：保留任务行，可再次继续等待
          updateTask(id, { status: "timeout", error: err.message });
          toast.info("上游仍在生成，可稍后再次「继续等待」");
        } else {
          const msg =
            err instanceof ApiError
              ? err.message
              : err instanceof Error
              ? err.message
              : getErrorMessage("UNKNOWN");
          markTerminal(id, { status: "failed", error: msg });
          // 同时写入全局错误：移动端底部坞 / 桌面横幅会常驻显示，
          // 提示词被审核拒绝时还能附上具体改法（toast 几秒就消失）
          setError(msg);
          setErrorCode(err instanceof ApiError ? err.code : "UNKNOWN");
          toast.error("生成失败", { description: msg });
        }
      } finally {
        abortMapRef.current.delete(id);
      }
    })();
  }, [baseUrl, proxyUrl, updateTask, markTerminal]);

  /**
   * 超时任务续一轮轮询：上游任务可能已经完成，用保留的 taskId 再查一轮。
   */
  const resumeTask = useCallback((id: string) => {
    const task = tasksRef.current.find((t) => t.id === id);
    if (!task?.taskId) return;
    updateTask(id, { status: "polling", progress: 0, elapsedSec: 0, error: undefined });
    pollToCompletion(task);
  }, [updateTask, pollToCompletion]);

  /**
   * 跨会话恢复：页面被杀后，凭 in-flight 快照里持久化的 taskId 续轮询。
   * 只查结果，不重新提交（重复提交 = 重复扣费）。
   * 恢复即释放占位：后续生死由任务行接管（超时可「继续等待」）。
   */
  const recoverInFlight = useCallback((entries: InFlightEntry[]): number => {
    const revived: GenTask[] = [];
    const releasedIds: string[] = [];
    for (const entry of entries) {
      const snaps = (entry.tasks ?? []).filter((s) => s.taskId);
      if (snaps.length === 0) continue;
      for (const snap of snaps) {
        const task: GenTask = {
          id: snap.id,
          batchId: snap.batchId,
          slot: snap.slot,
          prompt: snap.prompt,
          model: snap.model,
          size: snap.size,
          quality: snap.quality,
          status: "polling",
          progress: 0,
          elapsedSec: 0,
          taskId: snap.taskId,
          requestId: snap.requestId,
          compareGroup: snap.compareGroup,
          node: snap.node,
          // 恢复出来的是几小时前提交的任务：createdAt 必须是当初的时间，
          // 否则查日志时时间窗从「现在」往回算，永远落在这次调用的后面
          createdAt: snap.createdAt ?? Date.now(),
        };
        revived.push(task);
        pollToCompletion(task);
      }
      releasedIds.push(entry.id);
    }
    if (revived.length > 0) {
      setTasks((prev) => [...prev, ...revived]);
      for (const id of releasedIds) {
        releaseInFlight(id).catch(() => {});
      }
    }
    return revived.length;
  }, [pollToCompletion]);

  const handleGenerate = useCallback(async () => {
    const apiKey = apiKeyRef.current;
    if (!prompt.trim()) {
      setError(getErrorMessage("REQ_MISSING_PROMPT"));
      setErrorCode("REQ_MISSING_PROMPT");
      return;
    }
    if (!apiKey) {
      const msg = getErrorMessage("AUTH_MISSING_KEY");
      setError(msg);
      setErrorCode("AUTH_MISSING_KEY");
      toast.error(msg);
      return;
    }
    setError(null);
    setErrorCode(null);

    // 上传顺序 = 界面「图1、图2」顺序，numbers 是它们的原始编号（供文件名/图例）
    const { images: referencedImages, numbers: refNumbers } = resolveReferencedImages(
      prompt,
      referenceImages
    );
    // 用户在图卡上点选了「主体」时，这是一次「以某张为主、其余作参考」的编辑：
    // 全部参考图都要上传（不然没 @ 到的几张模型看不到），编号沿用界面顺序。
    const primaryNo =
      primaryRefNumber && primaryRefNumber >= 1 && primaryRefNumber <= referenceImages.length
        ? primaryRefNumber
        : null;
    const uploadImages = primaryNo ? [...referenceImages] : referencedImages;
    const uploadNumbers = primaryNo ? referenceImages.map((_, i) => i + 1) : refNumbers;
    const trimmedPrompt = prompt.trim();
    const batchId = genId("batch");

    // 节点快照：A 侧 = 当前激活节点（提交时定格）；B 侧 = nodeB
    // 模型优先路由：页面传入的 overrideNode（目录解析出的节点）优先于激活节点——
    // 其余下游（能力记忆 key、缓存 key、结果 nodeName 标注、in-flight 快照）全部自动跟随
    const nodeA = overrideNode ?? {
      id: activeNodeId || "active",
      name: activeNodeName || "当前节点",
      baseUrl,
      apiKey,
      proxyUrl,
    };
    // 对比模式跨节点：B 侧选择了不同节点（同模型跨线路对比也成立）
    const crossNode = !!nodeB && nodeB.id !== (activeNodeId ?? "");
    // 对比模式:2 个任务各用不同模型/节点,共享 batchId + compareGroup
    const isCompare =
      compareMode && ((!!modelB && modelB !== model) || crossNode);
    const compareGroup = isCompare ? batchId : undefined;
    // 对比模式固定 2 任务(每侧1张),非对比走原 n
    // 香蕉模式强制串行：中转并发槽很紧（实测 429 insufficient concurrency slots），
    // 一次只跑一个任务，n>1 也不并发（排队逻辑见 P2b）
    const taskCount = bananaMode ? 1 : isCompare ? 2 : n;
    // SVG 图层固定 1K（viewBox 基准）：服务端与界面都要按实际档位说话
    const effectiveQuality: Quality = bananaMode && bananaSvgLayer ? "1k" : quality;

    const nodeForTask = (i: number) =>
      isCompare && i === 1 && crossNode && nodeB ? nodeB : nodeA;

    // cacheKey 按「节点+模型」维度:对比模式两个任务各自独立 key，
    // 同提示词同模型在不同节点间也不共享缓存
    const buildKeyForModel = async (m: string, nodeKey: string) =>
      buildCacheKey({
        prompt: trimmedPrompt,
        model: m,
        size,
        quality: effectiveQuality,
        nodeKey,
        referenceImages: uploadImages,
        // 香蕉模式的透明/SVG/品牌开关会改变请求内容，必须参与去重
        variant: bananaMode
          ? `banana:${bananaTransparent ? 1 : 0}:${bananaSvgLayer ? 1 : 0}:${bananaBrandColor}:${bananaBrandFont}`
          : undefined,
      });

    // 批次级 cacheKey（不含 n，每个任务恒 n=1）
    // 单模型即本批所有任务的 key;对比模式以 A 侧的 key 代表本批次做 in-flight claim
    const cacheKey = await buildKeyForModel(model, nodeA.baseUrl);

    // 批次级 in-flight 抢占：跨批次同参数去重（AC5）
    const claim = await claimInFlight(cacheKey, trimmedPrompt.slice(0, 60));
    if (claim.result === "busy") {
      const ageSec = Math.max(
        1,
        Math.round((Date.now() - claim.existing.startedAt) / 1000)
      );
      toast.warning(getErrorMessage("CLIENT_INFLIGHT"), {
        description: `${ageSec}s 前已发起相同任务，请等待完成`,
      });
      // 创建 taskCount 个 cancelled 任务作为 UI 反馈（不发上游）
      // 对比模式:任务0用 model,任务1用 modelB;非对比:全部用 model
      const cancelledTasks: GenTask[] = Array.from({ length: taskCount }, (_, i) => ({
        id: genId("task"),
        batchId,
        slot: i,
        prompt: trimmedPrompt,
        model: isCompare ? (i === 0 ? model : (modelB as string)) : model,
        size,
        quality: effectiveQuality,
        status: "cancelled" as const,
        progress: 0,
        elapsedSec: 0,
        createdAt: Date.now(),
        compareGroup,
      }));
      setTasks((prev) => [...prev, ...cancelledTasks]);
      cancelledTasks.forEach((t) => {
        setTimeout(
          () => setTasks((prev) => prev.filter((x) => x.id !== t.id)),
          TERMINAL_FADE_MS
        );
      });
      return;
    }
    const inFlightId = claim.entry.id;

    // 从抢占成功到释放之间的任何抛错都必须释放占位，
    // 否则同参数请求会被锁满 maxAge（5 分钟）
    try {
      // 解码参考图一次，N 个任务共享
      const refBlobs: Blob[] = [];
      for (const img of uploadImages) {
        const r = await fetch(img.base64);
        refBlobs.push(await r.blob());
      }
      // 上传文件名带上原始编号（image_2.png = 界面上的图2）：原先每张都叫
      // input_0.png，上游即使想看文件名也区分不出哪张是哪张
      const refNames = uploadImages.map((_, i) => `image_${uploadNumbers[i] ?? i + 1}.png`);

      // 创建 taskCount 个 submitting 任务
      // 对比模式:任务0用 model+节点A,任务1用 modelB+节点B;非对比:全部用当前配置
      const newTasks: GenTask[] = Array.from({ length: taskCount }, (_, i) => ({
        id: genId("task"),
        batchId,
        slot: i,
        prompt: trimmedPrompt,
        model: isCompare ? (i === 0 ? model : (modelB as string)) : model,
        size,
        quality: effectiveQuality,
        status: "submitting" as const,
        progress: 0,
        elapsedSec: 0,
        createdAt: Date.now(),
        compareGroup,
        node: nodeForTask(i),
      }));
      setTasks((prev) => [...prev, ...newTasks]);

      // 批次任务快照入库：跨会话恢复的数据源。
      // 提交成功拿到上游 taskId 时就地更新对应项（见 runTask 异步分支）。
      const taskSnapshots: InFlightTaskSnapshot[] = newTasks.map((t) => ({
        id: t.id,
        batchId: t.batchId,
        slot: t.slot,
        prompt: t.prompt,
        model: t.model,
        size: t.size,
        quality: t.quality,
        compareGroup: t.compareGroup,
        node: t.node,
        createdAt: t.createdAt,
      }));
      updateInFlightTasks(inFlightId, taskSnapshots).catch(() => {});

      // 本批成功结果（闭包收集，allSettled 后无需读过期 state）
      const completed: GenerateResult[] = [];

      /**
       * 香蕉模式单任务：走 Gemini 原生 generateContent（/api/banana/generate）。
       *
       * 与标准链路的关键差别：
       *  - 没有异步任务/轮询——原生端点同步出图，服务端用 ndjson 心跳保活；
       *  - 不传 quality/size 给 OpenAI 兼容层，而是 quality→1K/2K/4K、size→aspectRatio；
       *  - 参考图按界面顺序以 inlineData 上传，并在提示词前加编号图例（同标准链路，
       *    否则模型只能按位置猜「图2」是哪张，实测会改错）。
       */
      const runBananaTask = async (
        task: GenTask,
        taskNode: NonNullable<GenTask["node"]>
      ): Promise<void> => {
        const controller = new AbortController();
        abortMapRef.current.set(task.id, controller);
        const startedAt = Date.now();
        const startedAtSec = Math.floor(startedAt / 1000);

        try {
          const headers = buildApiHeaders({
            apiKey: taskNode.apiKey,
            baseUrl: taskNode.baseUrl,
            proxyUrl: taskNode.proxyUrl,
          });

          const refs = await Promise.all(
            refBlobs.map(async (blob) => ({
              mime: blob.type || "image/png",
              b64: await blobToBase64(blob),
            }))
          );

          // 编号图例：与标准链路一致，告诉模型「第几张=图几」
          const legend =
            refs.length > 0
              ? `参考图共${refs.length}张，按顺序编号：${uploadNumbers
                  .map((n, i) => `第${i + 1}张=图${n}`)
                  .join("，")}。提示词里的「图N」指第N张图。\n\n`
              : "";

          // 品牌规范：色值必须是十六进制（上游只认 #RRGGBB 这类写法），
          // 字体按名字指定；单位靠提示词前缀，原生 API 没有字体字段。
          const brandBits = [
            bananaBrandColor && /^#[0-9a-f]{6}$/i.test(bananaBrandColor)
              ? `主色 ${bananaBrandColor.toUpperCase()}`
              : null,
            bananaBrandFont?.trim() ? `字体 ${bananaBrandFont.trim()}` : null,
          ].filter((x): x is string => Boolean(x));
          const brandPrefix =
            brandBits.length > 0
              ? `品牌规范：${brandBits.join("；")}；所有元素与文字必须严格遵循该规范。\n\n`
              : "";

          const response = await fetch("/api/banana/generate", {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              model: task.model,
              prompt: `${legend}${brandPrefix}${trimmedPrompt}`,
              // 长度配额只算用户原文，图例/品牌前缀不占额度
              promptLength: trimmedPrompt.length,
              size,
              // 矢量图按 1K 出图（viewBox 基准），避免 4K 矢量文本过大
              quality: effectiveQuality,
              transparent: Boolean(bananaTransparent) && !bananaSvgLayer,
              task: bananaSvgLayer ? "svg" : undefined,
              images: refs,
            }),
            signal: controller.signal,
          });
          if (!response.ok) {
            throw await toApiError(response, "GEN_UPSTREAM_FAILED");
          }

          const payload = await readBananaStream(response);

          // 同一次调用回多个 part（SVG 图层的 svg+png、模型自己给的“分层图”）
          // 都当独立结果入列，并用 groupKey 收进同一个结果组；
          // 只回一个 part 时 group 凑不齐，会自然退化成单张。
          const hasSvgPart = payload.images.some((img) => img.mime.includes("svg"));
          const groupKey =
            payload.images.length > 1 ? `${task.id}-parts` : undefined;
          const groupLabel = groupKey
            ? hasSvgPart
              ? "SVG 图层 · 矢量 + 预览"
              : "同批输出 · 可能是分层图"
            : undefined;
          const made: GenerateResult[] = [];
          for (let i = 0; i < payload.images.length; i += 1) {
            const img = payload.images[i];
            const blob = await base64ToBlob(img.b64_json, img.mime);
            let result: GenerateResult = {
              id: `gen-${Date.now()}-${task.slot}-${i}`,
              b64_json: img.b64_json,
              imageUrl: URL.createObjectURL(blob),
              mime: img.mime,
              prompt: trimmedPrompt,
              model: task.model,
              nodeName: taskNode.name,
              nodeId: taskNode.id,
              size,
              createdAt: Date.now(),
              requestId: payload.request_id,
              startedAtSec,
              groupKey,
              groupLabel,
            };

            if (img.mime !== "image/svg+xml") {
              const dims = await imageDimsFromB64(result.b64_json, result.mime);
              if (dims) {
                result = { ...result, actualWidth: dims.width, actualHeight: dims.height };
              }
            }
            // 只有用户明确要透明时才检测（其余图没必要多解一次码）
            if (bananaTransparent && !bananaSvgLayer) {
              result = {
                ...result,
                hasAlpha: await imageHasAlphaFromB64(result.b64_json, result.mime),
              };
            }
            made.push(result);
          }

          completed.push(...made);
          markTerminal(task.id, { status: "success", result: made[0], progress: 1 });
          setResults((prev) => [...made, ...prev]);
        } catch (err) {
          const isAbort =
            (err instanceof DOMException && err.name === "AbortError") ||
            (err instanceof Error && err.name === "AbortError");
          if (isAbort) {
            markTerminal(task.id, { status: "cancelled" });
          } else {
            const msg =
              err instanceof ApiError
                ? err.message
                : err instanceof Error
                  ? err.message
                  : getErrorMessage("UNKNOWN");
            const hint = getChannelHint?.(task.model, taskNode.id) ?? null;
            const fullMsg = hint ? `${msg}（${hint}）` : msg;
            markTerminal(task.id, { status: "failed", error: fullMsg });
            setError(fullMsg);
            setErrorCode(err instanceof ApiError ? err.code : "UNKNOWN");
            toast.error(`第 ${task.slot + 1} 张生成失败`, { description: fullMsg });
          }
        } finally {
          abortMapRef.current.delete(task.id);
        }
      };

      /**
       * 单任务流程：POST + 轮询 → success/failed/cancelled（无结果缓存，每次都会真的请求上游）。
       * 内部全 catch，不向上 throw（allSettled 仅用于等待，状态已在内部更新）。
       */
      const runTask = async (task: GenTask): Promise<void> => {
        const taskNode = task.node ?? nodeA;
        if (bananaMode) {
          await runBananaTask(task, taskNode);
          return;
        }
        // 这里**不做结果缓存**：以前相同提示词 60 秒内再点「生成」会直接复用旧图，
        // 用户想重新出图却拿到同一张（且误以为是没生成）。防重复提交由批次级
        // in-flight 抢占负责（见上方 claimInFlight），不会重复扣费。

        // 1. 独立 AbortController
        const controller = new AbortController();
        abortMapRef.current.set(task.id, controller);

        // 节点异步能力记忆：已知同步型（无端点/假异步）的节点跳过 async 探测，
        // 服务端直接走同步流式保活；无记忆或已过期则让服务端探测并回写
        const nodeKey = taskNode.id;
        const capability = getNodeCapability(nodeKey);
        const startedAt = Date.now();
        // 日志查询的时间窗起点（秒）：与 startedAt 同源，避免两处各算一遍
        const startedAtSec = Math.floor(startedAt / 1000);

        try {
          // 每任务用自己节点的鉴权配置（跨节点对比时两任务走不同线路）
          const headers = buildApiHeaders({
            apiKey: taskNode.apiKey,
            baseUrl: taskNode.baseUrl,
            proxyUrl: taskNode.proxyUrl,
          });
          const formData = new FormData();
          formData.append("prompt", trimmedPrompt);
          // 对比模式任务1 用 modelB;用 task.model 而非闭包 model,单模型时两者相等
          formData.append("model", task.model);
          formData.append("size", size);
          formData.append("quality", quality);
          // 节点记忆为同步型时告诉服务端跳过 async 探测（省往返 + 免假异步挂死）
          if (capability && !capability.asyncCapable) {
            formData.append("asyncMode", "skip");
          }
          // 输出格式：gif 时服务端注入动图指令（gpt-image 2.6 的动图由提示词驱动）
          formData.append("format", outputFormat ?? "static");
          // 上游 gpt-image-2 仅支持 n=1，单任务永远 n=1；多张靠前端并发
          formData.append("n", "1");
          for (let i = 0; i < refBlobs.length; i++) {
            formData.append("images", refBlobs[i], refNames[i]);
          }
          // 编号清单：服务端据此在提示词前加「第几张=图几」的图例，让上游知道
          // 「图2」指的是哪一张（不给映射，模型只能按位置猜，实测会改错那张）
          if (refBlobs.length > 0) {
            formData.append("refLabels", uploadNumbers.join(","));
            // 用户点选的「主体」：服务端在图例里点名「只改这张，其余别动」
            if (primaryNo) formData.append("refPrimary", String(primaryNo));
          }

          const response = await fetch("/api/generate", {
            method: "POST",
            headers,
            body: formData,
            signal: controller.signal,
          });
          if (!response.ok) {
            throw await toApiError(response, "GEN_UPSTREAM_FAILED");
          }

          const contentType = response.headers.get("content-type") || "";
          let data: {
            task_id?: string;
            images?: Array<{ b64_json: string; mime: string }>;
            /** 中转站请求 ID（日志对账用；老上游/无异步端点时可能没有） */
            request_id?: string;
            error?: string;
          };
          if (contentType.includes("application/x-ndjson")) {
            // 同步回退分支的流式响应：心跳行保活（忽略），最后一行 result/error 是有效载荷。
            // 心跳让手机网络不会掐断 40s+ 的长请求（实测 failed to fetch 但上游已扣费的根因）
            const reader = response.body!.getReader();
            const dec = new TextDecoder();
            let buf = "";
            let result: {
              images?: Array<{ b64_json: string; mime: string }>;
              request_id?: string;
            } | null = null;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let nl: number;
              while ((nl = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                const msg = JSON.parse(line) as {
                  type: string;
                  images?: Array<{ b64_json: string; mime: string }>;
                  request_id?: string;
                  /** errorResponse 的 body：早期版本是 JSON 字符串，现在是对象，两种都要认 */
                  error?: unknown;
                };
                if (msg.type === "heartbeat") continue;
                if (msg.type === "result") {
                  result = msg;
                  continue;
                }
                if (msg.type === "error") {
                  // 流式分支发的是 errorResponse 的 body **本体**（route.ts: send({type:"error", error: body})），
                  // 不像 HTTP 分支那样包一层 { error: body }；老版本还把它 JSON.stringify 过一遍。
                  // 所以先解字符串，再统一交给 parseErrorResponse —— 别自己按 body.error 取，
                  // 那一层在这里并不存在（曾因此让 code 恒为 GEN_UPSTREAM_FAILED、上游原话全丢）。
                  let body: unknown = msg.error;
                  if (typeof body === "string") {
                    try {
                      body = JSON.parse(body);
                    } catch {
                      // 不是 JSON：parseErrorResponse 会把原串当 message 用
                    }
                  }
                  const parsed = parseErrorResponse({ error: body });
                  // details 才是上游原话（如「请上传需要参考的图片」）；message 只是通用文案
                  const raw = parsed.details ?? parsed.message;
                  // 上游原话可能很长（agent 式渠道会整段回话），截断免得撑爆错误条
                  const details = raw && raw.length > 240 ? `${raw.slice(0, 240)}…` : raw;
                  throw new ApiError(parsed.code, details);
                }
              }
            }
            if (!result) {
              throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", "流式响应缺少结果");
            }
            data = result;
          } else if (contentType.includes("application/json")) {
            data = await response.json();
          } else {
            const text = await response.text();
            throw new ApiError("GEN_UPSTREAM_BAD_RESPONSE", text.slice(0, 200));
          }

          // 回写节点异步能力记忆：
          //  - task_id 在 15s 内返回 = 真异步；超 15s 才回 = 假异步，记为同步型
          //  - 走了流式同步分支（data 无 task_id）= 无可用异步端点，记为同步型
          //  - 已记忆为同步型时不再回写（skip 生效，本次结果不构成新证据）
          const elapsedSec = (Date.now() - startedAt) / 1000;
          if (!capability || capability.asyncCapable) {
            setNodeCapability(nodeKey, Boolean(data.task_id) && elapsedSec < 15);
          }

          let result: GenerateResult;

          // 异步分支：提交成功 → 轮询
          if (data.task_id) {
            updateTask(task.id, {
              status: "polling",
              taskId: data.task_id,
              requestId: data.request_id,
            });
            await updateInFlightStatus(inFlightId, { status: "polling" });
            // 快照补记 taskId：页面被杀后恢复轮询的依据
            const snap = taskSnapshots.find((s) => s.id === task.id);
            if (snap) {
              snap.taskId = data.task_id;
              snap.requestId = data.request_id;
              updateInFlightTasks(inFlightId, taskSnapshots).catch(() => {});
            }
            const pollResult = await pollTaskResult(
              data.task_id,
              headers,
              controller.signal,
              (p, elapsed) => {
                updateTask(task.id, { progress: p, elapsedSec: elapsed });
              },
              data.request_id
            );
          result = {
            id: `gen-${Date.now()}-${task.slot}`,
            b64_json: pollResult.b64,
            imageUrl: pollResult.imageUrl,
            mime: pollResult.mime,
            prompt: trimmedPrompt,
            model: task.model,
            nodeName: taskNode.name,
            nodeId: taskNode.id,
            size,
            compareGroup,
            createdAt: Date.now(),
            requestId: pollResult.requestId,
            startedAtSec,
          };
        } else if (data.images?.length) {
          // 同步分支：直接返回 base64 图片（转 blob: URL）
          const img = data.images[0];
          const blob = await base64ToBlob(img.b64_json, img.mime);
          result = {
            id: `gen-${Date.now()}-${task.slot}`,
            b64_json: img.b64_json,
            imageUrl: URL.createObjectURL(blob),
            mime: img.mime,
            prompt: trimmedPrompt,
            model: task.model,
            nodeName: taskNode.name,
            nodeId: taskNode.id,
            size,
            compareGroup,
            createdAt: Date.now(),
            requestId: data.request_id,
            startedAtSec,
          };
          } else {
            throw new ApiError("GEN_UPSTREAM_NO_TASK_ID");
          }


          // 记录上游「实际」像素：中转/Key 不支持高分辨率档时会悄悄给个小图，
          // 结果里只有请求的画幅比例，不测真实尺寸就会拿 1K 冒充 4K。
          // 顺带把「该节点该档到底行不行」学下来（用户有多个 key，能力并不一致）
          {
            const dims = await imageDimsFromB64(result.b64_json, result.mime);
            if (dims) {
              result = { ...result, actualWidth: dims.width, actualHeight: dims.height };
              const want = pixelSizeFor(size, quality);
              const shrunk =
                want &&
                (dims.width < want.width * 0.9 || dims.height < want.height * 0.9);
              // 被动学习：成功=该档可用；明显缩水=该档基本不可用
              recordSizeOutcome(
                nodeKey,
                quality as SizeTier,
                shrunk ? "degraded" : "supported",
                dims
              );
              if (shrunk && !sizeWarnedRef.current) {
                sizeWarnedRef.current = true;
                toast.warning("上游没按请求尺寸出图", {
                  description: `请求 ${want.width}×${want.height}，实际返回 ${dims.width}×${dims.height}。该节点/Key 可能不支持这一档，可降到更低档再试`,
                });
              }
            }
          }

          completed.push(result);
          markTerminal(task.id, { status: "success", result, progress: 1 });
          // 同上：图库最新在前
          setResults((prev) => [result, ...prev]);
        } catch (err) {
          const isAbort =
            (err instanceof DOMException && err.name === "AbortError") ||
            (err instanceof Error && err.name === "AbortError");
          if (isAbort) {
            markTerminal(task.id, { status: "cancelled" });
          } else if (err instanceof ApiError && err.code === "TASK_TIMEOUT") {
            // 超时不判死：上游可能仍在生成，保留任务行（含 taskId）供「继续等待」
            updateTask(task.id, { status: "timeout", error: err.message });
            toast.info(`第 ${task.slot + 1} 张仍在生成中`, {
              description: "可点击「继续等待」找回结果",
            });
          } else {
            const msg =
              err instanceof ApiError
                ? err.message
                : err instanceof Error
                ? err.message
                : getErrorMessage("UNKNOWN");
            // 尺寸档被上游拒绝：把「该节点该档不可用」学下来，下次在质量选择器旁提示
            if (/画幅档位|unsupported.*size|invalid.*size|size.*not supported/i.test(msg)) {
              recordSizeOutcome(nodeKey, quality as SizeTier, "unsupported");
            }
            // 模型优先路由的配套提示：该模型在其他渠道还可用时，告知用户可手动切换
            const hint = getChannelHint?.(task.model, taskNode.id) ?? null;
            const fullMsg = hint ? `${msg}（${hint}）` : msg;
            markTerminal(task.id, { status: "failed", error: fullMsg });
            // 同上：让失败原因常驻在主界面（审核/长度限制时附改法）
            setError(fullMsg);
            setErrorCode(err instanceof ApiError ? err.code : "UNKNOWN");
            toast.error(`第 ${task.slot + 1} 张生成失败`, { description: fullMsg });
          }
        } finally {
          abortMapRef.current.delete(task.id);
        }
      };

      // 2. 并发执行本批 N 个任务（await 本批，不阻塞 UI/其他批次）
      await Promise.allSettled(newTasks.map((t) => runTask(t)));

      // 3. 汇总：历史入库（不再写结果缓存，见 runTask 顶部说明）
      const batchResults = completed;
      if (batchResults.length > 0) {
        const record: HistoryRecord = {
          id: genId("hist"),
          params: {
            prompt: trimmedPrompt,
            model,
            size,
            quality: effectiveQuality,
            n: bananaMode ? 1 : n,
            modelB: isCompare ? modelB : undefined,
            nodeBName: isCompare && crossNode ? nodeB?.name : undefined,
          },
          // 入库前剥掉内存态的 blob: URL —— 跨会话后必然失效，
          // 历史回填时由 b64_json 重建，避免裂图
          results: batchResults.map((r) => ({ ...r, imageUrl: undefined })),
          createdAt: Date.now(),
          mode: bananaMode ? "banana" : undefined,
        };
        // 写失败必须让用户知道：历史里存的是全尺寸图，配额满时写入会失败，
        // 以前静默吞掉，表现为「刚生成的这张不在历史里」
        addHistory(record).catch((err) => {
          console.warn("[history] 写入失败:", err);
          toast.error(getErrorMessage("HISTORY_WRITE_FAILED"), {
            description: "浏览器存储空间不足时会出现；淘汰旧记录后会自动重试",
          });
        });
        saveSettings({
          defaultModel: model,
          defaultSize: size,
          defaultQuality: effectiveQuality,
          defaultN: bananaMode ? 1 : n,
          refQuality,
          defaultOutputFormat: outputFormat ?? "static",
        });
      }
    } finally {
      releaseInFlight(inFlightId).catch(() => {});
    }
  }, [
    prompt,
    referenceImages,
    model,
    size,
    quality,
    n,
    compareMode,
    modelB,
    activeNodeId,
    activeNodeName,
    nodeB,
    refQuality,
    outputFormat,
    bananaMode,
    bananaTransparent,
    bananaSvgLayer,
    bananaBrandColor,
    bananaBrandFont,
    primaryRefNumber,
    overrideNode,
    getChannelHint,
    baseUrl,
    proxyUrl,
    updateTask,
    markTerminal,
  ]);

  /**
   * 4K 重绘（结果卡动作）。
   *
   * 上游原生 `imageConfig.task="UPSCALE"` 在该中转恒 400（2K/4K/带 BASE_IMAGE
   * 参考类型都试过，2026-12 实测），所以不做「无损放大」的假承诺：
   * 用原图当参考图 + imageSize=4K 重出一张高清版（实测 5440×3060、37s），
   * 提示词固定为「保持构图内容一致、只提升清晰度」，UI 上也如实叫「4K 重绘」。
   */
  const upscaleResult = useCallback(
    async (source: GenerateResult) => {
      const guardKey = `upscale:${source.id}`;
      if (actionBusyRef.current.has(guardKey)) return;
      actionBusyRef.current.add(guardKey);
      try {
      if (bananaModelTier(source.model) !== "full") {
        toast.error("当前模型不支持 4K 重绘", {
          description: "只有 Nano Banana 3 支持",
        });
        return;
      }

      const taskId = genId("task");
      const startedAt = Date.now();
      const startedAtSec = Math.floor(startedAt / 1000);
      const node = resolveSourceNode(source);
      const task: GenTask = {
        id: taskId,
        batchId: genId("batch"),
        slot: 0,
        prompt: source.prompt,
        model: source.model,
        size: source.size,
        quality: "4k",
        status: "submitting",
        progress: 0,
        elapsedSec: 0,
        createdAt: startedAt,
        node,
      };
      setTasks((prev) => [...prev, task]);

      const controller = new AbortController();
      abortMapRef.current.set(taskId, controller);
      try {
        const headers = buildApiHeaders({
          apiKey: node.apiKey,
          baseUrl: node.baseUrl,
          proxyUrl: node.proxyUrl,
        });
        const response = await fetch("/api/banana/generate", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: source.model,
            prompt:
              "将这张图重绘为 4K 超高清版本：构图、内容、颜色与风格必须与原图完全一致，只提升分辨率与细节清晰度。",
            size: "auto",
            quality: "4k",
            transparent: false,
            images: [{ mime: source.mime, b64: source.b64_json }],
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw await toApiError(response, "GEN_UPSTREAM_FAILED");
        }
        const payload = await readBananaStream(response);
        const img = payload.images[0];
        const blob = await base64ToBlob(img.b64_json, img.mime);
        let result: GenerateResult = {
          id: `gen-${Date.now()}-4k`,
          b64_json: img.b64_json,
          imageUrl: URL.createObjectURL(blob),
          mime: img.mime,
          prompt: source.prompt,
          model: source.model,
          nodeName: node.name,
          nodeId: node.id,
          size: source.size,
          createdAt: Date.now(),
          requestId: payload.request_id,
          startedAtSec,
        };
        const dims = await imageDimsFromB64(result.b64_json, result.mime);
        if (dims) {
          result = { ...result, actualWidth: dims.width, actualHeight: dims.height };
        }

        setResults((prev) => [result, ...prev]);
        markTerminal(taskId, { status: "success", result, progress: 1 });
        toast.success("4K 重绘完成", {
          description: dims ? `${dims.width}×${dims.height}` : undefined,
        });

        addHistory({
          id: genId("hist"),
          params: {
            prompt: source.prompt,
            model: source.model,
            size: source.size,
            quality: "4k",
            n: 1,
          },
          results: [{ ...result, imageUrl: undefined }],
          createdAt: Date.now(),
          mode: "banana",
        }).catch((err) => {
          console.warn("[history] 4K 重绘写入失败:", err);
          toast.error(getErrorMessage("HISTORY_WRITE_FAILED"), {
            description: "浏览器存储空间不足时会出现；淘汰旧记录后会自动重试",
          });
        });
      } catch (err) {
        const isAbort =
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError");
        if (isAbort) {
          markTerminal(taskId, { status: "cancelled" });
          return;
        }
        const msg =
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : getErrorMessage("UNKNOWN");
        markTerminal(taskId, { status: "failed", error: msg });
        toast.error("4K 重绘失败", { description: msg });
      } finally {
        abortMapRef.current.delete(taskId);
      }
      } finally {
        actionBusyRef.current.delete(guardKey);
      }
    },
    [resolveSourceNode, markTerminal]
  );

  /**
   * 局部重绘（结果卡动作）：走上游原生蒙版。
   *
   * 实测原生 generateContent 认 `imageMetadata.referenceType="MASK"` 的第二张图，
   * 白色区域会被改、黑色区域保持原样（左红右蓝 + 右半白蒙版对照：右变绿、左不变）。
   * 蒙版由对话框按源图尺寸渲染好（画笔/矩形），这里只负责发请求，不做客户端合成。
   */
  const repaintRegion = useCallback(
    async (source: GenerateResult, maskB64: string, instruction: string, note: string) => {
      const guardKey = `repaint:${source.id}`;
      if (actionBusyRef.current.has(guardKey)) return;
      actionBusyRef.current.add(guardKey);
      try {
      if (bananaModelTier(source.model) !== "full") {
        toast.error("当前模型不支持局部重绘", {
          description: "只有 Nano Banana 3 支持",
        });
        return;
      }
      const text = instruction.trim();
      if (!text) {
        toast.error("先写一句要改什么");
        return;
      }

      // 用长边判档：2K 的 3:4 是 1536×2048，只看宽会把 2K 误判成 1K
      const maxDim = Math.max(source.actualWidth ?? 0, source.actualHeight ?? 0);
      const paintQuality: Quality =
        maxDim >= 3000 ? "4k" : maxDim >= 1900 ? "2k" : "1k";

      const taskId = genId("task");
      const startedAt = Date.now();
      const startedAtSec = Math.floor(startedAt / 1000);
      const node = resolveSourceNode(source);
      const task: GenTask = {
        id: taskId,
        batchId: genId("batch"),
        slot: 0,
        prompt: source.prompt,
        model: source.model,
        size: source.size,
        quality: paintQuality,
        status: "submitting",
        progress: 0,
        elapsedSec: 0,
        createdAt: startedAt,
        node,
      };
      setTasks((prev) => [...prev, task]);

      const controller = new AbortController();
      abortMapRef.current.set(taskId, controller);
      try {
        const headers = buildApiHeaders({
          apiKey: node.apiKey,
          baseUrl: node.baseUrl,
          proxyUrl: node.proxyUrl,
        });
        const response = await fetch("/api/banana/generate", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: source.model,
            prompt: text,
            size: "auto",
            quality: paintQuality,
            transparent: false,
            images: [{ mime: source.mime, b64: source.b64_json }],
            mask: { mime: "image/png", b64: maskB64 },
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw await toApiError(response, "GEN_UPSTREAM_FAILED");
        }
        const payload = await readBananaStream(response);
        const img = payload.images[0];

        const blob = await base64ToBlob(img.b64_json, img.mime);
        let result: GenerateResult = {
          id: `gen-${Date.now()}-repaint`,
          b64_json: img.b64_json,
          imageUrl: URL.createObjectURL(blob),
          mime: img.mime,
          prompt: source.prompt,
          model: source.model,
          nodeName: node.name,
          nodeId: node.id,
          size: source.size,
          createdAt: Date.now(),
          requestId: payload.request_id,
          startedAtSec,
        };
        // 写回真实尺寸：卡片要显示，下一次重绘也要靠它推档位
        const dims = await imageDimsFromB64(result.b64_json, result.mime);
        if (dims) {
          result = { ...result, actualWidth: dims.width, actualHeight: dims.height };
        }

        setResults((prev) => [result, ...prev]);
        markTerminal(taskId, { status: "success", result, progress: 1 });
        toast.success("局部重绘完成", {
          description: `${note}已替换`,
        });

        addHistory({
          id: genId("hist"),
          params: {
            prompt: source.prompt,
            model: source.model,
            size: source.size,
            quality: paintQuality,
            n: 1,
          },
          results: [{ ...result, imageUrl: undefined }],
          createdAt: Date.now(),
          mode: "banana",
        }).catch((err) => {
          console.warn("[history] 局部重绘写入失败:", err);
          toast.error(getErrorMessage("HISTORY_WRITE_FAILED"), {
            description: "浏览器存储空间不足时会出现；淘汰旧记录后会自动重试",
          });
        });
      } catch (err) {
        const isAbort =
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError");
        if (isAbort) {
          markTerminal(taskId, { status: "cancelled" });
          return;
        }
        const msg =
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : getErrorMessage("UNKNOWN");
        markTerminal(taskId, { status: "failed", error: msg });
        toast.error("局部重绘失败", { description: msg });
      } finally {
        abortMapRef.current.delete(taskId);
      }
      } finally {
        actionBusyRef.current.delete(guardKey);
      }
    },
    [resolveSourceNode, markTerminal]
  );

  // 释放所有 blob: URL（在 results 替换/清空前）
  const revokeAllBlobUrls = (list: GenerateResult[]) => {
    list.forEach((r) => {
      if (r.imageUrl?.startsWith("blob:")) {
        URL.revokeObjectURL(r.imageUrl);
      }
    });
  };

  // 组件卸载时：abort 所有进行中任务 + 释放当前 blob URL，避免内存泄漏与卸载后状态更新
  useEffect(() => {
    return () => {
      // cleanup 需读取"卸载那一刻"的最新 abort map 与 results，
      // 这正是 ref 作为可变容器的合法用途，无法在挂载时拷贝，故直接读 ref.current
      /* eslint-disable react-hooks/exhaustive-deps */
      abortMapRef.current.forEach((c) => c.abort());
      abortMapRef.current.clear();
      revokeAllBlobUrls(resultsRef.current);
      /* eslint-enable react-hooks/exhaustive-deps */
    };
  }, []);

  return {
    results,
    loading,
    error,
    /** 错误来源分类用（与 error 同步） */
    errorCode,
    tasks,
    handleGenerate,
    cancelTask,
    resumeTask,
    recoverInFlight,
    dismissTask,
    upscaleResult,
    repaintRegion,
    setResults: revokeAwareSetResults(revokeAllBlobUrls, setResults),
  };
}

/**
 * 包装 setResults：在替换/清空 results 时，释放旧数据中的 blob: URL
 */
function revokeAwareSetResults(
  revoke: (list: GenerateResult[]) => void,
  setResults: React.Dispatch<React.SetStateAction<GenerateResult[]>>
): React.Dispatch<React.SetStateAction<GenerateResult[]>> {
  return (updater) => {
    setResults((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      if (next !== prev) {
        // diff 式释放：仅释放 prev 中已不在 next 的项。
        //  - 追加场景（next = [...prev, result]）：prev 的项都还在 next，不释放，避免误删旧 blob URL 导致裂图
        //  - 替换场景（历史回填/清空）：prev 的项都不在 next，全部释放
        const nextSet = new Set(next);
        revoke(prev.filter((r) => !nextSet.has(r)));
      }
      return next;
    });
  };
}

interface PollResult {
  imageUrl: string;
  b64: string;
  mime: string;
  /** 中转站请求 ID（取图响应头；用于事后对账「日志详情」里的费用） */
  requestId?: string;
}

/**
 * 轮询任务直到完成 / 失败 / 超时 / 取消
 * - 使用指数退避：1s → 2s → 4s → 8s → 10s（上限）
 * - onProgress(0~1, 已等待秒数) 实时反馈 UI
 * - 支持 AbortSignal 立即中断
 */
async function pollTaskResult(
  taskId: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  onProgress: (progress: number, elapsedSec: number) => void,
  /** 提交请求时拿到的中转站请求 ID：计费日志挂在提交那次调用上，不是轮询 */
  submitRequestId?: string
): Promise<PollResult> {
  const startTime = Date.now();
  let nextDelay = POLL_BASE_MS;
  let consecutiveFailures = 0;

  while (true) {
    const elapsed = Date.now() - startTime;
    if (elapsed >= POLL_TIMEOUT_MS) {
      throw new ApiError("TASK_TIMEOUT");
    }

    await backoffSleep(nextDelay, signal);

    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    onProgress(elapsed / POLL_TIMEOUT_MS, elapsedSec);

    // 轮询失败容忍：网络抖动 / serverless 冷启动导致的一次性 5xx
    // 不应判死上游仍在正常执行的任务，重试直到连续 MAX_POLL_FAILURES 次
    let taskData: {
      status: string;
      image_url?: string;
      mime?: string;
      fail_reason?: string;
    };
    try {
      const taskResponse = await fetch(`/api/task/${taskId}`, {
        headers,
        signal,
      });
      if (!taskResponse.ok) {
        throw await toApiError(taskResponse, "TASK_POLL_FAILED");
      }
      taskData = await taskResponse.json();
      consecutiveFailures = 0;
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof ApiError && err.code === "TASK_FAILED") throw err;
      consecutiveFailures++;
      if (consecutiveFailures >= MAX_POLL_FAILURES) {
        throw err instanceof ApiError
          ? err
          : new ApiError("TASK_POLL_FAILED", err instanceof Error ? err.message : undefined);
      }
      nextDelay = Math.min(nextDelay * 2, POLL_MAX_MS);
      continue;
    }

    if (taskData.status === "SUCCESS") {
      if (!taskData.image_url) {
        throw new ApiError("TASK_NO_IMAGE_URL");
      }
      const imgRes = await fetch(taskData.image_url, { headers, signal });
      if (!imgRes.ok) {
        throw await toApiError(imgRes, "TASK_DOWNLOAD_FAILED");
      }
      const mime =
        imgRes.headers.get("content-type") || taskData.mime || "image/png";
      const blob = await imgRes.blob();
      const imageUrl = URL.createObjectURL(blob);
      const arrayBuf = await blob.arrayBuffer();
      const b64 = arrayBufferToBase64(arrayBuf);
      return { imageUrl, b64, mime, requestId: submitRequestId };
    }
    if (taskData.status === "FAILURE" || taskData.status === "FAILED") {
      throw new ApiError("TASK_FAILED", taskData.fail_reason);
    }

    // 仍在进行中 → 退避：下次间隔翻倍，封顶 10s
    nextDelay = Math.min(nextDelay * 2, POLL_MAX_MS);
  }
}

/**
 * ArrayBuffer → base64 字符串（用于 IndexedDB 持久化）
 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  return btoa(binary);
}

/**
 * base64 → Blob（仅用于同步接口的返回数据）
 */
async function base64ToBlob(b64: string, mime: string): Promise<Blob> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/** Blob → 纯 base64（香蕉原生端点要 inlineData.data，不能带 data: 前缀） */
async function blobToBase64(blob: Blob): Promise<string> {
  return arrayBufferToBase64(await blob.arrayBuffer());
}
