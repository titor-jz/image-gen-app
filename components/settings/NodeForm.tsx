"use client";

import * as React from "react";
import { SecretInput } from "@/components/controls/SecretInput";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { buildApiHeaders } from "@/lib/client/headers";
import type { ApiProfile } from "@/lib/client/storage";
import { getErrorMessage, parseErrorResponse } from "@/lib/core/errors";
import type { NodeKind } from "@/lib/core/rules";

export type NodeDraft = { kind: NodeKind | ""; name: string; baseUrl: string; apiKey: string; proxyUrl: string; accessToken: string; customModels: string };

export const EMPTY_NODE_DRAFT: Readonly<NodeDraft> = Object.freeze({ kind: "", name: "", baseUrl: "", apiKey: "", proxyUrl: "", accessToken: "", customModels: "" });

const TEST_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MESSAGE = "测试连接超时，请稍后重试";

export function parseCustomModels(value: string): string[] | undefined {
  const models = value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
  return models.length > 0 ? models : undefined;
}

export function nodeDraftFromProfile(profile: ApiProfile): NodeDraft {
  return {
    kind: profile.kind ?? "",
    name: profile.name ?? "",
    baseUrl: profile.baseUrl ?? "",
    apiKey: profile.apiKey ?? "",
    proxyUrl: profile.proxyUrl ?? "",
    accessToken: profile.accessToken ?? "",
    customModels: (profile.customModels ?? []).join(", "),
  };
}

export function nodeDraftDirty(draft: NodeDraft, profile: ApiProfile): boolean {
  const savedModels = JSON.stringify(profile.customModels ?? []);
  const draftModels = JSON.stringify(parseCustomModels(draft.customModels) ?? []);
  return draft.kind !== (profile.kind ?? "")
    || draft.name.trim() !== (profile.name ?? "").trim()
    || draft.baseUrl.trim() !== (profile.baseUrl ?? "").trim()
    || draft.apiKey.trim() !== (profile.apiKey ?? "").trim()
    || draft.proxyUrl.trim() !== (profile.proxyUrl ?? "").trim()
    || draft.accessToken.trim() !== (profile.accessToken ?? "").trim()
    || draftModels !== savedModels;
}

export function profileFromNodeDraft(draft: NodeDraft, id: string, existing?: ApiProfile): ApiProfile {
  const customModels = parseCustomModels(draft.customModels);
  const accessToken = draft.accessToken.trim();
  const next: ApiProfile = {
    id,
    name: draft.name.trim(),
    baseUrl: draft.baseUrl.trim(),
    apiKey: draft.apiKey.trim(),
    proxyUrl: draft.proxyUrl.trim(),
  };
  if (draft.kind) next.kind = draft.kind;
  if (accessToken) next.accessToken = accessToken;
  if (customModels) next.customModels = customModels;
  if (existing?.optimizeModel !== undefined) next.optimizeModel = existing.optimizeModel;
  return next;
}

export type NodeFormProps = {
  draft: NodeDraft;
  profile: ApiProfile | undefined;
  isNew: boolean;
  ghost: boolean;
  dirty: boolean;
  onChange: (next: NodeDraft) => void;
  onSubmit: () => void;
  onDelete: () => void;
};

export function NodeForm({ draft, profile, isNew, ghost, dirty, onChange, onSubmit, onDelete }: NodeFormProps) {
  const formId = React.useId();
  const ids = {
    kind: `${formId}-kind`,
    name: `${formId}-name`,
    baseUrl: `${formId}-base-url`,
    apiKey: `${formId}-api-key`,
    proxyUrl: `${formId}-proxy-url`,
    accessToken: `${formId}-access-token`,
    customModels: `${formId}-custom-models`,
  };
  const [testResult, setTestResult] = React.useState({ kind: "idle", message: "" });
  const [confirmingDelete, setConfirmingDelete] = React.useState(false);
  const controllerRef = React.useRef<AbortController | null>(null);
  const testTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const deleteTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = React.useRef(0);
  const kindLabel = draft.kind === "gpt" ? " GPT 节点" : draft.kind === "banana" ? "香蕉节点" : "节点"; const showKindField = !draft.kind || Boolean(profile && !profile.kind);
  const deleteLabel = draft.kind === "gpt" ? "删除 GPT 节点" : draft.kind === "banana" ? "删除香蕉节点" : "删除节点";
  const confirmDeleteLabel = draft.kind === "gpt" ? "确认删除 GPT 节点？" : draft.kind === "banana" ? "确认删除香蕉节点？" : "确认删除？";

  React.useEffect(() => () => {
    seqRef.current += 1;
    controllerRef.current?.abort();
    if (testTimerRef.current !== null) clearTimeout(testTimerRef.current);
    if (deleteTimerRef.current !== null) clearTimeout(deleteTimerRef.current);
  }, []);

  function clearTestResult() {
    seqRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    if (testTimerRef.current !== null) { clearTimeout(testTimerRef.current); testTimerRef.current = null; }
    setTestResult({ kind: "idle", message: "" });
  }

  function updateField<K extends keyof NodeDraft>(key: K, value: NodeDraft[K]) {
    onChange({ ...draft, [key]: value });
  }

  function updateCredential(key: "apiKey" | "baseUrl" | "proxyUrl", value: string) {
    clearTestResult();
    updateField(key, value);
  }

  async function handleTestConnection() {
    clearTestResult();
    const seq = seqRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    setTestResult({ kind: "testing", message: "" });
    const timeout = setTimeout(() => {
      if (seqRef.current !== seq) return;
      seqRef.current += 1;
      controller.abort();
      setTestResult({ kind: "error", message: TEST_TIMEOUT_MESSAGE });
    }, TEST_TIMEOUT_MS);
    testTimerRef.current = timeout;
    try {
      const response = await fetch("/api/test-key", {
        method: "POST",
        headers: buildApiHeaders({ apiKey: draft.apiKey, baseUrl: draft.baseUrl, proxyUrl: draft.proxyUrl }),
        signal: controller.signal,
      });
      if (seqRef.current !== seq) return;
      if (!response.ok) {
        let payload: unknown = null;
        try { payload = await response.json(); } catch { payload = null; }
        if (seqRef.current !== seq) return;
        const parsed = parseErrorResponse(payload);
        setTestResult({ kind: "error", message: getErrorMessage(parsed.code, parsed.details) });
        return;
      }
      setTestResult({ kind: "success", message: "API Key 验证通过" });
    } catch {
      if (seqRef.current !== seq || controller.signal.aborted) return;
      setTestResult({ kind: "error", message: getErrorMessage("GEN_UPSTREAM_NETWORK") });
    } finally {
      if (testTimerRef.current === timeout) { clearTimeout(timeout); testTimerRef.current = null; }
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }

  function handleDeleteClick() {
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      if (deleteTimerRef.current !== null) clearTimeout(deleteTimerRef.current);
      deleteTimerRef.current = setTimeout(() => { deleteTimerRef.current = null; setConfirmingDelete(false); }, 3000);
      return;
    }
    if (deleteTimerRef.current !== null) { clearTimeout(deleteTimerRef.current); deleteTimerRef.current = null; }
    setConfirmingDelete(false);
    onDelete();
  }

  return (
    <form
      className="flex min-w-0 flex-col gap-3"
      onSubmit={(event) => { event.preventDefault(); if (draft.kind && (isNew || dirty)) onSubmit(); }}
    >
      <h3 className="text-sm font-semibold">{isNew ? `新建${kindLabel}（未保存）` : `编辑${kindLabel}`}</h3>
      {showKindField && <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.kind} className="text-xs font-medium leading-none text-foreground">节点类型</label>
        <select id={ids.kind} value={draft.kind} onChange={(e) => updateField("kind", e.target.value as NodeKind | "")} className="h-[34px] w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring">
          <option value="">未分类（请选择）</option><option value="gpt">GPT 节点</option><option value="banana">香蕉节点</option>
        </select>
      </div>}
      {ghost ? (
        <p role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-700">该节点已被删除（可能在其他窗口操作），保存将创建为新节点</p>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.name} className="text-xs font-medium leading-none text-foreground">名称</label>
        <Input id={ids.name} value={draft.name} placeholder="如：快快API / 官方 / 备用线路" onChange={(e) => updateField("name", e.target.value)} />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.baseUrl} className="text-xs font-medium leading-none text-foreground">Base URL</label>
        <Input id={ids.baseUrl} value={draft.baseUrl} placeholder="https://api.openai.com/v1" onChange={(e) => updateCredential("baseUrl", e.target.value)} />
      </div>
      <SecretInput id={ids.apiKey} label="API Key" value={draft.apiKey} placeholder="sk-..." onChange={(value) => updateCredential("apiKey", value)} />
      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.proxyUrl} className="text-xs font-medium leading-none text-foreground">代理 URL（可选）</label>
        <Input id={ids.proxyUrl} value={draft.proxyUrl} placeholder="如：http://127.0.0.1:7897" onChange={(e) => updateCredential("proxyUrl", e.target.value)} />
        <p className="text-xs text-muted-foreground">Cloudflare Workers 忽略代理</p>
      </div>
      <SecretInput id={ids.accessToken} label="系统访问令牌（可选）" value={draft.accessToken} placeholder="在中转站「安全与访问 → 访问令牌」创建，不是 sk- 开头的生图 Key" onChange={(value) => updateField("accessToken", value)} />
      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.customModels} className="text-xs font-medium leading-none text-foreground">自定义模型（可选）</label>
        <textarea
          id={ids.customModels}
          value={draft.customModels}
          rows={2}
          placeholder="如 gpt-image-2.5-flare, gemini-3-pro-image-preview"
          onChange={(e) => updateField("customModels", e.target.value)}
          className="min-h-16 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring md:text-sm"
        />
        <p className="text-xs text-muted-foreground">把服务商真正支持的生图模型 id 填在这里（逗号分隔），保存后即可在工具栏选中。</p>
      </div>
      {testResult.kind === "success" || testResult.kind === "error" ? (
        <p
          role="status"
          aria-live="polite"
          className={testResult.kind === "success" ? "text-xs text-emerald-600" : "text-xs text-destructive"}
        >
          {testResult.message}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={testResult.kind === "testing"} onClick={() => { void handleTestConnection(); }}>
          {testResult.kind === "testing" ? "验证中..." : "测试连接"}
        </Button>
        <Button type="submit" size="sm" disabled={!draft.kind || (!isNew && !dirty)}>保存</Button>
        <Button type="button" aria-label={deleteLabel} variant="destructive" size="sm" disabled={isNew || !profile} onClick={handleDeleteClick}>
          {confirmingDelete ? confirmDeleteLabel : deleteLabel}
        </Button>
      </div>
    </form>
  );
}
