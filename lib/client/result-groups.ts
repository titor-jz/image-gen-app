/**
 * 结果渲染项分组（纯逻辑，无 React 依赖）。
 * - compareGroup：多模型/多线路对比，优先于 groupKey；
 * - groupKey：同一次上游调用返回的多份结果（SVG 图层的 svg + png、分层图）；
 * - 其余单列；只有一个成员的组退化为 single。
 * O(n)：用 Map 建组，组按首个成员出现的顺序输出，组内保持输入顺序。
 */
import type { ClientResult } from "@/lib/client/state";

export type ResultGroup = {
  kind: "compare" | "group" | "single";
  key: string;
  label?: string;
  items: ClientResult[];
};

export type RenderItem =
  | { type: "group"; group: ResultGroup }
  | { type: "result"; result: ClientResult; position: number };

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function compareLabel(items: ClientResult[]): string {
  const [first, second] = items;
  const firstModel = text(first?.model);
  const secondModel = text(second?.model);
  const firstNode = text(first?.nodeName);
  const secondNode = text(second?.nodeName);
  if (firstModel === secondModel && firstNode && secondNode && firstNode !== secondNode) {
    return `线路对比 · ${firstNode} vs ${secondNode}`;
  }
  return `模型对比 · ${firstModel || "未知模型"} vs ${secondModel || "未知模型"}`;
}

export function groupResults(results: ClientResult[]): ResultGroup[] {
  const groups: ResultGroup[] = [];
  const byKey = new Map<string, ResultGroup>();
  for (const result of results) {
    const compare = text(result.compareGroup);
    const grouped = text(result.groupKey);
    // 命名空间前缀保证 compareGroup 与 groupKey 即使字符串相同也不会共享分组。
    const kind: ResultGroup["kind"] = compare ? "compare" : grouped ? "group" : "single";
    const key = compare ? `compare:${compare}` : grouped ? `group:${grouped}` : `single:${result.id}`;
    let group = byKey.get(key);
    if (!group) {
      group = { kind, key, items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(result);
  }
  return groups.map((group) => {
    if (group.items.length === 1) {
      return { kind: "single" as const, key: `single:${group.items[0].id}`, items: group.items };
    }
    const explicit = text(group.items[0].groupLabel);
    if (group.kind === "compare") {
      return { ...group, label: explicit || compareLabel(group.items) };
    }
    return explicit ? { ...group, label: explicit } : group;
  });
}

export function buildResultRenderItems(results: ClientResult[]): RenderItem[] {
  const positions = new Map<ClientResult, number>();
  for (let index = 0; index < results.length; index += 1) {
    if (!positions.has(results[index])) positions.set(results[index], index);
  }
  const items: RenderItem[] = [];
  for (const group of groupResults(results)) {
    if (group.kind === "single") {
      items.push({ type: "result", result: group.items[0], position: positions.get(group.items[0]) ?? 0 });
    } else {
      items.push({ type: "group", group });
    }
  }
  return items;
}
