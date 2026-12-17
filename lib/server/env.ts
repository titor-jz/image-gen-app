/** 环境变量袋（进程 env 或 Workers 的字符串绑定）。 */
export type Env = Record<string, string | undefined>;

export function envInt(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const text = raw.trim();
  if (text === "") return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/** Workers 检测只能用 navigator.userAgent —— workerd 不暴露 WorkerGlobalScope。 */
export function isWorkersRuntime(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.userAgent === "string" &&
    navigator.userAgent === "Cloudflare-Workers"
  );
}

function isVercelRuntime(env: Env): boolean {
  const value = env.VERCEL;
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

/** 平台硬超时上限（毫秒）：Vercel 50s / Workers 90s / 自托管无上限。 */
export function platformCapMs(env: Env, kind: "standard" | "banana" | "optimize"): number | null {
  void kind;
  if (isWorkersRuntime()) return 90_000;
  if (isVercelRuntime(env)) return 50_000;
  return null;
}

/**
 * 是否允许回环地址（127/8、::1、localhost）。
 * 本地开发默认开启（SSRF_ALLOW_LOOPBACK=0 可关）；自托管生产必须显式 =1；
 * Vercel 与 Workers 上永远关闭。
 */
export function allowedLoopback(env: Env): boolean {
  if (isWorkersRuntime()) return false;
  if (isVercelRuntime(env)) return false;
  const raw = (env.SSRF_ALLOW_LOOPBACK ?? "").trim().toLowerCase();
  if (env.NODE_ENV === "development") {
    return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
  }
  return raw === "1";
}
