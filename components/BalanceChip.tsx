"use client";

/**
 * BalanceChip - 顶栏常驻的中转站余额
 *
 * 只有「系统访问令牌」能读它（/api/user/self），没有令牌的节点直接不渲染，
 * 所以对不填令牌的用户来说顶栏和以前一模一样。
 *
 * 什么时候刷新：
 *  - 挂载 / 切换节点（baseUrl·令牌变了就重查）
 *  - 点一下手动刷新
 *  - 生图完成（app/page.tsx 派发 `image-gen-balance-refresh` 事件）
 * 不做定时轮询：中转站是第三方，且这个数字只在「花完钱」时才有变化的意义，
 * 定时打它属于没事找事。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useApiConfig } from "@/lib/api-config-context";
import { fetchRelayBalance, type RelayBalance } from "@/lib/relay-balance";
import type { RelayCurrency } from "@/lib/relay-log";

/** 余额展示：固定两位小数（≥0.01），太小才放四位 —— 避免每次刷新位数跳来跳去 */
function formatBalance(quota: number, currency: RelayCurrency): string {
  if (!currency.displayInCurrency) return `${quota} 额度`;
  const amount = (quota / currency.quotaPerUnit) * currency.usdExchangeRate;
  // 换算口径没读到（/api/status 失败）时是近似值，加 ≈ 别让人对账
  const prefix = currency.approximate ? "≈" : "";
  return `${prefix}${currency.symbol}${amount.toFixed(amount >= 0.01 ? 2 : 4)}`;
}

interface Loaded {
  /** 这组数据是哪个节点查来的：切节点后旧数字不能再挂在顶栏上 */
  baseUrl: string;
  balance: RelayBalance | null;
  currency: RelayCurrency;
  at: number;
}

export function BalanceChip() {
  const { activeProfile } = useApiConfig();
  const baseUrl = activeProfile?.baseUrl.trim() ?? "";
  const accessToken = activeProfile?.accessToken?.trim() ?? "";
  const proxyUrl = activeProfile?.proxyUrl.trim() ?? "";
  const enabled = !!baseUrl && !!accessToken;

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState(false);
  // 只认最后一次请求的结果：切节点/连点刷新时，早发出的响应不能覆盖新的
  const seqRef = useRef(0);

  // announce：用户主动点刷新时把失败原因说出口（title 在触屏点不出来）；
  // 挂载/切节点/生图后的自动查询保持安静，免得每次进页面都弹一条
  const load = useCallback(
    async (announce = false) => {
      if (!enabled) return;
      const seq = ++seqRef.current;
      setLoading(true);
      const res = await fetchRelayBalance({ baseUrl, accessToken, proxyUrl });
      if (seq !== seqRef.current) return;
      setLoading(false);
      if (res.ok) {
        setError("");
        setLoaded({ baseUrl, balance: res.balance, currency: res.currency, at: Date.now() });
      } else {
        setError(res.message);
        if (announce) toast.error("读取中转站余额失败", { description: res.message });
      }
    },
    [enabled, baseUrl, accessToken, proxyUrl]
  );

  useEffect(() => {
    // 未填令牌：组件本来就不渲染，不用在这里重置状态
    if (!enabled) return;
    // load() 会同步置 loading（顶栏先变灰再出数，避免显示上一个节点的旧数字）；
    // 这是刻意的首屏提示，不是级联渲染来源
    /* eslint-disable-next-line react-hooks/set-state-in-effect */
    void load();
  }, [enabled, load]);

  // 生图完成后的静默刷新（不 loading，避免顶栏闪）
  useEffect(() => {
    if (!enabled) return;
    const onRefresh = () => {
      const seq = ++seqRef.current;
      void fetchRelayBalance({ baseUrl, accessToken, proxyUrl }).then((res) => {
        if (seq !== seqRef.current || !res.ok) return;
        setError("");
        setLoaded({ baseUrl, balance: res.balance, currency: res.currency, at: Date.now() });
      });
    };
    window.addEventListener("image-gen-balance-refresh", onRefresh);
    return () => window.removeEventListener("image-gen-balance-refresh", onRefresh);
  }, [enabled, baseUrl, accessToken, proxyUrl]);

  if (!enabled) return null;

  // 切节点后旧数字立刻失效：只认当前 baseUrl 查回来的那组
  const shown = loaded && loaded.baseUrl === baseUrl ? loaded : null;
  const balance = shown?.balance ?? null;
  const currency = shown?.currency ?? null;
  const text = balance && currency ? formatBalance(balance.quota, currency) : "—";
  const title = [
    error || (balance ? "中转站余额（可用）" : "中转站没返回额度字段：令牌可能只有日志权限"),
    balance && currency ? `已用 ${formatBalance(balance.usedQuota, currency)}` : "",
    balance ? `请求 ${balance.requestCount} 次` : "",
    balance?.group ? `分组 ${balance.group}` : "",
    shown ? `更新于 ${new Date(shown.at).toLocaleTimeString("zh-CN", { hour12: false })}` : "",
    "点击刷新",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <button
      type="button"
      onClick={() => void load(true)}
      title={title}
      aria-label="中转站余额，点击刷新"
      className="inst-label inst-mono inline-flex items-center gap-1.5 px-1.5 tabular-nums text-muted-foreground transition-base hover:text-foreground sm:px-2"
    >
      {/* 窄屏只留数字：手机上顶栏已经很挤（历史/节点/主题/设置都在），金额本身够自解释 */}
      <span className="hidden tracking-[0.14em] sm:inline">余额</span>
      <span className={loading ? "opacity-40" : error ? "text-destructive" : "text-foreground"}>
        {error ? "—" : text}
      </span>
    </button>
  );
}
