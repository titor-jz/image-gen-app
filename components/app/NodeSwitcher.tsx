"use client";

import { toast } from "sonner";
import { SelectChip } from "@/components/controls/SelectChip";
import { useConfigStore } from "@/lib/client/state";

const EMPTY_TEXT = "尚未配置节点，请在设置中添加";

export function NodeSwitcher() {
  const profiles = useConfigStore((state) => state.profiles);
  const activeId = useConfigStore((state) => state.activeId);
  const setActiveId = useConfigStore((state) => state.setActiveId);
  const empty = profiles.length === 0;
  const value = profiles.some((profile) => profile.id === activeId) ? activeId : "";
  const options = profiles.map((profile) => ({
    value: profile.id,
    label: profile.name.trim() || "未命名节点",
  }));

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
        placeholder={empty ? EMPTY_TEXT : "选择节点"}
        className="min-w-0 max-w-full [&>span:first-child]:sr-only"
      />
    </div>
  );
}
