"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { buildApiHeaders } from "@/lib/api-headers";
import { useApiConfig } from "@/lib/api-config-context";
import type { BananaProbeResult, BananaProbeStep } from "@/lib/banana/types";

interface AlphaInfo {
  width: number;
  height: number;
  transparentRatio: number;
}

const STEPS: Array<{ id: BananaProbeStep; label: string; hint: string; cost: string }> = [
  {
    id: "models",
    label: "① 列模型",
    hint: "只读 /models，不生成图片",
    cost: "免费",
  },
  {
    id: "image",
    label: "② 基础生图",
    hint: "验证模型 id 与 /images/generations",
    cost: "1 张",
  },
  {
    id: "transparent",
    label: "③ 透明背景",
    hint: "带 background=transparent，看 alpha 通道",
    cost: "1 张",
  },
  {
    id: "chat",
    label: "④ Chat 通道",
    hint: "/chat/completions + modalities",
    cost: "1 张",
  },
  {
    id: "gemini",
    label: "⑤ Gemini 原生",
    hint: "/v1beta/models/{model}:generateContent",
    cost: "1 张",
  },
];

const MODEL_PRESETS = ["gemini-nano-banana-3", "gemini-nano-banana-2.1"];

const CHECKERBOARD = {
  backgroundImage:
    "linear-gradient(45deg, #d4d4d8 25%, transparent 25%), linear-gradient(-45deg, #d4d4d8 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #d4d4d8 75%), linear-gradient(-45deg, transparent 75%, #d4d4d8 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
} as const;

function extensionOf(mime: string): string {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/svg+xml") return "svg";
  return mime.split("/")[1] || "png";
}

async function analyzeAlpha(b64: string, mime: string): Promise<AlphaInfo> {
  const bytes = Uint8Array.from(atob(b64), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("canvas 不可用");
  context.drawImage(bitmap, 0, 0);
  bitmap.close?.();

  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  let transparent = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) transparent += 1;
  }
  return {
    width: canvas.width,
    height: canvas.height,
    transparentRatio: transparent / (canvas.width * canvas.height),
  };
}

export default function BananaProbePage() {
  const { apiKey, baseUrl, proxyUrl, activeProfile } = useApiConfig();
  const [model, setModel] = useState(MODEL_PRESETS[0]);
  const [results, setResults] = useState<Partial<Record<BananaProbeStep, BananaProbeResult>>>({});
  const [alpha, setAlpha] = useState<Partial<Record<BananaProbeStep, AlphaInfo>>>({});
  const [running, setRunning] = useState<BananaProbeStep | null>(null);
  const [error, setError] = useState<string | null>(null);

  const executed = useMemo(
    () => STEPS.filter((step) => results[step.id]).map((step) => step.id),
    [results]
  );

  async function run(step: BananaProbeStep) {
    if (!apiKey) {
      setError("当前节点没有 API Key，请先在设置里配置。");
      return;
    }
    setRunning(step);
    setError(null);
    try {
      const response = await fetch("/api/banana/probe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...buildApiHeaders({ apiKey, baseUrl, proxyUrl }),
        },
        body: JSON.stringify({ step, model: model.trim() }),
      });
      const json: unknown = await response.json();
      if (!response.ok) {
        const payload = json as { error?: { message?: string } };
        setError(payload.error?.message || `请求失败（HTTP ${response.status}）`);
        return;
      }

      const result = json as BananaProbeResult;
      setResults((prev) => ({ ...prev, [step]: result }));
      if (result.b64 && result.mime?.startsWith("image/") && result.mime !== "image/svg+xml") {
        const info = await analyzeAlpha(result.b64, result.mime).catch(() => null);
        if (info) setAlpha((prev) => ({ ...prev, [step]: info }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(null);
    }
  }

  function copyReport() {
    const report = {
      at: new Date().toISOString(),
      model,
      baseUrl,
      results: Object.fromEntries(
        Object.entries(results).map(([step, result]) => [
          step,
          {
            ok: result?.ok,
            status: result?.status,
            ms: result?.ms,
            detail: result?.detail,
            errorText: result?.errorText,
            modelCount: result?.modelCount,
            candidates: result?.candidates,
            alpha: alpha[step as BananaProbeStep],
          },
        ])
      ),
    };
    void navigator.clipboard.writeText(JSON.stringify(report, null, 2));
  }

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
        {error && <p className="text-sm text-destructive">{error}</p>}
        {executed.length > 0 && (
          <button
            type="button"
            onClick={copyReport}
            className="rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground"
          >
            复制报告
          </button>
        )}
      </section>

      {STEPS.filter((step) => results[step.id]).map((step) => {
        const result = results[step.id];
        if (!result) return null;
        const info = alpha[step.id];
        const preview = result.b64 ? `data:${result.mime};base64,${result.b64}` : null;
        return (
          <section key={step.id} className="space-y-3 rounded-xl border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">{step.label}</h2>
              <span
                className={`text-xs font-medium ${result.ok ? "text-emerald-600" : "text-destructive"}`}
              >
                {result.ok ? "通过" : "未通过"}
                {result.status ? ` · HTTP ${result.status}` : ""}
                {result.ms ? ` · ${result.ms}ms` : ""}
              </span>
            </div>
            <p className="break-all text-xs text-muted-foreground">{result.url}</p>
            {result.detail && <p className="text-sm">{result.detail}</p>}
            {result.errorText && (
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-2 text-xs">
                {result.errorText}
              </pre>
            )}
            {result.candidates && result.candidates.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {result.candidates.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setModel(id)}
                    className="rounded-full border border-border px-2.5 py-1 text-xs hover:bg-muted"
                  >
                    {id}
                  </button>
                ))}
              </div>
            )}
            {result.modelCount !== undefined && (
              <p className="text-xs text-muted-foreground">上游共返回 {result.modelCount} 个模型</p>
            )}
            {preview && (
              <div className="space-y-2">
                <div className="overflow-hidden rounded-lg border border-border" style={CHECKERBOARD}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={preview}
                    alt={`${step.label} 结果`}
                    className="mx-auto max-h-72 w-full object-contain"
                  />
                </div>
                {info && (
                  <p className="text-xs text-muted-foreground">
                    {info.width}×{info.height} · 透明像素{" "}
                    {(info.transparentRatio * 100).toFixed(2)}% ·{" "}
                    {info.transparentRatio > 0.01
                      ? "有透明通道"
                      : "完全不透明（参数可能被忽略）"}
                  </p>
                )}
                <a
                  href={preview}
                  download={`banana-probe-${step.id}.${extensionOf(result.mime || "image/png")}`}
                  className="text-xs underline"
                >
                  下载原图
                </a>
              </div>
            )}
          </section>
        );
      })}
    </main>
  );
}
