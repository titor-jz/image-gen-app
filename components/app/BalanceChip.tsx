"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { fetchRelayBalance } from "@/lib/client/relay";
import type { ApiProfile } from "@/lib/client/storage";
import type { RelayBalance, RelayCurrency } from "@/lib/core/relay";

export const BALANCE_REFRESH_EVENT = "image-gen-balance-refresh";

export type BalanceChipProps = {
  profile: Pick<ApiProfile, "baseUrl" | "accessToken" | "proxyUrl"> | null;
  className?: string;
};

type BalanceState =
  | { phase: "loading"; key: string }
  | { phase: "ready"; key: string; balance: RelayBalance | null; currency: RelayCurrency; at: number }
  | { phase: "error"; key: string; message: string };

export function formatBalance(quota: number, currency: RelayCurrency): string {
  if (!currency.displayInCurrency) return quota + " 额度";
  const amount = (quota / currency.quotaPerUnit) * currency.usdExchangeRate;
  const prefix = currency.approximate ? "≈" : "";
  return prefix + currency.symbol + amount.toFixed(amount >= 0.01 ? 2 : 4);
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

export function BalanceChip({ profile, className }: BalanceChipProps) {
  const baseUrl = profile?.baseUrl.trim() ?? "";
  const accessToken = profile?.accessToken?.trim() ?? "";
  const proxyUrl = profile?.proxyUrl?.trim() ?? "";
  const enabled = Boolean(baseUrl && accessToken);
  const key = JSON.stringify([baseUrl, accessToken, proxyUrl]);
  const [state, setState] = useState<BalanceState | null>(null);
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(
    (announce = false, silent = false) => {
      if (!enabled) return;
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      const seq = ++seqRef.current;
      if (!silent) setState({ phase: "loading", key });

      void fetchRelayBalance({ baseUrl, accessToken, proxyUrl }, { signal: controller.signal })
        .then((res) => {
          if (seq !== seqRef.current) return;
          if (res.ok) {
            setState({ phase: "ready", key, balance: res.balance, currency: res.currency, at: Date.now() });
          } else {
            setState({ phase: "error", key, message: res.message });
            if (announce) toast.error("读取中转站余额失败", { description: res.message });
          }
        })
        .catch((error: unknown) => {
          if (seq !== seqRef.current || isAbortError(error)) return;
          const message = "读取中转站余额失败";
          setState({ phase: "error", key, message });
          if (announce) toast.error("读取中转站余额失败", { description: message });
        });
    },
    [enabled, baseUrl, accessToken, proxyUrl, key],
  );

  useEffect(() => {
    if (!enabled) {
      seqRef.current += 1;
      controllerRef.current?.abort();
      controllerRef.current = null;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState(null);
      return;
    }
    const onRefresh = () => load(false, true);
    window.addEventListener(BALANCE_REFRESH_EVENT, onRefresh);
    load();
    return () => {
      window.removeEventListener(BALANCE_REFRESH_EVENT, onRefresh);
      seqRef.current += 1;
      controllerRef.current?.abort();
    };
  }, [enabled, load]);

  if (!enabled) return null;

  const current = state?.key === key ? state : null;
  const loading = current === null || current.phase === "loading";
  const balance = current?.phase === "ready" ? current.balance : null;
  const currency = current?.phase === "ready" ? current.currency : null;
  const text = loading
    ? "加载中…"
    : current?.phase === "error"
      ? "—"
      : balance && currency
        ? formatBalance(balance.quota, currency)
        : "—";

  const titleParts: string[] = [
    current?.phase === "error"
      ? current.message
      : current?.phase === "ready" && !current.balance
        ? "中转站没返回额度字段：令牌可能只有日志权限"
        : "中转站余额（可用）",
  ];
  if (current?.phase === "ready" && current.balance && current.currency) {
    titleParts.push("已用 " + formatBalance(current.balance.usedQuota, current.currency));
    titleParts.push("请求 " + current.balance.requestCount + " 次");
    if (current.balance.group) titleParts.push("分组 " + current.balance.group);
    titleParts.push("更新于 " + new Date(current.at).toLocaleTimeString("zh-CN", { hour12: false }));
  }
  titleParts.push("点击刷新");

  return (
    <button
      type="button"
      onClick={() => load(true)}
      title={titleParts.join(" · ")}
      aria-label="中转站余额，点击刷新"
      className={
        "inst-label inst-mono inline-flex items-center gap-1.5 px-1.5 tabular-nums text-muted-foreground transition-base hover:text-foreground sm:px-2" +
        (className ? " " + className : "")
      }
    >
      <span className="hidden sm:inline">余额</span>
      <span className={loading ? "opacity-40" : current?.phase === "error" ? "text-destructive" : "text-foreground"}>
        {text}
      </span>
    </button>
  );
}
