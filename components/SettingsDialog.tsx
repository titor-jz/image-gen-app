"use client";

/**
 * SettingsDialog - API 节点配置弹窗（多节点管理）
 *
 * 左侧/上方为节点列表（点击切换激活），下方为当前编辑的节点表单。
 * 行为：
 *  - 选中节点 → 加载其值到表单编辑；「保存」写回该节点
 *  - 「新建节点」→ 空表单，保存后自动激活
 *  - 「删除」→ 二次确认后删除（至少保留时可删，删空也可）
 *  - 「测试」→ 用表单当前值测试，不影响已保存配置
 */

import { useState, useEffect, useRef } from "react";
import {
  Settings,
  CheckCircle2,
  XCircle,
  Loader2,
  Plus,
  Trash2,
  Server,
  Copy,
  Check,
  Eye,
  EyeOff,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useApiConfig, type ApiProfile, type OptimizeConfig } from "@/lib/api-config-context";
import { buildApiHeaders } from "@/lib/api-headers";
import { resolveOptimizeEndpoint } from "@/lib/optimize-endpoint";
import { parseErrorResponse } from "@/lib/error-messages";

type TestStatus = "idle" | "testing" | "success" | "error";

/** 编辑态：null id 表示新建 */
interface EditState {
  id: string | null;
  name: string;
  baseUrl: string;
  apiKey: string;
  proxyUrl: string;
  /** 中转站系统访问令牌（查使用日志/费用用，不是生图 Key） */
  accessToken: string;
  /** 逗号/换行分隔的自定义模型 id（文本态） */
  customModelsText: string;
}

const EMPTY_EDIT: EditState = {
  id: null,
  name: "",
  baseUrl: "",
  apiKey: "",
  proxyUrl: "",
  accessToken: "",
  customModelsText: "",
};

function toEdit(p: ApiProfile): EditState {
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    proxyUrl: p.proxyUrl,
    accessToken: p.accessToken ?? "",
    customModelsText: (p.customModels ?? []).join(", "),
  };
}

/** 文本 → 模型 id 数组（按逗号/顿号/换行/空格切分，去重去空） */
function parseCustomModels(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[,，、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];
}

/** 密钥输入框：可显隐、可一键复制（移动端 WebView 无系统级复制入口时的兜底） */
function SecretInput({
  id,
  value,
  onChange,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <Input
        id={id}
        type={show ? "text" : "password"}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="pr-16"
      />
      <div className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center">
        <Button
          variant="ghost"
          size="icon"
          type="button"
          className="h-7 w-7"
          onClick={async () => {
            if (!value) return;
            try {
              await navigator.clipboard.writeText(value);
            } catch {
              // 旧 WebView 无 clipboard API：退回 execCommand
              const ta = document.createElement("textarea");
              ta.value = value;
              document.body.appendChild(ta);
              ta.select();
              document.execCommand("copy");
              ta.remove();
            }
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          aria-label="复制 API Key"
          title="复制"
        >
          {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          type="button"
          className="h-7 w-7"
          onClick={() => setShow((v) => !v)}
          aria-label={show ? "隐藏 API Key" : "显示 API Key"}
          title={show ? "隐藏" : "显示"}
        >
          {show ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
        </Button>
      </div>
    </div>
  );
}

export function SettingsDialog({
  open: openProp,
  onOpenChange,
}: {
  /** 受控模式：移动端把「设置弹窗开着」纳入返回键层级；不传 = 自管理（桌面） */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
} = {}) {
  const {
    profiles, activeId, saveProfile, removeProfile, setActiveId,
    optimizeConfig, saveOptimizeConfig,
  } = useApiConfig();

  const [internalOpen, setInternalOpen] = useState(false);
  const dialogOpen = openProp ?? internalOpen;
  const setDialogOpen = (v: boolean) => {
    if (openProp === undefined) setInternalOpen(v);
    onOpenChange?.(v);
  };
  // 编辑态（本地草稿，不直接持久化）
  const [edit, setEdit] = useState<EditState>(EMPTY_EDIT);
  // 列表中选中的节点（= 正在编辑的对象；与激活项独立）
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const [testStatus, setTestStatus] = useState<TestStatus>("idle");
  const [testMessage, setTestMessage] = useState("");

  // ---- 提示词优化接口：独立配置（自己填 Base URL / Key / 模型，保存后生效） ----
  const [optDraft, setOptDraft] = useState<OptimizeConfig>(optimizeConfig);
  const [optSaved, setOptSaved] = useState(false);
  /** 弹窗内分区：生图节点（默认）/ 提示词优化——互不打断 */
  const [settingsTab, setSettingsTab] = useState<"nodes" | "optimize">("nodes");

  // 打开弹窗时同步一次；外部（跨标签页）保存不覆盖正在输入的值
  const syncedOptimizeRef = useRef(false);
  useEffect(() => {
    if (!dialogOpen) {
      syncedOptimizeRef.current = false;
      return;
    }
    if (syncedOptimizeRef.current) return;
    syncedOptimizeRef.current = true;
    setOptDraft(optimizeConfig);
  }, [dialogOpen, optimizeConfig]);

  const patchOptDraft = (patch: Partial<OptimizeConfig>) => {
    setOptDraft((prev) => ({ ...prev, ...patch }));
    setOptSaved(false);
  };

  const handleSaveOptimize = () => {
    saveOptimizeConfig(optDraft);
    setOptSaved(true);
  };

  // 模型下拉取"当前生效接口"的对话模型（已保存的配置优先，否则当前生图节点）
  const effectiveOptimize = resolveOptimizeEndpoint(optimizeConfig, profiles, activeId);
  const optBase = effectiveOptimize?.baseUrl ?? "";
  const optKey = effectiveOptimize?.apiKey ?? "";
  const optProxy = effectiveOptimize?.proxyUrl ?? "";
  const [chatModels, setChatModels] = useState<{ key: string; ids: string[] }>({
    key: "",
    ids: [],
  });
  const chatModelIds = chatModels.key === optBase ? chatModels.ids : [];

  // 拉取该接口的对话模型列表（失败只是没有下拉，手填仍可用）
  useEffect(() => {
    if (!dialogOpen || !optBase || !optKey) return;
    let cancelled = false;
    const headers = buildApiHeaders({
      apiKey: optKey,
      baseUrl: optBase,
      proxyUrl: optProxy,
    });
    void (async () => {
      try {
        const res = await fetch("/api/models?type=chat", { headers });
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        const list = Array.isArray(data?.models)
          ? data.models
              .map((m: { id?: unknown }) => (typeof m?.id === "string" ? m.id : ""))
              .filter(Boolean)
          : [];
        setChatModels({ key: optBase, ids: list });
      } catch {
        if (!cancelled) setChatModels({ key: optBase, ids: [] });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dialogOpen, optBase, optKey, optProxy]);

  // 打开弹窗时：选中当前激活的节点开始编辑；无任何配置则进入新建态。
  // 依赖仅 [dialogOpen]：弹窗开着的时候 profiles/activeId 变化（启用切换、
  // 跨标签页改动）不允许重置表单，否则用户正在输入的草稿会被静默覆盖。
  useEffect(() => {
    if (!dialogOpen) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 弹窗打开时初始化编辑态
    setEditingId(activeId || null);
    const current = profiles.find((p) => p.id === activeId);
    setEdit(current ? toEdit(current) : { ...EMPTY_EDIT });
    setTestStatus("idle");
    setTestMessage("");
    setConfirmingDelete(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 故意只在打开时初始化（读值不作为依赖）
  }, [dialogOpen]);

  // 守卫（渲染期派生）：正在编辑的节点被外部删除（如另一标签页）时，
  // 保留用户草稿，但提示"保存将创建为新节点"（saveProfile 对失效 id 走新 id），
  // 删除按钮对幽灵节点禁用
  const editingMissing = !!editingId && !profiles.some((p) => p.id === editingId);

  const selectEditing = (id: string | null) => {
    setEditingId(id);
    setConfirmingDelete(false);
    setTestStatus("idle");
    setTestMessage("");
    if (id === null) {
      setEdit({ ...EMPTY_EDIT });
    } else {
      const p = profiles.find((x) => x.id === id);
      if (p) setEdit(toEdit(p));
    }
  };

  const handleSave = () => {
    const savedId = saveProfile({
      id: edit.id ?? undefined,
      name: edit.name.trim() || edit.baseUrl.trim() || "未命名节点",
      baseUrl: edit.baseUrl.trim(),
      apiKey: edit.apiKey.trim(),
      proxyUrl: edit.proxyUrl.trim(),
      accessToken: edit.accessToken.trim(),
      customModels: parseCustomModels(edit.customModelsText),
    });
    // 同步真实 id（新建 / 幽灵节点保存都会拿到新 id），避免重复创建
    setEditingId(savedId);
    setEdit((prev) => ({ ...prev, id: savedId }));
    setConfirmingDelete(false);
    setTestStatus("idle");
    setTestMessage("");
  };

  const handleDelete = () => {
    if (!edit.id || editingMissing) return;
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    setConfirmingDelete(false);
    const remaining = profiles.filter((p) => p.id !== edit.id);
    removeProfile(edit.id);
    // 显式选中删除后的下一个节点（不依赖 effect 重置，保护用户草稿语义）
    const next = remaining[0];
    setEditingId(next ? next.id : null);
    setEdit(next ? toEdit(next) : { ...EMPTY_EDIT });
  };

  const handleTest = async () => {
    const key = edit.apiKey.trim();
    if (!key) return;

    setTestStatus("testing");
    setTestMessage("");

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-api-key": key,
      };
      if (edit.baseUrl.trim()) headers["x-base-url"] = edit.baseUrl.trim();
      if (edit.proxyUrl.trim()) headers["x-proxy-url"] = edit.proxyUrl.trim();

      const res = await fetch("/api/test-key", { method: "POST", headers });
      const data = await res.json().catch(() => null);

      if (res.ok) {
        setTestStatus("success");
        setTestMessage(data?.message || "API Key 验证通过");
      } else {
        setTestStatus("error");
        const parsed = parseErrorResponse(data);
        setTestMessage(
          parsed.details
            ? `${parsed.message}（${parsed.details}）`
            : parsed.message
        );
      }
    } catch {
      setTestStatus("error");
      setTestMessage("网络错误，请检查连接");
    }
  };

  const dirty =
    !!edit.apiKey.trim() || !!edit.baseUrl.trim() || !!edit.proxyUrl.trim() ||
    !!edit.accessToken.trim() ||
    !!edit.name.trim() || !!edit.customModelsText.trim();

  return (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="press transition-base hover:bg-accent/60"
            aria-label="设置"
          >
            <Settings className="w-4 h-4" />
          </Button>
        }
      />
      {/* ui-instrument：弹窗走 portal 会脱离页面根节点，必须自己带上视觉作用域 */}
      <DialogContent className="ui-instrument bg-card border-[color:var(--inst-line-2)] rounded-[4px] animate-scale-in max-h-[85dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="inst-label text-[13px] text-foreground">API 节点设置</DialogTitle>
        </DialogHeader>

        {/* 设置分区：生图节点（默认）/ 提示词优化——新增节点不必路过优化配置 */}
        <div className="inst-seg" role="tablist">
          <button type="button" onClick={() => setSettingsTab("nodes")} data-on={settingsTab === "nodes"}>
            生图节点
          </button>
          <button type="button" onClick={() => setSettingsTab("optimize")} data-on={settingsTab === "optimize"}>
            提示词优化
          </button>
        </div>

        {settingsTab === "nodes" && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[248px_1fr] sm:gap-6">
          {/* 左列：节点列表（点击选中编辑；「使用中」标识生成时用哪套配置） */}
          <div className="space-y-1.5 sm:border-r sm:border-border/70 sm:pr-5">
            {profiles.map((p) => {
              const isEditing = editingId === p.id;
              const isActive = p.id === activeId;
              return (
                <div
                  key={p.id}
                  className={`flex items-center gap-2 rounded-lg border px-3 py-2 cursor-pointer transition-base ${
                    isEditing
                      ? "border-primary/60 bg-primary/5"
                      : "border-border hover:bg-accent/40"
                  }`}
                  onClick={() => selectEditing(p.id)}
                  role="button"
                  aria-pressed={isEditing}
                >
                  <Server className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  <span className="text-sm text-foreground truncate flex-1">
                    {p.name || "未命名节点"}
                  </span>
                  {p.baseUrl && (
                    <span className="text-xs text-muted-foreground truncate max-w-36 hidden sm:inline">
                      {p.baseUrl.replace(/^https?:\/\//, "")}
                    </span>
                  )}
                  {isActive ? (
                    <span className="text-xs text-green-500 shrink-0 flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" /> 使用中
                    </span>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground press"
                      onClick={(e) => {
                        e.stopPropagation();
                        setActiveId(p.id);
                      }}
                    >
                      启用
                    </Button>
                  )}
                </div>
              );
            })}
            <Button
              variant="outline"
              size="sm"
              className="w-full press gap-1.5"
              onClick={() => selectEditing(null)}
            >
              <Plus className="w-3.5 h-3.5" />
              新建节点
            </Button>
          </div>

          {/* 右列：提示词优化接口 + 节点编辑表单 + 操作 */}
          <div className="min-w-0 space-y-4">

          {/* 编辑表单 */}
          <div className="space-y-3 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">
              {editingMissing
                ? "该节点已被删除（可能在其他窗口操作），保存将创建为新节点"
                : edit.id
                ? "编辑选中节点"
                : "新建节点（保存后自动启用）"}
            </p>
            <div>
              <label htmlFor="settings-name" className="text-sm text-muted-foreground mb-1.5 block">
                节点名称
              </label>
              <Input
                id="settings-name"
                placeholder="如：快快API / 官方 / 备用线路"
                value={edit.name}
                onChange={(e) => setEdit({ ...edit, name: e.target.value })}
              />
            </div>
            <div>
              <label htmlFor="settings-base-url" className="text-sm text-muted-foreground mb-1.5 block">
                API Base URL
              </label>
              <Input
                id="settings-base-url"
                placeholder="https://api.openai.com/v1"
                value={edit.baseUrl}
                onChange={(e) => {
                  setEdit({ ...edit, baseUrl: e.target.value });
                  setTestStatus("idle");
                  setTestMessage("");
                }}
              />
              <p className="text-xs text-muted-foreground mt-1">
                第三方中转请填写服务商提供的地址
              </p>
            </div>
            <div>
              <label htmlFor="settings-api-key" className="text-sm text-muted-foreground mb-1.5 block">
                API Key
              </label>
              <SecretInput
                id="settings-api-key"
                placeholder="sk-..."
                value={edit.apiKey}
                onChange={(v) => {
                  setEdit({ ...edit, apiKey: v });
                  setTestStatus("idle");
                  setTestMessage("");
                }}
              />
            </div>
            <div>
              <label htmlFor="settings-proxy-url" className="text-sm text-muted-foreground mb-1.5 block">
                代理地址（可选）
              </label>
              <Input
                id="settings-proxy-url"
                /* 前面必须带「如：」——之前直接写一个裸 URL，看起来像已经填好的值，
                   实际是 placeholder，不少人以为配好了其实空着：
                   本地直连超时，而域名那边因为 Workers 忽略代理反而正常 */
                placeholder="如：http://127.0.0.1:7897"
                value={edit.proxyUrl}
                onChange={(e) => {
                  setEdit({ ...edit, proxyUrl: e.target.value });
                  setTestStatus("idle");
                  setTestMessage("");
                }}
              />
              <p className="text-[11px] text-muted-foreground mt-1">
                本地开发需要填（不填则 Node 直连上游，网络出不去会超时）；部署到 Cloudflare 后此设置不生效
              </p>
            </div>
            <div>
              <label htmlFor="settings-access-token" className="text-sm text-muted-foreground mb-1.5 block">
                系统访问令牌（可选）
              </label>
              <SecretInput
                id="settings-access-token"
                placeholder="在中转站「安全与访问 → 访问令牌」创建，不是 sk- 开头的生图 Key"
                value={edit.accessToken}
                onChange={(v) => setEdit({ ...edit, accessToken: v })}
              />
              <p className="text-[11px] text-muted-foreground mt-1">
                只有它能查「使用日志」与「余额」：生成完点图上的「日志」可看到本次走了哪个令牌/分组、
                上游请求 ID、token 明细与费用；填了之后顶栏还会显示剩余余额（生图后自动刷新）。
                留空则这些都不显示，但图照样能生。
              </p>
            </div>
            <div>
              <label htmlFor="settings-custom-models" className="text-sm text-muted-foreground mb-1.5 block">
                自定义模型（可选）
              </label>
              <Input
                id="settings-custom-models"
                placeholder="如 gpt-image-2.5-flare, gemini-3-pro-image-preview"
                value={edit.customModelsText}
                onChange={(e) => setEdit({ ...edit, customModelsText: e.target.value })}
              />
              <p className="text-xs text-muted-foreground mt-1">
                若节点未返回模型列表，主界面只会显示兜底的 GPT-Image2（可能不被该服务商支持）。
                把服务商真正支持的生图模型 id 填在这里（逗号分隔），保存后即可在工具栏选中。
              </p>
            </div>
          </div>

          <div className="flex gap-2">
            <Button
              onClick={handleTest}
              disabled={!edit.apiKey.trim() || testStatus === "testing"}
              variant="outline"
              className="flex-1 press"
            >
              {testStatus === "testing" ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : testStatus === "success" ? (
                <CheckCircle2 className="w-4 h-4 mr-2 text-green-500" />
              ) : testStatus === "error" ? (
                <XCircle className="w-4 h-4 mr-2 text-destructive" />
              ) : null}
              {testStatus === "testing" ? "验证中..." : "测试连接"}
            </Button>
            <Button onClick={handleSave} disabled={!dirty} className="flex-1 press">
              保存
            </Button>
            {edit.id && !editingMissing && (
              <Button
                onClick={handleDelete}
                variant="outline"
                className={`press shrink-0 ${confirmingDelete ? "border-destructive/50 text-destructive bg-destructive/10" : ""}`}
                aria-label="删除节点"
              >
                <Trash2 className="w-4 h-4" />
                {confirmingDelete ? "再点确认" : ""}
              </Button>
            )}
          </div>
          {testMessage && (
            <p
              className={`text-xs animate-fade-in ${
                testStatus === "success" ? "text-green-500" : "text-destructive"
              }`}
            >
              {testMessage}
            </p>
          )}
          </div>
        </div>
        )}

        {settingsTab === "optimize" && (
          <div className="space-y-2 pt-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm text-muted-foreground">提示词优化接口（可选）</span>
              {optSaved && <span className="text-xs text-green-500 animate-fade-in">已保存</span>}
            </div>

            <div>
              <label htmlFor="settings-optimize-base" className="text-xs text-muted-foreground mb-1 block">
                API Base URL
              </label>
              <Input
                id="settings-optimize-base"
                placeholder="https://…/v1（对话模型所在的接口）"
                value={optDraft.baseUrl}
                onChange={(e) => patchOptDraft({ baseUrl: e.target.value })}
              />
            </div>

            <div>
              <label htmlFor="settings-optimize-key" className="text-xs text-muted-foreground mb-1 block">
                API Key
              </label>
              <SecretInput
                id="settings-optimize-key"
                placeholder="sk-…"
                value={optDraft.apiKey}
                onChange={(v) => patchOptDraft({ apiKey: v })}
              />
            </div>

            <div>
              <label htmlFor="settings-optimize-model" className="text-xs text-muted-foreground mb-1 block">
                模型
              </label>
              <Input
                id="settings-optimize-model"
                list="settings-optimize-model-options"
                placeholder="如 deepseek-v4-flash-0731；留空由服务端自动挑"
                value={optDraft.model}
                onChange={(e) => patchOptDraft({ model: e.target.value })}
              />
              {/* datalist：点开即见该接口的对话模型，同时保留手填（中转模型名可能不在列表里） */}
              <datalist id="settings-optimize-model-options">
                {chatModelIds.map((id) => (
                  <option key={id} value={id} />
                ))}
              </datalist>
              <p className="text-xs text-muted-foreground mt-1">
                {chatModelIds.length > 0
                  ? `已从该接口取到 ${chatModelIds.length} 个对话模型`
                  : "未取到模型列表时可手动填写模型名"}
              </p>
            </div>

            <div>
              <label htmlFor="settings-optimize-proxy" className="text-xs text-muted-foreground mb-1 block">
                代理地址（可选）
              </label>
              <Input
                id="settings-optimize-proxy"
                placeholder="如：http://127.0.0.1:7897"
                value={optDraft.proxyUrl}
                onChange={(e) => patchOptDraft({ proxyUrl: e.target.value })}
              />
            </div>

            <div className="flex items-center justify-between gap-3 pt-1">
              <p className="text-xs text-muted-foreground">
                留空则使用当前生图节点；此配置只用于「优化提示词」，不影响生图。
              </p>
              <Button size="sm" onClick={handleSaveOptimize} className="press shrink-0">
                保存
              </Button>
            </div>
          </div>

        )}
      </DialogContent>
    </Dialog>
  );
}
