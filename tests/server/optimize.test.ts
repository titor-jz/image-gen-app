import { describe, expect, it, vi } from "vitest";
import { FALLBACK_CHAT_MODELS } from "@/lib/core/optimize";
import { handleOptimize } from "@/lib/server/optimize";
import { HttpError } from "@/lib/server/http";
import type { HttpClient, HttpRequestInit, HttpResponse } from "@/lib/server/http";
import type { RouteContext } from "@/lib/server/upstream";

interface Reply {
  status?: number;
  body?: unknown;
  error?: Error;
}

type Handler = (url: string, init: HttpRequestInit) => Reply | Promise<Reply>;

function makeHttp(handler: Handler) {
  const calls: Array<{ url: string; init: HttpRequestInit }> = [];
  const request = async (url: string, init: HttpRequestInit): Promise<HttpResponse> => {
    calls.push({ url, init });
    const reply = await handler(url, init);
    if (reply.error) throw reply.error;
    const text =
      reply.body === undefined
        ? ""
        : typeof reply.body === "string"
          ? reply.body
          : JSON.stringify(reply.body);
    return { status: reply.status ?? 200, headers: {}, bytes: new TextEncoder().encode(text) };
  };
  const http = {
    request,
    stream: vi.fn(),
    multipart: vi.fn(),
    close: vi.fn(),
  } as unknown as HttpClient;
  return { http, calls };
}

function pathOf(url: string): string {
  return new URL(url).pathname;
}

function context(
  http: HttpClient,
  env: RouteContext["env"] = {},
  now: () => number = () => 1000
): RouteContext {
  return { env, http, now };
}

function optimizeRequest(
  body: unknown,
  options: { signal?: AbortSignal } = {}
): Request {
  return new Request("https://app.example/api/optimize", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": "sk-test",
      "x-base-url": "https://api.example/v1",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal: options.signal,
  });
}

function chatReply(content = "优化后"): Reply {
  return { body: { choices: [{ message: { content } }] } };
}

function chatModelOf(init: HttpRequestInit): string {
  return JSON.parse(String(init.body)).model;
}

const pin = "gpt-4o-mini";

describe("optimize handler [SRV-31] pinned model skips discovery", () => {
  it("calls only /v1/chat/completions and returns {prompt, model}", async () => {
    const { http, calls } = makeHttp(() => chatReply());
    const request = optimizeRequest({ prompt: "一只猫", model: pin });
    const response = await handleOptimize(request, context(http));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ prompt: "优化后", model: pin });
    expect(calls.map((call) => pathOf(call.url))).toEqual(["/v1/chat/completions"]);

    const body = JSON.parse(String(calls[0].init.body));
    expect(Object.keys(body).sort()).toEqual(["messages", "model"]);
    expect(body.model).toBe(pin);
    expect(calls[0].init.headers?.Authorization).toBe("Bearer sk-test");
    expect(calls[0].init.headers?.["content-type"]).toBe("application/json");
    expect(calls[0].init.signal).toBe(request.signal);
    expect(calls[0].init.timeoutMs).toBe(45000);
  });

  it("uses OPT_MODEL as a pinned model and skips /models", async () => {
    const { http, calls } = makeHttp(() => chatReply());
    const response = await handleOptimize(
      optimizeRequest({ prompt: "一只猫" }),
      context(http, { OPT_MODEL: "env-pinned-model" })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).model).toBe("env-pinned-model");
    expect(calls).toHaveLength(1);
    expect(pathOf(calls[0].url)).toBe("/v1/chat/completions");
  });
});

describe("optimize handler messages and validation", () => {
  it("puts avoid only in the user message and keeps the fixed template", async () => {
    const { http, calls } = makeHttp(() => chatReply("优化后"));
    const avoid = "一只穿宇航服的橘猫在月球散步，电影感灯光";
    const response = await handleOptimize(
      optimizeRequest({ prompt: "一只猫", avoid, size: "16:9", hasReference: true, model: pin }),
      context(http)
    );
    expect(response.status).toBe(200);
    const body = JSON.parse(String(calls[0].init.body));
    const [system, user] = body.messages as Array<{ role: string; content: string }>;
    expect(system.role).toBe("system");
    expect(system.content).not.toContain(avoid);
    expect(system.content).toContain("16:9");
    expect(system.content).toContain("参考图");
    expect(user.role).toBe("user");
    expect(user.content).toContain("一只猫");
    expect(user.content).toContain(avoid);
    expect(user.content).toContain("<<<");
    expect(user.content).toContain("用户想要另一版");
  });

  it("rejects non-object and invalid bodies before any upstream call", async () => {
    const cases: Array<[string, unknown, string]> = [
      ["array", [1, 2], "REQ_BAD_FORMAT"],
      ["string", "hi", "REQ_BAD_FORMAT"],
      ["broken json", "{bad", "REQ_BAD_FORMAT"],
      ["unknown field", { prompt: "一只猫", extra: true }, "REQ_BAD_FORMAT"],
      ["blank prompt", { prompt: "   " }, "REQ_MISSING_PROMPT"],
      ["too long prompt", { prompt: "x".repeat(2001) }, "REQ_PROMPT_TOO_LONG"],
    ];
    for (const [name, body, code] of cases) {
      const { http, calls } = makeHttp(() => chatReply());
      await expect(handleOptimize(optimizeRequest(body), context(http)), name).rejects.toMatchObject({
        code,
      });
      expect(calls, name).toHaveLength(0);
    }
  });

  it("classifies an oversized body as REQ_BODY_TOO_LARGE, not a prompt error", async () => {
    const { http, calls } = makeHttp(() => chatReply());
    const oversized = JSON.stringify({ prompt: "x".repeat(1024 * 1024 + 10) });
    await expect(
      handleOptimize(optimizeRequest(oversized), context(http, { OPT_MAX_BODY_MB: "1" }))
    ).rejects.toMatchObject({ code: "REQ_BODY_TOO_LARGE" });
    expect(calls).toHaveLength(0);
  });
});

describe("optimize handler candidate and failure handling", () => {
  it("[SRV-31] uses /models pickChatModel then fallback models in order, probing /models with 8s timeout", async () => {
    const { http, calls } = makeHttp((url) => {
      if (pathOf(url) === "/v1/models") {
        return { body: { data: [{ id: "gpt-image-1" }, { id: "some-chat" }, { id: "deepseek-chat" }] } };
      }
      return { status: 400, body: { error: { message: "model unavailable" } } };
    });
    await expect(
      handleOptimize(optimizeRequest({ prompt: "一只猫" }), context(http))
    ).rejects.toMatchObject({ code: "OPT_NO_CHAT_MODEL" });

    expect(pathOf(calls[0].url)).toBe("/v1/models");
    expect(calls[0].init.timeoutMs).toBe(8000);
    expect(calls[0].init.headers?.Authorization).toBe("Bearer sk-test");
    const chatModels = calls.slice(1).map((call) => chatModelOf(call.init));
    expect(chatModels).toEqual(["deepseek-chat", "gpt-4o-mini", "gpt-4.1-mini", "gpt-3.5-turbo"]);
  });

  it("falls back to FALLBACK_CHAT_MODELS when /models fails", async () => {
    const { http, calls } = makeHttp((url) => {
      if (pathOf(url) === "/v1/models") return { status: 500, body: "boom" };
      return { status: 404, body: {} };
    });
    await expect(
      handleOptimize(optimizeRequest({ prompt: "一只猫" }), context(http))
    ).rejects.toMatchObject({ code: "OPT_NO_CHAT_MODEL" });
    expect(calls.slice(1).map((call) => chatModelOf(call.init))).toEqual(FALLBACK_CHAT_MODELS);
  });

  it.each([400, 404, 422])("tries the next candidate after HTTP %i", async (status) => {
    let chats = 0;
    const { http, calls } = makeHttp((url) => {
      if (pathOf(url) === "/v1/models") return { body: { data: [] } };
      chats += 1;
      if (chats === 1) return { status, body: { error: { message: "no such model" } } };
      return chatReply("优化后");
    });
    const response = await handleOptimize(optimizeRequest({ prompt: "一只猫" }), context(http));
    expect(response.status).toBe(200);
    expect((await response.json()).model).toBe("gpt-4.1-mini");
    expect(chats).toBe(2);
    expect(calls).toHaveLength(3);
  });

  it("stops on other non-2xx as OPT_UPSTREAM_FAILED instead of trying more models", async () => {
    const { http, calls } = makeHttp((url) => {
      if (pathOf(url) === "/v1/models") return { body: { data: [] } };
      return { status: 500, body: { error: { message: "server exploded" } } };
    });
    await expect(
      handleOptimize(optimizeRequest({ prompt: "一只猫" }), context(http))
    ).rejects.toMatchObject({ code: "OPT_UPSTREAM_FAILED" });
    expect(calls.length).toBe(2);
  });

  it.each([
    [401, "AUTH_INVALID_KEY"],
    [403, "AUTH_FORBIDDEN"],
  ])("maps HTTP %i to %s immediately without retrying", async (status, code) => {
    const { http, calls } = makeHttp(() => ({ status, body: {} }));
    await expect(
      handleOptimize(optimizeRequest({ prompt: "一只猫", model: pin }), context(http))
    ).rejects.toMatchObject({ code });
    expect(calls).toHaveLength(1);
  });

  it("keeps trying after empty content or bad JSON and falls back to the next candidate", async () => {
    let chats = 0;
    const { http } = makeHttp((url) => {
      if (pathOf(url) === "/v1/models") return { body: { data: [] } };
      chats += 1;
      if (chats === 1) return { body: { choices: [{ message: { content: "   " } }] } };
      if (chats === 2) return { body: "not-json-at-all" };
      return chatReply("优化后");
    });
    const response = await handleOptimize(optimizeRequest({ prompt: "一只猫" }), context(http));
    expect(response.status).toBe(200);
    expect((await response.json()).model).toBe("deepseek-chat");
    expect(chats).toBe(3);
  });

  it("finishes as OPT_BAD_RESPONSE after all candidates return unusable content", async () => {
    const { http, calls } = makeHttp(() => ({
      body: { choices: [{ message: { content: "" } }] },
    }));
    await expect(
      handleOptimize(optimizeRequest({ prompt: "一只猫", model: pin }), context(http))
    ).rejects.toMatchObject({ code: "OPT_BAD_RESPONSE" });
    expect(calls).toHaveLength(1);
  });

  it("retries a connection-not-established error once and then succeeds", async () => {
    let chats = 0;
    const { http, calls } = makeHttp(() => {
      chats += 1;
      if (chats === 1) {
        const cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        throw new HttpError("NETWORK", "无法连接: connect ECONNREFUSED", { cause });
      }
      return chatReply("优化后");
    });
    const response = await handleOptimize(
      optimizeRequest({ prompt: "一只猫", model: pin }),
      context(http)
    );
    expect(response.status).toBe(200);
    expect(chats).toBe(2);
    expect(calls.map((call) => chatModelOf(call.init))).toEqual([pin, pin]);
  });

  it("gives up after a second retryable connection error with OPT_UPSTREAM_FAILED", async () => {
    let chats = 0;
    const { http } = makeHttp(() => {
      chats += 1;
      const cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      throw new HttpError("NETWORK", "connect ECONNREFUSED", { cause });
    });
    await expect(
      handleOptimize(optimizeRequest({ prompt: "一只猫", model: pin }), context(http))
    ).rejects.toMatchObject({ code: "OPT_UPSTREAM_FAILED" });
    expect(chats).toBe(2);
  });

  it("treats a per-call timeout as failure of that candidate and tries the next one", async () => {
    let chats = 0;
    const { http, calls } = makeHttp((url) => {
      if (pathOf(url) === "/v1/models") return { body: { data: [] } };
      chats += 1;
      if (chats === 1) throw new HttpError("TIMEOUT", "请求超时");
      return chatReply("优化后");
    });
    const response = await handleOptimize(optimizeRequest({ prompt: "一只猫" }), context(http));
    expect(response.status).toBe(200);
    expect((await response.json()).model).toBe("gpt-4.1-mini");
    expect(calls[1].init.timeoutMs).toBe(45000);
  });

  it("stops before any chat call when the overall budget is exhausted", async () => {
    let now = 0;
    const { http, calls } = makeHttp((url) => {
      if (pathOf(url) === "/v1/models") {
        now = 48000;
        return { body: { data: [] } };
      }
      return chatReply("优化后");
    });
    await expect(
      handleOptimize(
        optimizeRequest({ prompt: "一只猫" }),
        context(http, { OPT_TOTAL_BUDGET_MS: "50000" }, () => now)
      )
    ).rejects.toMatchObject({ code: "OPT_UPSTREAM_FAILED" });
    expect(calls.filter((call) => pathOf(call.url) === "/v1/chat/completions")).toHaveLength(0);
  });

  it("clamps the chat timeout to the Vercel platform cap", async () => {
    const { http, calls } = makeHttp(() => chatReply());
    const response = await handleOptimize(
      optimizeRequest({ prompt: "一只猫", model: pin }),
      context(http, { VERCEL: "1", OPT_TOTAL_BUDGET_MS: "90000", OPT_TIMEOUT_MS: "90000" })
    );
    expect(response.status).toBe(200);
    expect(calls[0].init.timeoutMs).toBe(50000);
  });

  it("propagates caller abort to the upstream signal and rethrows ABORTED", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const { http, calls } = makeHttp((_url, init) => {
      seenSignal = init.signal;
      controller.abort();
      throw new HttpError("ABORTED", "请求已取消");
    });
    const request = optimizeRequest({ prompt: "一只猫", model: pin }, { signal: controller.signal });
    await expect(handleOptimize(request, context(http))).rejects.toMatchObject({ code: "ABORTED" });
    expect(seenSignal).toBe(request.signal);
    expect(calls).toHaveLength(1);
  });
});

describe("optimize response and error parsing edge cases", () => {
  it("discovers models from array and models payload shapes", async () => {
    const payloads = [
      ["models/gpt-4o-mini", { name: "gpt-4.1-mini" }, 7, null, { id: "" }, "models/gpt-4o-mini"],
      { models: [{ name: "gpt-4o-mini" }] },
      { data: [{ id: "gpt-4o-mini" }] },
    ];
    for (const payload of payloads) {
      const { http, calls } = makeHttp((url) =>
        url.endsWith("/models") ? { body: payload } : chatReply()
      );
      const response = await handleOptimize(optimizeRequest({ prompt: "一只猫" }), context(http));
      expect(response.status).toBe(200);
      expect(calls[0].url).toContain("/models");
      expect(calls[1].url).toContain("/chat/completions");
    }
  });

  it("stops with OPT_UPSTREAM_FAILED when the total budget is already spent", async () => {
    let calls = 0;
    const now = () => {
      calls += 1;
      return calls === 1 ? 1000 : 6000;
    };
    const { http, calls: httpCalls } = makeHttp(() => chatReply());
    await expect(
      handleOptimize(
        optimizeRequest({ prompt: "一只猫" }),
        context(http, { OPT_TOTAL_BUDGET_MS: "4000" }, now)
      )
    ).rejects.toMatchObject({ code: "OPT_UPSTREAM_FAILED" });
    expect(httpCalls).toHaveLength(0);
  });

  it("extracts optimized content from alternative response shapes", async () => {
    const cases: Array<[unknown, string]> = [
      [{ choices: [{ message: { content: ["a", { text: "b" }, { nope: 1 }, 7] } }] }, "ab"],
      [{ choices: [{ text: "direct" }] }, "direct"],
      [{ choices: [{ message: "not-an-object", text: "top-level" }] }, "top-level"],
      [{ choices: [{ message: {}, text: "choice-level" }] }, "choice-level"],
    ];
    for (const [body, expected] of cases) {
      const { http } = makeHttp(() => ({ body }));
      const response = await handleOptimize(
        optimizeRequest({ prompt: "一只猫", model: pin }),
        context(http)
      );
      expect(response.status).toBe(200);
      expect(((await response.json()) as { prompt: string }).prompt).toContain(expected);
    }
  });

  it("rejects empty or malformed choices with OPT_BAD_RESPONSE", async () => {
    for (const body of [{ choices: [] }, { choices: [null] }, { choices: "nope" }, null, "text"]) {
      const { http } = makeHttp(() => ({ body }));
      await expect(
        handleOptimize(optimizeRequest({ prompt: "一只猫", model: pin }), context(http))
      ).rejects.toMatchObject({ code: "OPT_BAD_RESPONSE" });
    }
  });

  it("reports upstream error details from JSON and non-JSON bodies", async () => {
    const bodies: Array<[unknown, string]> = [
      [{ error: "string-error" }, "string-error"],
      [{ error: { message: "object-error" } }, "object-error"],
      [{ message: "top-message" }, "top-message"],
      [{ error: { nope: true } }, "500"],
      ["plain text error", "500"],
    ];
    for (const [body, expected] of bodies) {
      const { http } = makeHttp(() => ({ status: 500, body }));
      let caught: { details?: string } | undefined;
      try {
        await handleOptimize(optimizeRequest({ prompt: "一只猫", model: pin }), context(http));
      } catch (error) {
        caught = error as { details?: string };
      }
      expect(caught?.details ?? "").toContain(expected);
    }
  });

  it("maps transport errors, nested codes and timeout shapes", async () => {
    const errors: Array<unknown> = [
      "plain-string-error",
      { code: "ECONNRESET", message: "connection reset" },
      { errors: [{ code: "NESTED_CODE" }] },
      { code: "ABORTED", message: "cancelled" },
      { code: "TIMEOUT", message: "too slow" },
      { name: "TimeoutError", message: "named timeout" },
    ];
    for (const thrown of errors) {
      const { http } = makeHttp(() => ({ error: thrown as Error }));
      await expect(
        handleOptimize(optimizeRequest({ prompt: "一只猫", model: pin }), context(http))
      ).rejects.toMatchObject({ code: "OPT_UPSTREAM_FAILED" });
    }
  });
});
