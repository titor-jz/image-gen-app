/**
 * 错误码 → 用户友好文案映射
 *
 * 设计目标：
 *  1. 后端只返回稳定的 error code（永不变化）+ 可选的 details（堆栈、原始 err msg）
 *  2. 前端通过本表查询对应用户文案，统一 i18n
 *  3. 新增错误只需在 ERROR_MESSAGES 中加一行，不需改 API/UI
 *
 * 命名规范：<域>_<场景>，如 AUTH_MISSING_KEY、GEN_UPSTREAM_BAD_RESPONSE
 *
 * i18n 扩展：未来要做多语言时，把 ERROR_MESSAGES 抽成
 *   Record<Lang, Record<ErrorCode, string>> 即可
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
  | "HISTORY_WRITE_FAILED";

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
  // 403：令牌能用，但面板里没给它「使用日志」的勾选（新版访问令牌是按权限勾的）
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
};

/**
 * 错误码 → HTTP 状态码（API 路由用）
 */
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
};

/**
 * 创建标准错误响应（API 路由使用）
 *
 * 用法：
 *   return errorResponse("GEN_UPSTREAM_NETWORK", originalErr.message);
 *   // → { body: ErrorPayload, status: number }
 */
export function errorResponse(
  code: ErrorCode,
  details?: string
): { body: ErrorPayload; status: number } {
  return {
    body: {
      code,
      message: ERROR_MESSAGES[code],
      details,
      status: ERROR_STATUS[code],
    },
    status: ERROR_STATUS[code],
  };
}

/**
 * 解析 API 错误响应（前端用）
 * - 新格式：`{ error: { code, message, details, status } }` → ErrorPayload
 * - 旧格式：`{ error: "string" }` → 包装成 UNKNOWN
 */
export function parseErrorResponse(json: unknown): {
  code: ErrorCode;
  message: string;
  details?: string;
} {
  if (!json || typeof json !== "object") {
    return { code: "UNKNOWN", message: ERROR_MESSAGES.UNKNOWN };
  }
  const err = (json as { error?: unknown }).error;
  if (typeof err === "string") {
    return { code: "UNKNOWN", message: err };
  }
  if (err && typeof err === "object") {
    const payload = err as Partial<ErrorPayload>;
    return {
      code: payload.code || "UNKNOWN",
      message: payload.message || ERROR_MESSAGES.UNKNOWN,
      details: payload.details,
    };
  }
  return { code: "UNKNOWN", message: ERROR_MESSAGES.UNKNOWN };
}

/**
 * 前端消费：根据 code 获取用户文案
 * - 传 details 时会拼接到末尾（如 "上游错误：xxx"）
 */
export function getErrorMessage(
  code: ErrorCode,
  details?: string
): string {
  const base = ERROR_MESSAGES[code] || ERROR_MESSAGES.UNKNOWN;
  if (!details) return base;
  return `${base}（${details}）`;
}
