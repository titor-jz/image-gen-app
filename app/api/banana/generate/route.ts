import { NextRequest, NextResponse } from "next/server";
import { httpJsonPost } from "@/lib/http-client";
import { errorResponse, type ErrorCode } from "@/lib/error-messages";
import { resolveUpstream } from "@/lib/upstream-config";
import { MAX_PROMPT_CHARS } from "@/lib/prompt-rules";
import {
  bananaNativeUrl,
  buildBananaPayload,
  parseBananaResponse,
  upstreamErrorDetail,
  type BananaImageSize,
  type BananaReference,
} from "@/lib/banana/native";
import { sniffImageMime } from "@/lib/image-mime";

/** 原生通道出图慢（4K 透明实测 50s），但要留在 CF 边缘 ~100s 的上限内 */
// 局部重绘（原图 + 蒙版 + 细节提示词）实测会超过 90s：开发日志里两次 90s/91s
// 的请求都是这里的超时掐断，客户端只看到「失败」。原生通道是同步的，本地/自托管
// 放宽到 180s；Workers 由 CF 边缘截断，Vercel 受 maxDuration 约束（见 http-client 注释）。
const TIMEOUT_MS = Number(process.env.BANANA_TIMEOUT_MS) || 180_000;
const HEARTBEAT_MS = 10_000;
/** 参考图上限：再多提示词里的「图N」也没法稳定点名，且拖慢上传 */
const MAX_REFERENCES = 8;
const SIZES: BananaImageSize[] = ["1K", "2K", "4K", "8K"];

interface BananaRequest {
  model?: string;
  prompt?: string;
  /**
   * 用户原文长度（不含客户端注入的图例/品牌前缀）。
   * 长度限制只针对原文；缺省时退回校验整段 prompt（兼容旧客户端）。
   */
  promptLength?: number;
  size?: string;
  quality?: string;
  transparent?: boolean;
  /** svg = 上游原生 SVG_LAYERING（实测返回 svg + png 两个 part） */
  task?: string;
  images?: unknown;
  /** 原生蒙版：{ mime, b64 } 或 data URL；白色 = 允许修改 */
  mask?: unknown;
}

function jsonError(code: ErrorCode, detail?: string): NextResponse {
  const { body, status } = errorResponse(code, detail);
  // 全站契约：错误体是 { error: ErrorPayload }。直接回裸 payload 会让
  // parseErrorResponse 读不到 json.error，客户端统一显示「未知错误」。
  return NextResponse.json({ error: body }, { status });
}

/** 兼容 data URL 与 { mime, b64 } 两种参考图形态；非法项直接跳过 */
function parseReferences(input: unknown): BananaReference[] {
  if (!Array.isArray(input)) return [];
  const refs: BananaReference[] = [];

  for (const item of input.slice(0, MAX_REFERENCES)) {
    if (typeof item === "string") {
      const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(item);
      if (!match) continue;
      refs.push({ mime: match[1], b64: match[2].replace(/\s+/g, "") });
      continue;
    }

    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const b64 = typeof record.b64 === "string" ? record.b64.replace(/\s+/g, "") : "";
      if (!b64) continue;
      const mime =
        typeof record.mime === "string" && record.mime
          ? record.mime
          : sniffImageMime(b64);
      refs.push({ mime, b64 });
    }
  }

  return refs;
}

function statusToCode(status: number): ErrorCode {
  if (status === 401) return "AUTH_INVALID_KEY";
  if (status === 403) return "AUTH_FORBIDDEN";
  return "GEN_UPSTREAM_FAILED";
}

function headerOf(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

export async function POST(request: NextRequest) {
  const upstream = resolveUpstream(request);
  if (!upstream.ok) return jsonError(upstream.errorCode, upstream.reason);

  let raw: BananaRequest;
  try {
    raw = (await request.json()) as BananaRequest;
  } catch {
    return jsonError("REQ_BAD_FORMAT");
  }

  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (!model) return jsonError("REQ_BAD_FORMAT", "缺少 model");
  if (!prompt) return jsonError("REQ_MISSING_PROMPT");
  // 客户端会在原文前拼图例/品牌规范、蒙版模式还会加前缀；配额只算用户原文
  const promptLength =
    typeof raw.promptLength === "number" && Number.isFinite(raw.promptLength)
      ? Math.max(0, Math.floor(raw.promptLength))
      : prompt.length;
  if (promptLength > MAX_PROMPT_CHARS) return jsonError("REQ_PROMPT_TOO_LONG");

  // 客户端传数字/对象时不要让它 500：非字符串按缺省 1K 处理
  const quality = (typeof raw.quality === "string" ? raw.quality : "1k").toLowerCase();
  const imageSize = SIZES.includes(quality.toUpperCase() as BananaImageSize)
    ? (quality.toUpperCase() as BananaImageSize)
    : "1K";
  const transparent = raw.transparent === true;
  const task = raw.task === "svg" ? ("SVG_LAYERING" as const) : undefined;
  if (Array.isArray(raw.images) && raw.images.length > MAX_REFERENCES) {
    // 不静默截断：图例按全部编号生成，截断会让「图9」指向不存在的图
    return jsonError("REQ_BAD_FORMAT", `参考图最多 ${MAX_REFERENCES} 张`);
  }
  const references = parseReferences(raw.images);
  const mask = parseReferences([raw.mask])[0];
  if (raw.mask && !mask) return jsonError("REQ_BAD_FORMAT", "蒙版格式不合法");
  const aspectRatio = typeof raw.size === "string" ? raw.size : "auto";

  const url = bananaNativeUrl(upstream.baseURL, model);
  const payload = buildBananaPayload({
    // 原生蒙版语义由服务端统一说明：模型对「白色可改、黑色保留」有明确先验，
    // 但不同中转对提示词敏感度不一，统一前缀比只靠客户端措辞稳。
    prompt: mask
      ? `只修改蒙版白色区域覆盖的部分；蒙版黑色区域必须与原图完全一致。${prompt}`
      : prompt,
    aspectRatio,
    imageSize,
    // SVG 图层与透明背景是两条原生支线，实测不组合下发（组合时上游只回位图）
    transparent: task ? false : transparent,
    references,
    mask,
    task,
  });
  const headers = {
    Authorization: `Bearer ${upstream.apiKey}`,
    "x-goog-api-key": upstream.apiKey,
  };
  const proxyUrl = upstream.proxyUrl || undefined;

  // 与 /api/generate 的同步兜底一致：原生出图动辄 30~60s，挂死连接会被手机网络掐断，
  // 用 ndjson 心跳保活，最后一行 result/error 才是载荷。
  let abortUpstream: (() => void) | null = null;
  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const startedAtMs = Date.now();
      const requestIdRef: { value?: string } = {};
      let closed = false;
      const send = (obj: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(JSON.stringify(obj) + "\n"));
        } catch {
          closed = true;
        }
      };
      const upstreamAbort = new AbortController();
      let heartbeat: ReturnType<typeof setInterval> | null = setInterval(
        () => send({ type: "heartbeat" }),
        HEARTBEAT_MS
      );
      const stopHeartbeat = () => {
        if (heartbeat !== null) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
      };
      const finish = () => {
        // 先停心跳：客户端取消时 closed 已为 true，若先判断 closed 再返回，
        // interval 会一直挂着（每次都留一个定时器泄漏）
        stopHeartbeat();
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // 流已被取消：无需收尾
        }
      };
      abortUpstream = () => {
        upstreamAbort.abort();
        stopHeartbeat();
      };
      // 客户端断开（取消任务 / 关页）时中止上游，别让它继续跑满超时计费
      const onClientAbort = () => {
        upstreamAbort.abort();
        finish();
      };
      if (request.signal.aborted) onClientAbort();
      else request.signal.addEventListener("abort", onClientAbort, { once: true });
      const fail = (status: number, code: ErrorCode, detail: string) => {
        // 排障用：中转的错误体/请求 id 只在这里出现，客户端 toast 会被截断
        console.error("[banana/generate] failed", {
          status,
          requestId: requestIdRef.value,
          detail: detail.slice(0, 300),
          elapsedMs: Date.now() - startedAtMs,
        });
        const { body } = errorResponse(code, detail);
        send({ type: "error", status, error: body });
        finish();
      };

      try {
        const res = await httpJsonPost(
          url,
          payload,
          headers,
          proxyUrl,
          TIMEOUT_MS,
          upstreamAbort.signal
        );
        const requestId = headerOf(res.headers, "x-oneapi-request-id");
        requestIdRef.value = requestId;

        if (res.status >= 400) {
          fail(res.status, statusToCode(res.status), upstreamErrorDetail(res.status, res.body));
          return;
        }

        let json: unknown;
        try {
          json = JSON.parse(res.body);
        } catch {
          fail(502, "GEN_UPSTREAM_BAD_RESPONSE", res.body.slice(0, 200));
          return;
        }

        const images = parseBananaResponse(json);
        if (images.length === 0) {
          fail(502, "GEN_UPSTREAM_BAD_RESPONSE", "上游返回成功但没有图片（promptFeedback 可能拦截了这次请求）");
          return;
        }

        // 客户端按 b64_json 消费（与 /api/generate 的结果形状一致）
        const payloadImages = images.map((img) => ({ b64_json: img.b64, mime: img.mime }));
        send({ type: "result", images: payloadImages, request_id: requestId });
        finish();
      } catch (err) {
        if (upstreamAbort.signal.aborted) {
          // 客户端取消 / 断开：不算上游失败
          finish();
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const timedOut = /timeout|timed out|aborted/i.test(message);
        fail(
          504,
          "GEN_UPSTREAM_NETWORK",
          timedOut
            ? `上游超过 ${Math.round(TIMEOUT_MS / 1000)}s 未返回，请重试或调大 BANANA_TIMEOUT_MS`
            : message
        );
        finish();
      } finally {
        request.signal.removeEventListener("abort", onClientAbort);
      }
    },
    cancel() {
      abortUpstream?.();
    },
  });

  return new NextResponse(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
