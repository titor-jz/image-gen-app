import { describe, expect, it } from "vitest";
import type { ClientResult } from "@/lib/client/state";
import { buildResultRenderItems, groupResults, type RenderItem } from "@/lib/client/result-groups";

/** 最小合法 ClientResult：只带分组相关字段；blob 等运行时字段不影响纯函数。 */
function result(id: string, extra: Record<string, unknown> = {}): ClientResult {
  return {
    id,
    imageId: `img-${id}`,
    mime: "image/png",
    prompt: "p",
    model: "gpt-image-2",
    size: "1:1",
    createdAt: 1,
    ...extra,
  } as unknown as ClientResult;
}

function ids(group: { items: ClientResult[] }): string[] {
  return group.items.map((item) => item.id);
}

describe("[DATA-21] result grouping", () => {
  it("[DATA-21] keeps compare groups and ordinary groupKeys separate even when their raw keys collide", () => {
    const results = [
      result("c1", { compareGroup: "shared", groupKey: "shared" }),
      result("g1", { groupKey: "shared", groupLabel: "同批输出 · 可能是分层图" }),
      result("c2", { compareGroup: "shared" }),
      result("g2", { groupKey: "shared", groupLabel: "不该覆盖首条" }),
      result("s1"),
    ];
    const groups = groupResults(results);

    expect(groups.map((group) => group.kind)).toEqual(["compare", "group", "single"]);
    expect(ids(groups[0])).toEqual(["c1", "c2"]);
    expect(ids(groups[1])).toEqual(["g1", "g2"]);
    expect(ids(groups[2])).toEqual(["s1"]);
    // 同一字符串的 compareGroup / groupKey 不能共用 key，否则会互相抢占成员。
    expect(new Set(groups.map((group) => group.key)).size).toBe(groups.length);
    // label 只取该组首条成员。
    expect(groups[1].label).toBe("同批输出 · 可能是分层图");
    expect(groups[0].label).toBe("模型对比 · gpt-image-2 vs gpt-image-2");
  });

  it("labels compare groups from the first groupLabel or auto-detects line vs model comparisons", () => {
    const explicit = groupResults([
      result("a", { compareGroup: "c0", groupLabel: "自定义对比" }),
      result("b", { compareGroup: "c0", groupLabel: "后一条不同也不采用" }),
    ])[0];
    expect(explicit.label).toBe("自定义对比");

    const models = groupResults([
      result("a", { compareGroup: "c1", model: "model-a" }),
      result("b", { compareGroup: "c1", model: "model-b" }),
    ])[0];
    expect(models.label).toBe("模型对比 · model-a vs model-b");

    const lines = groupResults([
      result("a", { compareGroup: "c2", model: "gemini-3-pro", nodeName: "节点 A" }),
      result("b", { compareGroup: "c2", model: "gemini-3-pro", nodeName: "节点 B" }),
    ])[0];
    expect(lines.label).toBe("线路对比 · 节点 A vs 节点 B");

    // 同模型同节点名不算线路对比；缺 nodeName 也退回模型对比，不产生 undefined。
    const sameNodeName = groupResults([
      result("a", { compareGroup: "c3", model: "m", nodeName: "节点 A" }),
      result("b", { compareGroup: "c3", model: "m", nodeName: "节点 A" }),
    ])[0];
    expect(sameNodeName.label).toBe("模型对比 · m vs m");

    const missingNode = groupResults([
      result("a", { compareGroup: "c4", model: "m", nodeName: "节点 A" }),
      result("b", { compareGroup: "c4", model: "m" }),
    ])[0];
    expect(missingNode.label).toBe("模型对比 · m vs m");

    const missingModel = groupResults([
      result("a", { compareGroup: "c5", model: "" }),
      result("b", { compareGroup: "c5", model: "" }),
    ])[0];
    expect(missingModel.label).toBe("模型对比 · 未知模型 vs 未知模型");
  });

  it("collapses single-member groups to singles and keeps keyed members in first-appearance order", () => {
    const groups = groupResults([
      result("g_only", { groupKey: "solo-group" }),
      result("c_only", { compareGroup: "solo-compare" }),
    ]);
    expect(groups.map((group) => group.kind)).toEqual(["single", "single"]);
    expect(ids(groups[0])).toEqual(["g_only"]);
    expect(ids(groups[1])).toEqual(["c_only"]);
    expect(groups[0].label).toBeUndefined();
  });

  it("buildResultRenderItems preserves visual order with original positions and O(n) grouping", () => {
    const results = [
      result("s0"),
      result("c1", { compareGroup: "cg", model: "m1" }),
      result("g1", { groupKey: "gk", groupLabel: "SVG 图层 · 矢量 + 预览" }),
      result("c2", { compareGroup: "cg", model: "m2" }),
      result("g2", { groupKey: "gk", groupLabel: "SVG 图层 · 矢量 + 预览" }),
      result("s1"),
      result("c3", { compareGroup: "cg", model: "m3" }),
      result("g3", { groupKey: "gk", groupLabel: "SVG 图层 · 矢量 + 预览" }),
    ];
    const items = buildResultRenderItems(results);
    expect(items.map((item) => item.type)).toEqual(["result", "group", "group", "result"]);

    const single = items[0] as Extract<RenderItem, { type: "result" }>;
    expect(single.result.id).toBe("s0");
    expect(single.position).toBe(0);
    expect(results[single.position]).toBe(single.result);

    const compare = items[1] as Extract<RenderItem, { type: "group" }>;
    expect(compare.group.kind).toBe("compare");
    expect(ids(compare.group)).toEqual(["c1", "c2", "c3"]);
    expect(compare.group.label).toBe("模型对比 · m1 vs m2");

    const ordinary = items[2] as Extract<RenderItem, { type: "group" }>;
    expect(ordinary.group.kind).toBe("group");
    expect(ids(ordinary.group)).toEqual(["g1", "g2", "g3"]);
    expect(ordinary.group.label).toBe("SVG 图层 · 矢量 + 预览");

    const tail = items[3] as Extract<RenderItem, { type: "result" }>;
    expect(tail.result.id).toBe("s1");
    expect(tail.position).toBe(5);
    expect(results[tail.position]).toBe(tail.result);
  });

  it("is stable across repeated calls and does not mutate caller data", () => {
    const results = [
      result("a", { groupKey: "g" }),
      result("b", { compareGroup: "c" }),
      result("c", { groupKey: "g" }),
      result("d", { compareGroup: "c" }),
    ];
    const before = results.map((item) => ({ ...item }));
    const first = groupResults(results);
    const second = groupResults(results);
    expect(second).toEqual(first);
    expect(first.map(ids)).toEqual([["a", "c"], ["b", "d"]]);
    expect(results).toEqual(before);
    expect(buildResultRenderItems(results)).toEqual(buildResultRenderItems(results));
  });

  it("groups 10k mixed results in linear time", () => {
    const many: ClientResult[] = [];
    for (let i = 0; i < 10_000; i += 1) {
      const block = Math.floor(i / 100);
      const inBlock = i % 100;
      if (inBlock < 40) many.push(result(`c-${i}`, { compareGroup: `cg-${block}` }));
      else if (inBlock < 70) many.push(result(`g-${i}`, { groupKey: `gk-${block}` }));
      else many.push(result(`s-${i}`));
    }
    const started = performance.now();
    const items = buildResultRenderItems(many);
    const elapsed = performance.now() - started;
    // 100 块 × (compare + group) + 30 个单条 = 3200 个渲染项。
    expect(items).toHaveLength(3200);
    expect(items.filter((item) => item.type === "group")).toHaveLength(200);
    expect(items.filter((item) => item.type === "result")).toHaveLength(3000);
    expect(elapsed).toBeLessThan(1500);
  });
});
