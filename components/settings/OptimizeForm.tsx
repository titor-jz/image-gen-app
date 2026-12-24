"use client";

import * as React from "react";
import { toast } from "sonner";
import { SecretInput } from "@/components/controls/SecretInput";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { buildApiHeaders } from "@/lib/client/headers";
import { resolveOptimizeEndpoint } from "@/lib/client/optimize";
import { useConfigStore } from "@/lib/client/state";
import { EMPTY_OPTIMIZE_CONFIG, type OptimizeConfig } from "@/lib/client/storage";

const MODEL_DEBOUNCE_MS = 300;
const MODEL_TIMEOUT_MS = 10_000;

export function normalizeOptimizeDraft(draft: OptimizeConfig): OptimizeConfig {
  const baseUrl = draft.baseUrl.trim();
  const apiKey = draft.apiKey.trim();
  const model = draft.model.trim();
  const proxyUrl = draft.proxyUrl.trim();
  if (!baseUrl && !apiKey && !model && !proxyUrl) return { ...EMPTY_OPTIMIZE_CONFIG };
  return { baseUrl, apiKey, model, proxyUrl };
}

export function optimizeDraftDirty(draft: OptimizeConfig, saved: OptimizeConfig): boolean {
  return draft.baseUrl.trim() !== saved.baseUrl.trim()
    || draft.apiKey.trim() !== saved.apiKey.trim()
    || draft.model.trim() !== saved.model.trim()
    || draft.proxyUrl.trim() !== saved.proxyUrl.trim();
}

function readChatModelIds(payload: unknown): string[] | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as { models?: unknown; source?: unknown };
  if (record.source === "fallback") return null;
  if (!Array.isArray(record.models)) return null;
  const ids: string[] = [];
  for (const item of record.models) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id) ids.push(id);
      continue;
    }
    if (item && typeof item === "object") {
      const id = (item as { id?: unknown }).id;
      if (typeof id === "string" && id.trim()) ids.push(id.trim());
    }
  }
  return Array.from(new Set(ids));
}

async function loadChatModels(
  endpoint: { baseUrl: string; apiKey: string; proxyUrl?: string },
  signal: AbortSignal,
): Promise<string[] | null> {
  try {
    const response = await fetch("/api/models?type=chat", {
      method: "GET",
      headers: buildApiHeaders(endpoint),
      signal,
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    return readChatModelIds(payload);
  } catch {
    return null;
  }
}

export type OptimizeFormProps = {
  draft: OptimizeConfig;
  saved: OptimizeConfig;
  onChange: (next: OptimizeConfig) => void;
};

export function OptimizeForm({ draft, saved, onChange }: OptimizeFormProps) {
  const formId = React.useId();
  const profiles = useConfigStore((state) => state.profiles);
  const activeId = useConfigStore((state) => state.activeId);
  const saveOptimizeConfig = useConfigStore((state) => state.saveOptimizeConfig);
  const [chatModels, setChatModels] = React.useState<string[]>([]);
  const [chatNotice, setChatNotice] = React.useState("");
  const [savedFlash, setSavedFlash] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const requestSeq = React.useRef(0);
  const savedTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const endpoint = resolveOptimizeEndpoint(draft, profiles, activeId);
  const endpointBaseUrl = endpoint?.baseUrl.trim() ?? "";
  const endpointApiKey = endpoint?.apiKey.trim() ?? "";
  const endpointProxyUrl = endpoint?.proxyUrl.trim() ?? "";

  React.useEffect(() => {
    if (!endpointBaseUrl || !endpointApiKey) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setChatModels([]);
      setChatNotice("");
      return;
    }
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    setChatModels([]);
    setChatNotice("");
    const target = { baseUrl: endpointBaseUrl, apiKey: endpointApiKey, proxyUrl: endpointProxyUrl };
    const debounce = setTimeout(() => {
      timeoutId = setTimeout(() => {
        if (requestSeq.current === seq) requestSeq.current += 1;
        controller.abort();
      }, MODEL_TIMEOUT_MS);
      void loadChatModels(target, controller.signal).then((ids) => {
        if (seq !== requestSeq.current || ids === null) return;
        setChatModels(ids);
        setChatNotice(`已从该接口取到 ${ids.length} 个对话模型`);
      });
    }, MODEL_DEBOUNCE_MS);
    return () => {
      clearTimeout(debounce);
      if (timeoutId !== null) clearTimeout(timeoutId);
      controller.abort();
      if (requestSeq.current === seq) requestSeq.current += 1;
    };
  }, [endpointBaseUrl, endpointApiKey, endpointProxyUrl]);

  React.useEffect(() => () => {
    if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
  }, []);

  function updateField<K extends keyof OptimizeConfig>(key: K, value: string) {
    onChange({ ...draft, [key]: value });
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = normalizeOptimizeDraft(draft);
    try {
      saveOptimizeConfig(next);
      onChange(next);
      setSaveError(null);
      setSavedFlash(true);
      if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => {
        savedTimerRef.current = null;
        setSavedFlash(false);
      }, 2000);
    } catch (error) {
      if (savedTimerRef.current !== null) { clearTimeout(savedTimerRef.current); savedTimerRef.current = null; }
      setSavedFlash(false);
      const description = error instanceof Error ? error.message : String(error);
      toast.error("保存设置失败", { description });
      setSaveError(description);
    }
  }

  const datalistId = `${formId}-chat-models`;
  const dirty = optimizeDraftDirty(draft, saved);
  return (
    <form className="flex min-w-0 flex-col gap-3" onSubmit={handleSubmit}>
      <p className="text-xs text-muted-foreground">留空则使用当前生图节点；此配置只用于「优化提示词」，不影响生图。</p>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${formId}-base-url`} className="text-xs font-medium leading-none text-foreground">Base URL</label>
        <Input id={`${formId}-base-url`} value={draft.baseUrl} placeholder="https://…/v1（对话模型所在的接口）" onChange={(e) => updateField("baseUrl", e.target.value)} />
      </div>
      <SecretInput id={`${formId}-api-key`} label="API Key" value={draft.apiKey} placeholder="sk-…" onChange={(value) => updateField("apiKey", value)} />
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${formId}-model`} className="text-xs font-medium leading-none text-foreground">模型（可选）</label>
        <Input id={`${formId}-model`} list={datalistId} value={draft.model} placeholder="如 deepseek-v4-flash-0731；留空由服务端自动挑" onChange={(e) => updateField("model", e.target.value)} />
        <datalist id={datalistId}>
          {chatModels.map((id) => <option key={id} value={id} />)}
        </datalist>
        {chatNotice ? <p className="text-xs text-muted-foreground" title={chatNotice}>{chatNotice}</p> : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${formId}-proxy-url`} className="text-xs font-medium leading-none text-foreground">代理 URL（可选）</label>
        <Input id={`${formId}-proxy-url`} value={draft.proxyUrl} placeholder="如：http://127.0.0.1:7897" onChange={(e) => updateField("proxyUrl", e.target.value)} />
      </div>
      {saveError ? <p role="alert" className="text-xs text-destructive">保存设置失败：{saveError}</p> : null}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={!dirty}>保存</Button>
        {savedFlash ? <span role="status" className="text-xs text-emerald-600">已保存</span> : null}
      </div>
    </form>
  );
}
