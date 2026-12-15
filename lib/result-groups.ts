/**
 * 结果渲染项分组：
 * - compareGroup：多模型/多线路对比，两两成对、横幅标「对比」；
 * - groupKey：同一次上游调用返回的多份结果（SVG 图层的 svg + png、
 *   分层图返回的多个 part），收进一个「组」，横幅说明组内关系；
 * - 其余单列。
 *
 * 从 ResultGrid 抽出（纯逻辑，无 React 依赖）；桌面网格与移动结果网格共用。
 */

import type { GenerateResult } from "@/lib/types";

export type ResultRenderItem =
  | { type: "single"; result: GenerateResult; index: number }
  | { type: "compare"; a: GenerateResult; b: GenerateResult; indexA: number; indexB: number }
  | {
      type: "group";
      key: string;
      label: string;
      items: { result: GenerateResult; index: number }[];
    };

export function buildResultRenderItems(results: GenerateResult[]): ResultRenderItem[] {
  const renderItems: ResultRenderItem[] = [];
  const consumed = new Set<number>();

  results.forEach((r, i) => {
    if (consumed.has(i)) return;

    if (r.compareGroup) {
      const pairIdx = results.findIndex(
        (r2, j) => j > i && r2.compareGroup === r.compareGroup
      );
      if (pairIdx > -1) {
        consumed.add(i);
        consumed.add(pairIdx);
        renderItems.push({
          type: "compare",
          a: r,
          b: results[pairIdx],
          indexA: i,
          indexB: pairIdx,
        });
        return;
      }
    }

    if (r.groupKey) {
      // 同一次调用可能回 2~N 份：全部收进同一个组，别只配对第一张
      const members: number[] = [i];
      for (let j = i + 1; j < results.length; j += 1) {
        if (!consumed.has(j) && results[j].groupKey === r.groupKey) members.push(j);
      }
      if (members.length > 1) {
        members.forEach((m) => consumed.add(m));
        const base = r.groupLabel ?? "同批输出";
        renderItems.push({
          type: "group",
          key: r.groupKey,
          label: `${base} · ${members.length} 份`,
          items: members.map((m) => ({ result: results[m], index: m })),
        });
        return;
      }
    }

    renderItems.push({ type: "single", result: r, index: i });
  });

  return renderItems;
}
