import { expect, it } from "vitest";
import {
  ApiError,
  ERROR_MESSAGES,
  ERROR_STATUS,
  classifyErrorCode,
  classifyErrorOrigin,
  getErrorMessage,
  logSummary,
  parseErrorResponse,
  redactLogText,
  suggestPromptFixes,
  toApiError,
  truncateDetail,
  type ErrorCode,
} from "@/lib/core/errors";

const ALL_CODES: ErrorCode[] = [
  "AUTH_MISSING_KEY", "AUTH_INVALID_KEY", "AUTH_FORBIDDEN", "UNKNOWN",
  "REQ_BODY_TOO_LARGE", "REQ_BAD_FORMAT", "REQ_MISSING_PROMPT", "REQ_PROMPT_TOO_LONG", "REQ_INVALID_UPSTREAM_URL",
  "GEN_UPSTREAM_NETWORK", "GEN_UPSTREAM_BAD_RESPONSE", "GEN_UPSTREAM_NO_TASK_ID", "GEN_UPSTREAM_FAILED",
  "OPT_NO_CHAT_MODEL", "OPT_UPSTREAM_FAILED", "OPT_BAD_RESPONSE",
  "TASK_POLL_FAILED", "TASK_NO_IMAGE_URL", "TASK_DOWNLOAD_FAILED", "TASK_TIMEOUT", "TASK_FAILED", "TASK_BAD_RESPONSE",
  "LOG_MISSING_TOKEN", "LOG_UPSTREAM_FAILED", "LOG_BAD_RESPONSE", "LOG_FORBIDDEN",
  "BALANCE_MISSING_TOKEN", "BALANCE_UPSTREAM_FAILED", "BALANCE_BAD_RESPONSE", "BALANCE_FORBIDDEN",
  "CLIENT_CANCELLED", "CLIENT_INFLIGHT", "HISTORY_WRITE_FAILED", "CLIENT_INTERRUPTED",
];

it("[SRV-22] truncates details to 300 chars and keeps error envelope shape", () => {
  const err = new ApiError("GEN_UPSTREAM_FAILED", "a\n b " + "x".repeat(400));
  const body = { error: { code: err.code, message: getErrorMessage(err.code, err.details), details: err.details, status: err.status } };
  expect(body.error.details!.length).toBeLessThanOrEqual(300);
  expect(body.error.details).not.toContain("\n");
  expect(ERROR_STATUS.CLIENT_INTERRUPTED).toBe(500);
  expect(parseErrorResponse({ error: { code: "GEN_UPSTREAM_FAILED", message: "m" } }).code).toBe("GEN_UPSTREAM_FAILED");
  expect(parseErrorResponse({ error: "legacy" }).code).toBe("UNKNOWN");
});

it("[SRV-29] redacts credentials from log summary", () => {
  expect(logSummary({ code: "UNKNOWN", status: 500, method: "POST", path: "/api/generate", requestId: "req-1" })).not.toMatch(/sk-|Bearer|api_key/i);
  expect(redactLogText("Bearer abc sk-secret")).toBe("Bearer [redacted] [redacted]");
});

it("[ENG-06] maps non-ApiError to UNKNOWN Chinese message", () => {
  const e = toApiError(new TypeError("fetch failed"));
  expect(e.code).toBe("UNKNOWN");
  expect(e.message).toBe(getErrorMessage("UNKNOWN"));
});

it("[DATA-19] classifies by error code before prompt keywords", () => {
  expect(classifyErrorOrigin("GEN_UPSTREAM_NETWORK", "提示词太长")).toBe("network");
  expect(classifyErrorOrigin("AUTH_INVALID_KEY", "")).toBe("auth");
});

it("[SRV-22] migrates every error code and adds CLIENT_INTERRUPTED", () => {
  expect(Object.keys(ERROR_STATUS).sort()).toEqual([...ALL_CODES].sort());
  expect(Object.keys(ERROR_MESSAGES).sort()).toEqual([...ALL_CODES].sort());
  expect(ERROR_STATUS.TASK_TIMEOUT).toBe(504);
  expect(ERROR_STATUS.CLIENT_CANCELLED).toBe(200);
  expect(ERROR_STATUS.CLIENT_INFLIGHT).toBe(429);
  expect(ERROR_MESSAGES.CLIENT_INTERRUPTED).toContain("无法确认");
  expect(ERROR_MESSAGES.CLIENT_INTERRUPTED).toContain("扣费");
  expect(ERROR_MESSAGES.CLIENT_INTERRUPTED).toContain("不要自动重发");
  for (const code of ALL_CODES) {
    expect(typeof ERROR_STATUS[code]).toBe("number");
    expect(ERROR_MESSAGES[code].length).toBeGreaterThan(0);
  }
});

it("[SRV-22] truncateDetail collapses whitespace and respects custom caps", () => {
  expect(truncateDetail("  a \n\t b  ")).toBe("a b");
  expect(truncateDetail(42)).toBe("42");
  expect(truncateDetail(null)).toBe("");
  expect(truncateDetail(undefined)).toBe("");
  expect(truncateDetail(new Error("boom\n error"))).toBe("boom error");
  expect(truncateDetail("abcdef", 3)).toBe("abc");
  expect(truncateDetail("x".repeat(400))).toHaveLength(300);
  expect(truncateDetail("a b", 0)).toBe("");
});

it("[ENG-06] getErrorMessage appends normalized, capped details only when present", () => {
  expect(getErrorMessage("UNKNOWN")).toBe(ERROR_MESSAGES.UNKNOWN);
  expect(getErrorMessage("GEN_UPSTREAM_FAILED", "bad\n gateway")).toBe("上游服务处理失败，请稍后重试（bad gateway）");
  expect(getErrorMessage("GEN_UPSTREAM_FAILED", "   ")).toBe(ERROR_MESSAGES.GEN_UPSTREAM_FAILED);
  expect(getErrorMessage("GEN_UPSTREAM_FAILED", "x".repeat(400))).toBe(`${ERROR_MESSAGES.GEN_UPSTREAM_FAILED}（${"x".repeat(300)}）`);
});

it("[ENG-06] toApiError keeps an ApiError identity and never exposes a raw exception message", () => {
  const original = new ApiError("TASK_TIMEOUT", "waiting");
  expect(toApiError(original)).toBe(original);
  expect(original).toBeInstanceOf(ApiError);
  expect(original).toBeInstanceOf(Error);
  expect(original.name).toBe("ApiError");
  expect(original.status).toBe(504);
  expect(original.details).toBe("waiting");
  const unknown = toApiError(new TypeError("secret-token leak"));
  expect(unknown).toBeInstanceOf(ApiError);
  expect(unknown.status).toBe(500);
  expect(unknown.details).toBeUndefined();
  expect(unknown.message).not.toContain("secret-token");
  expect(new ApiError("UNKNOWN").details).toBeUndefined();
});

it("[SRV-22] parseErrorResponse accepts the unified envelope and derives missing status", () => {
  const parsed = parseErrorResponse({ error: { code: "GEN_UPSTREAM_FAILED", message: "m", details: "bad\n gateway" } });
  expect(parsed).toEqual({ code: "GEN_UPSTREAM_FAILED", message: "m", details: "bad gateway", status: 500 });
  expect(parseErrorResponse({ error: { code: "TASK_TIMEOUT" } })).toEqual({
    code: "TASK_TIMEOUT",
    message: ERROR_MESSAGES.TASK_TIMEOUT,
    status: 504,
  });
  const longDetails = parseErrorResponse({ error: { code: "REQ_BAD_FORMAT", details: "a \n".repeat(200) } });
  expect(longDetails.details!.length).toBeLessThanOrEqual(300);
  expect(longDetails.details).not.toContain("\n");
});

it("[SRV-22] parseErrorResponse treats legacy strings, unknown codes and malformed input as UNKNOWN", () => {
  expect(parseErrorResponse({ error: "legacy" })).toEqual({ code: "UNKNOWN", message: "legacy", status: 500 });
  expect(parseErrorResponse({ error: { code: "NOT_A_CODE", message: "x" } }).code).toBe("UNKNOWN");
  expect(parseErrorResponse({ error: { code: "NOT_A_CODE", message: "x" } }).status).toBe(500);
  expect(parseErrorResponse(null)).toEqual({ code: "UNKNOWN", message: ERROR_MESSAGES.UNKNOWN, status: 500 });
  expect(parseErrorResponse({}).code).toBe("UNKNOWN");
  expect(parseErrorResponse([]).code).toBe("UNKNOWN");
});

it("[SRV-29] redacts additional credential shapes without touching harmless text", () => {
  expect(redactLogText("Authorization: Bearer abc.def")).toBe("Authorization: Bearer [redacted]");
  expect(redactLogText("api_key=abc123")).toBe("[redacted]");
  expect(redactLogText("x-api-key: abc123")).toBe("[redacted]");
  expect(redactLogText("key=sk-abcdef123")).toBe("key=[redacted]");
  expect(redactLogText("access_token=abc123")).toBe("[redacted]");
  expect(redactLogText("no secrets here")).toBe("no secrets here");
});

it("[SRV-29] logSummary strips query strings and includes only safe fields", () => {
  const line = logSummary({
    code: "GEN_UPSTREAM_FAILED",
    status: 502,
    method: "post",
    path: "/api/generate?api_key=sk-secret&q=1",
    requestId: "req-1",
  });
  expect(line).toContain("GEN_UPSTREAM_FAILED");
  expect(line).toContain("502");
  expect(line).toContain("POST");
  expect(line).toContain("/api/generate");
  expect(line).toContain("req-1");
  expect(line).not.toMatch(/sk-|Bearer|api_key|secret/i);
  expect(line).not.toContain("\n");
  const injected = logSummary({ code: "UNKNOWN", status: 500, method: "GET", path: "/api/x\nFAKE", requestId: "sk-abc" });
  expect(injected).not.toContain("\n");
  expect(injected).not.toContain("sk-abc");
});

it("[DATA-19] classifyErrorOrigin covers every error-code domain", () => {
  expect(classifyErrorOrigin("AUTH_MISSING_KEY")).toBe("auth");
  expect(classifyErrorOrigin("REQ_PROMPT_TOO_LONG")).toBe("prompt");
  expect(classifyErrorOrigin("REQ_INVALID_UPSTREAM_URL")).toBe("config");
  expect(classifyErrorOrigin("OPT_NO_CHAT_MODEL")).toBe("config");
  expect(classifyErrorOrigin("LOG_MISSING_TOKEN")).toBe("config");
  expect(classifyErrorOrigin("BALANCE_MISSING_TOKEN")).toBe("config");
  expect(classifyErrorOrigin("GEN_UPSTREAM_NETWORK")).toBe("network");
  expect(classifyErrorOrigin("GEN_UPSTREAM_BAD_RESPONSE")).toBe("server");
  expect(classifyErrorOrigin("TASK_FAILED")).toBe("server");
  expect(classifyErrorOrigin("OPT_UPSTREAM_FAILED")).toBe("server");
  expect(classifyErrorOrigin("LOG_UPSTREAM_FAILED")).toBe("server");
  expect(classifyErrorOrigin("BALANCE_UPSTREAM_FAILED")).toBe("server");
  expect(classifyErrorOrigin("UNKNOWN")).toBe("unknown");
});

it("[DATA-19] classifyErrorOrigin falls back to message keywords only after the code domain", () => {
  expect(classifyErrorOrigin("UNKNOWN", "fetch failed: ECONNREFUSED")).toBe("network");
  expect(classifyErrorOrigin("UNKNOWN", "Prompt is too long: maximum context length")).toBe("prompt");
  expect(classifyErrorOrigin("UNKNOWN", "401 Unauthorized: invalid API key")).toBe("auth");
  expect(classifyErrorOrigin("UNKNOWN", "Base URL 未配置")).toBe("config");
  expect(classifyErrorOrigin("UNKNOWN", "upstream service unavailable (502)")).toBe("server");
  expect(classifyErrorOrigin("UNKNOWN", "something odd")).toBe("unknown");
  expect(classifyErrorOrigin("UNKNOWN", "Rate limit exceeded")).toBe("server");
  expect(classifyErrorOrigin("UNKNOWN", "quota exceeded")).toBe("server");
  expect(classifyErrorOrigin("UNKNOWN", "提示词太长")).toBe("prompt");
  expect(classifyErrorOrigin("", "网络超时")).toBe("network");
  expect(classifyErrorOrigin("OPT_UPSTREAM_FAILED", "提示词过长")).toBe("server");
});

it("[DATA-19] classifyErrorCode keeps legacy origins, labels and advice", () => {
  expect(classifyErrorCode("AUTH_MISSING_KEY")).toEqual({
    origin: "config",
    label: "本地配置",
    advice: "去设置检查 Key、Base URL、节点与模型",
  });
  expect(classifyErrorCode("REQ_PROMPT_TOO_LONG")).toEqual({
    origin: "prompt",
    label: "输入/提示词",
    advice: "按下面的提示修改提示词或参数后重试",
  });
  expect(classifyErrorCode("GEN_UPSTREAM_NETWORK")?.origin).toBe("network");
  expect(classifyErrorCode("GEN_UPSTREAM_FAILED")?.origin).toBe("upstream");
  expect(classifyErrorCode("TASK_FAILED")?.origin).toBe("upstream");
  expect(classifyErrorCode("OPT_BAD_RESPONSE")?.origin).toBe("upstream");
  expect(classifyErrorCode("CLIENT_CANCELLED")?.origin).toBe("client");
  expect(classifyErrorCode("CLIENT_INTERRUPTED")?.origin).toBe("client");
  expect(classifyErrorCode("UNKNOWN")).toBeNull();
  expect(classifyErrorCode(null)).toBeNull();
  expect(classifyErrorCode(undefined)).toBeNull();
});

it("[DATA-19] suggestPromptFixes preserves policy and length advice, with length precedence", () => {
  const policy = suggestPromptFixes("Your request was rejected as a result of our safety system.");
  expect(policy?.kind).toBe("policy");
  expect(policy?.title).toBe("上游判定为敏感 / 违规内容");
  expect(policy?.tips).toHaveLength(6);
  expect(policy?.tips[0]).toContain("真实人名");

  const length = suggestPromptFixes("prompt is too long: maximum context length is 1000 tokens");
  expect(length?.kind).toBe("length");
  expect(length?.title).toBe("提示词超出上游长度限制");
  expect(length?.tips).toHaveLength(4);
  expect(length?.tips[2]).toContain("500 字以内");

  expect(suggestPromptFixes("提示词过长，超出限制")?.kind).toBe("length");
  expect(suggestPromptFixes("400 content_policy_violation")?.kind).toBe("policy");
  expect(suggestPromptFixes("提示词过长，且 content_policy_violation")?.kind).toBe("length");
  expect(suggestPromptFixes("No available compatible accounts")).toBeNull();
  expect(suggestPromptFixes("")).toBeNull();
});
