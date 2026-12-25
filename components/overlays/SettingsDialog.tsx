"use client";

import * as React from "react";
import { toast } from "sonner";
import { Modal } from "@/components/overlays/Modal";
import { EMPTY_NODE_DRAFT, NodeForm, nodeDraftDirty, nodeDraftFromProfile, profileFromNodeDraft, type NodeDraft } from "@/components/settings/NodeForm";
import { OptimizeForm } from "@/components/settings/OptimizeForm";
import { useConfigStore } from "@/lib/client/state";
import type { ApiProfile, OptimizeConfig } from "@/lib/client/storage";
import { nodeKindLabel, type NodeKind } from "@/lib/core/rules";
import { cn } from "@/lib/utils";

export type SettingsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

type TabId = "node" | "optimize";
const TAB_ORDER: TabId[] = ["node", "optimize"];
const TAB_LABEL: Record<TabId, string> = { node: "生图节点", optimize: "提示词优化" };
type NodeSelection = { kind: "existing"; id: string } | { kind: "new" } | null;

function initialSelection(profiles: ApiProfile[], activeId: string): NodeSelection {
  const chosen = profiles.find((profile) => profile.id === activeId) ?? profiles[0];
  return chosen ? { kind: "existing", id: chosen.id } : null;
}

function draftForSelection(selection: NodeSelection, profiles: ApiProfile[]): NodeDraft {
  if (selection?.kind !== "existing") return { ...EMPTY_NODE_DRAFT };
  const profile = profiles.find((item) => item.id === selection.id);
  return profile ? nodeDraftFromProfile(profile) : { ...EMPTY_NODE_DRAFT };
}

function newProfileId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return "p-" + crypto.randomUUID();
  return "p-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

function errorDescription(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SettingsDialog({ open, onOpenChange }: SettingsDialogProps) {
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="设置"
      ariaLabel="设置"
      placement="center"
      contentClassName="max-h-[90vh] overflow-y-auto overflow-x-hidden"
    >
      {open ? <SettingsContent onOpenChange={onOpenChange} /> : null}
    </Modal>
  );
}

function SettingsContent({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const profiles = useConfigStore((state) => state.profiles);
  const activeId = useConfigStore((state) => state.activeId);
  const optimizeConfig = useConfigStore((state) => state.optimizeConfig);
  const saveProfile = useConfigStore((state) => state.saveProfile);
  const deleteProfile = useConfigStore((state) => state.deleteProfile);
  const setActiveId = useConfigStore((state) => state.setActiveId);
  const [tab, setTab] = React.useState<TabId>("node");
  const [selection, setSelection] = React.useState<NodeSelection>(() => initialSelection(profiles, activeId));
  const [draft, setDraft] = React.useState<NodeDraft>(() => draftForSelection(initialSelection(profiles, activeId), profiles));
  const [optimizeDraft, setOptimizeDraft] = React.useState<OptimizeConfig>(() => ({ ...optimizeConfig }));
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const baseId = React.useId();
  const tabRefs = React.useRef<Record<TabId, HTMLButtonElement | null>>({ node: null, optimize: null });

  const editingProfile = selection?.kind === "existing" ? profiles.find((profile) => profile.id === selection.id) : undefined;
  const ghost = selection?.kind === "existing" && !editingProfile;
  const isNew = selection?.kind === "new" || ghost;
  const dirty = editingProfile ? nodeDraftDirty(draft, editingProfile) : true;

  function selectNode(profile: ApiProfile) {
    setSelection({ kind: "existing", id: profile.id });
    setDraft(nodeDraftFromProfile(profile));
    setSaveError(null);
  }

  function startNewNode(kind: NodeKind) {
    setSelection({ kind: "new" });
    setDraft({ ...EMPTY_NODE_DRAFT, kind });
    setSaveError(null);
  }

  function handleSaveNode() {
    if (!draft.kind || (!isNew && !dirty)) return;
    setSaveError(null);
    const id = selection?.kind === "existing" && !ghost ? selection.id : newProfileId();
    const profile = profileFromNodeDraft(draft, id, editingProfile);
    try {
      saveProfile(profile);
      if (isNew) setActiveId(profile.id);
      setSelection({ kind: "existing", id: profile.id });
      setDraft(nodeDraftFromProfile(profile));
      onOpenChange(false);
    } catch (error) {
      const description = errorDescription(error);
      toast.error("保存设置失败", { description });
      setSaveError(description);
    }
  }

  function handleDeleteNode() {
    if (!editingProfile) return;
    try {
      deleteProfile(editingProfile.id);
      const nextState = useConfigStore.getState();
      const nextProfile = nextState.profiles.find((profile) => profile.id === nextState.activeId) ?? nextState.profiles[0];
      if (nextProfile) {
        setSelection({ kind: "existing", id: nextProfile.id });
        setDraft(nodeDraftFromProfile(nextProfile));
      } else {
        setSelection(null);
        setDraft({ ...EMPTY_NODE_DRAFT });
      }
      setSaveError(null);
    } catch (error) {
      toast.error("删除节点失败", { description: errorDescription(error) });
    }
  }

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, current: TabId) {
    let next: TabId | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const delta = event.key === "ArrowRight" ? 1 : TAB_ORDER.length - 1;
      next = TAB_ORDER[(TAB_ORDER.indexOf(current) + delta) % TAB_ORDER.length];
    } else if (event.key === "Home") {
      next = TAB_ORDER[0];
    } else if (event.key === "End") {
      next = TAB_ORDER[TAB_ORDER.length - 1];
    }
    if (!next) return;
    event.preventDefault();
    setTab(next);
    tabRefs.current[next]?.focus();
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div role="tablist" aria-label="设置分类" className="flex gap-1 border-b border-border">
        {TAB_ORDER.map((item) => (
          <button
            key={item}
            ref={(element) => { tabRefs.current[item] = element; }}
            id={`${baseId}-tab-${item}`}
            type="button"
            role="tab"
            aria-selected={tab === item}
            aria-controls={tab === item ? `${baseId}-panel-${item}` : undefined}
            tabIndex={tab === item ? 0 : -1}
            onClick={() => setTab(item)}
            onKeyDown={(event) => handleTabKeyDown(event, item)}
            className={cn("rounded-t-md px-3 py-1.5 text-sm", tab === item ? "border-b-2 border-foreground font-medium" : "text-muted-foreground")}
          >
            {TAB_LABEL[item]}
          </button>
        ))}
      </div>
      {tab === "node" ? (
        <div id={`${baseId}-panel-node`} role="tabpanel" aria-labelledby={`${baseId}-tab-node`} className="min-w-0">
          <div className="flex min-w-0 flex-col gap-4 sm:flex-row">
            <div className="flex min-w-0 shrink-0 flex-col gap-1 sm:w-40">
              {profiles.length === 0 ? (
                <p className="text-xs text-muted-foreground">尚未配置节点，点「添加 GPT 节点」或「添加香蕉节点」添加。</p>
              ) : (
                profiles.map((profile) => {
                  const isEditing = selection?.kind === "existing" && selection.id === profile.id;
                  const label = profile.name.trim() || "未命名节点";
                  return (
                    <button
                      key={profile.id}
                      type="button"
                      aria-current={isEditing ? "true" : undefined}
                      onClick={() => selectNode(profile)}
                      className={cn("flex w-full min-w-0 items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left text-sm", isEditing ? "border-foreground bg-muted font-medium" : "border-transparent")}
                    >
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">{nodeKindLabel(profile.kind)} · {profile.id === activeId ? "使用中" : "已启用"}</span>
                    </button>
                  );
                })
              )}
              <button type="button" onClick={() => startNewNode("gpt")} className="mt-1 rounded-md border border-dashed border-border px-2 py-1.5 text-left text-sm">添加 GPT 节点</button>
              <button type="button" onClick={() => startNewNode("banana")} className="rounded-md border border-dashed border-border px-2 py-1.5 text-left text-sm">添加香蕉节点</button>
            </div>
            <div className="min-w-0 flex-1">
              {selection === null ? null : (
                <>
                  {saveError ? <p role="alert" className="mb-2 text-xs text-destructive">保存设置失败：{saveError}</p> : null}
                  <NodeForm
                    key={ghost ? `ghost-${selection.kind === "existing" ? selection.id : ""}` : selection.kind === "new" ? "new" : selection.id}
                    draft={draft}
                    profile={editingProfile}
                    isNew={isNew}
                    ghost={ghost}
                    dirty={dirty}
                    onChange={setDraft}
                    onSubmit={handleSaveNode}
                    onDelete={handleDeleteNode}
                  />
                </>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div id={`${baseId}-panel-optimize`} role="tabpanel" aria-labelledby={`${baseId}-tab-optimize`} className="min-w-0">
          <OptimizeForm draft={optimizeDraft} saved={optimizeConfig} onChange={setOptimizeDraft} />
        </div>
      )}
    </div>
  );
}
