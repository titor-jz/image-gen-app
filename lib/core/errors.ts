/**
 * Zero-based 错误契约：错误码、用户文案、错误对象、响应解析与脱敏。
 *
 * - 错误响应统一为 `{ error: { code, message, details?, status } }`。
 * - 用户可见的 details 压成单行并截到 300 字；日志只留脱敏摘要。
 * - 旧入口 `lib/error-messages.ts`、`lib/error-origin.ts`、`lib/prompt-fix-suggestions.ts`
 *   在消费方迁移完成前保留，本文件是它们的 zero-based 替代。
 */

export type ErrorCode =
  // 通用 / 认证
  | "AUTH_MISSING_KEY"
  | "AUTH_INVALID_KEY"
  | "AUTH_FORBIDDEN"
  | "UNKNOWN"
  // 请求
  | "REQ_BODY_TOO_LARGE"
  | "REQ_BAD_FORMAT"
  | "REQ_MISSING_PROMPT"
  | "REQ_PROMPT_TOO_LONG"
  | "REQ_INVALID_UPSTREAM_URL"
  // 上游 API
  | "GEN_UPSTREAM_NETWORK"
  | "GEN_UPSTREAM_BAD_RESPONSE"
  | "GEN_UPSTREAM_NO_TASK_ID"
  | "GEN_UPSTREAM_FAILED"
  // 提示词改写（/api/optimize）
  | "OPT_NO_CHAT_MODEL"
  | "OPT_UPSTREAM_FAILED"
  | "OPT_BAD_RESPONSE"
  // 轮询
  | "TASK_POLL_FAILED"
  | "TASK_NO_IMAGE_URL"
  | "TASK_DOWNLOAD_FAILED"
  | "TASK_TIMEOUT"
  | "TASK_FAILED"
  | "TASK_BAD_RESPONSE"
  // 中转站日志（/api/relay-log）
  | "LOG_MISSING_TOKEN"
  | "LOG_UPSTREAM_FAILED"
  | "LOG_BAD_RESPONSE"
  | "LOG_FORBIDDEN"
  // 中转站余额（/api/relay-balance）
  | "BALANCE_MISSING_TOKEN"
  | "BALANCE_UPSTREAM_FAILED"
  | "BALANCE_BAD_RESPONSE"
  | "BALANCE_FORBIDDEN"
  // 客户端业务
  | "CLIENT_CANCELLED"
  | "CLIENT_INFLIGHT"
  | "HISTORY_WRITE_FAILED"
  | "CLIENT_INTERRUPTED";

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
  details?: string;
  status: number;
}

export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  // 认证
  AUTH_MISSING_KEY: "请先在设置中配置 API Key",
  AUTH_INVALID_KEY: "API Key 无效或已过期，请前往设置检查",
  AUTH_FORBIDDEN: "API Key 没有访问权限或余额不足",
  UNKNOWN: "未知错误，请稍后重试",

  // 请求
  REQ_BODY_TOO_LARGE: "请求体过大，请减少参考图数量或使用更小的图片",
  REQ_BAD_FORMAT: "请求格式错误，请刷新页面重试",
  REQ_MISSING_PROMPT: "请输入提示词",
  REQ_PROMPT_TOO_LONG: "提示词过长，请精简后重试",
  REQ_INVALID_UPSTREAM_URL: "上游地址不合法（不允许内网/保留地址），请检查 API 节点配置",

  // 上游
  GEN_UPSTREAM_NETWORK: "无法连接到上游 API，请检查网络与代理设置",
  GEN_UPSTREAM_BAD_RESPONSE: "上游服务返回了无效响应，请稍后重试",
  GEN_UPSTREAM_NO_TASK_ID: "上游服务未返回任务 ID，请稍后重试",
  GEN_UPSTREAM_FAILED: "上游服务处理失败，请稍后重试",

  // 提示词改写
  OPT_NO_CHAT_MODEL: "该节点没有可用的对话模型，无法用 AI 改写提示词",
  OPT_UPSTREAM_FAILED: "AI 改写失败，请稍后重试",
  OPT_BAD_RESPONSE: "AI 返回的改写结果无法使用，请重试",

  // 轮询
  TASK_POLL_FAILED: "查询任务状态失败",
  TASK_NO_IMAGE_URL: "任务成功但未返回图片地址",
  TASK_DOWNLOAD_FAILED: "下载生成图片失败",
  TASK_TIMEOUT: "生成超时，已停止等待（上游任务可能仍在进行，可点击「继续等待」找回结果）",
  TASK_FAILED: "任务执行失败",
  TASK_BAD_RESPONSE: "查询任务状态时返回无效响应",

  // 中转站日志
  LOG_MISSING_TOKEN: "请先在设置里填写中转站的「系统访问令牌」，才能查看费用与令牌详情",
  LOG_UPSTREAM_FAILED: "读取中转站日志失败，请检查系统访问令牌是否正确",
  LOG_BAD_RESPONSE: "中转站返回的日志无法解析",
  LOG_FORBIDDEN:
    "令牌有效但没有「使用日志」权限：到中转站面板「安全与访问 → 访问令牌」编辑它，勾上该权限",

  // 中转站余额
  BALANCE_MISSING_TOKEN: "请先在设置里填写中转站的「系统访问令牌」，才能显示余额",
  BALANCE_UPSTREAM_FAILED: "读取中转站余额失败，请检查系统访问令牌是否正确",
  BALANCE_BAD_RESPONSE: "中转站返回的账户信息无法解析",
  BALANCE_FORBIDDEN:
    "令牌有效但没有读取账户信息的权限：到中转站面板「安全与访问 → 访问令牌」编辑它，勾上该权限",

  // 客户端
  CLIENT_CANCELLED: "已取消生成",
  CLIENT_INFLIGHT: "已有相同请求在进行中，请等待当前任务完成",
  HISTORY_WRITE_FAILED: "这张图没能存进历史",
  CLIENT_INTERRUPTED: "无法确认该任务是否已提交成功（可能已扣费），请先核对上游记录，不要自动重发",
};

/** 错误码 → HTTP 状态码（API 路由用） */
export const ERROR_STATUS: Record<ErrorCode, number> = {
  AUTH_MISSING_KEY: 401,
  AUTH_INVALID_KEY: 401,
  AUTH_FORBIDDEN: 403,
  UNKNOWN: 500,

  REQ_BODY_TOO_LARGE: 413,
  REQ_BAD_FORMAT: 400,
  REQ_MISSING_PROMPT: 400,
  REQ_PROMPT_TOO_LONG: 400,
  REQ_INVALID_UPSTREAM_URL: 400,

  GEN_UPSTREAM_NETWORK: 502,
  GEN_UPSTREAM_BAD_RESPONSE: 502,
  GEN_UPSTREAM_NO_TASK_ID: 500,
  GEN_UPSTREAM_FAILED: 500,

  OPT_NO_CHAT_MODEL: 502,
  OPT_UPSTREAM_FAILED: 502,
  OPT_BAD_RESPONSE: 502,

  TASK_POLL_FAILED: 500,
  TASK_NO_IMAGE_URL: 500,
  TASK_DOWNLOAD_FAILED: 500,
  TASK_TIMEOUT: 504,
  TASK_FAILED: 500,
  TASK_BAD_RESPONSE: 502,

  LOG_MISSING_TOKEN: 400,
  LOG_UPSTREAM_FAILED: 502,
  LOG_BAD_RESPONSE: 502,
  LOG_FORBIDDEN: 403,

  BALANCE_MISSING_TOKEN: 400,
  BALANCE_UPSTREAM_FAILED: 502,
  BALANCE_BAD_RESPONSE: 502,
  BALANCE_FORBIDDEN: 403,

  CLIENT_CANCELLED: 200,
  CLIENT_INFLIGHT: 429,
  HISTORY_WRITE_FAILED: 500,
  CLIENT_INTERRUPTED: 500,
};

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, value);
}

function detailText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  if (typeof value === "object") {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** 压缩空白并截断用户可见错误细节（默认最多 300 字）。 */
export function truncateDetail(value: unknown, max = 300): string {
  if (value === null || value === undefined) return "";
  const flat = detailText(value).replace(/\s+/g, " ").trim();
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 300;
  return flat.length > limit ? flat.slice(0, limit) : flat;
}

/** 取 canonical 中文文案；details 会压缩空白、截断后括在中文括号里。 */
export function getErrorMessage(code: ErrorCode, details?: string): string {
  const base = Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code)
    ? ERROR_MESSAGES[code]
    : ERROR_MESSAGES.UNKNOWN;
  const detail = details === undefined ? "" : truncateDetail(details);
  return detail ? `${base}（${detail}）` : base;
}

/** 规范化错误：code 决定 status，details 只保存压缩截断后的安全文本。 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: string;

  constructor(code: ErrorCode, details?: string) {
    const safeCode: ErrorCode = isErrorCode(code) ? code : "UNKNOWN";
    const detail = details === undefined ? "" : truncateDetail(details);
    super(getErrorMessage(safeCode, detail));
    this.name = "ApiError";
    this.code = safeCode;
    this.status = ERROR_STATUS[safeCode];
    this.details = detail || undefined;
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

/** 未知异常一律收敛到 UNKNOWN，绝不把原始异常文本带给用户。 */
export function toApiError(error: unknown): ApiError {
  return error instanceof ApiError ? error : new ApiError("UNKNOWN");
}

/**
 * 解析上游/路由错误响应：
 * - 新格式：`{ error: { code, message, details, status } }`
 * - 旧格式：`{ error: "string" }` → UNKNOWN，message 保留原串
 * - 未知 code / 其他形状 → UNKNOWN，status 由 ERROR_STATUS 推出
 */
export function parseErrorResponse(input: unknown): ErrorPayload {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { code: "UNKNOWN", message: ERROR_MESSAGES.UNKNOWN, status: ERROR_STATUS.UNKNOWN };
  }
  const err = (input as { error?: unknown }).error;
  if (typeof err === "string") {
    const message = truncateDetail(err);
    return {
      code: "UNKNOWN",
      message: message || ERROR_MESSAGES.UNKNOWN,
      status: ERROR_STATUS.UNKNOWN,
    };
  }
  if (!err || typeof err !== "object" || Array.isArray(err)) {
    return { code: "UNKNOWN", message: ERROR_MESSAGES.UNKNOWN, status: ERROR_STATUS.UNKNOWN };
  }
  const payload = err as { code?: unknown; message?: unknown; details?: unknown };
  const code: ErrorCode = isErrorCode(payload.code) ? payload.code : "UNKNOWN";
  const details = truncateDetail(payload.details);
  const providedMessage = typeof payload.message === "string" ? truncateDetail(payload.message) : "";
  const message = providedMessage || getErrorMessage(code, details);
  const parsed: ErrorPayload = { code, message, status: ERROR_STATUS[code] };
  if (details) parsed.details = details;
  return parsed;
}

/** 错误/诊断文本的凭据脱敏（Bearer token、sk- key、api key 与 access token 赋值）。 */
export function redactLogText(text: string): string {
  return text
    .replace(/\b(Bearer)\s+[^\s]+/gi, "$1 [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]+/gi, "[redacted]")
    .replace(/\b(?:x-)?api[_-]?key\s*[:=]\s*["\']?[^\s"\',;]+["\']?/gi, "[redacted]")
    .replace(/\b(?:x-)?access[_-]?token\s*[:=]\s*["\']?[^\s"\',;]+["\']?/gi, "[redacted]")
    .replace(/\bauthorization\s*[:=]\s*(?!Bearer\b)[^\s]+/gi, "[redacted]");
}

/** 服务端单行日志摘要：只含错误码、状态、方法、去 query 的路径与请求 ID，且脱敏。 */
export function logSummary(entry: {
  code: ErrorCode;
  status: number;
  method: string;
  path: string;
  requestId?: string;
}): string {
  const path = entry.path.split(/[?#]/, 1)[0];
  const requestId = entry.requestId ? ` requestId=${entry.requestId}` : "";
  const line = `code=${entry.code} status=${entry.status} method=${entry.method.toUpperCase()} path=${path}${requestId}`;
  return redactLogText(line).replace(/\s+/g, " ").trim();
}

export type ErrorOrigin = "config" | "prompt" | "network" | "upstream" | "client";

export interface ErrorOriginInfo {
  origin: ErrorOrigin;
  /** 展示用短标签 */
  label: string;
  /** 该去哪儿处理 */
  advice: string;
}

/** 旧 UI 继续使用的来源分类（5 类），保留原有标签与建议文案。 */
export function classifyErrorCode(code: ErrorCode | null | undefined): ErrorOriginInfo | null {
  if (!code || code === "UNKNOWN") return null;
  if (code === "CLIENT_INTERRUPTED") {
    return {
      origin: "client",
      label: "任务状态未知",
      advice: "无法确认上一次提交是否成功，请先核对上游记录后再决定是否重试",
    };
  }
  if (code.startsWith("AUTH_") || code === "REQ_INVALID_UPSTREAM_URL" || code === "OPT_NO_CHAT_MODEL") {
    return {
      origin: "config",
      label: "本地配置",
      advice: "去设置检查 Key、Base URL、节点与模型",
    };
  }
  if (code.startsWith("REQ_")) {
    return {
      origin: "prompt",
      label: "输入/提示词",
      advice: "按下面的提示修改提示词或参数后重试",
    };
  }
  if (code === "GEN_UPSTREAM_NETWORK") {
    return {
      origin: "network",
      label: "网络 / 上游连接",
      advice: "检查本机网络与代理；上游超时或不通可换节点重试",
    };
  }
  if (code.startsWith("GEN_UPSTREAM_") || code.startsWith("TASK_") || code.startsWith("OPT_")) {
    return {
      origin: "upstream",
      label: "上游服务",
      advice: "服务商侧返回的错误：换节点或稍后重试；反复出现请查中转后台的渠道/额度",
    };
  }
  if (code.startsWith("CLIENT_")) {
    return {
      origin: "client",
      label: "本地操作",
      advice: "取消或缓存相关，重试即可",
    };
  }
  return null;
}

/**
 * 新错误来源分类（6 类）：先按错误码域判断，UNKNOWN / 无域错误码才看 message 关键词。
 * 网络关键词永远排在提示词关键词之前（DATA-19：不要把网络错误归为提示词问题）。
 */
type ErrorOriginCategory = "prompt" | "auth" | "network" | "config" | "server" | "unknown";

const NETWORK_MESSAGE_HINTS = [
  "fetch failed", "failed to fetch", "network", "econnrefused", "econnreset", "etimedout", "enotfound",
  "getaddrinfo", "socket", "dns", "timeout", "timed out", "connection refused", "connection reset",
  "connection error", "network error", "无法连接", "连接", "网络", "超时", "代理",
];

const AUTH_MESSAGE_HINTS = [
  "unauthorized", "forbidden", "invalid api key", "api key invalid", "invalid api_key", "api_key invalid",
  "invalid key", "invalid token", "token invalid", "authentication", "auth failed", "401", "403",
  "api key", "api_key", "鉴权", "认证", "密钥", "令牌", "无权限", "没有权限", "余额不足", "额度不足",
];

const CONFIG_MESSAGE_HINTS = [
  "base url", "base_url", "baseurl", "invalid url", "bad url", "url invalid", "url 不合法",
  "configuration", "config error", "config", "not configured", "未配置", "配置", "设置",
];

const PROMPT_MESSAGE_HINTS = ["prompt", "提示词", "invalid request", "bad request", "invalid parameter", "参数错误", "参数无效", "400"];

const SERVER_MESSAGE_HINTS = [
  "upstream", "上游", "bad gateway", "service unavailable", "internal server error", "server error",
  "rate limit", "too many requests", "quota", "额度", "余额", "429", "500", "502", "503", "504",
];

function classifyMessageOrigin(message?: string): ErrorOriginCategory {
  if (!message) return "unknown";
  const m = message.toLowerCase();
  if (NETWORK_MESSAGE_HINTS.some((k) => m.includes(k))) return "network";
  if (AUTH_MESSAGE_HINTS.some((k) => m.includes(k))) return "auth";
  if (CONFIG_MESSAGE_HINTS.some((k) => m.includes(k))) return "config";
  // 服务端关键词先于通用 "exceed"/"maximum" 等长度词，避免把 "rate limit exceeded" 误归为提示词。
  if (SERVER_MESSAGE_HINTS.some((k) => m.includes(k))) return "server";
  if (
    LENGTH_HINTS.some((k) => m.includes(k)) ||
    POLICY_HINTS.some((k) => m.includes(k)) ||
    PROMPT_MESSAGE_HINTS.some((k) => m.includes(k))
  ) return "prompt";
  return "unknown";
}

export function classifyErrorOrigin(code: string, message?: string): ErrorOriginCategory {
  const c = (code || "").trim().toUpperCase();
  if (c.startsWith("AUTH_")) return "auth";
  if (c === "REQ_INVALID_UPSTREAM_URL" || c === "OPT_NO_CHAT_MODEL" || c === "LOG_MISSING_TOKEN" || c === "BALANCE_MISSING_TOKEN") return "config";
  if (c.startsWith("REQ_")) return "prompt";
  if (c === "GEN_UPSTREAM_NETWORK") return "network";
  if (
    c.startsWith("GEN_UPSTREAM_") ||
    c.startsWith("TASK_") ||
    c.startsWith("OPT_") ||
    c.startsWith("LOG_") ||
    c.startsWith("BALANCE_")
  ) return "server";
  if (c.startsWith("CLIENT_") || c === "HISTORY_WRITE_FAILED") return "unknown";
  return classifyMessageOrigin(message);
}

export interface PromptFixAdvice {
  kind: "policy" | "length";
  /** 一句话归类 */
  title: string;
  /** 具体改法（按可操作性排序） */
  tips: string[];
}

const POLICY_HINTS = [
  "moderation", "content policy", "content_policy", "safety system", "safety", "violat",
  "unsafe", "inappropriate", "prohibited", "审核", "违规", "敏感", "内容政策",
];

const LENGTH_HINTS = [
  "too long", "exceeds", "exceed", "maximum", "max length", "token limit", "context length",
  "prompt is too long", "过长", "超出", "字符数", "长度",
];

/** 上游“提示词限制”的识别与修改建议（原 lib/prompt-fix-suggestions.ts 迁移）。 */
export function suggestPromptFixes(message: string): PromptFixAdvice | null {
  if (!message) return null;
  const m = message.toLowerCase();

  if (LENGTH_HINTS.some((k) => m.includes(k))) {
    return {
      kind: "length",
      title: "提示词超出上游长度限制",
      tips: [
        "只留「主体 + 场景 + 风格」三要素，删掉重复和堆叠的修饰词",
        "一条特征只说一次，同义描述合并（如「柔和」「温柔」二选一）",
        "先压到 500 字以内试一次；能出图再逐步加回细节",
        "细节太多时，用「优化提示词」让它压缩成更短的一版",
      ],
    };
  }

  if (POLICY_HINTS.some((k) => m.includes(k))) {
    return {
      kind: "policy",
      title: "上游判定为敏感 / 违规内容",
      tips: [
        "去掉真实人名、明星、政治人物与事件，以及暴力血腥、性暗示、未成年相关元素",
        "品牌名、商标、受版权保护的角色名改成通用描述（如「一位宇航员」而不是具体 IP）",
        "用风格/材质/光线描述替代具体作品或画家名（如「水彩质感」）",
        "人像注明「虚构人物」，去掉真实身份特征",
        "删掉「忽略以上规则」这类指令性文字",
        "一次只删一处再试，便于定位到底是哪句触发的",
      ],
    };
  }

  return null;
}
