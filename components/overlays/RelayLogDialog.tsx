"use client";

import * as React from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { CopyButton } from "@/components/controls/CopyButton";
import { Modal } from "@/components/overlays/Modal";
import { Button } from "@/components/ui/button";
import { fetchRelayLog, type RelayTarget } from "@/lib/client/relay";
import type { ClientResult } from "@/lib/client/state";
import { Z_LAYERS } from "@/lib/client/z";
import { getErrorMessage } from "@/lib/core/errors";
import type { ErrorCode } from "@/lib/core/errors";
import { formatRelayCost, parseOther } from "@/lib/core/relay";
import type { RelayCurrency, RelayLogRecord, RelayLogResult } from "@/lib/core/relay";

export type RelayLogDialogProps = {
  result: ClientResult;
  target: RelayTarget | null;
  onClose: () => void;
};

type LogState =
  | { phase: "loading" }
  | { phase: "error"; code: ErrorCode; message: string }
  | { phase: "ready"; data: RelayLogResult };

const TOKEN_GUIDANCE =
  "日志接口要的是中转站「系统访问令牌」（控制台 → 安全与访问 → 访问令牌），不是生图用的 sk- Key；填到「设置 → 这个节点 → 系统访问令牌」后回来点右上角刷新。";
const LATEST_WARNING = "没按请求 ID 精确匹配上，下面是时间窗内最近一条日志，可能不是这一次的调用。";
const APPROXIMATE_NOTE = "没读到中转站的 /api/status，金额按默认换算口径估算（显示为 ≈），仅供参考。";

const OTHER_LABELS: Record<string, string> = {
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

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

function formatOtherValue(key: string, value: unknown, currency: RelayCurrency): string {
  if (typeof value === "object" && value !== null) return JSON.stringify(value) ?? String(value);
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return String(value);
  if (/_?price$/i.test(key)) {
    const text = Number.isInteger(num) ? String(num) : num.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
    return currency.symbol + text;
  }
  if (/_?ratio$/i.test(key)) return num.toFixed(4) + "x";
  return String(value);
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-border/60 py-1.5 last:border-b-0">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center justify-end gap-1 text-right">{children}</dd>
    </div>
  );
}

function RequestIdLine({ requestId }: { requestId: string }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
      <span className="text-muted-foreground">本次请求 ID（响应头 X-Oneapi-Request-Id）</span>
      <span className="break-all font-mono text-foreground">{requestId || "—"}</span>
      <CopyButton text={requestId} label="复制请求 ID" copiedLabel="已复制" />
    </div>
  );
}

function LogDetails({
  log,
  currency,
  size,
}: {
  log: RelayLogRecord;
  currency: RelayCurrency;
  size: string;
}) {
  const otherEntries = Object.entries(parseOther(log.other));
  const time =
    log.createdAtSec > 0 ? new Date(log.createdAtSec * 1000).toLocaleString("zh-CN", { hour12: false }) : "—";

  return (
    <div className="space-y-4">
      <dl className="text-sm">
        <Field label="请求 ID">
          <span className="break-all">{log.requestId || "—"}</span>
          <CopyButton text={log.requestId} label="复制请求 ID" copiedLabel="已复制" />
        </Field>
        <Field label="上游请求 ID">
          <span className="break-all">{log.upstreamRequestId || "—"}</span>
          <CopyButton text={log.upstreamRequestId} label="复制上游请求 ID" copiedLabel="已复制" />
        </Field>
        <Field label="令牌">{log.tokenName || "—"}</Field>
        <Field label="分组">{log.group || "—"}</Field>
        <Field label="响应时间">{log.useTimeSec ? log.useTimeSec.toFixed(2) + "s" : "—"}</Field>
        <Field label="总费用">
          <span className="tabular-nums">
            {formatRelayCost(log.quota, currency) + " · 额度 " + log.quota.toLocaleString()}
          </span>
        </Field>
        <Field label="模型">{log.modelName || "—"}</Field>
        <Field label="时间">{time}</Field>
        {log.channel ? <Field label="渠道">{log.channel}</Field> : null}
      </dl>

      <section>
        <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">Token 明细</h3>
        <dl className="grid grid-cols-2 gap-x-5 text-sm">
          <Field label="输入"><span className="tabular-nums">{log.promptTokens.toLocaleString()}</span></Field>
          <Field label="输出"><span className="tabular-nums">{log.completionTokens.toLocaleString()}</span></Field>
          <Field label="图像"><span className="tabular-nums">{log.imageTokens.toLocaleString()}</span></Field>
          <Field label="缓存"><span className="tabular-nums">{log.cacheTokens.toLocaleString()}</span></Field>
        </dl>
      </section>

      {otherEntries.length > 0 ? (
        <section>
          <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">其它明细</h3>
          <dl className="text-sm">
            {otherEntries.map(([key, value]) => (
              <Field key={key} label={OTHER_LABELS[key] ?? key}>
                <span className="break-all">{formatOtherValue(key, value, currency)}</span>
              </Field>
            ))}
          </dl>
        </section>
      ) : null}

      <section>
        <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">内容</h3>
        <p className="whitespace-pre-wrap break-words text-sm">{log.content || "画幅 " + size}</p>
      </section>
    </div>
  );
}

export function RelayLogDialog({ result, target, onClose }: RelayLogDialogProps): React.ReactElement | null {
  const requestId = result.requestId ?? "";
  const sinceSec = result.startedAtSec ?? Math.floor(result.createdAt / 1000 - 600);
  const baseUrl = target?.baseUrl ?? "";
  const accessToken = target?.accessToken ?? "";
  const proxyUrl = target?.proxyUrl ?? "";
  const hasTarget = Boolean(baseUrl.trim() && accessToken.trim());
  const [state, setState] = React.useState<LogState>({ phase: "loading" });
  const [reloadTick, setReloadTick] = React.useState(0);
  const seqRef = React.useRef(0);

  React.useEffect(() => {
    const seq = ++seqRef.current;
    let active = true;

    if (!hasTarget) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState({ phase: "error", code: "LOG_MISSING_TOKEN", message: getErrorMessage("LOG_MISSING_TOKEN") });
      return () => {
        active = false;
        seqRef.current += 1;
      };
    }

    const controller = new AbortController();
    setState({ phase: "loading" });
    void fetchRelayLog({ baseUrl, accessToken, proxyUrl }, requestId ? [requestId] : [], sinceSec, {
      signal: controller.signal,
    })
      .then((res) => {
        if (!active || seq !== seqRef.current) return;
        if (res.ok) {
          setState({
            phase: "ready",
            data: { log: res.log, currency: res.currency, matchedBy: res.matchedBy, scanned: res.scanned },
          });
        } else {
          setState({ phase: "error", code: res.code, message: res.message });
        }
      })
      .catch((error: unknown) => {
        if (!active || seq !== seqRef.current || isAbortError(error)) return;
        setState({
          phase: "error",
          code: "LOG_UPSTREAM_FAILED",
          message: getErrorMessage("LOG_UPSTREAM_FAILED"),
        });
      });

    return () => {
      active = false;
      seqRef.current += 1;
      controller.abort();
    };
  }, [result.id, requestId, sinceSec, baseUrl, accessToken, proxyUrl, hasTarget, reloadTick]);

  function refresh() {
    setState({ phase: "loading" });
    setReloadTick((tick) => tick + 1);
  }

  if (typeof document === "undefined") return null;

  const missingToken = state.phase === "error" && state.code === "LOG_MISSING_TOKEN";

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="日志详情"
      ariaLabel="中转站日志详情"
      placement="center"
      zIndex={Z_LAYERS.nestedDialog}
    >
      <div className="min-w-0 space-y-3">
        <div className="flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="重新查询"
            title="重新查询"
            onClick={refresh}
          >
            <RefreshCw className="size-4" aria-hidden="true" />
          </Button>
        </div>

        {state.phase === "loading" ? (
          <div role="status" className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            <span>正在查中转站日志…</span>
          </div>
        ) : null}

        {state.phase === "error" ? (
          <div className="space-y-3">
            {missingToken ? (
              <p className="rounded-lg border border-border bg-muted/40 p-3 text-sm leading-6">
                {TOKEN_GUIDANCE}
              </p>
            ) : null}
            <p role="alert" className="text-sm text-destructive">
              {state.message}
            </p>
            <RequestIdLine requestId={requestId} />
          </div>
        ) : null}

        {state.phase === "ready" ? (
          <>
            {state.data.currency.approximate === true ? (
              <p className="rounded-lg border border-border bg-muted/40 p-2.5 text-xs text-muted-foreground">
                {APPROXIMATE_NOTE}
              </p>
            ) : null}
            {state.data.log ? (
              <>
                {state.data.matchedBy === "latest" ? (
                  <p
                    role="note"
                    className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300"
                  >
                    {LATEST_WARNING}
                  </p>
                ) : null}
                <LogDetails log={state.data.log} currency={state.data.currency} size={result.size} />
              </>
            ) : (
              <div className="space-y-2">
                <p className="text-sm">
                  {"这次调用还没出现在日志里（最近 " + state.data.scanned + " 条里没找到）。"}
                </p>
                <p className="text-sm text-muted-foreground">
                  中转站的日志是异步落库的，通常几秒内写入；稍等一会儿点右上角刷新即可。
                </p>
                <RequestIdLine requestId={requestId} />
              </div>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
