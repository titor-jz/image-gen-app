"use client";

import { toast } from "sonner";
import { SelectChip } from "@/components/controls/SelectChip";
import { profileMatchesMode } from "@/lib/client/routing";
import { useConfigStore, useSettingsStore } from "@/lib/client/state";

const EMPTY_TEXT = "尚未配置节点，请在设置中添加";

export function NodeSwitcher() {
  const profiles = useConfigStore((state) => state.profiles);
  const activeId = useConfigStore((state) => state.activeId);
  const setActiveId = useConfigStore((state) => state.setActiveId);
  const mode = useSettingsStore((state) => state.mode);
  const available = profiles.filter((profile) => profileMatchesMode(profile, mode));
  const empty = available.length === 0;
  const value = available.some((profile) => profile.id === activeId) ? activeId : "";
  const options = available.map((profile) => ({
    value: profile.id,
    label: profile.name.trim() || "未命名节点",
  }));
  const placeholder = profiles.length === 0 ? EMPTY_TEXT : empty ? (mode === "banana" ? "没有香蕉节点，请去设置添加" : "没有 GPT 节点，请去设置添加") : (mode === "banana" ? "选择香蕉节点" : "选择 GPT 节点");

  function handleChange(nextId: string) {
    try {
      setActiveId(nextId);
    } catch (error) {
      toast.error("切换节点失败", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return (
    <div className="min-w-0 max-w-full">
      <SelectChip
        label="切换节点"
        value={value}
        options={options}
        onChange={handleChange}
        disabled={empty}
        placeholder={placeholder}
        className="min-w-0 max-w-full [&>span:first-child]:sr-only"
      />
    </div>
  );
}
