"use client";

import { useMemo } from "react";
import type { BananaProbeResult, BananaProbeStep } from "@/lib/banana/types";
import { base64ToBlob, downloadBlob, extOf } from "@/lib/client/images";
import type { AlphaMeasurement } from "@/lib/client/probe-alpha";
import { useObjectUrl } from "@/lib/client/use-object-url";

export type ProbeStep = { id: BananaProbeStep; label: string };

const CHECKERBOARD = {
  backgroundImage:
    "linear-gradient(45deg, #d4d4d8 25%, transparent 25%), linear-gradient(-45deg, #d4d4d8 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #d4d4d8 75%), linear-gradient(-45deg, transparent 75%, #d4d4d8 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
} as const;

export function ProbeResultCard({
  step,
  result,
  alpha,
  onPickModel,
}: {
  step: ProbeStep;
  result: BananaProbeResult;
  alpha?: AlphaMeasurement;
  onPickModel: (model: string) => void;
}): React.ReactElement {
  const blob = useMemo(
    () => (result.b64 ? base64ToBlob(result.b64, result.mime || "image/png") : null),
    [result.b64, result.mime]
  );
  const preview = useObjectUrl(blob);
  const mime = result.mime || "image/png";

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{step.label}</h2>
        <span className={`text-xs font-medium ${result.ok ? "text-emerald-600" : "text-destructive"}`}>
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
              onClick={() => onPickModel(id)}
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
      {blob && (
        <div className="flex flex-wrap items-start gap-3">
          <div
            className="min-w-0 flex-1 overflow-hidden rounded-lg border border-border"
            style={CHECKERBOARD}
          >
            {preview && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={preview}
                alt={`${step.label} 结果`}
                className="mx-auto max-h-72 w-full object-contain"
              />
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => downloadBlob(blob, `banana-probe-${step.id}.${extOf(mime)}`)}
              className="text-xs underline"
            >
              下载原图
            </button>
          </div>
        </div>
      )}
      {alpha && (
        <p className="text-xs text-muted-foreground">
          {alpha.width}×{alpha.height} · 透明像素 {(alpha.transparentRatio * 100).toFixed(2)}% ·{" "}
          {alpha.transparentRatio > 0.01 ? "有透明通道" : "完全不透明（参数可能被忽略）"}
        </p>
      )}
    </section>
  );
}
