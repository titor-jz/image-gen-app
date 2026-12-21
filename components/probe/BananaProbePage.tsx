"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { CopyButton } from "@/components/controls/CopyButton";
import { ProbeResultCard } from "@/components/probe/ProbeResultCard";
import { useRuntime } from "@/components/app/EngineProvider";
import { buildApiHeaders } from "@/lib/client/headers";
import type { BananaProbeResult, BananaProbeStep } from "@/lib/server/probe";
import { base64ToBlob } from "@/lib/client/images";
import { measureAlpha, type AlphaMeasurement } from "@/lib/client/probe-alpha";
import { useConfigStore } from "@/lib/client/state";

const STEPS: Array<{ id: BananaProbeStep; label: string; hint: string; cost: string }> = [
  { id: "models", label: "① 列模型", hint: "只读 /models，不生成图片", cost: "免费" },
  { id: "image", label: "② 基础生图", hint: "验证模型 id 与 /images/generations", cost: "1 张" },
  { id: "transparent", label: "③ 透明背景", hint: "带 background=transparent，看 alpha 通道", cost: "1 张" },
  { id: "chat", label: "④ Chat 通道", hint: "/chat/completions + modalities", cost: "1 张" },
  { id: "gemini", label: "⑤ Gemini 原生", hint: "/v1beta/models/{model}:generateContent", cost: "1 张" },
];

const MODEL_PRESETS = ["gemini-nano-banana-3", "gemini-nano-banana-2.1"];

function buildReport(
  model: string,
  baseUrl: string,
  results: Partial<Record<BananaProbeStep, BananaProbeResult>>,
  alpha: Partial<Record<BananaProbeStep, AlphaMeasurement>>
): { at: string; model: string; baseUrl: string; results: Record<string, unknown> } {
  const byStep: Record<string, unknown> = {};
  for (const step of STEPS) {
    const result = results[step.id];
    if (!result) continue;
    byStep[step.id] = {
      ok: result.ok,
      status: result.status,
      ms: result.ms,
      detail: result.detail,
      errorText: result.errorText,
      modelCount: result.modelCount,
      candidates: result.candidates,
      alpha: alpha[step.id],
    };
  }
  return { at: new Date().toISOString(), model, baseUrl, results: byStep };
}

export function BananaProbePage(): React.ReactElement {
  const { runtime, ready, initError } = useRuntime();
  const profiles = useConfigStore((state) => state.profiles);
  const activeId = useConfigStore((state) => state.activeId);
  const activeProfile = profiles.find((profile) => profile.id === activeId) ?? null;
  const apiKey = activeProfile?.apiKey.trim() ?? "";
  const baseUrl = activeProfile?.baseUrl.trim() ?? "";

  const [model, setModel] = useState(MODEL_PRESETS[0]);
  const [results, setResults] = useState<Partial<Record<BananaProbeStep, BananaProbeResult>>>({});
  const [alpha, setAlpha] = useState<Partial<Record<BananaProbeStep, AlphaMeasurement>>>({});
  const [running, setRunning] = useState<BananaProbeStep | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const controllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
    };
  }, []);

  const executed = STEPS.filter((step) => results[step.id]).map((step) => step.id);
  const reportText = JSON.stringify(buildReport(model, baseUrl, results, alpha), null, 2);

  async function run(step: BananaProbeStep) {
    if (inFlightRef.current) return;
    if (!runtime || !activeProfile || !apiKey) {
      setError("当前节点没有 API Key，请先在设置里配置。");
      return;
    }
    inFlightRef.current = true;
    setRunning(step);
    setError(null);
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      const response = await runtime.fetch("/api/banana/probe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...buildApiHeaders(activeProfile),
        },
        body: JSON.stringify({ step, model: model.trim() }),
        signal: controller.signal,
      });
      let json: unknown = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }
      if (!mountedRef.current || controllerRef.current !== controller) return;
      if (!response.ok) {
        const payload = json as { error?: { message?: string } } | null;
        setError(payload?.error?.message || `请求失败（HTTP ${response.status}）`);
        return;
      }
      const result = json as BananaProbeResult;
      setResults((prev) => ({ ...prev, [step]: result }));
      const mime = result.mime ?? "";
      if (result.b64 && mime.startsWith("image/") && mime !== "image/svg+xml") {
        const blob = base64ToBlob(result.b64, mime);
        const info = await measureAlpha(blob, mime);
        if (!mountedRef.current || controllerRef.current !== controller) return;
        if (info) setAlpha((prev) => ({ ...prev, [step]: info }));
      }
    } catch (err) {
      if (!mountedRef.current || controllerRef.current !== controller) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      inFlightRef.current = false;
      if (mountedRef.current) setRunning(null);
    }
  }

  if (!ready || !runtime) {
    if (initError) {
      return (
        <main className="mx-auto w-full max-w-3xl space-y-5 px-4 py-8">
          <p role="alert" className="text-sm text-destructive">{initError}</p>
        </main>
      );
    }
    return (
      <main className="mx-auto w-full max-w-3xl space-y-5 px-4 py-8">
        <div role="status">正在加载…</div>
      </main>
    );
  }

  const shownError = error ?? (!apiKey ? "当前节点没有 API Key，请先在设置里配置。" : null);

  return (
    <main className="mx-auto w-full max-w-3xl space-y-5 px-4 py-8">
      <header className="space-y-1">
        <Link href="/" className="text-xs text-muted-foreground underline">
          ← 返回生图
        </Link>
        <h1 className="text-xl font-semibold">香蕉能力探测</h1>
        <p className="text-sm text-muted-foreground">
          先确认你的中转支持哪条通道，再决定香蕉模式做哪些功能。每一步单独发起，失败不自动重试。
        </p>
      </header>

      <section className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="text-xs text-muted-foreground">
          当前节点：{activeProfile?.name || "未命名"}
          {baseUrl ? ` · ${baseUrl}` : " · 未配置 Base URL"}
        </div>
        <label className="block space-y-1">
          <span className="text-sm font-medium">模型 id</span>
          <input
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder="gemini-nano-banana-3"
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary/30"
          />
          <span className="flex flex-wrap gap-2 pt-1">
            {MODEL_PRESETS.map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => setModel(id)}
                className={`rounded-full border px-2.5 py-1 text-xs ${
                  model === id ? "border-primary bg-primary/10" : "border-border hover:bg-muted"
                }`}
              >
                {id}
              </button>
            ))}
          </span>
        </label>
        <div className="grid gap-2 sm:grid-cols-2">
          {STEPS.map((step) => (
            <button
              key={step.id}
              type="button"
              onClick={() => void run(step.id)}
              disabled={running !== null || !apiKey}
              className="rounded-lg border border-border px-3 py-2 text-left transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="block text-sm font-medium">
                {step.label}
                {running === step.id ? " · 进行中…" : ""}
              </span>
              <span className="block text-xs text-muted-foreground">
                {step.hint} · {step.cost}
              </span>
            </button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          ②–⑤ 会真实生成图片并消耗节点额度；每一步最多一张，不会循环调用。
        </p>
        {shownError && <p className="text-sm text-destructive">{shownError}</p>}
        {executed.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton label="复制报告" copiedLabel="已复制" text={reportText} />
          </div>
        )}
      </section>

      {STEPS.filter((step) => results[step.id]).map((step) => {
        const result = results[step.id];
        if (!result) return null;
        return (
          <ProbeResultCard
            key={step.id}
            step={step}
            result={result}
            alpha={alpha[step.id]}
            onPickModel={setModel}
          />
        );
      })}
    </main>
  );
}
