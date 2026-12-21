// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineProvider } from "@/components/app/EngineProvider";
import { BananaProbePage } from "@/components/probe/BananaProbePage";
import type { BananaProbeResult } from "@/lib/banana/types";
import { resetStoresForTests, useConfigStore } from "@/lib/client/state";
import type { ApiProfile } from "@/lib/client/storage";
import { createFakeRuntime, type FakeRuntime } from "@/tests/helpers/fake-runtime";

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toastMock }));

const measureAlphaMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client/probe-alpha", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/probe-alpha")>();
  return { ...actual, measureAlpha: measureAlphaMock };
});

const PROFILE: ApiProfile = {
  id: "p1",
  name: "测试节点",
  baseUrl: "https://relay.example/v1",
  apiKey: "sk-test",
  proxyUrl: "",
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderProbe(runtime: FakeRuntime = createFakeRuntime()) {
  return render(
    <EngineProvider runtime={runtime}>
      <BananaProbePage />
    </EngineProvider>
  );
}

async function waitForReady(): Promise<void> {
  await screen.findByRole("heading", { name: "香蕉能力探测" });
}

function stepButton(label: string): HTMLButtonElement {
  return screen.getByRole("button", { name: new RegExp(label) }) as HTMLButtonElement;
}

const PNG_RESULT: BananaProbeResult = {
  step: "transparent",
  ok: true,
  status: 200,
  url: "https://relay.example/v1/images/generations",
  ms: 321,
  detail: "透明背景已返回 1 张图片",
  b64: "iVBORw0KGgo=",
  mime: "image/png",
};

let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetStoresForTests();
  useConfigStore.setState({ hydrated: true, profiles: [PROFILE], activeId: "p1" });
  measureAlphaMock.mockReset();
  measureAlphaMock.mockResolvedValue({ width: 512, height: 512, transparentRatio: 0.25 });
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("BananaProbePage", () => {
  it("[UI-24] double-clicking step ② issues one fetch; other steps stay blocked while running", async () => {
    const runtime = createFakeRuntime();
    const pending = deferred<Response>();
    runtime.fetchMock.mockReturnValue(pending.promise);
    renderProbe(runtime);
    await waitForReady();

    const step2 = stepButton("② 基础生图");
    fireEvent.click(step2);
    fireEvent.click(step2);
    fireEvent.click(stepButton("③ 透明背景"));

    expect(runtime.fetchMock).toHaveBeenCalledTimes(1);
    expect(stepButton("② 基础生图 · 进行中…")).toBe(step2);
    expect(stepButton("③ 透明背景").disabled).toBe(true);

    const [url, init] = runtime.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/banana/probe");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ step: "image", model: "gemini-nano-banana-3" });
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["x-api-key"]).toBe("sk-test");
    expect(headers["x-base-url"]).toBe("https://relay.example/v1");
    expect(init.signal).toBeInstanceOf(AbortSignal);

    await act(async () => {
      pending.resolve(
        response({
          step: "image",
          ok: true,
          status: 200,
          url: "https://relay.example/v1/images/generations",
          ms: 42,
          detail: "已返回 1 张图片",
        })
      );
      await pending.promise;
    });

    await waitFor(() => expect(screen.queryByRole("button", { name: /进行中/ })).toBeNull());
    expect(step2.disabled).toBe(false);
    expect(screen.getByRole("heading", { name: "② 基础生图" })).toBeTruthy();
    expect(screen.getByText("通过 · HTTP 200 · 42ms")).toBeTruthy();
    expect(screen.getByText("已返回 1 张图片")).toBeTruthy();
  });

  it("[UI-24] aborts the request signal on unmount and ignores a late rejection", async () => {
    const runtime = createFakeRuntime();
    const pending = deferred<Response>();
    let signal: AbortSignal | undefined;
    runtime.fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return pending.promise;
    });
    const view = renderProbe(runtime);
    await waitForReady();
    fireEvent.click(stepButton("② 基础生图"));

    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    view.unmount();
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      pending.reject(new Error("late failure after unmount"));
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it("[UI-24] renders result details, preview, alpha copy and the download button", async () => {
    const runtime = createFakeRuntime();
    runtime.fetchMock.mockResolvedValue(response(PNG_RESULT));
    renderProbe(runtime);
    await waitForReady();
    fireEvent.click(stepButton("③ 透明背景"));

    await waitFor(() => expect(measureAlphaMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("heading", { name: "③ 透明背景" })).toBeTruthy();
    expect(screen.getByText("通过 · HTTP 200 · 321ms")).toBeTruthy();
    expect(screen.getByText("https://relay.example/v1/images/generations")).toBeTruthy();
    expect(screen.getByText("透明背景已返回 1 张图片")).toBeTruthy();
    expect(await screen.findByAltText("③ 透明背景 结果")).toBeTruthy();
    expect(await screen.findByText("512×512 · 透明像素 25.00% · 有透明通道")).toBeTruthy();
    expect(screen.getByRole("button", { name: "下载原图" })).toBeTruthy();

    const [blob, mime] = measureAlphaMock.mock.calls[0] as [Blob, string];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("image/png");
    expect(mime).toBe("image/png");
    expect(runtime.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("[UI-24] says opaque when transparency is negligible", async () => {
    measureAlphaMock.mockResolvedValue({ width: 1024, height: 1024, transparentRatio: 0.005 });
    const runtime = createFakeRuntime();
    runtime.fetchMock.mockResolvedValue(response(PNG_RESULT));
    renderProbe(runtime);
    await waitForReady();
    fireEvent.click(stepButton("③ 透明背景"));

    expect(await screen.findByText("1024×1024 · 透明像素 0.50% · 完全不透明（参数可能被忽略）")).toBeTruthy();
  });

  it("[UI-24] skips alpha measurement for SVG results", async () => {
    const runtime = createFakeRuntime();
    runtime.fetchMock.mockResolvedValue(
      response({ ...PNG_RESULT, b64: "PHN2Zy8+", mime: "image/svg+xml" })
    );
    renderProbe(runtime);
    await waitForReady();
    fireEvent.click(stepButton("③ 透明背景"));

    expect(await screen.findByRole("heading", { name: "③ 透明背景" })).toBeTruthy();
    await waitFor(() => expect(runtime.fetchMock).toHaveBeenCalledTimes(1));
    expect(measureAlphaMock).not.toHaveBeenCalled();
  });

  it("[UI-24] copies the report JSON with at/model/baseUrl/results+alpha and marks data-copied", async () => {
    const runtime = createFakeRuntime();
    runtime.fetchMock.mockResolvedValue(response(PNG_RESULT));
    renderProbe(runtime);
    await waitForReady();
    fireEvent.click(stepButton("③ 透明背景"));

    const copy = await screen.findByRole("button", { name: "复制报告" });
    expect(copy.getAttribute("data-copied")).toBe("false");
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.click(copy);

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const report = JSON.parse(writeText.mock.calls[0][0] as string) as {
      at: string;
      model: string;
      baseUrl: string;
      results: Record<string, { ok: boolean; status: number; ms: number; alpha?: unknown }>;
    };
    expect(report.model).toBe("gemini-nano-banana-3");
    expect(report.baseUrl).toBe("https://relay.example/v1");
    expect(Number.isNaN(Date.parse(report.at))).toBe(false);
    expect(report.results.transparent).toMatchObject({
      ok: true,
      status: 200,
      ms: 321,
      detail: "透明背景已返回 1 张图片",
      alpha: { width: 512, height: 512, transparentRatio: 0.25 },
    });
    await waitFor(() => expect(copy.getAttribute("data-copied")).toBe("true"));
  });

  it("[UI-26] wraps the page in max-w-3xl and result rows in flex-wrap", async () => {
    const runtime = createFakeRuntime();
    runtime.fetchMock.mockResolvedValue(response(PNG_RESULT));
    renderProbe(runtime);
    await waitForReady();

    const main = document.querySelector("main");
    expect(main?.className).toContain("max-w-3xl");
    expect(main?.className).toContain("space-y-5");

    fireEvent.click(stepButton("③ 透明背景"));
    const img = await screen.findByAltText("③ 透明背景 结果");
    const imageRow = img.parentElement?.parentElement;
    expect(imageRow?.className).toContain("flex-wrap");
    const download = screen.getByRole("button", { name: "下载原图" });
    expect(download.parentElement?.className).toContain("flex-wrap");
    expect(document.querySelector(".flex.flex-wrap.items-center.gap-2")).toBeTruthy();
  });

  it("[UI-24] shows the error envelope message and unlocks the buttons", async () => {
    const runtime = createFakeRuntime();
    runtime.fetchMock.mockResolvedValue(response({ error: { message: "上游通道不可用" } }, 400));
    renderProbe(runtime);
    await waitForReady();
    fireEvent.click(stepButton("② 基础生图"));

    expect(await screen.findByText("上游通道不可用")).toBeTruthy();
    expect(stepButton("② 基础生图").disabled).toBe(false);
    expect(screen.queryByRole("button", { name: /进行中/ })).toBeNull();
  });

  it("[UI-24] falls back to the HTTP status when there is no error envelope", async () => {
    const runtime = createFakeRuntime();
    runtime.fetchMock.mockResolvedValue(new Response("<html>oops</html>", { status: 500 }));
    renderProbe(runtime);
    await waitForReady();
    fireEvent.click(stepButton("② 基础生图"));

    expect(await screen.findByText("请求失败（HTTP 500）")).toBeTruthy();
  });

  it("[UI-24] explains the missing API key and disables every probe step", async () => {
    useConfigStore.setState({
      hydrated: true,
      profiles: [{ ...PROFILE, apiKey: "   " }],
      activeId: "p1",
    });
    const runtime = createFakeRuntime();
    renderProbe(runtime);
    await waitForReady();

    expect(screen.getByText("当前节点没有 API Key，请先在设置里配置。")).toBeTruthy();
    expect(stepButton("② 基础生图").disabled).toBe(true);
    fireEvent.click(stepButton("② 基础生图"));
    expect(runtime.fetchMock).not.toHaveBeenCalled();
  });

  it("[UI-24] uses the edited model id and candidate buttons to update the field", async () => {
    const runtime = createFakeRuntime();
    runtime.fetchMock.mockResolvedValue(
      response({
        step: "models",
        ok: true,
        status: 200,
        url: "https://relay.example/v1/models",
        ms: 12,
        modelCount: 2,
        candidates: ["gemini-nano-banana-custom", "gemini-nano-banana-2.1"],
      })
    );
    renderProbe(runtime);
    await waitForReady();
    const input = screen.getByPlaceholderText("gemini-nano-banana-3") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "  custom-model  " } });
    fireEvent.click(stepButton("① 列模型"));

    expect(await screen.findByText("上游共返回 2 个模型")).toBeTruthy();
    expect(JSON.parse(String((runtime.fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({
      step: "models",
      model: "custom-model",
    });
    fireEvent.click(screen.getByRole("button", { name: "gemini-nano-banana-2.1" }));
    expect(input.value).toBe("gemini-nano-banana-2.1");
  });

  it("[UI-24] shows an init error from EngineProvider instead of the probe form", async () => {
    const runtime = createFakeRuntime({ ready: Promise.reject(new Error("db exploded")) });
    renderProbe(runtime);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("db exploded");
  });
});