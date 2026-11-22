"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, Loader2, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useApiConfig } from "@/lib/api-config-context";
import { getErrorMessage } from "@/lib/error-messages";
import type { GenerateResult } from "@/lib/types";
import {
  fetchRelayLog,
  formatRelayCost,
  type RelayCurrency,
  type RelayLogResult,
} from "@/lib/relay-log";

/**
 * 中转站「日志详情」弹窗
 *
 * 生图本身只返回图片；费用、令牌、分组、上游请求 ID、token 明细都在中转站的使用日志里。
 * 这里按结果的 requestId（X-Oneapi-Request-Id）去查那一条，还原成控制台「日志详情」的样子。
 *
 * 注意：
 *  - portal 到 document.body 会脱离 .ui-instrument 作用域，取不到 --inst-* 变量，颜色写死；
 *  - 日志异步落库，刚生成完常见「查不到」——要如实说明是「最近一条」而不是硬说是这一次的。
 */
export function RelayLogDialog({
  result,
  onClose,
}: {
  result: GenerateResult;
  onClose: () => void;
}) {
  const { profiles, activeProfile } = useApiConfig();
  const [state, setState] = useState<
    { status: "loading" } | { status: "error"; code: string; message: string } | { status: "ready"; data: RelayLogResult }
  >({ status: "loading" });

  // 按这张图真正用过的节点去查：模型优先路由会把请求派到别的节点
  // （见 app/page.tsx 的 routedNode），读 activeProfile 可能查错站，
  // 结果就是拿到另一个账号的账。老记录没有 nodeId，才退回当前节点。
  const node = (result.nodeId ? profiles.find((p) => p.id === result.nodeId) : null) ?? activeProfile;

  const baseUrl = node?.baseUrl ?? "";
  const accessToken = (node?.accessToken ?? "").trim();
  const proxyUrl = node?.proxyUrl ?? "";

  const load = useCallback(async () => {
    if (!accessToken) {
      setState({
        status: "error",
        code: "LOG_MISSING_TOKEN",
        message: getErrorMessage("LOG_MISSING_TOKEN"),
      });
      return;
    }
    setState({ status: "loading" });
    const sinceSec = result.startedAtSec ?? Math.floor(result.createdAt / 1000) - 600;
    const res = await fetchRelayLog({
      baseUrl,
      accessToken,
      proxyUrl,
      requestIds: [result.requestId ?? ""],
      sinceSec,
    });
    if (res.ok) {
      setState({
        status: "ready",
        data: { log: res.log, currency: res.currency, matchedBy: res.matchedBy, scanned: res.scanned },
      });
    } else {
      setState({ status: "error", code: res.code, message: res.message });
    }
  }, [accessToken, baseUrl, proxyUrl, result.createdAt, result.requestId, result.startedAtSec]);

  useEffect(() => {
    // 打开即查（「重新查询」也走同一条 load）：数据来自中转站，弹窗只是呈现者，
    // 这里切到「查询中」是这次外部同步的一部分，不是派生 state
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // 打开期间锁住背后的滚动：弹窗本身在 portal 里，滚动穿透会很难受
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // SSR 阶段没有 document：直接不渲染（ImageViewer 同样处理）。
  // 正常路径里弹窗只在点击后出现，这个守卫是为「首屏就带弹窗」的场景兜底
  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center bg-[#05070c]/80 p-3 backdrop-blur-[1px] sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="中转站日志详情"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-[6px] border border-white/12 bg-[#0b0f16] text-white/85 shadow-2xl">
        {/* 标题栏 */}
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-white">日志详情</div>
            <div className="truncate text-[11px] text-white/45">
              {result.nodeName ? `${result.nodeName} · ` : ""}
              {result.model}
            </div>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-white/60 hover:bg-white/10 hover:text-white"
              onClick={() => void load()}
              aria-label="重新查询"
              title="重新查询"
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-white/60 hover:bg-white/10 hover:text-white"
              onClick={onClose}
              aria-label="关闭"
              autoFocus
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
          {state.status === "loading" && (
            <div className="flex items-center gap-2 py-6 text-[13px] text-white/55">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在查中转站日志…
            </div>
          )}

          {state.status === "error" && (
            <div className="space-y-2 py-2">
              <p className="text-[13px] text-amber-300/90">{state.message}</p>
              <p className="text-[11px] leading-5 text-white/45">
                日志接口要的是中转站「系统访问令牌」（控制台 → 安全与访问 → 访问令牌），不是生图用的 sk- Key；
                填到「设置 → 这个节点 → 系统访问令牌」后回来点右上角刷新。
              </p>
              {result.requestId && <RequestIdRow requestId={result.requestId} />}
            </div>
          )}

          {state.status === "ready" && (
            <ReadyBody
              data={state.data}
              fallbackRequestId={result.requestId}
              size={result.size}
            />
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

function ReadyBody({
  data,
  fallbackRequestId,
  size,
}: {
  data: RelayLogResult;
  fallbackRequestId?: string;
  size: string;
}) {
  const { log, currency, matchedBy, scanned } = data;

  if (!log) {
    return (
      <div className="space-y-2 py-2">
        <p className="text-[13px] text-white/70">
          这次调用还没出现在日志里（最近 {scanned} 条里没找到）。
        </p>
        <p className="text-[11px] leading-5 text-white/45">
          中转站的日志是异步落库的，通常几秒内写入；稍等一会儿点右上角刷新即可。
        </p>
        {fallbackRequestId && <RequestIdRow requestId={fallbackRequestId} />}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {matchedBy === "latest" && (
        <p className="rounded border border-amber-400/25 bg-amber-400/10 px-2 py-1.5 text-[11px] leading-5 text-amber-200/90">
          没按请求 ID 精确匹配上，下面是时间窗内最近一条日志，可能不是这一次的调用。
        </p>
      )}

      <div className="grid grid-cols-[auto_1fr] gap-x-9 gap-y-1.5 text-[12px]">
        <Field label="请求 ID">
          <CopyText text={log.requestId || "—"} />
        </Field>
        <Field label="上游请求 ID">
          <CopyText text={log.upstreamRequestId || "—"} />
        </Field>
        <Field label="令牌">{log.tokenName || "—"}</Field>
        <Field label="分组">{log.group || "—"}</Field>
        <Field label="响应时间">
          {log.useTimeSec ? `${log.useTimeSec.toFixed(1)}s` : "—"}
        </Field>
        <Field label="总费用">
          <span className="text-emerald-300/90">{formatRelayCost(log.quota, currency)}</span>
          <span className="ml-1.5 text-[11px] text-white/35">
            · 额度 {log.quota.toLocaleString()}
          </span>
        </Field>
        <Field label="模型">{log.modelName || "—"}</Field>
        <Field label="时间">{formatTime(log.createdAtSec)}</Field>
        {log.channel && <Field label="渠道">{log.channel}</Field>}
      </div>

      {currency.approximate && (
        <p className="text-[11px] leading-5 text-white/40">
          没读到中转站的 /api/status，金额按默认换算口径估算（显示为 ≈），仅供参考。
        </p>
      )}

      <Section title="Token 明细">
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] sm:grid-cols-4">
          <Token label="输入" value={log.promptTokens} />
          <Token label="输出" value={log.completionTokens} />
          <Token label="图像" value={log.imageTokens} />
          <Token label="缓存" value={log.cacheTokens} />
        </div>
      </Section>

      {Object.keys(log.other).length > 0 && (
        <Section title="其它明细">
          <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[12px]">
            {Object.entries(log.other).map(([key, value]) => (
              <Field key={key} label={otherLabel(key)}>
                {formatOther(key, value, currency)}
              </Field>
            ))}
          </div>
        </Section>
      )}

      <Section title="内容">
        <p className="font-mono text-[11px] leading-5 break-all text-white/60">
          {log.content || `画幅 ${size}`}
        </p>
      </Section>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <span className="whitespace-nowrap text-white/40">{label}</span>
      <span className="min-w-0 break-all text-white/80">{children}</span>
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-t border-white/8 pt-2.5">
      <div className="mb-1.5 text-[11px] tracking-wide text-white/35">{title}</div>
      {children}
    </div>
  );
}

function Token({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className="text-white/40">{label}</span>
      <span className="font-mono text-white/85">{value.toLocaleString()}</span>
    </div>
  );
}

/** 请求 ID 一行：可点复制（排错时要发给中转站客服） */
function RequestIdRow({ requestId }: { requestId: string }) {
  return (
    <div className="space-y-1">
      <div className="text-[11px] text-white/35">本次请求 ID（响应头 X-Oneapi-Request-Id）</div>
      <CopyText text={requestId} />
    </div>
  );
}

function CopyText({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="group inline-flex max-w-full items-center gap-1 text-left font-mono text-[11px] text-white/70 hover:text-white"
      onClick={async (e) => {
        e.stopPropagation();
        if (text === "—") return;
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        } catch {
          // 无 clipboard 权限：保持原样，用户可手动选中
        }
      }}
      title="点击复制"
    >
      <span className="break-all">{copied ? "已复制" : text}</span>
      <Copy className="h-3 w-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-60" />
    </button>
  );
}

/** 日志 created_at 是秒；缺失时不显示半截日期 */
function formatTime(sec: number): string {
  if (!sec) return "—";
  const d = new Date(sec * 1000);
  return d.toLocaleString("zh-CN", { hour12: false });
}

/** other 里的键名是 NewAPI 的原始字段，翻译成人话 */
function otherLabel(key: string): string {
  const map: Record<string, string> = {
    model_price: "模型价格",
    model_ratio: "模型倍率",
    group_ratio: "分组倍率",
    completion_ratio: "补全倍率",
    image_generation_call_price: "每次调用",
    image_input_price: "图片输入",
    image_ratio: "图片倍率",
    cache_ratio: "缓存倍率",
    cache_creation_ratio: "缓存写入倍率",
    admin_info: "管理信息",
    is_stream: "流式",
  };
  return map[key] ?? key;
}

/**
 * 计费字段的取值统一带上单位，与控制台的写法对齐：
 * `model_price: 0.1` → `¥0.1`、`group_ratio: 0.1` → `0.1000x`。
 * 其它字段原样输出（可能是字符串，也可能是 JSON 文本）。
 */
function formatOther(key: string, value: unknown, currency: RelayCurrency): string {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return String(value);
  if (/_?price$/i.test(key)) {
    // 价格字段已经是「元」这一档的数（控制台同样显示 ¥0.1），不再走额度换算
    return `${currency.symbol}${Number.isInteger(num) ? num : num.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  }
  if (/_ratio$/i.test(key)) return `${num.toFixed(4)}x`;
  return String(value);
}